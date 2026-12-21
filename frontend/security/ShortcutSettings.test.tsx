// 设置 → 快捷键（改键）组件测试：列表渲染、分组表格、搜索过滤、捕获改键（模拟
// keydown 归一）、冲突拒绝、恢复默认。invoke mock 覆盖 settings_get/set。
// 词典断言用中文：在 import 前钉住 navigator.language（i18n 实例按它初始化，
// 与 SecuritySettings.test 同法）。
vi.hoisted(() => {
  Object.defineProperty(window.navigator, "language", {
    value: "zh-CN",
    configurable: true,
  });
});
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { invoke } from "@tauri-apps/api/core";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

const mockedInvoke = invoke as unknown as Mock;

import { ShortcutSettings } from "./ShortcutSettings";
import { ACTIONS } from "../shortcuts/registry";
import { useShortcutStore } from "../shortcuts/store";
import "../i18n";

beforeEach(() => {
  mockedInvoke.mockReset();
  mockedInvoke.mockImplementation((cmd: string) => {
    if (cmd === "settings_get") {
      return Promise.resolve(useShortcutStore.getState().overrides);
    }
    return Promise.resolve(null);
  });
  useShortcutStore.setState({ loaded: false, overrides: {}, version: 0 });
});

afterEach(() => {
  cleanup();
  useShortcutStore.setState({ loaded: false, overrides: {}, version: 0 });
});

describe("ShortcutSettings（设置 → 快捷键）", () => {
  it("列表渲染全部动作（行数 = 注册表）＋当前键位", async () => {
    render(<ShortcutSettings />);
    await useShortcutStore.getState().load();
    await waitFor(() => {
      expect(useShortcutStore.getState().loaded).toBe(true);
    });
    // 动作行数 = 注册表条数（组名行的 testid 是 shortcut-group-*，不计入）
    expect(screen.getAllByTestId(/^shortcut-row-/).length).toBe(ACTIONS.length);
    // 键帽芯片：jsdom（win）下 palette.toggle = Ctrl / K 两枚
    const chips = [
      ...screen.getByTestId("shortcut-row-palette.toggle").querySelectorAll(".shortcut-kbd"),
    ].map((k) => k.textContent);
    expect(chips).toEqual(["Ctrl", "K"]);
  });

  it("搜索过滤动作名", async () => {
    render(<ShortcutSettings />);
    fireEvent.change(screen.getByTestId("shortcuts-search"), {
      target: { value: "命令面板" },
    });
    const rows = screen.getByTestId("shortcuts-list").children;
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(screen.getByTestId("shortcut-row-palette.toggle")).toBeTruthy();
    expect(screen.queryByTestId("shortcut-row-hosts.new")).toBeNull();
  });

  it("捕获改键：按下 ⌘⇧K → settings_set 写入覆盖表", async () => {
    render(<ShortcutSettings />);
    fireEvent.click(screen.getByTestId("shortcut-edit-palette.toggle"));
    const capture = screen.getByTestId(`shortcut-capture-palette.toggle`);
    fireEvent.keyDown(capture, { key: "K", metaKey: true, shiftKey: true });
    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledWith("settings_set", {
        key: "shortcuts.overrides",
        value: { "palette.toggle": "CmdOrCtrl+Shift+K" },
      });
    });
  });

  it("冲突拒绝：与既有默认撞键 → 行内报错、不落库", async () => {
    // 预置 hosts.new = ⌘K（与 palette.toggle 的默认键撞）——冲突按生效键位算
    useShortcutStore.setState({
      loaded: true,
      overrides: { "hosts.new": "CmdOrCtrl+K" },
      version: 3,
    });
    render(<ShortcutSettings />);
    fireEvent.click(screen.getByTestId("shortcut-edit-palette.toggle"));
    fireEvent.keyDown(screen.getByTestId(`shortcut-capture-palette.toggle`), {
      key: "k",
      metaKey: true,
    });
    // 冲突不退出捕获：捕获盒内出现冲突报错（重按新组合即可），不落库
    await waitFor(() => {
      expect(
        screen.getByTestId(`shortcut-capture-palette.toggle`).querySelector(".shortcut-capture-err"),
      ).toBeTruthy();
    });
    expect(
      screen.getByTestId(`shortcut-capture-palette.toggle`).querySelector(".shortcut-capture-input"),
    ).toBeTruthy();
    expect(
      mockedInvoke.mock.calls.find(([c]) => c === "settings_set"),
    ).toBeUndefined();
  });

  it("恢复默认：删除该条覆盖并落库", async () => {
    useShortcutStore.setState({
      loaded: true,
      overrides: { "hosts.new": "CmdOrCtrl+Alt+N" },
      version: 5,
    });
    render(<ShortcutSettings />);
    fireEvent.click(screen.getByTestId("shortcut-reset-hosts.new"));
    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledWith("settings_set", {
        key: "shortcuts.overrides",
        value: {},
      });
    });
  });

  it("Esc 取消捕获：不落库", async () => {
    render(<ShortcutSettings />);
    fireEvent.click(screen.getByTestId("shortcut-edit-palette.toggle"));
    fireEvent.keyDown(screen.getByTestId(`shortcut-capture-palette.toggle`), {
      key: "Escape",
    });
    expect(
      mockedInvoke.mock.calls.find(([c]) => c === "settings_set"),
    ).toBeUndefined();
    expect(screen.queryByTestId(`shortcut-capture-palette.toggle`)).toBeNull();
  });
});

