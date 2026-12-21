// 「问 Ottr」面板的附件界面测试（2026-12-18 附件功能）。
//
// 钉住：
// 1. 待发区：图片缩略图 + 文件标签，可移除；
// 2. 提示条：按原因出文案，「知道了」收起；
// 3. 回形针：菜单两项，分别打开「选择图片」「选择文本文件」；选完进待发区；
// 4. 粘贴：剪贴板里的图片 / 文件进待发区（图片起名「剪贴板图片」），纯文字照常粘贴；
// 5. 只有附件、没有文字时发送钮可用，点击即发送；
// 6. 拖入：落在面板内才接，图片与文本文件进待发区，拖入期间显示悬停层；
// 7. 发出的气泡里显示附件（不铺开文件全文）；
// 8. 「模型不支持看图」：专门提示 + 「去设置」；
// 9. 输入被待处置项挡住时，回形针同样不可用。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

// 框架拖放事件的订阅桩。「在应用内运行」的标记必须在**模块加载之前**设好
// （fileDrop 在加载时判断运行环境；普通顶层语句晚于 import）→ 用 vi.hoisted。
type DropHandler = (event: { payload: Record<string, unknown> }) => void;
const { dropHandlers } = vi.hoisted(() => {
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  return { dropHandlers: [] as DropHandler[] };
});
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: async (h: DropHandler) => {
      dropHandlers.push(h);
      return () => {};
    },
  }),
}));

import i18n from "../i18n";
import { invoke } from "@tauri-apps/api/core";
import { type AttachmentDraft, type TurnAttachment } from "./attachments";
import { type AiRequest, type AskRequest, type SessionAiState, useAiStore } from "./aiStore";
import { DiagnosePanel } from "./DiagnosePanel";

const ASK: AskRequest = { kind: "ask", sessionId: "tab-1", rustId: "pty-1", hostId: 7, hostName: "web-01" };

const PROVIDER = {
  id: "p1",
  name: "DeepSeek",
  kind: "openai-compatible",
  baseURL: "https://api.deepseek.com",
  model: "deepseek-chat",
};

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

const img = (id: string): AttachmentDraft => ({
  id,
  kind: "image",
  name: `${id}.png`,
  size: 4,
  mimeType: "image/png",
  data: "iVBORw==",
  content: "",
});

const fileDraft = (id: string, content = "port: 8080\n"): AttachmentDraft => ({
  id,
  kind: "file",
  name: `${id}.yaml`,
  size: content.length,
  mimeType: "",
  data: "",
  content,
});

function pendingNames(): string[] {
  return (useAiStore.getState().sessions["tab-1"]?.pendingAttachments ?? []).map((a) => a.name);
}

function file(name: string, type: string, content: string | number[]): File {
  return new File([typeof content === "string" ? content : new Uint8Array(content)], name, { type });
}

/** 模拟文档没有 elementFromPoint——按需要补上（拖入的位置判定靠它）。 */
function elementAt(element: Element | null) {
  Object.defineProperty(document, "elementFromPoint", {
    value: () => element,
    configurable: true,
    writable: true,
  });
}

function paste(target: HTMLElement, items: { kind: string; type: string; file?: File }[]) {
  fireEvent.paste(target, {
    clipboardData: {
      items: items.map((it) => ({ kind: it.kind, type: it.type, getAsFile: () => it.file ?? null })),
      getData: () => "",
    },
  });
}

beforeEach(async () => {
  await i18n.changeLanguage("zh-CN");
  dropHandlers.length = 0;
  reset(null);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (document as unknown as Record<string, unknown>).elementFromPoint;
});

describe("待发区", () => {
  it("显示图片缩略图与文件标签，点移除即去掉", () => {
    reset(ASK, { pendingAttachments: [img("shot"), fileDraft("deploy")] });
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    const thumb = screen.getByTestId("ai-attach-thumb");
    expect(thumb.getAttribute("src")).toBe("data:image/png;base64,iVBORw==");
    expect(screen.getByTestId("ai-attach-pending").textContent).toContain("deploy.yaml");
    fireEvent.click(screen.getByTestId("ai-attach-remove-shot.png"));
    expect(pendingNames()).toEqual(["deploy.yaml"]);
  });

  it("没有附件时不渲染待发区", () => {
    reset(ASK);
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    expect(screen.queryByTestId("ai-attach-pending")).toBeNull();
  });
});

