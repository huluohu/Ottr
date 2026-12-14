// 应用内测试驱动（包 A：终端输入埋点与应用内测试驱动，2026-12-14）。
//
// 职责（方案第 10 节「应用内测试驱动」）：在真实桌面应用里解释声明式场景
// 文件、合成按键、读埋点、写结果——不用系统的键盘鼠标注入，不需要辅助
// 功能和屏幕录制权限，也不会把按键打进业主正在用的别的窗口。
//
// 纪律：
// * 只解释声明式步骤（见 DriverStep），不 eval、不 new Function、不按场景
//   路径动态加载模块；合成按键派发给 xterm 的 textarea（term.textarea），
//   从 T1 起和真人按键同一条路（T0 由容器 keydown 捕获监听照常记录）。
// * 场景/结果的文件读写只在 Rust 侧（driver_read_scenario / driver_write_result），
//   路径只从启动环境变量来；前端不碰文件系统、不开监听端口。
// * 场景文件不存在不能静默：环境变量未设 → 驱动不启动（应用照常可用）；
//   设了但读不到或解析失败 → 错误写进结果文件后退出。每个步骤之后落一次盘。
// * 合成按键用定时器节奏派发（setTimeout），绝不在动画帧回调里派发——
//   「到下一帧」的埋点时间必须代表真人按键的渲染节奏。
// * 本模块只被 INPUT_TRACE_ENABLED 闸门下的动态 import 引用，默认（发布）
//   构建不生成对应 chunk，产物里搜不到本文件的标记字符串。
import type { Terminal as XTerm } from "@xterm/xterm";
import { invoke } from "@tauri-apps/api/core";
import { leaves } from "./split";
import { loadTerminalSettings, saveTerminalSettings } from "./ContextMenu";
import {
  InputTrace,
  summarizeKeystrokeLatencies,
  type KeystrokeLatencySummary,
  type KeystrokeRecord,
  type CaptureRecord,
} from "./inputTrace";
import { useSessionStore } from "../session/SessionStore";
import { useWorkspaceStore } from "../workspace/workspaceStore";
import { useVaultInitGate } from "../security/VaultInitGate";
import { OPEN_TABS_KEY } from "../session/retry";
import { useVaultStore } from "../vault/store";
import { captureAiTarget } from "../session/aiTarget";
import { aiSessionApi } from "../ai/sessionApi";
import { defaultScopeInserter } from "../ai/InsertRow";
import { useTerminalFocus } from "./terminalFocus";

/** 驱动标记字符串：发布产物检查（scripts/check-release-artifacts.sh）以
 * 本串在 dist / Rust 二进制中的出现判定驱动是否泄漏进发布构建。 */
export const INPUT_TRACE_DRIVER_MARKER = "OTTR-INPUT-TRACE-DRIVER-V1";

// ---------------------------------------------------------------------------
// 场景与结果类型
// ---------------------------------------------------------------------------

/** 预测开关步骤的取值。 */
export type PredictionToggle = "on" | "off" | "toggle";

/** waitFor 等待的埋点事件：A1（提示符开始）、D1（命令结束）、T6（回显解析完）。 */
export type DriverWaitEvent = "prompt-start" | "command-done" | "echo-parsed";

/** 目标会话（可选）：tab = 页签序（按会话创建序，paneOf 为空的根会话数组），
 * pane = 该页签分屏叶子序。缺省 = 首个页签的首个窗格。 */
export interface DriverTarget {
  tab?: number;
  pane?: number;
}

/** 主机凭据密值来源（password 认证）：场景文件内明文（夹具弱口令）或
 * OTTR_DRIVER_ 前缀环境变量（Rust 侧 driver_read_secret 读取）。secret 与
 * envVar 二选一；结果文件不落密值，只写主机名。 */
export interface DriverHostCredential {
  kind: "password";
  /** 场景文件内明文密值。 */
  secret?: string;
  /** 环境变量名（须 OTTR_DRIVER_ 前缀）。 */
  envVar?: string;
}

/** 场景顶层主机夹具：主机条目与凭据数据，与开页签动作分开（步骤只引用
 * 主机名）。驱动启动时按 name 幂等建立——同主机两页签不建两份。 */
export interface DriverHostFixture {
  /** 主机名（openSsh 步骤按它引用）。 */
  name: string;
  /** SSH 地址。 */
  address: string;
  /** 端口（缺省 22）。 */
  port?: number;
  /** 登录用户名。 */
  username: string;
  /** 凭据（缺省 = 建无凭据主机条目）。 */
  credential?: DriverHostCredential;
}

/** 声明式场景步骤：驱动只解释这几类，其余类型一律报错退出。 */
export type DriverStep =
  | { type: "press"; key: string; mods?: string[] }
  | { type: "type"; text: string; intervalMs?: number }
  | { type: "wait"; ms: number }
  | { type: "waitFor"; event: DriverWaitEvent; timeoutMs?: number }
  | { type: "capture"; label?: string }
  | { type: "prediction"; value: PredictionToggle }
  | { type: "paste"; text: string }
  | { type: "focus"; tab?: number; pane?: number }
  | { type: "openLocal" }
  | { type: "openSsh"; host: string }
  | { type: "split"; dir: "row" | "column" }
  | { type: "aiInsert"; text: string };

/** 场景文件顶层结构。 */
export interface DriverScenario {
  version: number;
  /** 目标会话（缺省 = 首个页签的首个窗格）。 */
  target?: DriverTarget;
  /** 主机夹具（可选）：跑步骤前按 name 幂等建立 vault 条目。 */
  hosts?: DriverHostFixture[];
  steps: DriverStep[];
}

/** driver_startup_check 返回的环境元数据（Rust 侧同构）。 */
interface DriverEnvInfo {
  identifier: string;
  dataDir: string;
  keychainService: string;
  featureOn: boolean;
  scenarioConfigured: boolean;
}

/** 结果 JSON 顶层。env 记录数据目录/应用标识/钥匙串命名空间——PR 以此
 * 证明测量构建与正式版数据完全隔离。 */
