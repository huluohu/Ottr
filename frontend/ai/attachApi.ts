// AI 附件的后端桥（2026-12-18）：读取**刚拖进窗口**的图片。
//
// 拖入拿到的是文件路径，网页读不了磁盘文件；由 Rust 命令读出 base64。该命令
// 只认刚刚由系统拖放进主窗的路径（Rust 侧自己从拖放事件记账，网页无从伪造授权，
// 见 desktop/src/commands/ai_attach.rs），不是任意文件读取接口。粘贴 / 选择拿到
// 的是网页里的 File，不经这里。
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
