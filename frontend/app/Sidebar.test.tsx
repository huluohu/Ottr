// Sidebar 组件测试（2026-10-10 壳层重构；2026-10-16 视觉重设计 M3 瘦身）：
// 展开态两段式（主机区 + 区段头折叠入口）。功能导航/Otty 球弹层已迁
// app/IconRail（断言随迁 IconRail.test.tsx，testid 前缀 rail-*）；折叠态
// 2026-12-02 起为「完全收起」（不挂载本组件），胶囊态测试随之退役。
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "../theme/ThemeContext";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => []) }));

import { Sidebar } from "./Sidebar";
import { useWorkspaceStore } from "../workspace/workspaceStore";
import { useNotifyStore } from "../notify/core";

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
});

// 2026-11-13 用户要求：侧栏要能折叠/展开。展开态必须有可点的折叠口
// （折叠后的展开入口在图标轨 rail-expand-sidebar，2026-12-02 裁定）。
describe("展开态折叠入口（2026-11-13）", () => {
  it("展开态渲染折叠钮；点击回调 onCollapse", () => {
    const onCollapse = vi.fn();
    renderSidebar({ onCollapse });
    fireEvent.click(screen.getByTestId("sidebar-collapse"));
    expect(onCollapse).toHaveBeenCalledTimes(1);
  });

  it("未接 onCollapse 时不渲染（不渲染一个点了没反应的钮）", () => {
    renderSidebar();
    expect(screen.queryByTestId("sidebar-collapse")).toBeNull();
  });
});
