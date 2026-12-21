// 上下文压缩（2026-12-18 用户需求「聊天要支持自动压缩上下文」）：纯逻辑。
//
// 此前的做法是硬截断——每次发送只带最近 8 轮、总量不超过约 1.6 万字，更早的对话
// 直接丢掉，模型「忘了」也没有任何提示。压缩把它改成：历史快到模型上下文上限时，
// 让模型把最早的若干轮问答写成一份**摘要**带在身上（放进系统提示），近期对话保留
// 原文；被压缩的轮次仍留在界面上，只是不再逐字发给模型。
//
// 口径（给用户的设计里写明的，改动前先对齐）：
// * 规模估算：中日韩字符按 1 个 token、其它按 4 字符 1 个 token，图片按固定分量——
//   只求量级对，不追求精确；
// * 预算 = 模型上下文 − 单次回复上限 − 系统提示与工具定义的余量；上下文没填按 32K；
// * 到预算的 80% 才压，压到 50% 以内为止；
// * 切点只落在「用户轮」上（不打断 命令调用 → 结果 的链），至少保留最近两轮问答
//   的原文；已压缩过的轮次不重复压；
// * 摘要请求不带图片（用占位）、每轮过长先截断；超出摘要输入上限的轮次不进摘要，
//   也就不被标记为已压缩（留给下一次）。
//
// 模型调用、状态与界面分别在 aiStore.ts / DiagnosePanel.tsx。
import i18n from "../i18n";
import type { ChatMessage } from "./provider";
import type { TurnAttachment } from "./attachments";

/** 模型上下文长度的缺省值（tokens）：没填按它算。 */
export const DEFAULT_CONTEXT_WINDOW = 32768;
/** 到预算的这个比例就压缩。 */
export const COMPACT_AT_RATIO = 0.8;
/** 压到预算的这个比例以内为止。 */
export const COMPACT_TO_RATIO = 0.5;
/** 一张图片折算的 token 数（各家看图模型对一张普通截图的量级）。 */
export const IMAGE_TOKENS = 1100;
/** 至少保留最近几轮问答的原文（再长也不压它们）。 */
export const MIN_KEEP_EXCHANGES = 2;
/** 系统提示与工具定义的余量（MCP 工具定义可能很长，先按常见量级留）。 */
export const SYSTEM_RESERVE_TOKENS = 4096;
/** 上下文再小，也至少留给历史的 token 数。 */
const MIN_HISTORY_BUDGET = 2048;
/** 摘要请求的输出上限。 */
export const SUMMARY_MAX_TOKENS = 1024;
/** 进摘要请求时单轮正文的截断长度（字符）。 */
const SUMMARY_TURN_CHARS = 6000;

const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff66-\uff9f\uac00-\ud7af]/g;

/** 粗估一段文字的 token 数（中日韩字符 1 个算 1 个 token，其它 4 字符算 1 个）。 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjk = (text.match(CJK) ?? []).length;
  return Math.ceil(cjk + (text.length - cjk) / 4);
}

/** 一轮对话的分量：正文 + 文本文件内容 + 图片固定分量。 */
export function estimateTurnTokens(turn: {
  content: string;
  attachments?: readonly TurnAttachment[];
}): number {
  let n = estimateTokens(turn.content);
  for (const a of turn.attachments ?? []) {
    n += a.kind === "file" ? estimateTokens(a.content) : IMAGE_TOKENS;
  }
  return n;
}

/** 历史总量。 */
export function historyTokens(turns: readonly { content: string; attachments?: readonly TurnAttachment[] }[]): number {
  return turns.reduce((sum, t) => sum + estimateTurnTokens(t), 0);
}

/** 历史预算（tokens）= 上下文 − 单次回复上限 − 余量；至少留一小段。 */
export function contextBudget(contextWindow: number | undefined, maxTokens: number): number {
  const cw = contextWindow && contextWindow > 0 ? contextWindow : DEFAULT_CONTEXT_WINDOW;
  return Math.max(
    cw - maxTokens - SYSTEM_RESERVE_TOKENS,
    Math.min(MIN_HISTORY_BUDGET, Math.floor(cw / 2)),
  );
}

/** 一次压缩的计划：要压的轮段（连续的前缀）与保留原文的轮段。 */
export interface CompactionPlan<T> {
  toCompact: T[];
  kept: T[];
}

/**
 * 是否需要压缩、压哪些：没到预算的 80% 返回 null；到的话从最早的一轮问答开始压，
 * 压到 50% 以内为止，切点只落在用户轮上，至少保留最近两轮问答。
 */
export function planCompaction<T extends { role: string; compacted?: boolean }>(
  turns: readonly T[],
  tokensOf: (t: T) => number,
  budget: number,
): CompactionPlan<T> | null {
  const active = turns.filter((t) => !t.compacted);
  const total = active.reduce((sum, t) => sum + tokensOf(t), 0);
  if (total <= budget * COMPACT_AT_RATIO) return null;
  // 按用户轮切成一段段「问答」：每段从一个 user 轮开始，到下一个 user 轮之前——
  // 命令调用与其结果因此总在同一段里，不会被切开。
  const exchanges: T[][] = [];
  for (const t of active) {
    if (t.role === "user" || exchanges.length === 0) exchanges.push([]);
    exchanges[exchanges.length - 1].push(t);
  }
  if (exchanges.length <= MIN_KEEP_EXCHANGES) return null;
  const toCompact: T[] = [];
  let keptTokens = total;
  for (let i = 0; i < exchanges.length - MIN_KEEP_EXCHANGES && keptTokens > budget * COMPACT_TO_RATIO; i++) {
    for (const t of exchanges[i]) {
      toCompact.push(t);
      keptTokens -= tokensOf(t);
    }
  }
  if (toCompact.length === 0) return null;
  const compacted = new Set(toCompact);
  return { toCompact, kept: active.filter((t) => !compacted.has(t)) };
}

