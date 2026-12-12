// App 布局集成测试（原 QuickConnect.test.tsx 的 App 集成面，Task 14 随
// ⌘K 面板并入 palette 迁移至此）：主页骨架渲染 + Ctrl+K 呼出命令面板 +
// refresh 失败横幅。
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { useToastStore } from "./ui/toastStore";
import { useModalStore } from "./ui/modalStore";
import { save } from "@tauri-apps/plugin-dialog";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), Channel: class {} }));
// CSV 导出的原生保存框（2026-10-09 交互优化：导出前选落盘路径）。
const saveDialog = save;
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: vi.fn() }));
// 原生菜单动作事件（2026-10-08 菜单栏启用批次）：捕获回调直驱分发测试。
let menuActionHandler: ((e: { payload: string }) => void) | null = null;
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, cb: (e: { payload: string }) => void) => {
    if (event === "ottr://menu-action") menuActionHandler = cb;
    return () => {};
  }),
}));
// App 挂载即注册 Tauri 事件监听（Task 7 会话事件）；jsdom 无 Tauri runtime，stub 掉
vi.mock("./session/events", () => ({ initSessionEvents: vi.fn(async () => {}) }));
// Task 10（A5）传输事件同上（漏 mock 会让真 listen() 产生 unhandled rejection）
vi.mock("./files/events", () => ({ initTransferEvents: vi.fn(async () => {}) }));
// Phase 3 Task 1（I-1 转办）：监控采样事件接线同上（jsdom 无 Tauri runtime）
vi.mock("./monitor/events", () => ({ initMonitorEvents: vi.fn(async () => {}) }));
// Phase 3 Task 4（B6）：批量结果事件接线同上（jsdom 无 Tauri runtime）
vi.mock("./batch/events", () => ({ initBatchEvents: vi.fn(async () => {}) }));
// Phase 4 Task 1（缺口①）：cron 事件接线同上（真 listen 在 jsdom 无 Tauri
// 运行时会 unhandled reject）。
vi.mock("./cron/events", () => ({ initCronEvents: vi.fn(async () => {}) }));
// Task 12 通知管线同上：只 stub initNotifyEvents，其余保留真实现。
vi.mock("./notify/core", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./notify/core")>();
  return { ...mod, initNotifyEvents: vi.fn(async () => {}) };
});
// Phase 3 Task 3（B5）：告警引擎接线（listen ottr://monitor + 进程轮询）与
// 渠道挂载（vault 读 + reveal）在 App 挂载链触发——jsdom 无 runtime，stub 掉。
vi.mock("./notify/rules", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./notify/rules")>();
  return { ...mod, initAlertEngine: vi.fn(async () => {}) };
});
vi.mock("./notify/channelRegistry", () => ({ remountChannels: vi.fn(async () => {}) }));

import "./i18n";
import App from "./App";
import { useVaultStore } from "./vault/store";
import { useSessionStore, type Session } from "./session/SessionStore";
import { OPEN_TABS_KEY } from "./session/retry";
import { useWorkspaceStore } from "./workspace/workspaceStore";
import type { Host } from "./vault/api";

const mockedInvoke = invoke as unknown as Mock;

const web: Host = {
  id: 1,
  name: "web-01",
  group_id: null,
  tags: [],
  address: "10.0.0.1",
  port: 22,
  username: "deploy",
  protocol: "ssh",
  credential_id: null,
  jump_chain_id: null,
  encoding_override: null,
  theme_override: null,
  monitor_enabled: false,
  is_production: false,
  notes: null,
  created_at: 1,
  updated_at: 1,
};

/** 会话夹具（关空标签回欢迎页用例）：只填渲染/计数消费的字段面。 */
function fakeSession(over: Partial<Session> = {}): Session {
  return {
    id: "sess-1",
    hostId: 1,
    hostName: "web-01",
    address: "10.0.0.1",
    port: 22,
    username: "deploy",
    protocol: "ssh",
    jumpChainId: null,
    status: "connected",
    rustId: null,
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

beforeEach(() => {
  mockedInvoke.mockReset();
  vi.stubGlobal(
    "matchMedia",
    vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })),
  );
  useVaultStore.setState({ hosts: [], hostGroups: [], credentials: [], loading: false, error: null });
  useSessionStore.setState({ sessions: [], activeId: null });
  // workspaceStore 是模块级单例：上一用例经默认落地/动作切过的视图态必须
  // 复位，否则泄漏成假失败（默认落总览逻辑 2026-10-14 起会真实切 mainView；
  // 总览标签态 overviewOpen 2026-10-16 起同源复位）。
  useWorkspaceStore.setState({ mainView: "terminal", overviewOpen: false });
  // 真终端组件（关空标签用例会挂会话）在 jsdom 需要 ResizeObserver stub
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  localStorage.removeItem(OPEN_TABS_KEY);
  vi.unstubAllGlobals();
});

