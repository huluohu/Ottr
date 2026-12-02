// 终端本地回显总线（2026-12-01 用户选择 2A）：
// AI 执行命令仍走独立的 SSH exec 通道（退出码精准、不与用户正在敲的输入打架），
// 但执行起止时通过本总线把命令与结果以醒目的 `[AI]` 前缀回显到绑定的左侧终端，
// 让用户在终端画面里一眼看到 AI 刚做了什么。
//
// 安全与隔离纪律：
// * 仅写前端 xterm 显示缓冲，不写 PTY、不进 shell 历史、不进后端输出缓冲/录制；
// * 远端命令与输出先剥除全部 ANSI/OSC/CSI 控制序列，防止远端输出夹带
//   OSC 133（误触发 CommandWatch 自动诊断）或切备用屏/篡改剪贴板；
// * 终端处于备用屏（vim / top / less 等全屏 TUI）时由消费端跳过，绝不画花界面。

export type TerminalEchoSink = (data: string) => void;

const echoSinks = new Map<string, TerminalEchoSink>();

/** 注册某会话的终端本地回显出口（SessionTerminal 挂载 xterm 时调用）。 */
export function registerTerminalEcho(sessionId: string, sink: TerminalEchoSink): void {
  echoSinks.set(sessionId, sink);
}

/** 注销某会话的终端本地回显出口（SessionTerminal 卸载时调用）。 */
export function unregisterTerminalEcho(sessionId: string): void {
  echoSinks.delete(sessionId);
}

/** 向指定会话的终端回显一段已格式化的文本（无活跃终端时静默返回 false）。 */
export function echoToTerminal(sessionId: string, data: string): boolean {
  const sink = echoSinks.get(sessionId);
  if (!sink || data === "") return false;
  sink(data);
  return true;
}

/** 剥除远端文本里的 ANSI/OSC/CSI 控制序列与非打印控制字符（保留换行与制表符）。 */
export function stripTerminalEscapes(text: string): string {
  return (
    text
      // OSC 序列（如 OSC 133 / OSC 52 / 标题）：ESC ] ... (BEL | ST)
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, "")
      // DCS / SOS / PM / APC 序列：ESC [P X ^ _] ... ST
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b[PX^_][\s\S]*?(?:\x1b\\|$)/g, "")
      // CSI 序列：ESC [ ... 终结字节
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
      // 其余两字节 ESC 序列
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b[@-Z\\-_]/g, "")
      // 残留 C0 控制字符与 DEL（保留 \t \n \r）
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
  );
}

/** 将 LF/CRLF 统一规整为 xterm 所需的 CRLF，并补齐末尾换行。 */
function toCrlfLines(text: string): string {
  const clean = stripTerminalEscapes(text).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const normalized = clean.replace(/\n/g, "\r\n");
  return normalized.endsWith("\r\n") ? normalized : `${normalized}\r\n`;
}

/** 单次终端回显的 stdout/stderr 最大字符数（避免超大输出刷爆终端滚回）。 */
export const AI_ECHO_OUTPUT_LIMIT = 4000;

function capEchoOutput(text: string): string {
  if (text.length <= AI_ECHO_OUTPUT_LIMIT) return text;
  return `${text.slice(0, AI_ECHO_OUTPUT_LIMIT)}\n… (truncated)`;
}

export interface AiEchoResultInput {
  exitCode: number | null;
  stdout?: string;
  stderr?: string;
  timedOut?: boolean;
  error?: string;
  truncated?: boolean;
}

/** 格式化「AI 开始执行命令」的终端回显行。 */
export function formatAiExecStart(command: string): string {
  const cleanCmd = stripTerminalEscapes(command).replace(/[\r\n]+/g, " ").trim();
  return `\r\n\x1b[36;1m[AI]\x1b[0m \x1b[36m$ ${cleanCmd}\x1b[0m\r\n`;
}

/** 格式化「AI 命令执行结果」的终端回显块（输出 + 退出码/超时/报错）。 */
export function formatAiExecResult(res: AiEchoResultInput): string {
  let out = "";
  if (res.stdout && res.stdout.length > 0) {
    out += toCrlfLines(capEchoOutput(res.stdout));
  }
  if (res.stderr && res.stderr.length > 0) {
    out += `\x1b[33m${toCrlfLines(capEchoOutput(res.stderr))}\x1b[0m`;
  }
  if (res.error) {
    out += `\x1b[31m[AI] error: ${stripTerminalEscapes(res.error).replace(/[\r\n]+/g, " ")}\x1b[0m\r\n`;
  }
  if (res.timedOut) {
    out += `\x1b[33m[AI] timed out\x1b[0m\r\n`;
  } else if (res.exitCode === 0) {
    out += `\x1b[2m[AI] exit 0${res.truncated ? " (truncated)" : ""}\x1b[0m\r\n`;
  } else if (res.exitCode !== null) {
    out += `\x1b[31m[AI] exit ${res.exitCode}${res.truncated ? " (truncated)" : ""}\x1b[0m\r\n`;
  } else if (!res.error) {
    out += `\x1b[2m[AI] done\x1b[0m\r\n`;
  }
  return out;
}

/** 回显 AI 命令开始到绑定终端。 */
export function echoAiExecStart(sessionId: string, command: string): boolean {
  return echoToTerminal(sessionId, formatAiExecStart(command));
}

/** 回显 AI 命令结果到绑定终端。 */
export function echoAiExecResult(sessionId: string, res: AiEchoResultInput): boolean {
  return echoToTerminal(sessionId, formatAiExecResult(res));
}
