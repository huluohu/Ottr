// AISettings（Task 13）：BYOK provider CRUD（name/kind/baseURL/model + apiKey
// 存 vault secrets 密封面）、「测试连接」（非流式一发）、脱敏配置（主机名开关
// + 自定义规则）、诊断自动触发开关与 token 上限。
// * 设置页版式（2026-12-21 用户需求「每个页签合理分组」）：embedded 形态走
//   设置页统一版式——模型服务 / 对话 / 执行 / 脱敏 四个 SettingsGroup，
//   组件与按钮档位见 ui/SettingsGroup.tsx；键值、校验、testid 均不变。
// * apiKey 纪律：表单只在「新建/换 key」时出现明文输入框；编辑既有 provider
//   留空 = 保留现值（secrets 不动）；删除 provider 连带删 secrets（防孤儿密文）；
// * 自定义规则保存前 try new RegExp 预检（非法值显式报错不落库）；
// * 设置读写走 vault settings（明文 JSON）——与 SecuritySettings 同一对话框形态。
import { Fragment, useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { vaultApi } from "../vault/api";
import { Switch } from "../ui/Switch";
import { DialogClose } from "../ui/DialogClose";
import { FormDialog } from "../ui/FormDialog";
import {
  SettingsEmpty,
  SettingsGroup,
  SettingsItem,
  SettingsPill,
  SettingsRow,
  SettingsSub,
  SettingsTag,
  StatusText,
  Unit,
} from "../ui/SettingsGroup";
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
  saveAiCompactionEnabled,
} from "./settings";
import { InfoHint } from "../ui/InfoHint";
import {
  normalizeAiExecMode,
  readDefaultAiExecMode,
  writeDefaultAiExecMode,
  type AiExecMode,
} from "./aiModes";
import { readAiReadProbeEnabled, writeAiReadProbeEnabled } from "./aiReadProbe";

export interface AISettingsProps {
  open: boolean;
  /** 对话框形态的关闭回调；嵌入形态（embedded）可不传——内部 Esc 等关闭
   * 路径一律空安全调用。 */
  onClose?: () => void;
  /** 嵌入形态（2026-10-10 设置分区「AI」）：true = 无浮层壳/头部/关闭钮，
   *  仅渲染内容体（由宿主容器提供滚动与标题）。 */
  embedded?: boolean;
}

const MAX_TOKENS_LIMIT = 393216; // Rust AI_MAX_TOKENS_LIMIT 同口径（写入侧校验）
/** 按 Provider 精配回复上限的钳制区间（2026-12-03 用户需求）：下限 64 防误填 0，
 *  上限 = DeepSeek 文档最大档 393216（GLM-4.6 128K 亦被覆盖）。 */
export const PROVIDER_MAX_TOKENS_MIN = 64;
export const PROVIDER_MAX_TOKENS_LIMIT = 393216;
/** 上下文长度（tokens）的合法区间（2026-12-18 上下文压缩）：下限挡住明显填错的值，
 * 上限留足百万级上下文的模型。 */
export const PROVIDER_CONTEXT_MIN = 1024;
export const PROVIDER_CONTEXT_LIMIT = 4_000_000;

interface ProviderDraft {
  id: string;
  name: string;
  kind: ProviderMeta["kind"];
  baseURL: string;
  model: string;
  /** 空串 = 保留现值（编辑态）/ 未配置（新建态）。 */
  apiKey: string;
  /** 单次回复上限（tokens）：空串 = 跟随全局 ai.max_tokens。 */
  maxTokens: string;
  /** 这个模型支持看图（2026-12-18 附件功能）：只影响报错的解释，默认关。 */
  supportsImages: boolean;
  /** 上下文长度（tokens）：空串 = 没填，按 32K 算（2026-12-18 上下文压缩）。 */
  contextWindow: string;
}