export interface DriverResult {
  marker: string;
  version: 1;
  /** 场景文件真实路径（Rust 侧读场景时带回；读场景失败时为 null——路径在 errors 里）。 */
  scenarioPath: string | null;
  startedAt: string;
  finishedAt: string | null;
  env: {
    identifier: string;
    dataDir: string;
    keychainService: string;
    cols: number | null;
    rows: number | null;
    devicePixelRatio: number;
    /** 目标会话的连接状态与错误（诊断用：连接没起来时回显/写入全落空）。 */
    sessionStatus: string | null;
    sessionError: string | null;
  };
  predictionEnabled: boolean;
  steps: Array<{
    index: number;
    type: string;
    ok: boolean;
    note?: string;
    /** 本步开始时刻（performance.now 相对 ms）：waitFor 判定起点 + 时序审计用。 */
    startedAt?: number;
    /** waitFor 专用：放行时刻与放行那一瞬的里程碑值（核对 waitFor 等到的是哪次事件）。 */
    resolvedAt?: number;
    milestonesAtResolve?: { a1: number | null; c1: number | null; d1: number | null };
  }>;
  errors: string[];
  /** 目标会话的埋点数据（会话未就绪等致命错误时为 null）。多会话场景下
   * keystrokes/captures 是所有路由到过的会话的合并（sessionId 标注归属，
   * 按时间排序）；milestones/renders/decorationFrames/summary 保持目标
   * 会话（主口径）不变。 */
  milestones: ReturnType<InputTrace["export"]>["milestones"] | null;
  keystrokes: Array<KeystrokeRecord & { sessionId: string }> | null;
  renders: ReturnType<InputTrace["export"]>["renders"] | null;
  decorationFrames: ReturnType<InputTrace["export"]>["decorationFrames"] | null;
  captures: Array<CaptureRecord & { sessionId: string }> | null;
  /** 顶层统计（summary/milestones/renders/decorationFrames 与 env 的会话字段、
   * cols/rows）所属的会话 id：最后一个执行步骤的路由会话。没有改路由步骤的
   * 场景 = 场景 target 会话；目标会话未解析出来（致命错误早退）时为 null。 */
  metricsSessionId: string | null;
  /** 各段延迟统计（中位 + P95；口径见测试人员文档）。 */
  summary: KeystrokeLatencySummary | null;
}

// ---------------------------------------------------------------------------
// 终端注册表（Terminal.tsx 装配处登记；驱动按目标会话取 term）
// ---------------------------------------------------------------------------

/** 驱动消费的终端句柄：XTerm 实例（textarea/paste/buffer 全量面）。 */
type DriverTermHandle = { term: XTerm };

const terminals = new Map<string, DriverTermHandle>();

/** Terminal.tsx 装配 effect 里登记（仅测量构建调用）。 */
export function registerDriverTerminal(sessionId: string, term: XTerm): void {
  terminals.set(sessionId, { term });
}

/** 会话卸载时摘除（装配 effect cleanup）。 */
export function unregisterDriverTerminal(sessionId: string): void {
  terminals.delete(sessionId);
}

// ---------------------------------------------------------------------------
// 合成按键（keydown + 按需 keypress）
// ---------------------------------------------------------------------------

/** 控制键的 keyCode（xterm 6 的 keydown 判定读 ev.keyCode）。 */
const KEY_CODES: Readonly<Record<string, number>> = {
  Enter: 13,
  Escape: 27,
  Tab: 9,
  Backspace: 8,
  ArrowRight: 39,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowDown: 40,
  Home: 36,
  End: 35,
  Delete: 46,
};

/** KeyboardEvent.code 映射：字母/数字按 KeyboardEvent 标准，控制键同名。 */
function keyCodeNameFor(key: string): string {
  if (/^[a-zA-Z]$/.test(key)) return `Key${key.toUpperCase()}`;
  if (/^[0-9]$/.test(key)) return `Digit${key}`;
  if (key === " ") return "Space";
  return KEY_CODES[key] !== undefined ? key : "";
}

/** 单字符键的 keyCode：字母/数字按 KeyboardEvent 标准；其余标点不给码位——
 * ASCII 码位会撞 xterm 的功能键映射（'-' 的 45=Insert、'.' 的 46=Delete，
 * 真机实测 '-' 被当 Insert 产出 \x1b[2~）；这些键 keydown 放行，字符由
 * keypress 的 charCode 送达（与浏览器对 keyCode<48 键的处理一致）。 */
function keyCodeFor(key: string): number {
  if (KEY_CODES[key] !== undefined) return KEY_CODES[key];
  if (/^[a-zA-Z0-9]$/.test(key)) return key.toUpperCase().codePointAt(0) ?? 0;
  if (key === " ") return 32;
  return 0;
}

/** 合成一个键：先 keydown（xterm 对单字符可打印键会消费并 preventDefault；
 * 空格与大写字母留给 keypress——Keyboard.ts:357-360、
 * CoreBrowserTerminal.ts:1070-1175）。keydown 未被 preventDefault 且是单
 * 可打印字符时补 keypress（带 charCode），与浏览器原生行为一致。导出供
 * jsdom 真 xterm 用例验证派发协议。 */
export function synthKey(textarea: HTMLTextAreaElement, key: string, mods: ReadonlySet<string>): void {
  // "\r" 作为 key 名在 WebKit 真机上不被 xterm 的 keydown 消费（keyCode 0）、
  // 手动 keypress 的 charCode 覆盖也不生效（真机实测回车丢失）——统一按
  // "Enter" 键名派发（keyCode 13 命中 xterm 的 Enter 处理，与真人按键同参）。
  const name = key === "\r" ? "Enter" : key;
  const keyCode = keyCodeFor(name);
  const init: KeyboardEventInit = {
    key: name,
    code: keyCodeNameFor(name),
    bubbles: true,
    cancelable: true,
    composed: true,
    shiftKey: mods.has("shift"),
    ctrlKey: mods.has("ctrl"),
    metaKey: mods.has("meta"),
    altKey: mods.has("alt"),
  };
  const down = new KeyboardEvent("keydown", init);
  Object.defineProperty(down, "keyCode", { value: keyCode });
  Object.defineProperty(down, "which", { value: keyCode });
  textarea.dispatchEvent(down);
  if (down.defaultPrevented) return;
  if (key.length !== 1 || (key.codePointAt(0) ?? 0) < 0x20) return;
  const press = new KeyboardEvent("keypress", init);
  Object.defineProperty(press, "charCode", { value: key.codePointAt(0) ?? 0 });
  Object.defineProperty(press, "keyCode", { value: keyCode });
  Object.defineProperty(press, "which", { value: keyCode });
  textarea.dispatchEvent(press);
}

// ---------------------------------------------------------------------------
// 执行引擎
// ---------------------------------------------------------------------------

