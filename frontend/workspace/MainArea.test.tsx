// MainArea 路由组件测试（UI 批次一 Task 2；T3 实体迁入）：mainView 五视图切换
// 互斥 / 终端隐藏常驻不变量（切走不卸载、切回恢复）/ filesOnly 覆盖 / 零会话占
// 位面。重_children（xterm/文件/进程/侧栏）mock 成标记节点——本套件只验路由与
// 挂载面；overview/batch 挂真实体（轻组件，T3 迁入的挂载域本体）。
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// T3：batch 视图挂载即拉 snippets_list——jsdom 无 Tauri runtime，stub 掉
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => []) }));
// 方案 B（2026-10-19）+ 热修（切换器迁出隐藏容器）：TerminalArea 只剩画布、
// TerminalToolbar 独立组件承载 toolbarExtra——mock 渲染 children 以便本套件
// 照旧断言路由态（view-* testid 不变）。
vi.mock("../terminal/Terminal", () => ({
  TerminalArea: () => <div data-testid="terminal-area" />,
  TerminalToolbar: ({
    toolbarExtra,
    terminalControls = true,
  }: {
    toolbarExtra?: React.ReactNode;
    terminalControls?: boolean;
  }) => (
    <div data-testid="terminal-toolbar" data-terminal-controls={String(terminalControls)}>
      {toolbarExtra}
    </div>
  ),
}));
vi.mock("../session/TabBar", () => ({ TabBar: () => <div data-testid="tabbar" /> }));
vi.mock("../files/FilePanel", () => ({ FilePanel: () => <div data-testid="file-panel" /> }));
vi.mock("../monitor/ProcessBrowser", () => ({
  ProcessBrowser: () => <div data-testid="process-browser" />,
}));
vi.mock("../ai/DiagnosePanel", () => ({
  DiagnosePanel: (props: { sessionId?: string }) => (
    <div data-testid="diagnose-panel" data-session={props.sessionId ?? ""} />
  ),
}));
vi.mock("../monitor/MonitorSidebar", () => ({
  MonitorSidebar: () => <div data-testid="monitor-sidebar" />,
  // 监控面板（会话级子页签）：面板层级契约用例需要它真实渲染出
  // WorkspaceViewShell 包裹的结构（真组件依赖采样器，测试里用占位）。
  MonitorPanel: () => <div data-testid="monitor-panel-stub" />,
}));
vi.mock("../plugins/PluginSidebar", () => ({
  PluginSidebar: () => <div data-testid="plugin-sidebar" />,
}));
// 可状态化的录制 mock：anyRecording 开关供「库级页签录制指示保留」用例驱动。
const recordMock = vi.hoisted(() => ({ anyRecording: false }));
vi.mock("../history/RecordToggle", () => ({
  RecordToggle: () => <div data-testid="record-toggle" />,
  useAnyRecording: () => recordMock.anyRecording,
}));

import "../i18n";
import type { Session } from "../session/SessionStore";
import { useSessionStore } from "../session/SessionStore";
import { useAiStore } from "../ai/aiStore";
import type { Host } from "../vault/api";
import { useVaultStore } from "../vault/store";
import { MainArea } from "./MainArea";
import { useWorkspaceStore } from "./workspaceStore";

/** Host 测试夹具（空态快捷卡用；只填渲染/断言消费的字段面）。 */
function fakeHost(over: Partial<Host> & Pick<Host, "id" | "name">): Host {
  return {
    group_id: null,
    tags: [],
    address: "127.0.0.1",
    port: 2222,
    username: "spike",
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
    ...over,
  };
}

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
    rustId: "pty-1",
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

function seedSessions(list: Session[]) {
  useSessionStore.setState({ sessions: list, activeId: list[0]?.id ?? null });
}

beforeEach(() => {
  useWorkspaceStore.setState({ mainView: "terminal", overviewOpen: false });
  useSessionStore.setState({ sessions: [], activeId: null });
  useVaultStore.setState({ hosts: [], hostGroups: [], credentials: [], loading: false, error: null });
});

afterEach(() => {
  cleanup();
});

