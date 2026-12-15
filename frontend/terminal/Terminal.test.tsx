// 终端体验层组件测试（Task 8 Step 3/4）：粘贴确认弹层（多行/危险两态）、
// 右键菜单模型与渲染（含编码子菜单）、SessionTerminal 上右键唤起菜单、
// 主题实时跟随（system 模式 OS 切换 → xterm theme）与 TerminalArea 分隔条/⌘F。
// xterm 在 jsdom 里 open() 会失败（Terminal.tsx 已容错），DOM 交互面不受影响；
// ThemeProvider 需 matchMedia（jsdom 不实现）→ 最小 stub。
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { invoke } from "@tauri-apps/api/core";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  Channel: class {
    onmessage: ((m: unknown) => void) | null = null;
  },
}));

// xterm 实例捕获：主题跟随测试需要读到 term.options.theme（实例不出组件面，
// 子类只记录不改行为，对既有用例透明）。
vi.mock("@xterm/xterm", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@xterm/xterm")>();
  const captured: InstanceType<typeof mod.Terminal>[] = [];
  class Terminal extends mod.Terminal {
    constructor(...args: ConstructorParameters<typeof mod.Terminal>) {
      super(...args);
      captured.push(this);
    }
    static __captured = captured;
  }
  return { ...mod, Terminal };
});

const mockedInvoke = invoke as unknown as Mock;

beforeEach(() => {
  mockedInvoke.mockReset();
  mockedInvoke.mockResolvedValue(undefined);
  vi.stubGlobal(
    "matchMedia",
    vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })),
  );
  // jsdom 无 ResizeObserver（xterm fit 观测用）：no-op 即可
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

import i18n, { LANGS } from "../i18n";
import { ThemeProvider } from "../theme/ThemeContext";
import { terminalThemes } from "../theme/terminal-themes";
import { findGalleryTheme } from "../theme/gallery";
import { resetTerminalThemeStoreForTest, useTerminalThemeStore } from "../theme/terminalThemeStore";
import { applyTermTheme, ContextMenuView, PasteConfirmDialog, SessionTerminal, TerminalArea, TerminalToolbar } from "./Terminal";
import { DEFAULT_DIAGNOSE_GRACE_MS } from "./DiagnoseGate";
import { useAiStore } from "../ai/aiStore";
import { buildContextMenu, DEFAULT_TERMINAL_FONT_FAMILY, loadTerminalSettings, saveTerminalSettings } from "./ContextMenu";
import { completionHistory } from "../history/cache";
import { useSessionStore, type Session } from "../session/SessionStore";
import { Terminal as XTermClass } from "@xterm/xterm";

function capturedTerms(): InstanceType<typeof XTermClass>[] {
  return (XTermClass as unknown as { __captured: InstanceType<typeof XTermClass>[] }).__captured ?? [];
}

