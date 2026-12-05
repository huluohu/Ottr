// 外链统一交给系统浏览器（2026-12-04 全项目审计）。
//
// 打包版 webview 对「新窗口打开」的请求**没有任何人处理**：框架层（tauri 2.12 /
// wry 0.57）在应用未注册 new-window handler 时——macOS 的
// createWebViewWithConfiguration 返回 None、Windows 对 NewWindowRequested 直接
// SetHandled(true)、Linux 根本不挂 create 回调 → `target="_blank"` 的链接点了
// 没有任何反应。开发预览/无头检查跑在普通浏览器里，所以一直是好的。受影响
// 的面：关于页四个链接、更新面板 GitHub 链接、便携版下载提示、AI 回复里的
// 所有 Markdown 链接。
//
// 处置：document 冒泡期拦下 http(s)/mailto/tel 链接的点击 → opener 插件交给
// 系统浏览器（capability 的 opener:default 已放行这四类 scheme）。其余带
// target 的链接一律只拦不开（file:// / 自定义 scheme / 整页导航会把应用
// 带走）。⌘/Ctrl+点击同路（WKWebView 对 ⌘点击同样走新窗口请求）。冒泡期
// 而非捕获：组件自己的 onClick 先跑，它 preventDefault / stopPropagation 了
// 就归它管。非 Tauri 环境（浏览器 dev）不装，保持浏览器默认行为。
const OPENED_SCHEMES = new Set(["http:", "https:", "mailto:", "tel:"]);

/** 链接的可打开 URL；站内锚点 / 同源路径 / 非放行 scheme → null。 */
export function externalUrlOf(anchor: HTMLAnchorElement): string | null {
  const href = anchor.getAttribute("href");
  if (href == null || href.trim() === "") return null;
  const raw = href.trim();
  if (raw.startsWith("#")) return null;
  let url: URL;
  try {
    url = new URL(raw, window.location.href);
  } catch {
    return null;
  }
  // 同源 = 应用自己的页面（Windows 上应用源是 http://tauri.localhost，不能
  // 当外链丢给浏览器）
  if (url.origin === window.location.origin) return null;
  return OPENED_SCHEMES.has(url.protocol) ? url.toString() : null;
}

/** 安装全局外链拦截；返回卸载函数。`open` 可注入（单测替身）。 */
export function installExternalLinkOpener(
  open: (url: string) => Promise<unknown> = (url) =>
    import("@tauri-apps/plugin-opener").then((m) => m.openUrl(url)),
): () => void {
  const onClick = (e: MouseEvent): void => {
    if (e.defaultPrevented || e.button !== 0) return;
    const target = e.target as Element | null;
    const anchor = target?.closest?.("a[href]");
    if (!(anchor instanceof HTMLAnchorElement)) return;
    const url = externalUrlOf(anchor);
    if (url != null) {
      e.preventDefault();
      void open(url).catch(() => {
        // 系统没有可用的打开程序等：链接已拦，静默（无可恢复动作）
      });
      return;
    }
    // 非放行 scheme 却要求新窗口：只拦不开
    if (anchor.hasAttribute("target")) e.preventDefault();
  };
  document.addEventListener("click", onClick);
  return () => document.removeEventListener("click", onClick);
}