describe("MainArea：terminal 视图（默认）", () => {
  it("终端可见 + 诊断面板 + 视图切换三按钮（监控/插件侧栏已退役 2026-10-13）", () => {
    seedSessions([fakeSession()]);
    // 面板只在**有请求**时占位（has-ai-panel 类同理）——无请求时面板不渲染，
    // 工具行也不必为它让位（长语言下工具行折行而非被切）。
    useAiStore.setState({
      sessions: {
        "sess-1": {
          request: {
            kind: "diagnose",
            sessionId: "sess-1",
            rustId: "pty-1",
            hostId: 1,
            hostName: "h1",
            exitCode: 1,
            command: "false",
          },
          status: "done",
          answer: "",
          errorKind: null,
          error: null,
          redactions: [],
          settingsUsed: null,
          seen: true,
          usage: null,
          modelUsed: null,
          elapsedMs: null,
          messages: [],
          conversationId: "",
          target: null,
          scope: null,
          runId: null,
          draft: "",
          conversationReadonly: false,
        },
      },
    });
    render(<MainArea storeError={null} selected={null} onOpenAiSettings={() => {}} />);
    expect(screen.getByTestId("terminal-area")).toBeTruthy();
    expect(screen.getByTestId("term-holder").getAttribute("data-hidden")).toBe("false");
    expect(screen.getByTestId("diagnose-panel")).toBeTruthy();
    expect(screen.queryByTestId("monitor-sidebar")).toBeNull();
    expect(screen.queryByTestId("plugin-sidebar")).toBeNull();
    expect(screen.getByTestId("view-terminal").getAttribute("data-active")).toBe("true");
    expect(screen.getByTestId("view-files")).toBeTruthy();
    expect(screen.getByTestId("view-processes")).toBeTruthy();
  });

  it("无 AI 请求 → 面板不占位（has-ai-panel 类不加，工具行可折行）", () => {
    // 2026-11-03 审计整改：面板列只在**真的有请求**时占位。此前类是无条件加的
    // → 工具行被强制 max-content + 横向滚动 → 长语言（西/意）下右侧按钮被切掉。
    seedSessions([fakeSession()]);
    useAiStore.setState({ sessions: {} });
    render(<MainArea storeError={null} selected={null} onOpenAiSettings={() => {}} />);
    expect(screen.queryByTestId("diagnose-panel")).toBeNull();
    expect(
      screen.getByTestId("main-area").className.includes("has-ai-panel"),
    ).toBe(false);
  });

  // R1（ask-ottr-orb Task 3）：面板必须挂**聚焦 pane**（activePane[activeId] ??
  // activeId）——分屏时 openAsk 写进子 pane 的切片，此前 MainArea 按根
  // activeSession 取面板 → 子 pane 提问后右栏一片空白（面板错挂根会话）。
  it("R1：分屏子 pane 聚焦时 AI 面板跟随子 pane（不再错挂根会话）", () => {
    const root = fakeSession({ id: "root-1" });
    const child = fakeSession({ id: "child-1", paneOf: "root-1", rustId: "pty-child" });
    seedSessions([root, child]);
    useSessionStore.setState({ activeId: "root-1", activePane: { "root-1": "child-1" } });
    const askSlice = {
      request: {
        kind: "ask" as const,
        sessionId: "child-1",
        rustId: "pty-child",
        hostId: 1,
        hostName: "web-01",
        target: null,
      },
      status: "idle" as const,
      answer: "",
      errorKind: null,
      error: null,
      redactions: [],
      settingsUsed: null,
      seen: true,
      usage: null,
      modelUsed: null,
      elapsedMs: null,
      messages: [],
      conversationId: "conv-child",
      target: null,
      scope: null,
      runId: null,
      draft: "",
      conversationReadonly: false,
    };
    // 提问落在聚焦子 pane：面板应挂 child-1
    useAiStore.setState({ sessions: { "child-1": askSlice } });
    const view = render(<MainArea storeError={null} selected={null} onOpenAiSettings={() => {}} />);
    expect(screen.getByTestId("diagnose-panel").getAttribute("data-session")).toBe("child-1");
    view.unmount();
    // 根会话的旧面板不得顶替子 pane 的位置（面板跟着聚焦 pane 走）
    useAiStore.setState({ sessions: { "root-1": { ...askSlice, request: { ...askSlice.request, sessionId: "root-1" } } } });
    render(<MainArea storeError={null} selected={null} onOpenAiSettings={() => {}} />);
    expect(screen.queryByTestId("diagnose-panel")).toBeNull();
    expect(screen.getByTestId("main-area").className.includes("has-ai-panel")).toBe(false);
  });

  it("零会话：占位面（选中主机 / 错误横幅）", () => {
    render(
      <MainArea storeError={null} selected={null} onOpenAiSettings={() => {}} />,
    );
    expect(screen.getByTestId("main-area").textContent).toContain("Pick a host");
    cleanup();
    render(
      <MainArea
        storeError="vault boom"
        selected={null}
        onOpenAiSettings={() => {}}
      />,
    );
    expect(screen.getByTestId("store-error").textContent).toContain("vault boom");
  });

  // 2026-11-01 功能审计 P2-20：库级错误横幅此前只挂在「零会话」空态里——
  // 有会话时（常态）删除主机/凭据失败、刷新失败全部静默。
  it("会话态也渲染库级错误横幅（删除失败不再无声）", () => {
    seedSessions([fakeSession()]);
    render(
      <MainArea storeError="vault boom" selected={null} onOpenAiSettings={() => {}} />,
    );
    expect(screen.getByTestId("store-error").textContent).toContain("vault boom");
  });
});