function sess(over: Partial<Session> & Pick<Session, "id">): Session {
  return {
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

function i18nT(key: string): string {
  // 菜单工厂的 t 形状只需要单参调用（测试文案断言用）
  return key;
}
// buildContextMenu 签名要 TFunction；测试桩经同形转换（运行时只调单参 key）
const tStub = i18nT as unknown as Parameters<typeof buildContextMenu>[1];

afterEach(() => {
  cleanup();
  resetTerminalThemeStoreForTest();
  useSessionStore.setState({ sessions: [], activeId: null, trees: {}, activePane: {}, searchSessionId: null });
  localStorage.clear();
  saveTerminalSettings({ copyOnSelect: false, completionEnabled: true, fontFamily: null, fontSize: null, screenReaderMode: false });
});

describe("PasteConfirmDialog（粘贴确认弹层）", () => {
  it("多行内容：多行警告 + 预览 + 确认回调", async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(<PasteConfirmDialog text={"export A=1\nexport B=2"} onConfirm={onConfirm} onCancel={onCancel} />);
    // i18n 实际词典（zh 检测依 navigator；两语言都断言结构键）
    expect(screen.getByTestId("paste-confirm")).toBeTruthy();
    expect(screen.getByTestId("paste-preview").textContent).toContain("export B=2");
    expect(screen.queryByTestId("paste-findings")).toBeNull();
    fireEvent.click(screen.getByTestId("paste-confirm-button"));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("危险命令：列出命中规则（ai.danger 词典），确认键为 danger 样式", async () => {
    await i18n.changeLanguage("zh-CN"); // 词典文案断言（en 环境下 pin 回 zh）
    render(<PasteConfirmDialog text={"rm -rf /tmp/x"} onConfirm={() => {}} onCancel={() => {}} />);
    const findings = screen.getByTestId("paste-findings");
    expect(findings.textContent).toContain("rm -rf");
    // kind 经 ai.danger.<kind> 词典本地化（recursive-delete）
    expect(findings.textContent).toContain("递归强制删除");
    const btn = screen.getByTestId("paste-confirm-button");
    expect(btn.className).toContain("btn-danger");
  });
});

describe("buildContextMenu（菜单模型）", () => {
  it("无选中：复制禁用；编码子菜单当前项打勾；选择即复制状态透传", () => {
    const items = buildContextMenu(
      { hasSelection: false, copyOnSelect: true, completionEnabled: true, encoding: "gbk" },
      tStub,
    );
    const copy = items.find((i) => i.id === "copy")!;
    expect(copy.disabled).toBe(true);
    const encoding = items.find((i) => i.id === "encoding")!;
    expect(encoding.children!.find((c) => c.id === "encoding:gbk")!.checked).toBe(true);
    expect(encoding.children!.find((c) => c.id === "encoding:utf-8")!.checked).toBe(false);
    expect(items.find((i) => i.id === "copyOnSelect")!.checked).toBe(true);
  });

  it("有选中：复制可用；简报菜单面齐备（复制/粘贴/搜索/清屏/编码）", () => {
    const items = buildContextMenu({ hasSelection: true, copyOnSelect: false, completionEnabled: false, encoding: "utf-8" }, tStub);
    expect(items.find((i) => i.id === "copy")!.disabled).toBe(false);
    for (const id of ["copy", "paste", "search", "clear", "encoding", "splitRight", "splitDown", "closePane"]) {
      expect(items.some((i) => i.id === id), `缺菜单项 ${id}`).toBe(true);
    }
  });

  // 2026-10-21 分屏上限：splitDisabled 时分屏两项置灰（其余不受影响）
  it("splitDisabled：分屏两项置灰，其余照常", () => {
    const items = buildContextMenu(
      { hasSelection: false, copyOnSelect: false, completionEnabled: false, encoding: "utf-8", splitDisabled: true },
      tStub,
    );
    expect(items.find((i) => i.id === "splitRight")!.disabled).toBe(true);
    expect(items.find((i) => i.id === "splitDown")!.disabled).toBe(true);
    expect(items.find((i) => i.id === "copy")!.disabled).toBe(true); // 无选中照旧
    expect(items.find((i) => i.id === "closePane")!.disabled).toBeFalsy();
  });
});

describe("ContextMenuView（菜单渲染）", () => {
  it("点击菜单项上抛动作 id；编码子菜单点开并选择", () => {
    const onAction = vi.fn();
    const items = buildContextMenu({ hasSelection: true, copyOnSelect: false, completionEnabled: false, encoding: "utf-8" }, tStub);
    render(<ContextMenuView x={10} y={10} items={items} onAction={onAction} onClose={vi.fn()} testPrefix="t1" />);
    expect(screen.getByTestId("ctx-menu-t1")).toBeTruthy();
    fireEvent.click(screen.getByTestId("ctx-copy"));
    expect(onAction).toHaveBeenCalledWith("copy");
    // 子菜单：hover 展开由 mouseenter 驱动；点击父项也切换
    fireEvent.mouseEnter(screen.getByTestId("ctx-encoding"));
    fireEvent.click(screen.getByTestId("ctx-encoding:gbk"));
    expect(onAction).toHaveBeenCalledWith("encoding:gbk");
  });

  it("禁用项点击不上抛", () => {
    const onAction = vi.fn();
    const items = buildContextMenu({ hasSelection: false, copyOnSelect: false, completionEnabled: false, encoding: "utf-8" }, tStub);
    render(<ContextMenuView x={0} y={0} items={items} onAction={onAction} onClose={vi.fn()} testPrefix="t2" />);
    const copy = screen.getByTestId("ctx-copy") as HTMLButtonElement;
    expect(copy.disabled).toBe(true);
    fireEvent.click(copy);
    expect(onAction).not.toHaveBeenCalled();
  });
});

describe("SessionTerminal 恢复标签（未连接浮层，2026-10-14）", () => {
  it("restored + disconnected → 居中「未连接」卡 + 连接按钮；点击发起 attach", async () => {
    useSessionStore.setState({
      sessions: [sess({ id: "tab-r", status: "disconnected", rustId: null, restored: true })],
      activeId: "tab-r",
      trees: { "tab-r": { kind: "leaf", id: "tab-r" } },
      activePane: { "tab-r": "tab-r" },
    });
    render(
      <ThemeProvider>
        <SessionTerminal sessionId="tab-r" />
      </ThemeProvider>,
    );
    expect(screen.getByTestId("term-restored-hint").textContent).toContain("未连接");
    fireEvent.click(screen.getByTestId("term-restored-connect"));
    await waitFor(() =>
      expect(mockedInvoke).toHaveBeenCalledWith(
        "attach_host_session",
        expect.objectContaining({ hostId: 1 }),
      ),
    );
  });

  it("非恢复会话（restored 缺省）首帧 disconnected 不显示浮层", () => {
    useSessionStore.setState({
      sessions: [sess({ id: "tab-n", status: "disconnected", rustId: null })],
      activeId: "tab-n",
      trees: { "tab-n": { kind: "leaf", id: "tab-n" } },
      activePane: { "tab-n": "tab-n" },
    });
    render(
      <ThemeProvider>
        <SessionTerminal sessionId="tab-n" />
      </ThemeProvider>,
    );
    expect(screen.queryByTestId("term-restored-hint")).toBeNull();
  });

  it("断连态回车 = 重连（2026-10-15 用户需求）；按钮文案走词典不露键名", async () => {
    useSessionStore.setState({
      sessions: [sess({ id: "tab-r", status: "disconnected", rustId: null, restored: true })],
      activeId: "tab-r",
      trees: { "tab-r": { kind: "leaf", id: "tab-r" } },
      activePane: { "tab-r": "tab-r" },
    });
    const { container } = render(
      <ThemeProvider>
        <SessionTerminal sessionId="tab-r" />
      </ThemeProvider>,
    );
    // 回归：common.connect 键曾缺失，i18next 原样吐键名「common.connect」
    expect(screen.getByTestId("term-restored-connect").textContent).toBe("连接");
    fireEvent.keyDown(container.querySelector(".session-term")!, { key: "Enter" });
    await waitFor(() =>
      expect(mockedInvoke).toHaveBeenCalledWith(
        "attach_host_session",
        expect.objectContaining({ hostId: 1 }),
      ),
    );
  });

  it("非恢复会话断连态回车不劫持（新建/分屏首帧短暂 disconnected 不打扰）", () => {
    useSessionStore.setState({
      sessions: [sess({ id: "tab-n", status: "disconnected", rustId: null })],
      activeId: "tab-n",
      trees: { "tab-n": { kind: "leaf", id: "tab-n" } },
      activePane: { "tab-n": "tab-n" },
    });
    const { container } = render(
      <ThemeProvider>
        <SessionTerminal sessionId="tab-n" />
      </ThemeProvider>,
    );
    fireEvent.keyDown(container.querySelector(".session-term")!, { key: "Enter" });
    expect(mockedInvoke).not.toHaveBeenCalledWith(
      "attach_host_session",
      expect.objectContaining({ hostId: 1 }),
    );
  });
});

describe("SessionTerminal 断线耗尽态回车重连（2026-10-29 用户需求）", () => {
  it("自动重连耗尽（attempt>0 + disconnected）→ 回车 = 重走退避链（attempt 归零重来）", () => {
    useSessionStore.setState({
      sessions: [sess({ id: "tab-x", status: "disconnected", rustId: null, attempt: 5 })],
      activeId: "tab-x",
      trees: { "tab-x": { kind: "leaf", id: "tab-x" } },
      activePane: { "tab-x": "tab-x" },
    });
    const { container } = render(
      <ThemeProvider>
        <SessionTerminal sessionId="tab-x" />
      </ThemeProvider>,
    );
    fireEvent.keyDown(container.querySelector(".session-term")!, { key: "Enter" });
    const s = useSessionStore.getState().sessions[0];
    expect(s.status).toBe("reconnecting");
    expect(s.attempt).toBe(1); // 计数归零后从第 1 次起步（不是第 6 次→立刻耗尽）
    // 清掉挂起的退避定时器（disconnect 会 cancelRetryTimer），免得测试外泄
    useSessionStore.getState().disconnect("tab-x");
  });

  it("回车在 xterm 吞掉冒泡时仍生效（2026-10-29 真机实测：xterm 对 Enter 调 stopPropagation，事件到不了冒泡阶段）", () => {
    useSessionStore.setState({
      sessions: [sess({ id: "tab-z", status: "disconnected", rustId: null, attempt: 5 })],
      activeId: "tab-z",
      trees: { "tab-z": { kind: "leaf", id: "tab-z" } },
      activePane: { "tab-z": "tab-z" },
    });
    const { container } = render(
      <ThemeProvider>
        <SessionTerminal sessionId="tab-z" />
      </ThemeProvider>,
    );
    // 仿 xterm 的隐藏 textarea：keydown 时 stopPropagation（不往祖先冒泡）
    const host = container.querySelector(".session-term") as HTMLDivElement;
    const fake = document.createElement("textarea");
    fake.addEventListener("keydown", (e) => e.stopPropagation());
    host.appendChild(fake);
    fireEvent.keyDown(fake, { key: "Enter" });
    const s = useSessionStore.getState().sessions[0];
    expect(s.status).toBe("reconnecting");
    expect(s.attempt).toBe(1);
    useSessionStore.getState().disconnect("tab-z");
  });

  it("手动断开（attempt=0 + 非恢复标签）回车不劫持", () => {
    useSessionStore.setState({
      sessions: [sess({ id: "tab-y", status: "disconnected", rustId: null, attempt: 0 })],
      activeId: "tab-y",
      trees: { "tab-y": { kind: "leaf", id: "tab-y" } },
      activePane: { "tab-y": "tab-y" },
    });
    const { container } = render(
      <ThemeProvider>
        <SessionTerminal sessionId="tab-y" />
      </ThemeProvider>,
    );
    fireEvent.keyDown(container.querySelector(".session-term")!, { key: "Enter" });
    expect(useSessionStore.getState().sessions[0].status).toBe("disconnected");
    expect(useSessionStore.getState().sessions[0].attempt).toBe(0);
  });
});

describe("SessionTerminal 右键唤起菜单（集成）", () => {
  it("contextmenu 事件弹出菜单并渲染各动作项；点击关闭动作上抛到 store", () => {
    useSessionStore.setState({
      sessions: [sess({ id: "tab-1" })],
      activeId: "tab-1",
      trees: { "tab-1": { kind: "leaf", id: "tab-1" } },
      activePane: { "tab-1": "tab-1" },
    });
    const closePane = vi.spyOn(useSessionStore.getState(), "closePane");
    render(
      <ThemeProvider>
        <SessionTerminal sessionId="tab-1" />
      </ThemeProvider>,
    );
    const host = document.querySelector(".session-term")!;
    expect(host).toBeTruthy();
    fireEvent.contextMenu(host);
    expect(screen.getByTestId("ctx-menu-tab-1")).toBeTruthy();
    fireEvent.click(screen.getByTestId("ctx-copy"));
    fireEvent.click(screen.getByTestId("ctx-closePane"));
    expect(closePane).toHaveBeenCalledWith("tab-1");
  });

  it("设置读写：copyOnSelect 开关持久化", () => {
    expect(loadTerminalSettings().copyOnSelect).toBe(false);
    saveTerminalSettings({ copyOnSelect: true, completionEnabled: true, fontFamily: null, fontSize: null, screenReaderMode: false });
    expect(loadTerminalSettings().copyOnSelect).toBe(true);
  });
});

describe("智能补全开关（Task 8 B8）", () => {
  it("菜单模型：completion 项在位且 checked 透传（默认开）", () => {
    const items = buildContextMenu(
      { hasSelection: false, copyOnSelect: false, completionEnabled: true, encoding: "utf-8" },
      tStub,
    );
    const item = items.find((i) => i.id === "completion")!;
    expect(item).toBeTruthy();
    expect(item.checked).toBe(true);
    const off = buildContextMenu(
      { hasSelection: false, copyOnSelect: false, completionEnabled: false, encoding: "utf-8" },
      tStub,
    );
    expect(off.find((i) => i.id === "completion")!.checked).toBe(false);
  });

  it("设置默认值：completionEnabled 默认开；存量 localStorage（无该字段）回退默认开", () => {
    localStorage.clear();
    expect(loadTerminalSettings().completionEnabled).toBe(true);
    // 旧版本存量：只有 copyOnSelect
    localStorage.setItem("ottr.settings.terminal", JSON.stringify({ copyOnSelect: true }));
    const loaded = loadTerminalSettings();
    expect(loaded.copyOnSelect).toBe(true);
    expect(loaded.completionEnabled).toBe(true);
    // 关闭后持久化
    saveTerminalSettings({ copyOnSelect: true, completionEnabled: false, fontFamily: null, fontSize: null, screenReaderMode: false });
    expect(loadTerminalSettings().completionEnabled).toBe(false);
  });

  // 2026-11-01 功能审计：PTY 写入失败此前被静默吞掉——通道已断时用户打字
  // 「没反应」，屏幕上没有任何原因。现在写一行进终端说明。
  it("写入失败可见化：write_session 失败时终端写出一行 [ottr] 说明", async () => {
    useSessionStore.setState({
      sessions: [sess({ id: "tab-wf", hostId: 5, rustId: "pty-wf" })],
      activeId: "tab-wf",
      trees: { "tab-wf": { kind: "leaf", id: "tab-wf" } },
      activePane: { "tab-wf": "tab-wf" },
    });
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "write_session") return Promise.reject(new Error("channel closed"));
      return Promise.resolve([]);
    });
    render(
      <ThemeProvider>
        <SessionTerminal sessionId="tab-wf" />
      </ThemeProvider>,
    );
    const captured = capturedTerms();
    const term = captured[captured.length - 1];
    const spy = vi.spyOn(term, "writeln");
    await act(async () => {
      term.input("x");
    });
    expect(spy, "写入失败应有终端提示").toHaveBeenCalled();
    const line = String(spy.mock.calls[0][0]);
    expect(line).toContain("[ottr]");
    expect(line, "提示里带失败原因").toContain("channel closed");
  });

  // --- 灰色建议集成（真 xterm + 真 OSC 解析）。jsdom 不绘制装饰：登记即经微任务
  // 触发渲染回调（真实渲染在下一帧，视图此刻才登记装饰，回调不能同步触发）。 ---
  const GHOST_HOST = 5;
  const ACCEPT = "\x1b[1;2C";

  /** 挂一个已连接会话的终端并给出第一个提示符，返回驱动面：按键、输出回显、
      读灰字、write_session 写入记录。 */
  async function mountSuggestable(hostId: number, history?: () => Promise<unknown[]>) {
    useSessionStore.setState({
      sessions: [sess({ id: "tab-b8", hostId, rustId: "pty-b8" })],
      activeId: "tab-b8",
      trees: { "tab-b8": { kind: "leaf", id: "tab-b8" } },
      activePane: { "tab-b8": "tab-b8" },
    });
    const writes: Array<{ id: string; bytes: number[] }> = [];
    mockedInvoke.mockImplementation((cmd: string, args: { id?: string; bytes?: number[] }) => {
      if (cmd === "write_session" && args.bytes) {
        writes.push({ id: args.id ?? "", bytes: args.bytes });
      }
      if (cmd === "history_search") return history ? history() : Promise.resolve([]);
      return Promise.resolve([]);
    });
    render(
      <ThemeProvider>
        <SessionTerminal sessionId="tab-b8" />
      </ThemeProvider>,
    );
    const captured = capturedTerms();
    const term = captured[captured.length - 1];
    const ghosts: Array<{ x: number | undefined; element: HTMLElement; disposed: boolean }> = [];
    const register = term.registerDecoration.bind(term);
    vi.spyOn(term, "registerDecoration").mockImplementation((options) => {
      const deco = register(options);
      if (deco) {
        const ghost = { x: options.x, element: document.createElement("div"), disposed: false };
        ghosts.push(ghost);
        vi.spyOn(deco, "onRender").mockImplementation((cb) => {
          queueMicrotask(() => cb(ghost.element));
          return { dispose: vi.fn() };
        });
        const dispose = deco.dispose.bind(deco);
        vi.spyOn(deco, "dispose").mockImplementation(() => {
          ghost.disposed = true;
          dispose();
        });
      }
      return deco;
    });
    if (!term.textarea!.isConnected) term.element!.append(term.textarea!);
    term.textarea!.focus();
    const output = (data: string) =>
      new Promise<void>((resolve) => {
        const parsed = term.onWriteParsed(() => {
          parsed.dispose();
          resolve();
        });
        term.write(data);
      });
    const typed = (keys: string[]) => {
      for (const key of keys) term.input(key);
    };
    const prompt = () => output("\r\n\x1b]133;A\x07$ ");
    /** 当前活着的灰字文本；没有活装饰 → null。 */
    const ghostText = () => {
      const live = ghosts.filter((g) => !g.disposed);
      return live.length === 1 ? live[0].element.textContent : null;
    };
    await act(async () => {
      await prompt();
    });
    return {
      term,
      output,
      prompt,
      typed,
      ghosts,
      ghostText,
      writes,
      text: (bytes: number[]) => new TextDecoder().decode(Uint8Array.from(bytes)),
    };
  }

  /** 等刚登记的装饰渲染完（微任务）再读灰字。 */
  const rendered = () => act(() => new Promise<void>((resolve) => queueMicrotask(resolve)));

  it("影子输入：回显没到就出灰字，⇧→ 采纳；采纳后不等回显下一条建议接上", async () => {
    completionHistory.resetForTests();
    completionHistory.append(GHOST_HOST, "docker ps -al --latest");
    completionHistory.append(GHOST_HOST, "docker ps -a");
    const t = await mountSuggestable(GHOST_HOST);
    await act(async () => {
      t.typed([..."doc"]);
      await rendered();
      expect(t.ghostText()).toBe("ker ps -a"); // 影子输入：不等回显
      expect(t.ghosts[t.ghosts.length - 1].x).toBe(5); // 画在 `$ doc` 之后
      t.term.input(ACCEPT);
      await rendered();
      expect(t.ghostText()).toBe("l --latest"); // 采纳的文本还没回显
      await t.output("docker ps -a");
      expect(t.ghostText()).toBe("l --latest");
      t.term.input(ACCEPT);
      await rendered();
      expect(t.ghostText()).toBe(null); // 没有更长的建议
      t.term.input("\r");
      await t.output("\r\n\x1b]133;C\x07");
      t.typed([..."ls"]);
      await rendered();
      expect(t.ghostText()).toBe(null); // 命令执行中：不出
      t.term.input(ACCEPT);
    });
    expect(t.writes.map((w) => t.text(w.bytes))).toEqual([
      ..."doc", "ker ps -a", "l --latest", "\r", ..."ls", ACCEPT,
    ]);
    expect(t.writes.every((w) => w.id === "pty-b8")).toBe(true);
  });

  it("透传面：→、Tab、粘贴、命令执行中 ⇧→ 均原样到 PTY；提示符下没有灰字的 ⇧→ 吞掉；Tab 补全与粘贴后回显确认才出灰字", async () => {
    completionHistory.resetForTests();
    completionHistory.append(GHOST_HOST, "docker ps -a");
    const t = await mountSuggestable(GHOST_HOST);
    await act(async () => {
      await t.prompt();
      t.typed([..."doc"]);
      await rendered();
      expect(t.ghostText()).toBe("ker ps -a");
      t.term.input("\x1b[C"); // →：恢复纯光标键
      expect(t.ghostText()).toBe(null);
      await t.output("\x1b[C");
      t.term.input(ACCEPT); // 提示符下没有灰字：吞掉，不进 PTY
      await t.prompt();
      t.typed([..."do"]);
      await t.output("do"); // 按补全键之前 do 已回显到屏幕
      t.term.input("\t"); // Tab：shell 原生补全优先
      await t.output("cker");
      t.term.input(" ");
      await rendered();
      expect(t.ghostText()).toBe(null);
      await t.output(" ");
      expect(t.ghostText()).toBe("ps -a");
      t.term.input(ACCEPT);
      await t.prompt();
      t.term.input("doc"); // 粘贴：多字符一次到达
      await rendered();
      expect(t.ghostText()).toBe(null);
      await t.output("doc");
      expect(t.ghostText()).toBe(null);
      t.term.input("\r");
      await t.output("\x1b]133;C\x07running\r\n\x1b]133;D;0\x07");
      t.typed([..."ls"]);
      await rendered();
      expect(t.ghostText()).toBe(null); // 命令执行中（没有新的 A）：不出
      t.term.input(ACCEPT);
      await t.prompt();
      t.typed([..."ls"]);
      await rendered();
      expect(t.ghostText()).toBe(" -la");
    });
    expect(t.writes.map((w) => t.text(w.bytes))).toEqual([
      ..."doc", "\x1b[C",
      ..."do", "\t", " ", "ps -a",
      "doc",
      "\r", ..."ls", ACCEPT,
      ..."ls",
    ]);
  });

  // 没有可采纳的完整候选时，命令行编辑态下的 ⇧→ 是「采纳键但无事可做」：吞掉，
  // 不进 PTY（bash 3.2 会把它写进输入行，变成 c;2Cls）。
  it("行中没有灰字时按 ⇧→：PTY 什么都没收到，输入行不变", async () => {
    completionHistory.resetForTests();
    completionHistory.append(GHOST_HOST, "docker ps -a");
    const t = await mountSuggestable(GHOST_HOST);
    await act(async () => {
      t.typed([..."doc"]);
      await t.output("doc");
      await rendered();
      expect(t.ghostText()).toBe("ker ps -a");
      t.term.input("\x01"); // Ctrl-A：光标回输入起点，右边留着 doc
      await t.output("\x1b[3D");
      expect(t.ghostText()).toBe(null);
    });
    const buffer = t.term.buffer.active;
    const line = () => buffer.getLine(buffer.baseY + buffer.cursorY)!.translateToString(true);
    const writesBefore = t.writes.length;
    const cursorX = buffer.cursorX;
    await act(async () => {
      t.term.input(ACCEPT);
    });
    expect(t.writes).toHaveLength(writesBefore);
    expect(line()).toBe("$ doc");
    expect(buffer.cursorX).toBe(cursorX);
    expect(t.ghostText()).toBe(null);
  });

  it("灰字开关关闭时按 ⇧→：不在编辑态，原序列照常到 PTY", async () => {
    completionHistory.resetForTests();
    completionHistory.append(GHOST_HOST, "docker ps -a");
    const t = await mountSuggestable(GHOST_HOST);
    await act(async () => {
      saveTerminalSettings({ ...loadTerminalSettings(), completionEnabled: false });
      const writesBefore = t.writes.length;
      t.term.input(ACCEPT);
      expect(t.writes.slice(writesBefore).map((w) => t.text(w.bytes))).toEqual([ACCEPT]);
    });
  });

  // 每段先让 doc 回显到齐（灰字 ker ps -a 已画到屏幕上）再中断：被拒的 ⇧→ 转待
  // 重读，其后第一个键回显确认后才重出。
  it("中断只撤下灰字：失焦、组字、切走 pane 后 ⇧→ 不采纳，回来继续打字建议照常出", async () => {
    completionHistory.resetForTests();
    completionHistory.append(GHOST_HOST, "docker ps -a");
    const t = await mountSuggestable(GHOST_HOST);
    const textarea = t.term.textarea!;
    await act(async () => {
      await t.prompt();
      t.typed([..."doc"]);
      await t.output("doc");
      await rendered();
      textarea.blur();
      expect(t.ghostText()).toBe(null);
      t.term.input(ACCEPT);
      textarea.focus();
      t.term.input("k");
      await t.output("k");
      expect(t.ghostText()).toBe("er ps -a");
      t.term.input(ACCEPT);
      await t.prompt();
      t.typed([..."doc"]);
      await t.output("doc");
      await rendered();
      textarea.dispatchEvent(new CompositionEvent("compositionstart"));
      expect(t.ghostText()).toBe(null);
      t.term.input(ACCEPT);
      textarea.dispatchEvent(new CompositionEvent("compositionend"));
      t.term.input("k"); // 上屏的那一次：按粘贴，不当打字
      await t.output("k");
      expect(t.ghostText()).toBe(null);
      t.term.input("e");
      await t.output("e");
      expect(t.ghostText()).toBe("r ps -a");
      t.term.input(ACCEPT);
      await t.prompt();
      t.typed([..."doc"]);
      await t.output("doc");
      await rendered();
      useSessionStore.setState({ activePane: { "tab-b8": "other" } });
      expect(t.ghostText()).toBe(null);
      t.term.input(ACCEPT);
      useSessionStore.setState({ activePane: { "tab-b8": "tab-b8" } });
      t.term.input("k");
      await t.output("k");
      expect(t.ghostText()).toBe("er ps -a");
      t.term.input(ACCEPT);
    });
    expect(t.writes.map((w) => t.text(w.bytes))).toEqual([
      ..."doc", ACCEPT, "k", "er ps -a",
      ..."doc", ACCEPT, "k", "e", "r ps -a",
      ..."doc", ACCEPT, "k", "er ps -a",
    ]);
  });

  it("非按键外部写入（历史面板插入）：候选当场作废、⇧→ 不采纳（吞掉，不进 PTY）；下一键回显后按现读重出", async () => {
    completionHistory.resetForTests();
    completionHistory.append(GHOST_HOST, "docker ps -al --latest");
    completionHistory.append(GHOST_HOST, "docker ps -a");
    const t = await mountSuggestable(GHOST_HOST);
    await act(async () => {
      await t.prompt();
      t.typed([..."do"]);
      await t.output("do");
      expect(t.ghostText()).toBe("cker ps -a");
      useSessionStore.getState().insertToFocusedPane("ker ps -a");
      expect(t.ghostText()).toBe(null); // 插入的回显还没到，灰字已撤
      t.term.input(ACCEPT); // 吞掉：不写，也不进 PTY
      await t.output("ker ps -a");
      t.term.input("l");
      await t.output("l");
      expect(t.ghostText()).toBe(" --latest");
      t.term.input(ACCEPT);
    });
    expect(t.writes.map((w) => t.text(w.bytes))).toEqual([
      ..."do", "ker ps -a", "l", " --latest",
    ]);
  });

  it("冷启动：历史缓存未就绪前不出灰字（含内置表），就绪后打字照常出", async () => {
    completionHistory.resetForTests();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const t = await mountSuggestable(9, () => gate.then(() => []));
    await act(async () => {
      t.typed([..."doc"]);
      await rendered();
      expect(t.ghostText()).toBe(null);
      await t.output("doc");
      expect(t.ghostText()).toBe(null);
      release();
      await new Promise<void>((resolve) => setTimeout(resolve, 0)); // 等缓存落定
      t.term.input("k");
      await rendered();
      expect(t.ghostText()).toBe("er ps -a");
      await t.output("k");
      t.term.input(ACCEPT);
    });
    expect(t.writes.map((w) => t.text(w.bytes))).toEqual([..."doc", "k", "er ps -a"]);
  });

  // zsh 改行用空格字符盖掉旧字（bash 的 CSI K 清成空单元格）：真 xterm 缓冲里被写上
  // 的空格是有内容的格子，留在光标右边——照常按行尾出灰字。
  it("zsh 退格与清行后光标右边是被写上的空格：照常出灰字，⇧→ 采纳", async () => {
    completionHistory.resetForTests();
    completionHistory.append(GHOST_HOST, "docker ps -a");
    const t = await mountSuggestable(GHOST_HOST);
    await act(async () => {
      await t.prompt();
      t.typed([..."doc"]);
      await t.output("doc");
      expect(t.ghostText()).toBe("ker ps -a");
      t.term.input("\x7f"); // 退格：zsh 左移一格、写空格盖掉 c、再左移
      await t.output("\b \b");
      expect(t.ghostText()).toBe("cker ps -a");
      t.term.input(ACCEPT);
      await t.prompt();
      t.typed([..."doc"]);
      await t.output("doc");
      t.term.input("\x01"); // Ctrl-A：光标回输入起点
      t.term.input("\x0b"); // Ctrl-K：zsh 写空格盖掉整段输入，光标留在起点
      await t.output("\b\b\b   \b\b\b");
      t.typed(["d"]);
      await rendered();
      expect(t.ghostText()).toBe(null); // 第一个键：回显确认前不出
      await t.output("d  \b\b");
      expect(t.ghostText()).toBe("ocker ps -a");
      t.typed(["o"]);
      await rendered();
      expect(t.ghostText()).toBe("cker ps -a"); // 之后的键：按下即出
      t.term.input(ACCEPT);
    });
    expect(t.writes.map((w) => t.text(w.bytes))).toEqual([
      ..."doc", "\x7f", "cker ps -a",
      ..."doc", "\x01", "\x0b", "d", "o", "cker ps -a",
    ]);
  });

  it("右键菜单采纳键文案（8 语言）：写 Shift+→ 采纳，不再写 Tab 采纳", () => {
    for (const lang of LANGS) {
      const label = i18n.t("terminal.completion", { lng: lang });
      expect(label, lang).toContain("Shift+→");
      expect(label, lang).not.toContain("Tab");
    }
  });
});

