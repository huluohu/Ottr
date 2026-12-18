// 附件在发送流程里的行为（2026-12-18「问 Ottr 支持粘贴、拖入和选择图片与文本类文件」）。
//
// 钉住：
// 1. 待发区：加入 / 移除 / 上限提示 / 新对话清空；
// 2. 发送：文本文件的内容并入用户消息正文（照常脱敏）、图片按协议分段带上；
//    发送后待发区清空，历史里的那一轮只存问题 + 附件（气泡不显示文件全文）；
// 3. 只有附件、没有文字也能发；
// 4. 追问时历史里的图片照带（模型要能接着看）；
// 5. 模型不支持看图：端点 4xx 且提到图片 → 那一轮撤回，文字与附件回到输入区，
//    给出专门提示；用户已在设置里标记「支持图片」时不这样判（按原始错误显示）；
// 6. 历史封顶按附件的实际分量算（大文件 / 图片占预算），老的超重轮先被裁掉。
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { invoke } from "@tauri-apps/api/core";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import i18n from "../i18n";
import { type AttachmentDraft, MAX_IMAGES, MAX_IMAGE_BYTES } from "./attachments";
import { capHistory, useAiStore } from "./aiStore";
import { setNotifyPorts, resetRateLimiter } from "../notify/core";

const mockedInvoke = invoke as unknown as Mock;
const fetchMock = vi.fn();