describe("MainArea：终端常驻不变量（visibility 制式）", () => {
  it("切 files：终端 DOM 保留但隐藏，FilePanel 挂载，侧栏让位", () => {
    seedSessions([fakeSession()]);
    render(<MainArea storeError={null} selected={null} onOpenAiSettings={() => {}} />);
    fireEvent.click(screen.getByTestId("view-files"));
    // 不变量核心断言：终端组件仍在 document（未卸载），仅 data-hidden
    expect(screen.getByTestId("terminal-area")).toBeTruthy();
    expect(screen.getByTestId("term-holder").getAttribute("data-hidden")).toBe("true");
    expect(screen.getByTestId("file-panel")).toBeTruthy();
    expect(screen.queryByTestId("diagnose-panel")).toBeNull();
    expect(screen.queryByTestId("monitor-sidebar")).toBeNull();
    expect(screen.queryByTestId("plugin-sidebar")).toBeNull();
    // store 单值互斥：files 在场即无进程视图
    expect(screen.queryByTestId("process-browser")).toBeNull();
  });

  it("切 processes：互斥替换 FilePanel；终端仍保留", () => {
    seedSessions([fakeSession()]);
    render(<MainArea storeError={null} selected={null} onOpenAiSettings={() => {}} />);
    fireEvent.click(screen.getByTestId("view-files"));
    fireEvent.click(screen.getByTestId("view-processes"));
    expect(screen.getByTestId("process-browser")).toBeTruthy();
    expect(screen.queryByTestId("file-panel")).toBeNull();
    expect(screen.getByTestId("terminal-area")).toBeTruthy();
    expect(screen.getByTestId("term-holder").getAttribute("data-hidden")).toBe("true");
  });

  it("切 overview/batch 实体视图（T3 迁入）：终端仍保留；切换器跟随会话页签，库级视图隐藏（2026-10-18）", () => {
    seedSessions([fakeSession()]);
    render(<MainArea storeError={null} selected={null} onOpenAiSettings={() => {}} />);
    act(() => {
      useWorkspaceStore.getState().openMainView("overview");
    });
    // 容器 testid 自 T3 起为实体自带的 overview-panel/batch-panel（原 main-view-slot 消亡）
    expect(screen.getByTestId("overview-panel").getAttribute("data-view")).toBe("overview");
    expect(screen.getByTestId("terminal-area")).toBeTruthy(); // 未卸载
    // 2026-10-16 总览标签化：返回按钮退役（导航 = 标签条）
    expect(screen.queryByTestId("slot-back-terminal")).toBeNull();
    // 2026-10-18 用户反馈：视图切换器是会话级子视图，库级页签激活时整组隐藏
    expect(screen.queryByTestId("view-terminal")).toBeNull();
    expect(screen.queryByTestId("view-files")).toBeNull();
    // 回终端语境（TabBar 本文件为哑 mock，交互语义在 TabBar.test 覆盖）
    act(() => {
      useWorkspaceStore.getState().openMainView("terminal");
    });
    expect(screen.getByTestId("term-holder").getAttribute("data-hidden")).toBe("false");
    expect(screen.getByTestId("view-terminal")).toBeTruthy();

    act(() => {
      useWorkspaceStore.getState().openMainView("batch");
    });
    expect(screen.getByTestId("batch-panel").getAttribute("data-view")).toBe("batch");
    expect(screen.getByTestId("terminal-area")).toBeTruthy();
    expect(screen.queryByTestId("view-files")).toBeNull(); // 批量同为库级，切换器隐藏
  });

  it("切走再切回：同一终端实例（缓冲承载 DOM 不重建）", () => {
    seedSessions([fakeSession()]);
    render(<MainArea storeError={null} selected={null} onOpenAiSettings={() => {}} />);
    const before = screen.getByTestId("terminal-area");
    fireEvent.click(screen.getByTestId("view-files"));
    fireEvent.click(screen.getByTestId("view-terminal"));
    expect(screen.getByTestId("terminal-area")).toBe(before);
    expect(screen.getByTestId("term-holder").getAttribute("data-hidden")).toBe("false");
  });
});

