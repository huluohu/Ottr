// 「问 Ottr」面板的附件界面（2026-12-18 用户需求「支持粘贴、拖入和选择图片与文本类文件」）。
//
// 四块，都只做展示与事件转发（判定 / 上限在 attachments.ts，收尾在 store）：
//   * AttachmentStrip —— 输入框上方的待发区（图片缩略图 / 文件标签，可移除）与
//     附件提示条（超限 / 类型不支持 / 读取失败）；
//   * AttachmentPicker —— 输入条上的回形针：菜单两项 + 两个隐藏的文件选择框；
//   * DropOverlay —— 拖到面板上时的悬停层（说明会加入什么、不会加入什么）；
//   * BubbleAttachments —— 发出的用户气泡里的附件（图片缩略图 / 文件标签，不铺开
//     文件全文）。
//
// 悬停层不接鼠标事件（pointer-events:none）：拖放位置判定用的是 elementFromPoint，
// 它不能挡在自己要量的东西前面。
import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { useTranslation } from "react-i18next";
import { formatBytes } from "../files/api";
import {
  MAX_FILES,
  MAX_FILE_BYTES,
  MAX_IMAGES,
  MAX_IMAGE_BYTES,
  MAX_TOTAL_BYTES,
  TEXT_FILE_ACCEPT,
  attachmentDataUrl,
  type AttachNotice,
  type AttachmentDraft,
  type TurnAttachment,
} from "./attachments";
import { addFiles } from "./attachActions";
import { useAiStore, useSessionAi } from "./aiStore";

type T = ReturnType<typeof useTranslation>["t"];

/** 提示条文案（按原因挑键；上限值由常量给出，文案里不写死数字）。 */
export function attachNoticeText(t: T, notice: AttachNotice): string {
  const name = notice.name ?? "";
  switch (notice.key) {
    case "imageCount":
      return t("ai.attach.errImageCount", { limit: MAX_IMAGES });
    case "fileCount":
      return t("ai.attach.errFileCount", { limit: MAX_FILES });
    case "imageBytes":
      return t("ai.attach.errImageBytes", { name, limit: formatBytes(MAX_IMAGE_BYTES) });
    case "fileBytes":
      return t("ai.attach.errFileBytes", { name, limit: formatBytes(MAX_FILE_BYTES) });
    case "totalBytes":
      return t("ai.attach.errTotalBytes", { limit: formatBytes(MAX_TOTAL_BYTES) });
    case "type":
      return t("ai.attach.errType", { name });
    case "read":
      return t("ai.attach.errRead", { name });
  }
}

// --- 线条图标（与应用其它内联图标同风格：1.6 描边、currentColor） ---
function PaperclipIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M13.3 7.6l-4.9 4.9a3.2 3.2 0 0 1-4.5-4.5l5.3-5.3a2.1 2.1 0 0 1 3 3l-5.2 5.2a1.05 1.05 0 0 1-1.5-1.5l4.6-4.6" />
    </svg>
  );
}
function ImageIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="1.8" y="2.8" width="12.4" height="10.4" rx="1.6" />
      <circle cx="5.6" cy="6.4" r="1.2" />
      <path d="M14 10.6l-3.4-3.4-6.2 6" />
    </svg>
  );
}
export function FileIcon({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9 1.8H4.2A1.4 1.4 0 0 0 2.8 3.2v9.6a1.4 1.4 0 0 0 1.4 1.4h7.6a1.4 1.4 0 0 0 1.4-1.4V5.4z" />
      <path d="M9 1.8v3.6h3.6" />
    </svg>
  );
}
function CloseIcon({ size = 10 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
      <path d="M2 2l6 6M8 2l-6 6" />
    </svg>
  );
}
function AlertIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="6.2" />
      <path d="M8 4.8v3.6M8 11.1v.1" />
    </svg>
  );
}

/** 待发区的一条：图片 = 缩略图，文本文件 = 图标 + 文件名 + 大小；右上角有移除钮。 */
function PendingItem({ item, onRemove, removeLabel }: { item: AttachmentDraft; onRemove: () => void; removeLabel: string }) {
  const remove = (
    <button
      type="button"
      className="ai-attach-remove"
      data-testid={`ai-attach-remove-${item.name}`}
      aria-label={removeLabel}
      title={removeLabel}
      onClick={onRemove}
    >
      <CloseIcon />
    </button>
  );
  if (item.kind === "image") {
    return (
      <span className="ai-attach-item ai-attach-image">
        <img className="ai-attach-thumb" data-testid="ai-attach-thumb" src={attachmentDataUrl(item)} alt={item.name} />
        {remove}
      </span>
    );
  }
  return (
    <span className="ai-attach-item ai-attach-file" title={`${item.name} · ${formatBytes(item.size)}`}>
      <FileIcon />
      <span className="ai-attach-name">{item.name}</span>
      <span className="ai-attach-size">{formatBytes(item.size)}</span>
      {remove}
    </span>
  );
}

