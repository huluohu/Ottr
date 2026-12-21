// AI 设置读写（Task 13）：BYOK provider 列表 / 脱敏配置 / 诊断开关 / 成本护栏，
// 真源 = vault settings（明文 JSON 面）+ vault secrets（api key 密文面）。
// settings 键面（T13 裁定）：
//   ai_providers  — ProviderMeta[]（**不含 apiKey**；key 走 secrets）
//   redaction     — { hostname: boolean; custom: RedactRule[] }
//   ai.enabled    — 诊断自动触发总开关（默认 true）
//   ai.max_tokens — 单请求上限（默认 1024，Rust 写入侧 ≤8192 校验）
//   ai.summary.enabled — 会话纪要独立开关（BL-510④ 清偿，默认 true）；
//   ai.compaction.enabled — 对话过长时自动压缩上下文（2026-12-18，默认 true）；
//     ai.enabled 语义 = 「命令失败自动诊断」，不管纪要链（summary.ts 同口径）
//   ai.exec.timeout_secs / ai.auto.max_steps / ai.auto.max_duration_secs
//     — 执行护栏三键（2026-11-04 第三步：自动档）。写入侧范围校验在 Rust
//     （settings.rs），前端只读 + 展示；缺省值与 Rust 侧常量同值。
import { vaultApi } from "../vault/api";
import type { ProviderMeta } from "./openai";
import type { RedactRule } from "./redact";

/** AI 诊断输出尾部取多少字节（spec §6 定值 8KB）。 */
export const TAIL_BYTES = 8 * 1024;

/** 单请求 token 上限缺省与硬上限（与 Rust AI_MAX_TOKENS_LIMIT=393216 同口径；
 *  2026-12-03 适配推理模型与各家模型上限（GLM-4.6 128K / DeepSeek 384K）：
 *  从 1024/8192 上调缺省 4096；按模型精配走 ProviderMeta.maxTokens）。 */
export const DEFAULT_MAX_TOKENS = 4096;
export const AI_MAX_TOKENS_LIMIT = 393216;

/** 执行护栏缺省值（与 Rust 侧 settings.rs 的缺省同值）。
 *  写入侧范围：超时 5..=300s、步数 1..=100、总时长 30..=3600s。 */
export const DEFAULT_EXEC_TIMEOUT_SECS = 30;
export const DEFAULT_AUTO_MAX_STEPS = 10;
export const DEFAULT_AUTO_MAX_DURATION_SECS = 300;

export interface RedactionConfig {
  /** 主机名规则开关（默认开；其余默认规则恒开——IP/密码/邮箱无争议面）。 */
  hostname: boolean;
  /** 自定义规则（正则源串；保存前由设置页预检编译）。 */
  custom: RedactRule[];
}

export const DEFAULT_REDACTION: RedactionConfig = { hostname: true, custom: [] };

export interface AiSettings {
  enabled: boolean;
  /** 会话纪要独立开关（BL-510④；与 ai.enabled 诊断开关互不管辖）。 */
  summaryEnabled: boolean;
  maxTokens: number;
  providers: ProviderMeta[];
  redaction: RedactionConfig;
  /** 单条命令消费侧硬超时（秒；缺省 30）。**后端执行面**按它收口。 */
  execTimeoutSecs: number;
  /** 自动档单轮命令步数上限（缺省 10）。 */
  autoMaxSteps: number;
  /** 自动档单轮总时长上限（秒；缺省 300）。 */
  autoMaxDurationSecs: number;
  /** 对话过长时自动压缩上下文（2026-12-18；缺省开）。关掉 = 只带最近几轮对话（硬截断）。 */
  compactionEnabled: boolean;
}

export const DEFAULT_AI_SETTINGS: AiSettings = {
  enabled: true,
  summaryEnabled: true,
  maxTokens: DEFAULT_MAX_TOKENS,
  providers: [],
  redaction: DEFAULT_REDACTION,
  execTimeoutSecs: DEFAULT_EXEC_TIMEOUT_SECS,
  autoMaxSteps: DEFAULT_AUTO_MAX_STEPS,
  autoMaxDurationSecs: DEFAULT_AUTO_MAX_DURATION_SECS,
  compactionEnabled: true,
};

/** 单项读取失败不互相拖累：每个键独立 try/catch，坏值回落默认（与
 * SessionStore.loadSettings 同口径——配置错误不该打死功能面）。 */
