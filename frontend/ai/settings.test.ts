// AI settings 读写测试（T13）：默认值回落 / 钳制 / secrets 键名约定。
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { invoke } from "@tauri-apps/api/core";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import {
  DEFAULT_AUTO_MAX_DURATION_SECS,
  DEFAULT_AUTO_MAX_STEPS,
  DEFAULT_EXEC_TIMEOUT_SECS,
  DEFAULT_MAX_TOKENS,
  activeProvider,
  apiKeySecretKey,
  loadAiSettings,
  saveAiSummaryEnabled,
  saveAiCompactionEnabled,
} from "./settings";
import type { ProviderMeta } from "./openai";

const mockedInvoke = invoke as unknown as Mock;

beforeEach(() => {
  mockedInvoke.mockReset();
});

function settingForKey(key: string, value: unknown) {
  mockedInvoke.mockImplementation((_cmd: string, args: { key: string }) =>
    args?.key === key ? Promise.resolve(value) : Promise.resolve(null),
  );
}

describe("loadAiSettings", () => {
  it("全空 settings → 全默认", async () => {
    mockedInvoke.mockResolvedValue(null);
    const s = await loadAiSettings();
    expect(s).toEqual({
      enabled: true,
      summaryEnabled: true, // BL-510④：纪要独立开关默认开
      maxTokens: DEFAULT_MAX_TOKENS,
      providers: [],
      redaction: { hostname: true, custom: [] },
      // 执行护栏三键（2026-11-04 第三步）：缺省值与 Rust 侧同值
      execTimeoutSecs: DEFAULT_EXEC_TIMEOUT_SECS,
      autoMaxSteps: DEFAULT_AUTO_MAX_STEPS,
      autoMaxDurationSecs: DEFAULT_AUTO_MAX_DURATION_SECS,
      compactionEnabled: true, // 2026-12-18：对话过长时自动压缩上下文，默认开
    });
  });

  it("providers/redaction 原样透传；enabled=false 生效", async () => {
    const providers = [
      { id: "p1", name: "DeepSeek", kind: "openai-compatible", baseURL: "https://api.deepseek.com", model: "deepseek-chat" },
    ];
    const redaction = { hostname: false, custom: [{ name: "rid", pattern: "R\\d+", enabled: true }] };
    settingForKey("ai.enabled", false);
    mockedInvoke.mockImplementation((_cmd: string, args: { key: string }) => {
      if (args?.key === "ai_providers") return Promise.resolve(providers);
      if (args?.key === "redaction") return Promise.resolve(redaction);
      if (args?.key === "ai.enabled") return Promise.resolve(false);
      return Promise.resolve(null);
    });
    const s = await loadAiSettings();
    expect(s.providers).toEqual(providers);
    expect(s.redaction).toEqual(redaction);
    expect(s.enabled).toBe(false);
    expect(s.summaryEnabled).toBe(true); // 未配置 → 默认开
  });

  it("ai.summary.enabled 键读写（BL-510④）：false 生效 / 坏值回落默认", async () => {
    settingForKey("ai.summary.enabled", false);
    expect((await loadAiSettings()).summaryEnabled).toBe(false);
    for (const bad of ["yes", 1, null]) {
      mockedInvoke.mockReset();
      settingForKey("ai.summary.enabled", bad);
      expect((await loadAiSettings()).summaryEnabled).toBe(true);
    }
    mockedInvoke.mockReset();
    await saveAiSummaryEnabled(false);
    const call = mockedInvoke.mock.calls.find(([c]) => c === "settings_set");
    expect(call?.[1]).toMatchObject({ key: "ai.summary.enabled", value: false });
  });

  it("ai.compaction.enabled 键读写（2026-12-18 上下文压缩）：false 生效 / 坏值回落默认开", async () => {
    settingForKey("ai.compaction.enabled", false);
    expect((await loadAiSettings()).compactionEnabled).toBe(false);
    for (const bad of ["no", 0, null]) {
      settingForKey("ai.compaction.enabled", bad);
      expect((await loadAiSettings()).compactionEnabled).toBe(true);
    }
    mockedInvoke.mockReset();
    await saveAiCompactionEnabled(false);
    const call = mockedInvoke.mock.calls[0];
    expect(call?.[0]).toBe("settings_set");
    expect(call?.[1]).toMatchObject({ key: "ai.compaction.enabled", value: false });
  });

  it("maxTokens 钳制：>8192/负值/非数 → 默认", async () => {
    for (const bad of [999999, -5, 0, "x"]) {
      mockedInvoke.mockReset();
      settingForKey("ai.max_tokens", bad);
      expect((await loadAiSettings()).maxTokens).toBe(DEFAULT_MAX_TOKENS);
    }
  });

  it("单项读取失败（reject）不拖垮整体", async () => {
    mockedInvoke.mockImplementation((_cmd: string, args: { key: string }) =>
      args?.key === "redaction" ? Promise.reject(new Error("boom")) : Promise.resolve(null),
    );
    const s = await loadAiSettings();
    expect(s.redaction).toEqual({ hostname: true, custom: [] });
    expect(s.enabled).toBe(true);
  });
});

describe("apiKeySecretKey", () => {
  it("键名约定 ai.apikey.<id>", () => {
    expect(apiKeySecretKey("prov-1")).toBe("ai.apikey.prov-1");
  });
});

// activeProvider（2026-10-16 用户需求：provider 启用/禁用）：可用性口径 =
// enabled !== false（旧数据无字段视为启用）；列表序 = 默认优先序。
describe("activeProvider（provider 启用/禁用选择器）", () => {
  const mk = (id: string, enabled?: boolean): ProviderMeta => ({
    id,
    name: id,
    kind: "openai-compatible",
    baseURL: "https://example.com/v1",
    model: "m",
    ...(enabled !== undefined ? { enabled } : {}),
  });

  it("无 provider → null", () => {
    expect(activeProvider([])).toBeNull();
  });

  it("无 enabled 字段（旧数据）→ 视为启用，取首个", () => {
    expect(activeProvider([mk("p1"), mk("p2")])?.id).toBe("p1");
  });

  it("首个禁用 → 取首个未禁用的（列表序 = 默认优先序）", () => {
    expect(activeProvider([mk("p1", false), mk("p2"), mk("p3")])?.id).toBe("p2");
  });

  it("全部禁用 → null", () => {
    expect(activeProvider([mk("p1", false), mk("p2", false)])).toBeNull();
  });

  it("enabled: true 显式在场 → 启用", () => {
    expect(activeProvider([mk("p1", true)])?.id).toBe("p1");
  });
});
