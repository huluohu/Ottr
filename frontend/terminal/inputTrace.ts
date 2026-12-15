// 终端输入埋点（包 A：终端输入埋点与应用内测试驱动，2026-12-14）。
//
// 职责（方案第 5 节测量点）：在终端按键链路上取时间戳——S0（会话挂载）、
// H1（历史缓存就绪）、A1/C1/D1（OSC 133 标记到达）、T0-T7（按键从到达应用
// 到可见回显）、P1-P5（候选检索与渲染）；每次按键一条记录，带按键类别、
// 当时的预测开关状态、有无产生/撤下候选，以及 T7 帧的终端尾部文本快照；
// 另记每次 term.onRender 的行范围和每帧装饰登记次数。数据缓冲在内存，
// 由测试驱动取走；埋点自身零 I/O、零行为变化（只加取时间与数组追加）。
//
// 裁剪形态：本模块只被 `INPUT_TRACE_ENABLED` 常量闸门下的死分支引用，
// 默认（发布）构建里整个模块被 tree-shaking 裁掉（dist 清单与 main 构建一致）。
//
// P1 口径（牛马头子 2026-12-14 已定）：不动 completion.ts，检索耗时用
// T3 − T1 近似（预测在按键路径上同步耗时的上限），P1 字段保留、恒记空；
// 基线里 T3 − T1 的 P95 超过 1 毫秒再补钩子。
import { ACCEPT_SEQUENCE, type GhostDecoration, type GhostDecorationOptions, type GhostMarker, type GhostTerm } from "./completion";
import type { SuggestionResult } from "./suggestion";

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

/** 按键类别（方案第 5 节七类 + other 兜底）：分类依据是 onData 收到的数据
 * 形态与 v1.7.27 的按键语义。多字符数据（粘贴）归 other。 */
export type InputTraceKeyCategory =
  | "printable"
  | "backspace"
  | "cursor"
  | "tab"
  | "enter"
  | "esc"
  | "accept"
  | "other";

/** 单次按键的埋点记录。t 系与 p 系字段为 performance.now() 时间戳（毫秒）；
 * 无候选的按键允许 T5-T7、P2-P5 为空；P1 恒为 null（见模块注释的 P1 口径）。 */
export interface KeystrokeRecord {
  /** 按键序号（会话内自增，从 1 起）。 */
  seq: number;
  /** 可读键名（KeyboardEvent.key 语义；合成与真人同源）。 */
  key: string;
  /** onData 收到的原始数据（含控制字符，JSON 序列化时转义）。 */
  data: string;
  /** 修饰键（"shift"/"ctrl"/"meta"/"alt"，来自 keydown 事件）。 */
  mods: string[];
  /** 按键类别。 */
  category: InputTraceKeyCategory;
  /** 记录时刻的预测开关状态（灰字建议开/关）。 */
  predictionEnabled: boolean;
  /** 按键到达应用（终端容器 keydown 捕获阶段）。 */
  t0: number;
  /** xterm 转成数据（onData 回调入口）。 */
  t1: number | null;
  /** 危险输入规则扫描结束（观察返回后）。 */
  t2: number | null;
  /** 灰字前置处理返回（预测在按键路径上的同步耗时结束；检索耗时 = T3−T1 上限）。 */
  t3: number | null;
  /** 客户端发出输入（write_session invoke 调用前）。 */
  t4: number | null;
  /** 回显字节到达前端（sink write 回调入口）。 */
  t5: number | null;
  /** 回显解析完（term.onWriteParsed）。 */
  t6: number | null;
  /** T6 之后第一帧 requestAnimationFrame（本地回显可见，保守上界）。 */
  t7: number | null;
  /** 检索耗时点（恒 null：P1 选 B，见模块注释）。 */
  p1: null;
  /** 装饰登记或更新完（GhostTerm 代理 registerDecoration 返回后）。 */
  p2: number | null;
  /** 装饰 onRender 回调（灰字画到层上）。 */
  p3: number | null;
  /** P3 之后第一帧 requestAnimationFrame（候选可见，保守上界）。 */
  p4: number | null;
  /** 装饰移除之后的第一帧 requestAnimationFrame（候选撤下，保守上界）。 */
  p5: number | null;
  /** 这次按键有没有产生或撤下候选。 */
  candidate: KeystrokeCandidate;
  /** T7 帧的终端尾部文本与光标行列（人工操作场景的事后核对用；T7 未到为 null）。 */
  echo: EchoSnapshot | null;
}

