// 框架拖放事件订阅（2026-12-18 附件功能：「问 Ottr」支持拖入图片）。
//
// 为什么走框架事件而不是网页自己的 drop：系统级的文件拖放始终由框架接管
// （dragDropEnabled 默认开，与应用是否订阅无关），并且一律吃掉、不交给网页——
// 从资源管理器拖进来的文件，网页的 drop 事件在三个平台上都收不到。框架把这些
// 事件转成页面事件（tauri://drag-enter / drag-over / drop / drag-leave，给的是
// **文件路径**），本文件只做订阅与坐标换算，不改变任何系统行为。
//
// 坐标：框架给的是**物理像素**、相对网页左上角；页面用 CSS 像素 → 除以缩放比。
//
// 不在应用内运行（浏览器里的开发预览、测试）时静默不订阅——拖入在那种环境
// 本来就不成立，其余功能照常。
import type { UnlistenFn } from "@tauri-apps/api/event";

/** 框架拖放事件（已换算成页面坐标）。 */
export type FileDropEvent =
  | { type: "enter"; paths: string[]; x: number; y: number }
  | { type: "over"; x: number; y: number }
  | { type: "drop"; paths: string[]; x: number; y: number }
  | { type: "leave" };

const IS_TAURI = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

type RawPayload = { type: string; paths?: string[] | null; position?: { x: number; y: number } | null };

/**
 * 订阅框架拖放事件；返回取消订阅函数。每次事件先把物理像素换成页面坐标再交给
 * 调用方。订阅失败（框架接口不可用）按「不在应用内」处理，不抛。
 */
export async function subscribeFileDrop(onEvent: (event: FileDropEvent) => void): Promise<() => void> {
  const noop: UnlistenFn = () => {};
  if (!IS_TAURI) return noop;
  try {
    const { getCurrentWebview } = await import("@tauri-apps/api/webview");
    const toCss = (position: { x: number; y: number }) => {
      const ratio = window.devicePixelRatio || 1;
      return { x: position.x / ratio, y: position.y / ratio };
    };
    return await getCurrentWebview().onDragDropEvent((event) => {
      const p = event.payload as RawPayload;
      const pos = p.position ? toCss(p.position) : null;
      if (p.type === "enter" && p.paths && pos) onEvent({ type: "enter", paths: p.paths, ...pos });
      else if (p.type === "over" && pos) onEvent({ type: "over", ...pos });
      else if (p.type === "drop" && p.paths && pos) onEvent({ type: "drop", paths: p.paths, ...pos });
      else if (p.type === "leave") onEvent({ type: "leave" });
    });
  } catch {
    return noop;
  }
}
