// AlertSettings 组件测试（Phase 3 Task 3，B5）：渠道/规则两区 CRUD 表单、
// 必填校验、secret 留空 = 保留现值（编辑回填纪律）、测试按钮成功/失败面、
// 保存后重挂载与引擎 reload。vaultApi 走 invoke mock；channelRegistry/rules
// 模块整体 stub（组件测试边界——适配器/引擎另有单测）。
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";

afterEach(cleanup);

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("./channelRegistry", () => ({
  remountChannels: vi.fn(async () => {}),
  testChannel: vi.fn(async () => {}),
}));
vi.mock("./rules", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./rules")>();
  return { ...mod, engine: { reload: vi.fn(async () => {}) } };
});

import { remountChannels, testChannel } from "./channelRegistry";
import { engine } from "./rules";
import { AlertSettings } from "./AlertSettings";
import { useVaultStore } from "../vault/store";
import type { AlertRule, NotifyChannel } from "../vault/api";

const mockedInvoke = invoke as unknown as Mock;

// 设置页统一版式（2026-12-21）：渠道/规则分段切换已移除，两组上下排开、同时可见
// ——规则区用例不再需要先切分区。
function seedEmptyInvoke() {
  mockedInvoke.mockImplementation(async (cmd: string) => {
    if (cmd === "nc_list" || cmd === "ar_list") return [];
    throw new Error(`unexpected: ${cmd}`);
  });
}

const channelRow: NotifyChannel = {
  id: 3,
  kind: "telegram",
  template_overrides: null,
  enabled: true,
  created_at: 1,
  updated_at: 1,
};

const ruleRow: AlertRule = {
  id: 9,
  host_id: 1,
  kind: "disk",
  params: { mount: "/", threshold: 90 },
  channels: [3],
  rate_limit: 0,
  mute_window: null,
  last_fired: null,
  created_at: 1,
  updated_at: 1,
};

function seedInvoke() {
  mockedInvoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
    switch (cmd) {
      case "nc_list":
        return [channelRow];
      case "nc_create":
        return { ...channelRow, id: 10, kind: (args!.input as { kind: string }).kind };
      case "nc_update":
        return channelRow;
      case "nc_reveal_config":
        return { bot_token: "OLD", chat_id: "-100" };
      case "nc_delete":
      case "ar_delete":
        return null;
      case "ar_list":
        return [ruleRow];
      case "ar_create":
        return { ...ruleRow, id: 11 };
      case "ar_update":
        return ruleRow;
      default:
        throw new Error(`unexpected: ${cmd}`);
    }
  });
}

beforeEach(() => {
  mockedInvoke.mockReset();
  seedInvoke();
  vi.mocked(remountChannels).mockClear();
  vi.mocked(testChannel).mockClear();
  vi.mocked(engine.reload).mockClear();
  useVaultStore.setState({
    hosts: [
      {
        id: 1, name: "web-01", group_id: null, tags: [], address: "10.0.0.1", port: 22,
        username: null, protocol: "ssh", credential_id: null, jump_chain_id: null,
        encoding_override: null, theme_override: null, monitor_enabled: true,
        is_production: false, notes: null, created_at: 1, updated_at: 1,
      },
    ],
    hostGroups: [],
    credentials: [],
    loading: false,
    error: null,
  });
});