/** 候选变化标记：appeared = 本次按键期间登记了装饰；cleared = 撤下了装饰；
 * accepted = 本次按键采纳了候选（⇧→ 被消费且真写入了候选文本）；被吞掉的 ⇧→
 * 只把类别记成 accept。 */
export interface KeystrokeCandidate {
  appeared: boolean;
  cleared: boolean;
  accepted: boolean;
  /** 采纳时写入的候选文本（控制器交给写入出口的那段；无采纳为 null）。 */
  suffix: string | null;
}

/** 终端尾部快照：echo 可见性核对用。lines 是缓冲最后 count 行原文。 */
export interface EchoSnapshot {
  lines: string[];
  /** 光标列（视口内列号）。 */
  cursorX: number;
  /** 光标行（视口内行号）。 */
  cursorY: number;
}

/** 一次重绘的行范围（term.onRender，viewport 相对行号；看是否全量重绘）。 */
export interface RenderRecord {
  /** 触发它的按键序号（无按键上下文的输出重绘为 null）。 */
  seq: number | null;
  start: number;
  end: number;
  at: number;
}

/** 一帧内装饰登记次数（验证「灰字每变一次销毁再登记一个」是否每帧发生）。 */
export interface DecorationFrameRecord {
  /** 帧序号（自增）。 */
  frame: number;
  /** 该帧内 registerDecoration 调用次数。 */
  count: number;
  at: number;
}

/** capture 步骤产出：终端尾部文本 + 当前灰字。 */
export interface CaptureRecord {
  at: number;
  label: string;
  lines: string[];
  /** 当前活跃装饰的文本（无灰字为 null）。 */
  ghost: string | null;
}

/** 会话级里程碑时间戳（方案 S0/H1/A1/C1/D1）。 */
export interface SessionMilestones {
  /** 会话挂载（终端组件装配 effect 开头）。 */
  s0: number;
  /** 历史缓存拉取完成（completionHistory.ensure 落定）。 */
  h1: number | null;
  /** 最近一次提示符开始标记（OSC 133 A）。 */
  a1: number | null;
  /** 最近一次命令开始标记（OSC 133 C）。 */
  c1: number | null;
  /** 最近一次命令结束标记（OSC 133 D，onCommandFinished 到达即记）。 */
  d1: number | null;
}

/** 埋点消费的终端最小结构面（XTerm 的子集；测试可造假件）。 */
export interface InputTraceTerm {
  cols: number;
  rows: number;
  buffer: {
    active: {
      baseY: number;
      cursorY: number;
      cursorX: number;
      length: number;
      getLine(y: number): { translateToString(trimRight: boolean): string } | undefined;
    };
  };
  /** xterm 的隐藏输入框（合成按键的派发目标；测试环境可能缺）。 */
  textarea?: HTMLTextAreaElement | null;
  onRender(cb: (r: { start: number; end: number }) => void): { dispose(): void };
  onWriteParsed(cb: () => void): { dispose(): void };
}

/** 导出形态（驱动写进结果 JSON 的 keystrokes 之外部分由驱动组装）。 */
export interface InputTraceExport {
  version: 1;
  sessionId: string;
  milestones: SessionMilestones;
  keystrokes: KeystrokeRecord[];
  renders: RenderRecord[];
  decorationFrames: DecorationFrameRecord[];
  captures: CaptureRecord[];
  errors: string[];
}

/** 埋点事件（驱动 waitFor 消费）。 */
export type InputTraceEvent = "prompt-start" | "command-done" | "echo-parsed";

