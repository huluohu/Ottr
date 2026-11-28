// 会话输出暂停门（2026-11-27 Windows 内存溢出修复）前端接线。
//
// 【机制】窗口最小化/被遮挡时 WebView2 节流 JS（setTimeout ≥1s 甚至挂起），
// xterm 的消化循环停滞，而 Tauri Channel 仍以输出速率灌帧 → IPC 队列 +
// writeBuffer 无限积压（1MB/s 输出 ≈ 3.6GB/h，用户报障「长挂机 2GB+」的主因）。
// hidden → invoke `set_output_paused`(true)：Rust 转发循环停读源（SSH：russh
// 不再消费流控窗口 → sshd 端写入阻塞；本地：有界 mpsc 填满 → 子进程 stdout
// 阻塞）——端到端背压，数据不丢、内存有界。visible → 逐会话恢复。
//
// 【隐藏期间的新会话】reconnect 可能在 hidden 期间完成（自动重连状态机），
// 新会话默认不暂停——5s 扫描兜底补挂（节流下定时器仍 ≥1s 可跑；恢复可见时
// 统一清）。挂错成本为零：对已暂停会话重复置 true 幂等。
import { invoke } from "@tauri-apps/api/core";
import { useSessionStore } from "./SessionStore";

let wired = false;
let hiddenSweep: ReturnType<typeof setInterval> | null = null;

/** 当前已连接会话的 rustId（Rust 侧双表按 rustId 键，同 resize_session）。 */
function connectedIds(): string[] {
  return useSessionStore
    .getState()
    .sessions.filter((s) => s.status === "connected" && s.rustId != null)
    .map((s) => s.rustId as string);
}

function applyPause(paused: boolean): void {
  for (const id of connectedIds()) {
    // 会话刚断开/正在收尾时命令静默失败（Rust 侧无此会话即 Ok）——暂停是
    // 视觉层语义，竞态失败不打扰。
    void invoke("set_output_paused", { id, paused }).catch(() => {});
  }
}

/** 注册 visibilitychange → 输出暂停门（幂等；App 初始化链调用一次）。 */
export function initOutputGate(): void {
  if (wired) return;
  wired = true;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      applyPause(true);
      // 隐藏期间自动重连拉起的新会话补挂（默认不暂停，见上）
      if (hiddenSweep == null) {
        hiddenSweep = setInterval(() => applyPause(true), 5000);
      }
    } else {
      if (hiddenSweep != null) {
        clearInterval(hiddenSweep);
        hiddenSweep = null;
      }
      applyPause(false);
    }
  });
}
