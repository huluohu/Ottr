// 界面侧的附件动作测试（2026-12-18 附件功能）：
//   * addFiles：粘贴 / 选择拿到的一组文件——图片与文本文件进待发区，其它类型留提示；
//     读取失败留提示（不静默吞）；上限由 store 判（这里只负责转发）；
//   * addDroppedPaths：拖入拿到的是路径——图片与文本文件经 Rust 命令读出来进待发区
//     （2026-12-21 用户裁定放开拖入文本文件）；其它类型留提示；后端说「是二进制 /
//     超过上限」时，提示与选择文件那条路相同；
//   * subscribeFileDrop：框架拖放事件 → 换算成页面坐标（物理像素 ÷ 缩放比）；
//     不在应用内运行（浏览器预览）时静默不订阅。
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { invoke } from "@tauri-apps/api/core";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import i18n from "../i18n";
import { MAX_IMAGE_BYTES } from "./attachments";
import { useAiStore } from "./aiStore";
import { addClipboardImage, addDroppedPaths, addFiles } from "./attachActions";

const mockedInvoke = invoke as unknown as Mock;

function file(name: string, type: string, content: string | number[] | ArrayBuffer): File {
  return new File([typeof content === "string" || content instanceof ArrayBuffer ? content : new Uint8Array(content)], name, { type });
}

function openAsk() {
  useAiStore.getState().openAsk({ kind: "ask", sessionId: "tab-1", rustId: "pty-1", hostId: 7, hostName: "web-01" });
}

function pending() {
  return (useAiStore.getState().sessions["tab-1"]?.pendingAttachments ?? []).map((a) => `${a.kind}:${a.name}`);
}

function notice() {
  return useAiStore.getState().sessions["tab-1"]?.attachNotice ?? null;
}

beforeEach(async () => {
  await i18n.changeLanguage("zh-CN");
  mockedInvoke.mockReset();
  useAiStore.setState({ sessions: {} });
  openAsk();
});

afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.doUnmock("@tauri-apps/api/webview");
});

describe("addFiles（粘贴 / 选择）", () => {
  it("图片与文本文件进待发区，其它类型留提示", async () => {
    await addFiles("tab-1", [
      { file: file("shot.png", "image/png", [137, 80, 78, 71]), name: "shot.png" },
      { file: file("deploy.yaml", "", "apiVersion: v1\n"), name: "deploy.yaml" },
      { file: file("report.pdf", "application/pdf", "%PDF-1.7"), name: "report.pdf" },
    ]);
    expect(pending()).toEqual(["image:shot.png", "file:deploy.yaml"]);
    expect(notice()).toEqual({ key: "type", name: "report.pdf" });
  });

  it("粘贴的图片按调用方给的名字显示", async () => {
    await addFiles("tab-1", [{ file: file("image.png", "image/png", [1]), name: "剪贴板图片.png" }]);
    expect(pending()).toEqual(["image:剪贴板图片.png"]);
  });

  it("超限的文件由 store 拦下并留原因", async () => {
    const big = new Uint8Array(MAX_IMAGE_BYTES + 1).buffer;
    await addFiles("tab-1", [{ file: file("big.png", "image/png", big), name: "big.png" }]);
    expect(pending()).toEqual([]);
    expect(notice()).toEqual({ key: "imageBytes", name: "big.png" });
  });

  it("扩展名是文本、内容却是二进制 → 留类型提示", async () => {
    await addFiles("tab-1", [{ file: file("fake.log", "", [0, 1, 2, 0]), name: "fake.log" }]);
    expect(pending()).toEqual([]);
    expect(notice()).toEqual({ key: "type", name: "fake.log" });
  });

  it("读取失败 → 留读取失败提示，不影响其它文件", async () => {
    const readSpy = vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementation(function (this: FileReader) {
      setTimeout(() => this.dispatchEvent(new ProgressEvent("error")), 0);
    });
    try {
      await addFiles("tab-1", [
        { file: file("bad.png", "image/png", [1]), name: "bad.png" },
        { file: file("ok.txt", "", "hello"), name: "ok.txt" },
      ]);
    } finally {
      readSpy.mockRestore();
    }
    expect(pending()).toEqual(["file:ok.txt"]);
    expect(notice()).toEqual({ key: "read", name: "bad.png" });
  });

  it("面板没打开时什么都不发生", async () => {
    useAiStore.setState({ sessions: {} });
    await addFiles("tab-1", [{ file: file("a.txt", "", "a"), name: "a.txt" }]);
    expect(useAiStore.getState().sessions["tab-1"]).toBeUndefined();
  });
});