describe("终端字体/字号设置事件（设置页 → 活动终端即时应用）", () => {
  it("ottr://terminal-settings 事件 → options 即时更新；null 事件 → 还原默认", async () => {
    useSessionStore.setState({
      sessions: [sess({ id: "tab-font", hostId: 5, rustId: "pty-font" })],
      activeId: "tab-font",
      trees: { "tab-font": { kind: "leaf", id: "tab-font" } },
      activePane: { "tab-font": "tab-font" },
    });
    render(
      <ThemeProvider>
        <SessionTerminal sessionId="tab-font" />
      </ThemeProvider>,
    );
    const term = capturedTerms()[capturedTerms().length - 1];

    // 换字体 + 大字号
    saveTerminalSettings({ copyOnSelect: false, completionEnabled: true, fontFamily: "Menlo", fontSize: 20, screenReaderMode: false });
    await act(async () => {
      window.dispatchEvent(new CustomEvent("ottr://terminal-settings"));
    });
    expect(term.options.fontFamily).toBe("Menlo");
    expect(term.options.fontSize).toBe(20);

    // 切回「系统默认」（null）→ 还原默认字体栈（SF Mono 现代栈，非 xterm 缺省 Courier New）
    saveTerminalSettings({ copyOnSelect: false, completionEnabled: true, fontFamily: null, fontSize: null, screenReaderMode: false });
    await act(async () => {
      window.dispatchEvent(new CustomEvent("ottr://terminal-settings"));
    });
    expect(term.options.fontFamily).toBe(DEFAULT_TERMINAL_FONT_FAMILY);
    expect(term.options.fontSize).toBe(13);
  });
});