export async function loadAiSettings(): Promise<AiSettings> {
  const results = await Promise.allSettled([
    vaultApi.settings.get<ProviderMeta[]>("ai_providers"),
    vaultApi.settings.get<RedactionConfig>("redaction"),
    vaultApi.settings.get<boolean>("ai.enabled"),
    vaultApi.settings.get<number>("ai.max_tokens"),
    vaultApi.settings.get<boolean>("ai.summary.enabled"),
    vaultApi.settings.get<number>("ai.exec.timeout_secs"),
    vaultApi.settings.get<number>("ai.auto.max_steps"),
    vaultApi.settings.get<number>("ai.auto.max_duration_secs"),
    vaultApi.settings.get<boolean>("ai.compaction.enabled"),
  ]);
  const [
    providers,
    redaction,
    enabled,
    maxTokens,
    summaryEnabled,
    execTimeout,
    autoSteps,
    autoDuration,
    compactionEnabled,
  ] = results.map((r) => (r.status === "fulfilled" ? r.value : undefined)) as [
    ProviderMeta[] | undefined,
    RedactionConfig | undefined,
    boolean | undefined,
    number | undefined,
    boolean | undefined,
    number | undefined,
    number | undefined,
    number | undefined,
    boolean | undefined,
  ];
  return {
    enabled: typeof enabled === "boolean" ? enabled : DEFAULT_AI_SETTINGS.enabled,
    summaryEnabled:
      typeof summaryEnabled === "boolean"
        ? summaryEnabled
        : DEFAULT_AI_SETTINGS.summaryEnabled,
    maxTokens:
      typeof maxTokens === "number" && maxTokens > 0 && maxTokens <= AI_MAX_TOKENS_LIMIT
        ? Math.floor(maxTokens)
        : DEFAULT_MAX_TOKENS,
    providers: Array.isArray(providers) ? providers : [],
    redaction:
      redaction && typeof redaction === "object"
        ? {
            hostname: redaction.hostname !== false,
            custom: Array.isArray(redaction.custom) ? redaction.custom : [],
          }
        : { ...DEFAULT_REDACTION },
    // 护栏三键：坏值/越界一律回落缺省（**不放宽**——越界的高步数等于放开
    // 无限循环，越界的短超时等于每条命令都超时）。
    execTimeoutSecs: clampGuardrail(execTimeout, 5, 300, DEFAULT_EXEC_TIMEOUT_SECS),
    autoMaxSteps: clampGuardrail(autoSteps, 1, 100, DEFAULT_AUTO_MAX_STEPS),
    autoMaxDurationSecs: clampGuardrail(autoDuration, 30, 3600, DEFAULT_AUTO_MAX_DURATION_SECS),
    compactionEnabled:
      typeof compactionEnabled === "boolean" ? compactionEnabled : DEFAULT_AI_SETTINGS.compactionEnabled,
  };
}

/** 护栏取值收敛到合法区间（与 Rust 写入侧范围一致）；非法值回落缺省。 */
function clampGuardrail(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const n = Math.floor(value);
  if (n < min || n > max) return fallback;
  return n;
}

/** Provider 列表变更广播事件：设置页增删改/启停 provider 后触发，已打开的
 *  AI 对话面板订阅此事件即可实时刷新模型下拉选项（与 ottr://terminal-settings 同口径）。 */
export const AI_PROVIDERS_CHANGED_EVENT = "ottr://ai-providers-changed";

/** 保存 provider 列表（全量替换）。列表首个 = 默认 provider（「设为默认」=
 * 移到首位，无独立 default 键——单键少一处漂移面）。 */
export async function saveProviders(providers: ProviderMeta[]): Promise<void> {
  await vaultApi.settings.set("ai_providers", providers);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(AI_PROVIDERS_CHANGED_EVENT));
  }
}

/** 首个未禁用的 provider（2026-10-16 用户需求：provider 启用/禁用）。
 * 可用性口径 = `enabled !== false`（旧数据无字段视为启用）；列表序 = 默认
 * 优先序——诊断 / NL→命令 / 会话纪要三条 AI 链统一经此取「实际生效」的
 * provider，无 provider 或全部禁用 = null（消费方走各自的 noProvider 面）。 */
export function activeProvider(providers: ProviderMeta[]): ProviderMeta | null {
  return providers.find((p) => p.enabled !== false) ?? null;
}

/** 解析当前对话实际使用的 provider（2026-12-03 用户需求：对话面板切换大模型）：
 *  优先命中用户为本会话选定的 `preferredId`（须仍存在且未禁用）；若未选或已
 *  被禁用/删除，则平滑回落到默认的首个未禁用 provider。 */
export function resolveProvider(
  providers: ProviderMeta[],
  preferredId?: string | null,
): ProviderMeta | null {
  if (preferredId) {
    const hit = providers.find((p) => p.id === preferredId && p.enabled !== false);
    if (hit) return hit;
  }
  return activeProvider(providers);
}

/** 保存脱敏配置。 */
export function saveRedaction(redaction: RedactionConfig): Promise<void> {
  return vaultApi.settings.set("redaction", redaction);
}

/** 保存诊断开关 / token 上限。 */
export function saveAiEnabled(enabled: boolean): Promise<void> {
  return vaultApi.settings.set("ai.enabled", enabled);
}

/** 保存会话纪要独立开关（BL-510④）。 */
export function saveAiSummaryEnabled(enabled: boolean): Promise<void> {
  return vaultApi.settings.set("ai.summary.enabled", enabled);
}

/** 保存「对话过长时自动压缩上下文」开关（2026-12-18）。 */
export function saveAiCompactionEnabled(enabled: boolean): Promise<void> {
  return vaultApi.settings.set("ai.compaction.enabled", enabled);
}

export function saveAiMaxTokens(maxTokens: number): Promise<void> {
  return vaultApi.settings.set("ai.max_tokens", maxTokens);
}

/** provider 的 secrets 键（逻辑名约定，secrets.rs 同源）。 */
export function apiKeySecretKey(providerId: string): string {
  return `ai.apikey.${providerId}`;
}