describe("addDroppedPaths（拖入）", () => {
  it("图片经后端命令读出后进待发区", async () => {
    mockedInvoke.mockResolvedValue({ name: "drop.png", mimeType: "image/png", size: 4, data: "iVBORw==" });
    await addDroppedPaths("tab-1", ["/tmp/drop.png"]);
    expect(mockedInvoke).toHaveBeenCalledWith("ai_attach_read_image", { path: "/tmp/drop.png" });
    expect(pending()).toEqual(["image:drop.png"]);
    expect(useAiStore.getState().sessions["tab-1"]?.pendingAttachments?.[0]?.data).toBe("iVBORw==");
  });

  it("文本文件经后端命令读出后进待发区，内容随行", async () => {
    const content = "[api] 403 Forbidden\n";
    mockedInvoke.mockResolvedValue({ name: "server.log", size: content.length, content });
    await addDroppedPaths("tab-1", ["/tmp/server.log"]);
    expect(mockedInvoke).toHaveBeenCalledWith("ai_attach_read_text_file", { path: "/tmp/server.log" });
    expect(pending()).toEqual(["file:server.log"]);
    const item = useAiStore.getState().sessions["tab-1"]?.pendingAttachments?.[0];
    expect(item?.kind).toBe("file");
    expect(item?.content).toBe(content);
    expect(item?.size).toBe(content.length);
    expect(notice()).toBeNull();
  });

  it("混合：图片与文本文件都进待发区，没有提示", async () => {
    mockedInvoke.mockImplementation((cmd: string) =>
      cmd === "ai_attach_read_image"
        ? Promise.resolve({ name: "a.png", mimeType: "image/png", size: 4, data: "AAAA" })
        : Promise.resolve({ name: "b.log", size: 2, content: "hi" }),
    );
    await addDroppedPaths("tab-1", ["/tmp/a.png", "/tmp/b.log"]);
    expect(pending()).toEqual(["image:a.png", "file:b.log"]);
    expect(notice()).toBeNull();
  });

  it("不支持的类型留提示，能加的照加", async () => {
    mockedInvoke.mockResolvedValue({ name: "a.log", size: 1, content: "a" });
    await addDroppedPaths("tab-1", ["/tmp/a.log", "/tmp/notes.pdf"]);
    expect(pending()).toEqual(["file:a.log"]);
    expect(notice()).toEqual({ key: "type", name: "notes.pdf" });
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
  });

  it("后端说内容是二进制 → 留类型提示（与选择文件那条路一样）", async () => {
    mockedInvoke.mockRejectedValue({ reason: "binary" });
    await addDroppedPaths("tab-1", ["/tmp/fake.log"]);
    expect(pending()).toEqual([]);
    expect(notice()).toEqual({ key: "type", name: "fake.log" });
  });

  it("后端说超过单个文件上限 → 留上限提示", async () => {
    mockedInvoke.mockRejectedValue({ reason: "tooLarge", size: 600_000, limit: 524_288 });
    await addDroppedPaths("tab-1", ["/tmp/big.log"]);
    expect(pending()).toEqual([]);
    expect(notice()).toEqual({ key: "fileBytes", name: "big.log" });
  });

  it("拖入的文本文件也受个数上限约束：第 6 个由 store 拦下并说明原因", async () => {
    mockedInvoke.mockResolvedValue({ name: "x.log", size: 1, content: "x" });
    await addDroppedPaths("tab-1", ["/tmp/1.log", "/tmp/2.log", "/tmp/3.log", "/tmp/4.log", "/tmp/5.log", "/tmp/6.log"]);
    expect(pending()).toHaveLength(5);
    expect(notice()).toEqual({ key: "fileCount", name: "6.log" });
  });

  it("后端读不出来（路径不在记账里等）→ 留读取失败提示", async () => {
    mockedInvoke.mockRejectedValue({ reason: "other", message: "path not granted" });
    await addDroppedPaths("tab-1", ["/tmp/x.log"]);
    expect(pending()).toEqual([]);
    expect(notice()).toEqual({ key: "read", name: "x.log" });
  });

  it("后端回的不是文件对象（开发预览的假后端、字段类型不对等）→ 留读取失败提示，不抛异常", async () => {
    // null 会在取字段时抛错（照样落进读取失败）；字段在但类型不对的更要挡——不挡就会
    // 把 size 为字符串、content 为数字的坏条目塞进待发区
    for (const reply of [null, { name: "x.log", size: "14", content: 123 }]) {
      mockedInvoke.mockResolvedValue(reply);
      await expect(addDroppedPaths("tab-1", ["/tmp/x.log"])).resolves.toBeUndefined();
    }
    expect(pending()).toEqual([]);
    expect(notice()).toEqual({ key: "read", name: "x.log" });
  });

  it("后端读不出图片 → 留读取失败提示", async () => {
    mockedInvoke.mockRejectedValue("path not granted");
    await addDroppedPaths("tab-1", ["/tmp/x.png"]);
    expect(pending()).toEqual([]);
    expect(notice()).toEqual({ key: "read", name: "x.png" });
  });
});