describe("通知中心空态 CTA 接线（2026-10-19 用户反馈回归钉）", () => {
  it("查看告警规则 → onOpenAlerts 被调用（此前 App 漏传 prop，按钮生而失效）", () => {
    const onOpenAlerts = vi.fn();
    render(
      <MainArea
        storeError={null}
        selected={null}
        onOpenAiSettings={() => {}}
        onOpenAlerts={onOpenAlerts}
      />,
    );
    act(() => {
      useWorkspaceStore.getState().openMainView("notifications");
    });
    expect(screen.getByTestId("notify-empty-alerts")).toBeTruthy();
    fireEvent.click(screen.getByTestId("notify-empty-alerts"));
    expect(onOpenAlerts).toHaveBeenCalledTimes(1);
  });
});

describe("录制钮会话域划界（2026-10-18 用户裁定）", () => {
  beforeEach(() => {
    recordMock.anyRecording = false;
  });

  it("库级页签（定时任务）空闲时不显示录制钮", () => {
    seedSessions([fakeSession()]);
    render(<MainArea storeError={null} selected={null} onOpenAiSettings={() => {}} />);
    act(() => {
      useWorkspaceStore.getState().openMainView("cron");
    });
    expect(screen.getByTestId("cron-panel")).toBeTruthy();
    expect(screen.queryByTestId("record-toggle")).toBeNull();
  });

  it("正在录时库级页签保留录制钮（指示+停止入口）；回到终端语境照常", () => {
    seedSessions([fakeSession()]);
    const { rerender } = render(
      <MainArea storeError={null} selected={null} onOpenAiSettings={() => {}} />,
    );
    act(() => {
      useWorkspaceStore.getState().openMainView("cron");
    });
    recordMock.anyRecording = true;
    rerender(<MainArea storeError={null} selected={null} onOpenAiSettings={() => {}} />);
    expect(screen.getByTestId("record-toggle")).toBeTruthy();
    recordMock.anyRecording = false;
    rerender(<MainArea storeError={null} selected={null} onOpenAiSettings={() => {}} />);
    expect(screen.queryByTestId("record-toggle")).toBeNull();
  });
});

describe("MainArea：filesOnly 覆盖（FTP/FTPS 无 PTY 终端）", () => {
  it("mainView=terminal 也强制文件视图；终端/进程按钮隐藏", () => {
    seedSessions([fakeSession({ protocol: "ftp" })]);
    render(<MainArea storeError={null} selected={null} onOpenAiSettings={() => {}} />);
    expect(screen.getByTestId("file-panel")).toBeTruthy();
    expect(screen.getByTestId("term-holder").getAttribute("data-hidden")).toBe("true");
    expect(screen.queryByTestId("view-terminal")).toBeNull();
    expect(screen.queryByTestId("view-processes")).toBeNull();
    expect(screen.getByTestId("view-files").getAttribute("data-active")).toBe("true");
  });
});