describe("App 主页布局（集成）", () => {
  it("渲染骨架：主机树（refresh 后）+ 主区占位；Ctrl+K 呼出/关闭命令面板（顶栏已收敛进菜单栏）", async () => {
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "hosts_list") return Promise.resolve([web]);
      if (cmd === "credentials_list" || cmd === "host_groups_list" || cmd === "jc_list") return Promise.resolve([]);
      if (cmd === "settings_get") return Promise.resolve(null); // 快捷键覆盖装载降级为默认
      return Promise.reject(new Error(`unexpected command: ${cmd}`));
    });

    render(<App />);
    expect(screen.getByTestId("main-area")).toBeTruthy();
    // refresh 完成后主机树可见；默认落地总览（2026-10-14 用户裁定，独立用例
    // 钉住）——本用例测欢迎占位面，显式回到终端视图。
    await waitFor(() => expect(screen.getByText("web-01")).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId("overview-panel")).toBeTruthy());
    act(() => useWorkspaceStore.setState({ mainView: "terminal" }));
    expect(screen.getByTestId("home-greeting")).toBeTruthy();
    expect(screen.getByTestId("empty-add-host")).toBeTruthy();

    // 选中主机 → 主区切到已选占位
    fireEvent.click(screen.getByText("web-01"));
    expect(screen.getByTestId("main-area").textContent).toContain("Double-click a host");

    // Ctrl+K 呼出命令面板（A12：命令 + 主机双区）
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    await waitFor(() => expect(screen.getByTestId("command-palette")).toBeTruthy());
    // 浏览态无扁平 Commands 总头（评审 P0-4：组节头承载结构），主机区头仍在
    // （范围内查询：侧栏新增「Hosts」区段标题，全局 getByText 会双命中）
    const paletteEl = screen.getByTestId("command-palette");
    expect(paletteEl.textContent).toContain("Hosts");
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(screen.queryByTestId("command-palette")).toBeNull();
  });

  it("主机行每次双击都打开独立终端，单击和行内控件不连接", async () => {
    const attach = vi.fn()
      .mockResolvedValueOnce("pty-1")
      .mockResolvedValueOnce("pty-2")
      .mockRejectedValueOnce(new Error("stub connection failed"));
    mockedInvoke.mockImplementation((cmd: string, args: unknown) => {
      if (cmd === "hosts_list") return Promise.resolve([web]);
      if (cmd === "credentials_list" || cmd === "host_groups_list" || cmd === "jc_list") {
        return Promise.resolve([]);
      }
      if (cmd === "attach_host_session") return attach(args);
      if (cmd === "settings_get") return Promise.resolve(null);
      return Promise.reject(new Error(`unexpected command: ${cmd}`));
    });

    render(<App />);
    await screen.findByTestId("overview-panel");
    const sidebar = within(screen.getByTestId("app-sidebar"));
    const host = sidebar.getByRole("button", { name: /^web-01/ });
    fireEvent.click(host);
    expect(host.closest("li")?.getAttribute("data-selected")).toBe("true");

    const edit = screen.getByRole("button", { name: "Edit host web-01" });
    fireEvent.click(edit);
    fireEvent.dblClick(edit);
    const form = screen.getByRole("dialog", { name: "Edit Host" });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(form.isConnected).toBe(false));

    const remove = screen.getByRole("button", { name: "Delete host web-01" });
    fireEvent.dblClick(remove);
    fireEvent.click(remove);
    expect(screen.getByText("Click again to confirm")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("tab-web-01")).toBeNull();
    expect(attach).toHaveBeenCalledTimes(0);

    fireEvent.dblClick(host);
    await waitFor(() => {
      const tab = screen.getByTestId("tab-web-01");
      expect(tab.getAttribute("aria-selected")).toBe("true");
      expect(tab.getAttribute("data-status")).toBe("connected");
    });
    expect(attach).toHaveBeenCalledTimes(1);

    fireEvent.click(host);
    fireEvent.click(host);
    fireEvent.dblClick(host);
    await waitFor(() => {
      const [first, second] = screen.getAllByTestId("tab-web-01");
      expect(first.getAttribute("aria-selected")).toBe("false");
      expect(second.getAttribute("aria-selected")).toBe("true");
      expect(second.getAttribute("data-status")).toBe("connected");
    });
    const [first, second] = screen.getAllByTestId("tab-web-01");
    expect(screen.getAllByTestId("tab-web-01")).toHaveLength(2);
    expect(attach).toHaveBeenCalledTimes(2);
    expect(attach).toHaveBeenNthCalledWith(1, expect.objectContaining({ hostId: web.id }));
    expect(attach).toHaveBeenNthCalledWith(2, expect.objectContaining({ hostId: web.id }));
    expect(useSessionStore.getState().sessions.map((session) => session.rustId)).toEqual(["pty-1", "pty-2"]);
    fireEvent.click(first);
    expect(first.getAttribute("aria-selected")).toBe("true");
    expect(first.getAttribute("data-status")).toBe("connected");

    fireEvent.dblClick(host);
    await waitFor(() => {
      const active = useSessionStore.getState().sessions.find(
        (session) => session.id === useSessionStore.getState().activeId,
      );
      expect(active).toMatchObject({ status: "disconnected", lastError: "stub connection failed" });
    });
    expect(screen.getAllByTestId("tab-web-01")).toHaveLength(3);
    expect(attach).toHaveBeenCalledTimes(3);
    expect(first.getAttribute("data-status")).toBe("connected");
    expect(second.getAttribute("data-status")).toBe("connected");
  });

  it("右键菜单「连接主机」新开并选中终端页签；已有页签时再连接仍每次新开", async () => {
    const attach = vi.fn()
      .mockResolvedValueOnce("pty-1")
      .mockResolvedValueOnce("pty-2");
    mockedInvoke.mockImplementation((cmd: string, args: unknown) => {
      if (cmd === "hosts_list") return Promise.resolve([web]);
      if (cmd === "credentials_list" || cmd === "host_groups_list" || cmd === "jc_list") {
        return Promise.resolve([]);
      }
      if (cmd === "attach_host_session") return attach(args);
      if (cmd === "settings_get") return Promise.resolve(null);
      return Promise.reject(new Error(`unexpected command: ${cmd}`));
    });

    render(<App />);
    await screen.findByTestId("overview-panel");
    const sidebar = within(screen.getByTestId("app-sidebar"));
    const host = sidebar.getByRole("button", { name: /^web-01/ });

    // 右键主机行 → 点「连接主机」：新开并选中该主机页签、发起一次连接，菜单收回
    fireEvent.contextMenu(host, { clientX: 40, clientY: 60 });
    await screen.findByTestId("host-ctx-menu");
    fireEvent.click(screen.getByTestId("host-ctx-connect"));
    expect(screen.queryByTestId("host-ctx-menu")).toBeNull();
    await waitFor(() => {
      const tab = screen.getByTestId("tab-web-01");
      expect(tab.getAttribute("aria-selected")).toBe("true");
      expect(tab.getAttribute("data-status")).toBe("connected");
    });
    expect(attach).toHaveBeenCalledTimes(1);
    expect(attach).toHaveBeenNthCalledWith(1, expect.objectContaining({ hostId: web.id }));

    // 该主机已有页签时再右键连接：仍每次新开（不复用），两个页签各自独立
    fireEvent.contextMenu(host, { clientX: 40, clientY: 60 });
    await screen.findByTestId("host-ctx-menu");
    fireEvent.click(screen.getByTestId("host-ctx-connect"));
    expect(screen.queryByTestId("host-ctx-menu")).toBeNull();
    await waitFor(() => {
      const [first, second] = screen.getAllByTestId("tab-web-01");
      expect(first.getAttribute("aria-selected")).toBe("false");
      expect(second.getAttribute("aria-selected")).toBe("true");
      expect(second.getAttribute("data-status")).toBe("connected");
    });
    expect(screen.getAllByTestId("tab-web-01")).toHaveLength(2);
    expect(attach).toHaveBeenCalledTimes(2);
    expect(useSessionStore.getState().sessions.map((session) => session.rustId)).toEqual(["pty-1", "pty-2"]);
  });

  it("启动按保存顺序恢复同一主机的多个独立终端页签", async () => {
    const webWithEncoding: Host = { ...web, encoding_override: "gbk" };
    const db: Host = { ...web, id: 2, name: "db-01" };
    const store = useSessionStore.getState();
    store.openTab(webWithEncoding, { autoConnect: false });
    store.openTab(db, { autoConnect: false });
    store.openTab(webWithEncoding, { autoConnect: false, forceNew: true });
    const saved = JSON.stringify([web.id, db.id, web.id]);
    expect(localStorage.getItem(OPEN_TABS_KEY)).toBe(saved);
    useSessionStore.setState({ sessions: [], activeId: null, trees: {}, activePane: {} });

    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "vault_init_status") return Promise.resolve({ status: "ready" });
      if (cmd === "hosts_list") return Promise.resolve([webWithEncoding, db]);
      if (cmd === "credentials_list" || cmd === "host_groups_list" || cmd === "jc_list") {
        return Promise.resolve([]);
      }
      if (cmd === "settings_get") return Promise.resolve(null);
      return Promise.reject(new Error(`unexpected command: ${cmd}`));
    });

    render(<StrictMode><App /></StrictMode>);
    await waitFor(() => expect(screen.getAllByTestId("tab-web-01")).toHaveLength(2));
    const { sessions, activeId } = useSessionStore.getState();
    expect(sessions.map((session) => session.hostId)).toEqual([web.id, db.id, web.id]);
    expect(new Set(sessions.map((session) => session.id)).size).toBe(3);
    expect(sessions.map((session) => session.encoding)).toEqual(["gbk", "utf-8", "gbk"]);
    expect(sessions.every((session) => session.restored && session.status === "disconnected")).toBe(true);
    expect(activeId).toBe(sessions[2].id);
    expect(localStorage.getItem(OPEN_TABS_KEY)).toBe(saved);
    expect(mockedInvoke.mock.calls.some(([cmd]) => cmd === "attach_host_session")).toBe(false);

    const [first, last] = screen.getAllByTestId("tab-web-01");
    fireEvent.click(first);
    expect(first.getAttribute("aria-selected")).toBe("true");
    expect(last.getAttribute("aria-selected")).toBe("false");
  });

  it("默认落地总览（2026-10-14 用户裁定）：有主机打开即总览；空库保留欢迎页", async () => {
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "hosts_list") return Promise.resolve([web]);
      if (cmd === "credentials_list" || cmd === "host_groups_list" || cmd === "jc_list") return Promise.resolve([]);
      return Promise.reject(new Error(`unexpected command: ${cmd}`));
    });
    render(<App />);
    await waitFor(() => expect(screen.getByTestId("overview-panel")).toBeTruthy());
    expect(screen.queryByTestId("home-greeting")).toBeNull();

    cleanup();
    // 空库：欢迎页引导保留（新建主机/导入/⌘K 快捷卡更完整）。先复位视图态
    // （同用例内前一段的真实落地会把 store 留在 overview）。
    useWorkspaceStore.setState({ mainView: "terminal" });
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "hosts_list" || cmd === "credentials_list" || cmd === "host_groups_list" || cmd === "jc_list") {
        return Promise.resolve([]);
      }
      return Promise.reject(new Error(`unexpected command: ${cmd}`));
    });
    render(<App />);
    await waitFor(() => expect(screen.getByTestId("home-greeting")).toBeTruthy());
    expect(screen.queryByTestId("overview-panel")).toBeNull();
  });

  it("refresh 失败（非锁定）：主区显示错误横幅", async () => {
    // 锁定状态查询放行（unlocked），仅数据面失败——真失败仍要横幅
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "vault_security_status") return Promise.resolve({ locked: false, mode: "password" });
      return Promise.reject(new Error("db corrupted"));
    });
    render(<App />);
    await waitFor(() =>
      expect(screen.getByTestId("store-error").textContent).toContain("db corrupted"),
    );
  });

  it("锁定态不显示「数据加载失败」横幅（2026-10-18 用户反馈：锁定不是失败）", async () => {
    // fail-closed：状态查询失败按锁定收敛 → vault 数据命令随之报 locked 错，
    // 锁屏已说明一切，红横幅不再叠加
    mockedInvoke.mockRejectedValue(new Error("vault is locked; unlock with the master password to continue"));
    render(<App />);
    await act(async () => {});
    await waitFor(() => {
      // 数据 refresh 已发生（error 入 store），但锁定期间不外显
      expect(useVaultStore.getState().error).not.toBeNull();
      expect(screen.queryByTestId("store-error")).toBeNull();
    });
  });

  // 2026-10-16 用户需求④：关闭所有标签页后回到首屏（欢迎页）。此前两个残留
  // 会截胡：mainView 停在总览等非终端视图、左树选中态顶着「已选中占位」面。
  it("关闭最后一个会话标签：回欢迎页（视图与左树选中残留一并复位）；总览标签开则激活总览", async () => {
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "hosts_list") return Promise.resolve([web]);
      if (cmd === "credentials_list" || cmd === "host_groups_list" || cmd === "jc_list") return Promise.resolve([]);
      return Promise.reject(new Error(`unexpected command: ${cmd}`));
    });
    render(<App />);
    // 启动默认落总览（总览标签在场）——先等树就绪，再收掉总览标签进纯终端态
    await waitFor(() => expect(screen.getByTestId("overview-panel")).toBeTruthy());
    act(() => {
      useWorkspaceStore.getState().closeOverview();
      useSessionStore.setState({ sessions: [fakeSession()], activeId: "sess-1" });
    });
    await waitFor(() =>
      expect(screen.getByTestId("main-area").className).toContain("terminal-mode"),
    );
    // 单击选中主机（双击开标签前的必经残留，会话已在场不影响选中语义）
    fireEvent.click(
      screen.getAllByText("web-01").find((el) => el.closest(".host-row"))!,
    );
    // 关掉最后一个标签（等价 closeTab 收尾后的会话清空）
    act(() => {
      useSessionStore.setState({ sessions: [], activeId: null });
    });
    await waitFor(() => expect(screen.getByTestId("home-greeting")).toBeTruthy());
    // 不是「已选中占位」面：选中残留已随关空复位
    expect(screen.getByTestId("main-area").textContent).not.toContain("Double-click a host");

    // 总览标签在场时关空全部会话：激活总览标签（剩余标签自然顺位）
    act(() => {
      useWorkspaceStore.getState().openOverview();
      useSessionStore.setState({ sessions: [fakeSession()], activeId: "sess-1" });
    });
    act(() => {
      useSessionStore.setState({ sessions: [], activeId: null });
    });
    await waitFor(() => expect(screen.getByTestId("overview-panel")).toBeTruthy());
  });

  // 评审 M-4（fix round 1/5）终端聚焦守卫：target 在 [data-terminal] 容器内时
  // 全局监听只拦 Shift 系分屏与 ⌘K——裸 Ctrl+D（终端 EOF）必须不被
  // preventDefault（放行 PTY）。
  it("终端聚焦守卫：终端内 Ctrl+D 放行（defaultPrevented=false）、Ctrl+Shift+D 仍拦截、Ctrl+N 被守卫挡", async () => {
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "hosts_list" || cmd === "credentials_list" || cmd === "host_groups_list" || cmd === "jc_list") {
        return Promise.resolve([]);
      }
      return Promise.reject(new Error(`unexpected command: ${cmd}`));
    });
    render(<App />);
    const term = document.createElement("div");
    term.setAttribute("data-terminal", "");
    document.body.appendChild(term);

    // 裸 Ctrl+D：registry 已不注册 + 守卫双保险 → 事件原样放行（到 PTY）
    expect(fireEvent.keyDown(term, { key: "d", ctrlKey: true })).toBe(true);
    // Ctrl+Shift+D（分屏右）：terminalSafe + 带 Shift → 拦截（preventDefault）
    expect(fireEvent.keyDown(term, { key: "D", ctrlKey: true, shiftKey: true })).toBe(false);
    // ⌘K / Ctrl+K（面板）：terminalSafe 例外 → 拦截
    expect(fireEvent.keyDown(term, { key: "k", ctrlKey: true })).toBe(false);
    // Ctrl+N（新建主机）：非 terminalSafe → 守卫挡下、不拦截
    expect(fireEvent.keyDown(term, { key: "n", ctrlKey: true })).toBe(true);
    // T15：Ctrl+R（history.search，非 terminalSafe）→ 终端内放行（shell 反向
    // 搜索），且历史面板不被呼出
    expect(fireEvent.keyDown(term, { key: "r", ctrlKey: true })).toBe(true);
    expect(screen.queryByTestId("history-search")).toBeNull();

    // 对照：终端外（target = body）Ctrl+N 照常拦截；Ctrl+R 呼出历史面板
    expect(fireEvent.keyDown(document.body, { key: "n", ctrlKey: true })).toBe(false);
    expect(fireEvent.keyDown(document.body, { key: "r", ctrlKey: true })).toBe(false);
    await waitFor(() => expect(screen.getByTestId("history-search")).toBeTruthy());
    expect(mockedInvoke).toHaveBeenCalledWith("history_search", {
      query: "",
      hostId: null,
      limit: 50,
    });

    term.remove();
  });
});

