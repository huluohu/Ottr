// 上下文压缩在发送链路里的行为（2026-12-18 用户需求「聊天要支持自动压缩上下文」）。
//
// 钉住：
// 1. 到预算 80%：发送前先让模型把最早的问答写成摘要；随后的请求里系统提示带
//    「此前对话摘要」，被压的轮次不再逐字发送；界面上历史仍在（打标记）；
// 2. 摘要请求：不带工具、不带图片（占位）；用的是同一个模型；
// 3. 开关关着：一切如旧（不发摘要请求）；
// 4. 压缩失败（端点 500 / 空摘要）：回退到原来的硬截断，对话照常进行；
// 5. 端点报「超长」：即使本地估算没到线，也立即压缩并重发一次；再失败就照常报错；
// 6. 追问时摘要一直在；再次压缩把新旧摘要合成一份、累计轮数；
// 7. 新对话复位。
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { invoke } from "@tauri-apps/api/core";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import i18n from "../i18n";
import { useAiStore, systemPrompt, type AskRequest } from "./aiStore";
import { setNotifyPorts, resetRateLimiter } from "../notify/core";
import { useSessionStore, type Session } from "../session/SessionStore";

const mockedInvoke = invoke as unknown as Mock;
const fetchMock = vi.fn();

function sse(text: string): Response {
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

function error(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { message } }), { status });
}

type Body = { model: string; messages: { role: string; content: unknown }[]; tools?: unknown };

/** 请求分流的假端点：摘要请求（系统提示含「摘要」）回 SUM；其余按 `main` 的策略。 */
const SUM = "【摘要】用户在排查磁盘问题，已确认日志占满。";
function endpoint(opts: {
  main: () => Response | Promise<Response>;
  summary?: () => Response | Promise<Response>;
}) {
  const bodies: Body[] = [];
  fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string) as Body;
    bodies.push(body);
    const system = body.messages.find((m) => m.role === "system");
    if (typeof system?.content === "string" && system.content.includes("对话摘要助手")) {
      return opts.summary ? opts.summary() : sse(SUM);
    }
    return opts.main();
  });
  return bodies;
}

const PROVIDER = {
  id: "p1",
  name: "DeepSeek",
  kind: "openai-compatible",
  baseURL: "https://api.deepseek.com",
  model: "deepseek-chat",
  // 上下文很小，让压缩早早触发：预算 = 4096 − 1024 − 4096 → 负数 → 取下限 2048；80% = 1638 token
  contextWindow: 4096,
};
const BIG_PROVIDER = { ...PROVIDER, contextWindow: 128000 };

/** invoke 的入参（用到的几把键）。 */
type InvokeArgs = { key?: string; target?: Record<string, unknown> };

function mockBackend(providers: unknown[], over: Record<string, unknown> = {}) {
  mockedInvoke.mockImplementation((cmd: string, args?: InvokeArgs) => {
    switch (cmd) {
      case "settings_get":
        if (args?.key === "ai_providers") return Promise.resolve(providers);
        if (args?.key != null && args.key in over) return Promise.resolve(over[args.key]);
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
      // 带主机工具的提问（见「带工具时的真实顺序」）：目标会话打开诊断范围 + 取上下文
      case "ai_scope_open":
        return Promise.resolve({
          ...args?.target,
          scopeId: "scope-tab-1",
          endpoint: "10.0.0.1:22",
          username: "deploy",
        });
      case "ai_scope_context":
        return Promise.resolve({ tail: "终端输出尾部", notes: null });
      case "mcp_servers_list":
        return Promise.resolve([]);
      default:
        return Promise.resolve(null);
    }
  });
}

/** 每条 3000 个英文字符 ≈ 750 token。 */
const say = (c: string) => c.repeat(3000);

function openAsk() {
  useAiStore
    .getState()
    .openAsk({ kind: "ask", sessionId: "tab-1", rustId: "pty-1", hostId: 7, hostName: "web-01" });
}

/** 像真机上的主机 / 本地会话那样带着工具提问：会话在、目标在，请求里才有 tools。 */
function openAskWithHostTools() {
  const session: Session = {
    id: "tab-1",
    hostId: 7,
    hostName: "web-01",
    address: "10.0.0.1",
    port: 22,
    username: "deploy",
    protocol: "ssh",
    jumpChainId: null,
    status: "connected",
    rustId: "pty-1",
    attempt: 0,
    lastError: null,
    nextRetryAt: null,
    paneOf: null,
    encoding: "utf-8",
    encodingOverride: "utf-8",
    encodingHint: null,
    isProduction: false,
    connectionEpoch: 1,
  };
  useSessionStore.setState({ sessions: [session], activeId: "tab-1", activePane: {} });
  useAiStore.getState().openAsk({
    kind: "ask",
    sessionId: "tab-1",
    rustId: "pty-1",
    hostId: 7,
    hostName: "web-01",
    target: {
      paneSessionId: "tab-1",
      rootTabId: "tab-1",
      rustId: "pty-1",
      connectionEpoch: 1,
      kind: "ssh",
      hostId: 7,
    },
  });
}

