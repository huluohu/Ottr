// SecuritySettings（T11，A7）：安全设置对话框。
// * 模式面：keyring（钥匙链直取，无锁概念）/ password（主密码）+ 说明；
// * 升级向导三步（keyring → password）：设密码（含确认与 ≥8 校验）→
//   重加密进度（ottr://reencrypt-progress 事件驱动）→ 完成（字段数收尾）；
// * 失焦自动锁定配置（password 模式专属；0 = 关）、剪贴板清空配置（0 = 关）；
// * 手动锁定按钮（password 模式；Task 14 快捷键接 vault_lock 同一命令）；
// * 外观（主题网格）/语言两项沿用 T2 词典键——persist 已迁 vault settings
//   （ThemeContext / i18n index 负责读写，本页只触发 setMode/setLang）。
import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import { vaultApi, type HostKeyAuditStatus, type ReencryptProgress } from "../vault/api";
import { useTheme, THEME_IDS, type ThemeMode } from "../theme/ThemeContext";
import {
  AUTO_TERMINAL_THEME_ID,
  TERMINAL_THEME_GALLERY,
  type TerminalThemeDef,
} from "../theme/gallery";
import { parseThemeFileBytes } from "../theme/importers";
import { useTerminalThemeStore } from "../theme/terminalThemeStore";
import { useLanguage, type Lang , LANGS, LANG_LABEL_KEY } from "../i18n";
import { Switch } from "../ui/Switch";
import { setOttyEnabled, useOttyStore } from "../ui/otty/ottyStore";
// Ask Ottr 悬浮球开关/重置（ask-ottr-orb Task 4）：镜像面 = ai/orbStore，
// vault 真源由 store.setEnabled 异步落库（同 ottyStore 口径：失败不回滚镜像
// 但 toast 可见）。
import { useOrbStore } from "../ai/orbStore";
import { OrbVisibilityHint } from "../ai/OrbVisibilityHint";
import { loadTerminalSettings, saveTerminalSettings } from "../terminal/ContextMenu";
import { setSudoAutofillGate } from "../terminal/SudoAutofill";
import { useEscClose } from "../ui/useEscClose";
import { PaneErrorBoundary } from "../ui/PaneErrorBoundary";
import { UpdateCheck } from "../update/UpdateCheck";
import { useVaultLockStore } from "./VaultLockStore";
import { SyncSettings } from "../sync/SyncSettings";
import { SyncDialog } from "../sync/SyncDialog";
import { AISettings } from "../ai/AISettings";
import { getVersion } from "@tauri-apps/api/app";
import { AlertSettings } from "../notify/AlertSettings";
import { ShortcutSettings } from "./ShortcutSettings";
import { McpSettings } from "./McpSettings";
import { useDelayedUnmount } from "../ui/useDelayedUnmount";
import { DialogClose } from "../ui/DialogClose";
import { SettingsGroup, SettingsRow, SettingsSub, SettingsTag } from "../ui/SettingsGroup";

export interface SecuritySettingsProps {
  open: boolean;
  onClose: () => void;
  /** 外部定向打开（AI 设置跳转/检查更新入口）：本次打开落地的分区；
   * null = 默认通用区。仅在本轮 open=true 时消费。 */
  initialPane?: SettingsPane | null;
}

const REENCRYPT_EVENT = "ottr://reencrypt-progress";

/**
 * 主密码最小长度（BL-202 双端口径）：**同值同语义**对齐 Rust 权威校验
 * `ottr-vault store.rs::MASTER_PASSWORD_MIN_LEN`（值同为 8）。
 *
 * 语义 = **Unicode 码点数**（Rust `chars().count()`），不是 JS `.length`
 * （UTF-16 码元数，增补平面字符计 2）——预检比权威门卫严一格或松一格都会
 * 出现「前端放行、后端拒绝」的分叉体验（如 4 个 emoji：.length=8、码点=4）。
 * 预检只是 UX 提前拦截，Rust 校验仍是权威（绕过前端直连 IPC 也拦得住）。
 */
export const MIN_MASTER_PASSWORD = 8;

/** 主密码长度计量：Unicode 码点数（与 Rust `chars().count()` 同口径，见上）。
 * 导出给 LockScreen 首解锁预检共用（BL-202 同值同语义，单一事实源）。 */
export function masterPasswordCodePoints(s: string): number {
  return [...s].length;
}

const AUTOLOCK_CHOICES = [0, 1, 5, 10, 30] as const; // 分钟；0 = 关
const CLIPBOARD_CHOICES = [0, 10, 30, 60] as const; // 秒；0 = 关
// 终端字体族候选（2026-10-10 字体/字号项；空 = xterm 默认栈）
const FONT_CHOICES = ["Menlo", "Monaco", "SF Mono", "JetBrains Mono", "Fira Code", "Courier New"] as const;
// 终端字号候选（pt）
const FONT_SIZE_CHOICES = [10, 11, 12, 13, 14, 16, 18, 20] as const;
// theme-suite T2：主题 id 全集（= ThemeContext.ThemeMode；跟随系统保留为一卡）。
// 主题网格 = THEME_IDS 派生（registry 单源，手写清单已退役）。
export const THEME_CHOICES: readonly ThemeMode[] = THEME_IDS;
// 语言选项 = LANGS 派生（三语：简/繁/EN）。
const LANG_CHOICES: readonly Lang[] = LANGS;

// 2026-10-09 设置页交互重构：左侧分区导航 + 右侧内容面板（原单列长滚动、
// 行为开关混进外观节）。未激活面板 hidden 隐藏但**保持挂载**——控件状态、
// 升级/降级向导进度与既有测试断言都不因切换丢面；DOM 顺序 = 导航顺序
// （Tab 序一致）。面板内滚动替代整窗滚动（样式见 16-lock-security.css）。
// 2026-10-14 用户裁定（最佳实践）：「通用」排第一、设置打开默认落地通用区
// （系统设置类应用的通行序），打开落点与关闭重置同步改 general。
export type SettingsPane =
  | "general"
  | "security"
  | "sync"
  | "alerts"
  | "shortcuts"
  | "mcp"
  | "appearance"
  | "ai"
  | "about";
const PANE_TABS: ReadonlyArray<{ id: SettingsPane; labelKey: string }> = [
  { id: "general", labelKey: "settings.sectionGeneral" },
  { id: "security", labelKey: "settings.sectionSecurity" },
  { id: "sync", labelKey: "settings.sectionSync" },
  { id: "alerts", labelKey: "settings.sectionAlerts" },
  { id: "mcp", labelKey: "settings.sectionMcp" },
  { id: "appearance", labelKey: "settings.sectionAppearance" },
  { id: "shortcuts", labelKey: "settings.sectionShortcuts" },
  { id: "ai", labelKey: "settings.sectionAi" },
  { id: "about", labelKey: "settings.sectionAbout" },
];

const PANE_ICONS: Record<SettingsPane, ReactNode> = {
  general: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  ),
  appearance: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="13.5" cy="6.5" r=".5" fill="currentColor" />
      <circle cx="17.5" cy="10.5" r=".5" fill="currentColor" />
      <circle cx="8.5" cy="7.5" r=".5" fill="currentColor" />
      <circle cx="6.5" cy="12.5" r=".5" fill="currentColor" />
      <path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.563-2.512 5.563-5.563C22 6.5 17.5 2 12 2z" />
    </svg>
  ),
  security: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
      <path d="M7 11V7a5 5 0 0 1 10 0v4" />
    </svg>
  ),
  sync: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z" />
    </svg>
  ),
  alerts: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
      <path d="M13.73 21a2 2 0 0 1-3.46 0" />
    </svg>
  ),
  mcp: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M19.439 7.85c0-1.57-1.28-2.85-2.85-2.85a2.85 2.85 0 0 0-2.85 2.85V10H9.5V7.85A2.85 2.85 0 0 0 6.65 5C5.08 5 3.8 6.28 3.8 7.85c0 1.25.8 2.3 1.93 2.68L5.7 14.5c0 1.57 1.28 2.85 2.85 2.85a2.85 2.85 0 0 0 2.85-2.85V12h4.24v2.15c0 1.57 1.28 2.85 2.85 2.85 1.57 0 2.85-1.28 2.85-2.85 0-1.25-.8-2.3-1.93-2.68l.03-3.97c1.13-.38 1.93-1.43 1.93-2.68z" />
    </svg>
  ),
  shortcuts: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2" y="4" width="20" height="16" rx="2" />
      <line x1="6" y1="8" x2="6" y2="8" />
      <line x1="10" y1="8" x2="10" y2="8" />
      <line x1="14" y1="8" x2="14" y2="8" />
      <line x1="18" y1="8" x2="18" y2="8" />
      <line x1="6" y1="12" x2="6" y2="12" />
      <line x1="18" y1="12" x2="18" y2="12" />
      <line x1="8" y1="16" x2="16" y2="16" />
    </svg>
  ),
  ai: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z" />
    </svg>
  ),
  about: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="10" />
      <line x1="12" y1="16" x2="12" y2="12" />
      <line x1="12" y1="8" x2="12.01" y2="8" />
    </svg>
  ),
};
// B9 指纹巡检间隔（秒）：1h / 6h / 24h（默认）/ 7d（Rust 校验 60-604800）
const HOSTKEY_AUDIT_CHOICES = [3_600, 21_600, 86_400, 604_800] as const;