// Phase 5 T1 顶栏收纳 → 2026-10-08 菜单栏启用批次的演进：顶栏整排（命令面板/
// 工具/通知/设置/主题）已收敛进原生菜单栏（用户口径：不占内容区空间）。原
// 「工具下拉/主题下拉」交互测试随之退役，等价语义由「原生菜单栏动作分发」
// describe 承担（同源 runToolAction/setMode）；入口齐全性由 menu.rs 单测钉
// （tools_submenu_mirrors_topbar_tools / theme_submenu_lists_all_seven_themes）。

// 2026-10-08 菜单栏启用批次：原生菜单动作（theme.set.* / tool.*）经
// ottr://menu-action 直派单一来源（runToolAction / setMode），与顶栏下拉同源。
describe("App 原生菜单栏动作分发（theme.set.* / tool.*）", () => {
  // App 的菜单监听有 Tauri 运行时门卫（IS_TAURI）——jsdom 下伪造标记放行。
  beforeEach(() => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  });
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    menuActionHandler = null;
  });

  function listMock() {
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "menu_set_theme") return Promise.resolve();
      if (
        cmd === "hosts_list" || cmd === "credentials_list" || cmd === "host_groups_list" ||
        cmd === "jc_list" || cmd === "pf_list" || cmd === "cj_list" || cmd === "nc_list" ||
        cmd === "ar_list" || cmd === "mcp_grants_list"
      ) {
        return Promise.resolve([]);
      }
      if (cmd === "snippets_list") return Promise.resolve([]);
      if (cmd === "mcp_status") {
        return Promise.resolve({
          enabled: false, listening: false, socket_path: null,
          approvals_pending: 0, grants_count: 0,
        });
      }
      return Promise.reject(new Error(`unexpected command: ${cmd}`));
    });
  }

  it("Ctrl+Tab/Ctrl+Shift+Tab 切换会话标签（2026-10-18 入口审计补齐）：根会话序循环 + 库级视图让位", async () => {
    listMock();
    render(<App />);
    await act(async () => {});
    const s1 = fakeSession({ id: "s1", hostName: "web-01", rustId: "pty-1" });
    const s2 = fakeSession({ id: "s2", hostName: "db-01", rustId: "pty-2" });
    useSessionStore.setState({ sessions: [s1, s2], activeId: "s1" });
    // 库级视图（定时任务）激活时切标签 = 离开库级视图回终端
    useWorkspaceStore.setState({ mainView: "cron", overviewOpen: true });
    act(() =>
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Tab", ctrlKey: true, bubbles: true }),
      ),
    );
    expect(useSessionStore.getState().activeId).toBe("s2");
    const ws = useWorkspaceStore.getState();
    expect(ws.mainView).toBe("terminal");
    expect(ws.overviewOpen).toBe(true); // 让位 ≠ 关闭
    // 反向（Shift）回绕到前一个
    act(() =>
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Tab", ctrlKey: true, shiftKey: true, bubbles: true }),
      ),
    );
    expect(useSessionStore.getState().activeId).toBe("s1");
    useWorkspaceStore.setState({ mainView: "terminal", overviewOpen: false });
    useSessionStore.setState({ sessions: [], activeId: null });
  });

  // 2026-11-01 功能审计 P1 回归：hosts.export 是 ⌘K 与 Win/Linux 汉堡的条目
  // id，此前 handleAction 无对应分支（只转交 tool.* 前缀）——两处入口都是死
  // 点击，「导出主机」在非 mac 平台无任何可用入口。
  it("hosts.export 动作派发到导出主机对话框", async () => {
    listMock();
    render(<App />);
    await waitFor(() => expect(menuActionHandler).toBeTruthy());
    act(() => menuActionHandler?.({ payload: "hosts.export" }));
    expect(useModalStore.getState().active).toBe("exportHosts");
  });

  it("theme.set.<id> 切主题 + menu_set_theme 同步勾选", async () => {
    listMock();
    render(<App />);
    await act(async () => {});
    expect(menuActionHandler).toBeTruthy();
    act(() => menuActionHandler!({ payload: "theme.set.oled" }));
    // data-theme = 主题 id 本体（oled；暗底系 resolved 另算——见 ThemeContext）
    expect(document.documentElement.dataset.theme).toBe("oled");
    await waitFor(() =>
      expect(mockedInvoke).toHaveBeenCalledWith("menu_set_theme", { themeId: "oled" }),
    );
    localStorage.removeItem("ottr.settings.theme");
  });

  it("tool.credentials 打开凭据对话框（原顶栏工具下拉主链的菜单等价）", async () => {
    listMock();
    render(<App />);
    await waitFor(() => expect(menuActionHandler).toBeTruthy());
    act(() => menuActionHandler!({ payload: "tool.credentials" }));
    await waitFor(() => expect(screen.getByTestId("credentials-dialog")).toBeTruthy());
  });

  // 用户反馈「通知中心点击无任何响应」的回归钉：菜单动作直派链必须打开面板
  // （2026-10-16 IA 重构：通知中心升主区宽幅视图——再派一次幂等保持）。
  it("tool.notify-center 打开通知中心主区视图；再派一次保持打开", async () => {
    listMock();
    render(<App />);
    await waitFor(() => expect(menuActionHandler).toBeTruthy());
    act(() => menuActionHandler!({ payload: "tool.notify-center" }));
    expect(screen.getByTestId("notify-panel")).toBeTruthy();
    expect(useWorkspaceStore.getState().mainView).toBe("notifications");
    act(() => menuActionHandler!({ payload: "tool.notify-center" }));
    expect(useWorkspaceStore.getState().mainView).toBe("notifications");
    expect(screen.getByTestId("notify-panel")).toBeTruthy();
  });

  // 2026-10-16 IA 重构：工具面板升主区视图——tool.cron 打开定时任务宽幅视图
  it("tool.cron 打开定时任务主区视图", async () => {
    listMock();
    useWorkspaceStore.setState({ mainView: "terminal" });
    render(<App />);
    await act(async () => {});
    expect(menuActionHandler).toBeTruthy();
    act(() => menuActionHandler!({ payload: "tool.cron" }));
    await waitFor(() => expect(useWorkspaceStore.getState().mainView).toBe("cron"));
  });
});