describe("AlertSettings 渠道区", () => {
  it("open=false 不渲染；open=true 拉渠道与规则列表", async () => {
    const { rerender } = render(<AlertSettings open={false} />);
    expect(screen.queryByTestId("alert-settings")).toBeNull();
    rerender(<AlertSettings open={true} />);
    await waitFor(() => expect(screen.getByTestId("alert-channel-3")).toBeDefined());
    expect(mockedInvoke).toHaveBeenCalledWith("nc_list");
    expect(mockedInvoke).toHaveBeenCalledWith("ar_list"); // 挂载即拉两区数据
    expect(screen.getByTestId("alert-rule-9")).toBeDefined();
  });

  it("添加渠道：选类型→填字段→保存（nc_create 载荷=字段面）+ 重挂载", async () => {
    render(<AlertSettings open={true} />);
    fireEvent.click(await screen.findByTestId("alert-add-channel"));
    fireEvent.change(screen.getByTestId("alert-channel-kind"), { target: { value: "telegram" } });
    fireEvent.change(screen.getByTestId("alert-field-bot_token"), { target: { value: "TOK" } });
    fireEvent.change(screen.getByTestId("alert-field-chat_id"), { target: { value: "-1" } });
    fireEvent.click(screen.getByTestId("alert-channel-save"));
    await waitFor(() => expect(mockedInvoke).toHaveBeenCalledWith("nc_create", {
      input: expect.objectContaining({
        kind: "telegram",
        config: { bot_token: "TOK", chat_id: "-1" },
        enabled: true,
      }),
    }));
    expect(remountChannels).toHaveBeenCalled();
    expect(screen.queryByTestId("alert-channel-form")).toBeNull(); // 表单收起
  });

  it("必填校验：缺字段保存报错且不落库", async () => {
    render(<AlertSettings open={true} />);
    fireEvent.click(await screen.findByTestId("alert-add-channel"));
    fireEvent.change(screen.getByTestId("alert-channel-kind"), { target: { value: "telegram" } });
    fireEvent.click(screen.getByTestId("alert-channel-save"));
    await waitFor(() => expect(screen.getByTestId("alert-form-error")).toBeDefined());
    expect(mockedInvoke).not.toHaveBeenCalledWith("nc_create", expect.anything());
  });

  it("编辑渠道：secret 不回显、留空保存 = 保留原值；非 secret 字段可改", async () => {
    render(<AlertSettings open={true} />);
    fireEvent.click(await screen.findByTestId("alert-channel-edit-3"));
    await waitFor(() => {
      const token = screen.getByTestId("alert-field-bot_token") as HTMLInputElement;
      expect(token.value).toBe(""); // 明文不回显
    });
    expect((screen.getByTestId("alert-field-chat_id") as HTMLInputElement).value).toBe("-100");
    fireEvent.click(screen.getByTestId("alert-channel-save"));
    await waitFor(() => expect(mockedInvoke).toHaveBeenCalledWith("nc_update", {
      id: 3,
      patch: expect.objectContaining({
        kind: "telegram",
        config: { bot_token: "OLD", chat_id: "-100" }, // 留空回填原值
      }),
    }));
  });

  it("发送测试：真发成功 / 失败（错误原文上屏），结果行靠状态点着色", async () => {
    render(<AlertSettings open={true} />);
    vi.mocked(testChannel).mockResolvedValueOnce(undefined);
    fireEvent.click(await screen.findByTestId("alert-channel-test-3"));
    const okRow = await screen.findByTestId("alert-channel-result-3");
    // 成功 = 绿色状态点（与智能页的「测试连接」结果同款，不再带 ✓ / ✗ 字面前缀）
    const tone = (el: HTMLElement) => el.querySelector(".settings-status")?.getAttribute("data-tone");
    await waitFor(() => expect(tone(okRow)).toBe("ok"));
    vi.mocked(testChannel).mockRejectedValueOnce(new Error("HTTP 401: bad token"));
    fireEvent.click(screen.getByTestId("alert-channel-test-3"));
    const row = await screen.findByTestId("alert-channel-result-3");
    await waitFor(() => {
      expect(tone(row)).toBe("danger");
      expect(row.textContent).toContain("HTTP 401");
    });
    expect(testChannel).toHaveBeenCalledWith("telegram", { bot_token: "OLD", chat_id: "-100" });
  });

  it("删除渠道：nc_delete + 重挂载（两段确认）", async () => {
    render(<AlertSettings open={true} />);
    fireEvent.click(await screen.findByTestId("alert-channel-delete-3"));
    // 第一击只出确认框
    expect(screen.getByTestId("alert-channel-confirm-3")).toBeTruthy();
    expect(mockedInvoke).not.toHaveBeenCalledWith("nc_delete", { id: 3 });
    fireEvent.click(screen.getByTestId("alert-channel-confirm-delete-3"));
    await waitFor(() => expect(remountChannels).toHaveBeenCalled());
    expect(mockedInvoke).toHaveBeenCalledWith("nc_delete", { id: 3 });
  });
});