// ui-batch2 Task 1（审计 48/49：文件/进程视图「列表空+终端透出」）：
// 根因有二——①隐藏 holder（absolute inset:0，positioned 带）内的活动 pane 被
// `.term-pane[data-active]` 的 visibility:visible 戳穿，不透明 xterm 画布盖在
// in-flow 面板之上（仅 opacity<1/sticky 等自建 stacking context 的元素透出）；
// ②面板视图下 term-main-row 仍 flex:1，与面板 50/50 均分主区（面板压半高）。
// 修复契约 = 行级 data-yield 标记（files/procs 视图折叠让位；overview/batch
// 的实体视图渲染在行内，不折叠）。jsdom 无布局/绘制引擎，几何级断言不可达，
// CSS 侧由 term-veil-css.test.ts 守卫 + 真窗截图取证（/tmp/ui2-t1/）。
describe("MainArea：面板视图行让位契约（ui2 T1，审计 48/49）", () => {
  it("files/procs 视图：term-main-row data-yield=true（折叠让面板满幅）", () => {
    seedSessions([fakeSession()]);
    const { container } = render(<MainArea storeError={null} selected={null} onOpenAiSettings={() => {}} />);
    const row = () => container.querySelector<HTMLElement>(".term-main-row")!;
    expect(row()).toBeTruthy();
    fireEvent.click(screen.getByTestId("view-files"));
    expect(row().getAttribute("data-yield")).toBe("true");
    // 结构契约（v1.4.0 发布回归守卫，2026-10-19）：视图切换器渲染在
    // term-toolbar-row（常驻行），**不得**出现在 data-hidden 的
    // term-area-holder 内——hidden 是 visibility 制式，住进去切换器会跟着
    // 消失，用户切到文件/监控后就回不去终端。
    const holder = container.querySelector<HTMLElement>('[data-testid="term-holder"]')!;
    expect(holder.getAttribute("data-hidden")).toBe("true");
    expect(holder.contains(screen.getByTestId("view-terminal"))).toBe(false);
    expect(container.querySelector('[data-testid="terminal-toolbar"]')).toBeTruthy();
    // 2026-12-03 用户反馈：非终端视图（文件/进程/监控/插件）不显示分屏/问 Ottr/编码控件
    expect(screen.getByTestId("terminal-toolbar").getAttribute("data-terminal-controls")).toBe("false");
    // 2026-12-05 全项目审计：录制钮隐藏时它前面的分隔线必须同进同退
    // （此前子页签工具行右端悬着一根孤零零的 `|`）
    expect(container.querySelector(".toolbar-sep")).toBeNull();
    fireEvent.click(screen.getByTestId("view-terminal"));
    expect(screen.getByTestId("terminal-toolbar").getAttribute("data-terminal-controls")).toBe("true");
    // 终端视图：分隔线 + 录制钮成对在场
    const sep = container.querySelector(".toolbar-sep");
    expect(sep).toBeTruthy();
    expect(sep?.nextElementSibling?.querySelector("button, [role='button']") || sep?.nextElementSibling?.tagName).toBeTruthy();
    expect(holder.contains(screen.getByTestId("view-terminal"))).toBe(false);
    fireEvent.click(screen.getByTestId("view-processes"));
    expect(screen.getByTestId("terminal-toolbar").getAttribute("data-terminal-controls")).toBe("false");
    expect(row().getAttribute("data-yield")).toBe("true");
  });

  it("terminal 视图与 overview/batch 实体视图：data-yield=false（行内有在流内容）", () => {
    seedSessions([fakeSession()]);
    const { container } = render(<MainArea storeError={null} selected={null} onOpenAiSettings={() => {}} />);
    const row = () => container.querySelector<HTMLElement>(".term-main-row")!;
    expect(row().getAttribute("data-yield")).toBe("false");
    act(() => {
      useWorkspaceStore.getState().openMainView("overview");
    });
    expect(row().getAttribute("data-yield")).toBe("false");
    act(() => {
      useWorkspaceStore.getState().openMainView("batch");
    });
    expect(row().getAttribute("data-yield")).toBe("false");
  });

  // 2026-11-10 用户实报「切到文件/进程/监控视图都是半屏、标题文案叠在标签栏
  // 下、工具行点不动」：根因是这四块面板被渲染在 .main-area-body **之外**
  // （成了 .main-area 的另一个 flex 子项）——body 是 flex:1 先吃掉全部剩余
  // 空间，面板被挤到主区下半截并因 min-height:100% 溢出压住工具行。
  // 契约：面板必须与 term-main-row 同在 .main-area-body 内（平级）。
  it("视图面板与 term-main-row 同在 .main-area-body 内（平级，让位才成立）", () => {
    seedSessions([fakeSession()]);
    useVaultStore.setState({
      hosts: [fakeHost({ id: 1, name: "web-01" })],
      hostGroups: [],
      credentials: [],
      loading: false,
      error: null,
    });
    const { container } = render(<MainArea storeError={null} selected={null} onOpenAiSettings={() => {}} />);
    const body = container.querySelector<HTMLElement>(".main-area-body")!;
    expect(body).toBeTruthy();
    // 监控视图的面板（WorkspaceViewShell）
    act(() => {
      useWorkspaceStore.getState().openMainView("monitor");
    });
    const shell = container.querySelector<HTMLElement>(".workspace-view");
    expect(shell).toBeTruthy();
    // 面板在 body 内（与 term-main-row 平级），不是 body 的兄弟节点
    expect(body.contains(shell!)).toBe(true);
    expect(body.contains(container.querySelector<HTMLElement>(".term-main-row")!)).toBe(true);
    // 视图切换器（工具行）在 body 内且不在面板里——工具行不被面板压住
    expect(body.contains(screen.getByTestId("view-terminal"))).toBe(true);
    expect(shell!.contains(screen.getByTestId("view-terminal"))).toBe(false);
  });

  it("filesOnly（FTP）：文件视图恒开，data-yield=true", () => {
    seedSessions([fakeSession({ protocol: "ftp" })]);
    const { container } = render(<MainArea storeError={null} selected={null} onOpenAiSettings={() => {}} />);
    expect(container.querySelector<HTMLElement>(".term-main-row")!.getAttribute("data-yield")).toBe("true");
  });
});