// theme-suite T1 → 2026-10-08 菜单栏启用批次：「导出主机 CSV」入口收敛到
// 原生工具菜单（tool.export-hosts-csv → runToolAction 同一命令面）。状态条
// 反馈（落盘路径/错误/6 秒自清）语义不变。
describe("App 工具菜单导出主机（2026-10-16 四格式对话框）", () => {
  // 菜单监听门卫（IS_TAURI）：jsdom 伪造运行时标记放行（先例 VaultInitGate.test）。
  beforeEach(() => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  });
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    menuActionHandler = null;
  });

  beforeEach(() => {
    useToastStore.setState({ toasts: [] });
  });

  function listMock(exportImpl: () => Promise<string>) {
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "hosts_list" || cmd === "credentials_list" || cmd === "host_groups_list" || cmd === "jc_list") {
        return Promise.resolve([]);
      }
      if (cmd === "export_hosts_csv") return exportImpl();
      return Promise.reject(new Error(`unexpected command: ${cmd}`));
    });
  }

  it("菜单动作打开导出对话框；CSV 导出到所选路径并经 Toast 告知；6 秒后自动清除", async () => {
    vi.useFakeTimers();
    try {
      listMock(() => Promise.resolve("/tmp/ottr/hosts-2026.csv"));
      vi.mocked(saveDialog).mockResolvedValue("/tmp/ottr/hosts-2026.csv");
      render(<App />);
      // listen 是立即 resolve 的 mock：一轮 act 即赋值 handler（此处 fake timers
      // 生效中，waitFor 的轮询定时器会被冻结——禁用 waitFor，防超时连锁）。
      await act(async () => {});
      expect(menuActionHandler).toBeTruthy();
      act(() => menuActionHandler!({ payload: "tool.export-hosts" }));
      await act(async () => {});
      // 对话框在册（四格式选单，缺省 CSV）
      expect(screen.getByTestId("export-dialog")).toBeTruthy();
      expect(screen.getByTestId("export-format-csv").getAttribute("aria-checked")).toBe("true");
      fireEvent.click(screen.getByTestId("export-start"));
      // 冲刷动态 import + save + invoke promise 链（fake timers 不影响微任务）
      await act(async () => {});
      expect(saveDialog).toHaveBeenCalledWith(
        expect.objectContaining({ defaultPath: "ottr-hosts.csv" }),
      );
      expect(mockedInvoke).toHaveBeenCalledWith("export_hosts_csv", {
        path: "/tmp/ottr/hosts-2026.csv",
      });
      const status = screen.getByTestId("toast-stack");
      expect(status.textContent).toContain("/tmp/ottr/hosts-2026.csv");

      // advance 包 act：定时器回调的 setState 需要 act 界内冲刷（React 调度
      // 计时器同样被 fake，裸 advance 后 rerender 不落地）。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6000);
      });
      expect(screen.queryByTestId("toast-stack")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("保存框取消：不发起导出、无 Toast（回到对话框选择态）", async () => {
    listMock(() => Promise.resolve("/tmp/ottr/hosts-2026.csv"));
    vi.mocked(saveDialog).mockResolvedValue(null);
    render(<App />);
    await act(async () => {});
    act(() => menuActionHandler!({ payload: "tool.export-hosts" }));
    await act(async () => {});
    expect(screen.getByTestId("export-dialog")).toBeTruthy();
    fireEvent.click(screen.getByTestId("export-start"));
    await act(async () => {});
    expect(mockedInvoke).not.toHaveBeenCalledWith(
      "export_hosts_csv",
      expect.anything(),
    );
    // 取消 = 对话框回选择态（不关闭、无 toast）
    expect(screen.getByTestId("export-dialog")).toBeTruthy();
    expect(screen.queryByTestId("toast-stack")).toBeNull();
  });

  it("导出失败：对话框就地错误面 + 可重试", async () => {
    listMock(() => Promise.reject(new Error("vault locked")));
    vi.mocked(saveDialog).mockResolvedValue("/tmp/ottr/hosts-2026.csv");
    render(<App />);
    await act(async () => {});
    expect(menuActionHandler).toBeTruthy();
    act(() => menuActionHandler!({ payload: "tool.export-hosts" }));
    await act(async () => {});
    fireEvent.click(screen.getByTestId("export-start"));
    await waitFor(() => expect(screen.getByTestId("export-failed")).toBeTruthy());
    expect(screen.getByTestId("export-failed").textContent).toContain("vault locked");
    // 重试入口在错误面同框（同一对话框内重跑，不重开菜单）
    expect(screen.getByTestId("export-start")).toBeTruthy();
  });
});
;

