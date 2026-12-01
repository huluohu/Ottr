// Ask Ottr 执行模式（第二步：Manual 档）面板层测试：
//   * manual 档：计划步骤渲染成**待确认卡**（命令原文 + 危险徽章 + 状态点 +
//     执行/拒绝两钮）；plan 档：同一条步骤只是清单，**没有执行钮**；
//   * 执行中：钮置灰 + 状态 executing；已执行/已拒绝：不再给入口；
//   * 点「执行」/「拒绝」分别走 resolvePlanStep(true/false)；
//   * 执行结果就地展示（退出码 + 输出）；
//   * 模式切换 plan ↔ manual：步骤不丢（只是形态变）。
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import i18n from "../i18n";
import { useAiStore, type AskRequest, type SessionAiState } from "./aiStore";
import { DiagnosePanel } from "./DiagnosePanel";

const REQ: AskRequest = {
  kind: "ask",
  sessionId: "pane-a",
  rustId: "pty-a",
  hostId: 7,
  hostName: "web-01",
};

/** 播种会话切片（模式 + 计划清单相关字段）。 */
function seed(over: Partial<SessionAiState> = {}): void {
  const slice: SessionAiState = {
    request: REQ,
    status: "awaiting_tool_approval",
    answer: "",
    errorKind: null,
    error: null,
    redactions: [],
    settingsUsed: null,
    seen: false,
    usage: null,
    modelUsed: null,
    elapsedMs: null,
    messages: [],
    pendingToolCalls: [],
    toolRounds: 0,
    runningToolCallId: null,
    conversationId: "conv-1",
    target: null,
    scope: null,
    runId: null,
    draft: "",
    conversationReadonly: false,
    mode: "manual",
    plan: [],
    ...over,
  };
  useAiStore.setState({ sessions: { "pane-a": slice } });
}

/** 一条待确认的计划步骤（manual 档登记面）。 */
const PENDING_STEP = {
  id: "step-1",
  command: "rm -rf /tmp/build",
  danger: "red" as const,
  status: "planned" as const,
  scopeId: "scope-pane-a",
  actionId: "run-1:exec:call_1",
  toolCallIds: ["call_1"],
};

beforeEach(async () => {
  await i18n.changeLanguage("zh-CN");
  useAiStore.setState({ sessions: {} });
});

afterEach(() => {
  cleanup();
  useAiStore.setState({ sessions: {} });
});