describe("applyTermTheme（resolved → xterm theme 映射）", () => {
  it("light/dark 分别取 terminalThemes 对应套", () => {
    const stub = { options: {} as { theme?: (typeof terminalThemes)["light"] } };
    applyTermTheme(stub, "light");
    expect(stub.options.theme).toBe(terminalThemes.light);
    applyTermTheme(stub, "dark");
    expect(stub.options.theme).toBe(terminalThemes.dark);
  });
});

describe("主题实时跟随（system 模式 OS 明暗切换 → xterm theme）", () => {
  it("system 模式下 prefers-color-scheme 变化，终端主题同步换套", async () => {
    // 受控 matchMedia：ThemeProvider 订阅 change 事件，翻转 matches 模拟 OS 切换
    const mqs: Array<{
      matches: boolean;
      media: string;
      listeners: Array<(e: { matches: boolean }) => void>;
      addEventListener: (t: string, l: (e: { matches: boolean }) => void) => void;
      removeEventListener: () => void;
    }> = [];
    vi.stubGlobal(
      "matchMedia",
      vi.fn().mockImplementation((query: string) => {
        const o = {
          matches: false,
          media: query,
          listeners: [] as Array<(e: { matches: boolean }) => void>,
          addEventListener(_t: string, l: (e: { matches: boolean }) => void) {
            o.listeners.push(l);
          },
          removeEventListener() {},
        };
        mqs.push(o);
        return o;
      }),
    );
    localStorage.clear(); // theme 未设置 → mode=system（默认）
    useSessionStore.setState({
      sessions: [sess({ id: "tab-th" })],
      activeId: "tab-th",
      trees: { "tab-th": { kind: "leaf", id: "tab-th" } },
      activePane: { "tab-th": "tab-th" },
    });
    render(
      <ThemeProvider>
        <SessionTerminal sessionId="tab-th" />
      </ThemeProvider>,
    );
    const terms = capturedTerms();
    const term = terms[terms.length - 1]!;
    expect(term.options.theme).toBe(terminalThemes.light); // 初始 OS=亮

    await act(async () => {
      // matchMedia 在 ThemeProvider 里至少被调两次（state 初值 + effect 订阅），
      // 逐个翻转并广播 change——模拟 OS 级明暗切换
      for (const o of mqs) {
        o.matches = true;
        o.listeners.forEach((l) => l({ matches: true }));
      }
    });
    expect(term.options.theme).toBe(terminalThemes.dark); // 实时换套
  });
});

