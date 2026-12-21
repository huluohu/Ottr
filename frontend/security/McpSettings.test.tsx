// McpSettings / McpApprovalDialog 组件测试（Phase 4 Task 3，C1）：
// * McpSettings：状态快照渲染（关/监听中）、总开关写 mcp_set_enabled、
//   授权行开关即存 upsert、read_paths 失焦保存、新增授权的安全缺省
//   （可见 + 可执行 + 逐次审批 + 空白名单）、删除回传；
// * McpApprovalDialog：ottr://mcp-approval 事件驱动出框（命令原文等宽展示）、
//   允许/拒绝经 mcp_approval_decision 回传、框随队列清空消失。
// 词典断言用中文：import 前钉住 navigator.language（i18n 实例按它初始化）。
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { invoke } from "@tauri-apps/api/core";

vi.hoisted(() => {
  Object.defineProperty(window.navigator, "language", {
    value: "zh-CN",
    configurable: true,
  });
});

type ApprovalHandler = (e: { payload: Record<string, unknown> }) => void;
let approvalHandler: ApprovalHandler | null = null;

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn((_event: string, handler: ApprovalHandler) => {
    approvalHandler = handler;
    return Promise.resolve(() => {
      approvalHandler = null;
    });
  }),
}));

import "../i18n";
import { type Host, type McpGrant, type McpGrantInput, type McpStatus } from "../vault/api";
import { McpApprovalDialog, visualizeCommand } from "./McpApprovalDialog";
import { McpSettings } from "./McpSettings";

const mockedInvoke = invoke as unknown as Mock;

// 夹具只携带组件消费的列（Host/McpGrant 其余字段与断言无关，省略噪声）。
const STATUS_OFF: McpStatus = {
  enabled: false,
  listening: false,
  socket_path: null,
  approvals_pending: 0,
  grants_count: 0,
  approval_timeout: 60,
};

const STATUS_ON: McpStatus = {
  ...STATUS_OFF,
  enabled: true,
  listening: true,
  socket_path: "/Users/t/Library/Application Support/com.ottr.app/mcp.sock",
};

const HOSTS = [
  { id: 1, name: "web-1", tags: [], address: "10.0.0.1", port: 22 },
  { id: 2, name: "db-1", tags: [], address: "10.0.0.2", port: 22 },
] as unknown as Host[];

const GRANTS = [
  {
    id: 7,
    host_id: 1,
    can_list: true,
    can_exec: true,
    exec_approval: true,
    read_paths: ["/tmp"],
    created_at: 1,
    updated_at: 1,
  },
] as unknown as McpGrant[];

function seedInvoke({
  status = STATUS_OFF,
  grants = [] as McpGrant[],
  hosts = HOSTS,
} = {}) {
  let currentStatus = status;
  mockedInvoke.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
    switch (cmd) {
      case "mcp_status":
        return Promise.resolve(currentStatus);
      case "mcp_grants_list":
        return Promise.resolve(grants);
      case "hosts_list":
        return Promise.resolve(hosts);
      case "mcp_set_approval_timeout":
        currentStatus = {
          ...currentStatus,
          approval_timeout: Number(args?.secs),
        };
        return Promise.resolve(currentStatus);
      case "mcp_set_enabled":
        currentStatus = {
          ...currentStatus,
          enabled: !!args?.enabled,
          listening: !!args?.enabled,
          socket_path: args?.enabled
            ? "/Users/t/Library/Application Support/com.ottr.app/mcp.sock"
            : null,
        };
        return Promise.resolve(currentStatus);
      case "mcp_grants_upsert": {
        const input = (args?.input ?? {}) as McpGrantInput;
        return Promise.resolve({ id: 9, ...input, created_at: 1, updated_at: 1 });
      }
      case "mcp_grants_delete":
      case "mcp_approval_decision":
        return Promise.resolve(true);
      default:
        return Promise.reject(new Error(`unexpected command: ${cmd}`));
    }
  });
}

function renderSettings() {
  return render(<McpSettings open />);
}

beforeEach(() => {
  mockedInvoke.mockReset();
  approvalHandler = null;
});

afterEach(() => {
  cleanup();
});