describe("addClipboardImage（剪贴板里是图片、粘贴事件却是空的——Linux）", () => {
  it("后端读出图片后进待发区，起名「剪贴板图片」", async () => {
    mockedInvoke.mockResolvedValue({ name: "image.png", mimeType: "image/png", size: 4, data: "iVBORw==" });
    await addClipboardImage("tab-1");
    expect(mockedInvoke).toHaveBeenCalledWith("ai_attach_clipboard_image");
    expect(pending()).toEqual(["image:剪贴板图片.png"]);
  });

  it("后端回的不是图片对象（开发预览的假后端等）：什么都不加、不抛异常", async () => {
    mockedInvoke.mockResolvedValue(null);
    await expect(addClipboardImage("tab-1")).resolves.toBeUndefined();
    expect(pending()).toEqual([]);
    expect(notice()).toBeNull();
  });

  it("剪贴板里没有图片：什么都不加、也不留提示（静默）", async () => {
    mockedInvoke.mockRejectedValue("no image on clipboard");
    await addClipboardImage("tab-1");
    expect(pending()).toEqual([]);
    expect(notice()).toBeNull();
  });
});

describe("subscribeFileDrop（框架拖放事件）", () => {
  type Handler = (event: { payload: { type: string; paths?: string[]; position?: { x: number; y: number } } }) => void;
  let handler: Handler | null = null;
  const unlisten = vi.fn();

  async function load(inApp: boolean) {
    vi.resetModules();
    handler = null;
    if (inApp) (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    else delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    vi.doMock("@tauri-apps/api/webview", () => {
      if (!inApp) throw new Error("must not import in a plain browser");
      return {
        getCurrentWebview: () => ({
          onDragDropEvent: async (h: Handler) => {
            handler = h;
            return unlisten;
          },
        }),
      };
    });
    return import("./fileDrop");
  }

  it("位置从物理像素换算成页面坐标（缩放比 2）", async () => {
    Object.defineProperty(window, "devicePixelRatio", { value: 2, configurable: true });
    const { subscribeFileDrop } = await load(true);
    const seen: unknown[] = [];
    const stop = await subscribeFileDrop((e) => seen.push(e));
    await vi.waitFor(() => expect(handler).not.toBeNull());
    const h = handler as unknown as Handler;
    h({ payload: { type: "enter", paths: ["/a.png"], position: { x: 200, y: 100 } } });
    h({ payload: { type: "over", position: { x: 400, y: 300 } } });
    h({ payload: { type: "drop", paths: ["/a.png"], position: { x: 400, y: 300 } } });
    h({ payload: { type: "leave" } });
    expect(seen).toEqual([
      { type: "enter", paths: ["/a.png"], x: 100, y: 50 },
      { type: "over", x: 200, y: 150 },
      { type: "drop", paths: ["/a.png"], x: 200, y: 150 },
      { type: "leave" },
    ]);
    stop();
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it("不在应用内运行时不订阅、也不报错", async () => {
    const { subscribeFileDrop } = await load(false);
    const seen: unknown[] = [];
    const stop = await subscribeFileDrop((e) => seen.push(e));
    expect(seen).toEqual([]);
    expect(handler).toBeNull();
    expect(() => stop()).not.toThrow();
  });
});