describe("提示条", () => {
  it("类型不支持：出文件名与支持的范围，「知道了」收起", () => {
    reset(ASK, { attachNotice: { key: "type", name: "report.pdf" } });
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    const notice = screen.getByTestId("ai-attach-notice");
    expect(notice.textContent).toContain("report.pdf");
    expect(notice.textContent).toContain("不是图片，也不是文本文件");
    fireEvent.click(screen.getByTestId("ai-attach-notice-ok"));
    expect(screen.queryByTestId("ai-attach-notice")).toBeNull();
  });

  it("上限提示带上限值", () => {
    reset(ASK, { attachNotice: { key: "imageBytes", name: "big.png" } });
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    expect(screen.getByTestId("ai-attach-notice").textContent).toContain("5.0 MB");
  });
});

describe("回形针（选择图片 / 选择文本文件）", () => {
  it("点开有两项，分别触发对应的文件选择框", () => {
    reset(ASK);
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    expect(screen.queryByTestId("ai-attach-menu")).toBeNull();
    fireEvent.click(screen.getByTestId("ai-attach-add"));
    const imageInput = screen.getByTestId("ai-attach-input-image");
    const fileInput = screen.getByTestId("ai-attach-input-file");
    const opened: Element[] = [];
    imageInput.addEventListener("click", (e) => {
      e.preventDefault();
      opened.push(imageInput);
    });
    fileInput.addEventListener("click", (e) => {
      e.preventDefault();
      opened.push(fileInput);
    });
    fireEvent.click(screen.getByTestId("ai-attach-pick-image"));
    fireEvent.click(screen.getByTestId("ai-attach-add"));
    fireEvent.click(screen.getByTestId("ai-attach-pick-file"));
    expect(opened).toEqual([imageInput, fileInput]);
    expect(screen.queryByTestId("ai-attach-menu")).toBeNull();
  });

  it("选完图片进待发区；文件选择框只收图片类型", async () => {
    reset(ASK);
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    const input = screen.getByTestId("ai-attach-input-image") as HTMLInputElement;
    expect(input.accept).toContain("image/png");
    fireEvent.change(input, { target: { files: [file("pick.png", "image/png", [137, 80])] } });
    await waitFor(() => expect(pendingNames()).toEqual(["pick.png"]));
    expect(useAiStore.getState().sessions["tab-1"]?.pendingAttachments?.[0]?.data).toBe("iVA=");
  });

  it("选完文本文件进待发区", async () => {
    reset(ASK);
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    fireEvent.change(screen.getByTestId("ai-attach-input-file"), {
      target: { files: [file("chosen.log", "text/plain", "line one\n")] },
    });
    await waitFor(() => expect(pendingNames()).toEqual(["chosen.log"]));
  });

  it("输入被待处置项挡住时回形针不可用", () => {
    reset(ASK, { pendingToolCalls: [{ id: "c1", serverId: "s", serverName: "srv", tool: "t", args: "{}" }] });
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    expect((screen.getByTestId("ai-attach-add") as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("粘贴", () => {
  it("剪贴板里的图片进待发区，起名「剪贴板图片」", async () => {
    reset(ASK);
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    paste(screen.getByTestId("ai-followup-input"), [
      { kind: "file", type: "image/png", file: file("image.png", "image/png", [1, 2]) },
    ]);
    await waitFor(() => expect(pendingNames()).toEqual(["剪贴板图片.png"]));
  });

  it("剪贴板里的文件进待发区（保留原文件名）", async () => {
    reset(ASK);
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    paste(screen.getByTestId("ai-followup-input"), [
      { kind: "file", type: "text/plain", file: file("copied.txt", "text/plain", "hi\n") },
    ]);
    await waitFor(() => expect(pendingNames()).toEqual(["copied.txt"]));
  });

  it("粘贴事件既没文字也没文件（Linux 的内核不把图片数据交给网页）→ 让后端读剪贴板图片", async () => {
    const mockedInvoke = invoke as unknown as ReturnType<typeof vi.fn>;
    mockedInvoke.mockResolvedValue({ name: "image.png", mimeType: "image/png", size: 4, data: "iVBORw==" });
    reset(ASK);
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    paste(screen.getByTestId("ai-followup-input"), []);
    await waitFor(() => expect(pendingNames()).toEqual(["剪贴板图片.png"]));
    expect(mockedInvoke).toHaveBeenCalledWith("ai_attach_clipboard_image");
  });

  it("纯文字粘贴不加附件、也不去读剪贴板图片", () => {
    const mockedInvoke = invoke as unknown as ReturnType<typeof vi.fn>;
    reset(ASK);
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    paste(screen.getByTestId("ai-followup-input"), [{ kind: "string", type: "text/plain" }]);
    expect(pendingNames()).toEqual([]);
    expect(mockedInvoke).not.toHaveBeenCalledWith("ai_attach_clipboard_image");
  });
});

describe("发送", () => {
  it("只有附件、没有文字时发送钮可用，点击即发送", () => {
    reset(ASK, { pendingAttachments: [img("only")] });
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    const send = screen.getByTestId("ai-followup-send") as HTMLButtonElement;
    expect(send.disabled).toBe(false);
    fireEvent.click(send);
    expect(useAiStore.getState().run).toHaveBeenCalledWith("tab-1", "");
  });

  it("没有附件也没有文字时发送钮不可用", () => {
    reset(ASK);
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    expect((screen.getByTestId("ai-followup-send") as HTMLButtonElement).disabled).toBe(true);
  });

  it("文字 + 附件一起发：文字进草稿提交，附件随行", () => {
    reset(ASK, { pendingAttachments: [img("a")], draft: "这是什么？" });
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    fireEvent.click(screen.getByTestId("ai-followup-send"));
    expect(useAiStore.getState().run).toHaveBeenCalledWith("tab-1", "这是什么？");
  });
});

describe("拖入", () => {
  function dropAt(x: number, y: number, paths: string[]) {
    const h = dropHandlers[0];
    act(() => {
      h({ payload: { type: "enter", paths, position: { x, y } } });
    });
    act(() => {
      h({ payload: { type: "over", position: { x, y } } });
    });
  }

  it("图片 + 文本文件：标题分开计数，不把它们列进「不会加入」", async () => {
    reset(ASK);
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    await waitFor(() => expect(dropHandlers).toHaveLength(1));
    elementAt(screen.getByTestId("ai-panel"));
    dropAt(300, 200, ["/tmp/a.png", "/tmp/b.log"]);
    const overlay = screen.getByTestId("ai-drop-overlay");
    expect(overlay.textContent).toContain("松手加入 1 张图片、1 个文本文件");
    expect(overlay.textContent).not.toContain("不会加入");
    // 有图片要加入时才提醒「图片不经过脱敏」
    expect(overlay.textContent).toContain("不经过脱敏");
  });

  it("只拖了文本文件：标题说会加入几个文本文件，不多说图片脱敏", async () => {
    reset(ASK);
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    await waitFor(() => expect(dropHandlers).toHaveLength(1));
    elementAt(screen.getByTestId("ai-panel"));
    const h = dropHandlers[0];
    act(() => {
      h({ payload: { type: "enter", paths: ["/tmp/server.log", "/tmp/deploy.yaml"], position: { x: 300, y: 200 } } });
    });
    const overlay = screen.getByTestId("ai-drop-overlay");
    expect(overlay.textContent).toContain("松手加入 2 个文本文件");
    expect(overlay.textContent).not.toContain("图片");
    expect(overlay.textContent).not.toContain("不经过脱敏");
  });

  it("有不支持的类型：列进「不会加入」，能加的照常计数", async () => {
    reset(ASK);
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    await waitFor(() => expect(dropHandlers).toHaveLength(1));
    elementAt(screen.getByTestId("ai-panel"));
    dropAt(300, 200, ["/tmp/notes.pdf", "/tmp/a.png"]);
    const overlay = screen.getByTestId("ai-drop-overlay");
    expect(overlay.textContent).toContain("松手加入 1 张图片");
    expect(overlay.textContent).toContain("不会加入：notes.pdf");
  });

  it("只拖了不支持的类型：说没有可加入的，并列出不会加入的", async () => {
    reset(ASK);
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    await waitFor(() => expect(dropHandlers).toHaveLength(1));
    elementAt(screen.getByTestId("ai-panel"));
    dropAt(300, 200, ["/tmp/notes.pdf"]);
    const overlay = screen.getByTestId("ai-drop-overlay");
    expect(overlay.textContent).toContain("没有可加入的图片或文本文件");
    expect(overlay.textContent).toContain("不会加入：notes.pdf");
    expect(overlay.textContent).not.toContain("不经过脱敏");
  });

  it("松手后文本文件经后端读出进待发区，不留提示", async () => {
    const mockedInvoke = invoke as unknown as ReturnType<typeof vi.fn>;
    reset(ASK);
    mockedInvoke.mockResolvedValue({ name: "server.log", size: 21, content: "[api] 403 Forbidden\n" });
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    await waitFor(() => expect(dropHandlers).toHaveLength(1));
    elementAt(screen.getByTestId("ai-panel"));
    const h = dropHandlers[0];
    act(() => {
      h({ payload: { type: "drop", paths: ["/tmp/server.log"], position: { x: 300, y: 200 } } });
    });
    await waitFor(() => expect(pendingNames()).toEqual(["server.log"]));
    expect(mockedInvoke).toHaveBeenCalledWith("ai_attach_read_text_file", { path: "/tmp/server.log" });
    expect(screen.queryByTestId("ai-drop-overlay")).toBeNull();
    expect(screen.queryByTestId("ai-attach-notice")).toBeNull();
  });

  it("落在面板外的拖入不接", async () => {
    reset(ASK);
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    await waitFor(() => expect(dropHandlers).toHaveLength(1));
    elementAt(document.body);
    const h = dropHandlers[0];
    act(() => {
      h({ payload: { type: "drop", paths: ["/tmp/a.png"], position: { x: 10, y: 10 } } });
    });
    expect(screen.queryByTestId("ai-drop-overlay")).toBeNull();
    expect(pendingNames()).toEqual([]);
  });
});

describe("发出的气泡", () => {
  it("显示图片与文件标签，不铺开文件全文", () => {
    const attachments: TurnAttachment[] = [
      { kind: "image", mimeType: "image/png", data: "iVBORw==", name: "shot.png" },
      { kind: "file", name: "deploy.yaml", size: 11, content: "port: 8080\n" },
    ];
    reset(ASK, {
      messages: [{ role: "user", content: "这是什么？", retryContent: "这是什么？", attachments }],
    });
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={() => {}} />);
    const bubble = screen.getByTestId("ai-msg-user");
    expect(bubble.textContent).toContain("这是什么？");
    expect(bubble.textContent).toContain("deploy.yaml");
    expect(bubble.textContent).not.toContain("port: 8080");
    const image = screen.getByTestId("ai-msg-attachment-image");
    expect(image.getAttribute("src")).toBe("data:image/png;base64,iVBORw==");
  });
});

describe("模型不支持看图", () => {
  it("专门提示带上模型名，「去设置」打开设置页；附件与文字都还在", () => {
    const onOpenSettings = vi.fn();
    reset(ASK, {
      status: "error",
      errorKind: "imageUnsupported",
      error: null,
      draft: "这个报错是什么原因？",
      pendingAttachments: [img("shot")],
      settingsUsed: {
        enabled: true,
        summaryEnabled: true,
        providers: [PROVIDER],
        redaction: { hostname: true, custom: [] },
        maxTokens: 1024,
        execTimeoutSecs: 30,
        autoMaxSteps: 10,
        autoMaxDurationSecs: 300,
        compactionEnabled: true,
      } as SessionAiState["settingsUsed"],
    });
    render(<DiagnosePanel sessionId="tab-1" onOpenSettings={onOpenSettings} />);
    const error = screen.getByTestId("ai-error");
    expect(error.textContent).toContain("deepseek-chat");
    expect(error.textContent).toContain("附件和文字都还在");
    expect((screen.getByTestId("ai-followup-input") as HTMLTextAreaElement).value).toBe("这个报错是什么原因？");
    expect(screen.getByTestId("ai-attach-thumb")).toBeTruthy();
    fireEvent.click(screen.getByTestId("ai-open-settings"));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });
});