describe("McpSettings", () => {
  it("renders master switch off and stopped by default", async () => {
    seedInvoke();
    renderSettings();
    const toggle = (await screen.findByTestId("mcp-enabled-toggle")) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(screen.getByTestId("mcp-listening").textContent).toContain("已停止");
    expect(screen.getByTestId("mcp-no-grants")).toBeTruthy();
  });

  it("审批超时改配：mcp_set_approval_timeout 落盘 + 状态回显新值", async () => {
    seedInvoke();
    render(<McpSettings open />);
    await waitFor(() => expect(screen.getByTestId("mcp-approval-timeout")).toBeTruthy());
    fireEvent.change(screen.getByTestId("mcp-approval-timeout"), { target: { value: "120" } });
    await waitFor(() =>
      expect(mockedInvoke).toHaveBeenCalledWith("mcp_set_approval_timeout", { secs: 120 }),
    );
    const timeoutSelect = (await waitFor(() =>
      screen.getByTestId("mcp-approval-timeout"),
    )) as HTMLSelectElement;
    await waitFor(() => expect(timeoutSelect.value).toBe("120"));
  });

  it("enabling the server persists via mcp_set_enabled and shows socket path", async () => {
    seedInvoke();
    renderSettings();
    fireEvent.click(await screen.findByTestId("mcp-enabled-toggle"));
    await waitFor(() =>
      expect(mockedInvoke).toHaveBeenCalledWith("mcp_set_enabled", { enabled: true }),
    );
    // setEnabled 回传新状态 + refresh 现读 → 状态行更新为监听中 + socket 路径可见。
    await waitFor(() => expect(screen.getByTestId("mcp-listening").textContent).toContain("监听中"));
    expect(screen.getByTestId("mcp-socket-path").textContent).toContain("mcp.sock");
  });

  it("flips a grant switch into a full-shape upsert", async () => {
    seedInvoke({ status: STATUS_ON, grants: GRANTS });
    renderSettings();
    const exec = (await screen.findByTestId("mcp-can-exec-1")) as HTMLInputElement;
    expect(exec.checked).toBe(true);
    fireEvent.click(exec); // can_exec → false
    await waitFor(() => expect(mockedInvoke).toHaveBeenCalledWith("mcp_grants_upsert", {
      input: {
        host_id: 1,
        can_list: true,
        can_exec: false,
        exec_approval: true,
        read_paths: ["/tmp"],
      },
    }));
  });

  it("saves read_paths whitelist on blur as a comma-split array", async () => {
    seedInvoke({ status: STATUS_ON, grants: GRANTS });
    renderSettings();
    const input = await screen.findByTestId("mcp-read-paths-1");
    fireEvent.change(input, { target: { value: "/var/log, /home/spike" } });
    fireEvent.blur(input);
    await waitFor(() => expect(mockedInvoke).toHaveBeenCalledWith("mcp_grants_upsert", {
      input: {
        host_id: 1,
        can_list: true,
        can_exec: true,
        exec_approval: true,
        read_paths: ["/var/log", "/home/spike"],
      },
    }));
  });

  it("adds a grant with the secure default shape (visible + exec + approval + empty whitelist)", async () => {
    seedInvoke({ status: STATUS_ON });
    renderSettings();
    const select = await screen.findByTestId("mcp-add-select");
    fireEvent.change(select, { target: { value: "2" } });
    await waitFor(() => expect(mockedInvoke).toHaveBeenCalledWith("mcp_grants_upsert", {
      input: {
        host_id: 2,
        can_list: true,
        can_exec: true,
        exec_approval: true,
        read_paths: [],
      },
    }));
  });

  it("deletes a grant back to default-deny", async () => {
    seedInvoke({ status: STATUS_ON, grants: GRANTS });
    renderSettings();
    fireEvent.click(await screen.findByTestId("mcp-grant-delete-1"));
    await waitFor(() =>
      expect(mockedInvoke).toHaveBeenCalledWith("mcp_grants_delete", { id: 7 }),
    );
  });
});

