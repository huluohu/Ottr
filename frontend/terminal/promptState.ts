// 编辑状态机（终端灰色建议）：当前是不是在 shell 命令行上、输入行锚点在哪。
// 灰字建议只对「命令行上的这一行输入」有意义：没有集成标记（OSC 133）就分不清
// 光标所在行是命令行、命令输出还是别的程序的输入行，所以锚点只在本状态机判定
// atPrompt 之后记。
//
// 语义要点：
// * 锚点在 atPrompt 后的**第一个输入事件**记，不在 A 时刻记——A 到达时提示符
//   还没画完，此刻的光标列不是输入起点；第一个键按下时提示符已就位，光标即
//   输入起点。不限于可打印键：空行先粘贴「git 」再打 c，锚点若记在粘贴之后，
//   灰字会按「c」算。
// * 清锚点与封印分开：只有 Ctrl-C、Ctrl-L、窗口尺寸变化清锚点。行非空时提示符
//   重画后输入起点未知，封印到下一个 A；行空时只清不封，下一个输入事件重新记。
//   对账失败不经过这里——只作废候选，锚点不动。

/** 编辑状态：unknown = 没见过集成标记；atPrompt = 在 shell 命令行；running = 命令执行中。 */
export type EditPhase = "unknown" | "atPrompt" | "running";

/** 输入行锚点：缓冲绝对行号 + 光标列（单元格数）。 */
export interface InputAnchor {
  readonly row: number;
  readonly col: number;
}

/** 命令行编辑状态机：编辑状态 + 输入行锚点 + 封印标记。 */
export class PromptState {
  private editPhase: EditPhase = "unknown";
  private inputAnchor: InputAnchor | null = null;
  /** 封印：提示符重画过、输入起点未知，下一个 A 之前不记锚点。 */
  private sealed = false;

  get phase(): EditPhase {
    return this.editPhase;
  }

  get anchor(): InputAnchor | null {
    return this.inputAnchor;
  }

  /** OSC 133 A：进入 atPrompt，锚点清空、解除封印。 */
  onPromptStart(): void {
    this.editPhase = "atPrompt";
    this.inputAnchor = null;
    this.sealed = false;
  }

  /** OSC 133 C：进入 running。 */
  onCommandStart(): void {
    this.editPhase = "running";
  }

  /** OSC 133 D：仍在 running，等下一个 A。 */
  onCommandDone(): void {
    this.editPhase = "running";
  }

  /** atPrompt 下按 Enter（\r、\n）：转 running。 */
  onEnter(): void {
    if (this.editPhase === "atPrompt") this.editPhase = "running";
  }

  /** atPrompt 后第一个输入事件（可打印键、粘贴、退格、控制键均可）：
   * 记锚点（当时光标行 + 列）。已封印则不记。 */
  onFirstInput(anchor: InputAnchor): void {
    if (this.editPhase !== "atPrompt" || this.sealed || this.inputAnchor) return;
    this.inputAnchor = anchor;
  }

  /** Ctrl-C（\x03）与 Ctrl-L（\x0c）、窗口尺寸变化共用：
   * 行非空（已回显或未回显输入非空）→ 清锚点并封印到下一个 A；
   * 行空 → 只清不封，下一个输入事件重新记。 */
  onBreakLine(lineNonEmpty: boolean): void {
    this.inputAnchor = null;
    // 封印只认 A 解除：封印期间在途输入已丢，「行空」判不准，再清一次也不解封
    this.sealed = this.sealed || lineNonEmpty;
  }

  /** 会话重连/重开：全部归 unknown。 */
  reconnectReset(): void {
    this.editPhase = "unknown";
    this.inputAnchor = null;
    this.sealed = false;
  }
}
