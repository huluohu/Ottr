// 候选模型（终端灰色建议）：按键语义、回显对账与有效性判定，持有 PromptState。
//
// 模型（base/prev 对账）：
// * base = 上次对账采用的「已回显部分」（终端上锚点到光标的现读文本）；pending =
//   未回显的乐观输入（影子）；deleted = 在途的、删到已回显部分的退格数。三者
//   合成推定输入 prev = base 去掉在途退格 + pending。
// * 影子输入：按键先在本地更新灰字，不等回显（SSH 上不必晚一个往返）。灰字画在
//   「光标列 + pending 宽度」处，即影子输入之后；回显逐段到达时光标右移、pending
//   等量缩短，灰字位置不动。
// * 对账只在有活候选或有在途输入时跑：现读落在推定输入的路径上（回显到齐、
//   部分回显、退格途中）就采用；其余（比 prev 长、前缀失配）说明行被外部改了
//   （Tab 补全、粘贴回显、调历史、AI 面板插入），只作废候选、丢掉在途输入，
//   锚点不动。
// * 待重读：不可追踪的键（Tab、方向键、粘贴、Esc…）、非按键外部写入、对账失败
//   之后，终端现读未必已是最终内容（它们的效果可能还在途）。此时第一个键以现读
//   为基准，但灰字与采纳都等这个键的回显确认。
//
// 安全面：采纳会把文本写进 PTY，写错即误执行。只有「候选完整画到屏幕上 + 此刻
// 有效性五条全成立（含现读对账）」时 ⇧→ 才写入候选文本。命令行编辑态（开关开、
// 在提示符、主缓冲、非组字、终端在位）下 ⇧→ 是采纳键，没有可采纳的完整候选就
// 吞掉——不写、也不转给终端；不在编辑态（开关关、失焦等）才原样透传。
import {
  ACCEPT_SEQUENCE,
  cellWidthOf,
  isPrintable,
  lineTextUpToColumn,
  suggest,
  type CompletionSources,
  type GhostTerm,
} from "./completion";
import { PromptState } from "./promptState";
import { SuggestionView } from "./suggestionView";

/** 候选控制器消费的外部面（Terminal.tsx 装配闭包供）。 */
export interface SuggestionHooks {
  /** 补全来源现取。 */
  sources(): CompletionSources;
  /** 历史缓存是否就绪（未就绪不出灰字，含内置表——冷启动不跳变）。 */
  sourcesReady(): boolean;
  /** 功能开关（设置关、trzsz 传输态）：false = 不出灰字不采纳，⇧→ 原样透传，跟踪保留。 */
  enabled(): boolean;
  /** 本会话终端有焦点且其页签/分屏是当前的。 */
  isActive(): boolean;
  /** 采纳写入（只写候选文本，不带换行；与击键同一出口）。 */
  onAccept(text: string): void;
}

/** onData 的处置（handleData 的返回值）。采纳 = 候选文本已交给 onAccept 写入
    （text 就是写入的那段），按键不进 PTY；吞掉 = 没写，按键也不进 PTY；
    透传 = 按键照常进 PTY。 */
export type SuggestionResult =
  | { readonly kind: "accepted"; readonly text: string }
  | { readonly kind: "swallowed" }
  | { readonly kind: "passthrough" };

/** 吞掉、透传不带数据：共用同一对象，按键路径上不分配。 */
const SWALLOWED: SuggestionResult = { kind: "swallowed" };
const PASSTHROUGH: SuggestionResult = { kind: "passthrough" };

const CTRL_C = "\x03";
const CTRL_L = "\x0c";
const CARRIAGE_RETURN = "\r";
const LINE_FEED = "\n";
const BACKSPACE = "\x7f";
/** Ctrl-H：部分主机把它配成擦除键（stty erase ^H），退格按下时发这个码。 */
const CTRL_H = "\b";
/** 单字符可打印键的 UTF-16 码元上限（增补平面字符是一对代理项）。 */
const MAX_KEY_UNITS = 2;
/** 光标右边算「有内容」的字符：空格以外的任一字符。空单元格经 translateToString 读作
    空格，被写上的空格字符与它分不开、看起来也一样，都算空白；不换行空格、全角空格
    这类其余空白是实实在在占着格子的字符，不算空白。 */
const NON_BLANK = /[^ ]/;