describe("McpApprovalDialog", () => {
  function fireApproval(payload: Record<string, unknown>) {
    expect(approvalHandler).toBeTruthy();
    approvalHandler!({ payload });
  }

  it("renders on the approval event and resolves allow via the decision command", async () => {
    seedInvoke();
    render(<McpApprovalDialog />);
    await waitFor(() => expect(approvalHandler).toBeTruthy());
    fireApproval({ request_id: 42, host_id: 1, host_name: "web-1", command: "reboot -h now" });
    expect(await screen.findByTestId("mcp-approval-dialog")).toBeTruthy();
    expect(screen.getByTestId("mcp-approval-command").textContent).toBe("reboot -h now");
    fireEvent.click(screen.getByTestId("mcp-approval-allow"));
    await waitFor(() =>
      expect(mockedInvoke).toHaveBeenCalledWith("mcp_approval_decision", {
        requestId: 42,
        allow: true,
      }),
    );
    await waitFor(() => expect(screen.queryByTestId("mcp-approval-dialog")).toBeNull());
  });

  it("resolves deny and keeps the queue for further asks", async () => {
    seedInvoke();
    render(<McpApprovalDialog />);
    await waitFor(() => expect(approvalHandler).toBeTruthy());
    fireApproval({ request_id: 1, host_id: 1, host_name: "web-1", command: "ls" });
    fireApproval({ request_id: 2, host_id: 2, host_name: "db-1", command: "id" });
    fireEvent.click(await screen.findByTestId("mcp-approval-deny"));
    await waitFor(() =>
      expect(mockedInvoke).toHaveBeenCalledWith("mcp_approval_decision", {
        requestId: 1,
        allow: false,
      }),
    );
    // 第二条审批接着呈现（队列逐条）。
    expect(screen.getByTestId("mcp-approval-command").textContent).toBe("id");
  });

  it("renders multi-line commands with visible breaks (fix 1/5 I-2)", async () => {
    seedInvoke();
    render(<McpApprovalDialog />);
    await waitFor(() => expect(approvalHandler).toBeTruthy());
    // SSH exec 内嵌换行 = 远端执行多条命令；HTML 默认折叠会把
    // "df -h\nrm -rf /" 呈现成一行——审批补偿控制失明。
    fireApproval({
      request_id: 3,
      host_id: 1,
      host_name: "web-1",
      command: "df -h\nrm -rf /",
    });
    const code = (await screen.findByTestId("mcp-approval-command")) as HTMLElement;
    // ① 控制字符显形：换行可数（⏎ 标记在原文里，不依赖 CSS 生效）。
    expect(code.textContent).toContain("⏎");
    expect(code.textContent).toContain("rm -rf /");
    expect(code.textContent).not.toBe("df -h\nrm -rf /");
    // ② pre-wrap 双保险：按真实行折显（内联样式 jsdom computedStyle 可读）。
    expect(getComputedStyle(code).whiteSpace).toBe("pre-wrap");
  });

  it("visualizeCommand marks breaks/tabs once and leaves plain text intact", () => {
    expect(visualizeCommand("a\nb")).toBe("a⏎\nb");
    expect(visualizeCommand("a\r\nb")).toBe("a␍⏎\nb");
    expect(visualizeCommand("a\rb")).toBe("a␍\nb");
    expect(visualizeCommand("a\tb")).toBe("a⇥b");
    expect(visualizeCommand("plain cmd")).toBe("plain cmd");
  });

  it("接入片段复制：展开后写入剪贴板并回弹「已复制」（2026-10-16 用户需求）", async () => {
    // jsdom UA（darwin）不含 "Mac" 会落 platform()="win" 分支——钉住 Mac UA
    // 让片段 args 断言走 --socket（unix 形态，与夹具 socket_path 一致）。
    Object.defineProperty(window.navigator, "userAgent", {
      value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
      configurable: true,
    });
    seedInvoke({ status: STATUS_ON });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    renderSettings();
    fireEvent.click(await screen.findByTestId("mcp-toggle-snippet"));
    const code = await screen.findByTestId("mcp-snippet");
    expect(code.textContent).toContain("mcpServers");
    fireEvent.click(screen.getByTestId("mcp-copy-snippet"));
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const copied = String(writeText.mock.calls[0][0]);
    expect(copied).toContain('"mcpServers"');
    expect(copied).toContain("mcp.sock");
    expect(copied).toContain("--socket");
    // 回弹反馈 1.5s 后恢复（fake timers 纪律：不用 vi.useFakeTimers 配 waitFor，
    // 这里只断言复制落定后立即出现的文案——1.5s 回弹用真实定时器，测试不等待）。
    await waitFor(() =>
      expect(screen.getByTestId("mcp-copy-snippet").textContent).toBe("已复制"),
    );
  });

  it("接入片段复制失败：按钮维持原文案（诚实面，不装已复制）", async () => {
    seedInvoke({ status: STATUS_ON });
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    Object.assign(navigator, { clipboard: { writeText } });
    renderSettings();
    fireEvent.click(await screen.findByTestId("mcp-toggle-snippet"));
    fireEvent.click(screen.getByTestId("mcp-copy-snippet"));
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    // 失败路径：rejection 被组件消化（无 unhandled rejection），文案保持原样。
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.getByTestId("mcp-copy-snippet").textContent).toBe("复制配置");
  });

  it("未启用 server 时无 socket：接入片段只显示占位且不出现复制按钮", async () => {
    seedInvoke();
    renderSettings();
    fireEvent.click(await screen.findByTestId("mcp-toggle-snippet"));
    expect(screen.getByTestId("mcp-snippet").textContent).toContain("先启用 server");
    expect(screen.queryByTestId("mcp-copy-snippet")).toBeNull();
  });
});

