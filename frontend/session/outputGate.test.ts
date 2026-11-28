// 输出暂停门前端接线单测（2026-11-27 内存溢出修复）：hidden → 全部已连接
// 会话置 paused（含隐藏期扫描兜底）、visible → 恢复；断开中会话不参与；
// 幂等接线。Rust 侧行为（停读源/背压）属进程面，见 state.rs
// SessionOutputGate——本面只钉「接线正确」。
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { invoke } from "@tauri-apps/api/core";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));

import { useSessionStore } from "./SessionStore";
import { initOutputGate } from "./outputGate";

function seedSession(id: string, rustId: string, status: string): void {
  // sessions 是数组形态（SessionStore 原样；rustId 即 Rust 双表键）
  useSessionStore.setState({
    sessions: [
      ...useSessionStore.getState().sessions,
      {
        id,
        hostId: 1,
        hostName: "h",
        address: "127.0.0.1",
        port: 22,
        username: "u",
        protocol: "ssh",
        rustId,
        paneOf: null,
        status,
        attempt: 0,
        nextRetryAt: null,
        lastError: null,
        restored: false,
        encoding: "utf-8",
        isProduction: false,
      } as never,
    ],
  });
}

let hiddenSpy: ReturnType<typeof vi.spyOn> | null = null;

/** 派发 visibilitychange（document.hidden 语义由打桩控制）。 */
function fireVisibility(hidden: boolean): void {
  hiddenSpy?.mockRestore();
  hiddenSpy = vi.spyOn(document, "hidden", "get").mockReturnValue(hidden);
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("setInterval", vi.fn(() => 1 as unknown as ReturnType<typeof setInterval>));
  vi.stubGlobal("clearInterval", vi.fn());
  useSessionStore.setState({ sessions: [] });
});

afterEach(() => {
  hiddenSpy?.mockRestore();
  hiddenSpy = null;
  vi.unstubAllGlobals();
});

describe("initOutputGate（可见性 → set_output_paused 接线）", () => {
  it("hidden：已连接会话逐个置 paused=true（rustId 为键，同 resize_session）", () => {
    seedSession("a", "rust-a", "connected");
    seedSession("b", "rust-b", "connected");
    seedSession("c", "rust-c", "connecting"); // 未连接不参与
    initOutputGate();
    fireVisibility(true);
    const ids = (invoke as Mock).mock.calls.map((c) => (c[1] as { id: string }).id);
    expect(ids.sort()).toEqual(["rust-a", "rust-b"]);
    for (const call of (invoke as Mock).mock.calls) {
      expect(call[0]).toBe("set_output_paused");
      expect((call[1] as { paused: boolean }).paused).toBe(true);
    }
  });

  it("visible：已连接会话恢复 paused=false，且停止隐藏期扫描", () => {
    initOutputGate();
    // 从可见态起步（上一用例可能留下未清的隐藏期扫描旗标）
    fireVisibility(false);
    seedSession("a", "rust-a", "connected");
    fireVisibility(true);
    vi.mocked(invoke).mockClear();
    fireVisibility(false);
    const calls = (invoke as Mock).mock.calls;
    expect(calls.length).toBe(1);
    expect(calls[0][0]).toBe("set_output_paused");
    expect(calls[0][1]).toMatchObject({ id: "rust-a", paused: false });
    // 隐藏期扫描一进一出：起手 fireVisibility(false) 清上一用例残留 ×1 + 本轮
    // 恢复可见 ×1 = 2；本轮 hidden 只挂了一次扫描
    expect(vi.mocked(setInterval)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(clearInterval)).toHaveBeenCalledTimes(2);
  });

  it("接线幂等：重复 init 不叠挂监听（一次 hidden 只发一轮）", () => {
    seedSession("a", "rust-a", "connected");
    initOutputGate();
    initOutputGate();
    fireVisibility(true);
    expect((invoke as Mock).mock.calls.length).toBe(1);
  });
});