// 目标会话等待窗给足 10 分钟：会话由人手动开（本地终端不持久化、全新数据
// 目录无主机可恢复，见 retry.ts persistOpenTabs），驱动先启动等会话出现。
const TARGET_READY_TIMEOUT_MS = 600000;
const TARGET_POLL_INTERVAL_MS = 200;
// vault 后台初始化等待上限（与 VaultInitGate watchdog 同数量级）。
const VAULT_READY_WAIT_MS = 30000;
// 目标会话就绪后等首个提示符的上限：正常 shell 1 秒内起来；给 30 秒容错慢机
// 与 PTY 偶发卡顿（真机实测见过恢复会话卡 10 秒自愈）。
/** 合法步骤类型（parseScenario 逐字段校验用）。 */
const STEP_TYPES: ReadonlySet<string> = new Set([
  "press",
  "type",
  "wait",
  "waitFor",
  "capture",
  "prediction",
  "paste",
  "focus",
  "openLocal",
  "openSsh",
  "split",
  "aiInsert",
]);
const DEFAULT_WAIT_TIMEOUT_MS = 10000;
const DEFAULT_TYPE_INTERVAL_MS = 50;
const DRIVER_ERROR_BANNER_ID = "ottr-driver-error-banner";
const FIRST_PROMPT_WAIT_MS = 30000;
// openSsh 等 SSH 会话连上的上限（含首连主机密钥问询的自动裁定；若弹出
// 系统钥匙串授权框，连接会一直挂起并以这里超时收场——无人值守按失败停下）。
const SSH_CONNECT_TIMEOUT_MS = 60000;
// 改路由步骤（openSsh/split/focus）返回前等新活动窗格终端装配的上限
// （React 渲染异步，装配完 registerDriverTerminal 才有句柄可路由）。
const HANDLE_READY_TIMEOUT_MS = 10000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 把驱动错误打到界面上（固定定位横幅 + console）：头子要求错配/错误
 * 必须可见，不能只在 console 里。 */
function showDriverError(message: string): void {
  console.error(`[driver] ${message}`);
  if (document.getElementById(DRIVER_ERROR_BANNER_ID)) return;
  const banner = document.createElement("div");
  banner.id = DRIVER_ERROR_BANNER_ID;
  banner.textContent = `[Ottr 测量驱动] ${message}`;
  banner.setAttribute(
    "style",
    "position:fixed;left:12px;right:12px;top:12px;z-index:2147483647;background:#c0392b;color:#fff;padding:10px 14px;border-radius:8px;font:13px/1.5 -apple-system,sans-serif;white-space:pre-wrap",
  );
  document.body.appendChild(banner);
}

/** 解析目标会话 id：tab = paneOf 为空的根会话序，pane = 该页签的叶子序。 */
function resolveTargetSessionId(target: DriverTarget | undefined): string | null {
  const store = useSessionStore.getState();
  const roots = store.sessions.filter((s) => s.paneOf == null);
  const tabSession = roots[target?.tab ?? 0];
  if (!tabSession) return null;
  const tree = store.trees[tabSession.id];
  const paneIds = tree ? leaves(tree) : [tabSession.id];
  return paneIds[target?.pane ?? 0] ?? null;
}

/** 驱动路由：本步骤的按键/等待/抓取落在哪个会话上。 */
interface DriverRoute {
  sessionId: string;
  handle: DriverTermHandle;
  trace: InputTrace | null;
}

/** 活动窗格会话 id：activePane[activeId] ?? activeId（aiTarget 的聚焦解析
 * 同款）。store 是唯一事实源——focus/openSsh/split 走 store 动作后路由
 * 自动跟随，与真人操作语义一致；解析不到不回退（报错优于漂移）。 */
function resolveActivePaneSessionId(): string | null {
  const store = useSessionStore.getState();
  if (store.activeId == null) return null;
  const pane = store.activePane[store.activeId] ?? store.activeId;
  return store.sessions.some((s) => s.id === pane) ? pane : null;
}

/** 解析当前路由：活动窗格的终端句柄与埋点实例。 */
function resolveActiveRoute(): DriverRoute {
  const sessionId = resolveActivePaneSessionId();
  if (!sessionId) throw new Error("找不到活动窗格会话（无打开的页签？）");
  const handle = terminals.get(sessionId);
  if (!handle) throw new Error(`活动窗格（${sessionId}）的终端未装配`);
  return { sessionId, handle, trace: InputTrace.forSession(sessionId) };
}

/** 等 vault 就绪（读 App 挂好的 VaultInitGate phase）：vault 在后台线程初始化、
 * 完成后才 manage VaultState——窗口期内发起的会话连接（local_term_open 等）
 * 都会因 State 不可解析而失败（真机实测：驱动启动太快必撞窗口）。failed 也
 * 放行：后续连接自然失败并被结果 errors 记录，不在这里替错误面做决定。 */
async function awaitVaultReady(timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (useVaultInitGate.getState().phase === "initializing" && Date.now() < deadline) {
    await sleep(TARGET_POLL_INTERVAL_MS);
  }
}

/** 打开本地终端标签（与快捷键 local.terminal 同一入口：开标签 + 回终端面）。
 * 幂等：目标会话已存在则跳过——预执行与步骤重入都不会开出第二个标签。
 * 测量版全新数据目录无会话可恢复（本地终端不持久化），场景要靠这一步自起。 */
function ensureLocalSession(target: DriverTarget | undefined): string {
  if (resolveTargetSessionId(target)) return "目标会话已在，跳过 openLocal";
  useSessionStore.getState().openLocalTab();
  useWorkspaceStore.getState().openMainView("terminal");
  return "已开本地终端标签";
}

/** 等某会话的终端装配完成（registerDriverTerminal）：改路由步骤返回前保证
 * 下一步的路由解析拿得到句柄。 */
async function waitHandleRegistered(sessionId: string, timeoutMs = HANDLE_READY_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!terminals.get(sessionId)) {
    if (Date.now() > deadline) throw new Error(`会话（${sessionId}）的终端 ${timeoutMs}ms 未装配`);
    await sleep(TARGET_POLL_INTERVAL_MS);
  }
}

/** 清掉「下次启动恢复页签」的列表（retry.ts persistOpenTabs 写的键）。带场景
 * 的驱动运行既不恢复别人的页签，也不给下次启动留页签：SSH 场景第二轮起恢复
 * 出的未连接页签会顶掉 openLocal 的目标位（目标会话等首提示符 30 秒失败）、
 * 每轮还会多留一个页签。时机依据：整个启动链（含 restoreTabs）都排在 vault
 * 初始化完成的门卫之后才开始，而驱动不等任何门、读到场景就清——App.tsx 启动
 * effect 里 restoreTabs 在 `await vault.refresh()` + 8 个事件接线 init
 * （allSettled，十几次 IPC 往返）之后才调；驱动读场景是首帧装配 effect 里的
 * 同步 invoke 序列——本函数必然先于 restoreTabs 读键执行。驱动自身崩溃
 * （不经 failFast/finish）时本函数不会跑，下一次带场景启动的这一次清理兜住
 * 上一轮残留。 */