describe("manual 档：内联待确认卡", () => {
  it("渲染命令原文 + 危险徽章 + 状态点 + 执行/拒绝两钮（无独立底部大盒子）", () => {
    seed({ plan: [PENDING_STEP] });
    render(<DiagnosePanel sessionId="pane-a" onOpenSettings={() => {}} />);
    expect(screen.queryByTestId("ai-plan")).toBeNull();
    expect(screen.getByTestId("ai-plan-step-step-1")).toBeTruthy();
    expect(screen.getByTestId("ai-plan-cmd-step-1").textContent).toBe("rm -rf /tmp/build");
    expect(screen.getByTestId("ai-plan-level-step-1").textContent).toBe("危险");
    expect(screen.getByTestId("ai-plan-dot-step-1").getAttribute("data-status")).toBe("planned");
    expect(screen.getByTestId("ai-plan-status-step-1").textContent).toBe("待执行");
    // 两钮：执行（主钮）/ 拒绝（次钮）
    const run = screen.getByTestId("ai-plan-run-step-1") as HTMLButtonElement;
    const reject = screen.getByTestId("ai-plan-reject-step-1") as HTMLButtonElement;
    expect(run.textContent).toBe("执行");
    expect(reject.textContent).toBe("拒绝");
    expect(run.disabled).toBe(false);
    expect(reject.disabled).toBe(false);
  });

  it("状态点对读屏隐藏（装饰元素），命令与状态有文本", () => {
    seed({ plan: [PENDING_STEP] });
    render(<DiagnosePanel sessionId="pane-a" onOpenSettings={() => {}} />);
    expect(screen.getByTestId("ai-plan-dot-step-1").getAttribute("aria-hidden")).toBe("true");
    expect(screen.getByTestId("ai-plan-status-step-1").textContent).not.toBe("");
  });

  it("点「执行」→ resolvePlanStep(sessionId, stepId, true)；点「拒绝」→ false", () => {
    const resolveSpy = vi.fn().mockResolvedValue(undefined);
    useAiStore.setState({ resolvePlanStep: resolveSpy });
    seed({ plan: [PENDING_STEP] });
    render(<DiagnosePanel sessionId="pane-a" onOpenSettings={() => {}} />);
    fireEvent.click(screen.getByTestId("ai-plan-run-step-1"));
    expect(resolveSpy).toHaveBeenCalledWith("pane-a", "step-1", true);
    fireEvent.click(screen.getByTestId("ai-plan-reject-step-1"));
    expect(resolveSpy).toHaveBeenCalledWith("pane-a", "step-1", false);
  });

  it("执行中：钮置灰 + 状态 executing + 钮文案变「执行中…」", () => {
    seed({ plan: [{ ...PENDING_STEP, status: "executing" }] });
    render(<DiagnosePanel sessionId="pane-a" onOpenSettings={() => {}} />);
    const run = screen.getByTestId("ai-plan-run-step-1") as HTMLButtonElement;
    expect(run.disabled).toBe(true);
    expect(run.textContent).toContain("执行中");
    expect((screen.getByTestId("ai-plan-reject-step-1") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("ai-plan-status-step-1").textContent).toBe("执行中");
    expect(screen.getByTestId("ai-plan-dot-step-1").getAttribute("data-status")).toBe("executing");
  });

  it("已执行 / 已拒绝：不再给执行入口（不可重复执行）", () => {
    seed({ plan: [{ ...PENDING_STEP, status: "done" }] });
    const { unmount } = render(<DiagnosePanel sessionId="pane-a" onOpenSettings={() => {}} />);
    expect(screen.queryByTestId("ai-plan-run-step-1")).toBeNull();
    expect(screen.getByTestId("ai-plan-status-step-1").textContent).toBe("已完成");
    unmount();
    seed({ plan: [{ ...PENDING_STEP, status: "rejected" }] });
    render(<DiagnosePanel sessionId="pane-a" onOpenSettings={() => {}} />);
    expect(screen.queryByTestId("ai-plan-run-step-1")).toBeNull();
    expect(screen.getByTestId("ai-plan-status-step-1").textContent).toBe("已拒绝");
  });

  it("执行成功默认收起成紧凑一行（显示退出码），点击展开看输出", () => {
    seed({
      plan: [
        {
          ...PENDING_STEP,
          status: "done",
          result: { exitCode: 0, stdout: "removed 12 items", stderr: "", truncated: false },
        },
      ],
    });
    render(<DiagnosePanel sessionId="pane-a" onOpenSettings={() => {}} />);
    // 默认收起：头部摘要显示退出码，详细输出暂不展开
    expect(screen.getByTestId("ai-plan-exit-summary-step-1").textContent).toContain("退出码 0");
    expect(screen.queryByTestId("ai-plan-result-step-1")).toBeNull();
    const toggle = screen.getByTestId("ai-plan-toggle-step-1");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    // 点击展开 → 就地展示完整输出（role=status）
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("ai-plan-result-step-1").textContent).toContain("退出码 0");
    expect(screen.getByTestId("ai-plan-output-step-1").textContent).toContain("removed 12 items");
    expect(screen.getByTestId("ai-plan-result-step-1").getAttribute("role")).toBe("status");
  });

  it("超时结果单独标出「超时」（不靠「退出码 -」让人猜）", () => {
    // 真机取证发现（2026-11-04）：超时与「服务端没回退出码」在退出码上
    // 都是「-」——用户分不出「命令被中止」与「跑完了没退出码」。
    seed({
      plan: [
        {
          ...PENDING_STEP,
          status: "failed",
          result: {
            exitCode: null,
            stdout: "partial",
            stderr: "",
            truncated: false,
            timedOut: true,
          },
        },
      ],
    });
    render(<DiagnosePanel sessionId="pane-a" onOpenSettings={() => {}} />);
    expect(screen.getByTestId("ai-plan-timeout-step-1").textContent).toContain("超时");
  });

  it("失败结果展示错误原因", () => {
    seed({
      plan: [
        {
          ...PENDING_STEP,
          status: "failed",
          result: { exitCode: null, stdout: "", stderr: "", truncated: false, error: "scope revoked" },
        },
      ],
    });
    render(<DiagnosePanel sessionId="pane-a" onOpenSettings={() => {}} />);
    expect(screen.getByTestId("ai-plan-status-step-1").textContent).toBe("失败");
    expect(screen.getByTestId("ai-plan-error-step-1").textContent).toContain("scope revoked");
  });
});