describe("终端配色选择（Phase 2 Task 9，B2 主题生态）", () => {
  it("选内置画廊套：与界面亮暗解耦，store selection 变化即时换套", async () => {
    useSessionStore.setState({
      sessions: [sess({ id: "tab-gal" })],
      activeId: "tab-gal",
      trees: { "tab-gal": { kind: "leaf", id: "tab-gal" } },
      activePane: { "tab-gal": "tab-gal" },
    });
    render(
      <ThemeProvider>
        <SessionTerminal sessionId="tab-gal" />
      </ThemeProvider>,
    );
    const terms = capturedTerms();
    const term = terms[terms.length - 1]!;
    expect(term.options.theme).toBe(terminalThemes.light); // auto 初值跟随界面（亮）

    await act(async () => {
      useTerminalThemeStore.getState().select("dracula");
    });
    const dracula = findGalleryTheme("dracula")!.theme;
    expect(term.options.theme).toBe(dracula);

    await act(async () => {
      useTerminalThemeStore.getState().select("auto");
    });
    expect(term.options.theme).toBe(terminalThemes.light); // 回 auto 恢复跟随
  });
});

describe("TerminalToolbar（终端工具行）", () => {
  it("编码徽标：聚焦 pane 的当前编码，点击循环 utf-8→gbk→gb18030 并下发 Rust", () => {
    useSessionStore.setState({
      sessions: [sess({ id: "t-a" })],
      activeId: "t-a",
      trees: { "t-a": { kind: "leaf", id: "t-a" } },
      activePane: { "t-a": "t-a" },
    });
    render(
      <ThemeProvider>
        {/* 徽标自 2026-10-19 热修起住在 TerminalToolbar（独立常驻行组件） */}
        <TerminalToolbar />
      </ThemeProvider>,
    );
    const badge = screen.getByTestId("encoding-badge");
    expect(badge.textContent).toBe("UTF-8");
    expect(badge.getAttribute("data-encoding")).toBe("utf-8");

    fireEvent.click(badge); // utf-8 → gbk
    expect(useSessionStore.getState().sessions[0].encoding).toBe("gbk");
    expect(mockedInvoke).toHaveBeenCalledWith("set_session_encoding", {
      id: "pty-1",
      encoding: "gbk",
    });
    expect(screen.getByTestId("encoding-badge").getAttribute("data-encoding")).toBe("gbk");
    expect(screen.getByTestId("encoding-badge").textContent).toBe("GBK");

    fireEvent.click(screen.getByTestId("encoding-badge")); // gbk → gb18030
    expect(useSessionStore.getState().sessions[0].encoding).toBe("gb18030");
    fireEvent.click(screen.getByTestId("encoding-badge")); // gb18030 → utf-8
    expect(useSessionStore.getState().sessions[0].encoding).toBe("utf-8");
  });

  it("编码提示条（Task 9）：提示展示/切换下发，接受记一次性可关", () => {
    useSessionStore.setState({
      sessions: [sess({ id: "t-h", encodingHint: "gbk" })],
      activeId: "t-h",
      trees: { "t-h": { kind: "leaf", id: "t-h" } },
      activePane: { "t-h": "t-h" },
    });
    render(
      <ThemeProvider>
        <SessionTerminal sessionId="t-h" />
      </ThemeProvider>,
    );
    expect(screen.getByTestId("encoding-hint").textContent).toContain("GBK");

    fireEvent.click(screen.getByTestId("encoding-hint-accept"));
    const s = useSessionStore.getState().sessions[0];
    expect(s.encoding).toBe("gbk");
    expect(s.encodingHint).toBeNull();
    expect(mockedInvoke).toHaveBeenCalledWith("set_session_encoding", {
      id: "pty-1",
      encoding: "gbk",
    });
    expect(JSON.parse(localStorage.getItem("ottr.encoding.hintDismissed") ?? "[]")).toEqual([1]);
  });

  it("编码提示条：dismiss 只清除提示并持久化，不改编码", () => {
    useSessionStore.setState({
      sessions: [sess({ id: "t-h2", encodingHint: "gbk" })],
      activeId: "t-h2",
      trees: { "t-h2": { kind: "leaf", id: "t-h2" } },
      activePane: { "t-h2": "t-h2" },
    });
    render(
      <ThemeProvider>
        <SessionTerminal sessionId="t-h2" />
      </ThemeProvider>,
    );
    fireEvent.click(screen.getByTestId("encoding-hint-dismiss"));
    const s = useSessionStore.getState().sessions[0];
    expect(s.encoding).toBe("utf-8");
    expect(s.encodingHint).toBeNull();
    expect(screen.queryByTestId("encoding-hint")).toBeNull();
    expect(JSON.parse(localStorage.getItem("ottr.encoding.hintDismissed") ?? "[]")).toEqual([1]);
  });

  it("分隔条带 i18n aria 标签与方向；⌘F 呼出活动 pane 的搜索栏", () => {
    useSessionStore.setState({
      sessions: [sess({ id: "t-a" }), sess({ id: "t-b", paneOf: "t-a" })],
      activeId: "t-a",
      trees: {
        "t-a": {
          kind: "split",
          dir: "row",
          ratio: 0.5,
          first: { kind: "leaf", id: "t-a" },
          second: { kind: "leaf", id: "t-b" },
        },
      },
      activePane: { "t-a": "t-a" },
    });
    render(
      <ThemeProvider>
        <TerminalArea />
      </ThemeProvider>,
    );
    const divider = document.querySelector(".split-divider") as HTMLElement;
    expect(divider).toBeTruthy();
    expect(divider.getAttribute("aria-label")).toBeTruthy(); // terminal.splitAria
    expect(divider.getAttribute("aria-orientation")).toBe("vertical");

    fireEvent.keyDown(window, { key: "f", metaKey: true });
    expect(screen.getByTestId("search-bar")).toBeTruthy();
    expect(useSessionStore.getState().searchSessionId).toBe("t-a");
  });

  it("拖拽分隔条（pointer 事件）回写 setPaneRatio", () => {
    useSessionStore.setState({
      sessions: [sess({ id: "t-a" }), sess({ id: "t-b", paneOf: "t-a" })],
      activeId: "t-a",
      trees: {
        "t-a": {
          kind: "split",
          dir: "row",
          ratio: 0.5,
          first: { kind: "leaf", id: "t-a" },
          second: { kind: "leaf", id: "t-b" },
        },
      },
      activePane: { "t-a": "t-a" },
    });
    render(
      <ThemeProvider>
        <TerminalArea />
      </ThemeProvider>,
    );
    // 布局由 ResizeObserver 驱动（stub 为 no-op）→ jsdom 里 bounds 退化为 0 尺寸，
    // 分隔条 rect = {x:-3, w:6}；把指针拖到远负值 → 原始 ratio 为负，经
    // setPaneRatio 的 clamp 落在 MIN_RATIO（0.15）——验证 pointer 事件确实回写 store。
    const divider = document.querySelector(".split-divider") as HTMLElement;
    fireEvent.pointerDown(divider, { clientX: 0, clientY: 0, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: -100, clientY: 0, pointerId: 1 });
    fireEvent.pointerUp(window, { clientX: -100, clientY: 0, pointerId: 1 });
    const tree = useSessionStore.getState().trees["t-a"];
    expect(tree.kind === "split" && tree.ratio).toBe(0.15);
  });
});

