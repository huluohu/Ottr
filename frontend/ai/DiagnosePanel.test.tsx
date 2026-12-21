// DiagnosePanel 组件测试（T13；2026-10-19 方案 A 会话作用域）：流式渲染、
// 代码块插终端三档确认状态机、错误面（noProvider/noKey → 去设置）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import i18n from "../i18n";
import { useAiStore, type AiRequest, type DiagnoseRequest, type SessionAiState } from "./aiStore";
import { DiagnosePanel, extractCodeBlocks } from "./DiagnosePanel";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

afterEach(() => cleanup());
beforeEach(async () => {
  await i18n.changeLanguage("zh-CN"); // 断言面向 zh 词典键
});

const REQ: DiagnoseRequest = {
  kind: "diagnose",
  sessionId: "tab-1",
  rustId: "pty-9",
  hostId: 1,
  hostName: "web-01",
  exitCode: 1,
  command: "$ df -h",
};

/** 方案 A：面板状态在 sessions["tab-1"] 切片下；req=null = 无切片。 */
function reset(req: AiRequest | null, patch: Partial<SessionAiState> = {}) {
  const slice: SessionAiState = {
    request: req,
    status: req ? "running" : "idle",
    answer: "",
    errorKind: null,
    error: null,
    redactions: [],
    settingsUsed: null,
    seen: false,
    usage: null,
    modelUsed: null,
    elapsedMs: null,
        conversationId: "",
    target: null,
    scope: null,
    runId: null,
    draft: "",
    conversationReadonly: false,
    messages: [],
    ...patch,
  };
  useAiStore.setState({ sessions: req ? { "tab-1": slice } : {} });
}

beforeEach(() => {
  reset(null);
});

describe("extractCodeBlocks", () => {
  it("提取围栏代码块；未闭合尾部（流式中）也产出", () => {
    const blocks = extractCodeBlocks("原因 X\n```bash\ndf -h\n```\n说明\n```sh\ncd /var");
    expect(blocks.map((b) => b.code)).toEqual(["df -h", "cd /var"]);
  });
  it("空围栏不产出", () => {
    expect(extractCodeBlocks("```\n```")).toEqual([]);
  });
});

