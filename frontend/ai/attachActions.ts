// 界面侧的附件动作（2026-12-18 附件功能）：粘贴 / 选择 / 拖入三条入口共用的
// 「把东西放进待发区」。判定与上限在 attachments.ts 与 store，本文件只负责串起来：
//   * addFiles：粘贴 / 选择拿到的是网页里的 File（带显示名）；
//   * addDroppedPaths：拖入拿到的是路径——图片与文本文件经后端读出（2026-12-21 用户
//     裁定放开拖入文本文件）；读不成时按后端给的原因留提示。
//
// 失败一律留提示（store 的 attachNotice，面板挑文案），绝不静默吞：用户拖进来
// 一个读不了的东西，必须知道它为什么没出现在待发区。
import {
  imageMimeType,
  isTextFile,
  pathBaseName,
  readImageFile,
  readTextFile,
  summarizeDroppedPaths,
} from "./attachments";
import {
  droppedTextFileIssue,
  readClipboardImage,
  readDroppedImage,
  readDroppedTextFile,
  type DroppedImage,
} from "./attachApi";
import i18n from "../i18n";
import { newAiId, useAiStore } from "./aiStore";

/** 粘贴 / 选择送进来的一条：文件本体 + 显示名（剪贴板图片由调用方起名）。 */
export interface IncomingFile {
  file: File;
  name: string;
}

/** 浏览器会给出、且各家看图模型都支持的图片 MIME（无扩展名时按它认）。 */
const IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

/** 粘贴 / 选择的一组文件进待发区。面板没打开时什么都不做。 */
export async function addFiles(sessionId: string, files: readonly IncomingFile[]): Promise<void> {
  if (useAiStore.getState().sessions[sessionId]?.request == null) return;
  for (const { file, name } of files) {
    const store = () => useAiStore.getState();
    if (imageMimeType(name) != null || IMAGE_MIME_TYPES.has(file.type)) {
      try {
        store().addAttachment(sessionId, await readImageFile(file, name, newAiId("att")));
      } catch {
        store().notifyAttachmentIssue(sessionId, { key: "read", name });
      }
      continue;
    }
    if (isTextFile(name, file.type)) {
      try {
        const res = await readTextFile(file, name, newAiId("att"));
        if ("reject" in res) store().notifyAttachmentIssue(sessionId, { key: "type", name });
        else store().addAttachment(sessionId, res.draft);
      } catch {
        store().notifyAttachmentIssue(sessionId, { key: "read", name });
      }
      continue;
    }
    store().notifyAttachmentIssue(sessionId, { key: "type", name });
  }
}

/**
 * 粘贴事件既没带文字也没带文件时调用：让后端读系统剪贴板里的图片（Linux 的内核不把
 * 图片数据交给网页）。剪贴板里没有图片 = 没有可粘贴的东西 → 静默，不留提示。
 */
export async function addClipboardImage(sessionId: string): Promise<void> {
  if (useAiStore.getState().sessions[sessionId]?.request == null) return;
  let image: DroppedImage | null = null;
  try {
    image = await readClipboardImage();
  } catch {
    return;
  }
  // 回包形状不对（比如开发预览的假后端回了 null）同样静默——这里不该因为环境差异抛异常。
  if (image == null || typeof image.data !== "string") return;
  useAiStore.getState().addAttachment(sessionId, {
    id: newAiId("att"),
    kind: "image",
    name: `${i18n.t("ai.attach.clipboardImage")}.png`,
    size: image.size,
    mimeType: image.mimeType,
    data: image.data,
    content: "",
  });
}

/** 拖进来的一组路径：图片与文本文件经后端读出进待发区，其余留一条提示。 */
export async function addDroppedPaths(sessionId: string, paths: readonly string[]): Promise<void> {
  if (useAiStore.getState().sessions[sessionId]?.request == null) return;
  const summary = summarizeDroppedPaths(paths);
  for (const path of summary.images) {
    const name = pathBaseName(path);
    try {
      const image = await readDroppedImage(path);
      useAiStore.getState().addAttachment(sessionId, {
        id: newAiId("att"),
        kind: "image",
        name,
        size: image.size,
        mimeType: image.mimeType,
        data: image.data,
        content: "",
      });
    } catch {
      useAiStore.getState().notifyAttachmentIssue(sessionId, { key: "read", name });
    }
  }
  for (const path of summary.textFiles) {
    const name = pathBaseName(path);
    try {
      const file = await readDroppedTextFile(path);
      // 回包形状不对（比如开发预览的假后端回了 null）→ 当读取失败，不把 undefined 当内容
      if (file == null || typeof file.content !== "string" || typeof file.size !== "number") {
        throw new Error("unexpected reply from ai_attach_read_text_file");
      }
      useAiStore.getState().addAttachment(sessionId, {
        id: newAiId("att"),
        kind: "file",
        name,
        size: file.size,
        mimeType: "",
        data: "",
        content: file.content,
      });
    } catch (err) {
      useAiStore.getState().notifyAttachmentIssue(sessionId, { key: droppedTextFileIssue(err), name });
    }
  }
  if (summary.others.length > 0) {
    useAiStore.getState().notifyAttachmentIssue(sessionId, { key: "type", name: pathBaseName(summary.others[0]) });
  }
}