// 设置页统一版式后渠道/规则两区同屏：本组用例直接操作规则区。
describe("AlertSettings 规则区", () => {
  it("添加规则：主机/类型/参数/渠道多选→保存（ar_create）+ 引擎 reload", async () => {
    render(<AlertSettings open={true} />);
    fireEvent.click(await screen.findByTestId("alert-add-rule"));
    fireEvent.change(screen.getByTestId("alert-rule-host"), { target: { value: "1" } });
    fireEvent.change(screen.getByTestId("alert-rule-kind"), { target: { value: "cpu" } });
    fireEvent.change(screen.getByTestId("alert-rule-cpu-threshold"), { target: { value: "85" } });
    fireEvent.change(screen.getByTestId("alert-rule-consecutive"), { target: { value: "3" } });
    fireEvent.click(screen.getByTestId("alert-rule-channel-3"));
    fireEvent.click(screen.getByTestId("alert-rule-save"));
    await waitFor(() => expect(mockedInvoke).toHaveBeenCalledWith("ar_create", {
      input: expect.objectContaining({
        host_id: 1,
        kind: "cpu",
        params: { threshold: 85, consecutive: 3 },
        channels: [3],
      }),
    }));
    expect(engine.reload).toHaveBeenCalled();
  });

  // 0024 本机规则：选「本机」（哨兵 -1）→ ar_create 载荷 host_id = null。
  it("本机规则：host 选 -1 保存为 null", async () => {
    render(<AlertSettings open={true} />);
    fireEvent.click(await screen.findByTestId("alert-add-rule"));
    fireEvent.change(screen.getByTestId("alert-rule-host"), { target: { value: "-1" } });
    fireEvent.change(screen.getByTestId("alert-rule-kind"), { target: { value: "cpu" } });
    fireEvent.change(screen.getByTestId("alert-rule-cpu-threshold"), { target: { value: "99" } });
    fireEvent.change(screen.getByTestId("alert-rule-consecutive"), { target: { value: "1" } });
    fireEvent.click(screen.getByTestId("alert-rule-channel-3"));
    fireEvent.click(screen.getByTestId("alert-rule-save"));
    await waitFor(() => expect(mockedInvoke).toHaveBeenCalledWith("ar_create", {
      input: expect.objectContaining({ host_id: null, kind: "cpu" }),
    }));
  });

  it("主机必选：不选保存报错", async () => {
    render(<AlertSettings open={true} />);
    fireEvent.click(await screen.findByTestId("alert-add-rule"));
    fireEvent.click(screen.getByTestId("alert-rule-save"));
    expect(await screen.findByTestId("alert-form-error")).toBeDefined();
    expect(mockedInvoke).not.toHaveBeenCalledWith("ar_create", expect.anything());
  });

  it("静音窗与 rate_limit 透传（空静音窗 → null）", async () => {
    render(<AlertSettings open={true} />);
    fireEvent.click(await screen.findByTestId("alert-add-rule"));
    fireEvent.change(screen.getByTestId("alert-rule-host"), { target: { value: "1" } });
    fireEvent.change(screen.getByTestId("alert-rule-ratelimit"), { target: { value: "300" } });
    fireEvent.change(screen.getByTestId("alert-rule-mutewindow"), { target: { value: "22:00-08:00" } });
    fireEvent.click(screen.getByTestId("alert-rule-save"));
    await waitFor(() => expect(mockedInvoke).toHaveBeenCalledWith("ar_create", {
      input: expect.objectContaining({ rate_limit: 300, mute_window: "22:00-08:00" }),
    }));
  });

  it("删除规则：ar_delete + 引擎 reload", async () => {
    render(<AlertSettings open={true} />);
    fireEvent.click(await screen.findByTestId("alert-rule-delete-9"));
    await waitFor(() => expect(engine.reload).toHaveBeenCalled());
    expect(mockedInvoke).toHaveBeenCalledWith("ar_delete", { id: 9 });
  });

  it("log 规则（Phase 4 T2 解禁）：类型可选 + 路径/关键字/间隔表单 → ar_create 载荷", async () => {
    render(<AlertSettings open={true} />);
    fireEvent.click(await screen.findByTestId("alert-add-rule"));
    fireEvent.change(screen.getByTestId("alert-rule-host"), { target: { value: "1" } });
    const kindSelect = screen.getByTestId("alert-rule-kind") as HTMLSelectElement;
    const logOption = Array.from(kindSelect.options).find((o) => o.value === "log");
    expect(logOption?.disabled).toBe(false); // 解禁：log 不再置灰
    fireEvent.change(kindSelect, { target: { value: "log" } });
    fireEvent.change(screen.getByTestId("alert-rule-log-path"), { target: { value: "/var/log/app.log" } });
    fireEvent.change(screen.getByTestId("alert-rule-log-pattern"), { target: { value: "FATAL|OOM" } });
    fireEvent.change(screen.getByTestId("alert-rule-log-interval"), { target: { value: "15" } });
    fireEvent.click(screen.getByTestId("alert-rule-channel-3"));
    fireEvent.click(screen.getByTestId("alert-rule-save"));
    await waitFor(() => expect(mockedInvoke).toHaveBeenCalledWith("ar_create", {
      input: expect.objectContaining({
        host_id: 1,
        kind: "log",
        params: { path: "/var/log/app.log", pattern: "FATAL|OOM", interval_secs: 15 },
        channels: [3],
      }),
    }));
  });

  it("log 规则校验：非法正则/越白名单路径报错不落库；间隔下限收敛 5", async () => {
    render(<AlertSettings open={true} />);
    fireEvent.click(await screen.findByTestId("alert-add-rule"));
    fireEvent.change(screen.getByTestId("alert-rule-host"), { target: { value: "1" } });
    fireEvent.change(screen.getByTestId("alert-rule-kind"), { target: { value: "log" } });
    fireEvent.change(screen.getByTestId("alert-rule-log-path"), { target: { value: "/var/log/a b.log" } });
    fireEvent.change(screen.getByTestId("alert-rule-log-pattern"), { target: { value: "FATAL" } });
    fireEvent.click(screen.getByTestId("alert-rule-save"));
    expect(await screen.findByTestId("alert-form-error")).toBeDefined();
    expect(mockedInvoke).not.toHaveBeenCalledWith("ar_create", expect.anything());

    fireEvent.change(screen.getByTestId("alert-rule-log-path"), { target: { value: "/var/log/app.log" } });
    fireEvent.change(screen.getByTestId("alert-rule-log-pattern"), { target: { value: "(bad" } });
    fireEvent.click(screen.getByTestId("alert-rule-save"));
    expect(await screen.findByTestId("alert-form-error")).toBeDefined();
    expect(mockedInvoke).not.toHaveBeenCalledWith("ar_create", expect.anything());

    fireEvent.change(screen.getByTestId("alert-rule-log-pattern"), { target: { value: "FATAL" } });
    fireEvent.change(screen.getByTestId("alert-rule-log-interval"), { target: { value: "2" } });
    fireEvent.click(screen.getByTestId("alert-rule-save"));
    await waitFor(() => expect(mockedInvoke).toHaveBeenCalledWith("ar_create", {
      input: expect.objectContaining({
        kind: "log",
        params: { path: "/var/log/app.log", pattern: "FATAL", interval_secs: 5 },
      }),
    }));
  });

  it("渠道与规则表单弹框化（2026-10-30 用户需求）：打开弹框 portal 到 body，取消即收起", async () => {
    render(<AlertSettings open={true} />);
    // 渠道弹框
    expect(document.body.querySelector('[data-testid="alert-channel-dialog"]')).toBeNull();
    fireEvent.click(await screen.findByTestId("alert-add-channel"));
    expect(document.body.querySelector('[data-testid="alert-channel-dialog"]')).toBeTruthy();
    expect(screen.getByTestId("alert-channel-form")).toBeTruthy();
    fireEvent.click(screen.getByTestId("alert-channel-cancel"));
    await waitFor(() => expect(document.body.querySelector('[data-testid="alert-channel-dialog"]')).toBeNull());

    // 规则弹框
    expect(document.body.querySelector('[data-testid="alert-rule-dialog"]')).toBeNull();
    fireEvent.click(await screen.findByTestId("alert-add-rule"));
    expect(document.body.querySelector('[data-testid="alert-rule-dialog"]')).toBeTruthy();
    expect(screen.getByTestId("alert-rule-form")).toBeTruthy();
    fireEvent.click(screen.getByTestId("alert-rule-cancel"));
    await waitFor(() => expect(document.body.querySelector('[data-testid="alert-rule-dialog"]')).toBeNull());
  });
});

