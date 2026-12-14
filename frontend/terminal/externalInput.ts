// 非按键外部写入通知（终端灰色建议）。
//
// 灰字建议只在终端 onData 上跟踪击键。AI 面板「插入终端」、⌘R 历史面板插入这类
// 入口绕过 onData 直写 PTY：输入行会被改写，而建议层在回显解析之前毫不知情——
// 回显到达前的窗口里旧灰字还在、⇧→ 还能采纳。写入方在发出写入的同时在此通知
// 目标会话，终端的建议控制器当场作废候选（锚点保留，下一次击键按回显重出）。
// 形态与 terminalEcho.ts 的回显总线一致：按前端会话 id 登记，会话卸载时摘除。

/** 外部写入通知的监听方（SessionTerminal 装配时登记）。 */
export type ExternalInputListener = () => void;

const listeners = new Map<string, ExternalInputListener>();

/** 登记某会话的外部写入监听（SessionTerminal 挂载建议控制器时调用）。 */
export function registerExternalInputListener(sessionId: string, listener: ExternalInputListener): void {
  listeners.set(sessionId, listener);
}

/** 摘除某会话的监听（SessionTerminal 卸载时调用）。 */
export function unregisterExternalInputListener(sessionId: string): void {
  listeners.delete(sessionId);
}

/** 某会话的 PTY 输入行被非按键外部写入：写入方在发出写入的同时调用。 */
export function noteExternalInput(sessionId: string): void {
  listeners.get(sessionId)?.();
}
