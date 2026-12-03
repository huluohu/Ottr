// provider 层测试（T13 Step 3）：mock fetch 的 SSE 流式消费（OpenAI 兼容 +
// Anthropic 两套事件形态）、abort 传播、测试连接非流式一发、MockProvider。
import { afterEach, describe, expect, it, vi } from "vitest";
import { AnthropicProvider } from "./anthropic";
import { MockProvider } from "./mock";
import { createProvider, type ChatRequest } from "./provider";
import { OpenAICompatibleProvider } from "./openai";

/** 把字符串分片装成 SSE 响应（ReadableStream 逐片 yield，模拟网络分包）。 */
function sseResponse(chunks: string[], ok = true): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  });
  return new Response(stream, { status: ok ? 200 : 500 });
}

function textResponse(body: string, status = 200): Response {
  return new Response(body, { status });
}

const req = (over: Partial<ChatRequest> = {}): ChatRequest => ({
  messages: [{ role: "user", content: "hi" }],
  maxTokens: 64,
  ...over,
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OpenAICompatibleProvider 流式", () => {
  it("SSE delta 逐块聚合，[DONE] 收口", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      sseResponse([
        'data: {"choices":[{"delta":{"content":"原因"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"是磁盘"}}]}\n\ndata: {"choices":[{"delta":{"content":"满了"}}]}\n\n',
        "data: [DONE]\n\n",
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);
    const p = new OpenAICompatibleProvider("https://api.deepseek.com", "sk-test", "deepseek-chat");
    let out = "";
    for await (const d of p.chat(req())) out += d.text;
    expect(out).toBe("原因是磁盘满了");
    // 端点拼接：baseURL 无版本尾斜杠 + /chat/completions；Bearer 头在位
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.deepseek.com/chat/completions");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer sk-test");
    const body = JSON.parse(init.body as string);
    expect(body.stream).toBe(true);
    expect(body.max_tokens).toBe(64);
    // 本用例未传 system：messages 只有 user 一条
    expect(body.messages).toEqual([{ role: "user", content: "hi" }]);
  });

  it("SSE 行被分包撕裂也能正确拼行", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      sseResponse([
        'data: {"choices":[{"del',
        'ta":{"content":"A"}}]}\n\ndata: {"choices":[{"delta"',
        ':{"content":"B"}}]}\n\ndata: [DONE]\n\n',
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);
    const p = new OpenAICompatibleProvider("http://localhost:11434/v1", "", "qwen2.5:7b");
    let out = "";
    for await (const d of p.chat(req())) out += d.text;
    expect(out).toBe("AB");
    // 空 apiKey（Ollama）不发 Authorization
    expect((fetchMock.mock.calls[0][1] as RequestInit).headers).not.toHaveProperty("Authorization");
  });

  it("非 2xx → 错误带端点 error.message", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(textResponse('{"error":{"message":"bad key"}}', 401)),
    );
    const p = new OpenAICompatibleProvider("https://x/v1", "k", "m");
    await expect((async () => {
      for await (const _ of p.chat(req())) void _;
    })()).rejects.toThrow("HTTP 401: bad key");
  });

  it("abort：signal 传入 fetch，已中断的请求被 fetch 拒绝", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn().mockImplementation((_url: string, init: RequestInit) => {
      // 模拟 fetch 契约：已中止的 signal → AbortError
      if (init.signal?.aborted) {
        return Promise.reject(new DOMException("The operation was aborted.", "AbortError"));
      }
      return Promise.resolve(sseResponse(['data: {"choices":[{"delta":{"content":"x"}}]}\n\n']));
    });
    vi.stubGlobal("fetch", fetchMock);
    const p = new OpenAICompatibleProvider("https://x/v1", "k", "m");
    controller.abort();
    await expect((async () => {
      for await (const _ of p.chat(req({ signal: controller.signal }))) void _;
    })()).rejects.toThrow();
    expect((fetchMock.mock.calls[0][1] as RequestInit).signal).toBe(controller.signal);
  });

  it("stop 序列进请求体（NL→命令 B1）；未传时不带 stop 字段", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      sseResponse(['data: {"choices":[{"delta":{"content":"ls"}}]}\n\ndata: [DONE]\n\n']),
    );
    vi.stubGlobal("fetch", fetchMock);
    const p = new OpenAICompatibleProvider("https://x/v1", "k", "m");
    for await (const _ of p.chat(req({ stop: ["\n"] }))) void _;
    let body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(body.stop).toEqual(["\n"]);
    // 未传 stop：请求体不携带该字段（端点行为差异面，缺省即不约束）
    for await (const _ of p.chat(req())) void _;
    body = JSON.parse((fetchMock.mock.calls[1][1] as RequestInit).body as string);
    expect(body).not.toHaveProperty("stop");
  });

  it("testConnection：非流式一发并取 message.content", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      textResponse('{"choices":[{"message":{"content":"pong"}}]}'),
    );
    vi.stubGlobal("fetch", fetchMock);
    const p = new OpenAICompatibleProvider("https://x/v1", "k", "m");
    expect(await p.testConnection()).toBe("pong");
    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(body.stream).toBe(false);
  });
});