describe("App 工具菜单 → workspace 路由（UI 批次一 Task 2）", () => {
  // 菜单监听门卫（IS_TAURI）：jsdom 伪造运行时标记放行（先例 VaultInitGate.test）。
  beforeEach(() => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  });
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    menuActionHandler = null;
  });

  function listMock() {
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "hosts_list" || cmd === "credentials_list" || cmd === "host_groups_list" || cmd === "jc_list") {
        return Promise.resolve([]);
      }
      // T3：batch 实体视图挂载即拉 snippets（迁主区后的新触发面）
      if (cmd === "snippets_list") return Promise.resolve([]);
      // T4：dock 五实体面板挂载即取数——回空清单（面板空态可渲染）
      if (cmd === "mcp_status") {
        return Promise.resolve({
          enabled: false,
          listening: false,
          socket_path: null,
          approvals_pending: 0,
          grants_count: 0,
        });
      }
      if (
        cmd === "pf_list" || cmd === "cj_list" || cmd === "nc_list" ||
        cmd === "ar_list" || cmd === "mcp_grants_list"
      ) {
        return Promise.resolve([]);
      }
      return Promise.reject(new Error(`unexpected command: ${cmd}`));
    });
  }

  beforeEach(() => {
    useWorkspaceStore.setState({ mainView: "terminal" });
  });

  it("转发/定时任务 → 主区宽幅视图（互斥切换）", async () => {
    listMock();
    render(<App />);
    await act(async () => {});
    expect(menuActionHandler).toBeTruthy();

    act(() => menuActionHandler!({ payload: "tool.forwards" }));
    expect(useWorkspaceStore.getState().mainView).toBe("forwards");
    expect(screen.getByTestId("forward-panel")).toBeTruthy(); // 实体在主区

    // 宽幅视图互斥：开 cron 即切换 forwards——主区一次显示一个
    act(() => menuActionHandler!({ payload: "tool.cron" }));
    expect(useWorkspaceStore.getState().mainView).toBe("cron");
    expect(screen.getByTestId("cron-panel")).toBeTruthy();
    expect(screen.queryByTestId("forward-panel")).toBeNull();
  });

  it("告警 → 设置「告警」分区跳转；跳板链 → 主区宽幅视图；总览/批量 → 主区实体视图", async () => {
    listMock();
    render(<App />);
    await act(async () => {});
    expect(menuActionHandler).toBeTruthy();

    // 2026-10-16 IA 重构：告警弹框退役，跳设置「告警」分区（定向分区直落）
    act(() => menuActionHandler!({ payload: "tool.alerts" }));
    expect(screen.getByTestId("security-settings")).toBeTruthy();
    expect(screen.getByTestId("alerts-pane")).toBeTruthy();
    fireEvent.click(screen.getByTestId("settings-dialog-close"));
    expect(screen.queryByTestId("security-settings")).toBeNull();

    act(() => menuActionHandler!({ payload: "tool.jump-chains" }));
    expect(useWorkspaceStore.getState().mainView).toBe("jumpchains");
    expect(screen.getByTestId("jump-editor")).toBeTruthy();

    // MCP（2026-10-14 设置类收敛）：工具清单已无 mcp 项——事件无分派，
    // 不动当前视图（MCP 单一家 = 设置页 MCP 分区，经侧栏进入）。
    act(() => menuActionHandler!({ payload: "tool.mcp" }));
    expect(useWorkspaceStore.getState().mainView).toBe("jumpchains");

    // 总览/批量 = 主区互斥视图（零会话也可开——原对话框语义；T3 起挂实体）。
    // 容器 testid 自 T3 起为实体自带的 overview-panel/batch-panel。
    act(() => menuActionHandler!({ payload: "tool.overview" }));
    expect(screen.getByTestId("overview-panel").getAttribute("data-view")).toBe("overview");
    act(() => menuActionHandler!({ payload: "tool.batch" }));
    expect(screen.getByTestId("batch-panel").getAttribute("data-view")).toBe("batch");
    fireEvent.click(screen.getByTestId("slot-back-terminal"));
    expect(screen.queryByTestId("batch-panel")).toBeNull();
    expect(screen.queryByTestId("overview-panel")).toBeNull();
    expect(screen.getByTestId("main-area").textContent).toContain("Pick a host");
  });

  // 2026-10-26 用户反馈：弹出同步弹框时不要隐藏下面的设置面板——同步框是设置
  // 页的子弹框，叠在设置之上；取消/✕/Esc 只收子框，设置原地不动（此前它占
  // 全局槽位把设置顶掉、关闭再跳回，形态是「换页」不是「叠层」）。
  it("立即同步弹框叠在设置页之上：设置不被顶掉，关闭子框后设置仍停在同步分区", async () => {
    listMock();
    // 已保存的本地目录通道 → 「立即同步」可用
    const base = mockedInvoke.getMockImplementation()!;
    mockedInvoke.mockImplementation((cmd: string, args?: unknown) => {
      if (cmd === "settings_get") {
        const key = (args as { key?: string } | undefined)?.key;
        if (key === "sync.channel") return Promise.resolve("localdir");
        if (key === "sync.config.localdir") return Promise.resolve({ path: "/tmp/ottr-sync" });
        return Promise.resolve(null);
      }
      return base(cmd, args);
    });
    render(<App />);
    await act(async () => {});

    act(() => {
      useModalStore.getState().open("settings");
    });
    fireEvent.click(screen.getByTestId("settings-nav-sync"));
    const syncNow = screen.getByTestId("sync-now") as HTMLButtonElement;
    await waitFor(() => expect(syncNow.disabled).toBe(false));
    fireEvent.click(syncNow);

    // 子框与设置同时在场；子框 portal 到 body、DOM 位于设置之后（同 z 层靠后即在上）
    const settings = screen.getByTestId("security-settings");
    const sync = screen.getByTestId("sync-dialog");
    expect(settings.compareDocumentPosition(sync) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(sync.parentElement).toBe(document.body);
    expect(useModalStore.getState().active).toBe("settings"); // 槽位仍归设置

    // 关闭子框 → 设置原地不动、仍停在同步分区
    fireEvent.click(screen.getByTestId("sync-dialog-close"));
    expect(screen.queryByTestId("sync-dialog")).toBeNull();
    expect(screen.getByTestId("security-settings")).toBeTruthy();
    expect(screen.getByTestId("sync-pane").hasAttribute("hidden")).toBe(false);

    // 再开子框，Esc 只收栈顶的子框，不穿透到设置
    fireEvent.click(screen.getByTestId("sync-now"));
    expect(screen.getByTestId("sync-dialog")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("sync-dialog")).toBeNull();
    expect(screen.getByTestId("security-settings")).toBeTruthy();

    // 设置页自己的关闭仍正常；Esc 现在轮到设置
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("security-settings")).toBeNull();
  });
});
