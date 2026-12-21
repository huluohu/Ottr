// 附件模块测试（2026-12-18「问 Ottr 支持粘贴、拖入和选择图片与文本类文件」）：
//   * 类型判定：图片只认四种格式；文本文件按扩展名 / MIME / 无扩展名惯例判定，
//     内容里有 NUL 字节 = 二进制 → 拒；
//   * 上限：图片 10 张 / 单张 5 MB，文本文件 5 个 / 单个 512 KB，合计 8 MB；
//   * 读取：图片转 base64 草稿、文本文件转文字草稿（失败要显式，不静默吞）。
import { describe, expect, it } from "vitest";
import {
  MAX_FILES,
  MAX_FILE_BYTES,
  MAX_IMAGE_BYTES,
  MAX_TOTAL_BYTES,
  attachmentDataUrl,
  checkAttachmentLimit,
  imageMimeType,
  isTextFile,
  readImageFile,
  readTextFile,
  summarizeDroppedPaths,
} from "./attachments";

const MB = 1024 * 1024;

describe("图片类型判定（只认 PNG / JPEG / WebP / GIF）", () => {
  it("按扩展名得出 MIME，大小写不敏感", () => {
    expect(imageMimeType("a.png")).toBe("image/png");
    expect(imageMimeType("A.JPG")).toBe("image/jpeg");
    expect(imageMimeType("photo.jpeg")).toBe("image/jpeg");
    expect(imageMimeType("x.webp")).toBe("image/webp");
    expect(imageMimeType("x.gif")).toBe("image/gif");
  });

  it("其它格式与伪装文件不算图片（SVG / BMP / HEIC / 无扩展名）", () => {
    expect(imageMimeType("icon.svg")).toBeNull();
    expect(imageMimeType("old.bmp")).toBeNull();
    expect(imageMimeType("IMG_1.heic")).toBeNull();
    expect(imageMimeType("screenshot")).toBeNull();
    expect(imageMimeType("report.png.pdf")).toBeNull();
  });
});

describe("文本文件判定", () => {
  it("常见日志 / 配置 / 代码扩展名算文本", () => {
    for (const n of ["app.log", "deploy.yaml", "server.ts", "main.py", "notes.md", "data.csv", "config.ini"]) {
      expect(isTextFile(n, "")).toBe(true);
    }
  });

  it("Windows 把 .ts 报成视频类型时仍按扩展名认作文本", () => {
    expect(isTextFile("app.ts", "video/mp2t")).toBe(true);
  });

  it("MIME 是 text/* 时无扩展名也算文本", () => {
    expect(isTextFile("README", "text/plain")).toBe(true);
  });

  it("无扩展名、无 MIME 的常见文件名算文本", () => {
    for (const n of ["Dockerfile", "Makefile", ".gitignore", ".bashrc", ".env"]) {
      expect(isTextFile(n, "")).toBe(true);
    }
  });

  it("二进制与未知类型不算文本", () => {
    expect(isTextFile("report.pdf", "application/pdf")).toBe(false);
    expect(isTextFile("archive.zip", "application/zip")).toBe(false);
    expect(isTextFile("blob.bin", "application/octet-stream")).toBe(false);
    expect(isTextFile("photo.png", "image/png")).toBe(false);
  });
});

describe("加入待发区前的上限校验", () => {
  const images = (n: number, size = 1000) => Array.from({ length: n }, () => ({ kind: "image" as const, size }));

  it("第 10 张图片可以加，第 11 张被数量上限拦住", () => {
    expect(checkAttachmentLimit("image", 1000, images(9))).toBeNull();
    expect(checkAttachmentLimit("image", 1000, images(10))).toBe("imageCount");
  });

  it("第 5 个文本文件可以加，第 6 个被数量上限拦住", () => {
    const files = (n: number) => Array.from({ length: n }, () => ({ kind: "file" as const, size: 100 }));
    expect(checkAttachmentLimit("file", 100, files(4))).toBeNull();
    expect(checkAttachmentLimit("file", 100, files(MAX_FILES))).toBe("fileCount");
  });

  it("单张图片 5 MB 是上限，超过被拦", () => {
    expect(checkAttachmentLimit("image", MAX_IMAGE_BYTES, [])).toBeNull();
    expect(checkAttachmentLimit("image", MAX_IMAGE_BYTES + 1, [])).toBe("imageBytes");
  });

  it("单个文本文件 512 KB 是上限，超过被拦", () => {
    expect(checkAttachmentLimit("file", MAX_FILE_BYTES, [])).toBeNull();
    expect(checkAttachmentLimit("file", MAX_FILE_BYTES + 1, [])).toBe("fileBytes");
  });

  it("合计 8 MB 是上限：单看每个附件都不超，加起来超了也拦", () => {
    // 4 张 1.9 MB 的图已在待发区（7.6 MB），再加 1 张 1 MB 的 → 8.6 MB
    expect(checkAttachmentLimit("image", 1 * MB, images(4, Math.round(1.9 * MB)))).toBe("totalBytes");
    expect(MAX_TOTAL_BYTES).toBe(8 * MB);
  });

  it("数量上限先于大小上限：第 11 张即使很小也报数量", () => {
    expect(checkAttachmentLimit("image", 1, images(10))).toBe("imageCount");
  });
});

describe("读取文件", () => {
  it("图片文件读成 base64 草稿", async () => {
    const bytes = new Uint8Array([137, 80, 78, 71]);
    const draft = await readImageFile(new Blob([bytes]), "shot.png", "a1");
    expect(draft).toMatchObject({ id: "a1", kind: "image", name: "shot.png", mimeType: "image/png", size: 4 });
    expect(draft.data).toBe("iVBORw==");
    expect(attachmentDataUrl(draft)).toBe("data:image/png;base64,iVBORw==");
  });

  it("文本文件读成文字草稿（保留换行，不截断）", async () => {
    const text = "apiVersion: v1\nkind: Pod\n";
    const res = await readTextFile(new Blob([text]), "deploy.yaml", "f1");
    expect(res).toMatchObject({
      draft: { id: "f1", kind: "file", name: "deploy.yaml", size: text.length, content: text },
    });
  });

  it("内容里有 NUL 字节 = 二进制 → 拒绝（不把乱码发给模型）", async () => {
    const res = await readTextFile(new Blob([new Uint8Array([0x50, 0x4b, 0x00, 0x01, 0x41])]), "x.log", "f2");
    expect(res).toEqual({ reject: "type" });
  });
});

describe("拖入预览（松手前告诉用户哪些会加入、哪些不会）", () => {
  it("图片与文本文件分别计数（2026-12-21 放开拖入文本文件），其它文件列为不会加入", () => {
    expect(summarizeDroppedPaths(["/tmp/a.png", "/tmp/b.jpg", "/tmp/notes.pdf", "/tmp/server.log"])).toEqual({
      images: ["/tmp/a.png", "/tmp/b.jpg"],
      textFiles: ["/tmp/server.log"],
      others: ["/tmp/notes.pdf"],
    });
  });

  it("单个文本文件的上限是 512 KB（后端 ai_attach.rs 的 MAX_FILE_BYTES 同值，那边也有同样一条）", () => {
    expect(MAX_FILE_BYTES).toBe(512 * 1024);
  });

  it("目录与无扩展名文件不算图片", () => {
    expect(summarizeDroppedPaths(["/home/me/Pictures", "Makefile"]).images).toEqual([]);
  });
});