describe("AnthropicProvider 流式", () => {
  it("content_block_delta 聚合；system 走顶层参数；头三件套在位", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      sseResponse([
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"你好"}}\n\n',
        'data: {"type":"content_block_delta","delta":{"text":"，世界"}}\n\n',
        'data: {"type":"message_stop"}\n\n',
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);
    const p = new AnthropicProvider("https://api.anthropic.com", "ak-test", "claude-sonnet");
    let out = "";
    for await (const d of p.chat(req({ system: "你是诊断助手" }))) out += d.text;
    expect(out).toBe("你好，世界");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    const headers = init.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe("ak-test");
    expect(headers["anthropic-version"]).toBe("2023-06-01");
    const body = JSON.parse(init.body as string);
    expect(body.system).toBe("你是诊断助手");
    expect(body.max_tokens).toBe(64);
    expect(body.messages).toEqual([{ role: "user", content: "hi" }]);
  });

  it("stop 序列走 stop_sequences 字段（Anthropic 差异面）", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      sseResponse(['data: {"type":"content_block_delta","delta":{"text":"ls"}}\n\n']),
    );
    vi.stubGlobal("fetch", fetchMock);
    const p = new AnthropicProvider("https://api.anthropic.com", "k", "m");
    for await (const _ of p.chat(req({ stop: ["\n"] }))) void _;
    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(body.stop_sequences).toEqual(["\n"]);
    expect(body).not.toHaveProperty("stop");
  });

  it("流内 error 事件显式抛错", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        sseResponse(['data: {"type":"error","error":{"message":"overloaded"}}\n\n']),
      ),
    );
    const p = new AnthropicProvider("https://api.anthropic.com", "k", "m");
    await expect((async () => {
      for await (const _ of p.chat(req())) void _;
    })()).rejects.toThrow("overloaded");
  });
});

describe("MockProvider / 工厂", () => {
  it("脚本切块产出 + 请求记录（诊断链路断言面）", async () => {
    const mock = new MockProvider(["原因：", "磁盘满"]);
    let out = "";
    for await (const d of mock.chat(req({ maxTokens: 128 }))) out += d.text;
    expect(out).toBe("原因：磁盘满");
    expect(mock.requests[0].maxTokens).toBe(128);
  });

  it("createProvider 按 kind 分派", async () => {
    const anthropic = createProvider(
      { id: "a", name: "A", kind: "anthropic", baseURL: "https://api.anthropic.com", model: "m" },
      "k",
    );
    expect(anthropic).toBeInstanceOf(AnthropicProvider);
    const openai = createProvider(
      { id: "o", name: "O", kind: "openai-compatible", baseURL: "https://x/v1", model: "m" },
      "k",
    );
    expect(openai).toBeInstanceOf(OpenAICompatibleProvider);
  });
});

describe("OpenAICompatibleProvider：推理模型与非 SSE 响应兜底（2026-12-03）", () => {
  it("推理模型在 reasoning_content 耗尽 max_tokens（finish_reason=length，无正文）→ 报明确上限错误而非「网关拦截」", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        sseResponse([
          'data: {"choices":[{"delta":{"reasoning_content":"先分析问题..."}}]}\n\n',
          'data: {"choices":[{"delta":{"reasoning_content":"继续推导..."},"finish_reason":"length"}]}\n\n',
          "data: [DONE]\n\n",
        ]),
      ),
    );
    const p = new OpenAICompatibleProvider("https://z/v1", "k", "glm-5.3-flash");
    await expect(
      (async () => {
        for await (const _ of p.chat(req({ maxTokens: 1024 }))) void _;
      })(),
    ).rejects.toThrow("max_tokens=1024");
  });

  it("推理模型既有 reasoning_content 又有正文 content → 只产出正文，不混入思考过程", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        sseResponse([
          'data: {"choices":[{"delta":{"reasoning_content":"内部思考"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"最终答复"}}]}\n\n',
          "data: [DONE]\n\n",
        ]),
      ),
    );
    const p = new OpenAICompatibleProvider("https://z/v1", "k", "glm-5.3-flash");
    let out = "";
    for await (const d of p.chat(req())) out += d.text;
    expect(out).toBe("最终答复");
  });

  it("SSE 内嵌 error 帧或 HTTP 200 application/json 错误体 → 直接抛出端点错误原文", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        sseResponse(['data: {"error":{"message":"upstream rate limited"}}\n\n']),
      ),
    );
    const p = new OpenAICompatibleProvider("https://z/v1", "k", "m");
    await expect(
      (async () => {
        for await (const _ of p.chat(req())) void _;
      })(),
    ).rejects.toThrow("upstream rate limited");

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response('{"error":{"message":"quota exceeded"}}', {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    await expect(
      (async () => {
        for await (const _ of p.chat(req())) void _;
      })(),
    ).rejects.toThrow("quota exceeded");
  });

  it("HTTP 200 非流式 application/json 完整回包 → 照常产出正文", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response('{"choices":[{"message":{"content":"直出回复"},"finish_reason":"stop"}]}', {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    const p = new OpenAICompatibleProvider("https://z/v1", "k", "m");
    let out = "";
    for await (const d of p.chat(req())) out += d.text;
    expect(out).toBe("直出回复");
  });
});