const SETTING_HOSTKEY_AUDIT = "security.hostkey_audit_enabled";
const SETTING_HOSTKEY_AUDIT_INTERVAL = "security.hostkey_audit_interval_secs";
type WizardStep = "password" | "progress" | "done";

export function SecuritySettings({
  open,
  onClose,
  initialPane = null,
}: SecuritySettingsProps) {
  const { t } = useTranslation();
  const { mode: themeMode, setMode } = useTheme();
  const { lang, setLang } = useLanguage();
  // 终端配色（B2 主题生态）：选择/清单全局 store（App 就绪门已 syncFromVault）。
  const terminalSelection = useTerminalThemeStore((s) => s.selection);
  const terminalCustom = useTerminalThemeStore((s) => s.custom);
  const selectTerminalTheme = useTerminalThemeStore((s) => s.select);
  const removeTerminalTheme = useTerminalThemeStore((s) => s.removeCustom);
  const selectedCustomDef = terminalCustom.find((t2) => t2.id === terminalSelection) ?? null;
  const lockMode = useVaultLockStore((s) => s.mode);
  const lock = useVaultLockStore((s) => s.lock);

  // 升级向导状态（password/progress/done）。
  const [wizard, setWizard] = useState<WizardStep | null>(null);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [wizardError, setWizardError] = useState<string | null>(null);
  const [progress, setProgress] = useState<ReencryptProgress>({ done: 0, total: 0 });
  const [fieldsDone, setFieldsDone] = useState<number | null>(null);
  // 主密码升级坏字段丢弃（2026-10-16 用户需求）：严格失败（后端发
  // UNREADABLE_SEALED_FIELD 标记，见下）后向导给出「丢弃并继续」选项；
  // 完成页点名被置空的字段。
  const [droppedFields, setDroppedFields] = useState<string[]>([]);
  const [upgrading, setUpgrading] = useState(false);

  // 降级向导状态（no-lock 任务：password → keyring「切换到免密模式」）。
  const [downgradeStep, setDowngradeStep] = useState<"confirm" | "progress" | "done" | null>(null);
  const [downgradePassword, setDowngradePassword] = useState("");
  const [downgradeError, setDowngradeError] = useState<string | null>(null);

  // 配置项本地镜像（open 时从 vault settings 现读；改动即写）。
  const [autolock, setAutolock] = useState<number | null>(null);
  const [clipboard, setClipboard] = useState<number | null>(null);
  // A12（Task 14）：关窗到托盘开关（Rust 侧 CloseRequested 读同一键）。
  const [closeToTray, setCloseToTray] = useState<boolean | null>(null);
  // 窗口状态记忆（2026-11-07 用户需求）：记住上次的窗口尺寸/位置/最大化。
  // 机器本地文件（data_root/window-state.json），不进 vault——几何属机器属性，
  // 随 vault 同步会把 A 屏几何带到 B 屏；启动恢复在 Rust setup（早于 vault）。
  const [rememberWindowSize, setRememberWindowSize] = useState<boolean | null>(null);
  // Task 15 fix 1/5：shell 集成自动注入开关（⌘R 历史入库/报错即诊的数据源）。
  const [shellIntegration, setShellIntegration] = useState<boolean | null>(null);
  // 录制默认保存目录（空串 = 未设置走兜底；2026-10-12 用户需求）。
  const [recordingSaveDir, setRecordingSaveDir] = useState<string>("");

  async function pickRecordingDir() {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const picked = await open({ directory: true, title: t("settings.recordingDirPick") });
      if (typeof picked === "string") {
        setRecordingSaveDir(picked);
        await vaultApi.settings.set("recording.saveDir", picked);
      }
    } catch (err) {
      setWizardError(String(err));
    }
  }
  // B9（Task 6）：指纹巡检开关/间隔 + sudo 自动填充开关（默认关；开启须确认框）。
  const [hostkeyAudit, setHostkeyAudit] = useState<boolean | null>(null);
  const [hostkeyAuditInterval, setHostkeyAuditInterval] = useState<number | null>(null);
  // 巡检状态可见面（2026-10-13「Windows 静默空转」修复）：hostkey_audit_status
  // 快照 + 手动巡检 in-flight 位。null = 尚未拉到（非 Tauri 环境）。
  const [hostkeyStatus, setHostkeyStatus] = useState<HostKeyAuditStatus | null>(null);
  const [hostkeyAuditRunning, setHostkeyAuditRunning] = useState(false);
  // 状态行文案：工具缺席 > 未巡检 > 最近一轮（时刻 + 检查/变更计数）
  const hostkeyStatusText = (() => {
    const last = hostkeyStatus?.last ?? null;
    if (last === null) return t("security.hostkeyStatusNever");
    if (!last.available) return t("security.hostkeyStatusUnavailable");
    const when = new Date(last.at * 1000).toLocaleString();
    return `${t("security.hostkeyStatusLast")} ${when} · ${t("security.hostkeyStatusResult", { checked: last.checked, changed: last.changed })}`;
  })();
  const refreshHostkeyAuditStatus = useCallback(() => {
    // Promise.resolve 兜底：测试 mock 对未列命令返回 undefined（非 thenable）
    void Promise.resolve(vaultApi.knownHosts.auditStatus())
      .then(setHostkeyStatus)
      .catch(() => {});
  }, []);
  const runHostkeyAuditNow = useCallback(async () => {
    setHostkeyAuditRunning(true);
    try {
      await vaultApi.knownHosts.auditRun();
    } catch (e) {
      // 不可用（如 Windows 缺 ssh-keyscan）：错误经状态行 + 常驻提示可见
      console.warn("[hostkey] audit run failed:", e);
    }
    try {
      setHostkeyStatus(await vaultApi.knownHosts.auditStatus());
    } catch {
      // 状态拉取失败不打断（提示行保持旧值）
    }
    setHostkeyAuditRunning(false);
  }, []);
  const [sudoAutofill, setSudoAutofill] = useState<boolean | null>(null);
  // Otty 情感时刻开关（2026-10-16 视觉重设计 M3，报告红线②「默认开但必须
  // 可一键关」）：null = 读取中；镜像面 = ui/otty ottyStore（syncOttyFromVault
  // 启动对齐），此处三态直读 store——设置页与运行面永不分叉。
  const ottyEnabled = useOttyStore((s) => s.enabled);
  // Ask Ottr 悬浮球开关（ask-ottr-orb Task 4）：null = 尚未从 vault 加载——
  // 显示按默认开、交互暂禁（防「读取中先显示关」误导）；镜像面 = ai/orbStore。
  const orbEnabled = useOrbStore((s) => s.enabled);
  const [sudoConfirm, setSudoConfirm] = useState(false);
  const sudoConfirmRef = useRef<HTMLDivElement | null>(null);
  // 确认框可见性（2026-10-15 用户反馈「点击无反应」事故）：开关在长滚动页
  // 尾部，行内确认框插在视口外——出现时必须滚动到位并聚焦，否则等于静默。
  useEffect(() => {
    if (!sudoConfirm) return;
    sudoConfirmRef.current?.scrollIntoView?.({ behavior: "smooth", block: "center" });
    sudoConfirmRef.current?.focus();
  }, [sudoConfirm]);
  // 分区导航当前面板（默认安全——对话框的历史主区）。
  const [pane, setPane] = useState<SettingsPane>("general");
  const [searchQuery, setSearchQuery] = useState("");
  // 关于分区版本号（getVersion；非 Tauri 隐藏行）
  const [appVersion, setAppVersion] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    getVersion()
      .then(setAppVersion)
      .catch(() => setAppVersion(null));
    refreshHostkeyAuditStatus();
  }, [open, refreshHostkeyAuditStatus]);
  // 关闭交互统一（2026-10-08）：Esc = 右上 X 等价；sudo 确认子层打开时先收
  // 子层（Esc 逐层退出，不跨层关闭整个面板）——consumeSubLayer 口径。
  useEscClose(open, onClose, () => {
    if (sudoConfirm) {
      setSudoConfirm(false);
      return true;
    }
    return false;
  });
  // 同步流程对话框 = 本设置页的**子弹框**（2026-10-26 用户反馈「弹出同步弹框
  // 时不要隐藏下面的设置面板」）：此前它占全局弹窗槽位、开启即顶掉设置页，
  // 关闭再跳回设置页——形态上是「换页」不是「叠层」。现由设置页自持开关、
  // portal 到 body 叠在设置之上（同 z 层、DOM 靠后即在上），设置全程不动；
  // Esc 走栈式 useEscClose 只收最上层。设置页关闭时一并收起，重开不残留。
  const [syncOpen, setSyncOpen] = useState(false);
  useEffect(() => {
    if (!open) setSyncOpen(false);
  }, [open]);
  // B2 主题生态（Phase 2 Task 9）：配色导入的本地反馈面（选择/清单在全局 store）。
  const themeFileRef = useRef<HTMLInputElement | null>(null);
  const [themeImportError, setThemeImportError] = useState<string | null>(null);
  const [themeImportedCount, setThemeImportedCount] = useState<number | null>(null);
  // 终端字体族/字号（外观分节，2026-10-10；localStorage 终端设置 + 事件广播）
  const [termFont, setTermFont] = useState<string | null>(null);
  const [termFontSize, setTermFontSize] = useState<number | null>(null);
  // 读屏模式（2026-11 性能审计改设置项，默认关）：广播 ottr://terminal-settings
  // 与字体同路，活动终端即时应用。
  const [termScreenReader, setTermScreenReader] = useState(false);

  function applyTerminalFont(fontFamily: string | null, fontSize: number | null) {
    saveTerminalSettings({ ...loadTerminalSettings(), fontFamily, fontSize });
    window.dispatchEvent(new CustomEvent("ottr://terminal-settings"));
  }


  // 打开时要落焦的导航项：由下面的「每次打开」效果按 initialPane 定好，落焦
  // 效果读它。落焦效果不随分区变化重跑（见其注释），闭包里的 pane 是打开那一帧
  // 的旧值——定向打开（工具菜单「AI 设置」等）时焦点会错落在「通用」上
  // （2026-12-21 设置页统一版式走查时发现）。
  const focusPaneRef = useRef<SettingsPane>("general");

  // 每次打开：拉配置 + 挂进度事件；关闭：清向导态。
  useEffect(() => {
    if (!open) {
      setWizard(null);
      setPassword("");
      setConfirm("");
      setWizardError(null);
      setProgress({ done: 0, total: 0 });
      setFieldsDone(null);
      setUpgrading(false);
      setDowngradeStep(null);
      setDowngradePassword("");
      setDowngradeError(null);
      setThemeImportError(null);
      setThemeImportedCount(null);
      setSudoConfirm(false);
      setPane("general");
      focusPaneRef.current = "general";
      // 搜索词一并清（2026-11-08 审计）：残留词可能把「打开即落焦」的目标
      // 导航项 display:none 掉——el.focus() 对隐藏元素必失败，落焦静默失效、
      // ↑↓ 导航不可用。
      setSearchQuery("");
      const ts = loadTerminalSettings();
      setTermFont(ts.fontFamily);
      setTermFontSize(ts.fontSize ?? 13);
      setTermScreenReader(ts.screenReaderMode);
      return;
    }
    // 定向分区消费（2026-10-13 修复）：initialPane 此前只有文档与依赖数组，
    // 函数体从未 setPane——所有定向入口（工具菜单「AI 设置」/AI 诊断
    // 「去设置」/同步「去设置」）都静默落在默认分区（用户截图实锤）。
    // null = 默认通用区（关闭时已重置，此处不额外翻页）。
    if (initialPane !== null) setPane(initialPane);
    focusPaneRef.current = initialPane ?? "general";
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void (async () => {
      try {
        const [a, c, tray, shell, audit, auditInterval, sudo, windowState] = await Promise.all([
          vaultApi.settings.get<number>("security.autolock_minutes"),
          vaultApi.settings.get<number>("security.clipboard_clear_secs"),
          vaultApi.settings.get<number>("ui.close_to_tray"),
          vaultApi.settings.get<boolean>("shell.integration"),
          vaultApi.settings.get<boolean>(SETTING_HOSTKEY_AUDIT),
          vaultApi.settings.get<number>(SETTING_HOSTKEY_AUDIT_INTERVAL),
          vaultApi.settings.get<boolean>("security.sudo_autofill"),
          // 窗口状态记忆：机器本地文件（非 vault），Rust 命令直读。
          invoke<{ rememberSize: boolean }>("window_state_get").catch(() => null),
        ]);
        if (!disposed) {
          setAutolock(a ?? 10);
          setClipboard(c ?? 30);
          setCloseToTray(tray !== 0); // 未设置/非 0 = 开（Rust 侧同口径）
          setShellIntegration(shell !== false); // 未设置 = 开（Rust 侧缺省开同口径）
          setRecordingSaveDir(
            (await vaultApi.settings.get<string>("recording.saveDir")) ?? "",
          );
          setHostkeyAudit(audit === true); // B9：默认关
          setHostkeyAuditInterval(auditInterval ?? 86_400);
          setSudoAutofill(sudo === true); // B9：默认关
          setRememberWindowSize(windowState?.rememberSize ?? true); // 缺省开（Rust 同口径）
        }
      } catch {
        // 非 Tauri 环境 / 后端不可达：控件回落默认值，改动时再报错。
        if (!disposed) {
          setAutolock(10);
          setClipboard(30);
          setCloseToTray(true);
          setShellIntegration(true);
          setHostkeyAudit(false);
          setHostkeyAuditInterval(86_400);
          setSudoAutofill(false);
          setRememberWindowSize(true);
        }
      }
      try {
        const stop = await listen<ReencryptProgress>(REENCRYPT_EVENT, (e) => {
          setProgress(e.payload);
        });
        if (disposed) stop();
        else unlisten = stop;
      } catch {
        // 同上：进度条退化为不定态（upgrading 转圈仍可见）。
      }
    })();
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [open, initialPane]);

  // 退场动画窗（评审 P1-8）：open=false 后保留挂载播镜像动画，再真卸载。
  const mount = useDelayedUnmount(open);
  // ★ 必须在 `if (!mount.shouldRender) return null` 早退**之前**：hooks 数量
  //   在「未挂载 → 挂载」两次渲染间必须一致，否则 React 报 "Rendered more
  //   hooks than during the previous render"（2026-11-07 侧栏键盘导航时踩到，
  //   同 2026-11-03 DiagnosePanel 的教训）。
  const navButtonRefs = useRef<Partial<Record<SettingsPane, HTMLButtonElement | null>>>({});
  // 打开设置即落焦侧栏导航（2026-11-07 用户反馈：键盘上下键需要焦点先在，
  // 否则每次都要鼠标点一下）。落焦目标 = 当前分区的导航项（roving tabindex
  // 的停靠点；关闭时搜索词已清（见上方重置块），目标项不会处于隐藏态）；
  // 一次性 focus() 在 WKWebView 会被吞 → rAF 连帧重试，命中即停（至多 10 帧，
  // 同 Ask 面板输入框的既有手法）。键盘切档时 activeElement 已是目标项，
  // 重跑为 no-op 不抢焦。
  useEffect(() => {
    if (!mount.shouldRender || !open) return;
    let raf = 0;
    let tries = 0;
    const tick = () => {
      const el = navButtonRefs.current[focusPaneRef.current];
      if (!el) return;
      if (document.activeElement === el) return;
      el.focus();
      if (document.activeElement !== el && ++tries < 10) {
        raf = requestAnimationFrame(tick);
      }
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
    // 依赖「打开」转变（mount.shouldRender + open）：打开 = 无条件把焦点交给
    // 侧栏（真机实证：WKWebView 打开对话框时会自动聚焦「关闭」钮，任何
    // 「焦点已被持有就让位」的守卫都会让落焦失效——用户报的就是这个）。
    // 后续的焦点移动全部由键盘导航处理器与用户点击接管——分区切换不改变
    // 这两个依赖，effect 不重跑，无抢焦窗口。open 入依赖是退场动画窗的
    // 160ms 快速重开路径：shouldRender 全程 true，不看 open 就不会重跑落焦
    // （2026-11-08 审计）。关闭中（open=false）不落焦。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mount.shouldRender, open]);
  // 解密封失败（升级遇历史坏字段）：2026-11-08 起后端发「稳定标记 + ASCII
  // 明细」，前端按标记给本地化解释与「丢弃并继续」逃生门——此前 Rust 整句
  // 中文报错、前端 includes("解密封失败") 中文匹配，英文界面直接看到中文。
  // 标记用 includes 定位（VaultError 的 Display 带 "crypto error: " 前缀）。
  const SEALED_FIELD_MARKER = "UNREADABLE_SEALED_FIELD";
  const sealedFieldDetail =
    wizardError !== null && wizardError.includes(SEALED_FIELD_MARKER)
      ? wizardError
          .slice(wizardError.indexOf(SEALED_FIELD_MARKER) + SEALED_FIELD_MARKER.length)
          .trim()
      : null;

  if (!mount.shouldRender) return null;

  function validate(): string | null {
    // 码点口径（BL-202）：见 MIN_MASTER_PASSWORD 文档——`.length` 是 UTF-16
    // 码元数，与 Rust 权威校验的 chars().count() 在增补平面字符上分歧。
    if (masterPasswordCodePoints(password) < MIN_MASTER_PASSWORD) {
      return t("security.wizard.errTooShort", { min: MIN_MASTER_PASSWORD });
    }
    if (password !== confirm) {
      return t("security.wizard.errMismatch");
    }
    return null;
  }

  async function startUpgrade(e: FormEvent | null, dropUnreadable = false) {
    if (e) e.preventDefault();
    const err = validate();
    if (err) {
      setWizardError(err);
      return;
    }
    setWizardError(null);
    setUpgrading(true);
    setWizard("progress");
    try {
      const outcome = await vaultApi.security.upgradeToMasterPassword(password, dropUnreadable);
      setFieldsDone(outcome.fields);
      setDroppedFields(outcome.dropped);
      setWizard("done");
      // 模式已翻转（keyring → password）：store 的 mode 事件不覆盖，显式重查
      // 落地（否则徽标/入口停留在旧模式直到重启）。
      await useVaultLockStore.getState().refreshStatus();
      // 成功收尾才清密码；失败保留（丢弃重试需要原密码，不逼重输）。
      setPassword("");
      setConfirm("");
    } catch (err2) {
      // 升级失败 = 库原样未动（Rust 侧单事务），回第一步。
      const msg = err2 instanceof Error ? err2.message : String(err2);
      setWizardError(msg);
      setWizard("password");
    } finally {
      setUpgrading(false);
    }
  }

  /** 降级向导提交（password → keyring）：当前主密码确认 → 单命令迁移 →
   * 完成态。库层崩溃安全（先写钥匙链新钥、再单事务重密封+meta 翻转），
   * 失败 = 库原样未动，回确认步可重试。 */
  async function startDowngrade(e: FormEvent) {
    e.preventDefault();
    if (downgradePassword.length === 0) {
      setDowngradeError(t("security.downgrade.errEmpty"));
      return;
    }
    setDowngradeError(null);
    setDowngradeStep("progress");
    try {
      await vaultApi.security.downgradeToKeychain(downgradePassword);
      // 模式已翻转（password → keyring）且必为解锁态：重查落地 store
      // （badge/入口即时翻面），再进完成态。
      await useVaultLockStore.getState().refreshStatus();
      setDowngradeStep("done");
    } catch (err) {
      setDowngradeError(err instanceof Error ? err.message : String(err));
      setDowngradeStep("confirm");
    } finally {
      setDowngradePassword("");
    }
  }

  async function saveSetting(key: string, value: number | boolean) {
    try {
      await vaultApi.settings.set(key, value);
    } catch (err) {
      // 校验失败/后端错误：控件回落（Rust 侧 validate_setting 是权威）。
      setWizardError(String(err));
    }
  }

  /** 配色文件导入（B2 Step 3）：解析分流收口在 theme/importers（BL-512 起
   * 字节级嗅探——bplist00 魔数走二进制 plist 解析器，扩展名无关；文本按
   * 扩展名 .itermcolors/.json/回退链分派）。多 scheme 全部入库，选中间第一个。 */
  async function importThemeFile(file: File | undefined) {
    if (!file) return;
    setThemeImportError(null);
    setThemeImportedCount(null);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const stamp = Date.now();
      const defs: TerminalThemeDef[] = parseThemeFileBytes(file.name, bytes).map((s, i) => ({
        id: `custom-${stamp}-${i}`,
        ...s,
      }));
      const { addCustom, select } = useTerminalThemeStore.getState();
      for (const def of defs) addCustom(def);
      select(defs[0].id); // 多 scheme 导入选中间第一个（其余在清单可选）
      setThemeImportedCount(defs.length);
    } catch (e) {
      setThemeImportError(e instanceof Error ? e.message : String(e));
    }
  }

  const isPasswordMode = lockMode === "password";

  // --- 侧栏导航键盘上下键（2026-11-07 用户反馈）---
  // WAI-ARIA tabs 纵向键盘模式 + 桌面惯例（macOS 系统设置）：**焦点即选中**
  // ——上下键移动到相邻可见项并立即切档（这是我定的交互裁定；若你想要
  // 「只移动高亮、Enter 才切档」告诉我即可改）。搜索隐藏的项跳过，列表
  // 首尾回绕；Home/End 跳首尾。搜索框内方向键保持原生光标行为（监听只挂
  // 在分区按钮上）。
  // 可见项判定与渲染共用同一套搜索过滤——键盘导航看到的项和显示的项必须一致。
  const visiblePaneIds = PANE_TABS.filter(
    (p) =>
      !searchQuery.trim() ||
      t(p.labelKey).toLowerCase().includes(searchQuery.trim().toLowerCase()),
  ).map((p) => p.id);
  // roving tabindex：Tab 键在列表只停一次（落在当前分区）；当前分区被搜索
  // 隐藏时由第一个可见项接棒，保证列表里始终有可达的 Tab 停靠点。
  const tabbablePaneId = visiblePaneIds.includes(pane) ? pane : visiblePaneIds[0];
  const focusNavPane = (dir: "next" | "prev" | "first" | "last"): void => {
    if (visiblePaneIds.length === 0) return;
    const at = visiblePaneIds.indexOf(pane);
    const target =
      dir === "first"
        ? visiblePaneIds[0]
        : dir === "last"
          ? visiblePaneIds[visiblePaneIds.length - 1]
          : at === -1
            ? visiblePaneIds[dir === "next" ? 0 : visiblePaneIds.length - 1]
            : visiblePaneIds[(at + (dir === "next" ? 1 : -1) + visiblePaneIds.length) % visiblePaneIds.length];
    setPane(target);
    navButtonRefs.current[target]?.focus();
  };
  const onNavKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      focusNavPane("next");
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      focusNavPane("prev");
    } else if (e.key === "Home") {
      e.preventDefault();
      focusNavPane("first");
    } else if (e.key === "End") {
      e.preventDefault();
      focusNavPane("last");
    }
  };

  return (
    <div
      className={`overlay${mount.closing ? " closing" : ""}`}
      role="dialog"
      aria-modal="true"
      aria-label={t("settings.title")}
      data-testid="security-settings"
    >
      <div className="dialog settings-dialog">
        <div className="dialog-head">
          <h2>{t("settings.title")}</h2>
          <DialogClose onClose={onClose} testid="settings-dialog-close" />
        </div>

        <div className="settings-body">
          <nav
            className="settings-nav"
            role="tablist"
            aria-orientation="vertical"
            aria-label={t("settings.title")}
            data-testid="settings-nav"
          >
            <div className="settings-sidebar-header">
              <input
                type="search"
                className="settings-search-input"
                data-testid="settings-search-input"
                placeholder={t("settings.searchPlaceholder")}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              <div className="settings-brand-banner" data-testid="settings-brand-banner">
                <div className="brand-logo-wrap" aria-hidden="true">
                  <svg width="34" height="34" viewBox="0 0 512 512" xmlns="http://www.w3.org/2000/svg">
                    <defs>
                      <linearGradient id="ottr_sb_g" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0" stopColor="#2DD4BF" />
                        <stop offset="1" stopColor="#0B7C6E" />
                      </linearGradient>
                      <clipPath id="ottr_sb_c">
                        <rect x="16" y="16" width="480" height="480" rx="112" />
                      </clipPath>
                    </defs>
                    <rect x="16" y="16" width="480" height="480" rx="112" fill="url(#ottr_sb_g)" />
                    <g clipPath="url(#ottr_sb_c)">
                      <rect x="16" y="296" width="480" height="200" fill="#0B7C6E" />
                      <rect x="16" y="296" width="480" height="200" fill="#065F55" opacity="0.5" />
                      <rect x="118" y="200" width="40" height="96" rx="20" fill="#0F172A" />
                      <rect x="354" y="200" width="40" height="96" rx="20" fill="#0F172A" />
                      <path d="M 156 286 L 156 208 C 156 132 196 100 256 100 C 316 100 356 132 356 208 L 356 286 Z" fill="#0F172A" />
                      <circle cx="182" cy="124" r="18" fill="#0F172A" />
                      <circle cx="330" cy="124" r="18" fill="#0F172A" />
                      <path d="M 248 108 C 242 92 244 80 258 74 C 252 86 254 96 261 104 Z" fill="#0F172A" />
                      <rect x="180" y="214" width="152" height="50" rx="25" fill="#F6E7D4" />
                      <rect x="228" y="204" width="56" height="26" rx="13" fill="#F59E0B" />
                      <circle cx="210" cy="189" r="15" fill="#0F172A" />
                      <circle cx="302" cy="184" r="15" fill="#0F172A" />
                      <circle cx="206" cy="186" r="5" fill="#5EEAD4" />
                      <circle cx="298" cy="181" r="5" fill="#5EEAD4" />
                      <rect x="16" y="278" width="480" height="12" fill="#FFFFFF" opacity="0.95" />
                    </g>
                  </svg>
                </div>
                <div className="brand-info">
                  <span className="brand-name">Ottr</span>
                  <span className="brand-version" data-testid="brand-version">
                    <span className="brand-status-dot" aria-hidden="true" />
                    {/* 版本号取真实运行版本（与「关于」分区同一来源 getVersion）
                        ——此前这里写死字面量「v1.5.19」，从 v1.6.0 起一直
                        显示旧版本，与关于页对不上（2026-11-03 用户实机发现）。
                        取不到版本时只留状态语义，不编版本号。 */}
                    {appVersion !== null ? `v${appVersion} · ` : ""}
                    {t("settings.brandStable")}
                  </span>
                </div>
              </div>
            </div>
            {PANE_TABS.map((p) => {
              return (
                <button
                  key={p.id}
                  ref={(el) => {
                    navButtonRefs.current[p.id] = el;
                  }}
                  type="button"
                  role="tab"
                  id={`settings-nav-${p.id}`}
                  aria-selected={pane === p.id}
                  aria-controls={`settings-pane-${p.id}`}
                  tabIndex={p.id === tabbablePaneId ? 0 : -1}
                  data-testid={`settings-nav-${p.id}`}
                  className="settings-nav-item"
                  style={visiblePaneIds.includes(p.id) ? undefined : { display: "none" }}
                  onClick={() => setPane(p.id)}
                  onKeyDown={onNavKeyDown}
                >
                  <span className={`nav-icon-badge badge-${p.id}`} aria-hidden="true">
                    {PANE_ICONS[p.id]}
                  </span>
                  <span className="nav-label">{t(p.labelKey)}</span>
                </button>
              );
            })}
          </nav>
          <div className="settings-panes">
            {/* --- 安全（T11 主区）--- */}
            <section
              role="tabpanel"
              id={`settings-pane-security`}
              aria-labelledby={`settings-nav-security`}
              aria-label={t("settings.sectionSecurity")}
              hidden={pane !== "security"}
              data-testid="security-section"
            >
              <h3 className="settings-pane-title">{t("settings.sectionSecurity")}</h3>
              {/* 2026-12-21 设置页统一版式：锁定 / 指纹巡检 / 密码与剪贴板 三组。
                  原来单独占一行的「立即锁定」挪到小标题右侧，「升级到主密码」「切换
                  到免密模式」并入「密钥模式」一行；向导步骤面板留在「锁定」卡片里。 */}
              <SettingsGroup
                title={t("security.groupLock")}
                testid="security-group-lock"
                actions={
                  isPasswordMode ? (
                    <button
                      type="button"
                      className="btn btn-tonal"
                      data-testid="lock-now"
                      onClick={() => void lock()}
                    >
                      {t("security.lockNow")}
                    </button>
                  ) : undefined
                }
              >
          {/* saveSetting 错误在向导外也可见（2026-10-16 全面评审 frontend-state-2：
              原来只在向导内渲染，向导未开时保存失败完全不可见） */}
          {wizardError && wizard === null && (
            <p className="form-error" data-testid="settings-save-error">{wizardError}</p>
          )}

          <SettingsRow
            label={t("security.mode")}
            hint={isPasswordMode ? t("security.modePasswordDesc") : t("security.modeKeyringDesc")}
            testid="vault-mode"
          >
            <SettingsTag>
              {isPasswordMode ? t("security.modePassword") : t("security.modeKeyring")}
            </SettingsTag>
            {/* 升级入口（keyring → password）：向导展开后入口隐藏 */}
            {!isPasswordMode && wizard === null && (
              <button
                type="button"
                data-testid="start-upgrade"
                onClick={() => setWizard("password")}
              >
                {t("security.upgrade")}
              </button>
            )}
            {/* 降级入口（no-lock 任务）：仅 password 模式显示——keyring 模式无可
                降级，向导展开后入口隐藏（避免与步骤面板并列）。 */}
            {isPasswordMode && downgradeStep === null && (
              <button
                type="button"
                data-testid="start-downgrade"
                onClick={() => setDowngradeStep("confirm")}
              >
                {t("security.downgrade.start")}
              </button>
            )}
          </SettingsRow>

          {downgradeStep === "confirm" && (
            <form
              className="wizard-step"
              onSubmit={(e) => void startDowngrade(e)}
              noValidate
              data-testid="downgrade-wizard"
            >
              <p className="dialog-intro" data-testid="downgrade-step-title">
                {t("security.downgrade.stepConfirm")}
              </p>
              <label>
                <span>{t("security.masterPassword")}</span>
                <input
                  type="password"
                  data-testid="downgrade-password"
                  value={downgradePassword}
                  autoComplete="current-password"
                  onChange={(e) => setDowngradePassword(e.currentTarget.value)}
                />
              </label>
              <p className="settings-hint">{t("security.downgrade.intro")}</p>
              {downgradeError && (
                <p className="form-error" data-testid="downgrade-error">
                  {downgradeError}
                </p>
              )}
              <div className="form-actions">
                <button
                  type="button"
                  data-testid="downgrade-cancel"
                  onClick={() => {
                    setDowngradeStep(null);
                    setDowngradeError(null);
                  }}
                >
                  {t("common.cancel")}
                </button>
                <button type="submit" className="btn-accent" data-testid="downgrade-confirm">
                  {t("security.downgrade.confirm")}
                </button>
              </div>
            </form>
          )}

          {downgradeStep === "progress" && (
            <div className="wizard-step" data-testid="downgrade-progress" aria-busy="true">
              <p className="dialog-intro">{t("security.downgrade.stepProgress")}</p>
              <p className="settings-hint" data-testid="downgrade-progress-text">
                {progress.total > 0
                  ? t("security.wizard.progressOf", { done: progress.done, total: progress.total })
                  : t("security.wizard.progressPending")}
              </p>
            </div>
          )}

          {downgradeStep === "done" && (
            <div className="wizard-step" data-testid="downgrade-done">
              <p className="dialog-intro">{t("security.downgrade.stepDone")}</p>
              <p className="settings-hint" data-testid="downgrade-done-text">
                {t("security.downgrade.doneDesc")}
              </p>
            </div>
          )}

          {wizard === "password" && (
            <form className="wizard-step" onSubmit={(e) => void startUpgrade(e)} noValidate data-testid="upgrade-wizard">
              <p className="dialog-intro" data-testid="wizard-step-title">
                {t("security.wizard.stepPassword")}
              </p>
              <label>
                <span>{t("security.masterPassword")}</span>
                <input
                  type="password"
                  data-testid="wizard-password"
                  value={password}
                  autoComplete="new-password"
                  onChange={(e) => setPassword(e.currentTarget.value)}
                />
              </label>
              <label>
                <span>{t("security.wizard.confirm")}</span>
                <input
                  type="password"
                  data-testid="wizard-confirm"
                  value={confirm}
                  autoComplete="new-password"
                  onChange={(e) => setConfirm(e.currentTarget.value)}
                />
              </label>
              <p className="settings-hint">{t("security.wizard.intro", { min: MIN_MASTER_PASSWORD })}</p>
              {wizardError && (
                <p className="form-error" data-testid="wizard-error">
                  {sealedFieldDetail !== null
                    ? t("security.wizard.sealedField", { detail: sealedFieldDetail })
                    : wizardError}
                </p>
              )}
              {sealedFieldDetail !== null && (
                <div className="form-actions">
                  <button
                    type="button"
                    data-testid="wizard-drop-continue"
                    disabled={upgrading}
                    onClick={() => void startUpgrade(null, true)}
                  >
                    {t("security.wizard.dropContinue")}
                  </button>
                </div>
              )}
              <div className="form-actions">
                <button type="button" data-testid="wizard-cancel" onClick={() => setWizard(null)}>
                  {t("common.cancel")}
                </button>
                <button type="submit" className="btn-accent" data-testid="wizard-start">
                  {t("security.wizard.start")}
                </button>
              </div>
            </form>
          )}

          {wizard === "progress" && (
            <div className="wizard-step" data-testid="upgrade-progress" aria-busy={upgrading}>
              <p className="dialog-intro">{t("security.wizard.stepProgress")}</p>
              <p className="settings-hint" data-testid="wizard-progress-text">
                {progress.total > 0
                  ? t("security.wizard.progressOf", { done: progress.done, total: progress.total })
                  : t("security.wizard.progressPending")}
              </p>
            </div>
          )}

          {wizard === "done" && (
            <div className="wizard-step" data-testid="upgrade-done">
              <p className="dialog-intro">{t("security.wizard.stepDone")}</p>
              <p className="settings-hint" data-testid="wizard-done-text">
                {t("security.wizard.doneCount", { count: fieldsDone ?? 0 })}
              </p>
              {droppedFields.length > 0 && (
                <div data-testid="wizard-dropped">
                  <p className="form-error">{t("security.wizard.droppedTitle")}</p>
                  <ul className="settings-hint">
                    {droppedFields.map((d) => (
                      <li key={d}>{d}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          {/* 失焦自动锁定（password 模式专属；keyring 无锁概念，配置隐藏） */}
          {isPasswordMode && (
            <label className="settings-row">
              <span className="settings-label">{t("security.autolock")}</span>
              <select
                data-testid="autolock-select"
                value={autolock ?? 10}
                onChange={(e) => {
                  const v = Number(e.currentTarget.value);
                  setAutolock(v);
                  void saveSetting("security.autolock_minutes", v);
                }}
              >
                {AUTOLOCK_CHOICES.map((m) => (
                  <option key={m} value={m}>
                    {m === 0 ? t("security.off") : t("security.autolockMinutes", { count: m })}
                  </option>
                ))}
              </select>
            </label>
          )}

          </SettingsGroup>

          <SettingsGroup title={t("security.groupHostKey")} testid="security-group-hostkey">
          {/* B9（Task 6）：主机指纹巡检——默认关（主动出网行为），间隔可配。
              开关行用 div 包行（2026-10-16 用户反馈：label 包行 = 全行可点命中
              面过大）；可访问名经 Switch label prop 补回。 */}
          <SettingsRow
            label={t("security.hostkeyAudit")}
            hint={t("security.hostkeyAuditHint")}
            testid="hostkey-audit-row"
          >
            <Switch
              testid="hostkey-audit-toggle"
              label={t("security.hostkeyAudit")}
              checked={hostkeyAudit ?? false}
              onChange={(e) => {
                const on = e.currentTarget.checked;
                setHostkeyAudit(on);
                void saveSetting(SETTING_HOSTKEY_AUDIT, on);
                if (on) void refreshHostkeyAuditStatus();
              }}
            />
          </SettingsRow>
          {/* 巡检状态可见面（2026-10-13「Windows 静默空转」修复）：最近一轮
              快照 / 工具缺席提示 + 立即巡检（known_hosts_audit_run 同一命令核） */}
          <SettingsSub testid="hostkey-audit-status">
            <span data-testid="hostkey-audit-status-text">{hostkeyStatusText}</span>
            <span className="spacer" />
            <button
              type="button"
              data-testid="hostkey-audit-run"
              disabled={hostkeyAuditRunning}
              onClick={() => void runHostkeyAuditNow()}
            >
              {hostkeyAuditRunning ? t("update.checking") : t("security.hostkeyAuditNow")}
            </button>
          </SettingsSub>
          {!hostkeyStatus?.keyscan_available && (
            <SettingsSub testid="hostkey-audit-unavailable-hint">
              {t("security.hostkeyAuditUnavailableHint")}
            </SettingsSub>
          )}
          {hostkeyAudit && (
            <label className="settings-row" data-testid="hostkey-audit-interval-row">
              <span className="settings-label">{t("security.hostkeyAuditInterval")}</span>
              <select
                data-testid="hostkey-audit-interval"
                value={hostkeyAuditInterval ?? 86_400}
                onChange={(e) => {
                  const v = Number(e.currentTarget.value);
                  setHostkeyAuditInterval(v);
                  void saveSetting(SETTING_HOSTKEY_AUDIT_INTERVAL, v);
                }}
              >
                {HOSTKEY_AUDIT_CHOICES.map((s) => (
                  <option key={s} value={s}>
                    {s % 86_400 === 0
                      ? t("security.auditIntervalDays", { count: s / 86_400 })
                      : t("security.auditIntervalHours", { count: s / 3_600 })}
                  </option>
                ))}
              </select>
            </label>
          )}

          </SettingsGroup>

          <SettingsGroup title={t("security.groupSecrets")} testid="security-group-secrets">
          <label className="settings-row">
            <span className="settings-label">{t("security.clipboardClear")}</span>
            <select
              data-testid="clipboard-select"
              value={clipboard ?? 30}
              onChange={(e) => {
                const v = Number(e.currentTarget.value);
                setClipboard(v);
                void saveSetting("security.clipboard_clear_secs", v);
              }}
            >
              {CLIPBOARD_CHOICES.map((s) => (
                <option key={s} value={s}>
                  {s === 0 ? t("security.off") : t("security.clipboardSeconds", { count: s })}
                </option>
              ))}
            </select>
          </label>

          {/* B9（Task 6）：sudo 密码自动填充——安全敏感：默认关 + password
              （主密码）模式限定 + 开启须确认框说明风险（keyring 模式隐藏） */}
          {isPasswordMode && (
            <>
              <SettingsRow
                label={t("security.sudoAutofill")}
                hint={t("security.sudoAutofillHint")}
                testid="sudo-autofill-row"
              >
                <Switch
                  testid="sudo-autofill-toggle"
                  label={t("security.sudoAutofill")}
                  checked={sudoAutofill ?? false}
                  onChange={(e) => {
                    const on = e.currentTarget.checked;
                    if (on) {
                      setSudoConfirm(true); // 开启走确认框（cancel 时控件保持关）
                    } else {
                      setSudoConfirm(false);
                      setSudoAutofill(false);
                      void saveSetting("security.sudo_autofill", false);
                      // 终端侧热路径门控同步（2026-11-20 性能审计 P3）：关 = 热
                      // 路径跳过每块的解码与检测。设置页是唯一写入面 → 这里是
                      // 门控的权威同步点（保险库模式变化由终端侧重探）。
                      setSudoAutofillGate(false);
                    }
                  }}
                />
              </SettingsRow>
              {sudoConfirm && (
                <div
                  ref={sudoConfirmRef}
                  tabIndex={-1}
                  className="wizard-step sudo-confirm"
                  data-testid="sudo-autofill-dialog"
                >
                  <p className="dialog-intro">{t("security.sudoAutofillWarn")}</p>
                  <div className="form-actions">
                    <button
                      type="button"
                      data-testid="sudo-autofill-cancel"
                      onClick={() => {
                        setSudoConfirm(false);
                        setSudoAutofill(false);
                        void saveSetting("security.sudo_autofill", false);
                      }}
                    >
                      {t("common.cancel")}
                    </button>
                    <button
                      type="button"
                      className="btn-accent"
                      data-testid="sudo-autofill-accept"
                      onClick={() => {
                        setSudoConfirm(false);
                        setSudoAutofill(true);
                        void saveSetting("security.sudo_autofill", true);
                        // 门控同步（开启侧）：主密码模式限定在终端侧探测时判定
                        // （keyring 模式下即使键为 true 也不生效——显式解锁是这
                        // 条安全功能的前提）；此处同步为「开」，由终端侧的
                        // 模式限定探测负责最终收敛。
                        setSudoAutofillGate(true);
                      }}
                    >
                      {t("security.sudoAutofillAccept")}
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
          </SettingsGroup>
        </section>

            {/* --- 同步（Phase 5 Task 4）：通道三选一/信封口令/测试连接/立即同步 --- */}
            <div
              role="tabpanel"
              id={`settings-pane-sync`}
              aria-labelledby={`settings-nav-sync`}
              aria-label={t("settings.sectionSync")}
              hidden={pane !== "sync"}
              data-testid="sync-pane"
            >
              <SyncSettings active={pane === "sync"} onOpenSync={() => setSyncOpen(true)} />
            </div>

            {/* --- 告警（B9 通知渠道 + 告警规则；自工具 dock 双入口归位设置）--- */}
            <div
              role="tabpanel"
              id={`settings-pane-alerts`}
              aria-labelledby={`settings-nav-alerts`}
              aria-label={t("settings.sectionAlerts")}
              hidden={pane !== "alerts"}
              data-testid="alerts-pane"
            >
              <PaneErrorBoundary label="alerts" fallbackText={t("settings.panelError")}>
                {/* 懒装载收口（2026-11 审计 P2，SyncSettings 同款口径）：open 恒
                    true = 挂载即跑渠道/规则清单——分区懒加载纪律「非当前分区
                    绝不偷跑数据面调用」，且这些面板内就有秘密字段编辑面。 */}
                <AlertSettings open={pane === "alerts"} />
              </PaneErrorBoundary>
            </div>

            {/* --- 快捷键（2026-10-21 改键设置：列表/捕获/冲突校验/恢复默认）--- */}
            <div
              role="tabpanel"
              id={`settings-pane-shortcuts`}
              aria-labelledby={`settings-nav-shortcuts`}
              aria-label={t("settings.sectionShortcuts")}
              hidden={pane !== "shortcuts"}
              data-testid="shortcuts-pane"
            >
              <PaneErrorBoundary label="shortcuts" fallbackText={t("settings.panelError")}>
                <ShortcutSettings />
              </PaneErrorBoundary>
            </div>

            {/* --- MCP（宿主接入配置；同上双入口）--- */}
            <div
              role="tabpanel"
              id={`settings-pane-mcp`}
              aria-labelledby={`settings-nav-mcp`}
              aria-label={t("settings.sectionMcp")}
              hidden={pane !== "mcp"}
              data-testid="mcp-pane"
            >
              <PaneErrorBoundary label="mcp" fallbackText={t("settings.panelError")}>
                {/* 懒装载收口（同 alerts 分区注释） */}
                <McpSettings open={pane === "mcp"} />
              </PaneErrorBoundary>
            </div>

            {/* --- 外观（T2 键面沿用；persist 已迁 vault settings）--- */}
            <section
              role="tabpanel"
              id={`settings-pane-appearance`}
              aria-labelledby={`settings-nav-appearance`}
              aria-label={t("settings.sectionAppearance")}
              hidden={pane !== "appearance"}
              data-testid="appearance-section"
            >
              <h3 className="settings-pane-title">{t("settings.sectionAppearance")}</h3>
              {/* 2026-12-21 设置页统一版式：主题 / 悬浮球 / 终端 三组。主题改名的
                  过渡提示（旧名 → 新名，原定 2027-01-14 移除）一并去掉——说明
                  本来就在 ⓘ 里，网格下不再留一行历史注记。 */}
              <SettingsGroup
                title={t("settings.theme")}
                hint={t("settings.themeAmethystGlassHint")}
                testid="appearance-group-theme"
              >
          {/* theme-suite T2.4：主题网格卡片——每卡 = 主题名 + 迷你色板预览条
              （4 色块，aria-hidden）+ radio 选中态；「跟随系统」保留为一卡。
              radiogroup/radio 互斥单选语义（WAI-ARIA）。预览色块读真实令牌：
              预览条挂 data-theme 重定作用域（2026-10-18 注册表单源化）——
              新主题零 CSS 成本；system 卡保留分屏渐变静态样式。 */}
          <div className="settings-card-pad">
          <div className="theme-grid" role="radiogroup" aria-label={t("settings.theme")} data-testid="theme-grid">
            {THEME_CHOICES.map((m) => (
              <button
                key={m}
                type="button"
                role="radio"
                aria-checked={themeMode === m}
                data-testid={`theme-card-${m}`}
                className="theme-card"
                onClick={() => setMode(m)}
              >
                <span
                  className="theme-card-preview"
                  data-theme={m === "system" ? undefined : m}
                  aria-hidden="true"
                >
                  <i className="tp-swatch tp-bg" />
                  <i className="tp-swatch tp-surface" />
                  <i className="tp-swatch tp-fg" />
                  <i className="tp-swatch tp-accent" />
                </span>
                <span className="theme-card-name">{t(`settings.themes.${m}`)}</span>
              </button>
            ))}
          </div>
          </div>
          {/* Otty 情感时刻开关（2026-10-16 M3，报告红线②：默认开但必须可一键关）。
              div 包行沿 2026-10-16 用户反馈口径（label 包行命中面过大），可访问名
              走 Switch label prop；镜像面 = ottyStore，vault 真源由 setOttyEnabled
              异步落库（失败不回滚镜像，与 ui.theme 同口径）。 */}
          <SettingsRow
            label={t("settings.ottyMoments")}
            hint={t("settings.ottyMomentsHint")}
            testid="otty-moments-row"
          >
            <Switch
              testid="otty-moments-toggle"
              label={t("settings.ottyMoments")}
              checked={ottyEnabled}
              onChange={(e) => setOttyEnabled(e.currentTarget.checked)}
            />
          </SettingsRow>
          </SettingsGroup>

          <SettingsGroup title={t("settings.groupOrb")} testid="appearance-group-orb">
          {/* Ask Ottr 悬浮球开关（ask-ottr-orb Task 4）：与 otty 时刻行同款
              div 包行 + Switch label 可访问名 + InfoHint。enabled=null =
              vault 读取中——显示按默认开（checked ?? true）、交互暂禁
              （disabled），防「读取中先显示关」误导；镜像面 = ai/orbStore，
              vault 真源由 store.setEnabled 异步落库（失败不回滚镜像但 toast
              可见——「已生效但保存失败」）。独立于 otty 时刻与 ai.enabled。 */}
          <SettingsRow
            label={t("settings.askOttrOrb")}
            hint={t("settings.askOttrOrbHint")}
            testid="ask-ottr-orb-row"
          >
            <Switch
              testid="ask-ottr-orb-toggle"
              label={t("settings.askOttrOrb")}
              checked={orbEnabled ?? true}
              disabled={orbEnabled === null}
              onChange={(e) => useOrbStore.getState().setEnabled(e.currentTarget.checked)}
            />
          </SettingsRow>
          {/* 可见性诊断行（2026-11-28 用户报障「更新后球哪去了」）：开关开着
              但球被某扇门挡住时，在此显示第一扇关着的门——「显示开 + 球不在」
              从此可自查。 */}
          <OrbVisibilityHint />
          {/* 悬浮球位置（ask-ottr-orb Task 4）：位置只存本机（localStorage），
              清除即回默认右缘居中。行名「位置」、按钮「重置位置」（2026-12-21
              设置页统一版式：原来行名与按钮是同一句话）。 */}
          <SettingsRow
            label={t("settings.orbPosition")}
            hint={t("settings.orbResetPositionHint")}
            testid="orb-reset-row"
          >
            <button
              type="button"
              data-testid="orb-reset-position"
              onClick={() => useOrbStore.getState().resetPosition()}
            >
              {t("settings.orbResetPosition")}
            </button>
          </SettingsRow>
          </SettingsGroup>

          <SettingsGroup title={t("settings.groupTerminal")} testid="appearance-group-terminal">
          {/* --- 终端配色（B2 主题生态，Phase 2 Task 9）：auto 跟随界面 /
              内置画廊 / 自定义（iTerm2 .itermcolors 与 Windows Terminal .json
              导入，vault settings 持久化）。「导入配色文件…」与删除自定义配色
              并入同一行（2026-12-21 设置页统一版式：原来另起一行、被挤到第二行）。--- */}
          <SettingsRow
            label={t("settings.terminalTheme")}
            hint={t("settings.terminalThemeHint")}
            testid="terminal-theme-row"
          >
            <select
              data-testid="terminal-theme-select"
              value={terminalSelection}
              onChange={(e) => selectTerminalTheme(e.currentTarget.value)}
            >
              <option value={AUTO_TERMINAL_THEME_ID}>{t("settings.terminalThemeAuto")}</option>
              <optgroup label={t("settings.terminalThemeGallery")}>
                {TERMINAL_THEME_GALLERY.map((def) => (
                  <option key={def.id} value={def.id}>
                    {def.name}
                    {def.dark ? "" : ` · ${t("settings.terminalThemeLightTag")}`}
                  </option>
                ))}
              </optgroup>
              {terminalCustom.length > 0 && (
                <optgroup label={t("settings.terminalThemeCustom")}>
                  {terminalCustom.map((def) => (
                    <option key={def.id} value={def.id}>
                      {def.name}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
            <input
              ref={themeFileRef}
              type="file"
              accept=".itermcolors,.json,application/json,text/xml,text/plain"
              style={{ display: "none" }}
              data-testid="terminal-theme-file"
              onChange={(e) => {
                void importThemeFile(e.currentTarget.files?.[0]);
                e.currentTarget.value = ""; // 同名文件重选也触发 onChange
              }}
            />
            <button
              type="button"
              data-testid="terminal-theme-import"
              onClick={() => themeFileRef.current?.click()}
            >
              {t("settings.terminalThemeImport")}
            </button>
            {selectedCustomDef && (
              <button
                type="button"
                className="btn btn-ghost btn-sm danger"
                data-testid="terminal-theme-delete"
                onClick={() => removeTerminalTheme(selectedCustomDef.id)}
              >
                {t("common.delete")}
              </button>
            )}
          </SettingsRow>
          {themeImportError && (
            <SettingsSub testid="terminal-theme-error">
              <span className="form-error">
                {t("settings.terminalThemeImportFailed", { message: themeImportError })}
              </span>
            </SettingsSub>
          )}
          {themeImportedCount != null && (
            <SettingsSub testid="terminal-theme-imported">
              {t("settings.terminalThemeImported", { count: themeImportedCount })}
            </SettingsSub>
          )}
          {/* 终端字体族/字号（2026-10-10 用户要求）：写终端本地设置并广播
              ottr://terminal-settings，活动终端即时应用。 */}
          <label className="settings-row" data-testid="terminal-font-row">
            <span className="settings-label">{t("settings.terminalFont")}</span>
            <select
              data-testid="terminal-font-select"
              value={termFont ?? ""}
              onChange={(e) => {
                const v = e.currentTarget.value || null;
                setTermFont(v);
                applyTerminalFont(v, termFontSize ?? 13);
              }}
            >
              <option value="">{t("settings.terminalFontDefault")}</option>
              {FONT_CHOICES.map((f) => (
                <option key={f} value={f}>
                  {f}
                </option>
              ))}
            </select>
          </label>
          <label className="settings-row" data-testid="terminal-font-size-row">
            <span className="settings-label">{t("settings.terminalFontSize")}</span>
            <select
              data-testid="terminal-font-size-select"
              value={String(termFontSize ?? 13)}
              onChange={(e) => {
                const v = Number(e.currentTarget.value);
                setTermFontSize(v);
                applyTerminalFont(termFont, v);
              }}
            >
              {FONT_SIZE_CHOICES.map((n) => (
                <option key={n} value={n}>
                  {t("settings.terminalFontSizePt", { n })}
                </option>
              ))}
            </select>
          </label>
          {/* 读屏模式开关（2026-11 性能审计）：默认关。开启后 xterm 逐码点
              发 a11y 事件（输出洪流时可感知 CPU 上升）——读屏用户按需开。 */}
          <SettingsRow
            label={t("settings.terminalScreenReader")}
            hint={t("settings.terminalScreenReaderHint")}
            testid="terminal-screen-reader-row"
          >
            <Switch
              testid="terminal-screen-reader-toggle"
              label={t("settings.terminalScreenReader")}
              checked={termScreenReader}
              onChange={(e) => {
                const on = e.currentTarget.checked;
                setTermScreenReader(on);
                saveTerminalSettings({ ...loadTerminalSettings(), screenReaderMode: on });
                window.dispatchEvent(new CustomEvent("ottr://terminal-settings"));
              }}
            />
          </SettingsRow>
          </SettingsGroup>
        </section>

            {/* --- 通用（2026-12-21 设置页统一版式）：语言 / 窗口 / 终端 三组 --- */}
            <section
              role="tabpanel"
              id={`settings-pane-general`}
              aria-labelledby={`settings-nav-general`}
              aria-label={t("settings.sectionGeneral")}
              hidden={pane !== "general"}
              data-testid="general-section"
            >
              <h3 className="settings-pane-title">{t("settings.sectionGeneral")}</h3>
              <SettingsGroup title={t("settings.sectionLanguage")} testid="general-group-language">
                <label className="settings-row">
                  <span className="settings-label">{t("settings.language")}</span>
                  <select
                    data-testid="language-select"
                    value={lang}
                    onChange={(e) => setLang(e.currentTarget.value as Lang)}
                  >
                    {LANG_CHOICES.map((l) => (
                      <option key={l} value={l}>
                        {t(LANG_LABEL_KEY[l])}
                      </option>
                    ))}
                  </select>
                </label>
              </SettingsGroup>
              <SettingsGroup title={t("settings.groupWindow")} testid="general-group-window">
              {/* A12（Task 14）：关窗到托盘（三端统一默认开，简报裁定）。开关行
                  div 包行 + Switch label 补可访问名（点击面收窄到控件本身）。 */}
              <SettingsRow
                label={t("settings.closeToTray")}
                hint={t("settings.closeToTrayHint")}
                testid="close-to-tray-row"
              >
                <Switch
                  testid="close-to-tray-toggle"
                  label={t("settings.closeToTray")}
                  checked={closeToTray ?? true}
                  onChange={(e) => {
                    const on = e.currentTarget.checked;
                    setCloseToTray(on);
                    void saveSetting("ui.close_to_tray", on ? 1 : 0);
                  }}
                />
              </SettingsRow>
              {/* 窗口状态记忆（2026-11-07 用户需求）：下次启动恢复上次的窗口
                  尺寸/位置/最大化。机器本地文件（不进 vault、不随设备同步），
                  启动恢复在 Rust setup（早于 vault 解锁，故不依赖 vault）。 */}
              <SettingsRow
                label={t("settings.rememberWindowSize")}
                hint={t("settings.rememberWindowSizeHint")}
                testid="window-remember-row"
              >
                <Switch
                  testid="window-remember-toggle"
                  label={t("settings.rememberWindowSize")}
                  checked={rememberWindowSize ?? true}
                  onChange={(e) => {
                    const on = e.currentTarget.checked;
                    setRememberWindowSize(on);
                    void invoke("window_state_set_remember", { enabled: on }).catch(() =>
                      setRememberWindowSize(!on),
                    );
                  }}
                />
              </SettingsRow>
              </SettingsGroup>
              <SettingsGroup title={t("settings.groupTerminal")} testid="general-group-terminal">
              {/* Task 15 fix 1/5：shell 集成自动注入（⌘R 历史搜索 / T13 报错即诊的
                  数据源）。关 = attach 不探测不注入；已自带集成的远端自动跳过。 */}
              <SettingsRow
                label={t("settings.shellIntegration")}
                hint={t("settings.shellIntegrationHint")}
                testid="shell-integration-row"
              >
                <Switch
                  testid="shell-integration-toggle"
                  label={t("settings.shellIntegration")}
                  checked={shellIntegration ?? true}
                  onChange={(e) => {
                    const on = e.currentTarget.checked;
                    setShellIntegration(on);
                    void saveSetting("shell.integration", on);
                  }}
                />
              </SettingsRow>
              {/* 录制默认保存目录（2026-10-12 用户需求）：停录时 .cast 副本落盘位置；
                  空 = 下载目录/Ottr 录制 兜底。目录选择走 plugin-dialog。 */}
              <SettingsRow
                label={t("settings.recordingSaveDir")}
                hint={t("settings.recordingSaveDirHint")}
                testid="recording-save-dir-row"
              >
                <span className="settings-hint" data-testid="recording-save-dir-value">
                  {recordingSaveDir || t("settings.recordingSaveDirDefault")}
                </span>
                <button
                  type="button"
                  data-testid="recording-save-dir-pick"
                  onClick={() => void pickRecordingDir()}
                >
                  {t("settings.recordingDirPick")}
                </button>
                {recordingSaveDir && (
                  <button
                    type="button"
                    data-testid="recording-save-dir-reset"
                    onClick={() => {
                      setRecordingSaveDir("");
                      void vaultApi.settings.set("recording.saveDir", "");
                    }}
                  >
                    {t("settings.recordingDirReset")}
                  </button>
                )}
              </SettingsRow>
              </SettingsGroup>
            </section>

            {/* --- AI（2026-10-10 第 6 分区）：服务商管理自独立对话框并入；
                embedded 形态无浮层壳，设置壳提供标题与滚动 --- */}
            <section
              role="tabpanel"
              id={`settings-pane-ai`}
              aria-labelledby={`settings-nav-ai`}
              aria-label={t("settings.sectionAi")}
              hidden={pane !== "ai"}
              data-testid="ai-pane"
            >
              <h3 className="settings-pane-title">{t("settings.sectionAi")}</h3>
              {/* 懒装载收口（同 alerts 分区注释）：AI Key 编辑面在此分区 */}
              <AISettings open={pane === "ai"} embedded />
            </section>

            {/* --- 关于（2026-10-13 第 7 分区；v2 重排）：紧凑信息卡（名称+版本
                一行、作者/许可/仓库元信息一行）+ 软件更新小节——原四行
                label:value 表格的「产品」行零信息量、版本号与更新区重复，
                用户反馈「别扭不协调」；检查更新（自通用迁入；四端入口走
                toast 就地更新，本面板为完整进度 UX 的手动入口）--- */}
            <section
              role="tabpanel"
              id={`settings-pane-about`}
              aria-labelledby={`settings-nav-about`}
              aria-label={t("settings.sectionAbout")}
              hidden={pane !== "about"}
              data-testid="about-section"
            >
              <h3 className="settings-pane-title">{t("settings.sectionAbout")}</h3>
              {/* 2026-12-21 设置页统一版式：整页是「品牌块 + 外链四行」一张卡片，
                  下面接「更新」分组。外链仍是用户 2026-10-31 / 11-02 定的「标签
                  在前、链接在后、各占一行，赞助独占一行带强调」。 */}
              <div className="about-card settings-card" data-testid="about-card">
                <div className="settings-card-pad">
                  {/* 图标（2026-10-15 用户需求）：public/icon.svg = 品牌手册的
                      App 图标源文件（Teal 底盘装版，明暗背景通用）；纯装饰，
                      可访问名由旁边的产品名承担。版本带 v 前缀 = 与更新提示
                      「发现新版本 v{{version}}」及 GitHub Release 命名同形。 */}
                  <div className="about-head">
                    <img className="about-logo" src="/icon.svg" alt="" aria-hidden="true" />
                    <div className="about-head-text">
                      <div className="about-line">
                        <span className="about-name">Ottr</span>
                        {appVersion !== null && (
                          <span className="about-version" data-testid="about-version">
                            v{appVersion}
                          </span>
                        )}
                      </div>
                      {/* Slogan（2026-10-16 用户需求）：brand.md 主口号双语。 */}
                      <p className="about-slogan" data-testid="about-slogan">
                        {t("settings.aboutSlogan")}
                      </p>
                      {/* 元信息（2026-10-31 用户需求：博客地址单独一行；同日跟进：
                          分别标记博客/项目——两个裸 URL 并排无人知晓各是啥）。
                          2026-12-21：并进名称 / 口号所在的文字列，与它们左对齐。 */}
                      <div className="about-meta">
                        <span>@huluohu</span>
                        <span aria-hidden="true">·</span>
                        <span>MIT</span>
                      </div>
                    </div>
                  </div>
                </div>
                {/* 外链区（2026-11-02 用户反馈「只是参考、没让你照抄」）：
                    Ottr 原生的「标签 + 值」左对齐行式语言——此前照抄外部应用的
                    右对齐链接块，在 Ottr 的窄内容列里成了悬空孤块、左右失衡。
                    现为四条各占一行：赞助主入口带品牌强调，其余三条是参考信息。 */}
                <div className="about-links" data-testid="about-support-group">
                  <span className="about-link-line">
                    <span className="about-link-label">{t("settings.blogLabel")}</span>
                    <a
                      href="https://www.huluohu.com"
                      target="_blank"
                      rel="noreferrer"
                      data-testid="about-blog"
                    >
                      www.huluohu.com
                    </a>
                  </span>
                  <span className="about-link-line">
                    <span className="about-link-label">{t("settings.repoLabel")}</span>
                    <a
                      href="https://github.com/huluohu/Ottr"
                      target="_blank"
                      rel="noreferrer"
                      data-testid="about-repo"
                    >
                      github.com/huluohu/Ottr
                    </a>
                  </span>
                  <span className="about-link-line">
                    <span className="about-link-label">{t("settings.reportIssueLabel")}</span>
                    <a
                      href="https://github.com/huluohu/Ottr/issues"
                      target="_blank"
                      rel="noreferrer"
                      data-testid="about-issues"
                    >
                      github.com/huluohu/Ottr/issues
                    </a>
                  </span>
                  {/* 赞助主入口：唯一带品牌强调色的行——「支持 Ottr」是本页的
                      唯一主动作，其余三条是参考信息。 */}
                  <span className="about-link-line about-link-primary">
                    <span className="about-link-label">{t("settings.supportOttrLabel")}</span>
                    <a
                      href="https://afdian.com/a/huluohu"
                      target="_blank"
                      rel="noreferrer"
                      data-testid="about-afdian"
                    >
                      <span className="about-heart" aria-hidden="true">❤️</span>
                      afdian.com/a/huluohu
                    </a>
                  </span>
                </div>
              </div>
              <UpdateCheck />
            </section>
          </div>
        </div>
      </div>
      {/* 同步子弹框：portal 到 body（设置壳的入场/退场动画带 transform，fixed
          子元素若留在壳内会被当作相对该壳定位——必须出壳）。无通道态「去设置」
          = 收起子框即可，设置页同步分区就在底下。 */}
      {createPortal(
        <SyncDialog
          open={syncOpen}
          onClose={() => setSyncOpen(false)}
          onOpenSettings={() => setSyncOpen(false)}
        />,
        document.body,
      )}
    </div>
  );
}
