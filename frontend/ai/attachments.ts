// 附件模块（2026-12-18 用户需求「问 Ottr 支持粘贴、拖入和选择图片与文本类文件」）：
// 「问 Ottr」的输入条可以带图片和文本类文件。本文件只放**纯逻辑**——类型判定、
// 上限、读取、拖入预览；界面在 attachmentsUi.tsx，发送流程在 aiStore。
//
// 口径（与给用户的设计一致）：
// * 图片只认 PNG / JPEG / WebP / GIF（Anthropic 与 OpenAI 兼容端点的公共集）；
// * 文本文件按**扩展名**判定为主（Windows 注册表把 .ts 报成 video/mp2t，按 MIME
//   判会误伤），MIME 为 text/* 或无扩展名的常见文件名（Dockerfile / Makefile /
//   .gitignore …）也算；内容前 8KB 出现 NUL 字节 = 二进制 → 拒（扩展名骗人时不
//   把乱码发给模型）；
// * 上限：图片 10 张 / 单张 5 MB，文本文件 5 个 / 单个 512 KB，一次发送合计 8 MB。
//   超限**拒绝那一条**并在输入框上方说明原因，已加入的不受影响（不静默丢弃、
//   也不静默截断）。
//
// 两条读入路径：粘贴 / 选择拿到的是网页里的 File（本文件读）；拖入拿到的是文件
// 路径（系统拖放事件只给路径），图片与文本文件由 Rust 命令读（ai_attach_read_image /
// ai_attach_read_text_file）——它们只认刚刚拖进窗口的路径（见
// desktop/src/commands/ai_attach.rs）。拖入文本文件是 2026-12-21 用户裁定放开的。

/** 一次发送里图片的张数上限。 */
export const MAX_IMAGES = 10;
/** 单张图片的字节数上限。 */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** 一次发送里文本文件的个数上限。 */
export const MAX_FILES = 5;
/** 单个文本文件的字节数上限。 */
export const MAX_FILE_BYTES = 512 * 1024;
/** 一次发送里全部附件的字节合计上限。 */
export const MAX_TOTAL_BYTES = 8 * 1024 * 1024;

export type AttachmentKind = "image" | "file";

/** 发送后挂在用户消息上的图片（base64；不脱敏——图片里的文字看不到）。 */
export interface ImageAttachment {
  kind: "image";
  mimeType: string;
  data: string;
  /** 文件名（撤回到待发区时沿用；气泡的图片说明也用它）。 */
  name?: string;
}

/** 发送后挂在用户消息上的文本文件（content 已脱敏；出网时并入正文）。 */
export interface FileAttachment {
  kind: "file";
  name: string;
  size: number;
  content: string;
}

export type TurnAttachment = ImageAttachment | FileAttachment;

/** 待发区里的一条（发送前）。 */
export interface AttachmentDraft {
  id: string;
  kind: AttachmentKind;
  /** 展示名（文件名；剪贴板图片由调用方起名）。 */
  name: string;
  /** 原始字节数（上限按它算）。 */
  size: number;
  /** 图片：MIME 类型。 */
  mimeType: string;
  /** 图片：base64。 */
  data: string;
  /** 文本文件：内容。 */
  content: string;
}

/** 上限拒绝原因（面板据此挑文案）。 */
export type AttachLimit = "imageCount" | "fileCount" | "imageBytes" | "fileBytes" | "totalBytes";

/** 附件提示的种类：上限五种 + 类型不支持 / 读取失败。 */
export type AttachNoticeKey = AttachLimit | "type" | "read";

/** 输入框上方的附件提示（一条；面板按 key 挑文案，name 是涉及的文件名）。 */
export interface AttachNotice {
  key: AttachNoticeKey;
  name?: string;
}

/** 图片扩展名 → MIME（小写）。表外扩展名不算图片。 */
const IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