// ui-batch2 Task 3（审计 A4 清偿）：零会话空态从纯文字升级为快捷操作卡——
// 三入口 = 连接夹具（库内有走查夹具端点 127.0.0.1:2222 的 ssh 主机才出现，
// 动作 = 既有 openTab）/ 新建主机（onAddHost → App 的 setForm({mode:"new"})
// 语义）/ ⌘K 命令面板卡（onOpenPalette → setPaletteOpen(true) 语义）。
// 空态判定不变：仍只在 terminalMode=false 且未选中主机的占位面出现，原
// 占位文案（mainArea.placeholder）保留为卡片引导语。
describe("MainArea：空态快捷操作卡（ui2 T3，审计 A4）", () => {
  it("三入口渲染且动作真实可达：夹具→openTab(夹具)、新建→onAddHost、⌘K→onOpenPalette", () => {
    useVaultStore.setState({ hosts: [fakeHost({ id: 1, name: "t12-prod" })] });
    const openTabSpy = vi.fn();
    useSessionStore.setState({ openTab: openTabSpy });
    const onAddHost = vi.fn();
    const onOpenPalette = vi.fn();
    render(
      <MainArea
        storeError={null}
        selected={null}
        onOpenAiSettings={() => {}}
        onAddHost={onAddHost}
        onOpenPalette={onOpenPalette}
      />,
    );
    // 空态判定不变：占位文案仍在（原断言语义保留）
    expect(screen.getByTestId("main-area").textContent).toContain("Pick a host");
    expect(screen.getByTestId("main-empty-actions")).toBeTruthy();

    fireEvent.click(screen.getByTestId("empty-connect-fixture"));
    expect(openTabSpy).toHaveBeenCalledTimes(1);
    expect(openTabSpy.mock.calls[0][0].id).toBe(1);
    expect(screen.getByTestId("empty-connect-fixture").textContent).toContain("t12-prod");

    fireEvent.click(screen.getByTestId("empty-add-host"));
    expect(onAddHost).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("empty-palette-hint"));
    expect(onOpenPalette).toHaveBeenCalledTimes(1);
  });

  it("库内无夹具端点主机：连接夹具入口不渲染（入口存在性随库况，端点口径 127.0.0.1:2222）", () => {
    useVaultStore.setState({
      hosts: [
        fakeHost({ id: 2, name: "other", address: "10.0.0.9", port: 22 }),
        fakeHost({ id: 3, name: "wrong-proto", protocol: "ftp" }),
      ],
    });
    const openTabSpy = vi.fn();
    useSessionStore.setState({ openTab: openTabSpy });
    render(
      <MainArea
        storeError={null}
        selected={null}
        onOpenAiSettings={() => {}}
        onAddHost={() => {}}
        onOpenPalette={() => {}}
      />,
    );
    expect(screen.queryByTestId("empty-connect-fixture")).toBeNull();
    expect(screen.getByTestId("empty-add-host")).toBeTruthy();
    expect(screen.getByTestId("empty-palette-hint")).toBeTruthy();
  });

  it("已选中主机分支不渲染快捷卡（空态判定不变：只在未选中占位面出现）", () => {
    useVaultStore.setState({ hosts: [fakeHost({ id: 1, name: "t12-prod" })] });
    render(
      <MainArea
        storeError={null}
        selected={fakeHost({ id: 1, name: "t12-prod" })}
        onOpenAiSettings={() => {}}
        onAddHost={() => {}}
        onOpenPalette={() => {}}
      />,
    );
    expect(screen.queryByTestId("main-empty-actions")).toBeNull();
  });
});

