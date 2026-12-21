// AIProvider 接口（Task 13，spec §6 AI 服务层）：
//   * BYOK 直连——请求从 webview 直接 fetch 用户配置的端点，**无 Ottr 中转**
//     （tauri.conf CSP=null 现状不限制 connect-src，见 task-13-report CSP 记录）；
//   * 流式 = AsyncIterable<ChatDelta>；abort 走标准 AbortSignal（面板取消 =
//     controller.abort()，fetch/reader 以 AbortError 断开）；
//   * 三实现：OpenAICompatibleProvider（一个类覆盖 OpenAI/DeepSeek/Ollama 等
//     任意兼容端点）/ AnthropicProvider / MockProvider（测试）；
//   * baseURL 约定：OpenAI 兼容 = 已含版本前缀的根（如 https://api.openai.com/v1、
//     https://api.deepseek.com,http://localhost:11434/v1），本层只追加
//     /chat/completions；Anthropic = https://api.anthropic.com，本层追加 /v1/messages。
//   * 工具调用（批次五 P2）：ChatRequest.tools + 消息里的 toolCalls/tool 轮，
//     两家协议面的编码差异在各自 provider 内换算；**端点不支持工具时自动降级
//     为普通对话**（工具是增强项，不能反过来把 AI 功能搞挂）。
import { AnthropicProvider } from "./anthropic";
import { MockProvider } from "./mock";
import { OpenAICompatibleProvider, type ProviderMeta } from "./openai";

export { AnthropicProvider } from "./anthropic";
export { MockProvider } from "./mock";
export { OpenAICompatibleProvider } from "./openai";
export type { ProviderMeta } from "./openai";

/** 工具定义（provider 中立）：名字 + 描述 + JSON Schema 入参。 */
export interface ChatTool {
  name: string;
  description: string;
  /** JSON Schema（对象形态；各家协议面的字段名差异在 provider 内换算）。 */
  parameters: unknown;
}

/** 一次工具调用（流式碎片拼装后的完整形态）。 */
export interface ToolCall {
  /** 调用 id（OpenAI 兼容面 = tool_call id；Anthropic = tool_use id）。 */
  id: string;
  /** 工具名（provider 中立名——MCP 侧为 `mcp__<server>__<tool>`）。 */
  name: string;
  /** 参数 JSON 文本（流式碎片拼装后的完整形态）。 */
  arguments: string;
}

/** 用户消息里的一张图片（base64；协议面编码在各自 provider 内换算）。 */
export interface ChatImagePart {
  /** MIME 类型（image/png | image/jpeg | image/webp | image/gif）。 */
  mimeType: string;
  /** base64（不带 data: 前缀）。 */
  data: string;
}

/** 用户消息只有图片、没有文字时，text 段用的占位词（空 text 段会被部分端点拒）。 */
export const IMAGE_ONLY_TEXT = "(image)";

/**
 * 单条消息（system 走 ChatRequest.system 单列——Anthropic 的 system 是顶层参数）。
 *
 * 角色扩到三种以承载工具轮；**既有的 `{ role: "user" | "assistant"; content: string }`
 * 写法原样可用**（工具相关字段皆为可选）。
 */
export interface ChatMessage {
  role: "user" | "assistant" | "tool";
  content: string;
  /**
   * user 轮携带的图片（2026-12-18 附件功能）。只在 user 轮出现；不带图片时
   * 字段缺省，content 仍是字符串——不带图片的消息在两家协议面上的形态零变化。
   */
  images?: ChatImagePart[];
  /** assistant 轮：它发起的工具调用（id/name/arguments 齐）。 */
  toolCalls?: ToolCall[];
  /** tool 轮：对应哪次调用（call id）。 */
  toolCallId?: string;
  /** tool 轮：工具名（展示与还原用；协议面不用）。 */
  toolName?: string;
}

export interface ChatRequest {
  /** 系统提示词（诊断/解释场景的 i18n 模板）。 */
  system?: string;
  messages: ChatMessage[];
  /** 单请求 token 上限（成本护栏，settings ai.max_tokens，默认 1024）。 */
  maxTokens: number;
  /** 可用工具（**增强项**：端点不支持时 provider 自动降级为普通对话）。 */
  tools?: ChatTool[];
  /** 停止序列（可选；NL→命令场景钉「只输出一条命令」——模型一碰到即收口，
   * 端点侧兜底，客户端 sanitize 仍兜不服从的端点）。各实现的请求字段名
   * 差异在各自 provider 内换算（OpenAI `stop` / Anthropic `stop_sequences`）。 */
  stop?: string[];
  /** 取消信号（面板 abort）。 */
  signal?: AbortSignal;
}

/** Token 用量（端点回传；拿不到时为 undefined——UI 降级为只显示模型名）。 */
export interface ChatUsage {
  /** 输入 token（prompt tokens）。 */
  inputTokens: number;
  /** 输出 token（completion tokens）。 */
  outputTokens: number;
}

/**
 * 流式增量。
 *
 * `usage` / `model` / `finishReason` 均为**可选**——端点不一定回（部分
 * OpenAI 兼容端点需显式 `stream_options.include_usage` 才有；Anthropic 的
 * 用量分散在 message_start / message_delta 两个事件里）。拿不到就是
 * undefined，**不得因此报错**——透明化是增强项，不能反过来把 AI 功能搞挂。
 */
export interface ChatDelta {
  text: string;
  /** 累计用量（拿到即最终值）。 */
  usage?: ChatUsage;
  /** 端点回传的模型名（缺失时调用方回落 settings 快照里的 model）。 */
  model?: string;
  /** 停止原因（end_turn / max_tokens / stop / length）。 */
  finishReason?: string;
  /**
   * 本轮新增的工具调用（流式碎片由 provider 内部按 index 拼装，**消费面只拿
   * 完整形态**；无工具调用 = 不带此字段）。
   */
  toolCalls?: ToolCall[];
}

/** Provider 实例（工厂入参 = 设置页元数据 + vault secrets 出库的明文 key）。 */
export interface AIProvider {
  /** 流式对话（诊断/解释场景唯一消费面）。 */
  chat(req: ChatRequest): AsyncIterable<ChatDelta>;
  /** 连通性自检（设置页「测试连接」）：非流式一发，返回模型回文；失败 reject
   * 带端点错误（HTTP 状态 + error.message）。 */
  testConnection(): Promise<string>;
}

/** provider 工厂：meta.kind 分派到对应实现；apiKey 明文只经本调用注入
 * （出库自 vault secrets，随请求头存活，不落任何全局）。kind "mock"（测试
 * 端点，批次三 T3）按 openai 兼容走协议——mock 语义只在设置页徽标（测试端点
 * 通常就是本地起一个 OpenAI 兼容假服务，见 BL-503 的 mock AI 脚本）。 */
export function createProvider(meta: ProviderMeta, apiKey: string): AIProvider {
  switch (meta.kind) {
    case "anthropic":
      return new AnthropicProvider(meta.baseURL, apiKey, meta.model);
    default:
      return new OpenAICompatibleProvider(meta.baseURL, apiKey, meta.model);
  }
}

/** 测试/无后端场景的工厂直通（mock 不需要 key）。 */
export function createMockProvider(script: string | string[]): MockProvider {
  return new MockProvider(script);
}
