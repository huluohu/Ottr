// 面板上的上下文压缩界面（2026-12-18 用户需求「聊天要支持自动压缩上下文」）。
//
// 钉住：
// 1. 没压缩过：没有分隔行；
// 2. 压缩过：在「被压缩的轮段」与「保留原文的轮段」之间有一条「已压缩早先 N 轮对话」，
//    点「查看摘要」展开摘要正文，再点收起；
// 3. 被压缩的轮在界面上照旧显示（只是不再逐字发给模型）；
// 4. 压缩进行中：状态行显示「正在压缩上下文…」而不是「思考中」。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import i18n from "../i18n";
import { type AiRequest, type AskRequest, type ChatTurn, type SessionAiState, useAiStore } from "./aiStore";
import { DiagnosePanel } from "./DiagnosePanel";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const ASK: AskRequest = { kind: "ask", sessionId: "tab-1", rustId: "pty-1", hostId: 7, hostName: "web-01" };

function reset(req: AiRequest | null, patch: Partial<SessionAiState> = {}) {
  const slice: SessionAiState = {
    request: req,
    status: req ? "idle" : "idle",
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
    conversationId: "",
    target: null,
    scope: null,
    runId: null,
    draft: "",
    conversationReadonly: false,
    ...patch,
  };
  useAiStore.setState({ sessions: req ? { "tab-1": slice } : {}, run: vi.fn(async () => {}) });
}

const compactedTurns: ChatTurn[] = [
  { role: "user", content: "早先的问题", compacted: true },
  { role: "assistant", content: "早先的回答", compacted: true },
];
const keptTurns: ChatTurn[] = [
  { role: "user", content: "最近的问题" },
  { role: "assistant", content: "最近的回答" },
];
const STATE = { summary: "【摘要】用户在排查磁盘问题。", turns: 2 };

beforeEach(async () => {
  await i18n.changeLanguage("zh-CN");
  reset(null);
});

afterEach(() => cleanup());

describe("时间线里的压缩分隔行", () => {
  it("没压缩过：没有分隔行", () => {
    reset(ASK, { messages: keptTurns });
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    expect(screen.queryByTestId("ai-compact-divider")).toBeNull();
  });

  it("压缩过：分隔行写着轮数，排在被压缩的轮之后、保留原文的轮之前", () => {
    reset(ASK, { messages: [...compactedTurns, ...keptTurns], compaction: STATE });
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    const divider = screen.getByTestId("ai-compact-divider");
    expect(divider.textContent).toContain("已压缩早先 2 轮对话");
    const thread = screen.getByTestId("ai-thread");
    const dividerIdx = [...thread.children].indexOf(divider);
    const bubbles = screen.getAllByTestId("ai-msg-user");
    // 被压缩的用户轮仍在界面上，且在分隔行之前；保留原文的用户轮在分隔行之后
    expect(bubbles).toHaveLength(2);
    expect(bubbles[0].textContent).toContain("早先的问题");
    expect(bubbles[1].textContent).toContain("最近的问题");
    // compareDocumentPosition 的标志描述的是「对方相对分隔行」的位置
    expect(divider.compareDocumentPosition(bubbles[0]) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    expect(divider.compareDocumentPosition(bubbles[1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(dividerIdx).toBeGreaterThan(0);
    void thread;
  });

  it("摘要默认收起；点「查看摘要」展开正文，再点收起", () => {
    reset(ASK, { messages: [...compactedTurns, ...keptTurns], compaction: STATE });
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    const divider = screen.getByTestId("ai-compact-divider");
    expect(within(divider).queryByText("排查磁盘问题")).toBeNull();
    fireEvent.click(screen.getByTestId("ai-compact-toggle"));
    expect(within(divider).getByText(/排查磁盘问题/)).toBeTruthy();
    expect(screen.getByTestId("ai-compact-toggle").textContent).toContain("收起摘要");
    fireEvent.click(screen.getByTestId("ai-compact-toggle"));
    expect(within(divider).queryByText(/排查磁盘问题/)).toBeNull();
  });
});

describe("压缩进行中的状态", () => {
  it("状态行显示「正在压缩上下文…」，不显示「思考中」", () => {
    reset(ASK, { status: "running", compacting: true });
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    expect(screen.getByTestId("ai-compacting").textContent).toContain("正在压缩上下文");
    expect(screen.queryByTestId("ai-thinking")).toBeNull();
  });

  it("不在压缩时照旧显示「思考中」", () => {
    reset(ASK, { status: "running" });
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    expect(screen.queryByTestId("ai-compacting")).toBeNull();
    expect(screen.getByTestId("ai-thinking")).toBeTruthy();
  });
});