describe("B11 防呆（Phase 2 Task 11）：危险输入提醒 + 生产 pane 标记", () => {
  it("键入 rm -rf…：行内提醒出现；回车撤；普通命令不弹", async () => {
    useSessionStore.setState({
      sessions: [sess({ id: "tab-b11" })],
      activeId: "tab-b11",
      trees: { "tab-b11": { kind: "leaf", id: "tab-b11" } },
      activePane: { "tab-b11": "tab-b11" },
    });
    mockedInvoke.mockImplementation(() => Promise.resolve([]));
    render(
      <ThemeProvider>
        <SessionTerminal sessionId="tab-b11" />
      </ThemeProvider>,
    );
    const term = capturedTerms()[capturedTerms().length - 1]!;
    // 普通命令：全程无提醒
    await act(async () => {
      term.input("ls -la");
    });
    expect(screen.queryByTestId("danger-hint")).toBeNull();
    // 递归强删（red）：提醒出现，带规则名与命中片段
    await act(async () => {
      term.input("\r");
      term.input("rm -rf /tmp/data");
    });
    const hint = screen.getByTestId("danger-hint");
    expect(hint.textContent).toContain("rm -rf /tmp/data");
    // 回车 = 执行 → 提醒撤
    await act(async () => {
      term.input("\r");
    });
    expect(screen.queryByTestId("danger-hint")).toBeNull();
    // 手动关闭路径：再次命中后点 ×
    await act(async () => {
      term.input("sudo -i");
    });
    expect(screen.getByTestId("danger-hint")).toBeTruthy();
    fireEvent.click(screen.getByTestId("danger-hint-dismiss"));
    expect(screen.queryByTestId("danger-hint")).toBeNull();
  });

  it("TerminalArea：生产会话 pane 带 data-production；普通会话无", () => {
    useSessionStore.setState({
      sessions: [
        sess({ id: "tab-prod", isProduction: true }),
        sess({ id: "tab-dev", hostId: 2, hostName: "dev-01", rustId: "pty-dev" }),
      ],
      activeId: "tab-prod",
      trees: {
        "tab-prod": { kind: "leaf", id: "tab-prod" },
        "tab-dev": { kind: "leaf", id: "tab-dev" },
      },
      activePane: { "tab-prod": "tab-prod", "tab-dev": "tab-dev" },
    });
    render(
      <ThemeProvider>
        <TerminalArea />
      </ThemeProvider>,
    );
    expect(screen.getByTestId("term-pane-tab-prod").getAttribute("data-production")).toBe("true");
    expect(screen.getByTestId("term-pane-tab-dev").getAttribute("data-production")).toBeNull();
  });
});