// --- 设置页统一版式（2026-12-21 用户需求「每个页签下的设置项合理分组、优化
// 样式，现在看着很乱」）：MCP 页签 = 页标题 + 「MCP 服务」「主机授权」两组，
// 页尾由内嵌的 McpClientSettings 渲染「外部 MCP 服务器」组。 ---
describe("设置页统一版式：MCP 页签", () => {
  // 组标题 h4 的首个子节点是标题文字（ⓘ 说明的「i」在后面的子节点里）。
  const groupTitles = (rootTestId: string) =>
    Array.from(
      screen
        .getByTestId(rootTestId)
        .querySelectorAll(".settings-group-title"),
    ).map((h) => h.childNodes[0]?.textContent?.trim());

  it("页标题 + 两组有序（MCP 服务 / 主机授权），页尾还有客户端组；各元素归组", async () => {
    seedInvoke({ status: STATUS_ON, grants: GRANTS });
    renderSettings();
    await waitFor(() => expect(screen.getByTestId("mcp-server-group")).toBeTruthy());
    // 页标题 = 页签导航名；三个分组小标题按序出现（客户端组由内嵌的
    // McpClientSettings 渲染）。
    expect(
      screen.getByTestId("mcp-settings").querySelector(".settings-pane-title")?.textContent,
    ).toBe("MCP");
    expect(groupTitles("mcp-settings")).toEqual(["MCP 服务", "主机授权", "外部 MCP 服务器"]);
    const serverGroup = screen.getByTestId("mcp-server-group");
    expect(serverGroup.contains(screen.getByTestId("mcp-enabled-row"))).toBe(true);
    expect(serverGroup.contains(screen.getByTestId("mcp-listening"))).toBe(true);
    expect(serverGroup.contains(screen.getByTestId("mcp-approval-timeout-row"))).toBe(true);
    expect(serverGroup.contains(screen.getByTestId("mcp-toggle-snippet"))).toBe(true);
    const grantsGroup = screen.getByTestId("mcp-grants-group");
    expect(grantsGroup.contains(screen.getByTestId("mcp-grant-1"))).toBe(true);
    expect(grantsGroup.contains(screen.getByTestId("mcp-add-row"))).toBe(true);
    // 组说明（execNote）在小标题下、卡片外。
    expect(grantsGroup.querySelector(".settings-group-desc")?.textContent).toContain("锁定 vault");
  });

  it("监听状态行：停止时无色调；监听中 = ok 色调 + 「监听中 · <socket>」，路径并入状态行", async () => {
    seedInvoke();
    renderSettings();
    const statusOff = (await screen.findByTestId("mcp-listening")).querySelector(".settings-status");
    expect(statusOff?.getAttribute("data-tone")).toBe(null);
    expect(statusOff?.textContent).toBe("已停止");
    // 启用后（mock 的 setEnabled 会带 socket 路径回读）状态行翻成监听中，
    // socket 路径以内联 code 呈现在同一行，不再单独渲染。
    fireEvent.click(screen.getByTestId("mcp-enabled-toggle"));
    await waitFor(() => {
      const row = screen.getByTestId("mcp-listening");
      const st = row.querySelector(".settings-status");
      expect(st?.getAttribute("data-tone")).toBe("ok");
      expect(st?.textContent).toContain("监听中");
      expect(st?.textContent).toContain("·");
      expect(st?.querySelector("code")?.textContent).toContain("mcp.sock");
    });
  });

  it("接入配置行：btn 档位 + aria-expanded 展开收起；代码块与复制钮落在 MCP 服务组卡片内", async () => {
    seedInvoke({ status: STATUS_ON });
    renderSettings();
    const btn = await screen.findByTestId("mcp-toggle-snippet");
    expect(btn.className).toBe("btn");
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    expect(btn.textContent).toBe("显示配置");
    expect(screen.queryByTestId("mcp-snippet")).toBeNull();
    fireEvent.click(btn);
    expect(screen.getByTestId("mcp-toggle-snippet").getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("mcp-toggle-snippet").textContent).toBe("收起配置");
    const snippet = screen.getByTestId("mcp-snippet");
    expect(screen.getByTestId("mcp-server-group").contains(snippet)).toBe(true);
    expect(snippet.querySelector(".mcp-snippet-pre code")?.textContent).toContain("mcpServers");
    expect(snippet.contains(screen.getByTestId("mcp-copy-snippet"))).toBe(true);
    fireEvent.click(screen.getByTestId("mcp-toggle-snippet"));
    expect(screen.queryByTestId("mcp-snippet")).toBeNull();
  });

  it("授权条目：名称 / 三个勾选（列表·执行·逐次审批）/ 白名单输入框 / ghost danger 删除，说明占满整行", async () => {
    seedInvoke({ status: STATUS_ON, grants: GRANTS });
    renderSettings();
    const item = await screen.findByTestId("mcp-grant-1");
    expect(item.classList.contains("settings-item")).toBe(true);
    expect(item.classList.contains("wide-meta")).toBe(true);
    expect(item.querySelector(".settings-item-name")?.textContent).toBe("web-1");
    // 三个勾选沿用既有键与文字标签，且都落在条目的说明行（meta）里。
    const list = screen.getByTestId("mcp-can-list-1") as HTMLInputElement;
    const exec = screen.getByTestId("mcp-can-exec-1") as HTMLInputElement;
    const approval = screen.getByTestId("mcp-approval-1") as HTMLInputElement;
    const meta = item.querySelector(".settings-item-meta");
    expect(list.closest("label")?.textContent).toContain("列表");
    expect(exec.closest("label")?.textContent).toContain("执行");
    expect(approval.closest("label")?.textContent).toContain("逐次审批");
    expect(meta?.contains(list)).toBe(true);
    expect(meta?.contains(exec)).toBe(true);
    expect(meta?.contains(approval)).toBe(true);
    // read_paths 输入框：占位符与现值不变，也在说明行里。
    const input = screen.getByTestId("mcp-read-paths-1") as HTMLInputElement;
    expect(meta?.contains(input)).toBe(true);
    expect(input.placeholder).toBe("read_file 目录白名单，逗号分隔（留空 = 拒绝）");
    expect(input.value).toBe("/tmp");
    // 删除按钮：条目操作区的 ghost 小钮 + danger。
    const del = screen.getByTestId("mcp-grant-delete-1");
    expect(meta?.contains(del)).toBe(false);
    expect(item.querySelector(".settings-item-actions")?.contains(del)).toBe(true);
    expect(del.className).toBe("btn btn-ghost btn-sm danger");
    expect(del.textContent).toBe("删除");
  });

  it("没有授权时：主机授权卡片里是空态提示，加授权行给出主机下拉", async () => {
    seedInvoke({ status: STATUS_ON });
    renderSettings();
    const empty = await screen.findByTestId("mcp-no-grants");
    expect(empty.closest(".settings-empty")).toBeTruthy();
    expect(screen.getByTestId("mcp-grants-group").contains(empty)).toBe(true);
    // 有可授权主机时「授权主机」行在卡片末尾，选择框占位选项不变。
    const addRow = screen.getByTestId("mcp-add-row");
    expect(screen.getByTestId("mcp-grants-group").contains(addRow)).toBe(true);
    const select = screen.getByTestId("mcp-add-select") as HTMLSelectElement;
    expect(select.options[0]?.textContent).toBe("选择主机…");
  });
});
