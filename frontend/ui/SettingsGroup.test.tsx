// 设置页共用版式组件测试（2026-12-21 用户需求：九个页签按同一套「分组卡片 +
// 一行一个设置」排版）。断言钉住：分组的标题 / ⓘ / 说明 / 右侧动作四段的位置
// 关系，行与列表条目的结构，状态与单位的落点。
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import {
  SettingsEmpty,
  SettingsFoot,
  SettingsGroup,
  SettingsItem,
  SettingsPill,
  SettingsRow,
  SettingsSub,
  SettingsTag,
  StatusText,
  Unit,
} from "./SettingsGroup";
import { Switch } from "./Switch";

afterEach(cleanup);

describe("SettingsGroup", () => {
  it("组名在小标题行里，内容在卡片里；没有动作就不渲染动作槽", () => {
    render(
      <SettingsGroup title="窗口" testid="g-window">
        <div>行</div>
      </SettingsGroup>,
    );
    const group = screen.getByTestId("g-window");
    const head = group.querySelector(".settings-group-head");
    expect(head?.textContent).toBe("窗口");
    expect(head?.querySelector(".settings-group-actions")).toBeNull();
    expect(group.querySelector(".settings-card")?.textContent).toBe("行");
    expect(screen.getByRole("heading", { level: 4, name: "窗口" })).toBeTruthy();
  });

  it("ⓘ 说明挂在组名旁；动作在小标题行右侧、排在组名之后", () => {
    render(
      <SettingsGroup title="模型服务" hint="密钥只存在本机" actions={<button type="button">添加模型服务</button>}>
        <div />
      </SettingsGroup>,
    );
    const head = document.querySelector(".settings-group-head")!;
    const hint = screen.getByRole("button", { name: "密钥只存在本机" });
    const action = screen.getByRole("button", { name: "添加模型服务" });
    expect(head.querySelector(".settings-group-title")?.contains(hint)).toBe(true);
    const actions = head.querySelector(".settings-group-actions");
    expect(actions?.contains(action)).toBe(true);
    // 源顺序：组名（含 ⓘ）在前，动作槽在后——动作才能靠右
    const title = head.querySelector(".settings-group-title")!;
    expect(title.compareDocumentPosition(actions!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("说明行在小标题与卡片之间；没有说明就不占位", () => {
    const { rerender } = render(
      <SettingsGroup title="主机授权" description="未授权的主机完全不可见">
        <div />
      </SettingsGroup>,
    );
    const group = document.querySelector(".settings-group")!;
    const desc = group.querySelector(".settings-group-desc");
    expect(desc?.textContent).toBe("未授权的主机完全不可见");
    const card = group.querySelector(".settings-card")!;
    expect(desc!.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    rerender(
      <SettingsGroup title="主机授权">
        <div />
      </SettingsGroup>,
    );
    expect(document.querySelector(".settings-group-desc")).toBeNull();
  });
});

describe("SettingsRow / SettingsItem", () => {
  it("行 = 名称 + ⓘ + 控件，三者是同一行的兄弟", () => {
    render(
      <SettingsRow label="关闭窗口时隐藏到托盘" hint="关闭后常驻托盘" testid="row-tray">
        <Switch testid="sw" label="关闭窗口时隐藏到托盘" checked={true} onChange={() => {}} />
      </SettingsRow>,
    );
    const row = screen.getByTestId("row-tray");
    expect(row.classList.contains("settings-row")).toBe(true);
    const label = row.querySelector(".settings-label")!;
    // 名称文字独占一层（按文字查找不受 ⓘ 影响），ⓘ 与它同组、排在其后
    expect(label.querySelector("span")?.textContent).toBe("关闭窗口时隐藏到托盘");
    const hint = screen.getByRole("button", { name: "关闭后常驻托盘" });
    const sw = screen.getByTestId("sw");
    expect(label.contains(hint)).toBe(true);
    expect(label.querySelector("span")!.compareDocumentPosition(hint) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(label.compareDocumentPosition(sw) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(row.contains(sw)).toBe(true);
  });

  it("列表条目 = 开关 / 名称 / 灰字说明 / 操作，四段各有落点", () => {
    render(
      <SettingsItem
        leading={<Switch testid="sw" label="启用 智谱" checked={true} onChange={() => {}} />}
        name="智谱"
        meta="OpenAI 兼容 · glm-4.6v"
        actions={<button type="button">编辑</button>}
        testid="item-zhipu"
      />,
    );
    const item = screen.getByTestId("item-zhipu");
    expect(item.classList.contains("settings-item")).toBe(true);
    expect(item.querySelector(":scope > .settings-item-name")?.textContent).toBe("智谱");
    expect(item.querySelector(":scope > .settings-item-meta")?.textContent).toBe("OpenAI 兼容 · glm-4.6v");
    expect(item.querySelector(":scope > .settings-item-actions")?.textContent).toBe("编辑");
    expect(item.querySelector(":scope > .ui-switch")).toBe(screen.getByTestId("sw"));
    expect(item.classList.contains("no-leading")).toBe(false);
    expect(item.classList.contains("wide-meta")).toBe(false);
  });

  it("没有开关的条目标记 no-leading；说明占满整行时标记 wide-meta", () => {
    render(
      <SettingsItem name="web-01" meta={<input aria-label="目录" />} wideMeta={true} actions={<button type="button">删除</button>} testid="item-host" />,
    );
    const item = screen.getByTestId("item-host");
    expect(item.classList.contains("no-leading")).toBe(true);
    expect(item.classList.contains("wide-meta")).toBe(true);
  });
});

describe("状态、单位、标签", () => {
  it("运行状态是圆点加文字，色调写在 data-tone 上", () => {
    render(<StatusText tone="ok">监听中</StatusText>);
    const st = document.querySelector(".settings-status")!;
    expect(st.textContent).toBe("监听中");
    expect(st.getAttribute("data-tone")).toBe("ok");
    cleanup();
    render(<StatusText>已停止</StatusText>);
    expect(document.querySelector(".settings-status")?.getAttribute("data-tone")).toBeNull();
  });

  it("单位、模式标签、默认胶囊各用一个类名（样式各归各）", () => {
    render(
      <>
        <Unit>秒</Unit>
        <SettingsTag>系统钥匙链</SettingsTag>
        <SettingsPill>默认</SettingsPill>
      </>,
    );
    expect(document.querySelector(".settings-unit")?.textContent).toBe("秒");
    expect(document.querySelector(".settings-tag")?.textContent).toBe("系统钥匙链");
    expect(document.querySelector(".settings-pill")?.textContent).toBe("默认");
  });

  it("隶属行、表单按钮区、没有数据时的提示各用一个类名", () => {
    render(
      <>
        <SettingsSub>上次巡检：今天</SettingsSub>
        <SettingsFoot>
          <button type="button">保存</button>
        </SettingsFoot>
        <SettingsEmpty>还没有渠道。</SettingsEmpty>
      </>,
    );
    expect(document.querySelector(".settings-sub")?.textContent).toBe("上次巡检：今天");
    expect(document.querySelector(".settings-foot button")?.textContent).toBe("保存");
    expect(document.querySelector(".settings-empty")?.textContent).toBe("还没有渠道。");
  });
});
