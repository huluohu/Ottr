// AISettings（Task 13）：BYOK provider CRUD（name/kind/baseURL/model + apiKey
// 存 vault secrets 密封面）、「测试连接」（非流式一发）、脱敏配置（主机名开关
// + 自定义规则）、诊断自动触发开关与 token 上限。
// * apiKey 纪律：表单只在「新建/换 key」时出现明文输入框；编辑既有 provider
//   留空 = 保留现值（secrets 不动）；删除 provider 连带删 secrets（防孤儿密文）；
// * 自定义规则保存前 try new RegExp 预检（非法值显式报错不落库）；
// * 设置读写走 vault settings（明文 JSON）——与 SecuritySettings 同一对话框形态。
import { useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { vaultApi } from "../vault/api";
import { Switch } from "../ui/Switch";
import { DialogClose } from "../ui/DialogClose";
import { FormDialog } from "../ui/FormDialog";
import { useEscClose } from "../ui/useEscClose";
import { createProvider, type ProviderMeta } from "./provider";
import type { RedactRule } from "./redact";
import {
  DEFAULT_AUTO_MAX_DURATION_SECS,
  DEFAULT_AUTO_MAX_STEPS,
  DEFAULT_EXEC_TIMEOUT_SECS,
  DEFAULT_MAX_TOKENS,
  apiKeySecretKey,
  loadAiSettings,
  saveAiEnabled,
  saveAiMaxTokens,
  saveAiSummaryEnabled,
  saveProviders,
  saveRedaction,
  type RedactionConfig,
} from "./settings";
import { InfoHint } from "../ui/InfoHint";
import {
  normalizeAiExecMode,
  readDefaultAiExecMode,
  writeDefaultAiExecMode,
  type AiExecMode,
} from "./aiModes";
import { readAiReadProbeEnabled, writeAiReadProbeEnabled } from "./aiReadProbe";
import type { AiWriteCategory } from "./sessionApi";
import { useAiPolicyStore } from "./aiPolicyStore";
import type { Host } from "../vault/api";

export interface AISettingsProps {
  open: boolean;
  /** 对话框形态的关闭回调；嵌入形态（embedded）可不传——内部 Esc 等关闭
   * 路径一律空安全调用。 */
  onClose?: () => void;
  /** 嵌入形态（2026-10-10 设置分区「AI」）：true = 无浮层壳/头部/关闭钮，
   *  仅渲染内容体（由宿主容器提供滚动与标题）。 */
  embedded?: boolean;
}

const MAX_TOKENS_LIMIT = 8192; // Rust AI_MAX_TOKENS_LIMIT 同口径（写入侧校验）

/** 可自动执行的写操作类别（与 Rust 侧 `AiWriteCategory` 同口径）。 */
const AI_WRITE_CATEGORIES: { value: AiWriteCategory; label: string }[] = [
  { value: "package", label: "package" },
  { value: "service", label: "service" },
  { value: "file", label: "file" },
  { value: "git", label: "git" },
];

interface ProviderDraft {
  id: string;
  name: string;
  kind: ProviderMeta["kind"];
  baseURL: string;
  model: string;
  /** 空串 = 保留现值（编辑态）/ 未配置（新建态）。 */
  apiKey: string;
}

function emptyDraft(): ProviderDraft {
  return {
    id: `prov-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`,
    name: "",
    kind: "openai-compatible",
    baseURL: "",
    model: "",
    apiKey: "",
  };
}

/** 预设候选（kind=DeepSeek/Ollama/智谱 皆为 openai-compatible，仅 baseURL 捷径）。
 * 智谱端点 OpenAI 兼容（open.bigmodel.cn /api/paas/v4）；预设不含 key——key 走
 * vault secrets（运行时用户自填）。 */
const BASE_URL_PRESETS: Record<string, string> = {
  openai: "https://api.openai.com/v1",
  deepseek: "https://api.deepseek.com",
  ollama: "http://localhost:11434/v1",
  anthropic: "https://api.anthropic.com",
  zhipu: "https://open.bigmodel.cn/api/paas/v4",
};

/** 预设的默认模型（点预设时 draft.model 为空才填；仅智谱有——glm-4-flash
 * 免费档可直用；展示名 i18n 键 = `ai.settings.preset<Cap(key)>`）。 */
const PRESET_DEFAULT_MODELS: Record<string, string> = {
  zhipu: "glm-4-flash",
};

/**
 * 端点是否「非本机的明文 http」。
 *
 * 应用的能力门（desktop/capabilities/default.json）只放行**本机** http
 * （Ollama / LM Studio 等本地端点预设）；非本机的明文 http 会把 API key 裸传
 * 在链路上，故在设置页保存前就拒绝并说清原因。
 *
 * 本机判定：`localhost` / `127.0.0.1` / `::1` / `[::1]`。
 */
export function isRemotePlainHttp(baseURL: string): boolean {
  let u: URL;
  try {
    u = new URL(baseURL);
  } catch {
    return false; // 解析不了 → 交给上面的格式校验报错
  }
  if (u.protocol !== "http:") return false;
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return !(host === "localhost" || host === "127.0.0.1" || host === "::1");
}

export function AISettings({ open, onClose, embedded = false }: AISettingsProps) {
  const { t } = useTranslation();
  const [providers, setProviders] = useState<ProviderMeta[]>([]);
  const [redaction, setRedaction] = useState<RedactionConfig>({ hostname: true, custom: [] });
  const [enabled, setEnabled] = useState(true);
  const [summaryEnabled, setSummaryEnabled] = useState(true);
  const [maxTokens, setMaxTokens] = useState(DEFAULT_MAX_TOKENS);
  /** 新对话默认执行模式（2026-11-04 第一步）：本机偏好（localStorage）——
   *  默认档是安全档（plan = 只产计划、不执行），随设备走会把一台机器的宽松
   *  选择带到另一台机器上，故不进 vault（不同步）。 */
  const [defaultMode, setDefaultMode] = useState<AiExecMode>(readDefaultAiExecMode);
  /** AI 只读探查总开关（2026-11-04 修补 B3）：**本机偏好 → localStorage**
   *  （不进 vault/不同步——「关掉」是本机的隐私选择，不该传播到别的机器）。
   *  默认开；关掉后「读文件 / 列目录」两个内建工具不进 AI 工具目录。 */
  const [readProbe, setReadProbe] = useState<boolean>(readAiReadProbeEnabled);
  /** 自动档授权面（2026-11-04 第三步）：主机列表 + 每主机的授权行
   *  （授权行取自共享 store —— 设置页与面板读同一份）。 */
  const [hosts, setHosts] = useState<Host[]>([]);
  const policies = useAiPolicyStore((s) => s.policies);
  /** 执行护栏（第三步）：单条超时 / 单轮步数 / 单轮总时长。 */
  const [execTimeoutSecs, setExecTimeoutSecs] = useState(DEFAULT_EXEC_TIMEOUT_SECS);
  const [autoMaxSteps, setAutoMaxSteps] = useState(DEFAULT_AUTO_MAX_STEPS);
  const [autoMaxDurationSecs, setAutoMaxDurationSecs] = useState(DEFAULT_AUTO_MAX_DURATION_SECS);
  const [draft, setDraft] = useState<ProviderDraft | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  // 关闭交互统一（2026-10-30 栈式收口）：独立弹窗形态（!embedded）走
  // useEscClose 压栈退出；嵌入形态由外层 SecuritySettings 与内层 FormDialog
  // 分别栈式接管——不再私挂 document 监听器抢跑（抢跑导致重新渲染退栈，事件
  // 穿透到外层关掉整个设置，真机实测抓出的严重缺陷）。
  useEscClose(open && !embedded, () => onClose?.());
  const [testing, setTesting] = useState<string | null>(null); // 正在测试的 provider id
  const [testResult, setTestResult] = useState<{ id: string; ok: boolean; msg: string } | null>(
    null,
  );

  useEffect(() => {
    if (!open) {
      setDraft(null);
      setFormError(null);
      setTestResult(null);
      setTesting(null);
      return;
    }
    void (async () => {
      try {
        const s = await loadAiSettings();
        setProviders(s.providers);
        setRedaction(s.redaction);
        setEnabled(s.enabled);
        setSummaryEnabled(s.summaryEnabled);
        setMaxTokens(s.maxTokens);
        setExecTimeoutSecs(s.execTimeoutSecs);
        setAutoMaxSteps(s.autoMaxSteps);
        setAutoMaxDurationSecs(s.autoMaxDurationSecs);
      } catch {
        // 非 Tauri 环境 / 后端不可达：保持默认值（改动时报错）
      }
      // 自动档授权面（第三步）：主机清单 + 已授权主机（缺失 = 未授权 = 默认拒）。
      try {
        const hostList = await vaultApi.hosts.list();
        // 后端回的不是数组（老版本后端 / 测试桩）→ 当空列表处理，**不崩**。
        setHosts(Array.isArray(hostList) ? hostList : []);
      } catch {
        // 后端不可达：主机清单保持空
      }
      try {
        await useAiPolicyStore.getState().refresh();
      } catch {
        // 后端不可达：授权面保持空（= 没有主机被授权）
      }
    })();
  }, [open]);

  if (!open) return null;

  /** 改某主机的自动执行授权（开关 / 写类别）——落库后更新共享态。 */
  async function persistPolicy(
    hostId: number,
    autoEnabled: boolean,
    writeCategories: AiWriteCategory[],
  ) {
    try {
      await useAiPolicyStore.getState().save(hostId, autoEnabled, writeCategories);
    } catch (e) {
      setFormError(String(e));
    }
  }

  /** 回收某主机的自动执行权（回到默认拒）。 */
  async function revokePolicy(hostId: number) {
    try {
      await useAiPolicyStore.getState().revoke(hostId);
    } catch (e) {
      setFormError(String(e));
    }
  }

  async function persistProviders(next: ProviderMeta[]) {
    setProviders(next);
    try {
      await saveProviders(next);
    } catch (e) {
      setFormError(String(e));
    }
  }

  function validateDraft(d: ProviderDraft): string | null {
    if (d.name.trim() === "") return t("ai.settings.errName");
    if (d.baseURL.trim() === "") return t("ai.settings.errBaseUrl");
    if (!/^https?:\/\//.test(d.baseURL.trim())) return t("ai.settings.errBaseUrlFormat");
    // 非本机的明文 http 端点：**应用的能力门只放行本机 http**（非本机明文
    // http 会把 API key 裸传在链路上，且插件侧无 CORS、webview 内任意脚本
    // 都能读任意 http 地址）。与其让用户配好了却在调用时报「url not allowed
    // on the configured scope」，不如在保存前说清。
    if (isRemotePlainHttp(d.baseURL.trim())) return t("ai.settings.errRemoteHttp");
    if (d.model.trim() === "") return t("ai.settings.errModel");
    return null;
  }

  async function saveDraft(e: FormEvent) {
    e.preventDefault();
    if (!draft) return;
    const err = validateDraft(draft);
    if (err) {
      setFormError(err);
      return;
    }
    setFormError(null);
    // 编辑态保留 enabled 现值（禁用中的 provider 改名/换端点不洗掉禁用）；
    // 新建无该字段 = 默认启用。
    const prev = providers.find((p) => p.id === draft.id);
    const meta: ProviderMeta = {
      id: draft.id,
      name: draft.name.trim(),
      kind: draft.kind,
      baseURL: draft.baseURL.trim(),
      model: draft.model.trim(),
      ...(prev?.enabled !== undefined ? { enabled: prev.enabled } : {}),
    };
    try {
      if (draft.apiKey !== "") {
        await vaultApi.secrets.set(apiKeySecretKey(draft.id), draft.apiKey);
      } else {
        // 新建且未填 key：允许（Ollama 无鉴权），编辑留空 = 保留现值
        if (!(await vaultApi.secrets.contains(apiKeySecretKey(draft.id))) && draft.kind === "anthropic") {
          setFormError(t("ai.settings.errKeyRequired"));
          return;
        }
      }
    } catch (e2) {
      setFormError(String(e2));
      return;
    }
    const exists = providers.some((p) => p.id === draft.id);
    await persistProviders(exists ? providers.map((p) => (p.id === draft.id ? meta : p)) : [...providers, meta]);
    setDraft(null);
  }

  async function removeProvider(id: string) {
    const next = providers.filter((p) => p.id !== id);
    await persistProviders(next);
    try {
      await vaultApi.secrets.delete(apiKeySecretKey(id));
    } catch {
      // 密文不存在（本就无 key）忽略；锁定态删除失败下次重试
    }
    if (draft?.id === id) setDraft(null);
  }

  async function moveDefault(id: string) {
    // 「设为默认」= 移到首位（诊断链取列表首个）
    const target = providers.find((p) => p.id === id);
    if (!target) return;
    await persistProviders([target, ...providers.filter((p) => p.id !== id)]);
  }

  /** 行内启用/禁用（2026-10-16 用户需求①）：即时全量落库；禁用的 provider
   * 不参与任何 AI 链路（消费方统一取「首个未禁用」），列表位次不动。 */
  async function toggleProvider(id: string, on: boolean) {
    await persistProviders(providers.map((p) => (p.id === id ? { ...p, enabled: on } : p)));
  }

  async function testConnection(meta: ProviderMeta) {
    setTesting(meta.id);
    setTestResult(null);
    try {
      const apiKey = (await vaultApi.secrets.get(apiKeySecretKey(meta.id))) ?? "";
      const text = await createProvider(meta, apiKey).testConnection();
      setTestResult({ id: meta.id, ok: true, msg: text.slice(0, 120) || t("ai.settings.testOkEmpty") });
    } catch (e) {
      setTestResult({ id: meta.id, ok: false, msg: e instanceof Error ? e.message : String(e) });
    } finally {
      setTesting(null);
    }
  }

  async function toggleHostname(on: boolean) {
    const next = { ...redaction, hostname: on };
    setRedaction(next);
    try {
      await saveRedaction(next);
    } catch (e) {
      setFormError(String(e));
    }
  }

  async function addCustomRule(name: string, pattern: string) {
    if (name.trim() === "" || pattern.trim() === "") {
      setFormError(t("ai.settings.errRuleIncomplete"));
      return;
    }
    try {
      new RegExp(pattern); // 预检（非法正则显式拒绝，不落库）
    } catch {
      setFormError(t("ai.settings.errRuleInvalid"));
      return;
    }
    setFormError(null);
    const rule: RedactRule = { name: name.trim(), pattern, enabled: true };
    const next = { ...redaction, custom: [...redaction.custom, rule] };
    setRedaction(next);
    try {
      await saveRedaction(next);
    } catch (e) {
      setFormError(String(e));
    }
  }

  async function removeCustomRule(index: number) {
    const next = { ...redaction, custom: redaction.custom.filter((_, i) => i !== index) };
    setRedaction(next);
    try {
      await saveRedaction(next);
    } catch (e) {
      setFormError(String(e));
    }
  }

  const body = (
    <>

        {/* --- 对话与执行（原键名 general「通用」与左侧导航分区撞名，2026-11-27 用户反馈后改名）--- */}
        <section aria-label={t("ai.settings.behavior")} data-testid="ai-general-section">
          <h3>{t("ai.settings.behavior")}</h3>
          <label className="settings-row">
            <span className="settings-label">{t("ai.settings.autoDiagnose")}</span>
            <InfoHint text={t("ai.settings.autoDiagnoseHint")} />
            <Switch
              testid="ai-enabled"
              checked={enabled}
              onChange={(e) => {
                const v = e.currentTarget.checked;
                setEnabled(v);
                void saveAiEnabled(v).catch((err) => setFormError(String(err)));
              }}
            />
          </label>
          <label className="settings-row">
            <span className="settings-label">{t("ai.settings.summaryEnabled")}</span>
            <InfoHint text={t("ai.settings.summaryEnabledHint")} />
            <Switch
              testid="ai-summary-enabled"
              checked={summaryEnabled}
              onChange={(e) => {
                const v = e.currentTarget.checked;
                setSummaryEnabled(v);
                void saveAiSummaryEnabled(v).catch((err) => setFormError(String(err)));
              }}
            />
          </label>
          <label className="settings-row">
            <span className="settings-label">{t("ai.settings.maxTokens")}</span>
            <input
              type="number"
              min={16}
              max={MAX_TOKENS_LIMIT}
              data-testid="ai-max-tokens"
              value={maxTokens}
              onChange={(e) => {
                const n = Math.min(MAX_TOKENS_LIMIT, Math.max(16, Number(e.currentTarget.value) || DEFAULT_MAX_TOKENS));
                setMaxTokens(n);
                void saveAiMaxTokens(n).catch((err) => setFormError(String(err)));
              }}
            />
          </label>
          {/* 新对话默认执行模式（2026-11-07 用户反馈：与面板下拉同款两档——
              逐条确认（默认）/ 自动执行；「规划」档已从 UI 移除。原生 select
              与设置页其余下拉一致（守卫只禁裸 checkbox）。行容器用 div 而非
              label：套在 label 里会误触发点击关联。 */}
          <div className="settings-row">
            <span className="settings-label">{t("ai.settings.defaultExecMode")}</span>
            <InfoHint text={t("ai.settings.defaultExecModeHint")} />
            <select
              data-testid="ai-default-exec-mode"
              aria-label={t("ai.settings.defaultExecMode")}
              value={defaultMode}
              onChange={(e) => {
                const v = normalizeAiExecMode(e.currentTarget.value);
                setDefaultMode(v);
                writeDefaultAiExecMode(v);
              }}
            >
              <option value="manual">{t("ai.mode.confirm")}</option>
              <option value="auto">{t("ai.mode.auto")}</option>
            </select>
          </div>
          {/* AI 只读探查总开关（2026-11-04 修补 B3）：关掉后「读文件 / 列
              目录」两个内建工具**不进 AI 工具目录**（模型看不到它们），其余
              工具（读输出尾 / 执行类 / 外部 MCP）不受影响。本机偏好。 */}
          {/* 执行护栏（2026-11-04 第三步）：三个数值都是「本机执行面」的
              上限，落 vault settings（跟着同步走——护栏是安全上限，不是
              个性偏好；跨设备一致更安全）。写入侧范围校验在 Rust。 */}
          <label className="settings-row">
            <span className="settings-label">{t("ai.settings.execTimeout")}</span>
            <InfoHint text={t("ai.settings.execTimeoutHint")} />
            <input
              type="number"
              min={5}
              max={300}
              data-testid="ai-exec-timeout"
              value={execTimeoutSecs}
              onChange={(e) => {
                const n = Math.min(300, Math.max(5, Number(e.currentTarget.value) || DEFAULT_EXEC_TIMEOUT_SECS));
                setExecTimeoutSecs(n);
                void vaultApi.settings
                  .set("ai.exec.timeout_secs", n)
                  .catch((err) => setFormError(String(err)));
              }}
            />
          </label>
          <label className="settings-row">
            <span className="settings-label">{t("ai.settings.autoMaxSteps")}</span>
            <InfoHint text={t("ai.settings.autoMaxStepsHint")} />
            <input
              type="number"
              min={1}
              max={100}
              data-testid="ai-auto-max-steps"
              value={autoMaxSteps}
              onChange={(e) => {
                const n = Math.min(100, Math.max(1, Number(e.currentTarget.value) || DEFAULT_AUTO_MAX_STEPS));
                setAutoMaxSteps(n);
                void vaultApi.settings
                  .set("ai.auto.max_steps", n)
                  .catch((err) => setFormError(String(err)));
              }}
            />
          </label>
          <label className="settings-row">
            <span className="settings-label">{t("ai.settings.autoMaxDuration")}</span>
            <InfoHint text={t("ai.settings.autoMaxDurationHint")} />
            <input
              type="number"
              min={30}
              max={3600}
              data-testid="ai-auto-max-duration"
              value={autoMaxDurationSecs}
              onChange={(e) => {
                const n = Math.min(3600, Math.max(30, Number(e.currentTarget.value) || DEFAULT_AUTO_MAX_DURATION_SECS));
                setAutoMaxDurationSecs(n);
                void vaultApi.settings
                  .set("ai.auto.max_duration_secs", n)
                  .catch((err) => setFormError(String(err)));
              }}
            />
          </label>
          <label className="settings-row">
            <span className="settings-label">{t("ai.settings.readProbe")}</span>
            <InfoHint text={t("ai.settings.readProbeHint")} />
            <Switch
              testid="ai-read-probe"
              checked={readProbe}
              onChange={(e) => {
                const v = e.currentTarget.checked;
                setReadProbe(v);
                writeAiReadProbeEnabled(v);
              }}
            />
          </label>
        </section>

        {/* --- 自动档授权面（2026-11-04 第三步） ---
            逐主机：开「自动」+ 勾选允许直接执行的写操作类别。
            **默认全拒**：没在这里开的主机，AI 的自动档不可用（模型提出的
            命令会降级成逐条确认，红档命令直接拒）。写类别全不勾 = 只有只读
            命令能自动跑。 */}
        <section
          aria-label={t("ai.settings.autoHosts")}
          data-testid="ai-auto-hosts-section"
        >
          <h3 className="ai-providers-head">
            <span>{t("ai.settings.autoHosts")}</span>
            <InfoHint text={t("ai.settings.autoHostsHint")} />
          </h3>
          {hosts.length === 0 && (
            <p className="settings-hint" data-testid="ai-auto-hosts-empty">
              {t("ai.settings.autoHostsEmpty")}
            </p>
          )}
          <ul className="ai-provider-list">
            {hosts.map((h) => {
              const policy = policies.find((p) => p.hostId === h.id);
              const enabled = policy?.autoEnabled === true;
              const cats = policy?.writeCategories ?? [];
              return (
                <li
                  key={h.id}
                  className="ai-provider-row"
                  data-testid={`ai-auto-host-${h.id}`}
                  data-enabled={enabled ? "true" : "false"}
                >
                  <Switch
                    testid={`ai-auto-host-toggle-${h.id}`}
                    checked={enabled}
                    label={t("ai.settings.autoHostToggleLabel", { name: h.name })}
                    onChange={(e) =>
                      void persistPolicy(h.id, e.currentTarget.checked, cats)
                    }
                  />
                  <span className="ai-provider-name">{h.name}</span>
                  <span className="ai-provider-meta">
                    {h.username ? `${h.username}@` : ""}
                    {h.address}:{h.port}
                  </span>
                  <span className="ai-auto-categories" data-testid={`ai-auto-cats-${h.id}`}>
                    {AI_WRITE_CATEGORIES.map((c) => (
                      <label key={c.value} className="ai-auto-category">
                        <input
                          type="checkbox"
                          data-testid={`ai-auto-cat-${c.value}-${h.id}`}
                          checked={cats.includes(c.value)}
                          disabled={!enabled}
                          onChange={(e) => {
                            const next = e.currentTarget.checked
                              ? [...cats, c.value]
                              : cats.filter((x) => x !== c.value);
                            void persistPolicy(h.id, enabled, next);
                          }}
                        />
                        <span>{t(`ai.settings.autoCategory.${c.value}`)}</span>
                      </label>
                    ))}
                  </span>
                  {policy && (
                    <span className="ai-provider-actions">
                      <button
                        className="btn-ghost btn-compact"
                        data-testid={`ai-auto-revoke-${h.id}`}
                        onClick={() => void revokePolicy(h.id)}
                      >
                        {t("ai.settings.autoRevoke")}
                      </button>
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </section>

        {/* --- Provider 列表 --- */}
        <section aria-label={t("ai.settings.providers")} data-testid="ai-providers-section">
          <h3 className="ai-providers-head">
            <span>{t("ai.settings.providers")}</span>
            <InfoHint text={t("ai.settings.byokHint")} />
            <button
              className="btn-accent btn-compact"
              data-testid="ai-add-provider"
              onClick={() => {
                setDraft(emptyDraft());
                setFormError(null);
              }}
            >
              {t("ai.settings.addProvider")}
            </button>
          </h3>
          {providers.length === 0 && (
            <p className="settings-hint" data-testid="ai-providers-empty">
              {t("ai.settings.noProviders")}
            </p>
          )}
          <ul className="ai-provider-list">
            {providers.map((p, idx) => (
              <li
                key={p.id}
                className="ai-provider-row"
                data-testid={`ai-provider-${p.id}`}
                data-disabled={p.enabled === false ? "true" : undefined}
              >
                <Switch
                  testid={`ai-provider-enabled-${p.id}`}
                  checked={p.enabled !== false}
                  label={t("ai.settings.providerToggleLabel", { name: p.name })}
                  onChange={(e) => void toggleProvider(p.id, e.currentTarget.checked)}
                />
                <span className="ai-provider-name">
                  {idx === 0 && <span className="ai-default-badge">{t("ai.settings.defaultBadge")}</span>}
                  {p.kind === "mock" && (
                    <span className="ai-mock-badge" data-testid={`ai-mock-badge-${p.id}`}>
                      {t("ai.settings.mockBadge")}
                    </span>
                  )}
                  {p.enabled === false && (
                    <span className="ai-disabled-badge" data-testid={`ai-disabled-badge-${p.id}`}>
                      {t("ai.settings.disabledBadge")}
                    </span>
                  )}
                  {p.name}
                </span>
                <span className="ai-provider-meta">
                  {p.kind === "anthropic" ? t("ai.settings.kindAnthropic") : p.kind === "mock" ? t("ai.settings.kindMock") : t("ai.settings.kindOpenai")} · {p.model}
                </span>
                <span className="ai-provider-actions">
                  {idx !== 0 && (
                    <button data-testid={`ai-provider-default-${p.id}`} onClick={() => void moveDefault(p.id)}>
                      {t("ai.settings.setDefault")}
                    </button>
                  )}
                  <button
                    data-testid={`ai-provider-test-${p.id}`}
                    disabled={testing !== null}
                    onClick={() => void testConnection(p)}
                  >
                    {testing === p.id ? t("ai.settings.testing") : t("ai.settings.test")}
                  </button>
                  <button
                    data-testid={`ai-provider-edit-${p.id}`}
                    onClick={() => {
                      setFormError(null);
                      setDraft({ id: p.id, name: p.name, kind: p.kind, baseURL: p.baseURL, model: p.model, apiKey: "" });
                    }}
                  >
                    {t("common.edit")}
                  </button>
                  <button
                    className="danger"
                    data-testid={`ai-provider-delete-${p.id}`}
                    onClick={() => void removeProvider(p.id)}
                  >
                    {t("common.delete")}
                  </button>
                </span>
                {testResult?.id === p.id && (
                  <p
                    className={`settings-hint ${testResult.ok ? "ai-test-ok" : "form-error"}`}
                    data-testid={`ai-test-result-${p.id}`}
                  >
                    {testResult.ok ? "✓ " : "✗ "}
                    {testResult.msg}
                  </p>
                )}
              </li>
            ))}
          </ul>
          {/* Provider 添加/编辑弹框（2026-10-30 用户需求：所有添加操作改弹框，不再就地展开） */}
          <FormDialog
            open={draft !== null}
            title={t("ai.settings.formTitle")}
            onClose={() => {
              setDraft(null);
              setFormError(null);
            }}
            testid="ai-provider-dialog"
          >
            {draft && (
              <form className="wizard-step" onSubmit={(e) => void saveDraft(e)} noValidate data-testid="ai-provider-form">
                <label>
                  <span>{t("ai.settings.fieldName")}</span>
                  <input
                    data-testid="ai-field-name"
                    value={draft.name}
                    onChange={(e) => setDraft({ ...draft, name: e.currentTarget.value })}
                  />
                </label>
                <label>
                  <span>{t("ai.settings.fieldKind")}</span>
                  <select
                    data-testid="ai-field-kind"
                    value={draft.kind}
                    onChange={(e) => {
                      const kind = e.currentTarget.value as ProviderMeta["kind"];
                      // 预设 = 具体端点类型捷径；mock 刻意不自动填 baseURL
                      // （测试端点地址由使用者显式给，防误指真实端点）
                      const preset =
                        kind === "anthropic"
                          ? BASE_URL_PRESETS.anthropic
                          : kind === "mock"
                            ? ""
                            : BASE_URL_PRESETS.openai;
                      setDraft({ ...draft, kind, baseURL: draft.baseURL || preset });
                    }}
                  >
                    <option value="openai-compatible">{t("ai.settings.kindOpenai")}</option>
                    <option value="anthropic">{t("ai.settings.kindAnthropic")}</option>
                    <option value="mock">{t("ai.settings.kindMock")}</option>
                  </select>
                </label>
                <div className="ai-presets">
                  {Object.entries(BASE_URL_PRESETS).map(([key, url]) => (
                    <button
                      key={key}
                      type="button"
                      className="ai-preset"
                      data-testid={`ai-preset-${key}`}
                      onClick={() =>
                        setDraft({
                          ...draft,
                          kind: key === "anthropic" ? "anthropic" : "openai-compatible",
                          baseURL: url,
                          // 默认模型仅补空（用户已填不覆盖；无默认模型的 preset 不动）
                          model: draft.model || PRESET_DEFAULT_MODELS[key] || draft.model,
                        })
                      }
                    >
                      {/* 展示名 i18n（动态键与 settings.themeX 同款；缺键回落原始 key） */}
                      {t(`ai.settings.preset${key.charAt(0).toUpperCase()}${key.slice(1)}`, {
                        defaultValue: key,
                      })}
                    </button>
                  ))}
                </div>
                <label>
                  <span>{t("ai.settings.fieldBaseUrl")}</span>
                  <input
                    data-testid="ai-field-baseurl"
                    value={draft.baseURL}
                    placeholder="https://api.deepseek.com"
                    onChange={(e) => setDraft({ ...draft, baseURL: e.currentTarget.value })}
                  />
                </label>
                <label>
                  <span>{t("ai.settings.fieldModel")}</span>
                  <input
                    data-testid="ai-field-model"
                    value={draft.model}
                    placeholder="deepseek-chat"
                    onChange={(e) => setDraft({ ...draft, model: e.currentTarget.value })}
                  />
                </label>
                <label>
                  <span>{t("ai.settings.fieldApiKey")}</span>
                  <InfoHint text={t("ai.settings.apiKeyHint")} />
                  <input
                    type="password"
                    data-testid="ai-field-apikey"
                    value={draft.apiKey}
                    autoComplete="off"
                    placeholder={t("ai.settings.apiKeyPlaceholder")}
                    onChange={(e) => setDraft({ ...draft, apiKey: e.currentTarget.value })}
                  />
                </label>
                {formError && (
                  <p className="form-error" data-testid="ai-form-error">
                    {formError}
                  </p>
                )}
                <div className="form-actions">
                  <button type="button" data-testid="ai-form-cancel" onClick={() => setDraft(null)}>
                    {t("common.cancel")}
                  </button>
                  <button type="submit" className="btn-accent" data-testid="ai-form-save">
                    {t("common.save")}
                  </button>
                </div>
              </form>
            )}
          </FormDialog>
        </section>

        {/* --- 脱敏 --- */}
        <section aria-label={t("ai.settings.redaction")} data-testid="ai-redaction-section">
          <h3>{t("ai.settings.redaction")}</h3>
          <label className="settings-row">
            <span className="settings-label">{t("ai.settings.redactHostname")}</span>
            <InfoHint text={t("ai.settings.redactionHint")} />
            <Switch
              testid="ai-redact-hostname"
              checked={redaction.hostname}
              onChange={(e) => void toggleHostname(e.currentTarget.checked)}
            />
          </label>
          <ul className="ai-rule-list">
            {redaction.custom.map((r, i) => (
              <li key={`${r.name}-${i}`} className="ai-rule-row" data-testid={`ai-rule-${i}`}>
                <code>{r.name}</code>
                <code className="ai-rule-pattern">{r.pattern}</code>
                <button data-testid={`ai-rule-delete-${i}`} onClick={() => void removeCustomRule(i)}>
                  {t("common.delete")}
                </button>
              </li>
            ))}
          </ul>
          <CustomRuleForm onAdd={(name, pattern) => void addCustomRule(name, pattern)} />
        </section>

        {formError && !draft && (
          <p className="form-error" data-testid="ai-settings-error">
            {formError}
          </p>
        )}
    </>
  );

  // 嵌入形态（设置分区「AI」）：无浮层壳/头部/关闭钮——宿主容器提供标题与滚动。
  if (embedded) {
    return <div className="ai-settings-embed">{body}</div>;
  }

  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-label={t("ai.title")} data-testid="ai-settings">
      <div className="dialog settings-dialog ai-settings-dialog">
        <div className="dialog-head">
          <h2>{t("ai.settings.title")}</h2>
          <DialogClose onClose={() => onClose?.()} testid="ai-settings-dialog-close" />
        </div>
        {body}
      </div>
    </div>
  );
}

/** 自定义规则追加行（name + pattern；保存前预检在 addCustomRule）。 */
function CustomRuleForm({ onAdd }: { onAdd: (name: string, pattern: string) => void }) {
  const { t } = useTranslation();
  const [name, setName] = useState("");
  const [pattern, setPattern] = useState("");
  return (
    <div className="ai-rule-add">
      <input
        data-testid="ai-rule-name"
        value={name}
        placeholder={t("ai.settings.ruleName")}
        onChange={(e) => setName(e.currentTarget.value)}
      />
      <input
        data-testid="ai-rule-pattern"
        value={pattern}
        placeholder={t("ai.settings.rulePattern")}
        onChange={(e) => setPattern(e.currentTarget.value)}
      />
      <button
        data-testid="ai-rule-add"
        onClick={() => {
          onAdd(name, pattern);
          setName("");
          setPattern("");
        }}
      >
        {t("common.add")}
      </button>
    </div>
  );
}
