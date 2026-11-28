// 可见性诊断行单测（2026-11-28「更新后悬浮球哪去了」）：开关开着但球被某扇
// 门挡住时，显示**第一扇**关着的门；开关关着/球本应在场时不占行。
// 门顺序与 AskOttrOrb 可见性门一致（两处需同改）。
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import "../i18n";
import { OrbVisibilityHint } from "./OrbVisibilityHint";
import { useOrbStore } from "./orbStore";
import { useAiStore } from "./aiStore";
import { useModalStore } from "../ui/modalStore";
import { useVaultLockStore } from "../security/VaultLockStore";
import { useVaultInitGate } from "../security/VaultInitGate";
import { useSessionStore, type Session } from "../session/SessionStore";
import { useWorkspaceStore } from "../workspace/workspaceStore";
import { useOttyStore } from "../ui/otty/ottyStore";
import { useToastStore } from "../ui/toastStore";

function sess(over: Partial<Session>): Session {
  return {
    id: "tab-a",
    hostId: 1,
    hostName: "h",
    address: "127.0.0.1",
    port: 22,
    username: "u",
    protocol: "ssh",
    rustId: "rust-a",
    paneOf: null,
    status: "connected",
    attempt: 0,
    nextRetryAt: null,
    lastError: null,
    restored: false,
    encoding: "utf-8",
    isProduction: false,
    ...over,
  } as Session;
}

/** 全门通过种子：球本应在场 → 诊断行不占行。 */
function seedAllGatesOpen() {
  useWorkspaceStore.setState({ mainView: "terminal", overviewOpen: false });
  useOrbStore.setState({ enabled: true, position: null, dismissed: false });
  useModalStore.setState({ active: null });
  useVaultLockStore.setState({ phase: "unlocked", mode: "password" });
  useVaultInitGate.setState({ phase: "ready", error: null });
  useAiStore.setState({ sessions: {} });
  useOttyStore.setState({ current: null, queue: [], enabled: true });
  useToastStore.setState({ toasts: [] });
  useSessionStore.setState({
    sessions: [sess({})],
    activeId: "tab-a",
    activePane: { "tab-a": "tab-a" },
  });
}

beforeEach(() => {
  seedAllGatesOpen();
});

afterEach(() => {
  cleanup();
});

describe("OrbVisibilityHint（可见性诊断行）", () => {
  it("全门通过：不占行（球本应在场）", () => {
    render(<OrbVisibilityHint />);
    expect(screen.queryByTestId("orb-visibility-reason")).toBeNull();
  });

  it("开关关着：不占行（开关本身就是解释）", () => {
    useOrbStore.setState({ enabled: false });
    render(<OrbVisibilityHint />);
    expect(screen.queryByTestId("orb-visibility-reason")).toBeNull();
  });

  it("设置未加载（null）：显示读取中（消除「?? true 谎报」的困惑）", () => {
    useOrbStore.setState({ enabled: null });
    render(<OrbVisibilityHint />);
    expect(screen.getByTestId("orb-visibility-reason").textContent).toBeTruthy();
  });

  it("本次运行已隐藏（球上 ✕）：显示隐藏原因与恢复路径", () => {
    useOrbStore.setState({ dismissed: true });
    render(<OrbVisibilityHint />);
    expect(screen.getByTestId("orb-visibility-reason").textContent).toContain("✕");
  });

  it("不在终端视图：显示视图门原因", () => {
    useWorkspaceStore.setState({ mainView: "overview" });
    render(<OrbVisibilityHint />);
    expect(screen.getByTestId("orb-visibility-reason").textContent).toBeTruthy();
  });

  it("无已连接聚焦会话：显示会话门原因（断开会话形态）", () => {
    useSessionStore.setState({
      sessions: [sess({ status: "disconnected", rustId: null })],
    });
    render(<OrbVisibilityHint />);
    expect(screen.getByTestId("orb-visibility-reason").textContent).toBeTruthy();
  });

  it("AI 面板开着：显示面板门原因", () => {
    useAiStore.setState({
      sessions: { "tab-a": { request: { kind: "ask", sessionId: "tab-a" } } } as never,
    });
    render(<OrbVisibilityHint />);
    expect(screen.getByTestId("orb-visibility-reason").textContent).toBeTruthy();
  });

  it("弹窗在场：显示弹窗门原因", () => {
    useModalStore.setState({ active: "settings" as never });
    render(<OrbVisibilityHint />);
    expect(screen.getByTestId("orb-visibility-reason").textContent).toBeTruthy();
  });

  it("toast 在场（瞬态避让）：显示暂避原因", () => {
    useToastStore.setState({
      toasts: [{ id: 1, message: "x", closing: false }] as never,
    });
    render(<OrbVisibilityHint />);
    expect(screen.getByTestId("orb-visibility-reason").textContent).toBeTruthy();
  });
});