// 总览置顶标签（2026-10-16 用户需求）：总览打开后是固定第一位的标签，零会话
// 时标签条也在场；主区内容跟随 mainView（总览实体 / 欢迎占位面）。
describe("MainArea：总览置顶标签（零会话形态）", () => {
  it("零会话 + 总览标签激活：标签条在场 + 总览实体充盈，欢迎页让位", () => {
    useWorkspaceStore.setState({ overviewOpen: true, mainView: "overview" });
    render(<MainArea storeError={null} selected={null} onOpenAiSettings={() => {}} />);
    expect(screen.getByTestId("tabbar")).toBeTruthy();
    expect(screen.getByTestId("overview-panel").getAttribute("data-view")).toBe("overview");
    expect(screen.queryByTestId("home-greeting")).toBeNull();
  });

  it("零会话 + 总览标签开但切回终端视图：标签条与欢迎页共存", () => {
    useWorkspaceStore.setState({ overviewOpen: true, mainView: "terminal" });
    render(
      <MainArea
        storeError={null}
        selected={null}
        onOpenAiSettings={() => {}}
        onAddHost={() => {}}
        onOpenPalette={() => {}}
      />,
    );
    expect(screen.getByTestId("tabbar")).toBeTruthy();
    expect(screen.getByTestId("main-empty")).toBeTruthy();
    expect(screen.getByTestId("empty-add-host")).toBeTruthy();
  });

  it("零会话 + 总览未开：不渲染标签条（原口径不变）", () => {
    render(
      <MainArea
        storeError={null}
        selected={null}
        onOpenAiSettings={() => {}}
        onAddHost={() => {}}
        onOpenPalette={() => {}}
      />,
    );
    expect(screen.queryByTestId("tabbar")).toBeNull();
    expect(screen.getByTestId("main-empty")).toBeTruthy();
  });

  it("零会话 + 批量视图：宽幅视图随标签条呈现（2026-10-16 IA 重构统一）", () => {
    useWorkspaceStore.setState({ mainView: "batch" });
    render(<MainArea storeError={null} selected={null} onOpenAiSettings={() => {}} />);
    expect(screen.getByTestId("tabbar")).toBeTruthy();
    expect(screen.getByTestId("batch-panel").getAttribute("data-view")).toBe("batch");
  });
});
