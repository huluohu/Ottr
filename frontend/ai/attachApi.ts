// AI 附件的后端桥（2026-12-18）：读取**刚拖进窗口**的图片；2026-12-21 起也读文本文件。
//
// 拖入拿到的是文件路径，网页读不了磁盘文件；由 Rust 命令读出来（图片 base64，文本
// 文件 UTF-8 内容）。这两条命令只认刚刚由系统拖放进主窗的路径（Rust 侧自己从拖放
// 事件记账，网页无从伪造授权，见 desktop/src/commands/ai_attach.rs），不是任意文件
// 读取接口。粘贴 / 选择拿到的是网页里的 File，不经这里。
//
// 命令名契约由 desktop/tests/command_contract.rs 钉住（前端 invoke 名必须在注册表里）。
import { invoke } from "@tauri-apps/api/core";

/** ai_attach_read_image 的回包（Rust 侧 AiAttachImage，camelCase）。 */
export interface DroppedImage {
  name: string;
  mimeType: string;
  size: number;
  /** base64（不带 data: 前缀）。 */
  data: string;
}

/** 读一张刚拖入的图片；路径不在「刚拖入」的记账里、不是图片或超过上限时 reject。 */
export function readDroppedImage(path: string): Promise<DroppedImage> {
  return invoke<DroppedImage>("ai_attach_read_image", { path });
}

/**
 * 读系统剪贴板里的图片（PNG）。只在粘贴事件既没带文字也没带文件时调用——Linux 的
 * WebKitGTK 对图片粘贴触发事件却交出空数据（真机探针实测），网页拿不到图；macOS /
 * Windows 的内核把图片当「文件」交给网页，不走这里。剪贴板里没有图片时 reject。
 */
export function readClipboardImage(): Promise<DroppedImage> {
  return invoke<DroppedImage>("ai_attach_clipboard_image");
}

/** ai_attach_read_text_file 的回包（Rust 侧 AiAttachTextFile，camelCase）。 */
export interface DroppedTextFile {
  name: string;
  /** 原始字节数（上限按它算）。 */
  size: number;
  /** 内容（UTF-8；解不出的字节已是替换字符，开头的 BOM 已去掉）。 */
  content: string;
}

/** ai_attach_read_text_file 的失败原因（Rust 侧 AiAttachTextError，带 reason 标签）。 */
export type DroppedTextFileError =
  | { reason: "tooLarge"; size: number; limit: number }
  | { reason: "binary" }
  | { reason: "other"; message: string };

/** 读一个刚拖入的文本文件；路径不在「刚拖入」的记账里、内容是二进制或超过上限时 reject。 */
export function readDroppedTextFile(path: string): Promise<DroppedTextFile> {
  return invoke<DroppedTextFile>("ai_attach_read_text_file", { path });
}

/**
 * 文本文件没读成的归类（面板据此挑提示）：后端说「超过上限」「是二进制」时，与选择
 * 文件那条路用同一条提示；其余（路径不在记账里、打开失败、回包形状不对）一律算
 * 读取失败。
 */
export function droppedTextFileIssue(err: unknown): "fileBytes" | "type" | "read" {
  const reason = err != null && typeof err === "object" ? (err as DroppedTextFileError).reason : undefined;
  if (reason === "tooLarge") return "fileBytes";
  if (reason === "binary") return "type";
  return "read";
}