function clearRestoreList(): void {
  try {
    localStorage.removeItem(OPEN_TABS_KEY);
  } catch {
    // localStorage 不可用（无痕/测试环境）：恢复本来就不成立，无需清
  }
}

/** 等某会话的首个提示符（OSC 133 A，since=0）：改路由步骤（openSsh/split）
 * 返回前保证 shell 已就绪，下一步按键不会敲在 shell 起来之前（#66 踩过的坑，
 * 测量数据有效性靠它）。超时由调用方按步骤错误 failFast。 */
async function awaitFirstPrompt(sessionId: string): Promise<void> {
  const trace = InputTrace.forSession(sessionId);
  if (!trace) throw new Error(`会话（${sessionId}）未装配埋点实例，等不到首个提示符`);
  try {
    await waitForTraceEvent(trace, "prompt-start", FIRST_PROMPT_WAIT_MS, 0);
  } catch (e) {
    const host = useSessionStore.getState().sessions.find((s) => s.id === sessionId)?.hostName;
    throw new Error(`等待首个提示符失败（会话 ${sessionId}${host ? `，主机 ${host}` : ""}）：${String(e)}`);
  }
}

/** 等 SSH 会话连上。首连的主机密钥问询由驱动自动裁定接受——自动信任只对
 * 驱动自己打开的连接生效（按会话认：问询归属本会话才裁定）；第二次连接
 * 走 TOFU 已落账不再问询，直接等到 connected（不能因没等到问询报错）。 */
async function waitSessionConnected(sessionId: string): Promise<void> {
  const deadline = Date.now() + SSH_CONNECT_TIMEOUT_MS;
  let lastStatus = "";
  while (Date.now() < deadline) {
    const st = useSessionStore.getState();
    const s = st.sessions.find((x) => x.id === sessionId);
    if (!s) throw new Error(`openSsh 会话已被关闭（${sessionId}）`);
    lastStatus = s.status;
    if (s.status === "connected") return;
    if (s.status === "waiting_host_key" && st.hostKeyAsk?.sessionId === sessionId) {
      // decideHostKey 的出队 set 先于 Rust 调用（同步清问询），200ms 轮询
      // 不会对同一次问询重复裁定——无需防重入。
      await st.decideHostKey(true);
    } else if (s.status === "disconnected" && s.lastError && s.nextRetryAt == null) {
      // 无挂起重连的失败才是最终失败；自动重连还在排程的失败继续等
      throw new Error(`openSsh 连接失败：${s.lastError}`);
    }
    await sleep(TARGET_POLL_INTERVAL_MS);
  }
  throw new Error(`openSsh 连接 ${SSH_CONNECT_TIMEOUT_MS / 1000} 秒未就绪（最后状态：${lastStatus}）`);
}

/** openSsh 步骤：按主机名查夹具 → 强制新开页签并连接（每次新页签，主机条目
 * 不重建）→ 等连接就绪（首连自动信任主机密钥，复连直接就绪）→ 等首个提示
 * 符（shell 未就绪时下一步按键会敲空）。夹具由启动阶段建好，这里只查。 */
async function runOpenHostTab(hostName: string): Promise<string> {
  const host = useVaultStore.getState().hosts.find((x) => x.name === hostName);
  if (!host) throw new Error(`openSsh 找不到主机「${hostName}」（顶层 hosts 未声明或未建立）`);
  const tabId = useSessionStore.getState().openTab(host, { forceNew: true });
  useWorkspaceStore.getState().openMainView("terminal");
  await waitSessionConnected(tabId);
  await waitHandleRegistered(tabId);
  terminals.get(tabId)?.term.focus();
  await awaitFirstPrompt(tabId);
  return `openSsh ${hostName} 已连接（新页签）`;
}

/** split 步骤：走 store.splitPane（新窗格连同一主机并自动聚焦）。splitPane
 * 对上限/过小守卫只弹 toast 不抛错——以活动窗格是否变化判定成败。分屏后
 * 同样等终端装配 + 首个提示符，下一步按键落在就绪的新窗格上。 */
async function runSplit(dir: "row" | "column"): Promise<string> {
  const tabId = useSessionStore.getState().activeId;
  if (!tabId) throw new Error("split 需要已打开的活动页签");
  const before = useSessionStore.getState().activePane[tabId] ?? tabId;
  useSessionStore.getState().splitPane(tabId, dir);
  const after = useSessionStore.getState().activePane[tabId] ?? tabId;
  if (after === before) throw new Error("split 未生效（窗格数上限或窗格过小被拦截）");
  await waitHandleRegistered(after);
  terminals.get(after)?.term.focus();
  await awaitFirstPrompt(after);
  return `split ${dir}（新窗格已聚焦）`;
}

// 每次插入的唯一标识（claim-once 台账防重放），模块级自增。
let aiInsertSeq = 0;

/** aiInsert 步骤：复现 InsertRow「确认后插入」走的那条授权范围通道——
 * captureAiTarget 定格目标 → ai_scope_open 开 scope（登记簿，用完即撤防
 * 上限堆积）→ defaultScopeInserter（与按钮 proceed 同一函数）→ revoke →
 * 定向还焦点（DiagnosePanel 同款）。 */
async function runAiInsert(text: string, sessionId: string, trace: InputTrace | null): Promise<string> {
  const session = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
  if (!session) throw new Error(`aiInsert 找不到活动窗格会话（${sessionId}）`);
  const target = captureAiTarget(session); // 未连接 / ftp/ftps 在此抛错（进结果 errors）
  const requestId = `driver-aiinsert-${++aiInsertSeq}-${Date.now()}`;
  const scope = await aiSessionApi.open(target, "driver", requestId);
  try {
    // 整段 text 作为单块插入（InsertRow「确认后插入」同款一次一块）：
    // actionId = runId:blockIndex，后端 claim-once 防重放——runId 每次自增
    // 唯一，blockIndex 恒 0（驱动不存在「回答里的多块」概念）。
    await defaultScopeInserter({ target, scopeId: scope.scopeId, runId: requestId, blockIndex: 0 }, text);
  } finally {
    await aiSessionApi.revoke(scope.scopeId);
  }
  useTerminalFocus.getState().request(target.paneSessionId);
  // 插入后的即时灰字快照（审计「插入后旧建议还在不在」；即时读，不等回显）。
  const ghost = currentGhostOf(trace);
  return `aiInsert ${text.length} 字符（scope 已撤销；插入后${ghost !== null ? `灰字「${ghost}」` : "无灰字"}）`;
}

