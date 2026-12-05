// 出网收口单测（2026-12-05 全项目审计）：tauri-plugin-http 把失败序列化成
// **纯字符串**、取消请求抛普通 Error——都不是浏览器 fetch 的失败形态。出口处
// 必须归一（网络错 = TypeError、中止 = DOMException），否则通知渠道的重试判定
// 与超时文案在打包版里全部落空（既有单测注入假 fetch、抛的是真 TypeError，
// 测不出来）。
//
// Tauri 形态靠 window.__TAURI_INTERNALS__ 探测（模块加载时求值）：本文件顶层
// 先立标志，被测模块一律**动态 import**（静态 import 会被提升到标志之前）；
// 插件包用 vi.mock 顶替，其 fetch 按插件真实行为拒绝（拒绝值 = 字符串）。
import i18n from "../../i18n";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));

const TAURI_FLAG = "__TAURI_INTERNALS__";
const testWindow = window as unknown as { __TAURI_INTERNALS__?: object };
testWindow[TAURI_FLAG] = {};

const URL_WITH_TOKEN = "https://hooks.example.com/robot/send?access_token=T0KEN";
const LAN_URL = "http://192.168.1.20:8080/hook?token=abc";

/** 被测模块（同一批实例；outboundFetch 的探测在首次 import 时求值）。 */
async function load() {
  const ob = await import("./outboundFetch");
  const { defaultDeps, toDeliveryError } = await import("./types");
  const { withRetry } = await import("./retry");
  const { createWebhookChannel } = await import("./webhook");
  return { ...ob, defaultDeps, toDeliveryError, withRetry, createWebhookChannel };
}

/** 当前这一份插件 mock（vi.resetModules 之后引用会换新，每次现取）。 */
async function pluginMock() {
  const mod = await import("@tauri-apps/plugin-http");
  return vi.mocked(mod.fetch);
}

const abortedSignal = (reason?: unknown): AbortSignal =>
  ({ aborted: true, reason }) as AbortSignal;

const event = () => ({
  kind: "alert" as const,
  severity: "warning" as const,
  host_id: 7,
  title_key: "alert.title.disk",
  body: "web-01 disk / at 91%",
  payload: { rule_id: 1, channel_ids: [3] },
});

afterEach(async () => {
  (await pluginMock()).mockReset();
});

describe("normalizePluginFetchError（插件失败形态 → 浏览器 fetch 形态）", () => {
  it("地址不在放行范围 → 普通错误（不重试），文案带源、不带路径与查询串", async () => {
    const { normalizePluginFetchError } = await load();
    const { isRetryableDeliveryError } = await import("./retry");
    const out = normalizePluginFetchError(
      `url not allowed on the configured scope: ${LAN_URL}`,
      LAN_URL,
      undefined,
    ) as Error;
    expect(out).toBeInstanceOf(Error);
    expect(out).not.toBeInstanceOf(TypeError);
    expect(isRetryableDeliveryError(out)).toBe(false);
    expect(out.message).toBe(
      i18n.t("outbound.scopeDenied", { origin: "http://192.168.1.20:8080" }),
    );
    expect(out.message).not.toContain("token=abc");
  });

  it("信号已中止 + 插件抛字符串「Request canceled」→ AbortError DOMException", async () => {
    const { normalizePluginFetchError } = await load();
    const out = normalizePluginFetchError("Request canceled", URL_WITH_TOKEN, abortedSignal()) as
      | DOMException
      | undefined;
    expect(out).toBeInstanceOf(DOMException);
    expect(out?.name).toBe("AbortError");
  });

  it("信号已中止 + 起飞前检查抛的 Error(\"Request cancelled\") → 同样归一为中止", async () => {
    const { normalizePluginFetchError } = await load();
    const out = normalizePluginFetchError(
      new Error("Request cancelled"),
      URL_WITH_TOKEN,
      abortedSignal(),
    ) as DOMException | undefined;
    expect(out).toBeInstanceOf(DOMException);
    expect(out?.name).toBe("AbortError");
  });

  it("超时信号（reason = TimeoutError）→ 原样透出，并落到「请求超时」文案", async () => {
    const { normalizePluginFetchError, toDeliveryError } = await load();
    const reason = new DOMException("signal timed out", "TimeoutError");
    const out = normalizePluginFetchError("Request canceled", URL_WITH_TOKEN, abortedSignal(reason));
    expect(out).toBe(reason);
    expect(toDeliveryError(out)).toEqual(new Error(i18n.t("notify.sendTimeout")));
  });

  it("网络错字符串 → TypeError（可重试）；URL 的查询串（常带令牌）不进文案", async () => {
    const { normalizePluginFetchError } = await load();
    const { isRetryableDeliveryError } = await import("./retry");
    const out = normalizePluginFetchError(
      `error sending request for url (${URL_WITH_TOKEN}): tcp connect error`,
      URL_WITH_TOKEN,
      undefined,
    ) as TypeError;
    expect(out).toBeInstanceOf(TypeError);
    expect(isRetryableDeliveryError(out)).toBe(true);
    expect(out.message).toBe(
      i18n.t("outbound.unreachable", {
        target: "https://hooks.example.com",
        detail: "error sending request for url (https://hooks.example.com/robot/send?…): tcp connect error",
      }),
    );
    expect(out.message).not.toContain("T0KEN");
  });

  it("范围拒绝优先于中止（两者同时成立时按配置错上屏）", async () => {
    const { normalizePluginFetchError } = await load();
    const out = normalizePluginFetchError(
      `url not allowed on the configured scope: ${LAN_URL}`,
      LAN_URL,
      abortedSignal(),
    ) as Error;
    expect(out).not.toBeInstanceOf(DOMException);
    expect(out.message).toContain("http://192.168.1.20:8080");
  });

  it("已有的原生错误对象不动（同引用透出）", async () => {
    const { normalizePluginFetchError } = await load();
    const native = new RangeError("boom");
    expect(normalizePluginFetchError(native, URL_WITH_TOKEN, undefined)).toBe(native);
  });
});