describe("面板渲染", () => {
  it("诊断请求头：exit 徽标 + 命令 + 思考中", () => {
    reset(REQ, { status: "running", answer: "" });
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    expect(screen.getByTestId("ai-exit-code").textContent).toContain("1");
    expect(screen.getByTestId("ai-request-cmd").textContent).toContain("df -h");
    expect(screen.getByTestId("ai-thinking")).toBeTruthy();
    expect(screen.getByTestId("ai-stop")).toBeTruthy();
    // 复制钮（2026-11-28 用户反馈）：命令卡右上浮动复制
    expect(screen.getByTestId("ai-request-copy")).toBeTruthy();
  });

  it("脱敏计数展示", () => {
    reset(REQ, {
      status: "done",
      answer: "ok",
      redactions: [
        { name: "ipv4", count: 2 },
        { name: "password", count: 1 },
      ],
    });
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    expect(screen.getByTestId("ai-redactions").textContent).toContain("3");
  });

  it("流式答案渲染文本 + 代码块（插终端按钮在位）", async () => {
    reset(REQ, { status: "done", answer: "原因是磁盘满。\n```bash\ndf -h\n```" });
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    // 散文部分走 markdown 渲染器（懒加载 chunk，2026-11-20 性能审计 P2）
    // → 文本异步到达，需等待；代码块不走 markdown（同步渲染）。
    await waitFor(
      () => expect(screen.getByTestId("ai-answer").textContent).toContain("原因是磁盘满。"),
      { timeout: 5000 },
    );
    expect(screen.getByTestId("ai-code-text").textContent).toBe("df -h");
    expect(screen.getByTestId("ai-insert")).toBeTruthy();
    // 复制钮（2026-11-28 用户反馈）：代码块头部复制 icon
    expect(screen.getByTestId("ai-code-copy")).toBeTruthy();
  });

  it("abort 态显示已取消；无请求返回 null", () => {
    reset(null);
    const first = render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    expect(first.container.firstChild).toBeNull();
    first.unmount();
    reset(REQ, { status: "aborted" });
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    expect(screen.getByText("已取消")).toBeTruthy();
  });

  it("noProvider 错误面：去设置按钮回调", () => {
    reset(REQ, { status: "error", errorKind: "noProvider" });
    const onOpenSettings = vi.fn();
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={onOpenSettings} />);
    fireEvent.click(screen.getByTestId("ai-open-settings"));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  // markSeen 时序（真机验收 2026-10-19 抓到的漏标记）：组件先于失败挂载
  // （内部渲染 null），request 从无到有时 effect 必须重跑——否则页签「待看」
  // 徽标在面板已可见时仍常驻。
  it("request 后到（面板先挂载为 null）也触发 markSeen", async () => {
    reset(null); // 无切片：组件挂载渲染 null
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    expect(useAiStore.getState().sessions["tab-1"]).toBeUndefined();
    reset(REQ, { status: "done" }); // 失败发生：切片出现
    await vi.waitFor(() => {
      expect(useAiStore.getState().sessions["tab-1"]?.seen).toBe(true);
    });
  });

  it("request 错误面：端点消息 + 重试", () => {
    reset(REQ, { status: "error", errorKind: "request", error: "HTTP 401: bad key" });
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    expect(screen.getByTestId("ai-error-message").textContent).toContain("HTTP 401");
    expect(screen.getByTestId("ai-retry")).toBeTruthy();
  });

  // 2026-11-12 用户报障「消息显示逻辑一会上面一会下面」的回归：活的指示
  // （停止 / 思考中 / 已中止 / 错误）此前钉在面板顶部，而对话在下面的滚动
  // 区——模型一开始输出，指示就从顶部跳到底部。规则钉死：**对话流 <
  // 活的状态 < 输入区**，顶部只留静态上下文（失败命令卡片、脱敏计数）。
  describe("活的状态的位置（2026-11-12 回归）", () => {
    const follows = (a: Element, b: Element) =>
      (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

    it("运行中：停止与思考中排在对话流之后、输入区之前", () => {
      reset(REQ, { status: "running", answer: "" });
      render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
      const thread = screen.getByTestId("ai-thread");
      const stop = screen.getByTestId("ai-stop");
      const thinking = screen.getByTestId("ai-thinking");
      const modeRow = screen.getByTestId("ai-input-mode-row");
      expect(follows(thread, stop)).toBe(true);
      expect(follows(thread, thinking)).toBe(true);
      expect(follows(stop, modeRow)).toBe(true);
    });

    it("出错：错误面排在对话流之后（不再钉在面板顶部），且不留空状态行", () => {
      reset(REQ, { status: "error", errorKind: "request", error: "HTTP 401" });
      render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
      expect(follows(screen.getByTestId("ai-thread"), screen.getByTestId("ai-error"))).toBe(
        true,
      );
      // review 2026-11-12 自查②：错误态下活的状态行（停止/思考中/已中止）
      // 没有内容可放——空渲染会在错误卡下面留约 28px 死空白。
      expect(document.querySelector(".ai-live-row")).toBeNull();
    });

    it("已中止：提示排在对话流之后", () => {
      reset(REQ, { status: "aborted" });
      render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
      expect(follows(screen.getByTestId("ai-thread"), screen.getByTestId("ai-aborted"))).toBe(
        true,
      );
    });

    it("脱敏计数留在顶部（它是本次请求的事实，不是「正在发生的事」）", () => {
      reset(REQ, {
        status: "done",
        answer: "ok",
        redactions: [{ name: "ipv4", count: 2 }],
      });
      render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
      expect(follows(screen.getByTestId("ai-redactions"), screen.getByTestId("ai-thread"))).toBe(
        true,
      );
    });

    // 用户提问补的缺口（2026-11-12）：往上翻看历史后没有「回到最新」的入口。
    it("往上翻后出现「回到最新」，点它回到底部并恢复跟随", () => {
      reset(REQ, { status: "running", answer: "" });
      render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
      const thread = screen.getByTestId("ai-thread");
      // jsdom 无布局引擎：造一个「内容比可视区高、且已上翻」的状态。
      let scrollTopValue = 0;
      Object.defineProperty(thread, "scrollHeight", {
        value: 1000,
        configurable: true,
      });
      Object.defineProperty(thread, "clientHeight", { value: 300, configurable: true });
      Object.defineProperty(thread, "scrollTop", {
        configurable: true,
        get: () => scrollTopValue,
        set: (v: number) => {
          scrollTopValue = v;
        },
      });
      scrollTopValue = 0; // 停在最上面 = 用户往回翻了
      fireEvent.scroll(thread);
      const btn = screen.getByTestId("ai-jump-latest");
      expect(btn).toBeTruthy();
      fireEvent.click(btn);
      expect(scrollTopValue).toBe(1000); // 一键回到底部
      expect(screen.queryByTestId("ai-jump-latest")).toBeNull(); // 到底后按钮收起
    });

    it("本来就在底部时不显示「回到最新」（不添多余按钮）", () => {
      reset(REQ, { status: "running", answer: "" });
      render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
      const thread = screen.getByTestId("ai-thread");
      Object.defineProperty(thread, "scrollHeight", { value: 1000, configurable: true });
      Object.defineProperty(thread, "clientHeight", { value: 300, configurable: true });
      Object.defineProperty(thread, "scrollTop", {
        configurable: true,
        get: () => 700,
        set: () => {},
      });
      fireEvent.scroll(thread);
      expect(screen.queryByTestId("ai-jump-latest")).toBeNull();
    });
  });
});

describe("输入框自动聚焦（2026-11-03 真机验收 / 2026-12-03 诊断不抢焦点）", () => {
  it("主动打开「问 Ottr」面板后焦点落进输入框（否则第一句话会打进终端并被执行）", async () => {
    reset(
      {
        kind: "ask",
        sessionId: "tab-1",
        rustId: "pty-9",
        hostId: 1,
        hostName: "web-01",
      },
      { status: "idle" },
    );
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    const input = screen.getByTestId("ai-followup-input");
    // rAF 连帧重试 → 推进几帧让 focus 生效
    for (let i = 0; i < 12; i++) {
      await act(async () => {
        await new Promise((r) => requestAnimationFrame(() => r(null)));
      });
      if (document.activeElement === input) break;
    }
    expect(document.activeElement).toBe(input);
  });

  it("终端命令错误自动触发诊断时：不把光标抢进 AI 输入框（焦点留在原处）", async () => {
    const termTextarea = document.createElement("textarea");
    document.body.appendChild(termTextarea);
    termTextarea.focus();
    try {
      reset(REQ, { status: "running" });
      render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
      const input = screen.getByTestId("ai-followup-input");
      for (let i = 0; i < 12; i++) {
        await act(async () => {
          await new Promise((r) => requestAnimationFrame(() => r(null)));
        });
      }
      expect(document.activeElement).toBe(termTextarea);
      expect(document.activeElement).not.toBe(input);
    } finally {
      termTextarea.remove();
    }
  });

  // 2026-11-13 用户报障「AI 回复完以后，输入框怎么无法输入」：禁用原因必须
  // 说清。2026-12-02 起（用户反馈「对话栏底部哪来的设置」）：独立提示行+按钮
  // 撤掉，原因直接写进输入框占位符。
  it("有待确认项时：输入禁用 + 禁用原因写进占位符（无独立提示行/按钮）", () => {
    reset(REQ, {
      status: "idle",
      pendingToolCalls: [
        { id: "c1", serverId: "s1", serverName: "s", tool: "t", args: "{}", runId: "r1" },
      ],
    });
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    const input = screen.getByTestId("ai-followup-input") as HTMLTextAreaElement;
    expect(input.disabled).toBe(true);
    expect(input.placeholder).toContain("待你确认");
    expect(screen.queryByTestId("ai-followup-blocked-hint")).toBeNull();
    expect(screen.queryByTestId("ai-followup-goto-pending")).toBeNull();
  });

  it("没有待处置项时：不显示禁用原因提示（不添多余提示）", () => {
    reset(REQ, { status: "done", answer: "好" });
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    expect((screen.getByTestId("ai-followup-input") as HTMLTextAreaElement).disabled).toBe(false);
    expect(screen.queryByTestId("ai-followup-blocked-hint")).toBeNull();
  });

  it("有工具调用待确认时输入禁用 → 不抢焦点（抢走会打断处置流程）", async () => {
    reset(REQ, {
      status: "idle",
      pendingToolCalls: [
        { id: "c1", serverId: "s1", serverName: "s", tool: "t", args: "{}", runId: "r1" },
      ],
    });
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    const input = screen.getByTestId("ai-followup-input") as HTMLTextAreaElement;
    expect(input.disabled).toBe(true);
    for (let i = 0; i < 12; i++) {
      await act(async () => {
        await new Promise((r) => requestAnimationFrame(() => r(null)));
      });
    }
    expect(document.activeElement).not.toBe(input);
  });
});

// 2026-11-13 用户报障「这对话也区分不出来用户提问和 AI 回复」：工具调用气泡
// 此前与用户提问**同款填充样式** → 读起来像「用户说了这句话」。三类角色
// 必须各有各的样子：用户＝填充气泡、AI＝纯文本正文、工具调用＝虚线小签。
describe("对话流三类角色的可辨识性（2026-11-13）", () => {
  it("工具调用气泡走独立样式，不与用户提问同款", () => {
    reset(REQ, {
      status: "done",
      answer: "好",
      messages: [
        // 首轮 user 轮在 diagnose 请求里是「诊断上下文」不进气泡流（见组件注释），
        // 所以这里让工具轮打头，用户提问放第二轮。
        {
          role: "tool",
          content: "执行结果：ok",
          toolCallId: "c1",
          toolName: "ottr_exec_command",
        },
        { role: "user", content: "检查磁盘垃圾文件" },
        { role: "assistant", content: "我先看看。" },
      ],
    });
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    const tool = screen.getByTestId("ai-msg-tool-call");
    expect(tool.className).toContain("ai-bubble-tool");
    // 用户气泡仍是自己那套（不与工具调用混淆）
    const user = screen.getByTestId("ai-msg-user");
    expect(user.className).toContain("ai-bubble-user");
    expect(user.className).not.toContain("ai-bubble-tool");
  });
});

describe("输入区切换大模型（2026-12-03 用户需求）", () => {
  it("在执行方式下拉旁列出全部已启用模型（隐藏禁用项），同名模型附 provider 消歧，切换走 setProvider", () => {
    const setProviderSpy = vi.fn();
    useAiStore.setState({ setProvider: setProviderSpy });
    reset(REQ, {
      status: "done",
      providerId: "p2",
      settingsUsed: {
        enabled: true,
        summaryEnabled: true,
        maxTokens: 1024,
        redaction: { hostname: true, custom: [] },
        execTimeoutSecs: 30,
        autoMaxSteps: 10,
        autoMaxDurationSecs: 300,
      compactionEnabled: true,
        providers: [
          { id: "p1", name: "智谱", kind: "openai-compatible", baseURL: "https://z/v1", model: "glm-5.3-flash" },
          { id: "p2", name: "DeepSeek", kind: "openai-compatible", baseURL: "https://d/v1", model: "deepseek-chat" },
          { id: "p3", name: "备用智谱", kind: "openai-compatible", baseURL: "https://z2/v1", model: "glm-5.3-flash" },
          { id: "p4", name: "已禁用", kind: "openai-compatible", baseURL: "https://off/v1", model: "off-model", enabled: false },
        ],
      },
    });
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    const select = screen.getByTestId("ai-model-switch") as HTMLSelectElement;
    expect(select.closest(".ai-input-mode-row")).not.toBeNull();
    expect(select.value).toBe("p2");
    const opts = Array.from(select.querySelectorAll("option"));
    expect(opts.map((o) => o.value)).toEqual(["p1", "p2", "p3"]);
    expect(opts.map((o) => o.textContent)).toEqual([
      "glm-5.3-flash (智谱)",
      "deepseek-chat",
      "glm-5.3-flash (备用智谱)",
    ]);
    fireEvent.change(select, { target: { value: "p1" } });
    expect(setProviderSpy).toHaveBeenCalledWith("tab-1", "p1");
  });

  it("没有已启用 provider 时不渲染空下拉", () => {
    reset(REQ, { status: "idle", settingsUsed: null });
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    expect(screen.queryByTestId("ai-model-switch")).toBeNull();
  });
});

describe("插终端三档确认状态机", () => {
  const inserter = vi.fn().mockResolvedValue(undefined);

  beforeEach(() => {
    inserter.mockClear();
  });

  it("green：一键直插（rustId 在位）", async () => {
    reset(REQ, { status: "done", answer: "```bash\ndf -h\n```" });
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} inserter={inserter} />);
    fireEvent.click(screen.getByTestId("ai-insert"));
    await vi.waitFor(() => {
      expect(inserter).toHaveBeenCalledWith("pty-9", "df -h");
      expect(screen.getByTestId("ai-insert").getAttribute("data-stage")).toBe("inserted");
    });
  });

  it("yellow：第一击确认文案，第二击才插", async () => {
    reset(REQ, { status: "done", answer: "```bash\nsudo systemctl restart nginx\n```" });
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} inserter={inserter} />);
    const btn = screen.getByTestId("ai-insert");
    fireEvent.click(btn);
    expect(inserter).not.toHaveBeenCalled();
    expect(btn.getAttribute("data-stage")).toBe("confirm");
    fireEvent.click(btn);
    await vi.waitFor(() => {
      expect(inserter).toHaveBeenCalledWith("pty-9", "sudo systemctl restart nginx");
    });
  });

  it("red：两击（armed 红字）才插", async () => {
    reset(REQ, { status: "done", answer: "```bash\nrm -rf /var\n```" });
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} inserter={inserter} />);
    const btn = screen.getByTestId("ai-insert");
    fireEvent.click(btn);
    expect(inserter).not.toHaveBeenCalled();
    expect(btn.getAttribute("data-stage")).toBe("armed");
    fireEvent.click(btn);
    await vi.waitFor(() => {
      expect(inserter).toHaveBeenCalledWith("pty-9", "rm -rf /var");
    });
  });

  it("rustId 为空（未连接）：按钮禁用", () => {
    reset({ ...REQ, rustId: null }, { status: "done", answer: "```bash\ndf -h\n```" });
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} inserter={inserter} />);
    expect((screen.getByTestId("ai-insert") as HTMLButtonElement).disabled).toBe(true);
  });

  it("危险等级徽标随命令分档", () => {
    reset(REQ, { status: "done", answer: "```bash\nrm -rf /\n```" });
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} inserter={inserter} />);
    expect(screen.getByTestId("ai-code-level").textContent).toBe("危险");
  });
});

