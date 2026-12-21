// 上下文压缩的纯逻辑测试（2026-12-18 用户需求「聊天要支持自动压缩上下文」）。
//
// 钉住：
// 1. 规模估算：中日韩字符按 1 个 token、其它按 4 字符 1 个 token；图片按固定分量；
// 2. 预算：模型上下文 − 单次回复上限 − 系统提示与工具定义的余量，且不低于一个下限；
// 3. 触发：到预算的 80% 才压；压到 50% 为止；
// 4. 边界：只在「用户轮」处切开（不打断 命令调用 → 结果 的链）；至少保留最近两轮
//    问答的原文；已压缩过的轮次不再重复压；
// 5. 摘要请求：不带图片（用占位）、每轮过长先截断、超出输入上限的轮次不进摘要
//    （也就不被标记为已压缩——留给下一次）；旧摘要一并带入；
// 6. 端点「超长」报错的识别：只认 4xx 且报错提到上下文 / token 上限。
import { beforeEach, describe, expect, it } from "vitest";
import i18n from "../i18n";
import {
  COMPACT_AT_RATIO,
  COMPACT_TO_RATIO,
  DEFAULT_CONTEXT_WINDOW,
  IMAGE_TOKENS,
  MIN_KEEP_EXCHANGES,
  SYSTEM_RESERVE_TOKENS,
  applyCompaction,
  buildSummaryRequest,
  contextBudget,
  estimateTokens,
  estimateTurnTokens,
  historyTokens,
  isContextLengthError,
  planCompaction,
} from "./compaction";

type Call = { id: string; name: string; arguments: string };
type T = { role: "user" | "assistant" | "tool"; content: string; compacted?: boolean; toolCallId?: string; toolCalls?: Call[] };

const user = (content: string, extra: Partial<T> = {}): T => ({ role: "user", content, ...extra });
const assistant = (content: string, extra: Partial<T> = {}): T => ({ role: "assistant", content, ...extra });
const tool = (content: string, toolCallId: string): T => ({ role: "tool", content, toolCallId });

beforeEach(async () => {
  await i18n.changeLanguage("zh-CN");
});

describe("规模估算", () => {
  it("中日韩字符按 1 个 token、其它按 4 字符 1 个 token", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcdefg")).toBe(2);
    expect(estimateTokens("中文")).toBe(2);
    expect(estimateTokens("中文abcd")).toBe(3);
  });

  it("一轮的分量 = 正文 + 文本文件内容 + 图片固定分量", () => {
    expect(estimateTurnTokens(user("abcd"))).toBe(1);
    expect(
      estimateTurnTokens({
        role: "user",
        content: "abcd",
        attachments: [
          { kind: "file", name: "a.yaml", size: 8, content: "12345678" },
          { kind: "image", mimeType: "image/png", data: "AAAA" },
        ],
      } as T),
    ).toBe(1 + 2 + IMAGE_TOKENS);
  });

  it("历史总量 = 各轮之和", () => {
    expect(historyTokens([user("abcd"), assistant("efgh")])).toBe(2);
  });
});

describe("预算", () => {
  it("预算 = 上下文 − 单次回复上限 − 系统提示与工具定义的余量", () => {
    expect(contextBudget(32768, 4096)).toBe(32768 - 4096 - SYSTEM_RESERVE_TOKENS);
  });

  it("上下文很小或没填时也不会算出负数 / 零：至少留一小段给历史", () => {
    expect(contextBudget(0, 4096)).toBeGreaterThan(0);
    expect(contextBudget(4096, 4096)).toBeGreaterThan(0);
    expect(DEFAULT_CONTEXT_WINDOW).toBe(32768);
  });
});