function sseOk(text: string): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`),
      );
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(stream, { status: 200 });
}

function httpError(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { message } }), { status });
}

function mockBackend(providers: unknown[]) {
  mockedInvoke.mockImplementation((cmd: string, args?: { key?: string }) => {
    switch (cmd) {
      case "settings_get":
        if (args?.key === "ai_providers") return Promise.resolve(providers);
        if (args?.key === "ai.enabled") return Promise.resolve(true);
        if (args?.key === "redaction") return Promise.resolve({ hostname: true, custom: [] });
        if (args?.key === "ai.max_tokens") return Promise.resolve(1024);
        return Promise.resolve(null);
      case "secret_get":
        return Promise.resolve("sk-test");
      case "session_tail":
        return Promise.resolve("tail\n");
      case "hosts_get":
        return Promise.resolve(null);
      default:
        return Promise.resolve(null);
    }
  });
}

const PROVIDER = {
  id: "p1",
  name: "DeepSeek",
  kind: "openai-compatible",
  baseURL: "https://api.deepseek.com",
  model: "deepseek-chat",
};

const img = (id: string, size = 1000): AttachmentDraft => ({
  id,
  kind: "image",
  name: `${id}.png`,
  size,
  mimeType: "image/png",
  data: "iVBORw0KGgo=",
  content: "",
});

const file = (id: string, content: string): AttachmentDraft => ({
  id,
  kind: "file",
  name: `${id}.yaml`,
  size: content.length,
  mimeType: "",
  data: "",
  content,
});

/** 第 n 次请求的 messages（跳过 system）。 */
function requestMessages(n: number): Record<string, unknown>[] {
  const init = fetchMock.mock.calls[n]?.[1] as RequestInit;
  const body = JSON.parse(init.body as string) as { messages: Record<string, unknown>[] };
  return body.messages.filter((m) => m.role !== "system");
}

function openAsk() {
  useAiStore.getState().openAsk({ kind: "ask", sessionId: "tab-1", rustId: "pty-1", hostId: 7, hostName: "web-01" });
}

async function waitForDone() {
  await vi.waitFor(() => {
    expect(useAiStore.getState().sessions["tab-1"]?.status).toBe("done");
  });
}

beforeEach(async () => {
  await i18n.changeLanguage("zh-CN");
  mockedInvoke.mockReset();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  mockBackend([PROVIDER]);
  useAiStore.setState({ sessions: {} });
  resetRateLimiter();
  setNotifyPorts({ now: () => 0, focused: () => false, system: async () => {} });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("待发区", () => {
  it("加入与移除", () => {
    openAsk();
    const st = useAiStore.getState();
    expect(st.addAttachment("tab-1", img("a"))).toBe(true);
    expect(st.addAttachment("tab-1", file("f", "x"))).toBe(true);
    expect(useAiStore.getState().sessions["tab-1"]?.pendingAttachments?.map((a) => a.id)).toEqual(["a", "f"]);
    useAiStore.getState().removeAttachment("tab-1", "a");
    expect(useAiStore.getState().sessions["tab-1"]?.pendingAttachments?.map((a) => a.id)).toEqual(["f"]);
  });

  it("超过数量上限：那一条不加，待发区不变，给出原因", () => {
    openAsk();
    for (let i = 0; i < MAX_IMAGES; i++) useAiStore.getState().addAttachment("tab-1", img(`i${i}`));
    expect(useAiStore.getState().addAttachment("tab-1", img("over"))).toBe(false);
    const st = useAiStore.getState().sessions["tab-1"];
    expect(st?.pendingAttachments).toHaveLength(MAX_IMAGES);
    expect(st?.attachNotice).toEqual({ key: "imageCount", name: "over.png" });
    useAiStore.getState().clearAttachNotice("tab-1");
    expect(useAiStore.getState().sessions["tab-1"]?.attachNotice).toBeNull();
  });

  it("单张图片超过 5 MB 不加", () => {
    openAsk();
    expect(useAiStore.getState().addAttachment("tab-1", img("big", MAX_IMAGE_BYTES + 1))).toBe(false);
    expect(useAiStore.getState().sessions["tab-1"]?.attachNotice?.key).toBe("imageBytes");
  });

  it("面板没打开时拒收（不留幽灵状态）", () => {
    expect(useAiStore.getState().addAttachment("tab-1", img("a"))).toBe(false);
    expect(useAiStore.getState().sessions["tab-1"]).toBeUndefined();
  });

  it("新对话清空待发区", () => {
    openAsk();
    useAiStore.getState().addAttachment("tab-1", img("a"));
    useAiStore.getState().newConversation("tab-1");
    expect(useAiStore.getState().sessions["tab-1"]?.pendingAttachments).toEqual([]);
  });
});

describe("发送", () => {
  it("文本文件并入正文（照常脱敏）、图片按协议分段带上；待发区清空", async () => {
    fetchMock.mockResolvedValue(sseOk("配置里的地址写错了。"));
    openAsk();
    useAiStore.getState().addAttachment("tab-1", img("shot"));
    useAiStore.getState().addAttachment("tab-1", file("deploy", "host: 10.1.2.3\nport: 8080\n"));
    await useAiStore.getState().run("tab-1", "这个配置哪里写错了？");
    await waitForDone();

    const last = requestMessages(0)[requestMessages(0).length - 1] as { role: string; content: { type: string; text?: string; image_url?: { url: string } }[] };
    expect(last.role).toBe("user");
    expect(last.content[0].type).toBe("text");
    const text = last.content[0].text ?? "";
    expect(text).toContain("这个配置哪里写错了？");
    expect(text).toContain("deploy.yaml");
    expect(text).toContain("port: 8080");
    expect(text).toContain("[REDACTED_IPV4_1]");
    expect(text).not.toContain("10.1.2.3");
    expect(last.content[1]).toEqual({ type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } });

    const st = useAiStore.getState().sessions["tab-1"];
    expect(st?.pendingAttachments).toEqual([]);
    const turn = st?.messages[0];
    expect(turn?.role).toBe("user");
    // 历史里那一轮：正文只有问题，附件另存（气泡不铺开文件全文），文件内容已脱敏
    expect(turn?.retryContent).toBe("这个配置哪里写错了？");
    expect(turn?.content).not.toContain("port: 8080");
    expect(turn?.attachments?.map((a) => a.kind)).toEqual(["image", "file"]);
    expect(turn?.attachments?.[1]).toMatchObject({ kind: "file", name: "deploy.yaml" });
    expect((turn?.attachments?.[1] as { content: string }).content).toContain("[REDACTED_IPV4_1]");
  });

  it("只有附件、没有文字也能发；没有文字时 text 段用占位词", async () => {
    fetchMock.mockImplementation(async () => sseOk("看到了。"));
    openAsk();
    // 首轮：没有问题文字，只有自动附带的终端输出作上下文
    useAiStore.getState().addAttachment("tab-1", img("first"));
    await useAiStore.getState().run("tab-1", "");
    await waitForDone();
    const first = requestMessages(0)[requestMessages(0).length - 1] as { content: { type: string; text?: string }[] };
    expect(first.content[0].type).toBe("text");
    expect(first.content[1].type).toBe("image_url");
    // 追问轮：只有图片、上下文也为空 → text 段是占位词（空 text 段会被部分端点拒）
    useAiStore.getState().addAttachment("tab-1", img("only"));
    await useAiStore.getState().run("tab-1", "");
    await waitForDone();
    const last = requestMessages(1)[requestMessages(1).length - 1] as { content: { type: string; text?: string }[] };
    expect(last.content[0]).toEqual({ type: "text", text: "(image)" });
    expect(last.content[1].type).toBe("image_url");
  });

  it("追问时历史里的图片照带", async () => {
    fetchMock.mockImplementation(async () => sseOk("好的。"));
    openAsk();
    useAiStore.getState().addAttachment("tab-1", img("shot"));
    await useAiStore.getState().run("tab-1", "这张图什么意思？");
    await waitForDone();
    await useAiStore.getState().run("tab-1", "换个角度再看呢？");
    await waitForDone();
    const second = requestMessages(1);
    const historyUser = second[0] as { content: { type: string }[] };
    expect(historyUser.content.some((p) => p.type === "image_url")).toBe(true);
    expect(second[second.length - 1]).toMatchObject({ role: "user", content: "换个角度再看呢？" });
  });
});

describe("模型不支持看图", () => {
  it("端点 4xx 且提到图片：那一轮撤回，文字与附件回到输入区，给出专门提示", async () => {
    fetchMock.mockResolvedValue(httpError(400, "Invalid value: 'image_url'. Supported values are: 'text'"));
    openAsk();
    useAiStore.getState().addAttachment("tab-1", img("shot"));
    await useAiStore.getState().run("tab-1", "这个报错是什么原因？");
    await vi.waitFor(() => {
      expect(useAiStore.getState().sessions["tab-1"]?.status).toBe("error");
    });
    const st = useAiStore.getState().sessions["tab-1"];
    expect(st?.errorKind).toBe("imageUnsupported");
    expect(st?.messages).toEqual([]);
    expect(st?.draft).toBe("这个报错是什么原因？");
    expect(st?.pendingAttachments?.map((a) => a.kind + ":" + a.name)).toEqual(["image:shot.png"]);
  });

  it("与图片无关的 400：照常显示原始错误，不撤回", async () => {
    fetchMock.mockResolvedValue(httpError(400, "[1214] messages 参数非法"));
    openAsk();
    useAiStore.getState().addAttachment("tab-1", img("shot"));
    await useAiStore.getState().run("tab-1", "这个报错是什么原因？");
    await vi.waitFor(() => {
      expect(useAiStore.getState().sessions["tab-1"]?.status).toBe("error");
    });
    const st = useAiStore.getState().sessions["tab-1"];
    expect(st?.errorKind).toBe("request");
    expect(st?.error).toContain("1214");
    expect(st?.messages).toHaveLength(1);
    expect(st?.pendingAttachments).toEqual([]);
  });

  it("设置里已标记「支持图片」：同样的报错按原始错误显示，不当成不支持看图", async () => {
    mockBackend([{ ...PROVIDER, supportsImages: true }]);
    fetchMock.mockResolvedValue(httpError(400, "image too large"));
    openAsk();
    useAiStore.getState().addAttachment("tab-1", img("shot"));
    await useAiStore.getState().run("tab-1", "看看这张图");
    await vi.waitFor(() => {
      expect(useAiStore.getState().sessions["tab-1"]?.status).toBe("error");
    });
    const st = useAiStore.getState().sessions["tab-1"];
    expect(st?.errorKind).toBe("request");
    expect(st?.error).toContain("image too large");
  });

  it("没有图片的请求即使报错提到图片也不走这条提示", async () => {
    fetchMock.mockResolvedValue(httpError(400, "image"));
    openAsk();
    await useAiStore.getState().run("tab-1", "你好");
    await vi.waitFor(() => {
      expect(useAiStore.getState().sessions["tab-1"]?.status).toBe("error");
    });
    expect(useAiStore.getState().sessions["tab-1"]?.errorKind).toBe("request");
  });
});

describe("历史封顶按附件的实际分量算", () => {
  it("带大文件的老轮次先被裁掉（文件内容计入字符预算）", () => {
    const turns = [
      { role: "user" as const, content: "q1" },
      { role: "assistant" as const, content: "a1" },
      {
        role: "user" as const,
        content: "q2",
        attachments: [{ kind: "file" as const, name: "big.log", size: 20000, content: "x".repeat(20000) }],
      },
      { role: "assistant" as const, content: "a2" },
      { role: "user" as const, content: "q3" },
    ];
    expect(capHistory(turns).map((t) => t.content)).toEqual(["q3"]);
  });

  it("图片按固定分量计入（多张老图片不会被一直拖着）", () => {
    const withImages = {
      role: "user" as const,
      content: "q2",
      attachments: Array.from({ length: 6 }, () => ({ kind: "image" as const, mimeType: "image/png", data: "AAAA" })),
    };
    const turns = [
      { role: "user" as const, content: "q1" },
      { role: "assistant" as const, content: "a1" },
      withImages,
      { role: "assistant" as const, content: "a2" },
      { role: "user" as const, content: "q3" },
    ];
    expect(capHistory(turns).map((t) => t.content)).toEqual(["q3"]);
  });

  it("小附件不影响封顶（字符预算够用就全留）", () => {
    const turns = [
      { role: "user" as const, content: "q1" },
      {
        role: "assistant" as const,
        content: "a1",
        attachments: [{ kind: "file" as const, name: "small.txt", size: 10, content: "0123456789" }],
      },
      { role: "user" as const, content: "q2" },
    ];
    expect(capHistory(turns)).toHaveLength(3);
  });
});