describe("auto 档：降级下来的步骤按待确认卡呈现（第三步）", () => {
  /** 自动档把非白名单命令降级成逐条确认——登记为**手动档**步骤。 */
  const DOWNGRADED_STEP = {
    ...PENDING_STEP,
    id: "step-9",
    command: "rm /tmp/x",
    danger: "green" as const,
    registeredMode: "manual" as const,
  };

  it("自动档下：降级步骤**有**执行/拒绝钮（不给钮 = 降级成了死路）", () => {
    seed({ mode: "auto", plan: [DOWNGRADED_STEP] });
    render(<DiagnosePanel sessionId="pane-a" onOpenSettings={() => {}} />);
    expect(screen.getByTestId("ai-plan-run-step-9")).toBeTruthy();
    expect(screen.getByTestId("ai-plan-reject-step-9")).toBeTruthy();
    expect(screen.getByTestId("ai-plan-step-step-9").getAttribute("data-awaiting")).toBe("true");
  });

  it("切回规划档：降级步骤不挂执行钮（规划档不提供执行入口）", () => {
    seed({ mode: "plan", plan: [DOWNGRADED_STEP] });
    render(<DiagnosePanel sessionId="pane-a" onOpenSettings={() => {}} />);
    expect(screen.queryByTestId("ai-plan-run-step-9")).toBeNull();
    expect(screen.queryByTestId("ai-plan-reject-step-9")).toBeNull();
  });

  it("自动档下：规划档登记的步骤**不**给执行钮（自动档的放行只走后端判定）", () => {
    seed({
      mode: "auto",
      plan: [{ ...PENDING_STEP, registeredMode: "plan" as const }],
    });
    render(<DiagnosePanel sessionId="pane-a" onOpenSettings={() => {}} />);
    expect(screen.queryByTestId("ai-plan-run-step-1")).toBeNull();
  });

  it("已自动执行的步骤标「已完成」并默认收起，点击可展开查看输出", () => {
    seed({
      mode: "auto",
      plan: [
        {
          ...PENDING_STEP,
          status: "done" as const,
          registeredMode: "manual" as const,
          result: { exitCode: 0, stdout: "total 8", stderr: "", truncated: false },
        },
      ],
    });
    render(<DiagnosePanel sessionId="pane-a" onOpenSettings={() => {}} />);
    expect(screen.getByTestId("ai-plan-status-step-1").textContent).toContain("已完成");
    expect(screen.getByTestId("ai-plan-exit-summary-step-1").textContent).toContain("退出码 0");
    expect(screen.queryByTestId("ai-plan-output-step-1")).toBeNull();
    fireEvent.click(screen.getByTestId("ai-plan-toggle-step-1"));
    expect(screen.getByTestId("ai-plan-result-step-1").textContent).toContain("退出码 0");
    expect(screen.getByTestId("ai-plan-output-step-1").textContent).toContain("total 8");
    // 已跑过的步骤不再给执行入口
    expect(screen.queryByTestId("ai-plan-run-step-1")).toBeNull();
  });
});

