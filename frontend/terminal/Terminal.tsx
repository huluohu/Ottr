// 终端体验层（Task 8，A1/A8）：分屏主区 + 单会话终端 + 搜索 + 右键菜单 +
// URL 检测 + 选择即复制 + 多行/危险粘贴确认。
//
// 数据面沿用 Phase 0/Task 7 定案：PTY 输出经 attach_host_session 的二进制 Raw
// 帧推到 Channel，字节直写 xterm；击键经 write_session 直传 PTY。终端实例按
// 会话持有（切标签/pane 不丢回显缓冲），ResizeObserver 可见尺寸变化时 fit。
//
// 分屏（Task 8）：一个标签一棵 pane 树（SessionStore.trees，树叶 id = 会话 id，
// 布局/关闭/拖拽的纯函数在 split.ts）。本文件的 TerminalArea 按 bounds 渲染
// layout() 矩形与 dividers() 命中面；**全部会话的 DOM 常驻**（列表按 key 稳定
// 复用，只有 style 变化）——切标签/关 pane 不重挂 xterm，滚回不丢。
//
// 搜索（⌘F）：SearchController per 会话（SearchAddon.ts 注册表），搜索栏操作
// 「聚焦 pane」的会话；右键菜单「搜索」等价。
//
// 粘贴纪律：宿主 div 捕获阶段拦截 paste 事件（先于 xterm 的 textarea 监听），
// assessPaste（src/ai/danger.ts，Task 13 分级的单一来源）判定 none → 放行原生
// 粘贴；warn/danger → 弹确认层，确认后 term.paste() 走同一写入路径。
//
// trzsz（Phase 2 Task 4，B10 下半）：TrzszFilter 挂在**本地数据出口**——PTY 输出
// 经 sink.write 进 controller（空闲透传 / 传输态拦截协议帧），击键经 onData 进
// controller（传输态吞键入，Ctrl-C 即中止）；文件选择走 tauri-plugin-dialog，
// 本地文件 IO 走 trzsz fs 垫片（trzsz/fsShim.ts → commands/trzsz_fs.rs）。终端区
// 拖拽文件 → 询问「trz 上传 / 插入路径」（TrzszDropDialog）。
//
// 智能补全（Phase 2 Task 8，B8）：fish 风格 ghost text——SuggestionController 挂在
// onData **前置位**（先于 trzsz）：命令行上的击键先在本地更新灰字（影子输入，
// 不等回显），只有候选可见且此刻有效时 Shift+→ 采纳（补全剩余文本走
// writeToSession 同一出口）；命令行编辑态下没有可采纳的候选时 Shift+→ 吞掉，
// 不进 PTY；其余按键一律透传 shell。渲染是 xterm
// decoration 纯视觉层（PTY 零污染）；建议来源 = 历史缓存（history/cache.ts，
// history_search 空 query 复用 + onCommandFinished 增量）+ 内置命令表
// （terminal/completion.ts 纯引擎），缓存就绪前不出灰字。开关在右键菜单（默认开）。
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { useTranslation } from "react-i18next";
import "@xterm/xterm/css/xterm.css";
import { registerSink, unregisterSink, resizeSession, useSessionStore, encodingName, isHostKeyRejection, isHostKeyTimeout, isPromptTimeout, nextEncoding, type SessionEncoding } from "../session/SessionStore";
import { vaultHostId } from "../session/types";
import { localList } from "../files/api";
import { useTerminalFocus } from "./terminalFocus";
import { registerTerminalEcho, unregisterTerminalEcho } from "./terminalEcho";
import { useVaultStore } from "../vault/store";
import { vaultApi } from "../vault/api";
import { useVaultLockStore } from "../security/VaultLockStore";
import { useTheme, terminalPaletteKey } from "../theme/ThemeContext";
import {
  resolveTerminalTheme,
  useTerminalThemeStore,
  type TerminalPaletteKey,
  type TerminalThemeSetting,
} from "../theme/terminalThemeStore";
import type { ITheme } from "@xterm/xterm";
import { assessPaste, InputDangerWatch, type DangerFinding } from "../ai/danger";
import { shouldAutoDiagnose, useAiStore } from "../ai/aiStore";
import { openAskForFocusedTerminal } from "../ai/aiTargets";
import { droppedPathsGrantKind } from "./dragGrant";
import { recordCommand } from "../history/record";
import { copyText } from "../ui/clipboard";
import { useModalStore } from "../ui/modalStore";
import { createCommandWatch } from "./CommandWatch";
import { DiagnoseGate } from "./DiagnoseGate";
import { noteCwd, forgetCwd } from "./CwdTracker";
import {
  SudoPromptDetector,
  runSudoAutofill,
  SUDO_AUTOFILL_SETTING_KEY,
  setSudoAutofillGate,
  sudoAutofillGateOpen,
  type SudoSkipReason,
} from "./SudoAutofill";
import { registerSearch, unregisterSearch, SearchController } from "./SearchAddon";
import { createTrzszController, type TrzszController } from "./trzsz/TrzszController";
import { SuggestionController } from "./suggestion";
import { registerExternalInputListener, unregisterExternalInputListener } from "./externalInput";
import { InputTrace } from "./inputTrace";
import { INPUT_TRACE_ENABLED } from "./traceEnabled";
import { completionHistory } from "../history/cache";
import {
  buildContextMenu,
  DEFAULT_TERMINAL_FONT_FAMILY,
  loadTerminalSettings,
  saveTerminalSettings,
  type ContextMenuItem,
  type MenuContext,
} from "./ContextMenu";
import { dividers, layout, leaf, leaves, MAX_PANES, type Divider, type Rect } from "./split";
// 对话框/右键菜单/搜索栏组件自本文件拆出（2026-10-08 遗留项②）——
// 公共 API 经下方再导出保持原路径（组件测试 import 零改动）。
import { ContextMenuView } from "./ContextMenuView";
import {
  DangerHintBar,
  EncodingHintBar,
  PasteConfirmDialog,
  TrzszDropDialog,
  quotePathsForShell,
} from "./dialogs";
import { SearchBar } from "./SearchBar";
export {
  ContextMenuView,
  DangerHintBar,
  EncodingHintBar,
  PasteConfirmDialog,
  TrzszDropDialog,
  quotePathsForShell,
};

/** 主题同步 xterm 配色（theme-suite T2.3：auto 按界面主题 id 取配套色板——
 * light/dark 沿用旧亮暗两套，oled/amethyst/verdant/glass 各取内置四套；选
 * 内置画廊/自定义配色则固定取该套，与界面主题解耦）。入参是 auto 色板键
 * （terminalPaletteKey(mode, resolved)：system 已摊平为亮/暗）——system 模式
 * OS 明暗切换时键变化驱动本组件 effect 重跑，终端实时换套。结构化入参便于
 * 单测，不绑定 xterm 类。 */
export function applyTermTheme(
  term: { options: { theme?: ITheme } },
  paletteKey: TerminalPaletteKey,
  setting?: TerminalThemeSetting,
): void {
  term.options.theme = resolveTerminalTheme(
    paletteKey,
    setting ?? useTerminalThemeStore.getState(),
  );
}

// 会话编码状态在 SessionStore（Task 9）：T8 的临时 sessionEncoding 内存表已删，
// 右键菜单/徽标/提示条统一走 store.setSessionEncoding（Rust 侧即切即生效）。

interface MenuState {
  x: number;
  y: number;
  items: ContextMenuItem[];
}

// ---------------------------------------------------------------------------
// 单会话终端（xterm 装配 + 状态横幅 + 右键菜单 + 粘贴确认）
// ---------------------------------------------------------------------------