/** 候选控制器：onData 前置的按键语义 + 回显对账 + 有效性判定。 */
export class SuggestionController {
  private readonly state = new PromptState();
  private readonly view: SuggestionView;
  /** 已回显部分：上次对账采用的、锚点到光标的现读文本。 */
  private base = "";
  /** 在途退格数：删进已回显部分、回显还没到。 */
  private deleted = 0;
  /** 未回显的乐观输入（影子）。 */
  private pending = "";
  /** 待重读：现读基准还没被回显确认（不可追踪键、外部写入、对账失败之后）。 */
  private unconfirmed = false;
  private composing = false;
  /** compositionend 之后的那一次 onData 是上屏文本，按粘贴处理。 */
  private committing = false;

  constructor(
    private readonly term: GhostTerm,
    private readonly hooks: SuggestionHooks,
  ) {
    this.view = new SuggestionView(term);
  }

  /** ghost 灰字颜色。 */
  setColor(color: string): void {
    this.view.setColor(color);
  }

  /** onData 前置。返回对按键的处置（SuggestionResult）：被消费的只有 ⇧→——
      候选可见且有效时采纳并带出写入的文本，命令行编辑态下其余情况吞掉；
      其余按键一律透传，按类更新跟踪。 */
  handleData(data: string): SuggestionResult {
    if (this.state.phase !== "atPrompt") return PASSTHROUGH;
    if (this.composing || this.committing) {
      // 组字态的数据（含上屏的那一次，无论单字多字）统一按粘贴处理
      this.committing = false;
      this.untrack();
      return PASSTHROUGH;
    }
    if (data === ACCEPT_SEQUENCE) return this.accept();
    this.view.clear();
    if (data === CTRL_C || data === CTRL_L) this.breakLine();
    else if (data.includes(CARRIAGE_RETURN) || data.includes(LINE_FEED)) this.submit();
    else if (data === BACKSPACE || data === CTRL_H) this.backspace();
    else if (data.length <= MAX_KEY_UNITS && isPrintable(data) && [...data].length === 1) {
      this.typeChar(data);
    } else {
      this.untrack(); // Esc、Tab、粘贴、方向键、Home/End、Ctrl-A 等无法逐键推定
    }
    return PASSTHROUGH;
  }

  /** OSC 133 A：新的提示符，全量清态后进入 atPrompt。 */
  handlePromptStart(): void {
    this.state.onPromptStart();
    this.clearInput();
    this.view.clear();
  }

  /** OSC 133 C：命令开始执行，输入行消失。 */
  handleCommandStart(): void {
    this.state.onCommandStart();
    this.clearInput();
    this.view.clear();
  }

  /** OSC 133 D：命令结束，等下一个 A。 */
  handleCommandDone(): void {
    this.state.onCommandDone();
    this.clearInput();
    this.view.clear();
  }

  /** 输出解析完：回显对账与退格重出时机。 */
  handleWriteParsed(): void {
    if (this.state.phase === "atPrompt") this.update();
  }

  /** 非按键外部写入（AI 面板插入、历史面板插入）：输入行将被改写而不过 onData，
      候选当场作废并转待重读，不等回显（见 externalInput.ts）。 */
  handleExternalInput(): void {
    if (this.state.phase === "atPrompt") this.untrack();
  }

  /** 输入法开始组字：撤下灰字，组字期间不出。 */
  handleCompositionStart(): void {
    this.composing = true;
    this.view.clear();
  }

  /** 输入法结束组字：其后那一次 onData（上屏）按粘贴处理。 */
  handleCompositionEnd(): void {
    this.composing = false;
    this.committing = true;
  }

  /** 窗口尺寸变化：输入行重排，锚点不再可信。 */
  handleResize(): void {
    this.breakLine();
    this.view.clear();
  }

  /** 显式撤下（失焦、切走 pane、滚离底部、开关关闭等共用）：只移除灰字，
      跟踪保留——回到本终端继续打字时建议照常出。 */
  dismiss(): void {
    this.view.clear();
  }

  /** 全量清态（断连/重连）：含编辑状态机归 unknown。 */
  reset(): void {
    this.state.reconnectReset();
    this.clearInput();
    this.view.clear();
  }

  dispose(): void {
    this.reset();
  }