describe("单一时间线内联布局（2026-12-01 用户反馈：不再上下分层）", () => {
  it("多轮对话中命令卡按真实发起轮次穿插在对话流里，不堆到最底部", async () => {
    seed({
      status: "awaiting_tool_approval",
      messages: [
        { role: "user", content: "重启 sidecar 容器" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "tc-1", name: "ottr_exec_command", arguments: '{"command":"docker compose up -d"}' }],
        },
        {
          role: "tool",
          content: "执行结果：ok\n退出码：0\nstdout:\nStarted",
          toolCallId: "tc-1",
          toolName: "ottr_exec_command",
        },
        { role: "assistant", content: "重启完成！容器已按新 tag 重建。" },
        { role: "user", content: "再看一下最近 50 行日志" },
        {
          role: "assistant",
          content: "我来拉一下容器日志：",
          toolCalls: [{ id: "tc-2", name: "ottr_exec_command", arguments: '{"command":"docker logs --tail 50 fgc-sidecar"}' }],
        },
      ],
      plan: [
        {
          id: "step-1",
          command: "docker compose up -d",
          danger: "yellow",
          status: "done",
          originToolCallIds: ["tc-1"],
          anchorTurnIndex: 1,
          result: { exitCode: 0, stdout: "Started", stderr: "", truncated: false },
        },
        {
          id: "step-2",
          command: "docker logs --tail 50 fgc-sidecar",
          danger: "green",
          status: "planned",
          toolCallIds: ["tc-2"],
          originToolCallIds: ["tc-2"],
          anchorTurnIndex: 5,
        },
      ],
    });

    render(<DiagnosePanel sessionId="pane-a" onOpenSettings={() => {}} />);

    // 1. 不存在底部独立的 .ai-plan 盒子
    expect(screen.queryByTestId("ai-plan")).toBeNull();
    // 2. 已被执行卡承载的 ottr_exec_command tool 轮不再重复输出原始工具气泡
    expect(screen.queryByTestId("ai-msg-tool-call")).toBeNull();
    // 3. 仅有工具调用且正文为空的助手轮不占空白气泡（只剩「重启完成」与「我来拉一下容器日志」两条）
    const assistantBubbles = screen.getAllByTestId("ai-msg-assistant");
    expect(assistantBubbles).toHaveLength(2);
    // Markdown 渲染器懒加载（2026-11-20 性能审计）：等待正文 chunk 落位后再核对文案
    await vi.waitFor(() => {
      expect(assistantBubbles[0].textContent).toContain("重启完成");
      expect(assistantBubbles[1].textContent).toContain("我来拉一下容器日志");
    });

    // 4. 严格按时间线顺序排列：user1 -> step1 -> reply1 -> user2 -> reply2 -> step2
    const users = screen.getAllByTestId("ai-msg-user");
    const step1 = screen.getByTestId("ai-plan-step-step-1");
    const step2 = screen.getByTestId("ai-plan-step-step-2");
    const ordered = [users[0], step1, assistantBubbles[0], users[1], assistantBubbles[1], step2];
    for (let i = 0; i < ordered.length - 1; i++) {
      expect(
        ordered[i].compareDocumentPosition(ordered[i + 1]) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
    // 5. 第一轮已完成的步骤默认收起，第二轮待确认步骤直接展示执行/拒绝钮
    expect(screen.queryByTestId("ai-plan-result-step-1")).toBeNull();
    expect(screen.getByTestId("ai-plan-run-step-2")).toBeTruthy();
    expect(screen.getByTestId("ai-plan-reject-step-2")).toBeTruthy();
  });
});