/** 主机夹具建立：按 name 幂等，但**同名不同实报错**——已有主机的地址/端口/
 * 用户名与场景不一致时抛错（场景写错主机名比静默连错机器更早暴露）。凭据
 * 按「driver:主机名」查重，重跑不堆同名凭据。密值来自场景文件或 OTTR_DRIVER_
 * 前缀环境变量（Rust 侧 driver_read_secret 读取），结果文件不落密值。 */
async function ensureHostFixtures(hosts: DriverHostFixture[]): Promise<void> {
  for (const h of hosts) {
    const port = h.port ?? 22;
    const existing = useVaultStore.getState().hosts.find((x) => x.name === h.name);
    if (existing) {
      if (existing.address !== h.address || existing.port !== port || existing.username !== h.username) {
        throw new Error(
          `主机「${h.name}」已存在但与场景不一致（已有 ${existing.address}:${existing.port} ` +
            `${existing.username ?? ""}，场景 ${h.address}:${port} ${h.username}）`,
        );
      }
      continue;
    }
    let credentialId: number | null = null;
    if (h.credential) {
      const credName = `driver:${h.name}`;
      const existingCred = useVaultStore.getState().credentials.find((x) => x.name === credName);
      if (existingCred) {
        credentialId = existingCred.id;
      } else {
        const secret =
          h.credential.secret ??
          (h.credential.envVar
            ? await invoke<string>("driver_read_secret", { name: h.credential.envVar })
            : null);
        if (!secret) throw new Error(`主机「${h.name}」的凭据密值为空（secret/envVar 二选一）`);
        const cred = await useVaultStore.getState().createCredential({
          kind: "password",
          name: credName,
          secret,
          key_pub: null,
          passphrase: null,
          totp_secret: null,
        });
        credentialId = cred.id;
      }
    }
    await useVaultStore.getState().createHost({
      name: h.name,
      group_id: null,
      tags: [],
      address: h.address,
      port,
      username: h.username,
      protocol: "ssh",
      credential_id: credentialId,
      jump_chain_id: null,
      encoding_override: null,
      theme_override: null,
      monitor_enabled: false,
      is_production: false,
      notes: null,
    });
  }
}

/** 合并所有路由到过的会话的逐键与抓取记录（sessionId 标注归属，按时间排序）。
 * 主会话没有埋点实例时返回 null（保持「未就绪 = null」语义）。 */
function collectSessionTraceData(
  touched: ReadonlySet<string>,
  mainSessionId: string,
  mainTrace: InputTrace | null,
): {
  keystrokes: Array<KeystrokeRecord & { sessionId: string }> | null;
  captures: Array<CaptureRecord & { sessionId: string }> | null;
} {
  if (!mainTrace) return { keystrokes: null, captures: null };
  const keystrokes: Array<KeystrokeRecord & { sessionId: string }> = [];
  const captures: Array<CaptureRecord & { sessionId: string }> = [];
  for (const id of touched) {
    const t = id === mainSessionId ? mainTrace : InputTrace.forSession(id);
    const snap = t?.export();
    if (!snap) continue;
    for (const k of snap.keystrokes) keystrokes.push({ ...k, sessionId: id });
    for (const c of snap.captures) captures.push({ ...c, sessionId: id });
  }
  keystrokes.sort((a, b) => a.t0 - b.t0);
  captures.sort((a, b) => a.at - b.at);
  return { keystrokes, captures };
}

/** 等待埋点事件：只认 sinceMs 时刻之后新发生的一次。waitFor 的 since 是
 * 上一步（触发它的步骤）开始时刻——事件日志带时间戳，按时间过滤就没有
 * 挂监听与记基线的竞态：type 回车后 shell 响应快于步骤间隙（intervalMs
 * 余留 + 落盘）时，事件先于 waitFor 挂上监听就已发生，基线对比会错过
 * （真机实证：两命令场景 waitFor 超时），按日志时间判定不漏。订阅前已
 * 发生的查日志，订阅后发生的由事件流收。 */
export async function waitForTraceEvent(
  trace: InputTrace,
  event: DriverWaitEvent,
  timeoutMs: number,
  sinceMs = 0,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let off: () => void;
    let timer: ReturnType<typeof setInterval>;
    const finish = (outcome: () => void): void => {
      if (settled) return;
      settled = true;
      off();
      clearInterval(timer);
      outcome();
    };
    off = trace.onEvent(() => {
      if (!trace.hasEventSince(event, sinceMs)) return;
      finish(resolve);
    });
    if (trace.hasEventSince(event, sinceMs)) return finish(resolve);
    timer = setInterval(() => {
      if (Date.now() > deadline) {
        finish(() => reject(new Error(`waitFor ${event} 超时（${timeoutMs}ms）`)));
        return;
      }
      if (trace.hasEventSince(event, sinceMs)) finish(resolve);
    }, TARGET_POLL_INTERVAL_MS);
  });
}

/** 切换预测开关：走右键菜单「输入补全建议」同一写入口（saveTerminalSettings）。 */
function setPredictionEnabled(trace: InputTrace | null, value: PredictionToggle): boolean {
  const current = loadTerminalSettings().completionEnabled;
  const next = value === "toggle" ? !current : value === "on";
  saveTerminalSettings({ ...loadTerminalSettings(), completionEnabled: next });
  trace?.notePredictionChanged(next);
  return next;
}

/** 执行单个步骤；返回步骤说明（进结果 steps）。waitSinceMs 是 waitFor 的
 * 判定起点（上一步开始时刻，见 waitForTraceEvent）。ctx 是本步的路由
 * （活动窗格的句柄/埋点/会话 id，runScenario 每步前解析）。 */
