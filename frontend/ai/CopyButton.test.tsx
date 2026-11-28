// CopyButton 单测（2026-11-28 用户反馈：AI 输出代码块加复制 icon）：
// 点击写剪贴板（copyText 单一出口）+ ✓ 反馈态回落 + 失败不炸。
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  writeText: vi.fn(),
}));

Object.assign(navigator, {
  clipboard: { writeText: h.writeText },
});

vi.mock("../vault/api", () => ({
  vaultApi: { settings: { get: vi.fn(async () => 0) } }, // clipboard_clear_secs=0 → 不清空
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));

import { CopyButton } from "./CopyButton";
import { resetClipboardForTests } from "../ui/clipboard";

beforeEach(() => {
  h.writeText.mockReset();
  h.writeText.mockResolvedValue(undefined);
  resetClipboardForTests();
});

afterEach(() => {
  cleanup();
});

describe("CopyButton（AI 代码块复制）", () => {
  it("点击：文本原样进剪贴板 + 图标切 ✓（aria-label 同步）", async () => {
    render(<CopyButton text="du -h --max-depth=2" testid="copy-x" />);
    const btn = screen.getByTestId("copy-x");
    await act(async () => {
      fireEvent.click(btn);
    });
    expect(h.writeText).toHaveBeenCalledWith("du -h --max-depth=2");
    expect(btn.textContent).toBe("✓");
    expect(btn.getAttribute("aria-label")).toBe(i18nCopied());
  });

  it("写剪贴板失败：不炸、不切 ✓（保持复制图标）", async () => {
    h.writeText.mockRejectedValueOnce(new Error("denied"));
    render(<CopyButton text="x" testid="copy-x" />);
    const btn = screen.getByTestId("copy-x");
    await act(async () => {
      fireEvent.click(btn);
    });
    expect(btn.textContent).toBe("⧉");
  });

  it("默认形态无 ai-copy-float 类；float 形态带上", () => {
    const { unmount } = render(<CopyButton text="x" testid="copy-x" />);
    expect(screen.getByTestId("copy-x").className).not.toContain("ai-copy-float");
    unmount();
    render(<CopyButton text="x" testid="copy-x" float />);
    expect(screen.getByTestId("copy-x").className).toContain("ai-copy-float");
  });
});

import i18n from "../i18n";
function i18nCopied(): string {
  return i18n.t("ai.copied");
}