/** 文本类扩展名。 */
const TEXT_EXTS = new Set([
  "txt", "log", "md", "markdown", "json", "yaml", "yml", "toml", "ini", "conf", "cfg", "config",
  "env", "properties", "xml", "html", "htm", "csv", "tsv", "sql", "graphql", "proto",
  "sh", "bash", "zsh", "fish", "ps1", "psm1", "bat", "cmd",
  "py", "rb", "go", "rs", "java", "kt", "kts", "c", "h", "cpp", "hpp", "cc", "cs", "swift",
  "js", "jsx", "ts", "tsx", "mjs", "cjs", "vue", "svelte", "php", "lua", "pl", "r", "scala",
  "tf", "hcl", "dockerfile", "makefile", "cmake", "gradle", "lock", "service", "timer", "schema",
]);

/** 文件选择框的 accept（文本类扩展名 + text/*）：只是过滤助手，真正的判定在
 *  isTextFile（用户在系统对话框里切到「所有文件」照样能选）。 */
export const TEXT_FILE_ACCEPT = [...TEXT_EXTS].map((e) => `.${e}`).join(",") + ",text/*";

/** 无扩展名的常见文本文件（整名比对，含点开头）。 */
const TEXT_NAMES = new Set([
  "dockerfile", "makefile", "cmakelists.txt", "license", "readme", "changelog", "codeowners",
  ".gitignore", ".dockerignore", ".npmrc", ".nvmrc", ".editorconfig", ".env", ".bashrc",
  ".bash_profile", ".profile", ".zshrc", ".gitattributes", ".prettierrc", ".eslintrc",
]);

/** 扩展名（小写，无点）；无扩展名返回空串。 */
export function fileExt(name: string): string {
  const base = name.substring(name.lastIndexOf("/") + 1).substring(name.lastIndexOf("\\") + 1);
  const dot = base.lastIndexOf(".");
  return dot <= 0 || dot === base.length - 1 ? "" : base.substring(dot + 1).toLowerCase();
}

/** 文件名是不是支持的图片；是则返回 MIME，否则 null。 */
export function imageMimeType(name: string): string | null {
  return IMAGE_MIME_BY_EXT[fileExt(name)] ?? null;
}

/** 文件名 / MIME 是不是文本类文件。 */
export function isTextFile(name: string, type: string): boolean {
  const base = name.substring(name.lastIndexOf("/") + 1).substring(name.lastIndexOf("\\") + 1);
  if (TEXT_EXTS.has(fileExt(base))) return true;
  if (TEXT_NAMES.has(base.toLowerCase())) return true;
  const mime = type.split(";")[0].trim().toLowerCase();
  return mime.startsWith("text/");
}

/**
 * 加入待发区前的上限校验：能加返回 null，否则返回拒绝原因。
 * 顺序 = 数量 → 单个大小 → 合计（先说最具体、最可操作的那条）。
 */
export function checkAttachmentLimit(
  kind: AttachmentKind,
  size: number,
  existing: readonly { kind: AttachmentKind; size: number }[],
): AttachLimit | null {
  const sameKind = existing.filter((a) => a.kind === kind).length;
  if (kind === "image" && sameKind >= MAX_IMAGES) return "imageCount";
  if (kind === "file" && sameKind >= MAX_FILES) return "fileCount";
  if (kind === "image" && size > MAX_IMAGE_BYTES) return "imageBytes";
  if (kind === "file" && size > MAX_FILE_BYTES) return "fileBytes";
  const total = existing.reduce((sum, a) => sum + a.size, 0) + size;
  if (total > MAX_TOTAL_BYTES) return "totalBytes";
  return null;
}

function readBlob(blob: Blob, mode: "dataUrl" | "buffer"): Promise<string | ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("read failed"));
    reader.onload = () => {
      if (reader.result == null) reject(new Error("read returned nothing"));
      else resolve(reader.result);
    };
    if (mode === "dataUrl") reader.readAsDataURL(blob);
    else reader.readAsArrayBuffer(blob);
  });
}