  /** ⇧→：候选完整画到屏幕上且此刻有效才采纳，带出写入的文本；否则按不可追踪键
      转待重读——命令行编辑态下吞掉（不写、不透传），不在编辑态才透传。 */
  private accept(): SuggestionResult {
    if (!this.reconcile()) this.forgetInput();
    const suffix = this.candidate();
    // 视图登记的是实际画出的文本：终端右缘放不下整个候选时它被截短，与完整候选
    // 对不上 → 不可采纳（画出来的才写）
    if (suffix === null || this.view.suffix !== suffix || !this.view.rendered) {
      this.untrack();
      return this.isEditing() ? SWALLOWED : PASSTHROUGH;
    }
    // 采纳文本并入影子输入，锚点与跟踪保留：同一行继续打字、连按 ⇧→ 照常出新建议
    this.view.clear();
    this.pending += suffix;
    this.hooks.onAccept(suffix);
    this.update();
    return { kind: "accepted", text: suffix };
  }

  /** 命令行编辑态：功能开关开着、在命令行（atPrompt）、主缓冲、不在组字中、终端
      在位。编辑态下 ⇧→ 是采纳键——没有可采纳的完整候选就吞掉，不到 shell。 */
  private isEditing(): boolean {
    return (
      this.state.phase === "atPrompt" &&
      !this.composing &&
      this.term.buffer.active.type === "normal" &&
      this.hooks.enabled() &&
      this.hooks.isActive()
    );
  }

  /** 不可追踪的键改了输入行而无法逐键推定：作废候选、丢掉在途输入，回到待重读
      ——锚点保留，下一个键以终端现读为基准重新起步。尚无锚点先在当前光标记：
      此刻缓冲还是本键生效前的样子，光标即输入起点。 */
  private untrack(): void {
    this.view.clear();
    if (!this.state.anchor) this.placeAnchor();
    this.forgetInput();
  }

  /** Ctrl-C / Ctrl-L / 尺寸变化：行非空 → 清锚点并封印到下一个 A；行空 → 只清
      锚点，下一个输入事件重新记（重画可能还在途，下一键等回显确认）。行非空
      看推定输入；待重读中推定输入已丢，改看终端现读（没有锚点可读 = 上一次
      已按行空清过锚，仍按行空）。 */
  private breakLine(): void {
    const nonEmpty = this.unconfirmed ? (this.readInput() ?? "") !== "" : this.input() !== "";
    this.state.onBreakLine(nonEmpty);
    this.forgetInput();
  }

  /** 回车：命令开始执行，输入行消失。 */
  private submit(): void {
    this.state.onEnter();
    this.clearInput();
  }

  /** 退格：删的是未回显的影子 → 回退影子、立即重算；删的是已回显文本 → 光标要
      等回显才左移，回显到齐之前不出灰字，到齐且位置核对成立按缩短后的输入重出。 */
  private backspace(): void {
    if (!this.ensureAnchor()) return;
    if (this.pending !== "") {
      this.pending = [...this.pending].slice(0, -1).join("");
      this.update();
      return;
    }
    if (this.deleted === 0) this.base = this.readInput() ?? ""; // 没有在途退格：现读即基准
    if (this.base.length > this.deleted) this.deleted += 1;
    else this.unconfirmed = true; // 没有可删的已记输入：行内容未知，转待重读
    this.update();
  }

  /** 打字：影子输入累积，立即重算。没有在途输入时以终端现读为基准（空闲态首击、
      Tab 补全或粘贴之后都算终端上的真实内容）。 */
  private typeChar(ch: string): void {
    if (!this.ensureAnchor()) return;
    if (this.pending === "" && this.deleted === 0) this.base = this.readInput() ?? "";
    this.pending += ch;
    this.update();
  }

  /** 对账后按有效性重算并落画。 */
  private update(): void {
    if (!this.reconcile()) this.forgetInput();
    const suffix = this.candidate();
    if (suffix === null) {
      this.view.clear();
      return;
    }
    // 灰字画在影子输入之后：光标列 + 未回显输入的宽度
    const x = this.term.buffer.active.cursorX + cellWidthOf(this.pending);
    this.view.show(suffix, x, Math.min(cellWidthOf(suffix), this.term.cols - x));
  }