// memo（2026-11-20 性能审计 P2）：本组件的 props 只有 `sessionId`（字符串，
// 恒稳定），自身的数据全部来自 store 的**原始标量**订阅（status/restored/
// attempt/nextRetryAt/lastError）——自给自足。父级（TerminalArea）因任何
// 原因重渲染（侧栏拖拽、其它会话状态变化、store 数组重建）时，memo 让
// **全部终端面板**跳过重渲；面板仍按自己的订阅独立更新。
export const SessionTerminal = memo(function SessionTerminal({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const { mode: themeMode, resolved } = useTheme();
  // 终端 auto 色板键（theme-suite T2.3）：具体主题 id 直取，system 摊平为亮/暗。
  const paletteKey = terminalPaletteKey(themeMode, resolved);
  // 终端配色选择（Phase 2 Task 9，B2）：selection/custom 任一变化都重跑主题 effect
  // （换画廊套即时生效；自定义主题被重导入覆盖时 custom 引用变化同样刷新）。
  const termSelection = useTerminalThemeStore((s) => s.selection);
  const termCustom = useTerminalThemeStore((s) => s.custom);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const trzszRef = useRef<TrzszController | null>(null);
  const suggestionRef = useRef<SuggestionController | null>(null);
  // OSC133 watch 句柄：connected 转换时 resetCycle——重连后新 shell 的首个 D
  // 重新受「无 A 不消费」启动门卫（否则旧 shell 的 promptRow 残留会放行）。
  const watchRef = useRef<{ dispose(): void; resetCycle(): void } | null>(null);
  const prevStatus = useRef<string | null>(null);
  // 中断记账（见 writeToSession 处注释）：本条命令执行期间用户发过 Ctrl+C
  const interruptedRef = useRef(false);
  /** 写入失败提示节流（2026-11-01）：断线期间每次击键都失败，不节流会刷屏。 */
  const lastWriteErrorRef = useRef(0);
  // 诊断取消宽限（2026-10-29 用户实测「粘贴→仍要粘贴→Ctrl+C 撤销→弹诊断」）：
  // 失败上报到弹面板之间留一段宽限期，用户在期内 Ctrl+C 撤销 → 这次诊断收回。
  const diagnoseGateRef = useRef<DiagnoseGate | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [pendingPaste, setPendingPaste] = useState<string | null>(null);
  const [pendingDrop, setPendingDrop] = useState<string[] | null>(null);
  // B11 危险输入提醒：观察面（限频器）+ 当前输入行缓冲 + 展示中的命中
  const inputWatchRef = useRef<InputDangerWatch | null>(null);
  const lineBufRef = useRef("");
  const [dangerHint, setDangerHint] = useState<DangerFinding | null>(null);
  // B9 sudo 检测器复位柄（状态迁移/重连时清历史缓冲——旧提示文本不得跨连接命中）
  const sudoResetRef = useRef<(() => void) | null>(null);

  // 白名单登记/撤销（Fix round 1 I-1）：scope = 前端会话 id；对话框与拖拽上传
  // 返回路径后登记，传输收尾/上传 settle/会话卸载撤销。Rust 侧七命令入口统一校验。
  const grantTrzsz = useCallback(
    (paths: string[], kind: "file" | "dir") =>
      invoke("trzsz_grant", { scope: sessionId, paths, kind }).catch(() => undefined),
    [sessionId],
  );
  const revokeTrzsz = useCallback(
    () => invoke("trzsz_revoke", { scope: sessionId }).catch(() => undefined),
    [sessionId],
  );

  const status = useSessionStore(
    (s) => s.sessions.find((x) => x.id === sessionId)?.status ?? "disconnected",
  );
  const restored = useSessionStore(
    (s) => s.sessions.find((x) => x.id === sessionId)?.restored ?? false,
  );
  const attempt = useSessionStore(
    (s) => s.sessions.find((x) => x.id === sessionId)?.attempt ?? 0,
  );
  const nextRetryAt = useSessionStore(
    (s) => s.sessions.find((x) => x.id === sessionId)?.nextRetryAt ?? null,
  );
  const lastError = useSessionStore(
    (s) => s.sessions.find((x) => x.id === sessionId)?.lastError ?? null,
  );

  // 缺陷 34：连接成立即把当前真实尺寸下发给 PTY——ResizeObserver 只在布局
  // 变化时触发（首挂载早于 rustId 落地，attach 拿到的可能是未布局的退化尺寸
  // 2×1），没有这条「connected 转换下发」，退化 PTY 会终身保持（提示符/回显
  // 缺失的另一半根因）。重连（disconnected→connected）同样经此重发。
  // 退化尺寸不下发（2026-10-19 页签伪影治理）：2 列宽的 SIGWINCH 会让远端
  // readline/ash 在退化宽度上重绘提示符（碎片伪影源），等 fit 链送来真实尺寸。
  useEffect(() => {
    if (status !== "connected") return;
    const term = termRef.current;
    if (!term) return;
    // 重连 = 新 shell 实例：OSC133 周期状态清零，新 shell 首个 D 重新受启动门卫
    watchRef.current?.resetCycle();
    if (term.cols < 4 || term.rows < 2) return;
    resizeSession(sessionId, term.cols, term.rows);
  }, [status, sessionId]);

  // 终端聚焦请求（2026-10-16 用户反馈：AI 命令插入后焦点没回终端）：总线
  // nonce 变化 → 仅「当前聚焦 pane」把焦点交给自己的 xterm（多实例各自
  // 判定，非聚焦 pane 不抢焦点）；派生口径与父层 focusedPane 一致。
  // 定向请求（Ask Ottr Task 2/3）：targetSessionId 非空 = 只有该 pane 响应，
  // 且须仍挂载、仍是当前聚焦 pane——用户已切走则不抢焦点（focus 只回原
  // 终端，绝不追新 pane）；泛型请求（targetSessionId 空）保持既有语义。
  const focusNonce = useTerminalFocus((s) => s.nonce);
  const focusTargetId = useTerminalFocus((s) => s.targetSessionId);
  useEffect(() => {
    if (focusNonce === 0) return;
    const st = useSessionStore.getState();
    const focused = st.activeId != null ? (st.activePane[st.activeId] ?? st.activeId) : null;
    if (focusTargetId != null) {
      if (focusTargetId !== sessionId) return;
      const stillMounted = st.sessions.some((x) => x.id === sessionId);
      if (stillMounted && focused === sessionId) termRef.current?.focus();
      return;
    }
    if (focused === sessionId) termRef.current?.focus();
  }, [focusNonce, focusTargetId, sessionId]);

  // 设置页字体/字号变更（外观分节广播 ottr://terminal-settings）→ 活动终端
  // 实时应用 + 重排版（新终端创建时同样读取）。null = 恢复默认值——
  // **必须无条件赋值**：xterm options 赋空/默认才回得去，按 truthiness 跳过
  // 会让「系统默认」选项在运行中失效（切回默认不还原）。
  useEffect(() => {
    const apply = () => {
      const term = termRef.current;
      if (!term) return;
      const s = loadTerminalSettings();
      if (!s.completionEnabled) suggestionRef.current?.dismiss(); // 开关关掉：先撤下，下一次判定起不再出
      term.options.fontFamily = s.fontFamily ?? DEFAULT_TERMINAL_FONT_FAMILY;
      term.options.fontSize = s.fontSize ?? 13;
      term.options.screenReaderMode = s.screenReaderMode;
      try {
        fitRef.current?.fit();
      } catch {
        // 尺寸不可测（隐藏/未布局）忽略，RO 会兜
      }
    };
    window.addEventListener("ottr://terminal-settings", apply);
    return () => window.removeEventListener("ottr://terminal-settings", apply);
  }, []);

  // sudo 自动填充门控探测（2026-11-20 性能审计 P3）：功能默认关，关闭时热
  // 路径跳过每块的解码与检测。门控状态是模块级的（多终端共享），故这里
  // 只需「确保探测过一次」+ 保险库模式变化时重探（keyring ⇄ password 会
  // 改变可用性；解锁后 mode 落到 password 需重新探测）。
  useEffect(() => {
    let alive = true;
    const probe = async () => {
      try {
        if (useVaultLockStore.getState().mode !== "password") {
          setSudoAutofillGate(false);
          return;
        }
        const on = (await vaultApi.settings.get<boolean>(SUDO_AUTOFILL_SETTING_KEY)) === true;
        if (alive) setSudoAutofillGate(on);
      } catch {
        if (alive) setSudoAutofillGate(false);
      }
    };
    void probe();
    const unsub = useVaultLockStore.subscribe((s, prev) => {
      if (s.mode !== prev.mode) void probe();
    });
    return () => {
      alive = false;
      unsub();
    };
  }, []);

  // --- 一次性装配：term 实例 + sink 注册 + 击键接线 + 尺寸观测 ---
  useEffect(() => {
    // B8：allowProposedApi 开启——ghost text 的 registerDecoration 是 xterm
    // proposed API（未开则抛 "You must set the allowProposedApi option"）；
    // 对既有面零行为变化，只解锁装饰 API。字体族/字号读终端设置
    // （设置页外观分节，2026-10-09）。
    const termSettings = loadTerminalSettings();
    const term = new XTerm({
      cursorBlink: true,
      fontSize: termSettings.fontSize ?? 13,
      fontFamily: termSettings.fontFamily ?? DEFAULT_TERMINAL_FONT_FAMILY,
      allowProposedApi: true,
      // 前景动态对比度（2026-10-20 用户反馈：`ls` 目录蓝在深底上看不清）：
      // xterm 逐字符把前景色提到对所在单元格背景 ≥4.5（WCAG AA）——远端
      // `LS_COLORS`（目录蓝/可写绿底）、导入主题、九套内置色板全部覆盖，
      // 主题层不用再逐槽追。饱和蓝等低对比前景会被提亮，视觉上更浅但可读。
      minimumContrastRatio: 4.5,
      // 读屏支持（2026-11-01 UI 审计 P1-1）：xterm 默认把内容画进 canvas，
      // 画布对辅助技术是 aria-hidden —— 读屏用户听不到任何会话内容（命令输出、
      // 提示符、回显全无）。开启后 xterm 额外把缓冲区暴露成可读的 DOM
      // （NVDA / VoiceOver）。**设置项默认关**（2026-11 性能审计）：此前对
      // 所有用户无条件常开——xterm 在 print 内层循环逐码点发 a11y 事件，
      // 输出洪流场景仅此一项可烧 0.3–1 核；读屏用户在设置页开启。
      screenReaderMode: termSettings.screenReaderMode,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    // URL 检测（A8）：WebLinksAddon 默认 handler（新窗打开链接）
    term.loadAddon(new WebLinksAddon());
    termRef.current = term;
    fitRef.current = fit;
    // 包 A 输入埋点（2026-12-14）：仅测量构建构造——INPUT_TRACE_ENABLED 在
    // 发布构建折叠为 false，本分支为死代码，inputTrace 模块被 tree-shaking
    // 整段裁掉（dist 与 main 构建清单一致）。构造即记 S0、挂 T0 keydown
    // 捕获监听与 term 的 onRender/onWriteParsed；GhostTerm 代理见 ghost 装配。
    const trace = INPUT_TRACE_ENABLED
      ? InputTrace.attach({ sessionId, term, hostEl: hostRef.current })
      : null;
    trace?.notePredictionChanged(loadTerminalSettings().completionEnabled);
    const search = new SearchController(term);
    if (hostRef.current) {
      try {
        term.open(hostRef.current);
      } catch {
        // 布局未就绪（隐藏窗格/测试环境）不阻塞；恢复可见时 RO 会再 fit
      }
    }
    applyTermTheme(term, paletteKey);
    // trzsz 过滤器（B10 下半）：先于 sink 装配——PTY 出口与击键都经它中转。
    // write_session 沿用原 onData 体（rustId 实时读 store；重连自动跟随）。
    // 击键出口单点化：trzsz 透传与 ghost 采纳共用同一写入闭包。
    // 中断记账：命令执行期间用户发过 \x03（Ctrl+C）= 主动取消——sudo 场景以
    // exit 1 退出、普通命令报 130，单看退出码都不全；击键是本质信号。
    // （interruptedRef 声明在组件顶层；A 边界 onPromptStart 清零。）
    const writeToSession = (input: string | Uint8Array): void => {
      if (typeof input === "string" ? input.includes("\x03") : input.includes(0x03)) {
        interruptedRef.current = true;
        // 撤销表达：收回挂起中的诊断（宽限期内按 Ctrl+C = 用户放弃这次失败）。
        diagnoseGateRef.current?.cancel();
      }
      const session = useSessionStore
        .getState()
        .sessions.find((x) => x.id === sessionId);
      if (!session?.rustId) return; // 未连接：击键落空（横幅已提示状态）
      const bytes =
        typeof input === "string" ? new TextEncoder().encode(input) : input;
      trace?.markWrite(); // T4：客户端发出输入（invoke 前；测量构建专用）
      void invoke("write_session", {
        id: session.rustId,
        bytes: Array.from(bytes),
      }).catch((e) => {
        // 写入失败此前被静默吞掉（2026-11-01 功能审计）：通道已断时用户打字
        // 「没反应」，屏幕上没有任何原因。现在写一行进终端（与状态横幅同款），
        // 并按 3 秒节流，避免断线期间每次击键都刷一行。
        const now = Date.now();
        if (now - lastWriteErrorRef.current < 3000) return;
        lastWriteErrorRef.current = now;
        const message = e instanceof Error ? e.message : String(e);
        termRef.current?.writeln(
          `\x1b[33m[ottr] ${t("terminal.writeFailed", { message })}\x1b[0m`,
        );
      });
    };
    // B9 sudo 密码自动填充（默认关）：PTY 出口旁路检测 `[sudo] password for`，
    // 命中 → gate（设置开 + 主密码模式）→ host 绑定 password 凭据 → 前置延迟
    // （等 sudo tcsetattr，见 SudoAutofill FILL_DELAY_MS）→ writeToSession 填充。
    const sudoDetector = new SudoPromptDetector();
    const sudoDecoder = new TextDecoder("utf-8"); // 提示是 ASCII；GBK 流的 ASCII 段同字节
    async function sudoAutofillEnabled(): Promise<boolean> {
      // 主密码模式限定（裁定：keyring 模式即使键为 true 也不生效——显式解锁
      // 语义是这条安全功能的前提）；settings 不可达 = 安全侧默认关。
      if (useVaultLockStore.getState().mode !== "password") {
        setSudoAutofillGate(false);
        return false;
      }
      try {
        const on = (await vaultApi.settings.get<boolean>(SUDO_AUTOFILL_SETTING_KEY)) === true;
        // 探测结果回填门控（热路径据此短路，见 SudoAutofill 门控缓存注释）。
        setSudoAutofillGate(on);
        return on;
      } catch {
        setSudoAutofillGate(false);
        return false;
      }
    }
    /** 取密链：session → host → 绑定凭据；仅 password 类（key/totp/ftp 不适用）。 */
    async function sudoAutofillSecret(): Promise<{ secret: string | null; reason: SudoSkipReason | null }> {
      const session = useSessionStore.getState().sessions.find((x) => x.id === sessionId);
      if (!session) return { secret: null, reason: "no-host" };
      // 本地终端没有主机行/凭据链：不填充也不提示（提示会误导用户去配凭据）
      if (session.kind === "local") return { secret: null, reason: null };
      const { hosts, credentials } = useVaultStore.getState();
      const host = hosts.find((h) => h.id === session.hostId);
      const cred =
        host?.credential_id != null
          ? credentials.find((c) => c.id === host.credential_id)
          : undefined;
      if (!cred) return { secret: null, reason: "no-credential" };
      if (cred.kind !== "password") return { secret: null, reason: "not-password" };
      try {
        const secret = await vaultApi.credentials.reveal(cred.id, "secret");
        return { secret, reason: null };
      } catch {
        return { secret: null, reason: "no-credential" };
      }
    }
    function warnSudo(): void {
      term.writeln(`\x1b[33m[ottr] ${t("terminal.sudoAutofillUnavailable")}\x1b[0m`);
    }
    async function fireSudoAutofill(): Promise<void> {
      if (!(await sudoAutofillEnabled())) return; // 默认关：完全静默
      const { secret, reason } = await sudoAutofillSecret();
      if (secret === null) {
        // 配置了填充但取不到可用的密码凭据：明说（不是静默吞）
        if (reason === "no-host" || reason === "no-credential" || reason === "not-password") {
          warnSudo();
        }
        return;
      }
      await runSudoAutofill({
        getSecret: async () => secret,
        fill: writeToSession,
        onSkip: warnSudo,
      });
    }
    function observeSudoOutput(bytes: Uint8Array): void {
      const text = sudoDecoder.decode(bytes, { stream: true });
      if (text && sudoDetector.feed(text, Date.now())) void fireSudoAutofill();
    }
    sudoResetRef.current = () => sudoDetector.reset();
    const trzsz = createTrzszController({
      writeToTerminal: (output) => term.write(output),
      sendToServer: writeToSession,
      chooseSendFiles: async () => {
        try {
          const { open } = await import("@tauri-apps/plugin-dialog");
          const picked = await open({
            multiple: true,
            title: t("terminal.trzszDropUpload"),
          });
          const paths = Array.isArray(picked) ? picked : picked ? [picked] : undefined;
          if (paths) await grantTrzsz(paths, "file");
          return paths;
        } catch {
          return undefined; // 对话框失败按取消处理（= 拒绝传输，服务端安全收尾）
        }
      },
      chooseSaveDirectory: async () => {
        try {
          const { open } = await import("@tauri-apps/plugin-dialog");
          const picked = await open({
            directory: true,
            title: t("terminal.trzszDropTitle"),
          });
          if (typeof picked === "string") await grantTrzsz([picked], "dir");
          return typeof picked === "string" ? picked : undefined;
        } catch {
          return undefined;
        }
      },
      onTransfersSettled: () => {
        void revokeTrzsz();
      },
      onError: (message) => {
        // 典型失败：远端未装 trzsz（uploadFiles 3s 无魔串「Upload does not start」）
        const text = message.includes("Upload does not start")
          ? t("terminal.trzszUploadNoStart")
          : t("terminal.trzszUploadFailed", { message });
        term.writeln(`\x1b[33m[ottr] ${text}\x1b[0m`);
      },
    });
    trzszRef.current = trzsz;
    registerSink(sessionId, {
      write: (bytes) => {
        trace?.markServerData(); // T5：回显字节到达前端（测量构建专用）
        // B9 sudo 提示检测（旁路，不改流）。功能默认关——门控未开时**跳过**
        // 解码与检测（2026-11-20 性能审计 P3：输出洪流路径上的恒定开销）。
        if (sudoAutofillGateOpen()) observeSudoOutput(bytes);
        trzsz.processServerOutput(bytes);
      },
      getSize: () => {
        try {
          fit.fit();
        } catch {
          // 尺寸不可测（隐藏/未布局）→ xterm 默认值仍有效
        }
        // 退化尺寸兜底（2026-10-19 页签伪影治理，Q1 缓解 1）：attach 期容器
        // 未布局会量出 2×1，shell 的**首个提示符**就画在 2 列上（碎片伪影源，
        // busybox ash 尤甚）；兜底为经典 80×24，等 fit 链送来真实尺寸再
        // window_change 一次（健康宽度下的 SIGWINCH 重绘实测干净）。
        if (term.cols < 4 || term.rows < 2) return { cols: 80, rows: 24 };
        return { cols: term.cols, rows: term.rows };
      },
    });
    registerSearch(sessionId, search);
    // 2A（2026-12-01）：AI 独立通道执行命令时同步回显命令与输出到当前终端画面。
    // 备用屏（vim / top / less 等全屏 TUI）在场时自动跳过，绝不画花全屏界面。
    registerTerminalEcho(sessionId, (data) => {
      if (term.buffer?.active?.type === "alternate") return;
      term.write(data);
    });

    // T13 报错即诊：OSC133 命令边界监听（shell 集成片段发 A/C/D 标记）；
    // D;code≠0 → aiStore.onCommandFailed（ai.enabled 总开关在 store 内现读）。
    // T15 历史入库：onCommandFinished（全量命令完成，含 exit 0）→ history_insert
    // （fire-and-forget，见 src/history/record.ts）。B8：同一事件流增量喂补全缓存。
    const firstSession = useSessionStore
      .getState()
      .sessions.find((x) => x.id === sessionId);
    // 补全历史冷启动拉取。H1 = ensure 落定（成败都算就绪）；落定前建议层不出
    // 灰字（冷启动门控：先出内置表再换成历史会跳变）。
    let sourcesReady = false;
    if (firstSession) {
      void completionHistory.ensure(firstSession.hostId).finally(() => {
        sourcesReady = true;
        trace?.noteHistoryReady();
      });
    }
    let watch: ReturnType<typeof createCommandWatch> | null = null;
    // 诊断取消宽限门：挂起失败诊断，等用户一个「撤销」的表态。
    const diagnoseGate = new DiagnoseGate({
      onOpen: (req) => useAiStore.getState().onCommandFailed(req),
    });
    diagnoseGateRef.current = diagnoseGate;
    try {
      watch = createCommandWatch(term, {
        // B8：新提示符 = 编辑状态机回 atPrompt、建议全量清态；中断标记随新命令清零
        onPromptStart: () => {
          trace?.notePromptStart(); // A1（测量构建专用）
          suggestionRef.current?.handlePromptStart();
          interruptedRef.current = false;
        },
        // C1：命令开始标记（测量构建专用，埋点只记时刻）
        onCommandEnd: () => {
          trace?.noteCommandStart();
          suggestionRef.current?.handleCommandStart(); // 命令已执行：输入行消失
        },
        // D：命令结束，等下一个 A 才回到命令行
        onCommandBoundary: () => suggestionRef.current?.handleCommandDone(),
        onCommandDone: ({ exitCode, command, hasOutput }) => {
          const session = useSessionStore
            .getState()
            .sessions.find((x) => x.id === sessionId);
          if (!session) return;
          // 用户主动取消不弹自动诊断：本条命令期间发过 Ctrl+C（sudo 场景以
          // exit 1 退出、普通命令报 130，击键记账是本质信号）或退出码即 130。
          // 历史照记（onCommandFinished）、手动「解释」不受限。
          // hasOutput=false = 这条命令没有产出任何输出（如 grep 查无匹配）——
          // 没有可诊断的内容，不弹（2026-11-13 用户反馈）。
          if (interruptedRef.current || !shouldAutoDiagnose(exitCode, hasOutput)) return;
          // 走取消宽限门（DiagnoseGate）：失败上报比用户按键早一个网络往返，
          // 用户「Ctrl+C 撤销」若晚于上报就收不回诊断（2026-10-29 用户实测：
          // 粘贴→仍要粘贴→Ctrl+C 撤销→弹诊断）。门内 Ctrl+C → 收回；到期
          // 未撤销 → 照常弹。
          diagnoseGateRef.current?.schedule({
            kind: "diagnose",
            sessionId,
            rustId: session.rustId,
            hostId: vaultHostId(session),
            hostName: session.hostName,
            exitCode,
            command,
          });
        },
        onCommandFinished: (ev) => {
          trace?.noteCommandDone(); // D1：命令结束标记到达（测量构建专用）
          const session = useSessionStore
            .getState()
            .sessions.find((x) => x.id === sessionId);
          if (!session) return;
          noteCwd(sessionId, ev.cwd); // B1 ⌘J：OSC7 cwd 活值记账（null 不覆盖）
          // 缺陷 45：integrated=false（D-only 无完整集成）= 文本实为输出行——
          // 历史入库（record.ts 内再判）与补全缓存同门停用（宁缺勿污）。
          if (!ev.integrated) return;
          recordCommand({ hostId: vaultHostId(session), sessionId }, ev);
          completionHistory.append(session.hostId, ev.command); // B8：MRU 喂缓存
        },
      });
      watchRef.current = watch;
    } catch {
      // parser 不可用（测试环境极简 fake）不阻塞终端装配
    }

    // B8 智能补全（fish 风格 ghost text）：候选模型挂在 onData 前置位——命令行
    // 上的击键先在本地更新灰字（影子输入，不等回显），只有候选可见且此刻有效
    // 时 Shift+→ 采纳；采纳写入走 writeToSession 同一出口，其余按键透传。命令行
    // 编辑态下没有可采纳的候选时 Shift+→ 吞掉，不进 PTY。
    // 挂起面（I-2）：设置关或 trzsz 传输态 → enabled()=false → 不出灰字不采纳，
    // Shift+→ 照旧透传（Tab 归 trzsz 管辖，采纳不旁路传输态拦截）。alt buffer
    // （C-1）在控制器内判 buffer.active.type。
    const isCurrentPane = () => {
      const { activeId, activePane } = useSessionStore.getState();
      return activeId != null && (activePane[activeId] ?? activeId) === sessionId;
    };
    // 测量构建口径：测量没人在场，驱动直接往终端派发按键、不经过系统窗口焦点，
    // 焦点两条跳过（不跳过则灰字测量全测不到）；非测量构建行为不变。
    const focused = () =>
      INPUT_TRACE_ENABLED || (document.hasFocus() && document.activeElement === term.textarea);
    const suggestion = new SuggestionController(
      // 测量构建用 GhostTerm 代理（P2/P3/P5、装饰帧计数、灰字文本抓取）；
      // 代理只包 registerMarker/registerDecoration，buffer/cols 透传，行为零变化。
      trace ? trace.createGhostTermProxy(term) : term,
      {
        sources: () => {
          const s = useSessionStore
            .getState()
            .sessions.find((x) => x.id === sessionId);
          return s
            ? completionHistory.sources(s.hostId)
            : { hostHistory: [], globalHistory: [] };
        },
        sourcesReady: () => sourcesReady,
        enabled: () =>
          useSessionStore.getState().sessions.some(s => s.id === sessionId && s.status === "connected" && s.rustId) &&
          loadTerminalSettings().completionEnabled && !trzsz.isTransferring(),
        isActive: () => isCurrentPane() && focused(),
        onAccept: writeToSession,
      },
    );
    suggestion.setColor(
      resolveTerminalTheme(paletteKey, useTerminalThemeStore.getState()).brightBlack ?? "#808080",
    ); // 语义令牌：ANSI 注释灰（跟随当前终端配色，非固定品牌值）
    suggestionRef.current = suggestion;
    // 非按键外部写入（AI 面板插入、历史面板插入）绕过 onData 改写输入行：写入方
    // 经 externalInput 通知本会话，候选当场作废，不等回显
    registerExternalInputListener(sessionId, () => suggestion.handleExternalInput());
    // 输出解析完 = 回显对账时机（影子输入落位、退格回显后重出、外部改行作废）
    const parsed = term.onWriteParsed(() => suggestion.handleWriteParsed());
    // 尺寸变化：输入行重排，锚点不再可信（行非空则封到下一个提示符）
    const resized = term.onResize(() => suggestion.handleResize());
    // 滚离底部：光标行不在视口——灰字撤下（看不见就不采纳），跟踪保留
    const scrolled = term.onScroll(() => {
      if (term.buffer.active.viewportY !== term.buffer.active.baseY) suggestion.dismiss();
    });
    // 失焦、切走 pane：只撤下灰字，跟踪状态保留——回到本终端继续打字时建议照常出。
    // 输入法组字：开始即撤下，到结束后的那一次 onData（上屏）之前不出。
    const dismiss = () => suggestion.dismiss();
    const onCompositionStart = () => suggestion.handleCompositionStart();
    const onCompositionEnd = () => suggestion.handleCompositionEnd();
    const unsubscribePane = useSessionStore.subscribe(() => {
      if (!isCurrentPane()) dismiss();
    });
    const textarea = term.textarea;
    textarea?.addEventListener("blur", dismiss);
    textarea?.addEventListener("compositionstart", onCompositionStart);
    textarea?.addEventListener("compositionend", onCompositionEnd);
    window.addEventListener("blur", dismiss);

    // 击键 → B11 危险输入观察（旁路，不消费）→ 建议层前置语义 → trzsz 过滤器 →
    // PTY（传输态库吞键入；空闲透传）
    const onData = term.onData((d) => {
      trace?.markOnData(d); // T1（测量构建专用）
      observeDangerInput(d);
      trace?.markAfterDanger(); // T2：规则扫描结束（测量构建专用）
      const handled = suggestion.handleData(d);
      if (handled.kind === "passthrough") {
        trace?.markAfterGhost(); // T3：灰字前置处理返回（测量构建专用）
        trzsz.processTerminalInput(d);
      } else {
        trace?.markGhostConsumed(d, handled); // T3 + ⇧→ 结果（测量构建专用）：采纳或吞掉，都不进 PTY
      }
    });

    // 测量构建：把 term 登记给测试驱动（场景按目标会话取用）。
    if (INPUT_TRACE_ENABLED) {
      void import("./testDriver")
        .then((m) => m.registerDriverTerminal(sessionId, term))
        .catch(() => {});
    }

    // B11 输入侧防呆：维护「当前输入行」缓冲（shell 拥有行编辑，这里只见
    // 本会话键入的字符——↑召回/Tab 补全不可见，由确认交互兜底）并逐键 classify；
    // red/yellow 命中 → 行内提醒（同类 30s 限频）；回车清行撤提醒。
    function observeDangerInput(d: string) {
      if (d === "\r" || d === "\n") {
        lineBufRef.current = "";
        setDangerHint(null);
        return;
      }
      if (d === "\x7f" || d === "\b") {
        lineBufRef.current = lineBufRef.current.slice(0, -1);
        return;
      }
      if (d.startsWith("\x1b")) return; // 方向键等控制序列（无文本语义）
      lineBufRef.current = (lineBufRef.current + d).slice(-2000);
      inputWatchRef.current ??= new InputDangerWatch();
      const finding = inputWatchRef.current.observe(lineBufRef.current, Date.now());
      if (finding) setDangerHint(finding);
    }

    // 选择即复制（可配，右键菜单切换；设置即时读 localStorage 免订阅）
    const onSelectionChange = term.onSelectionChange(() => {
      if (!loadTerminalSettings().copyOnSelect) return;
      if (term.hasSelection()) {
        void copyText(term.getSelection()).catch(() => {});
      }
    });

    // 可见尺寸变化 → fit（切标签/拖分隔条/窗口缩放）。0 尺寸（隐藏）跳过。
    let degenerateTries = 0;
    let observed = false;
    const ro = new ResizeObserver(() => refitNow());
    const ensureObserved = () => {
      if (!observed && hostRef.current) {
        ro.observe(hostRef.current);
        observed = true;
      }
    };
    // PTY 尺寸同步尾随防抖（2026-10-13 用户反馈「拖侧栏宽度，终端文字一直
    // 往下压，改一下压一次」）：拖动期间 RO 每帧触发 fit，若逐帧下发 PTY
    // 尺寸，远端 shell 每个 SIGWINCH 都重绘提示符 = 每帧压一次。本地 fit
    // 即时（显示不拖泥带水），PTY 同步尾随 200ms——一次手势至多一次
    // SIGWINCH。卸载丢一次同步无碍（下次尺寸变化会带上最新值）。
    let ptyResizeTimer: ReturnType<typeof setTimeout> | undefined;
    // pane 激活态（2026-10-20 用户实测：多个同主机页签来回切后主机名 5 字一行
    // 竖排）：非激活 pane 没有布局矩形，绝对定位容器坍缩成内容宽度——切换瞬间
    // RO 量到几十像素，fit 把缓冲按 5 列重排、200ms 后又把 5 列下发远端
    // SIGWINCH（此前 <4 列的硬门限拦不住 5 列）。非激活 pane 一律不 fit、不
    // 下发；切回时 rect 落地 → RO 触发 → 正常 fit 链。jsdom/无 pane 包裹 = 激活。
    const paneActive = () => {
      const pane = hostRef.current?.closest(".term-pane");
      return pane == null || pane.getAttribute("data-active") !== "false";
    };
    const schedulePtyResize = () => {
      clearTimeout(ptyResizeTimer);
      ptyResizeTimer = setTimeout(() => {
        if (!paneActive()) return;
        // 稳定判定：到期时再量一次——与当前列数不一致 = 布局仍在过渡，重 fit
        // 并顺延一轮（refitNow 内部会再 schedule），直到两次测量一致才下发。
        try {
          const dim = fit.proposeDimensions();
          if (dim && (dim.cols !== term.cols || dim.rows !== term.rows)) {
            refitNow();
            return;
          }
        } catch {
          return;
        }
        // PTY 退化尺寸保护（2026-10-16 用户实测 P0：连接失败标签关闭的瞬时
        // 重排把存活终端测成 1 列并下发——远端 shell 收到 1 列 SIGWINCH 后
        // 提示符逐字符竖排且 RO 不再触发，终身卡死）。退化尺寸永不下发；
        // 等下一次真实尺寸变化自然恢复（rAF 重测链会补发合法尺寸）。
        if (term.cols < 4 || term.rows < 2) return;
        resizeSession(sessionId, term.cols, term.rows);
      }, 200);
    };
    const refitNow = () => {
      const el = hostRef.current;
      if (!el || el.clientWidth === 0 || el.clientHeight === 0) return;
      if (!paneActive()) return;
      ensureObserved();
      try {
        // 本地退化守卫（P0「字符乱飞」家族，真机复现 2026-10-19）：页签切换/
        // AI 面板重挂的布局过渡瞬间容器可能被量成极窄——一旦 fit 进去，buffer
        // 以 1 列 rewrap **不可逆**（历史永久竖排，reflow 无法还原）。预判退化
        // 直接跳过本次 fit，等 RO/rAF 下一拍到健康尺寸再 fit。
        const dim = fit.proposeDimensions();
        if (!dim || dim.cols < 4 || dim.rows < 2) return;
        fit.fit();
      } catch {
        return; // 退化尺寸抛错：留待延迟/焦点重测
      }
      trzsz.setTerminalColumns(term.cols); // 进度条按列宽重绘
      // 缺陷 34：fit 后把真实尺寸下发给 PTY（2×1 退化 attach 尺寸的修复面；
      // 同尺寸去重在 SessionStore.resizeSession 内）。防抖见 schedulePtyResize。
      schedulePtyResize();
      // 退化尺寸（<4 列）而容器其实有宽度 → 布局/字体未稳，rAF 重测（≤8 次）：
      // 会话恢复后首测 1 列竖排（用户实测）即此类一次性退化且 RO 此后不再触发。
      if (term.cols < 4 && el.clientWidth > 40 && degenerateTries < 8) {
        degenerateTries += 1;
        requestAnimationFrame(() => refitNow());
      }
    };
    ensureObserved();

    // 布局迟到兜底（2026-10-09 用户实测：会话恢复后终端列宽塌成 1 列竖排）：
    // 首测退化（容器尚无宽度/字体未量完）后 RO 可能因容器尺寸不再变化而
    // 永不再触发——挂焦点/可见性/延迟重测，直到拿到非退化尺寸。
    const late = [250, 900, 2000].map((ms) => setTimeout(refitNow, ms));
    const onWinFocus = () => refitNow();
    const onVis = () => {
      if (document.visibilityState === "visible") refitNow();
    };
    window.addEventListener("focus", onWinFocus);
    document.addEventListener("visibilitychange", onVis);

    return () => {
      late.forEach((t) => clearTimeout(t));
      clearTimeout(ptyResizeTimer);
      window.removeEventListener("focus", onWinFocus);
      document.removeEventListener("visibilitychange", onVis);
      ro.disconnect();
      onSelectionChange.dispose();
      onData.dispose();
      watch?.dispose();
      watchRef.current = null;
      diagnoseGateRef.current?.dispose();
      diagnoseGateRef.current = null;
      parsed.dispose();
      resized.dispose();
      scrolled.dispose();
      unsubscribePane();
      textarea?.removeEventListener("blur", dismiss);
      textarea?.removeEventListener("compositionstart", onCompositionStart);
      textarea?.removeEventListener("compositionend", onCompositionEnd);
      window.removeEventListener("blur", dismiss);
      suggestion.dispose();
      suggestionRef.current = null;
      trzsz.dispose();
      trzszRef.current = null;
      void revokeTrzsz(); // 会话关闭兜底撤销（I-1：授权不活过终端实例）
      unregisterSearch(sessionId);
      unregisterTerminalEcho(sessionId);
      unregisterExternalInputListener(sessionId);
      unregisterSink(sessionId);
      forgetCwd(sessionId);
      if (INPUT_TRACE_ENABLED) {
        void import("./testDriver")
          .then((m) => m.unregisterDriverTerminal(sessionId))
          .catch(() => {});
      }
      trace?.dispose(); // 摘 T0 捕获监听与 term 级监听，退出注册表
      term.dispose();
      termRef.current = null;
    };
    // sessionId 是组件身份（key 绑定），mode 变化走单独 effect
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  // --- 主题跟随（resolved 驱动：手动切换与 system 模式的 OS 切换都实时生效；
  //     B2：终端配色选择（画廊/自定义/auto）变化同样实时生效） ---
  useEffect(() => {
    const setting: TerminalThemeSetting = { selection: termSelection, custom: termCustom };
    if (termRef.current) applyTermTheme(termRef.current, paletteKey, setting);
    // B8：ghost 灰字随主题换（ANSI brightBlack = 注释灰语义令牌）
    suggestionRef.current?.setColor(resolveTerminalTheme(paletteKey, setting).brightBlack ?? "#808080");
  }, [paletteKey, termSelection, termCustom]);

  // --- 粘贴拦截（宿主捕获阶段，先于 xterm 的 textarea 监听） ---
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const onPaste = (e: ClipboardEvent) => {
      const text = e.clipboardData?.getData("text/plain") ?? "";
      if (text === "") return;
      if (assessPaste(text).level !== "none") {
        // warn/danger：拦下原生路径，交确认层；确认后 term.paste 同路写入
        e.preventDefault();
        e.stopPropagation();
        setPendingPaste(text);
      }
    };
    el.addEventListener("paste", onPaste, true);
    return () => el.removeEventListener("paste", onPaste, true);
  }, []);

  // --- 终端区拖拽（B10 下半 Step 2）：Tauri onDragDropEvent 落点命中本 pane →
  // 询问「trz 上传 / 插入路径」；非 Tauri 环境（测试）拖拽能力缺席即缺席。
  useEffect(() => {
    if (!hostRef.current) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void (async () => {
      try {
        const { getCurrentWebview } = await import("@tauri-apps/api/webview");
        const off = await getCurrentWebview().onDragDropEvent((ev) => {
          const p = ev.payload as unknown as {
            type: "enter" | "over" | "drop" | "leave";
            paths?: string[];
            position: { x: number; y: number };
          };
          if (p.type !== "drop") return;
          // 物理像素 → 逻辑像素；落点须命中本会话的终端 pane
          const x = p.position.x / (window.devicePixelRatio || 1);
          const y = p.position.y / (window.devicePixelRatio || 1);
          const hit = document.elementFromPoint(x, y)?.closest("[data-session-id]");
          if (hit?.getAttribute("data-session-id") !== sessionId) return;
          const paths = p.paths ?? [];
          if (paths.length > 0) setPendingDrop(paths);
        });
        if (cancelled) off();
        else unlisten = off;
      } catch {
        // 非 Tauri 环境：拖拽能力缺席不阻塞终端
      }
    })();
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [sessionId]);

  // --- 状态横幅（写入终端流；跳过挂载首帧的 disconnected 初值） ---
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    suggestionRef.current?.reset(); // 状态迁移（断连/重连中）输入行语义失效 → 清建议
    sudoResetRef.current?.(); // B9：旧连接的 sudo 提示缓冲随之作废
    const first = prevStatus.current === null;
    prevStatus.current = status;
    if (first && status === "connecting") {
      // 首连中（挂载即 connecting）：连接横幅（T12 验收小修：i18n 插值参数
      // 漏传导致 {{host}} 字面量直出——hostName 缺席时退回空串）
      const host = useSessionStore
        .getState()
        .sessions.find((s) => s.id === sessionId)?.hostName;
      term.writeln(`\x1b[2m[ottr] ${t("terminal.connecting", { host: host ?? "" })}\x1b[0m`);
      return;
    }
    if (first) {
      // 恢复的静默标签（disconnected）：不能什么都不写——空终端 + 光标闪烁
      // 会被误读为卡死（2026-10-14 用户反馈）。显式告知状态与出口。新建/分屏
      // 会话同样首帧 disconnected，但 restored=false 不写（随即 connecting）。
      if (restored) {
        term.writeln(`\x1b[2m[ottr] ${t("terminal.restoredHint")}\x1b[0m`);
      }
      return;
    }
    // 本地终端没有「侧栏主机」可双击：挂载瞬间经过 disconnected 态不写提示
    // （否则一行灰字永久滞留回滚缓冲，2026-10-20 真机实测）。
    const isLocalSession =
      useSessionStore.getState().sessions.find((x) => x.id === sessionId)?.kind === "local";
    switch (status) {
      case "connected":
        if (attempt === 0) break; // 首连成功：shell 输出即反馈，不打横幅
        term.writeln(`\x1b[2m[ottr] ${t("terminal.reconnected")}\x1b[0m`);
        break;
      case "reconnecting": {
        const seconds = nextRetryAt ? Math.max(1, Math.round((nextRetryAt - Date.now()) / 1000)) : 0;
        term.writeln(
          `\x1b[33m[ottr] ${t("terminal.reconnecting", {
            seconds,
            attempt,
            max: useSessionStore.getState().settings.maxReconnectAttempts,
          })}\x1b[0m`,
        );
        break;
      }
      case "disconnected":
        if (lastError) {
          term.writeln(
            isHostKeyTimeout(lastError)
              ? `\x1b[31m[ottr] ${t("terminal.hostKeyTimeout")}\x1b[0m`
              : isHostKeyRejection(lastError)
                ? `\x1b[31m[ottr] ${t("terminal.hostKeyRejected")}\x1b[0m`
                : isPromptTimeout(lastError)
                  ? `\x1b[31m[ottr] ${t("terminal.promptTimeout")}\x1b[0m`
                  : `\x1b[31m[ottr] ${t("terminal.connectFailed", { message: lastError })}\x1b[0m`,
          );
        }
        if (attempt === 0 && !isLocalSession) {
          term.writeln(`\x1b[2m[ottr] ${t("terminal.reconnectHint")}\x1b[0m`);
        } else if (attempt > 0) {
          term.writeln(
            `\x1b[31m[ottr] ${t("terminal.reconnectExhausted", {
              max: useSessionStore.getState().settings.maxReconnectAttempts,
            })}\x1b[0m`,
          );
        }
        break;
      default:
        break;
    }
    // attempt 变化（重连计数推进）不单独写横幅——reconnecting 分支已带计数
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, lastError, restored]);

  // --- 右键菜单 ---
  function openContextMenu(e: React.MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    const term = termRef.current;
    const ctx: MenuContext = {
      hasSelection: term?.hasSelection() ?? false,
      copyOnSelect: loadTerminalSettings().copyOnSelect,
      completionEnabled: loadTerminalSettings().completionEnabled,
      encoding: useSessionStore.getState().sessions.find((x) => x.id === sessionId)?.encoding ?? "utf-8",
      // 分屏上限（数量守卫的另一入口呈现；守卫本体在 splitPane）
      splitDisabled: (() => {
        const st = useSessionStore.getState();
        const tabId = st.sessions.find((x) => x.id === sessionId)?.paneOf ?? sessionId;
        const tree = tabId != null ? st.trees[tabId] : undefined;
        return tree != null && leaves(tree).length >= MAX_PANES;
      })(),
    };
    const width = 220;
    setMenu({
      x: Math.min(e.clientX, window.innerWidth - width),
      y: Math.max(0, Math.min(e.clientY, window.innerHeight - 320)),
      items: buildContextMenu(ctx, t),
    });
  }

  function runMenuAction(id: string) {
    setMenu(null);
    const term = termRef.current;
    const store = useSessionStore.getState();
    const session = store.sessions.find((s) => s.id === sessionId);
    switch (id) {
      case "copy":
        if (term?.hasSelection()) {
          void copyText(term.getSelection()).catch(() => {});
        }
        break;
      case "explain":
        // T13 选中解释：选区文本 → AI 面板单轮（不受 ai.enabled 管，显式动作）
        if (term?.hasSelection()) {
          useAiStore.getState().openExplain({
            kind: "explain",
            sessionId,
            hostId: session ? vaultHostId(session) : null,
            hostName: session?.hostName ?? "",
            text: term.getSelection(),
          });
        }
        break;
      case "paste":
        void navigator.clipboard
          ?.readText()
          .then((text) => {
            if (text !== "") requestPaste(text);
          })
          .catch(() => {});
        break;
      case "search":
        store.openSearch(sessionId);
        break;
      case "clear":
        term?.clear();
        break;
      case "splitRight":
      case "splitDown": {
        const tabId = session?.paneOf ?? sessionId;
        store.setActivePane(tabId, sessionId); // 分裂发生在右键的 pane 上
        store.splitPane(tabId, id === "splitRight" ? "row" : "column");
        break;
      }
      case "closePane":
        store.closePane(sessionId);
        break;
      case "copyOnSelect":
        // 设置全量覆写：先读后写（新字段不丢，Task 8 起 TerminalSettings 多字段）
        saveTerminalSettings({
          ...loadTerminalSettings(),
          copyOnSelect: !loadTerminalSettings().copyOnSelect,
        });
        break;
      case "completion":
        suggestionRef.current?.dismiss(); // 关掉开关：当场撤下灰字
        saveTerminalSettings({
          ...loadTerminalSettings(),
          completionEnabled: !loadTerminalSettings().completionEnabled,
        });
        break;
      default:
        if (id.startsWith("encoding:")) {
          // Task 9：切换走 store（Rust 侧 set_session_encoding 即切即生效）
          const enc = id.slice("encoding:".length) as SessionEncoding;
          store.setSessionEncoding(sessionId, enc);
        }
        break;
    }
  }

  /** 粘贴入口（菜单/确认层共用）：level=none 直接写，否则弹确认。 */
  function requestPaste(text: string) {
    const verdict = assessPaste(text);
    if (verdict.level === "none") {
      termRef.current?.paste(text);
    } else {
      setPendingPaste(text);
    }
  }

  /** 回车重连（2026-10-15 用户需求）：恢复标签断连态，Enter = 点「连接」。
      谓词与浮层显示完全一致（restored + disconnected，新建/分屏首帧的短暂
      disconnected 不劫持按键）；IME 组合中的回车放行。挂 .session-term 根
      div 上——xterm 隐藏 textarea 的 keydown 会冒泡到此，浮层未聚焦也生效。

      2026-10-29 用户补充（实测截图「自动重连 5 次未成功，已停止」）：断线
      会话自动重连耗尽后，光标还在终端里，用户要的就是「按回车继续重试」。
      耗尽态（attempt>0 + disconnected）→ 回车 = reconnectNow（重走整条退避
      链，不是单次重试——单次失败会立刻回耗尽终态，见 store 注释）。
      恢复标签（attempt=0）→ 仍是普通 connect（首连语义：无自动重连链）。

      **必须用捕获阶段（onKeyDownCapture）**：xterm.js 对 Enter 这类「自己
      消费掉」的键在自己的 textarea 监听里调 `stopPropagation()`
      （Keyboard.cancel → preventDefault + stopPropagation），事件**到不了
      冒泡阶段**——挂在祖先上的 onKeyDown 永远不会触发（真机实测：回车无
      反应；jsdom 的 fireEvent 直投 div，故单测看不出）。捕获阶段自根向
      目标下行，先于 xterm 的监听器跑到本处理器。 */
  function handleTermKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (status !== "disconnected") return;
    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
    if (attempt > 0) {
      // 自动重连已耗尽：重走退避链（attempt 归零 → 第 1/5 次起步）
      e.preventDefault();
      useSessionStore.getState().reconnectNow(sessionId);
      return;
    }
    if (!restored) return;
    e.preventDefault();
    void useSessionStore.getState().connect(sessionId);
  }

  return (
    <div
      className="session-term"
      ref={hostRef}
      data-session-id={sessionId}
      onContextMenu={openContextMenu}
      onKeyDownCapture={handleTermKeyDown}
    >
      {/* 恢复标签的「未连接」浮层（2026-10-14 用户反馈）：状态可读 + 一键重连。
          仅恢复标签显示——新建/分屏会话首帧的短暂 disconnected 不打扰。 */}
      {restored && status === "disconnected" && (
        <div className="term-restored-hint" data-testid="term-restored-hint">
          <span className="term-restored-text">{t("terminal.notConnected")}</span>
          <button
            type="button"
            className="btn-accent"
            data-testid="term-restored-connect"
            onClick={() => void useSessionStore.getState().connect(sessionId)}
          >
            {t("common.connect")}
          </button>
        </div>
      )}
      {dangerHint && <DangerHintBar finding={dangerHint} onDismiss={() => setDangerHint(null)} />}
      <EncodingHintBar sessionId={sessionId} />
      {menu && (
        <>
          <div className="ctx-overlay" onMouseDown={() => setMenu(null)} onContextMenu={(e) => { e.preventDefault(); setMenu(null); }} />
          <ContextMenuView x={menu.x} y={menu.y} items={menu.items} onAction={runMenuAction} onClose={() => setMenu(null)} testPrefix={sessionId} />
        </>
      )}
      {pendingPaste !== null && (
        <PasteConfirmDialog
          text={pendingPaste}
          onCancel={() => setPendingPaste(null)}
          onConfirm={() => {
            termRef.current?.paste(pendingPaste);
            setPendingPaste(null);
          }}
        />
      )}
      {pendingDrop !== null && (
        <TrzszDropDialog
          paths={pendingDrop}
          onCancel={() => setPendingDrop(null)}
          onUpload={() => {
            const paths = pendingDrop;
            setPendingDrop(null);
            // 拖拽路径无对话框，授权在此登记；上传结束（含失败）即撤销。
            // 目录递归（2026-10-19 用户需求）：含目录的拖拽用 dir 授权——
            // Grant::Dir 前缀语义下文件路径恰好只授自身（混合拖拽安全），
            // trzsz 协议对目录条目自动整棵递归。类型判定走 local_list
            // （拖来的路径只有字符串，无 entry 类型）。
            void droppedPathsGrantKind(paths, async (parent, name) => {
              const siblings = await localList(parent);
              return siblings.find((s) => s.name === name)?.is_dir === true;
            })
              .then((kind) => grantTrzsz(paths, kind))
              .then(() => trzszRef.current?.uploadFiles(paths))
              .finally(() => {
                void revokeTrzsz();
              });
          }}
          onInsert={() => {
            const text = quotePathsForShell(pendingDrop);
            setPendingDrop(null);
            termRef.current?.paste(text); // 走 onData → trzsz → write_session 同路
          }}
        />
      )}
    </div>
  );
});


// ---------------------------------------------------------------------------
// 分屏主区（布局渲染 + 分隔条拖拽 + 搜索栏 + ⌘F）
// ---------------------------------------------------------------------------


/** 终端工具行（2026-10-19 热修）：分屏钮 + 视图切换器/录制（toolbarExtra）+
 * 编码徽标。**必须渲染在 data-hidden 的 term-area-holder 之外**——holder 在
 * 非终端视图时 visibility:hidden（画布隐藏常驻制式），切换器住里面会跟着
 * 消失，用户切到文件/监控后就找不到「终端」按钮回不去了（v1.4.0 发布回归）。
 * MainArea 在 tabbar-row 与 term-main-row 之间的独立行渲染本组件。 */
export function TerminalToolbar({
  toolbarExtra = null,
  terminalControls = true,
}: {
  toolbarExtra?: React.ReactNode;
  /** FTP/FTPS 无 PTY（2026-10-19）：分屏与编码徽标均无意义，整组隐藏。
   *  子页签切换器（toolbarExtra）照常渲染。 */
  terminalControls?: boolean;
} = {}) {
  const { t } = useTranslation();
  const activeId = useSessionStore((s) => s.activeId);
  const activePaneMap = useSessionStore((s) => s.activePane);
  const trees = useSessionStore((s) => s.trees);
  const focusedPane = activeId != null ? (activePaneMap[activeId] ?? activeId) : null;
  // 聚焦 pane 是不是「分屏出来的子窗格」（paneOf != null）：根窗格关掉 = 关整
  // 个会话（closePane 语义），工具行的「关闭窗格」按钮只对子窗格出现——
  // 否则它会变成一个藏在工具行里的「断开会话」按钮。
  const focusedPaneIsChild = useSessionStore((s) =>
    focusedPane != null
      ? (s.sessions.find((x) => x.id === focusedPane)?.paneOf ?? null) != null
      : false,
  );
  // 分屏上限呈现（2026-10-21）：到顶按钮置灰 + 悬停提示；快捷键/⌘K 走 store
  // 守卫弹 toast（splitPane 单点）。
  const splitDisabled =
    activeId == null ||
    (trees[activeId] != null && leaves(trees[activeId]).length >= MAX_PANES);
  // 编码徽标（Task 9）：聚焦 pane 的当前会话编码，点击循环 utf-8→gbk→gb18030。
  const activeEncoding = useSessionStore((s) =>
    focusedPane != null
      ? (s.sessions.find((x) => x.id === focusedPane)?.encoding ?? null)
      : null,
  );

  return (
    <div className="term-toolbar" data-testid="term-toolbar">
      {terminalControls && (
        <button
          data-testid="split-right"
          disabled={splitDisabled}
          title={splitDisabled && activeId != null ? t("terminal.splitMax", { max: MAX_PANES }) : undefined}
          onClick={() => activeId != null && useSessionStore.getState().splitPane(activeId, "row")}
        >
          {t("terminal.splitRight")}
        </button>
      )}
      {terminalControls && (
        <button
          data-testid="split-down"
          disabled={splitDisabled}
          title={splitDisabled && activeId != null ? t("terminal.splitMax", { max: MAX_PANES }) : undefined}
          onClick={() => activeId != null && useSessionStore.getState().splitPane(activeId, "column")}
        >
          {t("terminal.splitDown")}
        </button>
      )}
      {terminalControls && focusedPane != null && focusedPaneIsChild && (
        // 关闭分屏窗格（2026-11-01 UI 审计 P2-39）：v1.5.18 把窗格 ✕ 收窄成
        // 「分屏子窗格专属」后，关窗格只剩两个入口——浮在子窗格右上角的 ✕ 与
        // 右键菜单（后者纯鼠标，键盘不可达）。工具行是分屏功能唯一的可见
        // 入口，这里补一个显式按钮，与分屏钮同排。
        <button
          data-testid="close-pane"
          title={t("terminal.closePane")}
          aria-label={t("terminal.closePane")}
          onClick={() => useSessionStore.getState().closePane(focusedPane)}
        >
          {t("terminal.closePane")}
        </button>
      )}
      {/* Ask Ottr（批次四 P0）：对当前会话自由提问的入口——面板在右栏打开，
          输入条即提问框（首轮带输出尾 + 主机备注作上下文）。Task 3：与悬浮球/
          快捷键同一 openAskForFocusedTerminal 单一来源（目标定格 + fail-closed，
          断连/shell_exit 点击 → toast 说明，绝不静默无反应）。 */}
      {terminalControls && focusedPane != null && (
        <button
          data-testid="ask-ottr"
          title={t("ai.askEntry")}
          aria-label={t("ai.askEntry")}
          onClick={() => {
            openAskForFocusedTerminal();
          }}
        >
          {t("ai.askEntry")}
        </button>
      )}
      {/* 右簇（2026-12-05 全项目审计）：视图切换器 + 录制 + 编码徽标包成一个
          可内部折行、靠右对齐的簇。此前编码徽标是工具行的最后一个独立 flex
          项——AI 面板在场把终端列压窄时它被单独折到第二行**最左**，像个错位
          的孤块；现在簇内折行仍在右侧收口。外层工具行照旧 flex-wrap：簇自己
          都放不下时整体换行。 */}
      <div className="term-toolbar-tail">
        {toolbarExtra}
        {terminalControls && activeEncoding != null && focusedPane != null && (
          <button
            className="encoding-badge"
            data-testid="encoding-badge"
            data-encoding={activeEncoding}
            aria-label={t("terminal.encodingBadgeAria", { encoding: encodingName(activeEncoding) })}
            title={t("terminal.encodingBadgeAria", { encoding: encodingName(activeEncoding) })}
            // 间距走 .term-toolbar .encoding-badge（CSS 单源）——此前的内联
            // margin-left:auto 与 view-switch 的 auto 平分剩余空间，造成右侧
            // 组悬空三段（2026-10-19 用户反馈「不靠右」的根因之一）。
            onClick={() =>
              useSessionStore
                .getState()
                .setSessionEncoding(focusedPane as string, nextEncoding(activeEncoding))
            }
          >
            {encodingName(activeEncoding)}
          </button>
        )}
      </div>
    </div>
  );
}

/** 分屏终端主区（App.tsx 挂载）。bounds 驱动纯布局（split.ts），分隔条拖拽
 * 回写 setPaneRatio。活动标签之外的会话窗格隐藏但常驻（缓冲不丢）。
 * 工具行已抽为 TerminalToolbar（2026-10-19 热修）——本组件只负责画布面，
 * 随 term-area-holder 的 data-hidden 隐藏/显形。 */
export function TerminalArea() {
  const { t } = useTranslation();
  const sessions = useSessionStore((s) => s.sessions);
  const activeId = useSessionStore((s) => s.activeId);
  const trees = useSessionStore((s) => s.trees);
  const activePaneMap = useSessionStore((s) => s.activePane);
  const searchSessionId = useSessionStore((s) => s.searchSessionId);
  const stackRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ divider: Divider } | null>(null);
  const [bounds, setBounds] = useState<Rect>({ x: 0, y: 0, w: 0, h: 0 });

  // 容器尺寸 → 布局输入（拖侧栏/窗口缩放都会触发）；同步进 store 供
  // splitPane 最小尺寸预判（不落库、随标签生命周期）
  useEffect(() => {
    const el = stackRef.current;
    if (!el) return;
    const measure = () => setBounds({ x: 0, y: 0, w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const activeTree = activeId != null ? (trees[activeId] ?? leaf(activeId)) : null;
  useEffect(() => {
    if (activeId != null) {
      useSessionStore.getState().setPaneBounds(activeId, bounds);
    }
  }, [activeId, bounds]);
  const rects = activeTree ? layout(activeTree, bounds) : new Map<string, Rect>();
  const dividerList = activeTree ? dividers(activeTree, bounds) : [];
  const focusedPane = activeId != null ? (activePaneMap[activeId] ?? activeId) : null;

  // ⌘F / Ctrl+F 呼出聚焦 pane 的搜索；Esc 由搜索栏自处理。
  // 语境门（2026-11 审计 P2）：模态在场（⌘K/设置/主机密钥框…）时不拦——
  // 此前会在模态背后悄悄开搜索栏（模态关闭后突现）；焦点在输入框/textarea
  // 内也不拦（Ctrl+F 的浏览器原语义交给调用面，AI 输入框/文件路径框不再
  // 被吞键）。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
        const el = e.target as Element | null;
        if (useModalStore.getState().active != null) return;
        if (el?.closest?.("input, textarea, [contenteditable='true']")) return;
        e.preventDefault();
        const store = useSessionStore.getState();
        const target =
          store.activeId != null ? (store.activePane[store.activeId] ?? store.activeId) : null;
        store.openSearch(target);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  function startDrag(divider: Divider) {
    return (e: React.PointerEvent) => {
      e.preventDefault();
      dragRef.current = { divider };
      // ratio 由指针在命中面内的相对位置直接换算（split.ts 内 clamp 到活口）
      const onMove = (ev: PointerEvent) => {
        const d = dragRef.current?.divider;
        const store = useSessionStore.getState();
        if (!d || store.activeId == null) return;
        const ratio =
          d.dir === "row"
            ? (ev.clientX - d.rect.x) / Math.max(1, d.rect.w)
            : (ev.clientY - d.rect.y) / Math.max(1, d.rect.h);
        store.setPaneRatio(store.activeId, d.path, ratio); // split.ts 内 clamp
      };
      const onUp = () => {
        dragRef.current = null;
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    };
  }

  return (
    <div className="term-area">
      <div className="term-stack" ref={stackRef} data-testid="term-stack">
        {sessions.map((session) => {
          const rect = rects.get(session.id);
          return (
            <div
              key={session.id}
              className="term-pane"
              data-active={rect != null}
              data-focused={focusedPane === session.id}
              // 生产环境主机（B11）：红色边框防呆（CSS [data-production]）
              data-production={session.isProduction ? "true" : undefined}
              data-testid={`term-pane-${session.id}`}
              style={
                rect
                  ? { left: rect.x, top: rect.y, width: rect.w, height: rect.h }
                  : undefined
              }
              onMouseDown={() => {
                if (activeId != null) {
                  useSessionStore.getState().setActivePane(activeId, session.id);
                }
              }}
            >
              {/* 分屏关闭（2026-10-13 用户反馈「分屏后怎么关闭」）：closePane
                  语义 = 关子 pane 断该会话、关根 pane 等于关标签（store 内已
                  有语义，此前缺 UI 入口）。常驻但低调（半透明，悬停提亮），
                  与内容重叠时以悬停对比度保证可点。

                  2026-11-01 用户反馈「打开主机、没有分屏，右上角也有关闭
                  按钮」——该钮是**分屏窗格**的关闭入口（挂在 pane 右上角），
                  未分屏时它落在唯一那个 pane 的右上角，与页签自己的 ×
                  重复且语义错位。收窄为**只对分屏出来的子 pane 显示**
                  （session.paneOf != null 即子 pane；根 pane 的 paneOf 为
                  null）：整会话由页签 × 关闭（页签 × 在所有平台都在），
                  分屏后每个子 pane 仍各有自己的 ×。平台无关：三端同一
                  份渲染逻辑，无 macOS/Windows/Linux 分支。 */}
              {session.paneOf != null && (
                <button
                  type="button"
                  className="term-pane-close"
                  data-testid={`term-pane-close-${session.id}`}
                  aria-label={t("terminal.closePane")}
                  title={t("terminal.closePane")}
                  onClick={(e) => {
                    e.stopPropagation();
                    useSessionStore.getState().closePane(session.id);
                  }}
                >
                  ✕
                </button>
              )}
              <SessionTerminal sessionId={session.id} />
            </div>
          );
        })}
        {dividerList.map((d, i) => (
          <div
            key={`divider-${i}`}
            role="separator"
            aria-label={t("terminal.splitAria")}
            aria-orientation={d.dir === "row" ? "vertical" : "horizontal"}
            className="split-divider"
            data-dir={d.dir}
            data-testid={`split-divider-${d.path.join("-") || "root"}`}
            style={{ left: d.rect.x, top: d.rect.y, width: d.rect.w, height: d.rect.h }}
            onPointerDown={startDrag(d)}
          />
        ))}
        {searchSessionId != null && <SearchBar sessionId={searchSessionId} />}
      </div>
    </div>
  );
}