function emptyDraft(): ProviderDraft {
  return {
    id: `prov-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`,
    name: "",
    kind: "openai-compatible",
    baseURL: "",
    model: "",
    apiKey: "",
    maxTokens: "",
    supportsImages: false,
    contextWindow: "",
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

export function AISettings({ open, onClose, embedded = false }: AISettingsProps) {
  const { t } = useTranslation();
  const [providers, setProviders] = useState<ProviderMeta[]>([]);
  const [redaction, setRedaction] = useState<RedactionConfig>({ hostname: true, custom: [] });
  const [enabled, setEnabled] = useState(true);
  const [summaryEnabled, setSummaryEnabled] = useState(true);
  const [compactionEnabled, setCompactionEnabled] = useState(true);
  const [maxTokens, setMaxTokens] = useState(DEFAULT_MAX_TOKENS);
  /** 新对话默认执行模式（2026-11-04 第一步）：本机偏好（localStorage）——
   *  默认档是安全档（plan = 只产计划、不执行），随设备走会把一台机器的宽松
   *  选择带到另一台机器上，故不进 vault（不同步）。 */
  const [defaultMode, setDefaultMode] = useState<AiExecMode>(readDefaultAiExecMode);
  /** AI 只读探查总开关（2026-11-04 修补 B3）：**本机偏好 → localStorage**
   *  （不进 vault/不同步——「关掉」是本机的隐私选择，不该传播到别的机器）。
   *  默认开；关掉后「读文件 / 列目录」两个内建工具不进 AI 工具目录。 */
  const [readProbe, setReadProbe] = useState<boolean>(readAiReadProbeEnabled);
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
        setCompactionEnabled(s.compactionEnabled);
        setMaxTokens(s.maxTokens);
        setExecTimeoutSecs(s.execTimeoutSecs);
        setAutoMaxSteps(s.autoMaxSteps);
        setAutoMaxDurationSecs(s.autoMaxDurationSecs);
      } catch {
        // 非 Tauri 环境 / 后端不可达：保持默认值（改动时报错）
      }
    })();
  }, [open]);

  if (!open) return null;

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
    if (d.model.trim() === "") return t("ai.settings.errModel");
    // 上下文长度（可选）：填了必须在合法区间内。
    if (d.contextWindow.trim() !== "") {
      const n = Number(d.contextWindow.trim());
      if (!Number.isInteger(n) || n < PROVIDER_CONTEXT_MIN || n > PROVIDER_CONTEXT_LIMIT) {
        return t("ai.settings.errContextWindowRange", {
          min: PROVIDER_CONTEXT_MIN,
          max: PROVIDER_CONTEXT_LIMIT,
        });
      }
    }
    // 按 Provider 精配的回复上限（可选）：填了必须在合法区间内。
    if (d.maxTokens.trim() !== "") {
      const n = Number(d.maxTokens.trim());
      if (
        !Number.isInteger(n) ||
        n < PROVIDER_MAX_TOKENS_MIN ||
        n > PROVIDER_MAX_TOKENS_LIMIT
      ) {
        return t("ai.settings.errMaxTokensRange", {
          min: PROVIDER_MAX_TOKENS_MIN,
          max: PROVIDER_MAX_TOKENS_LIMIT,
        });
      }
    }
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
    const maxTokensTrimmed = draft.maxTokens.trim();
    const meta: ProviderMeta = {
      id: draft.id,
      name: draft.name.trim(),
      kind: draft.kind,
      baseURL: draft.baseURL.trim(),
      model: draft.model.trim(),
      ...(maxTokensTrimmed !== ""
        ? { maxTokens: Number(maxTokensTrimmed) }
        : {}),
      ...(prev?.enabled !== undefined ? { enabled: prev.enabled } : {}),
      // 「支持图片」只在打开时落字段（关着 = 缺省，旧数据零迁移）。
      ...(draft.supportsImages ? { supportsImages: true } : {}),
      // 上下文长度只在填了时落字段（没填 = 按 32K 算）。
      ...(draft.contextWindow.trim() !== ""
        ? { contextWindow: Number(draft.contextWindow.trim()) }
        : {}),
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
        {/* --- 模型服务（2026-12-21 设置页统一版式）：组 = 小标题 + 卡片，
            添加入口挪到小标题右侧；列表一行一条（SettingsItem），操作不换行。
            原「对话与执行」之前的次序让位：模型服务是本页主数据，提到最前。 --- */}
        <SettingsGroup
          title={t("ai.settings.providers")}
          hint={t("ai.settings.byokHint")}
          testid="ai-providers-section"
          actions={
            <button
              className="btn btn-tonal"
              data-testid="ai-add-provider"
              onClick={() => {
                setDraft(emptyDraft());
                setFormError(null);
              }}
            >
              {t("ai.settings.addProvider")}
            </button>
          }
        >
          {providers.length === 0 && (
            <SettingsEmpty>
              <span data-testid="ai-providers-empty">{t("ai.settings.noProviders")}</span>
            </SettingsEmpty>
          )}
          {providers.map((p, idx) => {
            const kindLabel =
              p.kind === "anthropic"
                ? t("ai.settings.kindAnthropic")
                : p.kind === "mock"
                  ? t("ai.settings.kindMock")
                  : t("ai.settings.kindOpenaiShort");
            return (
              <Fragment key={p.id}>
                <SettingsItem
                  testid={`ai-provider-${p.id}`}
                  dimmed={p.enabled === false}
                  leading={
                    <Switch
                      testid={`ai-provider-enabled-${p.id}`}
                      checked={p.enabled !== false}
                      label={t("ai.settings.providerToggleLabel", { name: p.name })}
                      onChange={(e) => void toggleProvider(p.id, e.currentTarget.checked)}
                    />
                  }
                  name={
                    <>
                      {p.name}
                      {idx === 0 && <SettingsPill>{t("ai.settings.defaultBadge")}</SettingsPill>}
                      {p.kind === "mock" && (
                        <SettingsTag>
                          <span data-testid={`ai-mock-badge-${p.id}`}>{t("ai.settings.mockBadge")}</span>
                        </SettingsTag>
                      )}
                      {p.enabled === false && (
                        <SettingsTag>
                          <span data-testid={`ai-disabled-badge-${p.id}`}>{t("ai.settings.disabledBadge")}</span>
                        </SettingsTag>
                      )}
                    </>
                  }
                  meta={`${kindLabel} · ${p.model}${
                    p.maxTokens != null ? ` · ${t("ai.settings.maxTokens")}: ${p.maxTokens}` : ""
                  }`}
                  actions={
                    <>
                      {idx !== 0 && (
                        <button
                          className="btn btn-ghost btn-sm"
                          data-testid={`ai-provider-default-${p.id}`}
                          onClick={() => void moveDefault(p.id)}
                        >
                          {t("ai.settings.setDefault")}
                        </button>
                      )}
                      <button
                        className="btn btn-ghost btn-sm"
                        data-testid={`ai-provider-test-${p.id}`}
                        disabled={testing !== null}
                        onClick={() => void testConnection(p)}
                      >
                        {testing === p.id ? t("ai.settings.testing") : t("ai.settings.test")}
                      </button>
                      <button
                        className="btn btn-ghost btn-sm"
                        data-testid={`ai-provider-edit-${p.id}`}
                        onClick={() => {
                          setFormError(null);
                          setDraft({
                            id: p.id,
                            name: p.name,
                            kind: p.kind,
                            baseURL: p.baseURL,
                            model: p.model,
                            apiKey: "",
                            maxTokens: p.maxTokens != null ? String(p.maxTokens) : "",
                            supportsImages: p.supportsImages === true,
                            contextWindow: p.contextWindow != null ? String(p.contextWindow) : "",
                          });
                        }}
                      >
                        {t("common.edit")}
                      </button>
                      <button
                        className="btn btn-ghost btn-sm danger"
                        data-testid={`ai-provider-delete-${p.id}`}
                        onClick={() => void removeProvider(p.id)}
                      >
                        {t("common.delete")}
                      </button>
                    </>
                  }
                />
                {/* 测试结果隶属条目下方（SettingsSub）：成功/失败由状态点着色 */}
                {testResult?.id === p.id && (
                  <SettingsSub testid={`ai-test-result-${p.id}`}>
                    <StatusText tone={testResult.ok ? "ok" : "danger"}>{testResult.msg}</StatusText>
                  </SettingsSub>
                )}
              </Fragment>
            );
          })}
        </SettingsGroup>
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
                  <span>{t("ai.settings.fieldMaxTokens")}</span>
                  <InfoHint text={t("ai.settings.maxTokensHint")} />
                  <input
                    type="number"
                    min={PROVIDER_MAX_TOKENS_MIN}
                    max={PROVIDER_MAX_TOKENS_LIMIT}
                    data-testid="ai-field-maxtokens"
                    value={draft.maxTokens}
                    placeholder={t("ai.settings.maxTokensPlaceholder")}
                    onChange={(e) => setDraft({ ...draft, maxTokens: e.currentTarget.value })}
                  />
                </label>
                <label>
                  <span>{t("ai.settings.fieldContextWindow")}</span>
                  <InfoHint text={t("ai.settings.contextWindowHint")} />
                  <input
                    type="number"
                    min={PROVIDER_CONTEXT_MIN}
                    max={PROVIDER_CONTEXT_LIMIT}
                    data-testid="ai-field-context-window"
                    value={draft.contextWindow}
                    placeholder={t("ai.settings.contextWindowPlaceholder")}
                    onChange={(e) => setDraft({ ...draft, contextWindow: e.currentTarget.value })}
                  />
                </label>
                {/* 支持图片（2026-12-18 附件功能）：模型能看图时打开——带图片的请求被
                    端点拒绝时，据此区分「不支持看图」与其它错误。 */}
                <label className="settings-row">
                  <span className="settings-label">{t("ai.settings.supportsImages")}</span>
                  <InfoHint text={t("ai.settings.supportsImagesHint")} />
                  <Switch
                    checked={draft.supportsImages}
                    label={t("ai.settings.supportsImages")}
                    testid="ai-field-supports-images"
                    onChange={(e) => setDraft({ ...draft, supportsImages: e.currentTarget.checked })}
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

        {/* --- 对话 / 执行（2026-12-21 设置页统一版式）：原「对话与执行」一组
            拆成两组，各自小标题 + 卡片；外层保留 ai-general-section 作为稳定
            定位点。开关行 div 包行（同设置页 2026-10-16 口径：label 包行命中面
            过大），可访问名经 Switch label 补回。 --- */}
        <div data-testid="ai-general-section">
          <SettingsGroup title={t("ai.settings.groupChat")} testid="ai-group-chat">
            <SettingsRow label={t("ai.settings.autoDiagnose")} hint={t("ai.settings.autoDiagnoseHint")}>
              <Switch
                testid="ai-enabled"
                label={t("ai.settings.autoDiagnose")}
                checked={enabled}
                onChange={(e) => {
                  const v = e.currentTarget.checked;
                  setEnabled(v);
                  void saveAiEnabled(v).catch((err) => setFormError(String(err)));
                }}
              />
            </SettingsRow>
            <SettingsRow label={t("ai.settings.summaryEnabled")} hint={t("ai.settings.summaryEnabledHint")}>
              <Switch
                testid="ai-summary-enabled"
                label={t("ai.settings.summaryEnabled")}
                checked={summaryEnabled}
                onChange={(e) => {
                  const v = e.currentTarget.checked;
                  setSummaryEnabled(v);
                  void saveAiSummaryEnabled(v).catch((err) => setFormError(String(err)));
                }}
              />
            </SettingsRow>
            <SettingsRow label={t("ai.settings.compaction")} hint={t("ai.settings.compactionHint")}>
              <Switch
                testid="ai-compaction-enabled"
                label={t("ai.settings.compaction")}
                checked={compactionEnabled}
                onChange={(e) => {
                  const v = e.currentTarget.checked;
                  setCompactionEnabled(v);
                  void saveAiCompactionEnabled(v).catch((err) => setFormError(String(err)));
                }}
              />
            </SettingsRow>
            <SettingsRow label={t("ai.settings.maxTokens")}>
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
              <Unit>{t("ai.settings.tokensUnit")}</Unit>
            </SettingsRow>
          </SettingsGroup>
          <SettingsGroup title={t("ai.settings.groupExec")} testid="ai-group-exec">
            {/* 新对话默认执行模式（2026-11-07 用户反馈：与面板下拉同款两档——
                逐条确认（默认）/ 自动执行；「规划」档已从 UI 移除。原生 select
                与设置页其余下拉一致（守卫只禁裸 checkbox）。 */}
            <SettingsRow label={t("ai.settings.defaultExecMode")} hint={t("ai.settings.defaultExecModeHint")}>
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
            </SettingsRow>
            {/* 执行护栏（2026-11-04 第三步）：三个数值都是「本机执行面」的
                上限，落 vault settings（跟着同步走——护栏是安全上限，不是
                个性偏好；跨设备一致更安全）。写入侧范围校验在 Rust。 */}
            <SettingsRow label={t("ai.settings.execTimeout")} hint={t("ai.settings.execTimeoutHint")}>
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
              <Unit>{t("ai.settings.unitSeconds")}</Unit>
            </SettingsRow>
            <SettingsRow label={t("ai.settings.autoMaxSteps")} hint={t("ai.settings.autoMaxStepsHint")}>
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
            </SettingsRow>
            <SettingsRow label={t("ai.settings.autoMaxDuration")} hint={t("ai.settings.autoMaxDurationHint")}>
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
              <Unit>{t("ai.settings.unitSeconds")}</Unit>
            </SettingsRow>
            {/* AI 只读探查总开关（2026-11-04 修补 B3）：关掉后「读文件 / 列
                目录」两个内建工具**不进 AI 工具目录**（模型看不到它们），其余
                工具（读输出尾 / 执行类 / 外部 MCP）不受影响。本机偏好。 */}
            <SettingsRow label={t("ai.settings.readProbe")} hint={t("ai.settings.readProbeHint")}>
              <Switch
                testid="ai-read-probe"
                label={t("ai.settings.readProbe")}
                checked={readProbe}
                onChange={(e) => {
                  const v = e.currentTarget.checked;
                  setReadProbe(v);
                  writeAiReadProbeEnabled(v);
                }}
              />
            </SettingsRow>
          </SettingsGroup>
        </div>

        {/* --- 脱敏（2026-12-21 统一版式）：整组说明挪到小标题 ⓘ；规则一行一条
            （SettingsItem），追加行 = 两个撑满输入框 + 添加钮 --- */}
        <SettingsGroup
          title={t("ai.settings.redaction")}
          hint={t("ai.settings.redactionHint")}
          testid="ai-redaction-section"
        >
          <SettingsRow label={t("ai.settings.redactHostname")}>
            <Switch
              testid="ai-redact-hostname"
              label={t("ai.settings.redactHostname")}
              checked={redaction.hostname}
              onChange={(e) => void toggleHostname(e.currentTarget.checked)}
            />
          </SettingsRow>
          {redaction.custom.map((r, i) => (
            <SettingsItem
              key={`${r.name}-${i}`}
              testid={`ai-rule-${i}`}
              name={<code>{r.name}</code>}
              meta={<code>{r.pattern}</code>}
              actions={
                <button
                  className="btn btn-ghost btn-sm danger"
                  data-testid={`ai-rule-delete-${i}`}
                  onClick={() => void removeCustomRule(i)}
                >
                  {t("common.delete")}
                </button>
              }
            />
          ))}
          <CustomRuleForm onAdd={(name, pattern) => void addCustomRule(name, pattern)} />
        </SettingsGroup>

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

/** 自定义规则追加行（name + pattern；保存前预检在 addCustomRule）。
 *  2026-12-21 统一版式：两个输入框并排撑满（ctl-grow），添加钮右靠。 */
function CustomRuleForm({ onAdd }: { onAdd: (name: string, pattern: string) => void }) {
  const { t } = useTranslation();
  const [name, setName] = useState("");
  const [pattern, setPattern] = useState("");
  return (
    <div className="settings-row">
      <span className="ctl-grow">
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
      </span>
      <button
        className="btn"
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