describe("outboundFetch（Tauri 形态，插件被顶替）——按打包版的真实失败形态走", () => {
  it("网络错（插件抛字符串）→ 重试三次退避后成功；退避序列 1s/4s/16s", async () => {
    const fetchMock = await pluginMock();
    let calls = 0;
    fetchMock.mockImplementation(async () => {
      calls += 1;
      if (calls <= 3) {
        return Promise.reject(
          `error sending request for url (${URL_WITH_TOKEN}): tcp connect error`,
        );
      }
      return new Response(null, { status: 204 });
    });
    const { withRetry, createWebhookChannel } = await load();
    const seen: number[] = [];
    const onGiveUp = vi.fn();
    const onDelivered = vi.fn();
    const ch = withRetry(createWebhookChannel({ url: URL_WITH_TOKEN }, {}), {
      delay: async (ms) => {
        seen.push(ms);
      },
      onGiveUp,
      onDelivered,
    });
    await ch.send(event());
    await ch.flush();
    expect(calls).toBe(4); // 首发 + 三次重试
    expect(seen).toEqual([1000, 4000, 16000]);
    expect(onGiveUp).not.toHaveBeenCalled();
    expect(onDelivered).toHaveBeenCalledTimes(1);
  });

  it("地址不在放行范围 → 不重试，终局回执的文案说明放行范围", async () => {
    const fetchMock = await pluginMock();
    let calls = 0;
    fetchMock.mockImplementation(async () => {
      calls += 1;
      return Promise.reject(`url not allowed on the configured scope: ${LAN_URL}`);
    });
    const { withRetry, createWebhookChannel } = await load();
    const onGiveUp = vi.fn();
    const ch = withRetry(createWebhookChannel({ url: LAN_URL }, {}), {
      delay: async () => {},
      onGiveUp,
      onDelivered: vi.fn(),
    });
    await ch.send(event());
    await ch.flush();
    expect(calls).toBe(1);
    expect(onGiveUp).toHaveBeenCalledTimes(1);
    const report = onGiveUp.mock.calls[0][0] as { error: string };
    expect(report.error).toContain("http://192.168.1.20:8080");
    expect(report.error).not.toContain("token=abc");
  });

  it("非 Tauri 形态：直接走全局 fetch，拒绝原样透出（不归一）", async () => {
    delete testWindow[TAURI_FLAG];
    vi.resetModules();
    try {
      const native = new TypeError("Load failed");
      const stub = vi.fn().mockRejectedValue(native);
      vi.stubGlobal("fetch", stub);
      try {
        const { outboundFetch } = await import("./outboundFetch");
        await expect(outboundFetch(URL_WITH_TOKEN, {})).rejects.toBe(native);
        expect(stub).toHaveBeenCalledWith(URL_WITH_TOKEN, {});
      } finally {
        vi.unstubAllGlobals();
      }
    } finally {
      testWindow[TAURI_FLAG] = {};
      vi.resetModules();
    }
  });
});