describe("分屏 pane 关闭（2026-10-13 用户反馈「分屏后怎么关闭」）", () => {
  const splitState = () => {
    useSessionStore.setState({
      sessions: [sess({ id: "t-a" }), sess({ id: "t-b", paneOf: "t-a", rustId: "pty-2" })],
      activeId: "t-b",
      trees: {
        "t-a": {
          kind: "split",
          dir: "row",
          ratio: 0.5,
          first: { kind: "leaf", id: "t-a" },
          second: { kind: "leaf", id: "t-b" },
        },
      },
      activePane: { "t-a": "t-b" },
    });
  };

  it("分屏出的子 pane 有关闭钮；关子 pane = 断该会话 + 树回落 leaf + drop_session 下发", () => {
    splitState();
    render(
      <ThemeProvider>
        <TerminalArea />
      </ThemeProvider>,
    );
    expect(screen.getByTestId("term-pane-close-t-b")).toBeTruthy();

    fireEvent.click(screen.getByTestId("term-pane-close-t-b"));
    expect(useSessionStore.getState().sessions.map((s) => s.id)).toEqual(["t-a"]);
    expect(useSessionStore.getState().sessions[0].paneOf).toBeNull();
    expect(useSessionStore.getState().trees["t-a"].kind).toBe("leaf");
    expect(mockedInvoke).toHaveBeenCalledWith("drop_session", { id: "pty-2" });
  });

  it("关根 pane = 关标签（closePane→closeTab 既有语义，store 侧不变）", () => {
    splitState();
    act(() => useSessionStore.getState().closePane("t-a"));
    expect(useSessionStore.getState().sessions).toEqual([]);
  });
});

describe("未分屏不显示 pane 关闭钮（2026-11-01 用户反馈「没分屏右上角也有关闭按钮」）", () => {
  it("单 pane 标签：终端区右上角无 term-pane-close（整会话由页签 × 关闭）", () => {
    useSessionStore.setState({
      sessions: [sess({ id: "t-solo" })],
      activeId: "t-solo",
      trees: { "t-solo": { kind: "leaf", id: "t-solo" } },
      activePane: { "t-solo": "t-solo" },
    });
    render(
      <ThemeProvider>
        <TerminalArea />
      </ThemeProvider>,
    );
    expect(screen.getByTestId("term-pane-t-solo")).toBeTruthy();
    expect(screen.queryByTestId("term-pane-close-t-solo")).toBeNull();
  });

  it("根 pane（paneOf=null）即便在分屏标签里也不显示——钮语义 = 关分屏窗格", () => {
    useSessionStore.setState({
      sessions: [sess({ id: "t-a" }), sess({ id: "t-b", paneOf: "t-a", rustId: "pty-2" })],
      activeId: "t-b",
      trees: {
        "t-a": {
          kind: "split",
          dir: "row",
          ratio: 0.5,
          first: { kind: "leaf", id: "t-a" },
          second: { kind: "leaf", id: "t-b" },
        },
      },
      activePane: { "t-a": "t-b" },
    });
    render(
      <ThemeProvider>
        <TerminalArea />
      </ThemeProvider>,
    );
    expect(screen.queryByTestId("term-pane-close-t-a")).toBeNull();
    expect(screen.getByTestId("term-pane-close-t-b")).toBeTruthy();
  });
});