describe("触发与边界", () => {
  // 每轮正文 4000 字符 = 1000 token；预算 10000 token：8000 触发、压到 5000 以内
  const tokens = (t: T) => estimateTurnTokens(t as never);
  const big = (c: string) => c.repeat(4000);

  it("没到 80% 不压", () => {
    const turns = [user(big("a")), assistant(big("b")), user(big("c")), assistant(big("d")), user(big("e")), assistant(big("f")), user(big("g"))];
    expect(historyTokens(turns)).toBe(7000);
    expect(planCompaction(turns, tokens, 10000)).toBeNull();
  });

  it("到了 80%：从最早的一轮问答开始压，压到 50% 以内为止，最近的保留原文", () => {
    const turns = [user(big("a")), assistant(big("b")), user(big("c")), assistant(big("d")), user(big("e")), assistant(big("f")), user(big("g")), assistant(big("h")), user(big("i"))];
    expect(historyTokens(turns)).toBe(9000);
    const plan = planCompaction(turns, tokens, 10000);
    expect(plan).not.toBeNull();
    // 压掉前两轮问答（4 条）后剩 5000，正好 ≤ 50%
    expect(plan!.toCompact).toEqual(turns.slice(0, 4));
    expect(plan!.kept).toEqual(turns.slice(4));
    expect(plan!.kept[0].role).toBe("user");
  });

  it("至少保留最近两轮问答的原文：再长也不压它们", () => {
    // 5 条 = 5000 token；预算 3000：2400 触发——只压得动第一轮问答
    const turns = [user(big("a")), assistant(big("b")), user(big("c")), assistant(big("d")), user(big("e"))];
    const plan = planCompaction(turns, tokens, 3000);
    expect(plan!.toCompact).toEqual(turns.slice(0, 2));
    expect(plan!.kept.filter((t) => t.role === "user")).toHaveLength(2);
    expect(MIN_KEEP_EXCHANGES).toBe(2);
  });

  it("只有两轮问答时不压（没有可压的）", () => {
    const turns = [user(big("a")), assistant(big("b")), user(big("c")), assistant(big("d"))];
    expect(planCompaction(turns, tokens, 3000)).toBeNull();
  });

  it("命令调用 → 结果的链不被切开：切点只落在用户轮上", () => {
    const chain = assistant("", { toolCalls: [{ id: "c1", name: "run", arguments: "{}" }] });
    const turns: T[] = [
      user(big("a")), assistant(big("b")),
      user(big("c")), chain, tool(big("t"), "c1"), assistant(big("d")),
      user(big("e")), assistant(big("f")),
      user(big("g")), assistant(big("h")),
    ];
    const plan = planCompaction(turns, tokens, 6000)!;
    // 压掉第 2 轮问答时，连同它的 命令调用 + 结果 一起压；切点在 user(e) 之前
    expect(plan.toCompact).toEqual(turns.slice(0, 6));
    expect(plan.kept[0]).toBe(turns[6]);
    // 被压的那段里，每个 tool 结果的前一条都还在同一段里（没有孤儿）
    const ids = new Set(plan.toCompact.flatMap((t) => (t.toolCalls ?? []).map((c) => c.id)));
    expect(plan.toCompact.filter((t) => t.role === "tool").every((t) => ids.has(t.toolCallId!))).toBe(true);
  });

  it("已压缩过的轮次不重复压，也不计入是否需要压缩", () => {
    const done = { ...user(big("a")), compacted: true };
    const turns: T[] = [done, { ...assistant(big("b")), compacted: true }, user(big("c")), assistant(big("d")), user(big("e")), assistant(big("f")), user(big("g")), assistant(big("h")), user(big("i"))];
    const plan = planCompaction(turns, tokens, 5000)!;
    expect(plan.toCompact.every((t) => !t.compacted)).toBe(true);
    expect(plan.toCompact[0]).toBe(turns[2]);
  });

  it("比例常量就是 80% 与 50%", () => {
    expect(COMPACT_AT_RATIO).toBe(0.8);
    expect(COMPACT_TO_RATIO).toBe(0.5);
  });
});

describe("标记压缩结果", () => {
  it("被压的轮次打上标记（原对象不动），返回新的历史与摘要状态", () => {
    const a = user("q1");
    const b = assistant("a1");
    const c = user("q2");
    const out = applyCompaction([a, b, c], [a, b], "摘要正文", { summary: "旧摘要", turns: 2 });
    expect(a.compacted).toBeUndefined();
    expect(out.turns.map((t) => t.compacted === true)).toEqual([true, true, false]);
    expect(out.state).toEqual({ summary: "摘要正文", turns: 4 });
  });

  it("第一次压缩：没有旧状态", () => {
    const a = user("q1");
    const out = applyCompaction([a], [a], "摘要", null);
    expect(out.state).toEqual({ summary: "摘要", turns: 1 });
  });
});