  /** 回显对账。现读落在推定输入的路径上 → 采用（base 前移到现读，扣掉已到的在途
      输入）并返回 true；行被外部改写 → 返回 false（调用方作废候选、丢掉在途输入，
      锚点不动）。空闲态（无活候选、无在途输入）与读不到输入时不对账。 */
  private reconcile(): boolean {
    if (this.pending === "" && this.deleted === 0 && this.view.suffix === null) return true;
    const read = this.readInput();
    if (read === null) return true;
    const base = this.base;
    const input = this.input();
    if (read === input) {
      // 回显到齐
      this.base = read;
      this.deleted = 0;
      this.pending = "";
      this.unconfirmed = false;
      return true;
    }
    // 现读不得短于「在途退格之后保留的已回显前缀」，且是 base 或推定输入的前缀
    const kept = base.length - this.deleted;
    if (read.length < kept || (!input.startsWith(read) && !base.startsWith(read))) return false;
    if (read === base) return true; // 这一轮输出没有带来新的回显
    // 部分回显，或退格删到已回显部分的途中：现读是推定路径上的中间态
    this.base = read;
    const step = read.length - kept; // 现读相对保留段越过的字符数
    if (step > 0 && input.startsWith(read)) {
      this.deleted = 0; // 保留段之后的新输入已回显一部分
      this.pending = input.slice(read.length);
    } else {
      this.deleted = Math.abs(step); // 退格尚未到齐，影子输入不变
    }
    this.unconfirmed = false;
    return true;
  }

  /** 有效性判定（五条按序）+ 检索：此刻该展示的灰字后缀；任一条不成立 → null。
      1 功能开关、历史就绪、焦点在位、主缓冲、非组字中；2 在命令行；3 锚点存在、
      光标在锚点行且不早于锚点列；4 对账成立（待重读、退格在途不出）；5 光标
      右侧到行尾无非空白内容（行中不出；空单元格与被写上的空格字符都算空白）。 */
  private candidate(): string | null {
    const buf = this.term.buffer.active;
    const anchor = this.state.anchor;
    if (
      this.state.phase !== "atPrompt" || !anchor || this.composing || this.unconfirmed ||
      this.deleted > 0 || buf.type !== "normal" ||
      buf.baseY + buf.cursorY !== anchor.row || buf.cursorX < anchor.col ||
      !this.hooks.enabled() || !this.hooks.sourcesReady() || !this.hooks.isActive()
    ) {
      return null;
    }
    const line = buf.getLine(anchor.row);
    if (!line) return null;
    // 只看光标右边到行尾（translateToString(true) 已裁掉没有内容的格子）：zsh 把行改短
    // （退格、Ctrl-W/U/K）是用空格字符盖掉旧字，这些格子算有内容、留在光标右边。
    const typed = lineTextUpToColumn(line, buf.cursorX);
    if (NON_BLANK.test(line.translateToString(true).slice(typed.length))) return null;
    const input = this.input();
    return suggest({ line: input, cursor: input.length }, this.hooks.sources())?.suffix ?? null;
  }

  /** 锚点到光标的现读文本。光标不在锚点行、落在锚点左侧、行不可读或备用缓冲 → null。 */
  private readInput(): string | null {
    const buf = this.term.buffer.active;
    const anchor = this.state.anchor;
    if (!anchor || buf.type !== "normal" || buf.baseY + buf.cursorY !== anchor.row || buf.cursorX < anchor.col) {
      return null;
    }
    const line = buf.getLine(anchor.row);
    if (!line) return null;
    return lineTextUpToColumn(line, buf.cursorX).slice(lineTextUpToColumn(line, anchor.col).length);
  }

  /** 推定输入：已回显部分去掉在途退格，加上未回显的影子。 */
  private input(): string {
    return this.base.slice(0, this.base.length - this.deleted) + this.pending;
  }

  /** 确保有锚点（atPrompt 后的第一个输入事件在此记）；已封印或行不可读 → false。 */
  private ensureAnchor(): boolean {
    if (!this.state.anchor) this.placeAnchor();
    return this.state.anchor !== null;
  }

  /** 在当前光标处记锚点。备用缓冲或行不可读时不记。 */
  private placeAnchor(): void {
    const buf = this.term.buffer.active;
    const row = buf.baseY + buf.cursorY;
    if (buf.type === "normal" && buf.getLine(row)) {
      this.state.onFirstInput({ row, col: buf.cursorX });
    }
  }

  /** 输入跟踪归零，回到可信的空闲态。 */
  private clearInput(): void {
    this.base = "";
    this.deleted = 0;
    this.pending = "";
    this.unconfirmed = false;
  }

  /** 丢掉在途输入并转待重读（锚点不动）。 */
  private forgetInput(): void {
    this.base = "";
    this.deleted = 0;
    this.pending = "";
    this.unconfirmed = true;
  }
}