/** 显示名：调用方给了就用调用方的（剪贴板图片要有个像样的名字），否则取文件自带的。 */
function displayName(blob: Blob, given: string): string {
  if (given.trim() !== "") return given;
  return "name" in blob && typeof (blob as File).name === "string" ? (blob as File).name : "";
}

/** 图片文件 → 待发草稿（base64）。读取失败时 reject（调用方提示，不静默吞）。 */
export async function readImageFile(blob: Blob, givenName: string, id: string): Promise<AttachmentDraft> {
  const name = displayName(blob, givenName);
  const result = await readBlob(blob, "dataUrl");
  const url = String(result);
  const comma = url.indexOf(",");
  const header = comma >= 0 ? url.substring(0, comma) : "";
  const headerMime = /^data:([^;,]+)$/i.exec(header)?.[1]?.toLowerCase() ?? "";
  const mimeType = imageMimeType(name) ?? (headerMime.startsWith("image/") ? headerMime : "image/png");
  return {
    id,
    kind: "image",
    name,
    size: blob.size,
    mimeType,
    data: comma >= 0 ? url.substring(comma + 1) : "",
    content: "",
  };
}

/**
 * 文本文件 → 待发草稿，或以 `{ reject: "type" }` 拒绝（内容含 NUL = 二进制）。
 * 按 UTF-8 解码；非 UTF-8 编码的文件（如 GBK 日志）会出现替换字符——这是已知的
 * 限制，不影响其余内容。
 */
export async function readTextFile(
  blob: Blob,
  givenName: string,
  id: string,
): Promise<{ draft: AttachmentDraft } | { reject: "type" }> {
  const buffer = (await readBlob(blob, "buffer")) as ArrayBuffer;
  const bytes = new Uint8Array(buffer);
  if (bytes.subarray(0, 8192).includes(0)) return { reject: "type" };
  const name = displayName(blob, givenName);
  return {
    draft: {
      id,
      kind: "file",
      name,
      size: blob.size,
      mimeType: "",
      data: "",
      content: new TextDecoder("utf-8").decode(bytes),
    },
  };
}

/** 图片草稿的预览地址（缩略图用；不建 object URL，省掉回收）。 */
export function attachmentDataUrl(a: Pick<AttachmentDraft, "mimeType" | "data">): string {
  return `data:${a.mimeType};base64,${a.data}`;
}

/// 路径里的文件名（两种分隔符都认；拖入的路径用它做显示名与类型判定）。
export function pathBaseName(p: string): string {
  return p.substring(Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\")) + 1);
}

/** 端点报错里「与图片有关」的措辞（各家端点的说法不一，取公共子串）。 */
const IMAGE_ERROR_HINT = /image|vision|multi-?modal|visual|图片|图像|看图/i;

/**
 * 「模型不支持看图」的错误识别（2026-12-18）：请求被端点以 4xx 拒绝、且报错里
 * 提到图片才算。入参是 httpError 拼出的错误文本（`HTTP <状态码>: <端点原文>`）。
 * 只认 4xx——5xx 是端点故障；与图片无关的 400（协议错、超长）不能被误判，
 * 否则真实原因被「不支持看图」掩盖。
 */
export function isImageUnsupportedError(err: unknown): boolean {
  if (typeof err !== "string") return false;
  if (!/^HTTP 4\d\d\b/.test(err)) return false;
  return IMAGE_ERROR_HINT.test(err);
}

/** 拖入预览：把一组路径分成「会加入的图片 / 会加入的文本文件 / 其它」。 */
export function summarizeDroppedPaths(paths: readonly string[]): {
  images: string[];
  textFiles: string[];
  others: string[];
} {
  const images: string[] = [];
  const textFiles: string[] = [];
  const others: string[] = [];
  for (const p of paths) {
    if (imageMimeType(p)) images.push(p);
    else if (isTextFile(pathBaseName(p), "")) textFiles.push(p);
    else others.push(p);
  }
  return { images, textFiles, others };
}