// ---------------------------------------------------------------------------
// 纯逻辑（可独立单测）
// ---------------------------------------------------------------------------

const ESC_KEY = "\x1b";
const TAB_KEY = "\t";
const BACKSPACE_KEY = "\x7f";
const ALT_BACKSPACE_KEY = "\b";
const ENTER_KEY = "\r";
/** 纯修饰键（单独按下不产生 onData，keydown 捕获时不应记 pendingT0）。 */
const MODIFIER_ONLY_KEYS: ReadonlySet<string> = new Set([
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "Fn",
  "FnLock",
  "Symbol",
  "SymbolLock",
]);
const LF_KEY = "\n";
const CTRL_C = "\x03";
const CTRL_D = "\x04";

/** 可打印判定（与 completion.ts 的 isPrintable 同语义；导出供单测对齐）。 */
export function isPrintableData(data: string): boolean {
  if (data === "") return false;
  for (const ch of data) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 0x20 || cp === 0x7f) return false;
  }
  return true;
}

/** 按键分类：可打印字符、退格、光标移动（含其余控制序列）、Tab、回车、
 * Esc；多字符/未知序列归 other。采纳（accept）不在此判——它取决于「命令行编辑态下
 * ⇧→ 被消费（采纳或吞掉）」的运行时事实，由 markGhostConsumed 覆写。 */
export function classifyKeyData(data: string): InputTraceKeyCategory {
  if (data === TAB_KEY) return "tab";
  if (data === ESC_KEY) return "esc";
  if (data.startsWith(ESC_KEY)) return "cursor";
  if (data.includes(ENTER_KEY) || data.includes(LF_KEY) || data === CTRL_C || data === CTRL_D) {
    return "enter";
  }
  if (data === BACKSPACE_KEY || data === ALT_BACKSPACE_KEY) return "backspace";
  if (isPrintableData(data)) return "printable";
  return "other";
}

/** 百分位数（最近秩法：升序第 ceil(p×n) 个；样本空返回 null）。 */
export function percentileOf(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}

/** 单段延迟统计（中位 + P95；口径写进测试人员文档）。 */
export interface LatencyStat {
  /** 参与统计的样本数（两端时间戳都非空的记录数）。 */
  n: number;
  median: number;
  p95: number;
}

/** 常用延迟段（方案第 5 节的差值口径）。 */
export interface KeystrokeLatencySummary {
  /** 输入转发耗时 T4 − T0（同步附加耗时，预测开/关差值即第 8 节口径）。 */
  inputForward: LatencyStat;
  /** 按键到可见回显 T7 − T0。 */
  echoVisible: LatencyStat;
  /** 末次输入到候选可见 P4 − T0（仅出现/更新候选的按键）。 */
  ghostVisible: LatencyStat;
  /** 候选撤下 P5 − T0（仅撤下候选的按键）。 */
  ghostCleared: LatencyStat;
  /** 灰字渲染提交到画上 P3 − P2。 */
  ghostRender: LatencyStat;
  /** 预测同步耗时上限 T3 − T1（P1 口径，见模块注释）。 */
  syncPredict: LatencyStat;
}

/** 从按键记录集合算各段统计：只取两端都非空的样本。 */
export function summarizeKeystrokeLatencies(records: readonly KeystrokeRecord[]): KeystrokeLatencySummary {
  const pairs = (
    pick: (r: KeystrokeRecord) => [number | null, number | null],
  ): number[] =>
    records
      .map(pick)
      .filter((v): v is [number, number] => v[0] !== null && v[1] !== null)
      .map(([a, b]) => b - a);
  const stat = (values: number[]): LatencyStat => ({
    n: values.length,
    median: percentileOf(values, 0.5) ?? 0,
    p95: percentileOf(values, 0.95) ?? 0,
  });
  return {
    inputForward: stat(pairs((r) => [r.t0, r.t4])),
    echoVisible: stat(pairs((r) => [r.t0, r.t7])),
    ghostVisible: stat(pairs((r) => [r.t0, r.p4])),
    ghostCleared: stat(pairs((r) => [r.t0, r.p5])),
    ghostRender: stat(pairs((r) => [r.p2, r.p3])),
    syncPredict: stat(pairs((r) => [r.t1, r.t3])),
  };
}

