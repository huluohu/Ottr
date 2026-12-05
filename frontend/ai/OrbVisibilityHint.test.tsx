// 可见性诊断行单测（2026-11-28「更新后悬浮球哪去了」）：开关开着但球被某扇
// 门挡住时，显示**第一扇**关着的门；开关关着/球本应在场时不占行。
// 门顺序与 AskOttrOrb 可见性门一致（两处需同改）。
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../vault/api", () => ({
  vaultApi: { settings: { get: vi.fn() } },
}));

import { vaultApi } from "../vault/api";
import { ORB_SETTING_KEY } from "./orbStore";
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

const mockedGet = vi.mocked(vaultApi.settings.get);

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
  vi.mocked(vaultApi.settings.get).mockResolvedValue(null);
  seedAllGatesOpen();
});

afterEach(() => {
  cleanup();
});

describe("OrbVisibilityHint（可见性诊断行）", () => {
  it("全门通过：不占行（球本应在场）", async () => {
    render(<OrbVisibilityHint />);
    await waitFor(() => expect(mockedGet).toHaveBeenCalledWith(ORB_SETTING_KEY));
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

  it("镜像开但真源关（保存失败分裂）：十门全过也显示修复指引——「显示开 + 球不在」的元凶揭示", async () => {
    useOrbStore.setState({ enabled: true });
    vi.mocked(vaultApi.settings.get).mockResolvedValue(false);
    render(<OrbVisibilityHint />);
    await waitFor(() =>
      expect(screen.getByTestId("orb-visibility-reason").textContent).toContain(
        i18nText("ai.orbSaveMismatchHint"),
      ),
    );
  });

  it("镜像关但真源开（反向分裂）：同样揭示", async () => {
    useOrbStore.setState({ enabled: false });
    vi.mocked(vaultApi.settings.get).mockResolvedValue(true);
    render(<OrbVisibilityHint />);
    await waitFor(() =>
      expect(screen.getByTestId("orb-visibility-reason").textContent).toContain(
        i18nText("ai.orbSaveMismatchHint"),
      ),
    );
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

  it("无已连接聚焦会话但有终端会话在场：球置灰可见，不占诊断行（2026-12-04 同口径）", () => {
    useSessionStore.setState({
      sessions: [sess({ status: "disconnected", rustId: null })],
    });
    render(<OrbVisibilityHint />);
    expect(screen.queryByTestId("orb-visibility-reason")).toBeNull();
  });

  it("聚焦会话彻底不在（空态）：显示会话门原因", () => {
    useSessionStore.setState({ sessions: [] });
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

  it("非设置弹窗在场：显示弹窗门原因", () => {
    useModalStore.setState({ active: "hostKey" as never });
    render(<OrbVisibilityHint />);
    expect(screen.getByTestId("orb-visibility-reason").textContent).toContain(
      i18nText("ai.orbModalHint"),
    );
  });

  it("设置窗自身不算门：健康态在设置页不占行（2026-12-04 全项目审计）", () => {
    useModalStore.setState({ active: "settings" as never });
    render(<OrbVisibilityHint />);
    expect(screen.queryByTestId("orb-visibility-reason")).toBeNull();
  });

  it("设置窗在场不再遮住后面的门：AI 面板开着时显示的是面板门原因", () => {
    useModalStore.setState({ active: "settings" as never });
    useAiStore.setState({
      sessions: { "tab-a": { request: { kind: "ask", sessionId: "tab-a" } } } as never,
    });
    render(<OrbVisibilityHint />);
    const text = screen.getByTestId("orb-visibility-reason").textContent ?? "";
    expect(text).toContain(i18nText("ai.orbPanelHint"));
    expect(text).not.toContain(i18nText("ai.orbModalHint"));
  });

  it("toast 在场（瞬态避让）：显示暂避原因", () => {
    useToastStore.setState({
      toasts: [{ id: 1, message: "x", closing: false }] as never,
    });
    render(<OrbVisibilityHint />);
    expect(screen.getByTestId("orb-visibility-reason").textContent).toBeTruthy();
  });
});

import i18n from "../i18n";
/** 经 i18n 实际解析取文案（键名漂移即红）。 */
function i18nText(key: string): string {
  return i18n.t(key);
}