async function waitForDone() {
  await vi.waitFor(() => {
    expect(useAiStore.getState().sessions["tab-1"]?.status).toBe("done");
  });
}

async function ask(text: string) {
  await useAiStore.getState().run("tab-1", text);
  await waitForDone();
}

/** 以「出错」收尾的提问。 */
async function askExpectingError(text: string) {
  await useAiStore.getState().run("tab-1", text);
  await vi.waitFor(() => expect(slice()?.status).toBe("error"));
}

function mainRequests(bodies: Body[]): Body[] {
  return bodies.filter((b) => {
    const s = b.messages.find((m) => m.role === "system");
    return !(typeof s?.content === "string" && s.content.includes("对话摘要助手"));
  });
}

function summaryRequests(bodies: Body[]): Body[] {
  return bodies.filter((b) => !mainRequests(bodies).includes(b));
}

function slice() {
  return useAiStore.getState().sessions["tab-1"];
}

const REQ: AskRequest = { kind: "ask", sessionId: "tab-1", rustId: "pty-1", hostId: 7, hostName: "web-01" };

beforeEach(async () => {
  await i18n.changeLanguage("zh-CN");
  mockedInvoke.mockReset();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  mockBackend([PROVIDER]);
  useAiStore.setState({ sessions: {} });
  resetRateLimiter();
  setNotifyPorts({ now: () => 0, focused: () => false, system: async () => {} });
  openAsk();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("发送前自动压缩", () => {
  it("到 80%：先发摘要请求，再发不带被压轮次的请求；历史仍在、打了标记", async () => {
    const bodies = endpoint({ main: () => sse("好。") });
    await ask(say("a"));
    await ask(say("b"));
    expect(summaryRequests(bodies)).toHaveLength(0);
    // 第三问：a/b 两轮 + 新问题 = 3750 token > 1638 → 压掉第一轮
    await ask(say("c"));
    const sums = summaryRequests(bodies);
    expect(sums).toHaveLength(1);
    // 摘要请求：同一个模型；不带工具；对话在一条 user 消息里，含第一轮的问答
    expect(sums[0].model).toBe("deepseek-chat");
    expect(sums[0].tools).toBeUndefined();
    expect(sums[0].messages[0].role).toBe("system");
    expect(sums[0].messages[0].content as string).toContain("对话摘要助手");
    const transcript = JSON.stringify(sums[0].messages);
    expect(transcript).toContain(say("a"));
    expect(transcript).toContain("好。");
    // 主请求：系统提示带摘要；只发第二轮 + 新问题（第一轮不再逐字发）
    const main = mainRequests(bodies);
    expect(main).toHaveLength(3);
    const system = main[2].messages.find((m) => m.role === "system")?.content as string;
    expect(system).toContain("此前对话摘要");
    expect(system).toContain("日志占满");
    expect(JSON.stringify(main[2].messages)).not.toContain(say("a"));
    expect(main[2].messages.filter((m) => m.role === "user")).toHaveLength(2);
    // 界面历史：都在；第一轮两条打了标记
    const st = slice();
    expect(st?.messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant", "user", "assistant"]);
    expect(st?.messages.map((m) => m.compacted === true)).toEqual([true, true, false, false, false, false]);
    expect(st?.compaction).toEqual({ summary: SUM, turns: 2 });
    expect(st?.compacting).toBe(false);
  });

  it("没到 80% 不压", async () => {
    const bodies = endpoint({ main: () => sse("好。") });
    await ask("短问题一");
    await ask("短问题二");
    expect(summaryRequests(bodies)).toHaveLength(0);
    expect(slice()?.compaction).toBeNull();
  });

  it("摘要请求不带图片（用占位）", async () => {
    const bodies = endpoint({ main: () => sse("好。") });
    useAiStore.getState().addAttachment("tab-1", {
      id: "i1",
      kind: "image",
      name: "shot.png",
      size: 4,
      mimeType: "image/png",
      data: "iVBORw0KGgoSECRET",
      content: "",
    });
    await ask(say("a"));
    await ask(say("b"));
    await ask(say("c"));
    const summaryAll = JSON.stringify(summaryRequests(bodies)[0].messages);
    expect(summaryAll).not.toContain("SECRET");
    expect(summaryAll).toContain("（图片）");
  });

  it("追问时摘要一直在；再次压缩合并成一份、累计轮数", async () => {
    const bodies = endpoint({ main: () => sse("好。") });
    // 预算很小（2048）而每轮问答约 1500 token：从第 3 问起每一问都会压掉最早的一轮
    for (const c of ["a", "b", "c"]) await ask(say(c));
    expect(slice()?.compaction).toEqual({ summary: SUM, turns: 2 });
    // 第 4、5 问各再压一轮（都带着旧摘要去压，由模型合并成一份），累计 6 轮
    for (const c of ["d", "e"]) await ask(say(c));
    const sums = summaryRequests(bodies);
    expect(sums).toHaveLength(3);
    expect(JSON.stringify(sums[0].messages)).not.toContain(SUM);
    expect(JSON.stringify(sums[1].messages)).toContain(SUM);
    expect(JSON.stringify(sums[2].messages)).toContain(SUM);
    const st = slice();
    expect(st?.compaction?.turns).toBe(6);
    expect(st?.messages.filter((m) => m.compacted).length).toBe(6);
    // 最近两轮问答始终保留原文
    expect(st?.messages.filter((m) => !m.compacted).map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    const mains = mainRequests(bodies);
    const last = mains[mains.length - 1];
    const system = last.messages.find((m) => m.role === "system")?.content as string;
    expect(system.split("此前对话摘要")).toHaveLength(2);
    // 最后一问的请求里：被压的 6 轮都不在，只剩最近一轮问答 + 这一问
    expect(last.messages.filter((m) => m.role === "user")).toHaveLength(2);
    for (const gone of ["a", "b", "c"]) {
      expect(JSON.stringify(last.messages)).not.toContain(say(gone));
    }
    expect(JSON.stringify(last.messages)).toContain(say("d"));
    expect(JSON.stringify(last.messages)).toContain(say("e"));
  });
});

describe("开关与失败", () => {
  it("开关关着：不发摘要请求，一切如旧", async () => {
    mockBackend([PROVIDER], { "ai.compaction.enabled": false });
    const bodies = endpoint({ main: () => sse("好。") });
    for (const c of ["a", "b", "c"]) await ask(say(c));
    expect(summaryRequests(bodies)).toHaveLength(0);
    expect(slice()?.compaction).toBeNull();
    expect(slice()?.messages.some((m) => m.compacted)).toBe(false);
  });

  it("摘要请求失败（500）：回退硬截断，对话照常完成", async () => {
    const bodies = endpoint({ main: () => sse("好。"), summary: () => error(500, "boom") });
    for (const c of ["a", "b", "c"]) await ask(say(c));
    expect(slice()?.status).toBe("done");
    expect(slice()?.compaction).toBeNull();
    expect(slice()?.compacting).toBe(false);
    // 回退后主请求里没有摘要
    const mains = mainRequests(bodies);
    const last = mains[mains.length - 1];
    expect(JSON.stringify(last.messages)).not.toContain("此前对话摘要");
  });

  it("摘要为空：视为失败", async () => {
    endpoint({ main: () => sse("好。"), summary: () => sse("   ") });
    for (const c of ["a", "b", "c"]) await ask(say(c));
    expect(slice()?.status).toBe("done");
    expect(slice()?.compaction).toBeNull();
  });
});

describe("端点报「超长」", () => {
  it("本地没到线、端点却报超长：立即压缩并重发一次", async () => {
    mockBackend([BIG_PROVIDER]);
    let mainCalls = 0;
    const bodies = endpoint({
      main: () => {
        mainCalls += 1;
        // 第一问、第二问正常；第三问先报超长，压缩后重发成功
        return mainCalls === 3 ? error(400, "context_length_exceeded") : sse("好。");
      },
    });
    await ask(say("a"));
    await ask(say("b"));
    await ask(say("c"));
    expect(mainCalls).toBe(4);
    expect(summaryRequests(bodies)).toHaveLength(1);
    expect(slice()?.status).toBe("done");
    expect(slice()?.compaction).toEqual({ summary: SUM, turns: 2 });
    // 重发的那次：系统提示带摘要，第一轮不再逐字发
    const retried = mainRequests(bodies)[3];
    expect(retried.messages.find((m) => m.role === "system")?.content as string).toContain("此前对话摘要");
    expect(JSON.stringify(retried.messages)).not.toContain(say("a"));
  });

  it("压缩后重发仍报超长：照常报错，不无限重试", async () => {
    mockBackend([BIG_PROVIDER]);
    let mainCalls = 0;
    const bodies = endpoint({
      main: () => {
        mainCalls += 1;
        return mainCalls >= 3 ? error(400, "context_length_exceeded") : sse("好。");
      },
    });
    await ask(say("a"));
    await ask(say("b"));
    await askExpectingError(say("c"));
    expect(mainCalls).toBe(4);
    expect(summaryRequests(bodies)).toHaveLength(1);
    expect(slice()?.error).toContain("context_length_exceeded");
  });

  it("没有可压的轮次（才聊了一轮）：不压缩，直接报错", async () => {
    mockBackend([BIG_PROVIDER]);
    const bodies = endpoint({ main: () => error(400, "context_length_exceeded") });
    await askExpectingError("你好");
    expect(summaryRequests(bodies)).toHaveLength(0);
    expect(mainRequests(bodies)).toHaveLength(1);
  });
});

describe("带工具时的真实顺序（2026-12-21 真机走查）", () => {
  // 真机上主机 / 本地会话的请求都带工具。带工具的请求被端点以 400 拒绝时，provider 先按
  // 「端点不认 tools」降级重发一次（既有兜底，在本功能之前就有）；真端点因超长拒绝时，
  // 去掉工具那次同样失败，然后才走到「压缩后重发」。这里钉住这条顺序与请求数，
  // 免得兜底与压缩互相抢；也钉住边界情形不被改坏。
  const toolStates = (bodies: Body[]) => mainRequests(bodies).map((b) => (b.tools ? "tools" : "no-tools"));

  it("端点持续报超长：带工具 400 → 去工具 400 → 摘要 → 带摘要和工具重发成功", async () => {
    mockBackend([BIG_PROVIDER]);
    openAskWithHostTools();
    let mainCalls = 0;
    const bodies = endpoint({
      main: () => {
        mainCalls += 1;
        // 前两问正常；第三问带工具、去工具各被拒一次，压缩后重发成功
        return mainCalls === 3 || mainCalls === 4 ? error(400, "context_length_exceeded") : sse("好。");
      },
    });
    await ask(say("a"));
    await ask(say("b"));
    await ask(say("c"));
    expect(slice()?.status).toBe("done");
    expect(summaryRequests(bodies)).toHaveLength(1);
    expect(toolStates(bodies)).toEqual(["tools", "tools", "tools", "no-tools", "tools"]);
    const retried = mainRequests(bodies)[4];
    expect(retried.messages.find((m) => m.role === "system")?.content as string).toContain("此前对话摘要");
    expect(JSON.stringify(retried.messages)).not.toContain(say("a"));
    expect(slice()?.compaction).toEqual({ summary: SUM, turns: 2 });
  });

  it("压缩后重发仍报超长：带工具 400 → 去工具 400 → 摘要 → 带工具 400 → 去工具 400，报错收尾", async () => {
    mockBackend([BIG_PROVIDER]);
    openAskWithHostTools();
    let mainCalls = 0;
    const bodies = endpoint({
      main: () => {
        mainCalls += 1;
        return mainCalls <= 2 ? sse("好。") : error(400, "context_length_exceeded");
      },
    });
    await ask(say("a"));
    await ask(say("b"));
    await askExpectingError(say("c"));
    expect(mainCalls).toBe(6);
    expect(summaryRequests(bodies)).toHaveLength(1);
    expect(toolStates(bodies)).toEqual(["tools", "tools", "tools", "no-tools", "tools", "no-tools"]);
    expect(slice()?.error).toContain("context_length_exceeded");
  });

  it("边界：去掉工具后刚好放得下 → 走既有兜底，不压缩，本轮照常完成", async () => {
    mockBackend([BIG_PROVIDER]);
    openAskWithHostTools();
    let mainCalls = 0;
    const bodies = endpoint({
      main: () => {
        mainCalls += 1;
        return mainCalls === 3 ? error(400, "context_length_exceeded") : sse("好。");
      },
    });
    await ask(say("a"));
    await ask(say("b"));
    await ask(say("c"));
    expect(slice()?.status).toBe("done");
    expect(summaryRequests(bodies)).toHaveLength(0);
    expect(slice()?.compaction).toBeNull();
    expect(toolStates(bodies)).toEqual(["tools", "tools", "tools", "no-tools"]);
  });
});

describe("其它", () => {
  it("新对话复位压缩状态", async () => {
    endpoint({ main: () => sse("好。") });
    for (const c of ["a", "b", "c"]) await ask(say(c));
    expect(slice()?.compaction).not.toBeNull();
    useAiStore.getState().newConversation("tab-1");
    expect(slice()?.compaction).toBeNull();
    expect(slice()?.messages).toEqual([]);
  });

  it("系统提示：有摘要时追加一节，没有时与从前一样", () => {
    const plain = systemPrompt(REQ, false, false, false);
    expect(plain).not.toContain("此前对话摘要");
    const withSummary = systemPrompt(REQ, false, false, false, "摘要正文");
    expect(withSummary.startsWith(plain)).toBe(true);
    expect(withSummary).toContain("此前对话摘要");
    expect(withSummary).toContain("摘要正文");
  });
});