// ---------------------------------------------------------------------------
// InputTrace 实例（每会话一个；Terminal.tsx 装配处 attach）
// ---------------------------------------------------------------------------

const ECHO_SNAPSHOT_LINES = 5;

/** 终端输入埋点。构造即记 S0 并挂 term 级监听（onRender/onWriteParsed）与
 * 容器 keydown 捕获监听（T0）；GhostTerm 代理经 createGhostTermProxy 提供。
 * 开关关闭时 Terminal.tsx 不构造本类，零开销。 */
export class InputTrace {
  readonly sessionId: string;
  private readonly term: InputTraceTerm;
  private readonly hostEl: HTMLElement | null;
  private readonly milestones: SessionMilestones;
  readonly keystrokes: KeystrokeRecord[] = [];
  readonly renders: RenderRecord[] = [];
  readonly decorationFrames: DecorationFrameRecord[] = [];
  readonly captures: CaptureRecord[] = [];
  readonly errors: string[] = [];
  /** 预测开关缓存（驱动 prediction 步骤更新；人工菜单切换测量场景中不存在）。 */
  predictionEnabled = true;
  /** 最近活跃装饰的文本（代理 onRender 抓取；无灰字为 null）。 */
  private activeGhostText: string | null = null;
  private nextSeq = 1;
  private disposables: Array<{ dispose(): void }> = [];
  private keydownCapture: ((e: KeyboardEvent) => void) | null = null;
  private eventListeners: Array<(ev: InputTraceEvent) => void> = [];
  /** 事件发生日志（at = performance.now）：waitFor 按「上一步开始之后」判定。 */
  private eventLog: Array<{ event: InputTraceEvent; at: number }> = [];
  private frameDecorationCount = 0;
  private framePending = false;
  /** 当前按键期间装饰是否撤下过（markOnData 重置；代理置位，T3 落定）。 */
  private decorationClearedInKey = false;

  private constructor(args: { sessionId: string; term: InputTraceTerm; hostEl: HTMLElement | null }) {
    this.sessionId = args.sessionId;
    this.term = args.term;
    this.hostEl = args.hostEl;
    this.milestones = { s0: performance.now(), h1: null, a1: null, c1: null, d1: null };
    this.attachTermListeners();
    this.attachKeydownCapture();
  }

  /** 装配入口：构造实例（S0 起算）并登记进模块注册表，供驱动按会话取用。 */
  static attach(args: { sessionId: string; term: InputTraceTerm; hostEl: HTMLElement | null }): InputTrace {
    const trace = new InputTrace(args);
    registry.set(args.sessionId, trace);
    return trace;
  }

  /** 驱动按会话取埋点（未 attach 或已 dispose 返回 null）。 */
  static forSession(sessionId: string): InputTrace | null {
    return registry.get(sessionId) ?? null;
  }

  /** 卸载：摘监听、退出注册表（装配 effect cleanup 调用）。 */
  dispose(): void {
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
    if (this.keydownCapture && this.hostEl) {
      this.hostEl.removeEventListener("keydown", this.keydownCapture, true);
      this.keydownCapture = null;
    }
    this.eventListeners = [];
    this.eventLog = [];
    registry.delete(this.sessionId);
  }

  // --- 里程碑与事件 ---

  /** H1：历史缓存拉取落定（成功或失败都算就绪时刻）。 */
  noteHistoryReady(): void {
    if (this.milestones.h1 === null) this.milestones.h1 = performance.now();
  }

  /** A1：提示符开始标记到达（OSC 133 A）。 */
  notePromptStart(): void {
    this.milestones.a1 = performance.now();
    this.emit("prompt-start");
  }

  /** C1：命令开始标记到达（OSC 133 C）。 */
  noteCommandStart(): void {
    this.milestones.c1 = performance.now();
  }

