// 悬浮球 × 真实 App 集成复现（2026-11-28 v1.7.14 用户报障「更新后球哪去了」）：
// preview 种子树不跑真实 App 初始化链（挂载点在 App.tsx:848，独立于预览树），
// 此前所有「渲染正常」结论只对预览树成立。本文件渲染**真实 <App/>**，种齐
// 十道门的状态后断言球挂载——jsdom 里复现/排除用户环境的门态差异。
import { cleanup, render, screen, act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  save: vi.fn(),
  open: vi.fn(),
  message: vi.fn(),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));
vi.mock("./session/events", () => ({ initSessionEvents: vi.fn(async () => {}) }));
vi.mock("./files/events", () => ({ initTransferEvents: vi.fn(async () => {}) }));
vi.mock("./monitor/events", () => ({ initMonitorEvents: vi.fn(async () => {}) }));
vi.mock("./batch/events", () => ({ initBatchEvents: vi.fn(async () => {}) }));
vi.mock("./cron/events", () => ({ initCronEvents: vi.fn(async () => {}) }));
vi.mock("./notify/core", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./notify/core")>();
  return { ...mod, initNotifyEvents: vi.fn(async () => {}) };
});
vi.mock("./notify/rules", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./notify/rules")>();
  return { ...mod, initAlertEngine: vi.fn(async () => {}) };
});
vi.mock("./notify/channelRegistry", () => ({ remountChannels: vi.fn(async () => {}) }));

import "./i18n";
import App from "./App";
import { useOrbStore } from "./ai/orbStore";
import { useVaultInitGate } from "./security/VaultInitGate";
import { useVaultLockStore } from "./security/VaultLockStore";
import { useModalStore } from "./ui/modalStore";
import { useOttyStore } from "./ui/otty/ottyStore";
import { useToastStore } from "./ui/toastStore";
import { useSessionStore, type Session } from "./session/SessionStore";
import { useWorkspaceStore } from "./workspace/workspaceStore";
import { useVaultStore } from "./vault/store";

const mockedInvoke = invoke as unknown as ReturnType<typeof vi.fn>;

function fakeSession(over: Partial<Session> = {}): Session {
  return {
    id: "sess-1",
    hostId: 1,
    hostName: "NAS-local",
    address: "10.0.0.1",
    port: 22,
    username: "deploy",
    protocol: "ssh",
    jumpChainId: null,
    status: "connected",
    rustId: "rust-1",
    attempt: 0,
    lastError: null,
    nextRetryAt: null,
    paneOf: null,
    encoding: "utf-8",
    encodingOverride: "utf-8",
    encodingHint: null,
    isProduction: false,
    ...over,
  };
}

/** 十道门全开种子（与 AskOttrOrb 可见性门一一对应）。 */
function seedAllGatesOpen() {
  useWorkspaceStore.setState({ mainView: "terminal", overviewOpen: false });
  useOrbStore.setState({ enabled: true, position: null, dismissed: false });
  useModalStore.setState({ active: null });
  useVaultLockStore.setState({ phase: "unlocked", mode: "password" });
  useVaultInitGate.setState({ phase: "ready", error: null });
  useOttyStore.setState({ current: null, queue: [], enabled: true });
  useToastStore.setState({ toasts: [] });
  useSessionStore.setState({
    sessions: [fakeSession()],
    activeId: "sess-1",
    activePane: { "sess-1": "sess-1" },
  });
}

beforeEach(() => {
  mockedInvoke.mockReset();
  mockedInvoke.mockImplementation((cmd: string) => {
    if (cmd === "hosts_list") return Promise.resolve([]);
    if (
      cmd === "credentials_list" ||
      cmd === "host_groups_list" ||
      cmd === "jc_list" ||
      cmd === "settings_get" ||
      cmd === "window_state_get" ||
      cmd === "window_state_get_remember"
    ) {
      return Promise.resolve([]);
    }
    if (cmd === "vault_security_status") {
      // 免密模式 + 未锁定（refreshStatus 失败会 fail-closed 置 locked）
      return Promise.resolve({ mode: "keyring", locked: false, masterPasswordSet: false });
    }
    return Promise.reject(new Error(`unexpected command: ${cmd}`));
  });
  vi.stubGlobal(
    "matchMedia",
    vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })),
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  useVaultStore.setState({ hosts: [], hostGroups: [], credentials: [], loading: false, error: null });
  useSessionStore.setState({ sessions: [], activeId: null });
  useWorkspaceStore.setState({ mainView: "terminal", overviewOpen: false });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("悬浮球 × 真实 App（十道门在真实挂载链下）", () => {
  it("终端视图 + 已连接会话 + 开关开：球应挂载（v1.7.14 用户报障复现面）", async () => {
    seedAllGatesOpen();
    await act(async () => {
      render(<App />);
    });
    // 门状态逐个显式断言（球不在时能直接看出哪扇门挂了）
    const ws = useWorkspaceStore.getState();
    const orb = useOrbStore.getState();
    const gate = useVaultInitGate.getState();
    const lock = useVaultLockStore.getState();
    const modal = useModalStore.getState();
    const session = useSessionStore.getState();
    // eslint-disable-next-line no-console
    console.log("[orb-gates]", JSON.stringify({
      mainView: ws.mainView,
      enabled: orb.enabled,
      dismissed: orb.dismissed,
      initPhase: gate.phase,
      lockPhase: lock.phase,
      activeModal: modal.active,
      sessions: session.sessions.map((s) => ({ id: s.id, status: s.status, rustId: s.rustId })),
      activeId: session.activeId,
      activePane: session.activePane,
      toasts: useToastStore.getState().toasts.length,
      otty: useOttyStore.getState().current !== null,
    }));
    expect(screen.queryByTestId("ask-ottr-orb")).not.toBeNull();
  });
});