async function runStep(
  step: DriverStep,
  ctx: { trace: InputTrace | null; handle: DriverTermHandle; target: DriverTarget | undefined; sessionId: string },
  waitSinceMs = 0,
): Promise<string> {
  switch (step.type) {
    case "press": {
      const textarea = ctx.handle.term.textarea;
      if (!textarea) throw new Error("term.textarea 不可用，无法派发合成按键");
      synthKey(textarea, step.key, new Set(step.mods ?? []));
      return `press ${step.key}`;
    }
    case "type": {
      const textarea = ctx.handle.term.textarea;
      if (!textarea) throw new Error("term.textarea 不可用，无法派发合成按键");
      const interval = step.intervalMs ?? DEFAULT_TYPE_INTERVAL_MS;
      // 定时器节奏派发（不在动画帧回调里：见模块注释纪律）。
      for (const ch of step.text) {
        synthKey(textarea, ch, new Set());
        if (interval > 0) await sleep(interval);
      }
      return `type "${step.text}" (${interval}ms/键)`;
    }
    case "wait":
      await sleep(step.ms);
      return `wait ${step.ms}ms`;
    case "waitFor":
      if (!ctx.trace) throw new Error("waitFor 需要埋点实例（目标会话未装配）");
      await waitForTraceEvent(ctx.trace, step.event, step.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS, waitSinceMs);
      return `waitFor ${step.event}`;
    case "capture": {
      if (!ctx.trace) throw new Error("capture 需要埋点实例（目标会话未装配）");
      const snap = ctx.trace.snapshotTail();
      ctx.trace.captures.push({
        at: performance.now(),
        label: step.label ?? `capture-${ctx.trace.captures.length + 1}`,
        lines: snap.lines,
        ghost: null, // ghost 由驱动层补（见 runScenario 里的包装）
      });
      return `capture "${step.label ?? ""}"`;
    }
    case "prediction": {
      const next = setPredictionEnabled(ctx.trace, step.value);
      return `prediction -> ${next ? "on" : "off"}`;
    }
    case "openLocal":
      return ensureLocalSession(ctx.target);
    case "openSsh":
      return runOpenHostTab(step.host);
    case "split":
      return runSplit(step.dir);
    case "aiInsert":
      return runAiInsert(step.text, ctx.sessionId, ctx.trace);
    case "paste": {
      ctx.handle.term.paste(step.text);
      return `paste ${step.text.length} 字符`;
    }
    case "focus": {
      const store = useSessionStore.getState();
      const roots = store.sessions.filter((s) => s.paneOf == null);
      const tabSession = roots[step.tab ?? 0];
      if (!tabSession) throw new Error(`focus 目标页签不存在（tab=${step.tab ?? 0}）`);
      const tree = store.trees[tabSession.id];
      const paneIds = tree ? leaves(tree) : [tabSession.id];
      const paneId = paneIds[step.pane ?? 0];
      if (!paneId) throw new Error(`focus 目标窗格不存在（pane=${step.pane ?? 0}）`);
      // 活动窗格是路由事实源：切窗格同时激活标签（真人点选语义），否则按键
      // 路由切了、画面停在别的页签。先激活再等装配（目标窗格可能因标签未
      // 激活而未挂载，等要先有激活才有着落），把输入框焦点带过去。
      store.setActive(tabSession.id);
      store.setActivePane(tabSession.id, paneId);
      await waitHandleRegistered(paneId);
      terminals.get(paneId)?.term.focus();
      return `focus tab=${step.tab ?? 0} pane=${step.pane ?? 0}`;
    }
  }
}

