// SyncSettings（Phase 5 Task 4）：设置页「同步」区——通道三选一配置 +
// 信封口令管理 + 测试连接 + 立即同步入口。
//
// 配置面（vault settings，sync.* 前缀）：
//   * sync.channel = "webdav" | "git" | "localdir"（当前通道）；
//   * sync.config.<kind> = 通道配置 JSON。sync.* 键走 validate_setting 的
//     未注册放行通道（T3 核实），且被 sync 导入三防线豁免（sync.* 不落库）
//     ——通道配置是本机簿记，永不被任何一次 pull 覆写。落库面 = vault
//     settings（本机主密码保护），与信封口令（云端面）分层，双层加密语义。
//   * git 通道 token：仅内嵌 https 远端（applyGitToken），明文存 vault
//     settings（本机加密面）；git.ts 文件头披露的临时克隆/进程参数暴露面
//     在 hint 明示。
// 口令面：系统钥匙链（sync_passphrase_* 命令，task-2 裁定归本任务落地）。
// 测试连接：用**当前草稿**（未保存也可测）构建 transport 走 test() 布尔面。
import { useEffect, useState, type FormEvent, useRef } from "react";
import { useTranslation } from "react-i18next";
import { vaultApi } from "../vault/api";
import { createGitTransport, tauriGitDeps, validateRepoUrl, type GitConfig } from "./git";
import { createLocalDirTransport, tauriLocalDirDeps } from "./localdir";
import { createWebdavTransport, type WebdavConfig } from "./webdav";
import { PassphraseDialog } from "./PassphraseDialog";
import type { SyncTransport } from "./transport";
import { InfoHint } from "../ui/InfoHint";
import { SettingsGroup, SettingsRow, SettingsSub, SettingsFoot, SettingsTag } from "../ui/SettingsGroup";

export type SyncChannelKind = "webdav" | "git" | "localdir";

export interface WebdavChannelConfig {
  server: string;
  remotePath: string;
  username: string;
  password: string;
}

export interface GitChannelConfig {
  repoUrl: string;
  branch: string;
  token: string;
}

export interface LocalDirChannelConfig {
  dir: string;
}

/** 设置页同步区全量配置（三通道草稿并存，kind 指当前生效通道）。 */
export interface SyncChannelSettings {
  kind: SyncChannelKind | null;
  webdav: WebdavChannelConfig;
  git: GitChannelConfig;
  localdir: LocalDirChannelConfig;
}

export const SYNC_CHANNEL_KEY = "sync.channel";
export const syncConfigKey = (kind: SyncChannelKind): string => `sync.config.${kind}`;

export const EMPTY_CHANNEL_SETTINGS: SyncChannelSettings = {
  kind: null,
  webdav: { server: "", remotePath: "", username: "", password: "" },
  git: { repoUrl: "", branch: "main", token: "" },
  localdir: { dir: "" },
};

/** token 内嵌（git.ts 披露的可选路径）：仅 https 且尚无 userinfo 时插入
 * oauth2:<token>@；其余形态原样返回（凭据交给 credential helper）。 */
