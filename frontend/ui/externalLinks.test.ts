// 外链拦截单测（2026-12-04 全项目审计：打包版 target="_blank" 无人处理 →
// 关于页/更新面板/AI 回复里的链接点了没反应）。断言四件事：放行 scheme 交给
// 系统浏览器、站内锚点不碰、非放行 scheme 的新窗口请求只拦不开、卸载干净。
import { afterEach, describe, expect, it, vi } from "vitest";
import { externalUrlOf, installExternalLinkOpener } from "./externalLinks";

function mount(attrs: Record<string, string>): HTMLAnchorElement {
  const a = document.createElement("a");
  for (const [k, v] of Object.entries(attrs)) a.setAttribute(k, v);
  a.textContent = "link";
  document.body.appendChild(a);
  return a;
}

function click(a: HTMLElement, init: MouseEventInit = {}): MouseEvent {
  const e = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init });
  a.dispatchEvent(e);
  return e;
}

let uninstall: (() => void) | null = null;
afterEach(() => {
  uninstall?.();
  uninstall = null;
  document.body.innerHTML = "";
});

describe("installExternalLinkOpener（外链交给系统浏览器）", () => {
  it("https 链接：拦下默认行为并交给系统浏览器", async () => {
    const open = vi.fn(async () => {});
    uninstall = installExternalLinkOpener(open);
    const a = mount({ href: "https://github.com/huluohu/Ottr", target: "_blank" });
    expect(click(a).defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledWith("https://github.com/huluohu/Ottr");
  });

  it("⌘/Ctrl+点击同路（WKWebView 对 ⌘点击同样走新窗口请求）", () => {
    const open = vi.fn(async () => {});
    uninstall = installExternalLinkOpener(open);
    const a = mount({ href: "https://www.huluohu.com", target: "_blank" });
    expect(click(a, { metaKey: true }).defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledWith("https://www.huluohu.com/");
  });

  it("嵌套在链接里的子元素被点击同样命中", () => {
    const open = vi.fn(async () => {});
    uninstall = installExternalLinkOpener(open);
    const a = mount({ href: "https://github.com/huluohu/Ottr", target: "_blank" });
    const inner = document.createElement("span");
    a.appendChild(inner);
    expect(click(inner).defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("站内锚点与相对路径：不碰", () => {
    const open = vi.fn(async () => {});
    uninstall = installExternalLinkOpener(open);
    const hash = mount({ href: "#section" });
    const rel = mount({ href: "some/page" });
    expect(click(hash).defaultPrevented).toBe(false);
    expect(click(rel).defaultPrevented).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  it("非放行 scheme 的新窗口请求：只拦不开", () => {
    const open = vi.fn(async () => {});
    uninstall = installExternalLinkOpener(open);
    const js = mount({ href: "javascript:alert(1)", target: "_blank" });
    const file = mount({ href: "file:///etc/passwd", target: "_blank" });
    expect(click(js).defaultPrevented).toBe(true);
    expect(click(file).defaultPrevented).toBe(true);
    expect(open).not.toHaveBeenCalled();
  });

  it("打开失败（无可用程序）不抛未处理拒绝", async () => {
    uninstall = installExternalLinkOpener(vi.fn(async () => Promise.reject(new Error("no app"))));
    const a = mount({ href: "https://example.com", target: "_blank" });
    expect(() => click(a)).not.toThrow();
    await Promise.resolve();
  });

  it("卸载后恢复浏览器默认行为", () => {
    const open = vi.fn(async () => {});
    const off = installExternalLinkOpener(open);
    off();
    const a = mount({ href: "https://example.com", target: "_blank" });
    expect(click(a).defaultPrevented).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  it("externalUrlOf：mailto/tel 放行，空 href / 未知 scheme → null", () => {
    expect(externalUrlOf(mount({ href: "mailto:a@b.c" }))).toBe("mailto:a@b.c");
    expect(externalUrlOf(mount({ href: "tel:+8613800000000" }))).toBe("tel:+8613800000000");
    expect(externalUrlOf(mount({ href: "" }))).toBeNull();
    expect(externalUrlOf(mount({ href: "ftp://example.com" }))).toBeNull();
  });
});