describe("模式切换的位置（2026-11-05 用户反馈）", () => {
  it("模式选择器贴在输入框正上方（首问与每轮追问都随手可切，不在面板顶栏）", () => {
    seed({});
    render(<DiagnosePanel sessionId="pane-a" onOpenSettings={() => {}} />);
    const switchEl = screen.getByTestId("ai-mode-switch");
    const input = screen.getByTestId("ai-followup-input");
    // 选择器在 DOM 序上先于输入框（即「输入框正上方」）。
    expect(
      switchEl.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // 不在状态行里（旧摆法：跟输入脱节，对话一长就像三个隔离的 tab）。
    expect(switchEl.closest(".ai-status-row")).toBeNull();
    expect(switchEl.closest(".ai-input-mode-row")).not.toBeNull();
  });

  it("运行中执行方式下拉保持可用（随时切换；切换只影响下一轮）", () => {
    seed({ status: "running" });
    render(<DiagnosePanel sessionId="pane-a" onOpenSettings={() => {}} />);
    const select = screen.getByTestId("ai-mode-switch") as HTMLSelectElement;
    expect(select.disabled).toBe(false);
    // 输入框此时也可用（打断插话，2026-11-06 A 方案）。
    expect((screen.getByTestId("ai-followup-input") as HTMLTextAreaElement).disabled).toBe(
      false,
    );
  });
});

describe("plan 档：不提供执行入口", () => {
  it("plan 档：步骤仍是清单，没有执行/拒绝钮", () => {
    seed({ mode: "plan", plan: [PENDING_STEP] });
    render(<DiagnosePanel sessionId="pane-a" onOpenSettings={() => {}} />);
    expect(screen.getByTestId("ai-plan-cmd-step-1").textContent).toBe("rm -rf /tmp/build");
    expect(screen.queryByTestId("ai-plan-run-step-1")).toBeNull();
    expect(screen.queryByTestId("ai-plan-reject-step-1")).toBeNull();
  });

  it("plan 档下有待确认的命令 → 提示切到手动档", () => {
    seed({ mode: "plan", plan: [PENDING_STEP] });
    render(<DiagnosePanel sessionId="pane-a" onOpenSettings={() => {}} />);
    expect(screen.getByTestId("ai-plan-mode-hint").textContent).toContain("手动");
  });

  it("plan 档登记的步骤（无执行钮）也提示切到手动档（出路可见）", () => {
    // plan 档登记的步骤在手动档点「执行」时会先由后端升档再执行——所以 plan
    // 档下要把这条出路说清楚，而不是让用户以为卡死了。
    seed({
      mode: "plan",
      plan: [{ ...PENDING_STEP, registeredMode: "plan", toolCallIds: undefined }],
    });
    render(<DiagnosePanel sessionId="pane-a" onOpenSettings={() => {}} />);
    expect(screen.queryByTestId("ai-plan-run-step-1")).toBeNull();
    expect(screen.getByTestId("ai-plan-mode-hint").textContent).toContain("手动");
  });
});

describe("模式切换：步骤不丢", () => {
  it("plan → manual：同一条步骤从清单变成待确认卡", () => {
    seed({ mode: "plan", plan: [PENDING_STEP] });
    const { rerender } = render(<DiagnosePanel sessionId="pane-a" onOpenSettings={() => {}} />);
    expect(screen.queryByTestId("ai-plan-run-step-1")).toBeNull();

    // 切到 manual（store 侧改档 + 重渲染）
    useAiStore.setState((st) => ({
      sessions: { ...st.sessions, "pane-a": { ...st.sessions["pane-a"], mode: "manual" } },
    }));
    rerender(<DiagnosePanel sessionId="pane-a" onOpenSettings={() => {}} />);
    expect(screen.getByTestId("ai-plan-cmd-step-1").textContent).toBe("rm -rf /tmp/build");
    expect(screen.getByTestId("ai-plan-run-step-1")).toBeTruthy();

    // 切回 plan → 收回清单（步骤仍在）
    useAiStore.setState((st) => ({
      sessions: { ...st.sessions, "pane-a": { ...st.sessions["pane-a"], mode: "plan" } },
    }));
    rerender(<DiagnosePanel sessionId="pane-a" onOpenSettings={() => {}} />);
    expect(screen.getByTestId("ai-plan-cmd-step-1").textContent).toBe("rm -rf /tmp/build");
    expect(screen.queryByTestId("ai-plan-run-step-1")).toBeNull();
  });
});