describe("摘要请求", () => {
  it("指令在 system；对话在同一条 user 消息里；带角色标签", () => {
    const req = buildSummaryRequest(null, [user("第一个问题"), assistant("第一个回答"), user("第二个问题")], { maxInputTokens: 10000 });
    expect(req.system).toContain("摘要");
    expect(req.messages).toHaveLength(1);
    const m = req.messages[0];
    expect(m.role).toBe("user");
    expect(typeof m.content).toBe("string");
    const text = m.content as string;
    expect(text).toContain("用户：");
    expect(text).toContain("第一个问题");
    expect(text).toContain("助手：");
    expect(text).toContain("第二个问题");
    expect(req.covered).toHaveLength(3);
  });

  it("图片不进摘要请求（用占位）；文本文件内容带上并标注文件名", () => {
    const turn = {
      role: "user",
      content: "看看这个",
      attachments: [
        { kind: "image", mimeType: "image/png", data: "iVBORw==", name: "shot.png" },
        { kind: "file", name: "deploy.yaml", size: 7, content: "a: b\nrep: 1\n" },
      ],
    } as T;
    const req = buildSummaryRequest(null, [turn], { maxInputTokens: 10000 });
    const text = req.messages[0].content as string;
    expect(text).not.toContain("iVBORw==");
    expect(text).toContain("（图片）");
    expect(text).toContain("deploy.yaml");
    expect(text).toContain("a: b");
  });

  it("旧摘要放在对话前面，供合并成新摘要", () => {
    const req = buildSummaryRequest("旧摘要内容", [user("q"), assistant("a")], { maxInputTokens: 10000 });
    const text = req.messages[0].content as string;
    expect(text.indexOf("旧摘要内容")).toBeLessThan(text.indexOf("用户："));
    expect(text).toContain("旧摘要内容");
  });

  it("单轮过长先截断（带标记）", () => {
    const long = "x".repeat(20000);
    const req = buildSummaryRequest(null, [user(long), assistant("ok")], { maxInputTokens: 100000 });
    const text = req.messages[0].content as string;
    expect(text.length).toBeLessThan(20000);
    expect(text).toContain("已截断");
  });

  it("超出输入上限的轮次不进摘要，也不算被覆盖（留给下一次）", () => {
    const turns = [user("a".repeat(3000)), assistant("b".repeat(3000)), user("c".repeat(3000)), assistant("d".repeat(3000))];
    const req = buildSummaryRequest(null, turns, { maxInputTokens: 2000 });
    expect(req.covered.length).toBeLessThan(4);
    expect(req.covered.length).toBeGreaterThan(0);
    // 覆盖的总是最靠前的那几轮
    expect(req.covered[req.covered.length - 1]).toBe(turns[req.covered.length - 1]);
    // 覆盖段不在 tool 结果处断开：最后一条被覆盖的不能是「后面还有它的命令调用」的助手轮
    const last = req.covered[req.covered.length - 1];
    expect(last.role).not.toBe("tool");
  });

  it("工具结果带工具名标签", () => {
    const req = buildSummaryRequest(null, [user("q"), assistant("", { toolCalls: [{ id: "c1", name: "ottr_exec_command", arguments: "{}" }] }), { ...tool("输出", "c1"), toolName: "ottr_exec_command" } as T, assistant("结论")], { maxInputTokens: 10000 });
    const text = req.messages[0].content as string;
    expect(text).toContain("工具结果");
    expect(text).toContain("ottr_exec_command");
    expect(text).toContain("输出");
  });
});

describe("端点「超长」报错的识别", () => {
  it("4xx 且提到上下文 / token 上限 → 是", () => {
    expect(isContextLengthError("HTTP 400: This model's maximum context length is 128000 tokens. However, you requested 150000 tokens")).toBe(true);
    expect(isContextLengthError("HTTP 400: context_length_exceeded")).toBe(true);
    expect(isContextLengthError("HTTP 400: prompt is too long: 25000 tokens > 20000 maximum")).toBe(true);
    expect(isContextLengthError("HTTP 400: input length exceeds context length")).toBe(true);
  });

  it("4xx 但与长度无关 → 不是", () => {
    expect(isContextLengthError("HTTP 400: [1214] messages 参数非法")).toBe(false);
    expect(isContextLengthError("HTTP 400: Invalid value: 'image_url'")).toBe(false);
    expect(isContextLengthError("HTTP 401: invalid api key")).toBe(false);
  });

  it("5xx 或非字符串 → 不是", () => {
    expect(isContextLengthError("HTTP 500: context length service error")).toBe(false);
    expect(isContextLengthError(undefined)).toBe(false);
    expect(isContextLengthError(new Error("HTTP 400: context length"))).toBe(false);
  });
});