// --- 设置页统一版式：快捷键页（2026-12-21 用户需求「每个页签下的设置项合理
// 分组、优化样式」）——按类别分组的表格：页标题 + 工具行 + 组名行吸顶表头，
// 「作用域」列整列同值故移除。 ---
describe("设置页统一版式：快捷键（分组表格）", () => {
  /** tbody 按出现顺序收组：组名行开新组，其后到下一组名行之前的动作行归该组。 */
  function groupsOf(tbody: Element): Array<{ name: string; ids: string[] }> {
    const out: Array<{ name: string; ids: string[] }> = [];
    for (const tr of Array.from(tbody.children)) {
      if (tr.classList.contains("shortcut-group")) {
        out.push({ name: tr.textContent?.trim() ?? "", ids: [] });
        continue;
      }
      const id = tr.getAttribute("data-testid")?.replace("shortcut-row-", "");
      if (id && out.length > 0) out[out.length - 1].ids.push(id);
    }
    return out;
  }

  it("页标题在工具行上方；「全部恢复默认」带 btn 基类", () => {
    render(<ShortcutSettings />);
    const content = screen.getByTestId("shortcuts-pane-content");
    const title = content.querySelector<HTMLElement>(".settings-pane-title");
    expect(title?.textContent).toBe("快捷键");
    // 页标题先于工具行出现（DOM 序）
    const toolbar = content.querySelector(".shortcut-toolbar");
    expect(toolbar).toBeTruthy();
    expect(
      title!.compareDocumentPosition(toolbar as Node) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByTestId("shortcuts-reset-all").classList.contains("btn")).toBe(true);
  });

  it("五个组名依次出现（应用/主机与终端/标签与分屏/窗口/智能），组内命令归组正确", () => {
    render(<ShortcutSettings />);
    const tbody = screen.getByTestId("shortcuts-list").querySelector("tbody");
    expect(tbody).toBeTruthy();
    const groups = groupsOf(tbody!);
    expect(groups.map((g) => g.name)).toEqual(["应用", "主机与终端", "标签与分屏", "窗口", "智能"]);
    // 组内保持 registry 顺序
    expect(groups[0].ids).toEqual([
      "palette.toggle",
      "history.search",
      "settings.open",
      "theme.toggle",
      "lang.toggle",
      "vault.lock",
      "notify.center",
      "app.quit",
    ]);
    expect(groups[1].ids).toEqual([
      "hosts.new",
      "local.terminal",
      "hosts.new_group",
      "hosts.import",
      "hosts.export",
      "hosts.panelToggle",
    ]);
    expect(groups[2].ids).toEqual(["session.splitRight", "session.splitDown", "session.tabNext", "session.tabPrev"]);
    expect(groups[3].ids).toEqual([
      "app.closeWindow",
      "app.toggleFullscreen",
      "view.zoomIn",
      "view.zoomOut",
      "view.zoomReset",
    ]);
    expect(groups[4].ids).toEqual(["ai.nl2cmd", "ai.ask"]);
  });

  it("表头只有 命令/按键绑定/操作 三列：没有「作用域」列与「全局」格", () => {
    render(<ShortcutSettings />);
    const table = screen.getByTestId("shortcuts-list");
    const heads = Array.from(table.querySelectorAll("th")).map((th) => th.textContent?.trim());
    expect(heads).toEqual(["命令", "按键绑定", "操作"]);
    expect(table.querySelector(".shortcut-scope")).toBeNull();
    expect(table.textContent).not.toContain("作用域");
    expect(table.textContent).not.toContain("全局");
  });

  it("搜索「标签」：只剩「标签与分屏」组名行与两条标签行，其余组整组隐藏", () => {
    render(<ShortcutSettings />);
    fireEvent.change(screen.getByTestId("shortcuts-search"), {
      target: { value: "标签" },
    });
    const tbody = screen.getByTestId("shortcuts-list").querySelector("tbody")!;
    const groups = groupsOf(tbody);
    expect(groups.map((g) => g.name)).toEqual(["标签与分屏"]);
    expect(groups[0].ids).toEqual(["session.tabNext", "session.tabPrev"]);
  });

  it("搜索无匹配：组名行全部隐藏，显示「没有匹配的动作」", () => {
    render(<ShortcutSettings />);
    fireEvent.change(screen.getByTestId("shortcuts-search"), {
      target: { value: "不存在的动作" },
    });
    const table = screen.getByTestId("shortcuts-list");
    expect(table.querySelectorAll(".shortcut-group").length).toBe(0);
    expect(table.textContent).toContain("没有匹配的动作");
  });
});