it.each(["\n", "\r\n", "\r", "\t", "\x1b", "\x7f"])("diagnosis refuses embedded control %j", (separator) => {
  const inserter = vi.fn();
  reset(REQ, { status: "done", answer: `\`\`\`bash\necho one${separator}echo two\n\`\`\`` });
  render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} inserter={inserter} />);
  expect((screen.getByTestId("ai-insert") as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByTestId("ai-insert"));
  expect(inserter).not.toHaveBeenCalled();
});

it("does not insert a partial streamed diagnosis", () => {
  reset(REQ, { status: "running", answer: "```bash\nsudo reboot" });
  render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
  expect((screen.getByTestId("ai-insert") as HTMLButtonElement).disabled).toBe(true);
});

it("CRLF fenced single-line commands remain usable without sending Enter", async () => {
  const inserter = vi.fn().mockResolvedValue(undefined);
  const answer = "```sh\r\necho ok\r\n```";
  expect(extractCodeBlocks(answer)).toEqual([{ code: "echo ok" }]);
  reset(REQ, { status: "done", answer });
  render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} inserter={inserter} />);
  fireEvent.click(screen.getByTestId("ai-insert"));
  await vi.waitFor(() => expect(inserter).toHaveBeenCalledWith("pty-9", "echo ok"));
});
