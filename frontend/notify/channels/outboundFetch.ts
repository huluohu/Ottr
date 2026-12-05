// 外发 HTTP 统一收口（2026-10-16「Load failed」修复）：webview 内裸 fetch
// 是跨域请求——webhook API / LLM API 均不带 CORS 头，预检必被浏览器层拦下
// （WebKit 报 TypeError: Load failed；curl/其他工具无同源限制，故「别处可
// 用」）。Tauri 环境改走 tauri-plugin-http（Rust reqwest：无 CORS）；非 Tauri
// （vitest/纯浏览器 dev）回落全局 fetch——provider.test 等既有
// vi.stubGlobal("fetch") 桩零扰动。
//
// 出网范围由 desktop/capabilities/default.json 的 http:default 作用域决定：
// https 任意主机 + **仅本机** http（localhost / 127.0.0.1）——AI 端点与
// 通知渠道共用这一条通道，所以局域网明文地址会被拒（有意收窄，理由见该文件）。
import i18n from "../../i18n";

const IS_TAURI = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

let pluginFetch: typeof fetch | undefined;

async function resolveFetch(): Promise<typeof fetch> {
  if (!IS_TAURI) return globalThis.fetch;
  if (!pluginFetch) {
    const mod = await import("@tauri-apps/plugin-http");
    pluginFetch = mod.fetch as typeof fetch;
  }
  return pluginFetch;
}

/** 插件对「地址不在放行范围内」的报错开头（error.rs：`url not allowed on the
 *  configured scope: <url>`；旧版措辞为 `…on the allowlist`）。 */
const SCOPE_DENIED_RE = /^url not allowed/i;

/** 报错原文里的 URL 只留到路径为止——查询串常带令牌（webhook 的
 *  `access_token`、`?key=` 形态的 API key），不该进通知中心/对话气泡这类
 *  会落库、会截图的文案。 */
function stripUrlQuery(text: string): string {
  return text.replace(/(https?:\/\/[^\s()?]+)\?[^\s)]*/g, "$1?…");
}

/** 请求目标（只到源：协议 + 主机 + 端口），用于报错文案；解析不出返回 null。 */
function originOf(input: RequestInfo | URL): string | null {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

/**
 * tauri-plugin-http 的失败形态归一（2026-12-05 全项目审计）：插件把 Rust 侧
 * 错误序列化成**纯字符串**（error.rs 的 `impl Serialize` → `serialize_str`），
 * 请求被取消时抛的是普通 `Error("Request cancelled")`——都不是浏览器 fetch
 * 的失败形态（网络错 = TypeError；中止 = DOMException AbortError/TimeoutError）。
 * 按类型分支的消费方在打包版里因此全部落空：通知渠道的重试判定只认
 * TypeError → 网络故障一次不重；超时判定只认 DOMException → 用户看到英文
 * 原文「Request canceled」而不是「请求超时」。单测注入的是假 fetch（抛的是
 * 真 TypeError），所以测不出来。这里在唯一出口处归一回浏览器的形态。
 */
export function normalizePluginFetchError(
  e: unknown,
  input: RequestInfo | URL,
  signal?: AbortSignal | null,
): unknown {
  const text = e instanceof Error ? e.message : String(e);
  if (SCOPE_DENIED_RE.test(text)) {
    // 出网范围是有意收窄的：按「配置错」上屏（不重试），文案说明放行范围，
    // 免得被当成「连不上」的故障。
    const origin = originOf(input);
    return new Error(i18n.t("outbound.scopeDenied", { origin: origin ?? stripUrlQuery(text) }));
  }
  if (signal?.aborted) {
    // 信号已中止 = 本次请求作废（原生 fetch 同语义：其后的传输错被中止覆盖）。
    // AbortSignal.timeout 的 reason 是 TimeoutError DOMException，原样透出。
    const reason: unknown = signal.reason;
    return reason instanceof DOMException
      ? reason
      : new DOMException("The operation was aborted.", "AbortError");
  }
  if (e instanceof Error) return e; // 标准库/插件 JS 自身抛出的原生错误：不动
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  return new TypeError(
    i18n.t("outbound.unreachable", {
      target: originOf(input) ?? stripUrlQuery(raw),
      detail: stripUrlQuery(text),
    }),
  );
}

export async function outboundFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  if (!IS_TAURI) return globalThis.fetch(input, init);
  const f = await resolveFetch();
  try {
    return await f(input, init);
  } catch (e) {
    throw normalizePluginFetchError(e, input, init?.signal);
  }
}
