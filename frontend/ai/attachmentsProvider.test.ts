// 图片在两家协议面上的编码 + 「模型不支持看图」的错误识别（2026-12-18 附件功能）。
//   * OpenAI 兼容面：带图片的 user 消息 content 从字符串变成分段数组（text + image_url）；
//   * Anthropic 面：content 变成分段数组（text + image/base64）；
//   * 不带图片的消息一律保持原样（既有行为零变化）；
//   * 错误识别：4xx 且报错里提到图片才算「不支持看图」——其它 400（协议错、超长）
//     不能被误判，否则真实原因被掩盖。
import { describe, expect, it } from "vitest";
import { encodeAnthropicMessages } from "./anthropic";
import { isImageUnsupportedError } from "./attachments";
import { encodeOpenAiMessages } from "./openai";

const IMG = { mimeType: "image/png", data: "iVBORw0KGgo=" };

describe("OpenAI 兼容面：带图片的 user 消息", () => {
  it("文字 + 图片 → text 段 + data URL 的 image_url 段", () => {
    expect(
      encodeOpenAiMessages([{ role: "user", content: "这个报错是什么原因？", images: [IMG] }]),
    ).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "这个报错是什么原因？" },
          { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
        ],
      },
    ]);
  });

  it("没有文字时 text 段用占位词（空 text 段会被部分端点拒）", () => {
    const out = encodeOpenAiMessages([{ role: "user", content: "", images: [IMG] }]) as {
      content: { type: string; text?: string }[];
    }[];
    expect(out[0].content[0]).toEqual({ type: "text", text: "(image)" });
  });

  it("多张图片按顺序各一段", () => {
    const out = encodeOpenAiMessages([
      { role: "user", content: "对比", images: [IMG, { mimeType: "image/jpeg", data: "AAA" }] },
    ]) as { content: { type: string }[] }[];
    expect(out[0].content.map((p) => p.type)).toEqual(["text", "image_url", "image_url"]);
  });

  it("不带图片的消息保持字符串 content（既有行为不变）", () => {
    expect(encodeOpenAiMessages([{ role: "user", content: "你好" }])).toEqual([
      { role: "user", content: "你好" },
    ]);
    expect(encodeOpenAiMessages([{ role: "user", content: "你好", images: [] }])).toEqual([
      { role: "user", content: "你好" },
    ]);
  });
});

describe("Anthropic 面：带图片的 user 消息", () => {
  it("文字 + 图片 → text 块 + base64 image 块", () => {
    expect(
      encodeAnthropicMessages([{ role: "user", content: "这个报错是什么原因？", images: [IMG] }]),
    ).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "这个报错是什么原因？" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } },
        ],
      },
    ]);
  });

  it("没有文字时 text 块用占位词", () => {
    const out = encodeAnthropicMessages([{ role: "user", content: "", images: [IMG] }]) as {
      content: { type: string; text?: string }[];
    }[];
    expect(out[0].content[0]).toEqual({ type: "text", text: "(image)" });
  });

  it("不带图片的消息保持字符串 content（既有行为不变）", () => {
    expect(encodeAnthropicMessages([{ role: "user", content: "你好" }])).toEqual([
      { role: "user", content: "你好" },
    ]);
  });
});

describe("「模型不支持看图」的错误识别", () => {
  it("4xx 且报错提到图片 → 是", () => {
    expect(isImageUnsupportedError("HTTP 400: Invalid value: 'image_url'. Supported values are: 'text'")).toBe(true);
    expect(isImageUnsupportedError('HTTP 400: {"error":{"message":"the model does not support images"}}')).toBe(true);
    expect(isImageUnsupportedError("HTTP 422: this is a vision request but the model is text-only")).toBe(true);
    expect(isImageUnsupportedError("HTTP 400: 当前模型不支持图片输入")).toBe(true);
  });

  it("4xx 但报错与图片无关 → 不是（协议错 / 超长 / 鉴权各有各的处理）", () => {
    expect(isImageUnsupportedError("HTTP 400: [1214] messages 参数非法")).toBe(false);
    expect(isImageUnsupportedError("HTTP 400: context length exceeded")).toBe(false);
    expect(isImageUnsupportedError("HTTP 401: invalid api key")).toBe(false);
  });

  it("5xx 即使提到图片也不算（是端点故障，不是能力问题）", () => {
    expect(isImageUnsupportedError("HTTP 500: failed to process image")).toBe(false);
  });

  it("非字符串 / 空值 → 不是", () => {
    expect(isImageUnsupportedError(undefined)).toBe(false);
    expect(isImageUnsupportedError(new Error("HTTP 400: image"))).toBe(false);
    expect(isImageUnsupportedError("")).toBe(false);
  });
});