/** 启动驱动：握手 → 读场景 →（未配置则静默结束）→ 等会话 → 执行 → 落盘 → 退出。 */
export async function bootDriver(): Promise<void> {
  let envInfo: DriverEnvInfo;
  try {
    envInfo = await invoke<DriverEnvInfo>("driver_startup_check");
  } catch (e) {
    // 前端开关开着但 Rust 没编译驱动（构建命令少开一端）：没有结果文件
    // 可写，界面上说清楚。
    showDriverError(
      `Rust 侧驱动不可达（${String(e)}）。前端开关已开但 Rust 未编译 input-trace-driver feature——测量构建必须同时带 desktop/tauri.measurement.conf.json 覆盖与 --features input-trace-driver。`,
    );
    return;
  }

  const finishAt = () => new Date().toISOString();
  const makeResult = (): DriverResult => ({
    marker: INPUT_TRACE_DRIVER_MARKER,
    version: 1,
    scenarioPath: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    env: {
      identifier: envInfo.identifier,
      dataDir: envInfo.dataDir,
      keychainService: envInfo.keychainService,
      cols: null,
      rows: null,
      devicePixelRatio: window.devicePixelRatio,
      sessionStatus: null,
      sessionError: null,
    },
    predictionEnabled: loadTerminalSettings().completionEnabled,
    steps: [],
    errors: [],
    milestones: null,
    keystrokes: null,
    renders: null,
    decorationFrames: null,
    captures: null,
    summary: null,
    metricsSessionId: null,
  });

  // 带场景的驱动运行才清恢复列表（读场景成功后置位；没配场景的启动保持原样）。
  let scenarioActive = false;
  const clearRestoreListIfActive = (): void => {
    if (scenarioActive) clearRestoreList();
  };

  const writeResult = async (result: DriverResult): Promise<void> => {
    await invoke("driver_write_result", { json: JSON.stringify(result, null, 2) });
  };
  const failFast = async (result: DriverResult, message: string): Promise<void> => {
    result.errors.push(message);
    result.finishedAt = finishAt();
    try {
      await writeResult(result);
    } catch (writeError) {
      showDriverError(`结果写不出去（${String(writeError)}）：${message}`);
      return;
    }
    showDriverError(message);
    clearRestoreListIfActive();
    await invoke("driver_finish", { code: 1 });
  };

  let scenarioPayload: { path: string | null; content: string | null };
  try {
    scenarioPayload = await invoke("driver_read_scenario");
  } catch (e) {
    // 环境变量设了但文件读不到：绝不静默——写错误结果后退出。
    await failFast(makeResult(), `读取场景失败：${String(e)}`);
    return;
  }
  if (scenarioPayload.content === null || scenarioPayload.path === null) return; // 环境变量未设：驱动不启动，应用照常可用

  const result = makeResult();
  result.scenarioPath = scenarioPayload.path;
  let scenario: DriverScenario;
  try {
    scenario = parseScenario(scenarioPayload.content);
  } catch (e) {
    await failFast(result, `场景文件解析失败：${String(e)}`);
    return;
  }
  // 带场景的驱动运行开始：不给下次启动留/还页签（见 clearRestoreList 依据）。
  scenarioActive = true;
  clearRestoreList();

  let targetId: string;
  let handle: DriverTermHandle | undefined;
  try {
    // 夹具先行：场景声明了主机就在跑步骤前建好（幂等；openSsh 只查不建）。
    // 同样要等 vault 就绪（hosts_create 走 vault API，撞 manage 窗口会失败）。
    if (scenario.hosts && scenario.hosts.length > 0) {
      await awaitVaultReady(VAULT_READY_WAIT_MS);
      await ensureHostFixtures(scenario.hosts);
    }
    // openLocal 要先于等待生效（等待本身依赖它）：场景声明了就先等 vault
    // 就绪（否则首连撞 manage 窗口）再开本地终端（幂等），然后进入轮询。
    if (scenario.steps.some((s) => s.type === "openLocal")) {
      await awaitVaultReady(VAULT_READY_WAIT_MS);
      ensureLocalSession(scenario.target);
    }
    targetId = await awaitTargetSessionId(scenario.target);
    // 路由以 store 活动窗格为唯一事实源：把场景 target 对齐成活动窗格，
    // 后续步骤（focus/openSsh/split）改 store 后自动跟随。
    const aligned = useSessionStore.getState().sessions.find((s) => s.id === targetId);
    const rootTab = aligned?.paneOf ?? targetId;
    useSessionStore.getState().setActive(rootTab);
    useSessionStore.getState().setActivePane(rootTab, targetId);
    handle = terminals.get(targetId);
    if (!handle) throw new Error(`目标会话的终端未注册（${targetId}）`);
    // 输入框焦点尽量为真（enabled() 的焦点条件；测量构建另有跳过，见 #68）。
    handle.term.focus();
  } catch (e) {
    await failFast(result, `${String(e)}`);
    return;
  }
  const trace = InputTrace.forSession(targetId);
  if (!trace) {
    await failFast(result, `目标会话（${targetId}）未装配埋点实例`);
    return;
  }
  // 顶层统计（summary/milestones/renders/decorationFrames/env 会话字段/
  // cols/rows）跟随路由：取最后一个执行步骤所在的会话——SSH 场景打字发生在
  // openSsh 的页签上，target 只是起点；没有改路由步骤时 = target（逐字段
  // 与旧口径相同）。keystrokes/captures 的多会话合并不受此影响。
  let metricsSessionId = targetId;
  let metricsTrace: InputTrace | null = trace;
  result.metricsSessionId = targetId;
  result.env.cols = handle.term.cols;
  result.env.rows = handle.term.rows;
  const noteSessionState = (): void => {
    const s = useSessionStore.getState().sessions.find((x) => x.id === metricsSessionId);
    result.env.sessionStatus = s?.status ?? null;
    result.env.sessionError = s?.lastError ?? null;
  };
  noteSessionState();

  // 目标会话就绪后、跑第一步前先等首个提示符（OSC 133 A）：PTY 卡住时首条
  // 命令会敲在 shell 起来之前、堆积到恢复才一起执行（真机实测：卡 10 秒）。
  // since=0：恢复会话启动时已发过的初始提示符也算数。
  try {
    await waitForTraceEvent(trace, "prompt-start", FIRST_PROMPT_WAIT_MS, 0);
  } catch (e) {
    await failFast(result, `等待目标会话首个提示符失败（shell 未就绪？）：${String(e)}`);
    return;
  }

  let predictionNow = loadTerminalSettings().completionEnabled;
  // 路由到过的会话（含主会话）：多会话场景的结果合并范围。
  const touched = new Set<string>([targetId]);
  try {
    let prevStepStartedAt = 0;
    for (let i = 0; i < scenario.steps.length; i++) {
      const step = scenario.steps[i];
      // 每步前重新解析路由（store 活动窗格 = 事实源）：focus/openSsh/split
      // 改 store 后下一步自动落到新窗格；逐键/抓取归属随路由走。顶层统计
      // 同步切到本步的路由会话。
      const route = resolveActiveRoute();
      touched.add(route.sessionId);
      metricsSessionId = route.sessionId;
      metricsTrace = route.trace;
      result.metricsSessionId = route.sessionId;
      result.env.cols = route.handle.term.cols;
      result.env.rows = route.handle.term.rows;
      const ctx = { trace: route.trace, handle: route.handle, target: scenario.target, sessionId: route.sessionId };
      const stepStartedAt = performance.now();
      // waitFor 只认「上一步开始之后」新发生的一次：上一步开始时刻做判定
      // 起点，事件日志按时间过滤（步骤间隙不会错过已触发的事件）。
      const note = await runStep(step, ctx, prevStepStartedAt);
      const record: (typeof result.steps)[number] = {
        index: i,
        type: step.type,
        ok: true,
        note,
        startedAt: stepStartedAt,
      };
      if (step.type === "waitFor") {
        record.resolvedAt = performance.now();
        const m = route.trace?.export().milestones ?? null;
        if (m) record.milestonesAtResolve = { a1: m.a1, c1: m.c1, d1: m.d1 };
      }
      // capture 步骤的 ghost 文本驱动层现取（灰字内容在 trace 代理里）。
      if (step.type === "capture") {
        const cap = route.trace?.captures[route.trace.captures.length - 1];
        if (cap) cap.ghost = currentGhostOf(route.trace);
      }
      result.steps.push(record);
      predictionNow = loadTerminalSettings().completionEnabled;
      result.predictionEnabled = predictionNow;
      noteSessionState();
      const snap = metricsTrace?.export();
      const merged = collectSessionTraceData(touched, targetId, trace);
      result.milestones = snap?.milestones ?? null;
      result.keystrokes = merged.keystrokes;
      result.renders = snap?.renders ?? null;
      result.decorationFrames = snap?.decorationFrames ?? null;
      result.captures = merged.captures;
      result.summary = snap ? summarizeKeystrokeLatencies(snap.keystrokes) : null;
      // 每步之后落一次盘（异常退出保留到最后一次落盘）。
      await writeResult(result);
      prevStepStartedAt = stepStartedAt;
    }
  } catch (e) {
    // 步骤错误统一经 failFast 记录（里面 push errors）——这里不再重复 push，
    // 否则结果 JSON 里同一条错误出现两次（真机实测发现）。
    result.predictionEnabled = predictionNow;
    const snap = metricsTrace?.export();
    const merged = collectSessionTraceData(touched, targetId, trace);
    result.milestones = snap?.milestones ?? null;
    result.keystrokes = merged.keystrokes;
    result.renders = snap?.renders ?? null;
    result.decorationFrames = snap?.decorationFrames ?? null;
    result.captures = merged.captures;
    result.summary = snap ? summarizeKeystrokeLatencies(snap.keystrokes) : null;
    await failFast(result, `步骤执行失败：${String(e)}`);
    return;
  }

  result.finishedAt = finishAt();
  await writeResult(result);
  // 正常收尾也清恢复列表：openTab 写进去的 SSH 页签不留到下次启动。
  clearRestoreListIfActive();
  // 无人值守脚本按进程退出码判断成败：errors 非空 = 非零退出。
  await invoke("driver_finish", { code: result.errors.length > 0 ? 1 : 0 });
}