/** 压缩状态：当前的摘要 + 累计已压缩的轮数（界面显示「已压缩早先 N 轮对话」）。 */
export interface CompactionState {
  summary: string;
  turns: number;
}

/** 把压缩结果落到历史上：被压的轮打上标记（原对象不动），返回新的状态。 */
export function applyCompaction<T extends { compacted?: boolean }>(
  turns: readonly T[],
  toCompact: readonly T[],
  summary: string,
  prev: CompactionState | null | undefined,
): { turns: T[]; state: CompactionState } {
  const compacted = new Set(toCompact);
  return {
    turns: turns.map((t) => (compacted.has(t) ? ({ ...t, compacted: true } as T) : t)),
    state: { summary, turns: (prev?.turns ?? 0) + toCompact.length },
  };
}

type SummaryTurn = {
  role: string;
  content: string;
  toolCallId?: string;
  toolName?: string;
  toolCalls?: { id: string; name: string; arguments: string }[];
  attachments?: readonly TurnAttachment[];
};

/** 摘要请求：system 是指令，对话全部放进一条 user 消息；covered 是实际进入摘要的轮段。 */
export interface SummaryRequest<T> {
  system: string;
  messages: ChatMessage[];
  covered: T[];
}

function clip(text: string | undefined): string {
  if (!text) return "";
  if (text.length <= SUMMARY_TURN_CHARS) return text;
  return text.slice(0, SUMMARY_TURN_CHARS) + i18n.t("ai.compact.truncated");
}

/** 一轮渲染成带角色标签的纯文本（图片用占位，文本文件带文件名，过长截断）。 */
export function renderTurnForSummary(turn: SummaryTurn): string {
  const lines: string[] = [];
  if (turn.role === "user") {
    lines.push(`${i18n.t("ai.compact.roleUser")}：`);
  } else if (turn.role === "tool") {
    const name = turn.toolName ?? turn.toolCallId ?? "";
    lines.push(`${i18n.t("ai.compact.roleTool", { name })}：`);
  } else {
    lines.push(`${i18n.t("ai.compact.roleAssistant")}：`);
  }
  if (turn.content?.trim()) lines.push(clip(turn.content));
  for (const call of turn.toolCalls ?? []) {
    lines.push(clip(call.arguments) ? `→ ${call.name} ${clip(call.arguments)}` : `→ ${call.name}`);
  }
  for (const a of turn.attachments ?? []) {
    if (a.kind === "image") {
      lines.push(i18n.t("ai.compact.imagePlaceholder"));
    } else {
      lines.push(`${i18n.t("ai.compact.attachment", { name: a.name })}\n${clip(a.content)}`);
    }
  }
  return lines.join("\n");
}

/**
 * 拼摘要请求。旧摘要（如果有）放在最前面，供模型合并成一份新摘要；对话按顺序
 * 加入，直到 `maxInputTokens`；若因此停在一轮问答中间，回退到上一个用户轮处
 * （不在命令链中间断开）。实际进入摘要的轮段由 `covered` 返回。
 */
export function buildSummaryRequest<T extends SummaryTurn>(
  prevSummary: string | null | undefined,
  turns: readonly T[],
  opts: { maxInputTokens: number },
): SummaryRequest<T> {
  const head: string[] = [];
  let headTokens = 0;
  if (prevSummary && prevSummary.trim() !== "") {
    head.push(`${i18n.t("ai.compact.priorSummary")}\n${prevSummary}`);
    headTokens += estimateTokens(head[0]);
  }
  head.push(i18n.t("ai.compact.transcriptTitle"));
  headTokens += estimateTokens(head[head.length - 1]);

  const rendered: string[] = [];
  let used = headTokens;
  for (const t of turns) {
    const text = renderTurnForSummary(t);
    const n = estimateTokens(text) + 2;
    if (used + n > opts.maxInputTokens) break;
    rendered.push(text);
    used += n;
  }
  // 不在命令链中间断开：被覆盖段的下一条必须是用户轮（或已到末尾）
  let count = rendered.length;
  while (count > 0 && count < turns.length && turns[count].role !== "user") count--;
  const covered = turns.slice(0, count);
  return {
    system: i18n.t("ai.compact.prompt"),
    messages: [{ role: "user", content: [...head, ...rendered.slice(0, count)].join("\n\n") }],
    covered,
  };
}

/** 端点报错里「与上下文长度有关」的措辞（各家端点说法不一，取公共子串）。 */
const CONTEXT_LENGTH_HINT =
  /context[_ ]?(length|window|size)|maximum context|too (long|many tokens)|token limit|exceeds? the (model'?s )?maximum|reduce the length|prompt is too long|input is too long|上下文|超出.{0,8}(长度|上限)|max_tokens.{0,40}exceed/i;

/**
 * 端点「超长」报错的识别：4xx 且报错提到上下文 / token 上限才算（5xx 是端点故障，
 * 与长度无关的 400 另有原因）。入参是 httpError 拼出的错误文本。
 */
export function isContextLengthError(err: unknown): boolean {
  if (typeof err !== "string") return false;
  if (!/^HTTP 4\d\d\b/.test(err)) return false;
  return CONTEXT_LENGTH_HINT.test(err);
}