  /** D1：命令结束标记到达（OSC 133 D；onCommandFinished 回调即记）。 */
  noteCommandDone(): void {
    this.milestones.d1 = performance.now();
    this.emit("command-done");
  }

  /** 预测开关变化（驱动 prediction 步骤经 saveTerminalSettings 后调用）。 */
  notePredictionChanged(enabled: boolean): void {
    this.predictionEnabled = enabled;
  }

  /** 当前灰字文本（代理 onRender 抓到的活跃装饰内容；无灰字为 null）。
   * 驱动 capture 步骤与采纳记录取用。 */
  currentGhostText(): string | null {
    return this.activeGhostText;
  }

  /** 订阅埋点事件（驱动 waitFor 消费）；返回取消函数。 */
  onEvent(cb: (ev: InputTraceEvent) => void): () => void {
    this.eventListeners.push(cb);
    return () => {
      this.eventListeners = this.eventListeners.filter((x) => x !== cb);
    };
  }

  /** since 时刻之后是否发生过某事件（驱动 waitFor 判定「本步之后新发生的
   * 一次」用）：事件到达与 waitFor 步骤开始之间没有订阅竞态——type 回车后
   * shell 响应快于步骤间隙（intervalMs 余留 + 落盘）时，事件先于 waitFor
   * 挂上监听就已发生，只查日志不漏判。 */
  hasEventSince(ev: InputTraceEvent, sinceMs: number): boolean {
    return this.eventLog.some((r) => r.event === ev && r.at > sinceMs);
  }

  private emit(ev: InputTraceEvent): void {
    this.eventLog.push({ event: ev, at: performance.now() });
    for (const cb of [...this.eventListeners]) cb(ev);
  }

  // --- 按键链路标记（Terminal.tsx 的 onData / writeToSession / sink 调用） ---

  /** T1：onData 回调入口。建立本键记录（T0/键名/mods 由 keydown 捕获监听
   * 提前写入暂存位，此处落成正式记录；粘贴等无 keydown 的数据以当前时刻
   * 兜底）。 */
  markOnData(data: string): void {
    const now = performance.now();
    const pending = this.pendingT0;
    this.pendingT0 = null;
    const record: KeystrokeRecord = {
      seq: this.nextSeq,
      key: pending?.key ?? data.slice(0, 32),
      data,
      mods: pending?.mods ?? [],
      category: classifyKeyData(data),
      predictionEnabled: this.predictionEnabled,
      t0: pending?.t0 ?? now,
      t1: now,
      t2: null,
      t3: null,
      t4: null,
      t5: null,
      t6: null,
      t7: null,
      p1: null,
      p2: null,
      p3: null,
      p4: null,
      p5: null,
      candidate: { appeared: false, cleared: false, accepted: false, suffix: null },
      echo: null,
    };
    this.nextSeq += 1;
    this.keystrokes.push(record);
    this.decorationClearedInKey = false;
  }

  /** T2：危险输入规则扫描返回后。 */
  markAfterDanger(): void {
    const r = this.currentKey();
    if (r) r.t2 = performance.now();
  }

  /** T3：灰字前置处理返回（未消费路径）。候选撤下标记随此落定。 */
  markAfterGhost(): void {
    const now = performance.now();
    const r = this.currentKey();
    if (!r) return;
    r.t3 = now;
    r.candidate.cleared = this.decorationClearedInKey;
  }

  /** T3 + ⇧→ 结果（handleData 返回采纳或吞掉的路径）：accept 类别；只有真写了
      候选文本（采纳）才记 accepted 与写入的文本。Esc 不被灰字层消费，不会走到这里。 */
  markGhostConsumed(data: string, result: SuggestionResult): void {
    const now = performance.now();
    const r = this.currentKey();
    if (!r) return;
    r.t3 = now;
    r.candidate.cleared = this.decorationClearedInKey;
    if (data !== ACCEPT_SEQUENCE) return;
    r.category = "accept";
    if (result.kind !== "accepted") return;
    r.candidate.accepted = true;
    r.candidate.suffix = result.text;
  }