// --- 设置页统一版式（2026-12-21 用户需求「每个页签下的设置项合理分组、优化
// 样式，现在看着很乱」）：告警页 = 页标题 + 「通知类型」「通知渠道」「告警规则」
// 三组上下排开；渠道/规则一条一条（SettingsItem），组动作（添加…）在小标题右侧，
// 空态行与隶属行收进卡片。 ---
describe("设置页统一版式：告警", () => {
  // 组名与 ⓘ 同在 h4 里；只取首个文本节点（ⓘ 的「i」不算组名）。
  const groupTitles = (scopeTestId: string) =>
    Array.from(
      screen.getByTestId(scopeTestId).querySelectorAll(".settings-group-title"),
    ).map((h) => (h.firstChild?.textContent ?? "").trim());

  it("页分成三组：通知类型 / 通知渠道 / 告警规则；分段切换移除、两区同屏", async () => {
    render(<AlertSettings open={true} />);
    await waitFor(() => expect(screen.getByTestId("alert-channel-3")).toBeDefined());
    expect(screen.queryByTestId("alert-section-switch")).toBeNull();
    expect(groupTitles("alert-settings")).toEqual(["Notification types", "Channels", "Rules"]);
    expect(screen.getByTestId("alert-channels-section").contains(screen.getByTestId("alert-channel-3"))).toBe(true);
    expect(screen.getByTestId("alert-rules-section").contains(screen.getByTestId("alert-rule-9"))).toBe(true);
  });

  it("通知类型勾选项落在「通知类型」组的勾选网格里（六个类别、键不变）", async () => {
    render(<AlertSettings open={true} />);
    const section = await screen.findByTestId("notify-kinds-section");
    const grid = section.querySelector(".settings-check-grid");
    expect(grid).toBeTruthy();
    for (const kind of ["transfer", "session", "ai", "alert", "security", "cron"]) {
      expect(grid?.querySelector(`[data-testid="notify-mute-${kind}"]`)).toBeTruthy();
    }
    // 分组小标题带 ⓘ（notify.muteHint）
    expect(section.querySelector(".settings-group-title .info-hint")).toBeTruthy();
  });

  it("「添加渠道」「添加规则」各在所属组的小标题右侧（tonal 档）", async () => {
    render(<AlertSettings open={true} />);
    await waitFor(() => expect(screen.getByTestId("alert-channel-3")).toBeDefined());
    const addChannel = screen.getByTestId("alert-add-channel");
    expect(screen.getByTestId("alert-channels-section").querySelector(".settings-group-actions")?.contains(addChannel)).toBe(true);
    expect(addChannel.classList.contains("btn-tonal")).toBe(true);
    const addRule = screen.getByTestId("alert-add-rule");
    expect(screen.getByTestId("alert-rules-section").querySelector(".settings-group-actions")?.contains(addRule)).toBe(true);
    expect(addRule.classList.contains("btn-tonal")).toBe(true);
  });

  it("渠道条目：启用开关在最左（leading），发送测试/编辑/删除在右侧（ghost sm，删除 danger）", async () => {
    render(<AlertSettings open={true} />);
    const item = await screen.findByTestId("alert-channel-3");
    expect(item.classList.contains("settings-item")).toBe(true);
    const sw = screen.getByTestId("alert-channel-enabled-3") as HTMLInputElement;
    expect(sw.checked).toBe(true);
    expect(item.contains(sw)).toBe(true);
    const actions = item.querySelector(".settings-item-actions");
    expect(actions?.contains(screen.getByTestId("alert-channel-test-3"))).toBe(true);
    expect(actions?.contains(screen.getByTestId("alert-channel-edit-3"))).toBe(true);
    expect(actions?.contains(screen.getByTestId("alert-channel-delete-3"))).toBe(true);
    for (const part of ["test", "edit", "delete"]) {
      const b = screen.getByTestId(`alert-channel-${part}-3`);
      expect(b.classList.contains("btn-ghost")).toBe(true);
      expect(b.classList.contains("btn-sm")).toBe(true);
    }
    expect(screen.getByTestId("alert-channel-delete-3").classList.contains("danger")).toBe(true);
    expect(screen.getByTestId("alert-channel-test-3").classList.contains("danger")).toBe(false);
  });

  it("启用开关：翻转即 nc_update（enabled 翻转、kind/config 传 null = 保留现值）+ 重挂载", async () => {
    render(<AlertSettings open={true} />);
    const sw = (await screen.findByTestId("alert-channel-enabled-3")) as HTMLInputElement;
    fireEvent.click(sw);
    await waitFor(() =>
      expect(mockedInvoke).toHaveBeenCalledWith("nc_update", {
        id: 3,
        patch: { kind: null, config: null, template_overrides: null, enabled: false },
      }),
    );
    expect(remountChannels).toHaveBeenCalled();
  });

  it("删除两步确认与发送测试结果行隶属该条目（settings-sub，不在卡片外）", async () => {
    render(<AlertSettings open={true} />);
    vi.mocked(testChannel).mockResolvedValueOnce(undefined);
    fireEvent.click(await screen.findByTestId("alert-channel-delete-3"));
    // 第一击只出确认框（隶属条目的状态行），不落库
    const confirm = screen.getByTestId("alert-channel-confirm-3");
    expect(confirm.classList.contains("settings-sub")).toBe(true);
    expect(confirm.contains(screen.getByTestId("alert-channel-confirm-delete-3"))).toBe(true);
    expect(mockedInvoke).not.toHaveBeenCalledWith("nc_delete", { id: 3 });
    fireEvent.click(screen.getByTestId("alert-channel-confirm-delete-3"));
    await waitFor(() => expect(mockedInvoke).toHaveBeenCalledWith("nc_delete", { id: 3 }));

    // 发送测试成功 → 结果行也是隶属行，成功由绿色状态点表示
    vi.mocked(testChannel).mockResolvedValueOnce(undefined);
    fireEvent.click(await screen.findByTestId("alert-channel-test-3"));
    const result = await screen.findByTestId("alert-channel-result-3");
    expect(result.classList.contains("settings-sub")).toBe(true);
    await waitFor(() =>
      expect(result.querySelector(".settings-status")?.getAttribute("data-tone")).toBe("ok"),
    );
  });

  it("规则条目：名称=主机 · 类型，meta=上次触发；无 leading 开关；编辑/删除 ghost sm（删除 danger）", async () => {
    render(<AlertSettings open={true} />);
    const item = await screen.findByTestId("alert-rule-9");
    expect(item.classList.contains("settings-item")).toBe(true);
    expect(item.classList.contains("no-leading")).toBe(true);
    expect(item.querySelector(".settings-item-name")?.textContent).toContain("web-01 · Disk usage alert");
    expect(item.querySelector(".settings-item-meta")?.textContent).toContain("Last fired");
    expect(item.querySelector(".ui-switch")).toBeNull();
    expect(screen.getByTestId("alert-rule-edit-9").classList.contains("btn-ghost")).toBe(true);
    const del = screen.getByTestId("alert-rule-delete-9");
    expect(del.classList.contains("btn-ghost")).toBe(true);
    expect(del.classList.contains("danger")).toBe(true);
  });

  it("没有渠道/规则时：空态行落在各自卡片里（settings-empty）", async () => {
    seedEmptyInvoke();
    render(<AlertSettings open={true} />);
    await waitFor(() => expect(screen.getByTestId("alert-channels-empty")).toBeTruthy());
    expect(screen.getByTestId("alert-channels-empty").closest(".settings-empty")).toBeTruthy();
    expect(screen.getByTestId("alert-channels-empty").textContent).toContain("No channels yet");
    await waitFor(() => expect(screen.getByTestId("alert-rules-empty")).toBeTruthy());
    expect(screen.getByTestId("alert-rules-empty").closest(".settings-empty")).toBeTruthy();
    expect(screen.getByTestId("alert-rules-empty").textContent).toContain("No rules yet");
  });
});


