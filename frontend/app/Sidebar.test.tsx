// Sidebar 组件测试（2026-10-10 壳层重构；2026-10-16 视觉重设计 M3 瘦身）：
// 两段式（快捷连接/主机区）+ ⌓\ 折叠胶囊。功能导航/Otty 球弹层已迁
// app/IconRail（断言随迁 IconRail.test.tsx，testid 前缀 rail-*）。
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "../theme/ThemeContext";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => []) }));

import { Sidebar } from "./Sidebar";
import { useWorkspaceStore } from "../workspace/workspaceStore";
import { useNotifyStore } from "../notify/core";
import { useVaultStore } from "../vault/store";

const noop = () => {};

function treeProps() {
  return {
    selectedId: null,
    onSelect: noop,
    onOpen: noop,
    onEdit: noop,
    onAdd: noop,
    onImport: noop,
  };
}

function shellProps(overrides?: Partial<Parameters<typeof Sidebar>[0]>) {
  return {
    style: undefined,
    onQuickConnect: vi.fn(),
    onNewGroup: vi.fn(),
    ...overrides,
  };
}

function renderSidebar(overrides?: Partial<Parameters<typeof Sidebar>[0]>) {
  const shell = shellProps(overrides);
  render(
    <ThemeProvider>
      <Sidebar {...treeProps()} {...shell} />
    </ThemeProvider>,
  );
  return { shell };
}

beforeEach(() => {
  useWorkspaceStore.setState({ mainView: "terminal" });
  useNotifyStore.setState({ unread: 0 });
  // ThemeProvider 的 system 主题探测需要 matchMedia（jsdom 无）
  vi.stubGlobal(
    "matchMedia",
    vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.removeItem("ottr.settings.theme");
});

describe("Sidebar", () => {
  it("两段式渲染：主机区（新建主机入口）；展开态搜索行已移除（⌘K 收口顶栏，2026-11-27）", () => {
    renderSidebar();
    expect(screen.queryByTestId("sidebar-search")).toBeNull(); // 展开态无搜索行
    expect(screen.getByTestId("sidebar-add-host")).toBeTruthy(); // 主机区 = HostTree 原样嵌入
    expect(screen.getByTestId("sidebar-add-group")).toBeTruthy();
    expect(screen.queryByTestId("sidebar-quickmenu")).toBeNull();
  });

  it("壳层动作：折叠胶囊搜索圆钮回调接线（⌘K 面板呼出；展开态收口顶栏后仅折叠态保留）", () => {
    const shell = shellProps({ onQuickConnect: vi.fn() });
    renderSidebar({ ...shell, collapsed: true });
    fireEvent.click(screen.getByTestId("sidebar-search"));
    expect(shell.onQuickConnect).toHaveBeenCalledTimes(1);
  });

  it("折叠胶囊：只渲染搜索圆钮 + 分组圆点 + 未读徽标；树/新建入口收起", () => {
    // 组数据：两命名组（一带组色）+ 一台未分组主机
    useVaultStore.setState({
      hostGroups: [
        { id: 1, name: "生产", parent_id: null, color: "#d92d20", created_at: 0, updated_at: 0 },
        { id: 2, name: "测试", parent_id: null, color: null, created_at: 0, updated_at: 0 },
      ],
      hosts: [
        { id: 1, name: "a", address: "1.1.1.1", port: 22, protocol: "ssh", group_id: 1, tags: [] },
        { id: 2, name: "b", address: "2.2.2.2", port: 22, protocol: "ssh", group_id: null, tags: [] },
      ] as never,
    });
    useNotifyStore.setState({ unread: 5 });
    renderSidebar({ collapsed: true });
    expect(screen.getByTestId("app-sidebar").getAttribute("data-collapsed")).toBe("true");
    expect(screen.queryByTestId("sidebar-add-host")).toBeNull();
    const dots = screen.getByTestId("sidebar-capsule-hosts").querySelectorAll(".capsule-dot");
    expect(dots.length).toBe(3); // 两命名组 + 未分组桶
    expect((dots[0] as HTMLElement).style.background).toContain("rgb(217, 45, 32)");
    expect(screen.getByTestId("sidebar-unread").textContent).toContain("5");
    useVaultStore.setState({ hostGroups: [], hosts: [] });
    useNotifyStore.setState({ unread: 0 });
  });

  it("折叠态未读为零：徽标不渲染", () => {
    renderSidebar({ collapsed: true });
    expect(screen.queryByTestId("sidebar-unread")).toBeNull();
  });
});

describe("胶囊态展开入口（2026-10-20 用户反馈）", () => {
  it("折叠态渲染展开钮；点击回调 onExpand；展开态不渲染", () => {
    const onExpand = vi.fn();
    renderSidebar({ collapsed: true, onExpand });
    fireEvent.click(screen.getByTestId("sidebar-expand"));
    expect(onExpand).toHaveBeenCalledTimes(1);
    cleanup();
    renderSidebar({ collapsed: false, onExpand });
    expect(screen.queryByTestId("sidebar-expand")).toBeNull();
  });
});

// 2026-11-13 用户要求：侧栏要能折叠/展开。此前**只有胶囊态能一键展开**
// （2026-10-20 加的「»」），展开态没有任何可点的折叠口——只能记 ⌘\ 或翻
// 菜单，两个方向不对称。
describe("展开态折叠入口（2026-11-13）", () => {
  it("展开态渲染折叠钮；点击回调 onCollapse；折叠态不渲染", () => {
    const onCollapse = vi.fn();
    renderSidebar({ collapsed: false, onCollapse });
    fireEvent.click(screen.getByTestId("sidebar-collapse"));
    expect(onCollapse).toHaveBeenCalledTimes(1);
    cleanup();
    renderSidebar({ collapsed: true, onCollapse });
    expect(screen.queryByTestId("sidebar-collapse")).toBeNull();
  });

  it("未接 onCollapse 时不渲染（不渲染一个点了没反应的钮）", () => {
    renderSidebar({ collapsed: false });
    expect(screen.queryByTestId("sidebar-collapse")).toBeNull();
  });
});