  /** T4：write_session invoke 调用前（writeToSession 单点）。 */
  markWrite(): void {
    const r = this.currentKey();
    if (r) r.t4 = performance.now();
  }

  /** T5：回显字节到达前端（sink write 回调入口；只补到最近一个已发出
   * 输入、尚未到回显的按键记录上——shell 主动输出不计入按键链路）。 */
  markServerData(): void {
    const now = performance.now();
    for (let i = this.keystrokes.length - 1; i >= 0; i--) {
      const r = this.keystrokes[i];
      if (r.t4 !== null && r.t5 === null) {
        r.t5 = now;
        return;
      }
      if (r.t4 !== null) return; // 最近一条已带 T5：不再回填更早的键
    }
  }

  /** T0 暂存位：keydown 捕获监听先于 onData 触发，时间与键名/mods 先记在这里。 */
  private pendingT0: { t0: number; key: string; mods: string[] } | null = null;

  /** 修饰键从 KeyboardEvent 收集。 */
  private modsOf(e: KeyboardEvent): string[] {
    const mods: string[] = [];
    if (e.shiftKey) mods.push("shift");
    if (e.ctrlKey) mods.push("ctrl");
    if (e.metaKey) mods.push("meta");
    if (e.altKey) mods.push("alt");
    return mods;
  }

  /** T0：终端容器 keydown 捕获阶段（先于 xterm textarea 的监听）。 */
  private attachKeydownCapture(): void {
    if (!this.hostEl) return;
    const handler = (e: KeyboardEvent) => {
      if (e.isComposing) return; // 输入法组字：无 onData，不入键记录
      // 纯修饰键不产生 onData，记了 pendingT0 会残留到下一个非按键路径
      // （比如紧跟的 paste 步骤）被误用——只对真正能转成数据的键记 T0。
      if (MODIFIER_ONLY_KEYS.has(e.key)) return;
      this.pendingT0 = { t0: performance.now(), key: e.key, mods: this.modsOf(e) };
    };
    this.hostEl.addEventListener("keydown", handler, true);
    this.keydownCapture = handler;
  }

  private currentKey(): KeystrokeRecord | null {
    return this.keystrokes.length > 0 ? this.keystrokes[this.keystrokes.length - 1] : null;
  }

  // --- term 级监听与快照 ---

  /** 挂 term.onRender（重绘行范围）与 term.onWriteParsed（T6 → rAF 记 T7
   * + 回显快照）。 */
  private attachTermListeners(): void {
    this.disposables.push(
      this.term.onRender(({ start, end }) => {
        this.renders.push({ seq: this.currentKey()?.seq ?? null, start, end, at: performance.now() });
      }),
    );
    this.disposables.push(
      this.term.onWriteParsed(() => {
        this.emit("echo-parsed");
        const now = performance.now();
        const r = this.latestAwaitingEcho();
        if (!r) return;
        r.t6 = now;
        requestAnimationFrame(() => {
          r.t7 = performance.now();
          r.echo = this.snapshotTail();
        });
      }),
    );
  }

  /** 最近一条「已到回显（T5）但还没记 T6」的按键记录。 */
  private latestAwaitingEcho(): KeystrokeRecord | null {
    for (let i = this.keystrokes.length - 1; i >= 0; i--) {
      const r = this.keystrokes[i];
      if (r.t5 !== null && r.t6 === null) return r;
      if (r.t6 !== null) return null; // 已对账到更新的键
    }
    return null;
  }

  /** 终端快照：光标行起向上 lineCount 行原文 + 光标行列。取光标上方而非缓冲
   * 尾部——新会话的提示符在屏幕顶部，缓冲尾部全是空行（真机实测：取尾部
   * 导致 echo 快照与 capture lines 全空）。 */
  snapshotTail(lineCount: number = ECHO_SNAPSHOT_LINES): EchoSnapshot {
    const buf = this.term.buffer.active;
    const cursorLine = buf.baseY + buf.cursorY;
    const from = Math.max(0, cursorLine - lineCount + 1);
    const lines: string[] = [];
    for (let y = from; y <= cursorLine; y++) {
      const line = buf.getLine(y);
      if (line) lines.push(line.translateToString(true));
    }
    return { lines, cursorX: buf.cursorX, cursorY: buf.cursorY };
  }

