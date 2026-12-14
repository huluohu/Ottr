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
// 安全面：采纳会把文本写进 PTY，写错即误执行。只有「候选已画到屏幕上 + 此刻
// 有效性五条全成立（含现读对账）」时 ⇧→ 才被消费，其余一律原样透传。
import type { CompletionSources, GhostTerm } from "./completion";

/** 候选控制器消费的外部面（Terminal.tsx 装配闭包供）。 */
export interface SuggestionHooks {
  /** 补全来源现取。 */
  sources(): CompletionSources;
  /** 历史缓存是否就绪（未就绪不出灰字，含内置表——冷启动不跳变）。 */
  sourcesReady(): boolean;
  /** 功能开关（设置关、trzsz 传输态）：false = 不出灰字不采纳，跟踪保留。 */
  enabled(): boolean;
  /** 本会话终端有焦点且其页签/分屏是当前的。 */
  isActive(): boolean;
  /** 采纳写入（只写候选文本，不带换行；与击键同一出口）。 */
  onAccept(text: string): void;
}

/** 候选控制器：onData 前置的按键语义 + 回显对账 + 有效性判定。 */
export class SuggestionController {
  constructor(_term: GhostTerm, _hooks: SuggestionHooks) {}

  /** ghost 灰字颜色。 */
  setColor(_color: string): void {}

  /** onData 前置。返回 true = 已消费，调用方不得透传 PTY。消费面只有一处：
      候选可见且有效时的 ⇧→ 采纳。 */
  handleData(_data: string): boolean {
    return false;
  }

  /** OSC 133 A：新的提示符，全量清态后进入 atPrompt。 */
  handlePromptStart(): void {}

  /** OSC 133 C：命令开始执行。 */
  handleCommandStart(): void {}

  /** OSC 133 D：命令结束，等下一个 A。 */
  handleCommandDone(): void {}

  /** 输出解析完：回显对账与退格重出时机。 */
  handleWriteParsed(): void {}

  /** 非按键外部写入（AI 面板插入、历史面板插入）：输入行将被改写而不过 onData，
      候选当场作废，不等回显。 */
  handleExternalInput(): void {}

  /** 输入法开始组字：撤下灰字，组字期间不出。 */
  handleCompositionStart(): void {}

  /** 输入法结束组字：其后那一次 onData（上屏）按粘贴处理。 */
  handleCompositionEnd(): void {}

  /** 窗口尺寸变化：输入行重排，锚点不再可信。 */
  handleResize(): void {}

  /** 显式撤下（失焦、切走 pane、滚离底部、开关关闭等共用）：只移除灰字，跟踪保留。 */
  dismiss(): void {}

  /** 全量清态（断连/重连）：含编辑状态机归 unknown。 */
  reset(): void {}

  dispose(): void {}
}