/** 待发区 + 附件提示条（都没有时不渲染任何东西）。 */
export function AttachmentStrip({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const pending = useSessionAi(sessionId).pendingAttachments ?? [];
  const notice = useSessionAi(sessionId).attachNotice ?? null;
  const removeAttachment = useAiStore((s) => s.removeAttachment);
  const clearAttachNotice = useAiStore((s) => s.clearAttachNotice);
  return (
    <>
      {notice && (
        <div className="ai-attach-notice" data-testid="ai-attach-notice" role="status">
          <span className="ai-attach-notice-icon">
            <AlertIcon />
          </span>
          <span className="ai-attach-notice-text">{attachNoticeText(t, notice)}</span>
          <button
            type="button"
            className="btn btn-ghost ai-attach-notice-ok"
            data-testid="ai-attach-notice-ok"
            onClick={() => clearAttachNotice(sessionId)}
          >
            {t("ai.attach.ok")}
          </button>
        </div>
      )}
      {pending.length > 0 && (
        <div className="ai-attach-pending" data-testid="ai-attach-pending">
          {pending.map((item) => (
            <PendingItem
              key={item.id}
              item={item}
              onRemove={() => removeAttachment(sessionId, item.id)}
              removeLabel={t("ai.attach.remove", { name: item.name })}
            />
          ))}
        </div>
      )}
    </>
  );
}

/** 输入条上的回形针：点开菜单选「图片 / 文本文件」，由隐藏的文件选择框接手。 */
export function AttachmentPicker({ sessionId, disabled }: { sessionId: string; disabled: boolean }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  // 点到菜单外 / 按 Esc 收起（菜单本身不抢焦点——选择框会自己弹出来）。
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent | TouchEvent) => {
      const target = e.target as Node | null;
      if (target && rootRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("touchstart", onPointerDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("touchstart", onPointerDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const pick = (which: "image" | "file") => {
    setOpen(false);
    (which === "image" ? imageInput : fileInput).current?.click();
  };
  const onPicked = (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = ""; // 同一个文件连选两次也要触发 change
    if (files.length > 0) void addFiles(sessionId, files.map((f) => ({ file: f, name: f.name })));
  };

  return (
    <div className="ai-attach-picker" ref={rootRef}>
      {open && (
        <div className="ai-attach-menu" role="menu" aria-label={t("ai.attach.add")} data-testid="ai-attach-menu">
          <button type="button" role="menuitem" data-testid="ai-attach-pick-image" onClick={() => pick("image")}>
            <ImageIcon />
            {t("ai.attach.pickImage")}
          </button>
          <button type="button" role="menuitem" data-testid="ai-attach-pick-file" onClick={() => pick("file")}>
            <FileIcon />
            {t("ai.attach.pickFile")}
          </button>
        </div>
      )}
      <button
        type="button"
        className="ai-attach-add"
        data-testid="ai-attach-add"
        aria-label={t("ai.attach.add")}
        title={t("ai.attach.add")}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
      >
        <PaperclipIcon />
      </button>
      <input
        ref={imageInput}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        multiple
        hidden
        data-testid="ai-attach-input-image"
        tabIndex={-1}
        aria-hidden="true"
        onChange={onPicked}
      />
      <input
        ref={fileInput}
        type="file"
        accept={TEXT_FILE_ACCEPT}
        multiple
        hidden
        data-testid="ai-attach-input-file"
        tabIndex={-1}
        aria-hidden="true"
        onChange={onPicked}
      />
    </div>
  );
}

/**
 * 拖入预览的标题：会加入几张图片、几个文本文件（两类分开计数；两类都没有 = 没有
 * 可加入的）。
 */
export function dropHoverTitle(
  t: T,
  summary: { images: readonly unknown[]; textFiles: readonly unknown[] },
): string {
  const images = summary.images.length;
  const files = summary.textFiles.length;
  if (images > 0 && files > 0) return t("ai.attach.dropTitleBoth", { images, files });
  if (files > 0) return t("ai.attach.dropTitleFiles", { files });
  if (images > 0) return t("ai.attach.dropTitleImages", { images });
  return t("ai.attach.dropNone");
}

/** 悬停层的内容：标题（会加入几张图片、几个文本文件）+ 不会加入的清单。 */
export interface DropHoverInfo {
  title: string;
  /** 不会加入的文件（已经拼好、本地化）；没有则 null。 */
  skip: string | null;
  /** 这次有没有图片可加入——「图片不经过脱敏」的提醒只在有图片时才说。 */
  images: boolean;
}

/** 拖到面板上时的悬停层（不接鼠标事件）。 */
export function DropOverlay({ info }: { info: DropHoverInfo }) {
  const { t } = useTranslation();
  return (
    <div className="ai-drop-overlay" data-testid="ai-drop-overlay">
      <div className="ai-drop-card">
        <b>{info.title}</b>
        {info.skip && <span>{info.skip}</span>}
        {info.images && <span className="ai-drop-hint">{t("ai.attach.dropHint")}</span>}
      </div>
    </div>
  );
}

/** 发出的用户气泡里的附件：图片缩略图 + 文件标签（文件全文不在这里展开）。 */
export function BubbleAttachments({ attachments }: { attachments: TurnAttachment[] | undefined }) {
  const { t } = useTranslation();
  if (!attachments?.length) return null;
  return (
    <span className="ai-msg-attachments" data-testid="ai-msg-attachments">
      {attachments.map((a, i) =>
        a.kind === "image" ? (
          <img
            key={i}
            className="ai-msg-attachment-image"
            data-testid="ai-msg-attachment-image"
            src={`data:${a.mimeType};base64,${a.data}`}
            alt={t("ai.attach.imageAlt", { name: a.name ?? "" })}
          />
        ) : (
          <span key={i} className="ai-msg-attachment-file" data-testid="ai-msg-attachment-file">
            <FileIcon />
            <span className="ai-attach-name">{a.name}</span>
            <span className="ai-attach-size">{formatBytes(a.size)}</span>
          </span>
        ),
      )}
    </span>
  );
}