  // --- GhostTerm 代理（P2/P3/P5、装饰帧计数、灰字文本抓取） ---

  /** 包一层 GhostTerm：registerDecoration 计数并记 P2；返回的装饰包装
   * onRender（P3 + 灰字文本抓取 + rAF 记 P4）与 dispose（rAF 记 P5）。
   * buffer/cols 直接透传，GhostController 的行为零变化。 */
  createGhostTermProxy(term: GhostTerm): GhostTerm {
    const trace = this;
    return {
      get cols() {
        return term.cols;
      },
      buffer: term.buffer,
      registerMarker(cursorYOffset?: number): GhostMarker | undefined {
        return term.registerMarker(cursorYOffset);
      },
      registerDecoration(options: GhostDecorationOptions): GhostDecoration | undefined {
        const deco = term.registerDecoration(options);
        // P2 的语义是「装饰登记或更新完」——取调用返回后的时刻。
        trace.noteDecorationRegistered(performance.now());
        if (!deco) return deco;
        return {
          onRender(cb) {
            return deco.onRender((el) => {
              // 先执行 GhostController 的回调（灰字文本在这里写进元素），
              // 再记 P3 并抓文本——P3 的语义是「灰字画到层上」，抓取的
              // 是写入后的最终内容。
              cb(el);
              trace.noteDecorationRendered(el);
            });
          },
          dispose() {
            deco.dispose();
            trace.noteDecorationDisposed();
          },
        };
      },
    };
  }

  /** 装饰登记：P2 + 帧计数 + appeared 标记。 */
  private noteDecorationRegistered(at: number): void {
    const r = this.currentKey();
    if (r) {
      r.p2 = at;
      r.candidate.appeared = true;
    }
    this.frameDecorationCount += 1;
    if (!this.framePending) {
      this.framePending = true;
      requestAnimationFrame(() => {
        this.decorationFrames.push({
          frame: this.decorationFrames.length,
          count: this.frameDecorationCount,
          at: performance.now(),
        });
        this.frameDecorationCount = 0;
        this.framePending = false;
      });
    }
  }

  /** 装饰 onRender：P3 + 灰字文本抓取 + rAF 记 P4（候选可见保守上界）。 */
  private noteDecorationRendered(el: HTMLElement): void {
    const now = performance.now();
    this.activeGhostText = el.textContent;
    const r = this.currentKey();
    if (!r) return;
    r.p3 = now;
    requestAnimationFrame(() => {
      r.p4 = performance.now();
    });
  }

  /** 装饰移除：灰字文本清空 + rAF 记 P5（候选撤下保守上界）。 */
  private noteDecorationDisposed(): void {
    this.activeGhostText = null;
    this.decorationClearedInKey = true;
    const r = this.currentKey();
    if (!r) return;
    requestAnimationFrame(() => {
      r.p5 = performance.now();
    });
  }

  // --- 导出 ---

  /** 导出快照（驱动每步后取走落盘；埋点自身不做任何 I/O）。 */
  export(): InputTraceExport {
    return {
      version: 1,
      sessionId: this.sessionId,
      milestones: { ...this.milestones },
      keystrokes: this.keystrokes,
      renders: this.renders,
      decorationFrames: this.decorationFrames,
      captures: this.captures,
      errors: [...this.errors],
    };
  }

  /** 记录错误（驱动/埋点异常都进结果 JSON 的 errors，不静默）。 */
  noteError(message: string): void {
    this.errors.push(`${new Date().toISOString()} ${message}`);
  }
}

// ---------------------------------------------------------------------------
// 会话注册表（驱动按会话取埋点；键为前端会话 id）
// ---------------------------------------------------------------------------

const registry = new Map<string, InputTrace>();