export function applyGitToken(repoUrl: string, token: string): string {
  const trimmed = token.trim();
  if (trimmed === "") return repoUrl;
  if (!/^https:\/\//i.test(repoUrl)) return repoUrl;
  const rest = repoUrl.replace(/^https:\/\//i, "");
  if (rest.includes("@")) return repoUrl;
  return `https://oauth2:${encodeURIComponent(trimmed)}@${rest}`;
}

/** 由配置构建生产 transport（SyncDialog 复用；git 通道走 Rust 白名单桥）。 */
export function buildTransport(kind: SyncChannelKind, cfg: SyncChannelSettings): SyncTransport {
  switch (kind) {
    case "webdav": {
      const webdav = cfg.webdav;
      const config: WebdavConfig = {
        server: webdav.server,
        remotePath: webdav.remotePath === "" ? undefined : webdav.remotePath,
        username: webdav.username,
        password: webdav.password,
      };
      return createWebdavTransport(config);
    }
    case "git": {
      const git = cfg.git;
      const config: GitConfig = {
        repoUrl: applyGitToken(git.repoUrl, git.token),
        branch: git.branch === "" ? undefined : git.branch,
      };
      return createGitTransport(config, tauriGitDeps());
    }
    case "localdir":
      return createLocalDirTransport({ dir: cfg.localdir.dir }, tauriLocalDirDeps());
  }
}

/** 读取持久化配置（vault settings；非 Tauri/后端不可达 → 空配置）。 */
export async function loadChannelSettings(): Promise<SyncChannelSettings> {
  try {
    const kind = await vaultApi.settings.get<SyncChannelKind>(SYNC_CHANNEL_KEY);
    const [webdav, git, localdir] = await Promise.all([
      vaultApi.settings.get<Partial<WebdavChannelConfig>>(syncConfigKey("webdav")),
      vaultApi.settings.get<Partial<GitChannelConfig>>(syncConfigKey("git")),
      vaultApi.settings.get<Partial<LocalDirChannelConfig>>(syncConfigKey("localdir")),
    ]);
    return {
      kind: kind === "webdav" || kind === "git" || kind === "localdir" ? kind : null,
      webdav: { ...EMPTY_CHANNEL_SETTINGS.webdav, ...(webdav ?? {}) },
      git: { ...EMPTY_CHANNEL_SETTINGS.git, ...(git ?? {}) },
      localdir: { ...EMPTY_CHANNEL_SETTINGS.localdir, ...(localdir ?? {}) },
    };
  } catch {
    return { ...EMPTY_CHANNEL_SETTINGS };
  }
}

export interface SyncSettingsProps {
  /** 立即同步入口（App 根部挂 SyncDialog）。 */
  onOpenSync: () => void;
  /** 是否处于当前激活分区（设置页分区分组懒加载，2026-10-30 修复）：
   *  用户打开设置看通用/外观/关于等其他分区时，后台绝对不预跑同步通道探测
   *  与口令查询，从根源上杜绝在非同步分区偷跑任何敏感系统调用。
   *  缺省 true（独立测试或单挂时可用）。 */
  active?: boolean;
}

export function SyncSettings({ onOpenSync, active = true }: SyncSettingsProps) {
  const { t } = useTranslation();
  const [cfg, setCfg] = useState<SyncChannelSettings>(EMPTY_CHANNEL_SETTINGS);
  const [saved, setSaved] = useState<SyncChannelSettings | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saveFlash, setSaveFlash] = useState(false);
  const [testBusy, setTestBusy] = useState(false);
  const [testResult, setTestResult] = useState<"ok" | "fail" | null>(null);

  const [hasPassphrase, setHasPassphrase] = useState(false);
  /** 口令弹框开关（2026-10-29 用户需求：不再在设置页里展开成表单，改为弹框）。 */
  const [passOpen, setPassOpen] = useState(false);
  /** 「清除记住的口令」失败面（钥匙链写保护等）——**留在设置页行尾**：
   *  清除动作发生在弹框关闭态，错误必须仍可见（ui2 T4 扫描清偿）。 */
  const [forgetError, setForgetError] = useState<string | null>(null);

  // 分区重挂载不重置草稿（2026-11 审计 P1）：面板 hidden 保持挂载，但
  // effect 依赖 [active] 会在每次切回 sync 分区时重跑 loadChannelSettings →
  // setCfg(loaded) 把所有通道的未保存草稿静默冲掉。改为只在首次激活装载；
  // 口令状态（hasPassphrase）仍每次刷新（廉价读）。
  const loadedOnceRef = useRef(false);
  useEffect(() => {
    if (!active) return;
    let disposed = false;
    void (async () => {
      if (!loadedOnceRef.current) {
        loadedOnceRef.current = true;
        const loaded = await loadChannelSettings();
        if (!disposed) {
          setCfg(loaded);
          setSaved(loaded.kind === null ? null : loaded);
        }
      }
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const stored = await invoke<string | null>("sync_passphrase_get");
        if (!disposed) setHasPassphrase(stored !== null && stored !== "");
      } catch {
        // 非 Tauri 环境：口令状态未知，按未设置呈现（设置时再报错）。
      }
    })();
    return () => {
      disposed = true;
    };
  }, [active]);

  const patch = (part: Partial<SyncChannelSettings>) => {
    setCfg((c) => ({ ...c, ...part }));
    setFormError(null);
    setSaveFlash(false);
    setTestResult(null);
  };

  /** 保存前校验（草稿面；test 连接共用）。返回 i18n key 或 null。 */
  function validateDraft(kind: SyncChannelKind, c: SyncChannelSettings): string | null {
    if (kind === "webdav" && !/^https?:\/\//i.test(c.webdav.server.trim())) {
      return "sync.errServerHttp";
    }
    if (kind === "git") {
      try {
        validateRepoUrl(applyGitToken(c.git.repoUrl, c.git.token));
      } catch (e) {
        return e instanceof Error ? `sync.errRepoUrl|${e.message}` : "sync.errRepoUrl";
      }
      if (c.git.branch.trim() === "") return "sync.errBranchEmpty";
    }
    if (kind === "localdir" && c.localdir.dir.trim() === "") return "sync.errDirEmpty";
    return null;
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (cfg.kind === null) return;
    const err = validateDraft(cfg.kind, cfg);
    if (err !== null) {
      setFormError(err);
      return;
    }
    try {
      const key = cfg.kind;
      await vaultApi.settings.set(SYNC_CHANNEL_KEY, key);
      const draft =
        key === "webdav" ? cfg.webdav : key === "git" ? { ...cfg.git, token: cfg.git.token } : cfg.localdir;
      await vaultApi.settings.set(syncConfigKey(key), draft);
      // saved 快照只拍**当前通道**：整 cfg 快照会把未保存的其他通道草稿也
      // 盖章成「已保存」，draftDirty 提示被抹平（用户以为已生效，立即同步
      // 实际跑的是盘上的旧配置）。
      setSaved((prev) => {
        const base =
          prev ?? { kind: cfg.kind, webdav: cfg.webdav, git: cfg.git, localdir: cfg.localdir };
        return { ...base, kind: key, [key]: cfg[key] } as typeof base;
      });
      setSaveFlash(true);
      setFormError(null);
    } catch (err2) {
      setFormError(`sync.errSave|${err2 instanceof Error ? err2.message : String(err2)}`);
    }
  }

  async function testConnection() {
    if (cfg.kind === null) return;
    const err = validateDraft(cfg.kind, cfg);
    if (err !== null) {
      setFormError(err);
      return;
    }
    setTestBusy(true);
    setTestResult(null);
    try {
      const transport = buildTransport(cfg.kind, cfg);
      const ok = await transport.test();
      setTestResult(ok ? "ok" : "fail");
    } catch {
      setTestResult("fail");
    } finally {
      setTestBusy(false);
    }
  }

  async function chooseDir() {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const picked = await open({ directory: true, multiple: false });
      if (typeof picked === "string" && picked !== "") {
        patch({ localdir: { ...cfg.localdir, dir: picked } });
      }
    } catch {
      // 非 Tauri 环境：系统目录框不存在，按钮无效果。
    }
  }

  /** 口令保存（弹框提交）：成功即关弹框并翻徽标；失败抛给弹框内呈现。 */
  async function savePassphrase(passphrase: string): Promise<void> {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("sync_passphrase_set", { value: passphrase });
    setHasPassphrase(true);
    setPassOpen(false);
    setForgetError(null);
  }

  async function forgetPassphrase() {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("sync_passphrase_del");
      setHasPassphrase(false);
      setForgetError(null);
    } catch (err) {
      // 清除失败（钥匙链写保护等）：状态不翻转（徽标仍「已设置」= 诚实面），
      // 错误经行尾面（forgetError）上屏——此前 finally 直翻 false 属假成功 +
      // unhandled rejection（ui2 T4 扫描清偿）。
      setForgetError(`sync.errForget|${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** i18n 值含「|」后缀错误原文的复合键（errRepoUrl|<原始消息>）。 */
  const renderError = (key: string | null): string | null => {
    if (key === null) return null;
    const [k, ...rest] = key.split("|");
    return rest.length > 0 ? t(k, { message: rest.join("|") }) : t(k);
  };

  const canSyncNow = saved !== null;
  // Minor-2（fix round 1）：立即同步跑的是**已保存**配置——草稿有未保存改动
  // 时亮 hint 明示「更改保存后生效」（按钮保持可用：已存配置仍是合法同步面）。
  const draftDirty =
    saved !== null &&
    JSON.stringify({ kind: saved.kind, webdav: saved.webdav, git: saved.git, localdir: saved.localdir }) !==
      JSON.stringify({ kind: cfg.kind, webdav: cfg.webdav, git: cfg.git, localdir: cfg.localdir });

  return (
    <section aria-label={t("sync.sectionTitle")} data-testid="sync-section">
      {/* 2026-12-21 设置页统一版式：「同步通道」「信封口令」两组——组动作
          （立即同步）在小标题右侧，表单按钮（测试连接/保存配置）在卡片底部，
          提示/结果行收进卡片（SettingsSub），不再是卡片外的散行。 */}
      <h3 className="settings-pane-title">{t("settings.sectionSync")}</h3>

      <SettingsGroup
        title={t("sync.channel")}
        testid="sync-group-channel"
        form={{ onSubmit: (e) => void save(e) }}
        actions={
          <button
            type="button"
            className="btn btn-tonal"
            data-testid="sync-now"
            disabled={!canSyncNow}
            onClick={onOpenSync}
          >
            {t("sync.now")}
          </button>
        }
      >
        {/* 首行：通道三选一（现有控件/键/行为不变；ⓘ 解释整组通道） */}
        <div className="settings-row form-row" role="radiogroup" aria-label={t("sync.channel")}>
          <span className="settings-label">
            <span>{t("sync.channel")}</span>
            <InfoHint text={t("sync.channelHint")} />
          </span>
          <span className="ctl-grow">
            {(["webdav", "git", "localdir"] as const).map((kind) => (
              <label key={kind}>
                <input
                  type="radio"
                  name="sync-channel"
                  data-testid={`sync-channel-${kind}`}
                  checked={cfg.kind === kind}
                  onChange={() => patch({ kind })}
                />
                {t(`sync.channel${kind[0]!.toUpperCase()}${kind.slice(1)}`)}
              </label>
            ))}
          </span>
        </div>

        {cfg.kind === "webdav" && (
          <>
            <label className="settings-row form-row">
              <span className="settings-label">
                <span>{t("sync.webdav.server")}</span>
                <InfoHint text={t("sync.webdav.hint")} />
              </span>
              <span className="ctl-grow">
                <input
                  data-testid="sync-webdav-server"
                  type="text"
                  placeholder={t("sync.webdav.serverPlaceholder")}
                  value={cfg.webdav.server}
                  onChange={(e) => patch({ webdav: { ...cfg.webdav, server: e.currentTarget.value } })}
                />
              </span>
            </label>
            <label className="settings-row form-row">
              <span className="settings-label">
                <span>{t("sync.webdav.remotePath")}</span>
              </span>
              <span className="ctl-grow">
                <input
                  data-testid="sync-webdav-remotepath"
                  type="text"
                  placeholder={t("sync.webdav.remotePathPlaceholder")}
                  value={cfg.webdav.remotePath}
                  onChange={(e) => patch({ webdav: { ...cfg.webdav, remotePath: e.currentTarget.value } })}
                />
              </span>
            </label>
            <label className="settings-row form-row">
              <span className="settings-label">
                <span>{t("sync.webdav.username")}</span>
              </span>
              <span className="ctl-grow">
                <input
                  data-testid="sync-webdav-username"
                  type="text"
                  autoComplete="off"
                  value={cfg.webdav.username}
                  onChange={(e) => patch({ webdav: { ...cfg.webdav, username: e.currentTarget.value } })}
                />
              </span>
            </label>
            <label className="settings-row form-row">
              <span className="settings-label">
                <span>{t("sync.webdav.password")}</span>
              </span>
              <span className="ctl-grow">
                <input
                  data-testid="sync-webdav-password"
                  type="password"
                  autoComplete="new-password"
                  value={cfg.webdav.password}
                  onChange={(e) => patch({ webdav: { ...cfg.webdav, password: e.currentTarget.value } })}
                />
              </span>
            </label>
          </>
        )}

        {cfg.kind === "git" && (
          <>
            <label className="settings-row form-row">
              <span className="settings-label">
                <span>{t("sync.git.repoUrl")}</span>
                <InfoHint text={t("sync.git.hint")} />
              </span>
              <span className="ctl-grow">
                <input
                  data-testid="sync-git-repourl"
                  type="text"
                  value={cfg.git.repoUrl}
                  onChange={(e) => patch({ git: { ...cfg.git, repoUrl: e.currentTarget.value } })}
                />
              </span>
            </label>
            <label className="settings-row form-row">
              <span className="settings-label">
                <span>{t("sync.git.branch")}</span>
              </span>
              <span className="ctl-grow">
                <input
                  data-testid="sync-git-branch"
                  type="text"
                  value={cfg.git.branch}
                  onChange={(e) => patch({ git: { ...cfg.git, branch: e.currentTarget.value } })}
                />
              </span>
            </label>
            <label className="settings-row form-row">
              <span className="settings-label">
                <span>{t("sync.git.token")}</span>
                <InfoHint text={t("sync.git.tokenHint")} />
              </span>
              <span className="ctl-grow">
                <input
                  data-testid="sync-git-token"
                  type="password"
                  autoComplete="off"
                  value={cfg.git.token}
                  onChange={(e) => patch({ git: { ...cfg.git, token: e.currentTarget.value } })}
                />
              </span>
            </label>
          </>
        )}

        {cfg.kind === "localdir" && (
          <div className="settings-row form-row">
            <span className="settings-label">
              <span>{t("sync.localdir.dir")}</span>
              <InfoHint text={t("sync.localdir.hint")} />
            </span>
            <span className="ctl-grow">
              <span data-testid="sync-localdir-dir">{cfg.localdir.dir}</span>
              <button
                type="button"
                className="btn"
                data-testid="sync-localdir-choose"
                onClick={() => void chooseDir()}
              >
                {t("sync.localdir.choose")}
              </button>
            </span>
          </div>
        )}

        {/* 保存/测试的结果、校验错误与两条提示都隶属这张卡片（SettingsSub，
            不再是卡片外的散行） */}
        {formError !== null && (
          <SettingsSub testid="sync-form-error">
            <span className="form-error">{renderError(formError)}</span>
          </SettingsSub>
        )}
        {testResult !== null && (
          <SettingsSub testid="sync-test-result">
            <span className={testResult === "ok" ? "settings-hint" : "form-error"}>
              {testResult === "ok" ? t("sync.testOk") : t("sync.testFail")}
            </span>
          </SettingsSub>
        )}
        {!canSyncNow && (
          <SettingsSub testid="sync-need-channel">
            <span className="settings-hint">{t("sync.needChannel")}</span>
          </SettingsSub>
        )}
        {draftDirty && (
          <SettingsSub testid="sync-dirty-hint">
            <span className="settings-hint">{t("sync.dirtyHint")}</span>
          </SettingsSub>
        )}

        {cfg.kind !== null && (
          <SettingsFoot>
            <button
              type="button"
              className="btn"
              data-testid="sync-test"
              disabled={testBusy}
              onClick={() => void testConnection()}
            >
              {testBusy ? t("sync.testing") : t("sync.test")}
            </button>
            <button type="submit" className="btn btn-accent" data-testid="sync-save">
              {saveFlash ? t("sync.saved") : t("sync.save")}
            </button>
          </SettingsFoot>
        )}
      </SettingsGroup>

      {/* --- 信封口令（钥匙链） --- */}
      <SettingsGroup title={t("sync.passphrase.title")} testid="sync-group-passphrase">
        <SettingsRow label={t("sync.passphrase.title")} hint={t("sync.passphrase.hint")} testid="sync-passphrase-row">
          {/* SettingsTag 不收 testid：外面包一层 span 承载既有 testid（徽标
              文案面不变：已存钥匙链 / 未设置）。 */}
          <span data-testid="sync-passphrase-status">
            <SettingsTag>
              {hasPassphrase ? t("sync.passphrase.statusSet") : t("sync.passphrase.statusUnset")}
            </SettingsTag>
          </span>
          <button type="button" className="btn" data-testid="sync-passphrase-toggle" onClick={() => setPassOpen(true)}>
            {hasPassphrase ? t("sync.passphrase.change") : t("sync.passphrase.set")}
          </button>
          {hasPassphrase && (
            <button
              type="button"
              className="btn btn-ghost btn-sm danger"
              data-testid="sync-passphrase-forget"
              onClick={() => void forgetPassphrase()}
            >
              {t("sync.passphrase.forget")}
            </button>
          )}
        </SettingsRow>
        {/* 「清除记住的口令」失败面留在行尾（**不进弹框**）：清除动作发生在弹框
            关闭态，错误必须仍可见（ui2 T4 扫描清偿）。口令本身的校验/保存错误
            在弹框内呈现（sync-passphrase-error）。 */}
        {forgetError !== null && (
          <SettingsSub testid="sync-passphrase-forget-error">
            <span className="form-error">{renderError(forgetError)}</span>
          </SettingsSub>
        )}
      </SettingsGroup>

      {/* 设置/更改口令 = 弹框（2026-10-29 用户需求：同「立即同步」弹法，叠在
          设置页之上、设置页不被顶掉）。 */}
      <PassphraseDialog
        open={passOpen}
        hasPassphrase={hasPassphrase}
        onSave={savePassphrase}
        onClose={() => setPassOpen(false)}
      />
    </section>
  );
}