/** 等目标会话 id 可解析（会话列表是异步建立的）。 */
async function awaitTargetSessionId(target: DriverTarget | undefined): Promise<string> {
  const deadline = Date.now() + TARGET_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const id = resolveTargetSessionId(target);
    // 会话存在且终端已装配（registerDriverTerminal）才返回——openLocal 后
    // React 渲染是异步的，只查 sessions 会撞上未注册窗口。
    if (id && terminals.get(id)) return id;
    await sleep(TARGET_POLL_INTERVAL_MS);
  }
  throw new Error("目标会话 10 分钟内未出现：测量场景要求先有打开的会话");
}

/** 场景解析：JSON + 形状校验（未知步骤类型直接报错，绝不解释任意代码）。
 * 导出供用例验证解析面。 */
export function parseScenario(raw: string): DriverScenario {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null) throw new Error("场景顶层必须是对象");
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 1) throw new Error(`场景 version 必须是 1（当前 ${String(obj.version)}）`);
  if (!Array.isArray(obj.steps)) throw new Error("场景缺少 steps 数组");
  for (const step of obj.steps) {
    if (typeof step !== "object" || step === null) throw new Error("步骤必须是对象");
    validateStep(step as Record<string, unknown>);
  }
  validateHostFixtures(obj);
  return parsed as DriverScenario;
}

/** 单步字段校验：缺必填字段 / 类型不对一律报错（写结果文件后退出）。
 * 静默的无效步骤比失败更糟——press 缺 key 会在终端上毫无痕迹地少一个键。 */
function validateStep(step: Record<string, unknown>): void {
  const type = step.type;
  if (typeof type !== "string" || !STEP_TYPES.has(type)) {
    throw new Error(`未知步骤类型：${String(type)}`);
  }
  const optNum = (name: string): void => {
    const v = step[name];
    if (v !== undefined && (typeof v !== "number" || !Number.isFinite(v))) {
      throw new Error(`${type} 步骤的 ${name} 必须是数字（当前 ${String(v)}）`);
    }
  };
  const optStr = (name: string): void => {
    const v = step[name];
    if (v !== undefined && typeof v !== "string") {
      throw new Error(`${type} 步骤的 ${name} 必须是字符串（当前 ${String(v)}）`);
    }
  };
  const reqStr = (name: string): void => {
    if (typeof step[name] !== "string") {
      throw new Error(`${type} 步骤缺必填字段 ${name}（须为字符串）`);
    }
  };
  const reqNum = (name: string): void => {
    if (typeof step[name] !== "number" || !Number.isFinite(step[name])) {
      throw new Error(`${type} 步骤缺必填字段 ${name}（须为数字）`);
    }
  };
  switch (type) {
    case "press":
      reqStr("key");
      break;
    case "type":
    case "paste":
      reqStr("text");
      optNum("intervalMs");
      break;
    case "wait":
      reqNum("ms");
      break;
    case "waitFor":
      reqStr("event");
      if (typeof step.event === "string" && !["prompt-start", "command-done", "echo-parsed"].includes(step.event)) {
        throw new Error(`waitFor 的 event 必须是 prompt-start/command-done/echo-parsed（当前 ${String(step.event)}）`);
      }
      optNum("timeoutMs");
      break;
    case "capture":
      optStr("label");
      break;
    case "prediction":
      reqStr("value");
      if (typeof step.value === "string" && !["on", "off", "toggle"].includes(step.value)) {
        throw new Error(`prediction 的 value 必须是 on/off/toggle（当前 ${String(step.value)}）`);
      }
      break;
    case "focus":
      optNum("tab");
      optNum("pane");
      break;
    case "openLocal":
      break;
    case "openSsh":
      reqStr("host");
      break;
    case "split":
      reqStr("dir");
      if (typeof step.dir === "string" && step.dir !== "row" && step.dir !== "column") {
        throw new Error(`split 的 dir 必须是 row/column（当前 ${String(step.dir)}）`);
      }
      break;
    case "aiInsert":
      reqStr("text");
      break;
  }
}

/** 主机夹具校验：条目形状、凭据密值二选一、kind 限定。写错夹具比写错步骤
 * 更隐蔽（失败发生在连接时），解析期就拦下。 */
function validateHostFixtures(obj: Record<string, unknown>): void {
  if (obj.hosts === undefined) return;
  if (!Array.isArray(obj.hosts)) throw new Error("场景 hosts 必须是数组");
  for (const item of obj.hosts) {
    if (typeof item !== "object" || item === null) throw new Error("hosts 条目必须是对象");
    const h = item as Record<string, unknown>;
    const name = typeof h.name === "string" ? h.name : "";
    if (!name) throw new Error("hosts 条目缺 name（字符串）");
    if (typeof h.address !== "string" || h.address === "") {
      throw new Error(`主机「${name}」缺 address（字符串）`);
    }
    if (h.port !== undefined && (typeof h.port !== "number" || !Number.isFinite(h.port))) {
      throw new Error(`主机「${name}」的 port 必须是数字（当前 ${String(h.port)}）`);
    }
    if (typeof h.port === "number" && (!Number.isInteger(h.port) || h.port < 1 || h.port > 65535)) {
      throw new Error(`主机「${name}」的 port 必须是 1-65535 的整数（当前 ${String(h.port)}）`);
    }
    if (typeof h.username !== "string" || h.username === "") {
      throw new Error(`主机「${name}」缺 username（字符串）`);
    }
    if (h.credential === undefined) continue;
    if (typeof h.credential !== "object" || h.credential === null) {
      throw new Error(`主机「${name}」的 credential 必须是对象`);
    }
    const c = h.credential as Record<string, unknown>;
    if (c.kind !== "password") {
      throw new Error(`主机「${name}」的凭据 kind 只支持 password（当前 ${String(c.kind)}）`);
    }
    if ((c.secret == null) === (c.envVar == null)) {
      throw new Error(`主机「${name}」的凭据密值 secret/envVar 必须二选一`);
    }
  }
}

/** 当前灰字文本（代理抓到的活跃装饰内容）。 */
function currentGhostOf(trace: InputTrace | null): string | null {
  return trace?.currentGhostText() ?? null;
}