describe("TerminalToolbar：关闭分屏窗格（2026-11-01 UI 审计 P2-39）", () => {
  it("聚焦分屏子窗格时出现「关闭窗格」钮，点击关掉该子窗格；单窗格时不出现", () => {
    // 根 pane + 子 pane（paneOf=根 id）：聚焦子 pane。
    useSessionStore.setState({
      sessions: [sess({ id: "t-a" }), sess({ id: "t-b", paneOf: "t-a", rustId: "pty-2" })],
      activeId: "t-a",
      trees: {
        "t-a": {
          kind: "split",
          dir: "row",
          ratio: 0.5,
          first: { kind: "leaf", id: "t-a" },
          second: { kind: "leaf", id: "t-b" },
        },
      },
      activePane: { "t-a": "t-b" },
    });
    render(
      <ThemeProvider>
        <TerminalToolbar />
      </ThemeProvider>,
    );
    const btn = screen.getByTestId("close-pane");
    fireEvent.click(btn);
    expect(useSessionStore.getState().sessions.map((s) => s.id)).toEqual(["t-a"]);
    expect(useSessionStore.getState().trees["t-a"].kind).toBe("leaf");
  });

  it("未分屏（聚焦根 pane）：不出现「关闭窗格」钮", () => {
    useSessionStore.setState({
      sessions: [sess({ id: "t-solo" })],
      activeId: "t-solo",
      trees: { "t-solo": { kind: "leaf", id: "t-solo" } },
      activePane: { "t-solo": "t-solo" },
    });
    render(
      <ThemeProvider>
        <TerminalToolbar />
      </ThemeProvider>,
    );
    expect(screen.queryByTestId("close-pane")).toBeNull();
  });
});

describe("TerminalToolbar：FTP/FTPS 无终端控件（2026-10-19 用户需求）", () => {
  it("terminalControls=false：分屏钮与编码徽标均不渲染；toolbarExtra 照常", () => {
    useSessionStore.setState({
      sessions: [sess({ id: "t-ftp", encoding: "utf-8" })],
      activeId: "t-ftp",
      trees: { "t-ftp": { kind: "leaf", id: "t-ftp" } },
      activePane: { "t-ftp": "t-ftp" },
    });
    render(
      <ThemeProvider>
        <TerminalToolbar terminalControls={false} toolbarExtra={<span data-testid="extra" />} />
      </ThemeProvider>,
    );
    expect(screen.queryByTestId("split-right")).toBeNull();
    expect(screen.queryByTestId("split-down")).toBeNull();
    expect(screen.queryByTestId("encoding-badge")).toBeNull();
    expect(screen.getByTestId("extra")).toBeTruthy();
  });
});

// 诊断取消宽限（2026-10-29 用户实测：「复制内容粘贴→点仍要粘贴→Ctrl+C 撤销→
// 弹了诊断」）。诊断的触发源是远端上报的退出码（OSC133 D;<code>），比用户按键
// 早一个网络往返——用户「Ctrl+C 撤销」若晚于上报就收不回诊断。宽限门：失败
// 先挂起，期内 Ctrl+C → 收回；到期未撤销 → 照常弹。
describe("诊断取消宽限（粘贴→仍要粘贴→Ctrl+C 撤销→不应弹诊断）", () => {
  /** 远端回放：提示符 A → 命令行文本 → C → 失败 D;<code>（首个 D 是启动状态报告，被门卫吞）。 */
  async function replayFailure(term: InstanceType<typeof XTermClass>, code: number) {
    await vi.advanceTimersByTimeAsync(0);
    term.write("\x1b]133;D;0\x07"); // 启动状态报告（watch 首个 D 恒被吞）
    await vi.advanceTimersByTimeAsync(0);
    term.write("\x1b]133;A\x07"); // 提示符
    await vi.advanceTimersByTimeAsync(0);
    term.write("web01:~$ rm -rf /nope\r\n"); // 命令行进缓冲
    await vi.advanceTimersByTimeAsync(0);
    term.write("\x1b]133;C\x07"); // 命令开始（取命令文本）
    await vi.advanceTimersByTimeAsync(0);
    // 失败命令的输出（真实场景里失败基本都有报错行——「没有输出就没有可诊断
    // 的内容」，那是 2026-11-13 的新判据，单独有用例钉）
    term.write("rm: cannot remove '/nope': No such file or directory\r\n");
    await vi.advanceTimersByTimeAsync(0);
    term.write(`\x1b]133;D;${code}\x07`); // 命令结束（失败）
    await vi.advanceTimersByTimeAsync(0);
  }

  /** 失败但**没有任何输出**（如 grep 查无匹配）——不弹诊断。 */
  async function replaySilentFailure(term: InstanceType<typeof XTermClass>, code: number) {
    await vi.advanceTimersByTimeAsync(0);
    term.write("\x1b]133;D;0\x07");
    await vi.advanceTimersByTimeAsync(0);
    term.write("\x1b]133;A\x07");
    await vi.advanceTimersByTimeAsync(0);
    term.write("web01:~$ grep -a x rcs.log\r\n");
    await vi.advanceTimersByTimeAsync(0);
    term.write("\x1b]133;C\x07");
    await vi.advanceTimersByTimeAsync(0);
    term.write(`\x1b]133;D;${code}\x07`); // 失败但无输出
    await vi.advanceTimersByTimeAsync(0);
  }

  function setup() {
    useSessionStore.setState({
      sessions: [sess({ id: "tab-dg", hostId: 5, rustId: "pty-dg" })],
      activeId: "tab-dg",
      trees: { "tab-dg": { kind: "leaf", id: "tab-dg" } },
      activePane: { "tab-dg": "tab-dg" },
    });
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "history_search") return Promise.resolve([]);
      return Promise.resolve(undefined);
    });
    render(
      <ThemeProvider>
        <SessionTerminal sessionId="tab-dg" />
      </ThemeProvider>,
    );
    const terms = capturedTerms();
    return terms[terms.length - 1]!;
  }

  it("失败上报后用户按 Ctrl+C 撤销 → 诊断收回，面板不弹", async () => {
    vi.useFakeTimers();
    try {
      const term = setup();
      const spy = vi.spyOn(useAiStore.getState(), "onCommandFailed").mockImplementation(() => {});
      await replayFailure(term, 127);
      // 宽限期内用户撤销（Ctrl+C 打到终端 → 中断记账 + 收回挂起的诊断）
      await act(async () => {
        term.input("\x03");
      });
      await vi.advanceTimersByTimeAsync(DEFAULT_DIAGNOSE_GRACE_MS * 3);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("失败上报后用户不撤销 → 宽限期满照常弹诊断（既有能力不回归）", async () => {
    vi.useFakeTimers();
    try {
      const term = setup();
      const spy = vi.spyOn(useAiStore.getState(), "onCommandFailed").mockImplementation(() => {});
      await replayFailure(term, 127);
      expect(spy).not.toHaveBeenCalled(); // 宽限期内先不弹
      await vi.advanceTimersByTimeAsync(DEFAULT_DIAGNOSE_GRACE_MS + 10);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]![0]).toMatchObject({
        kind: "diagnose",
        sessionId: "tab-dg",
        exitCode: 127,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  // 2026-11-13 用户反馈：grep 查无匹配这类**语义上的非零退出**也弹诊断，
  // 纯打扰。没有输出就没有可诊断的内容 → 不弹。
  it("失败但没有任何输出（如 grep 查无匹配）→ 不弹诊断", async () => {
    vi.useFakeTimers();
    try {
      const term = setup();
      const spy = vi.spyOn(useAiStore.getState(), "onCommandFailed").mockImplementation(() => {});
      await replaySilentFailure(term, 1);
      await vi.advanceTimersByTimeAsync(DEFAULT_DIAGNOSE_GRACE_MS + 10);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
