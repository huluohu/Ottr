// SessionStore（Task 7，A6）：多标签会话管理的全局状态机。
//
// 状态机（每会话独立）：
//   disconnected ──connect()──▶ connecting ──attach 成功──▶ connected
//        ▲                          │                          │
//        │        attach 失败（host key 拒绝）→ disconnected    │ 连接丢失
//        │                          │（首次连接失败不自动重连）  ▼
//        │                          ▼                reconnecting ──退避到期──▶ connecting
//        └────── 达到重连上限 ── reconnecting（ottr://session-closed）   ▲
//                                   │ ottr://host-key-ask            │ attach 成功
//                                   ▼                                │
//                            waiting_host_key ──decideHostKey(true)──┘
//   手动断开（disconnect/closeTab）→ cancelled，任何挂起重连/在途 attach 作废
//   （generation 计数守卫，迟到的 attach 成功不覆盖手动态）。
//
// 重连策略（简报定值）：指数退避 1/2/4/8/16s、30s 封顶，最多 5 次
// （可配 settings，暂 localStorage——vault settings 表迁移点，见 SETTINGS_KEY 注释）；
// keepalive 60s 在 Rust 传输层（russh keepalive_interval，不进数据流），
// 前端只消费 `ottr://session-closed` 事件驱动重连。
//
// BL-501 防线（T0，2026-10-01）：①openTab/splitPane 的新会话 connect 经
// deferConnect 投递宏任务——同步上下文里 invoke attach 的响应会被 WKWebView
// IPC 静默丢失（实证见 deferConnect 注释）；②attach 看门狗 100s 兜底复位
// （Rust 侧限时上限 ≈95s 之后），杜绝「永久正在连接」；③onData sink 每次
// 现查（同步 connect 时 Terminal 尚未挂载，闭包捕获恒 undefined）。
//
// 凭据纪律：前端只持有 host_id；attach_host_session 在 Rust 侧解析/解密凭据，
// 本 store 永不接触明文。会话恢复（open_host_ids localStorage）只还原标签、
// 不自动连接（安全考虑：无人值守窗口重开不应悄悄发起 SSH 连接）。
import { create } from "zustand";
import { Channel, invoke } from "@tauri-apps/api/core";
import type { Host } from "../vault/api";
import {
  closeLeaf,
  layout,
  leaf,
  leaves,
  splitLeaf,
  setRatioAt,
  MAX_PANES,
  MIN_PANE_PX,
  SPLIT_GAP,
  type PaneTree,
  type Rect,
} from "../terminal/split";
import { showToast } from "../ui/toastStore";
import { noteExternalInput } from "../terminal/externalInput";
// 以下四个模块自本文件拆出（2026-10-08 遗留项②，公共 API 经 export * 原样）：
// types（状态机类型）/ encoding（编码纯函数）/ retry（退避与本地设置）/
// terminal（终端 sink 注册表 + 收尾钩子）。store 动作面共享同一 set()，
// 保留单文件（评审裁定：zustand slice 拆动作的回归风险 > 收益）。
import {
  type EncodingHintPayload,
  type SessionEncoding,
  parseSessionEncoding,
  persistDismissedEncodingHosts,
} from "./encoding";
import {
  DEFAULT_MAX_RECONNECT_ATTEMPTS,
  type SessionSettings,
  loadOpenTabIds,
  loadSettings,
  persistOpenTabs,
  reconnectDelayMs,
} from "./retry";
import {
  HOST_KEY_TIMEOUT_MARKER,
  PROMPT_TIMEOUT_MARKER,
  emitSessionEnded,
  isHostKeyRejection,
  isHostKeyTimeout,
  isPromptTimeout,
  sinks,
  toBytes,
  unregisterSink,
} from "./terminal";
import {
  type HostKeyAsk,
  type HostKeyAskPayload,
  type HostKeyTimeoutPayload,
  type PromptAsk,
  type PromptAskPayload,
  type PromptTimeoutPayload,
  type Session,
} from "./types";
import { loadDismissedEncodingHosts } from "./encoding";
import type { SessionClosedPayload } from "./types";
import { currentEpoch } from "./aiTarget";
import { useModalStore } from "../ui/modalStore";
import i18n from "../i18n";

export * from "./types";
export * from "./encoding";
export * from "./retry";
export * from "./terminal";
// AI 终端目标（Ask Ottr Task 2）：纯函数域（resolve/capture/live + 类型），
// 随本文件的聚合出口原样暴露（本文件 = session 域公共 API 路径的惯例）。
export * from "./aiTarget";

// --- AI 会话生命周期订阅（Ask Ottr Task 2） ----------------------------------
// setSessionEndHook 同款模块级单槽钩子（App 挂载时注入，store 不反向依赖
// ai/* —— 依赖方向：ai 消费 session）。与纪要钩子的分工：emitSessionEnded
// 只在「会话终态」派发（closeTab / disconnect / 重连耗尽，驱动纪要生成）；
// 本钩子覆盖 **AI 目标失效面**——分屏子 pane 关闭也算（pane 不生成纪要，但
// AI 必须就地清理它的目标/运行），另有 shell_exit 与重连成功（连接代数变化）。
// 消费方拿到事件后应以 captureAiTarget 重校（事件里的 session 是快照）。

export type SessionLifecycleType = "closed" | "disconnected" | "reconnected";

export interface SessionLifecycleEvent {
  type: SessionLifecycleType;
  /** 事件发生时的会话快照（closed = 从状态移除前的最后状态）。 */
  session: Session;
}

let sessionLifecycleHook: ((e: SessionLifecycleEvent) => void) | null = null;

/** 注入/摘除 AI 生命周期订阅（null = 摘除）。单槽，后注入覆盖前者。 */
export function setSessionLifecycleHook(
  fn: ((e: SessionLifecycleEvent) => void) | null,
): void {
  sessionLifecycleHook = fn;
}

/** 生命周期派发（同步返回；钩子自身负责 fire-and-forget 与静默，异常不反噬）。 */
function emitSessionLifecycle(type: SessionLifecycleType, session: Session): void {
  const hook = sessionLifecycleHook;
  if (!hook) return;
  try {
    hook({ type, session });
  } catch (e) {
    console.warn("[session] lifecycle hook failed:", e);
  }
}

// --- store ------------------------------------------------------------------

let seq = 0;
function newSessionId(): string {
  return `tab-${Date.now().toString(36)}-${(seq++).toString(36)}`;
}

interface SessionStore {
  sessions: Session[];
  activeId: string | null;
  hostKeyAsk: HostKeyAsk | null;
  /**
   * 等待展示的 host-key 问询队列（2026-11-11 审计，promptAskQueue 同款）。
   *
   * 弹窗是**模态唯一槽**（一次只能显示一个），但 TOFU 问询可能**并发**：
   * 两个标签同时首连陌生主机 / 跳板链逐跳问询叠加。原先 `hostKeyAsk` 单槽
   * 直接被后来的问询覆盖，第一条问询的 UI 永久消失——其会话卡在
   * waiting_host_key 直到 Rust 侧 60s 超时按拒绝收尾；changed（指纹漂移）
   * 形态下用户看不到确认框即被静默自动拒。
   *
   * 队列 + 逐个弹出：并发问询不互相顶掉，每条问询的超时都能归到自己的会话。
   */
  hostKeyAskQueue: HostKeyAsk[];
  /** 挂起中的 keyboard-interactive 问询（TOTP/2FA 交互登录，2026-11-02 批次二）。 */
  promptAsk: PromptAsk | null;
  /**
   * 等待展示的交互式认证问询队列（2026-11-02 审计）。
   *
   * 弹窗是**模态唯一槽**（一次只能显示一个），但问询可能**并发**（同一主机
   * 开两个标签 / 分屏 pane 与根标签同主机 → 两个会话各自进入认证）。原先
   * `promptAsk` 单槽直接被后来的问询覆盖，前一个 ask_id 从前端消失 →
   * 它的超时事件找不到归属 → 「未作答」这个真因丢失，用户只看到无信息量的
   * 「认证被服务端拒绝」。
   *
   * 队列 + 逐个弹出：并发问询不会互相顶掉，每个问询的超时都能归到自己的会话。
   */
  promptAskQueue: PromptAsk[];
  settings: SessionSettings;
  /** 分屏 pane 树（Task 8）：键 = 标签根会话 id；树叶 id = 会话 id。 */
  trees: Record<string, PaneTree>;
  /** 标签画布像素尺寸（分屏最小尺寸预判输入）。 */
  paneBounds: Record<string, Rect>;
  /** 各标签的聚焦 pane（键 = 标签根 id；分屏/搜索/右键菜单的目标）。 */
  activePane: Record<string, string>;
  /** 搜索栏打开时目标会话 id（null = 关闭；右键菜单「搜索」/⌘F 置位）。 */
  searchSessionId: string | null;

  /** 打开并连接主机会话，返回标签 id。默认复用同主机标签，forceNew 每次新建。 */
  openTab: (
    host: Host,
    opts?: { autoConnect?: boolean; restored?: boolean; forceNew?: boolean },
  ) => string;
  /** 本地终端（2026-10-20）：开一个连**本机** shell 的标签（可多开——每个
   * 标签独立 PTY 会话；无主机绑定，hostId = -1 哨兵）。返回标签 id。 */
  openLocalTab: () => string;
  /** 页签改名（2026-10-20）：空串 = 恢复默认名；会话级不持久化。 */
  renameTab: (id: string, title: string) => void;
  /** 关标签 = drop_session（主动断开不重连）；分屏 pane 一并收尾。 */
  closeTab: (id: string) => void;
  /** 激活标签（不触发连接）。 */
  setActive: (id: string) => void;
  /** 手动断开（保留标签，状态回 disconnected）。 */
  disconnect: (id: string) => void;
  /** 连接（connect 首连与重连共用；失败按错误类别分派）。 */
  connect: (id: string) => Promise<void>;
  /** 安排第 attempt 次自动重连（指数退避；超上限转 disconnected）。 */
  scheduleReconnect: (id: string) => void;
  /** 用户显式要求继续重连（2026-10-29 用户需求：光标在终端内按回车）：重置
   *  自动重连计数并重走一遍退避链。 */
  reconnectNow: (id: string) => void;
  /** ottr://host-key-ask 事件入口：置 waiting_host_key + 弹窗态（并发排队）。 */
  onHostKeyAsk: (payload: HostKeyAskPayload) => void;
  /** keyboard-interactive 问询入口（Rust 事件 → 弹窗 + 在途 connect 挂起）。 */
  onPromptAsk: (payload: PromptAskPayload) => void;
  /** 提交一组答案（条数须等于提问数）；空数组 = 放弃（Rust 侧按空答案 = 拒绝）。 */
  answerPrompt: (answers: string[]) => Promise<void>;
  /** ottr://kbd-interactive-timeout 事件入口：问询超时未作答 → 关窗 + 记真因。 */
  onPromptTimeout: (payload: PromptTimeoutPayload) => void;
  /** 确认框裁定：accept=true 放行在途 attach；false = 主动断开（Rust 侧已拒）。 */
  decideHostKey: (accept: boolean) => Promise<void>;
  /** ottr://host-key-timeout 事件入口：确认框超时未裁定 → 关窗 + 记真因。 */
  onHostKeyTimeout: (payload: HostKeyTimeoutPayload) => void;
  /** ottr://session-closed 事件入口：仅对 connected 会话触发重连（cancelled 忽略）。 */
  onSessionClosed: (payload: SessionClosedPayload) => void;
  /** 启动恢复：按 open_host_ids 还原标签（不自动连接——安全考虑，见文件头）。 */
  restoreTabs: (hosts: Host[]) => number;
  loadSettings: () => void;

  // --- 分屏（Task 8） -------------------------------------------------------
  /** 在标签的聚焦 pane 处分裂（dir 透传 split.ts），新 pane 连同一主机并聚焦。 */
  /** 画布尺寸回写（TerminalArea 布局面；分屏最小尺寸预判的输入）。 */
  setPaneBounds: (tabId: string, rect: Rect) => void;
  splitPane: (tabId: string, dir: "row" | "column") => void;
  /** 关闭单个 pane（根 pane = 关标签）；兄弟子树提升，聚焦移交给存活 pane。 */
  closePane: (sessionId: string) => void;
  /** 点击/键盘聚焦某 pane（分屏与搜索的目标）。 */
  setActivePane: (tabId: string, sessionId: string) => void;
  /** 拖拽分隔条：path 定位 split 节点（split.ts dividers 的 path 语义）。 */
  setPaneRatio: (tabId: string, path: readonly number[], ratio: number) => void;
  /** 打开搜索栏并定位到会话（null = 关闭）。 */
  openSearch: (sessionId: string | null) => void;
  /** ⌘R 历史面板插入（Task 15）：命令文本写入当前聚焦 pane 的 PTY——
   * write_session 不带回车（T13 惯例：落进输入行由用户确认执行）。
   * 无活动会话/未连接时静默（面板侧照常关闭）。 */
  insertToFocusedPane: (text: string) => void;

  // --- 会话编码（Task 9，A9） -----------------------------------------------
  /** 切换会话编码：状态即变 + Rust 侧 set_session_encoding（残字结算文本写回
   * 终端）；未连接时只记状态（connect 成功后统一下发）。 */
  setSessionEncoding: (id: string, encoding: SessionEncoding) => void;
  /** ottr://encoding-hint 事件入口：按 rustId 反查会话；已是目标编码或该 host
   * 已「不再提示」则忽略。 */
  onEncodingHint: (payload: EncodingHintPayload) => void;
  /** 提示条「切换」：切到提示编码 + 同 host 记「不再提示」。 */
  acceptEncodingHint: (id: string) => void;
  /** 提示条「忽略」：同 host 记「不再提示」（一次性可关）。 */
  dismissEncodingHint: (id: string) => void;
}

/** 会话内联状态补丁（找不到会话时静默——迟到事件的常规路径）。 */
function patchSession(sessions: Session[], id: string, patch: Partial<Session>): Session[] {
  return sessions.map((s) => (s.id === id ? { ...s, ...patch } : s));
}

function cancelRetryTimer(id: string): void {
  const t = retryTimers.get(id);
  if (t !== undefined) {
    clearTimeout(t);
    retryTimers.delete(id);
  }
}

/** 新建会话的 connect 投递到宏任务（BL-501 根因修复，T0 实证）。
 * openTab/splitPane 在同一事件处理器里同步 `set()`（zustand +
 * useSyncExternalStore 触发同步重渲染）后**立刻** invoke attach——该上下文下
 * WKWebView 的 invoke 响应（及 onData 通道帧）会**静默丢失**：Rust 命令正常
 * 执行完毕（attach 完整落账、probe/inject 任务全跑完），前端 promise 永不
 * settle → 永久停留「正在连接」。确定性复现：首连成功 → ✕ 关标签 → ⌘K 重连
 * （3/3）；连「同运行首个 attach」与「同会话自动重连」均不受影响。投递到
 * setTimeout(0) 脱开该同步上下文后恢复正常。防御纵深另有 connect() 的
 * attach 看门狗（ATTACH_WATCHDOG_MS）。 */
function deferConnect(id: string): void {
  setTimeout(() => {
    void useSessionStore.getState().connect(id);
  }, 0);
}

// --- attach 看门狗（BL-501 防御纵深，T0） ------------------------------------
// invoke 响应可能被 WKWebView IPC 层静默丢失（T0 实证：触发面见 deferConnect
// 注释；Rust 命令侧一切正常完成）。响应一旦丢失，await 永不 settle，会话永久
// 停留「正在连接」且无任何错误面。看门狗在超出 Rust 侧全部限时上限后仍无
// settle 时，把会话复位为 disconnected（带 lastError），让用户可重试；若丢失的
// 响应只是迟到，随后照常走守卫路径（gen 未变 → 迟到成功照常落 connected；用户
// 已重试 → 孤儿分支 drop_session 清掉迟到会话），两条出路都收敛。
// **链式（跳板）会话同样武装**（robustness 审计 P3）：链式预算按跳数累乘
// （Rust 侧每跳预算 = 两个问询窗口之和 + 网络余量，见 Rust state.rs
// CONNECT_BUDGET_PER_HOP），前端拿不到跳数、不可精确缩放——取跳数预算上限
// 的保守封顶（ATTACH_WATCHDOG_CHAIN_MAX_MS，见常量注释）；到点同样只复位
// loading 态（disconnected + lastError），不做破坏性操作（迟到成功照常落
// connected、已重试的孤儿分支照常 drop）。
//
// **不覆盖交互式认证阶段**：问询期会话状态是 waiting_prompt（不在本看门狗的
// 武装状态里），超时由 Rust 侧问询窗口（180s）+ `ottr://kbd-interactive-timeout`
// 事件负责——否则看门狗会抢在它前面把「用户没作答」误报成「后端无响应」。
//
// **必须大于 Rust 侧最坏合法等待**：connect 预算 = 主机密钥问询 60s +
// 交互式认证问询 180s + 网络余量 15s = 255s（Rust state.rs
// CONNECT_BUDGET_PER_HOP），再加 open_pty/request_shell 各 10s ≈ 275s。
// 看门狗取 290s——比它小就会出现「Rust 还在合法等待、看门狗先把会话打成
// disconnected」，用户看到的是「后端无响应」这种假报错（真机实测过：100s 的
// 看门狗抢在 180s 的问询超时前面，把「用户没作答」误报成「后端无响应」）。
const ATTACH_WATCHDOG_MS = 290_000;
// 链式（跳板）会话的看门狗预算：跳数预算按跳数累乘但前端拿不到跳数——
// 取 Rust 侧跳数预算上限的保守封顶 = 直连预算 × 3（即最多按 3 跳估）：
// 290s × 3 ≈ 870s > 3 跳合法最坏等待（255s × 3 + 20s ≈ 785s）。到点只复位
// loading 态，误报窗口从直连的 15s 余量放宽到 ~85s——保守侧代价可接受。
const ATTACH_WATCHDOG_CHAIN_MAX_MS = ATTACH_WATCHDOG_MS * 3;

/**
 * 会话 connect 序号（问询归属用）。
 *
 * 同一主机可能同时有多个会话在途（同一主机多标签、���屏 pane 与根标签同主机）。
 * 问询到达时要落到「最近发起 connect 的那个会话」——原先靠数组顺序 find，
 * 会归到数组里靠前的那个（未必是在途的那个）。
 */
const connectSeq = new Map<string, number>();
let connectSeqCounter = 0;

/**
 * 登记一个交互式认证问询：没有问询在显示就直接显示；有则排队。
 * （弹窗是模态唯一槽，并发问询靠队列逐个弹出，不互相顶掉。）
 *
 * 「有则排队」连**另一类**（host-key 确认）正在显示也算（2026-12-04 全项目
 * 审计）：原实现各看各的单槽——认证问询一到就把显示中的密钥确认挤下去，
 * 而密钥确认框被顶掉后永不重回，那条连接只能等 Rust 侧 60s 超时按拒绝
 * 收尾，用户眼里是「没让我确认就连不上」。补位见 settleAskModal。
 */
function enqueuePromptAsk(ask: PromptAsk): void {
  const st = useSessionStore.getState();
  if (st.promptAsk == null && st.hostKeyAsk == null) {
    useSessionStore.setState({ promptAsk: ask });
    useModalStore.getState().open("promptAsk");
    return;
  }
  useSessionStore.setState({ promptAskQueue: [...st.promptAskQueue, ask] });
}

/**
 * 登记一个 host-key 问询：没有问询在显示就直接显示；有则排队（含另一类
 * 交互式认证问询正在显示——同 enqueuePromptAsk）。
 */
function enqueueHostKeyAsk(ask: HostKeyAsk): void {
  const st = useSessionStore.getState();
  if (st.hostKeyAsk == null && st.promptAsk == null) {
    useSessionStore.setState({ hostKeyAsk: ask });
    useModalStore.getState().open("hostKey");
    return;
  }
  useSessionStore.setState({ hostKeyAskQueue: [...st.hostKeyAskQueue, ask] });
}

/**
 * 显示中的问询走完后的槽位交接（2026-12-04 全项目审计）：两个显示槽都空
 * 时，从**任一类**的队列头补位（先密钥确认——安全确认优先；再认证），然后
 * 把模态槽对齐到当前显示中的那一类；两类都空才释放槽位。
 * 只在「显示中的问询刚被移除」的路径上调用——它会认领槽位，无关时刻调用
 * 会把用户叠在上面的别的弹窗（如托盘菜单打开的设置）顶掉。
 */
function settleAskModal(): void {
  const st = useSessionStore.getState();
  if (st.hostKeyAsk == null && st.promptAsk == null) {
    if (st.hostKeyAskQueue.length > 0) {
      useSessionStore.setState({
        hostKeyAsk: st.hostKeyAskQueue[0],
        hostKeyAskQueue: st.hostKeyAskQueue.slice(1),
      });
    } else if (st.promptAskQueue.length > 0) {
      useSessionStore.setState({
        promptAsk: st.promptAskQueue[0],
        promptAskQueue: st.promptAskQueue.slice(1),
      });
    }
  }
  const now = useSessionStore.getState();
  const modal = useModalStore.getState();
  if (now.hostKeyAsk != null) modal.open("hostKey");
  else if (now.promptAsk != null) modal.open("promptAsk");
  else {
    modal.close("hostKey");
    modal.close("promptAsk");
  }
}
const attachWatchdogs = new Map<string, ReturnType<typeof setTimeout>>();

function armAttachWatchdog(id: string, gen: number, budget: number = ATTACH_WATCHDOG_MS): void {
  cancelAttachWatchdog(id);
  attachWatchdogs.set(
    id,
    setTimeout(() => {
      attachWatchdogs.delete(id);
      const st = useSessionStore.getState();
      const session = st.sessions.find((s) => s.id === id);
      // 守卫：换代/关标签/已 settle（rustId 落地）均不触发；waiting_host_key 也
      // 覆盖（问询 60s + 决议后握手全程都在 100s 上限内，正常路径到不了这里）。
      if (
        gen !== generations.get(id) ||
        !session ||
        session.rustId !== null ||
        (session.status !== "connecting" && session.status !== "waiting_host_key")
      ) {
        return;
      }
      useSessionStore.setState((prev) => ({
        sessions: patchSession(prev.sessions, id, {
          status: "disconnected",
          lastError: "attach: no response from backend (watchdog)",
          nextRetryAt: null,
        }),
      }));
    }, budget),
  );
}

function cancelAttachWatchdog(id: string): void {
  const t = attachWatchdogs.get(id);
  if (t !== undefined) {
    clearTimeout(t);
    attachWatchdogs.delete(id);
  }
}

const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();

export const useSessionStore = create<SessionStore>((set, get) => ({
  sessions: [],
  activeId: null,
  hostKeyAsk: null,
  hostKeyAskQueue: [],
  promptAsk: null,
  promptAskQueue: [],
  settings: { maxReconnectAttempts: DEFAULT_MAX_RECONNECT_ATTEMPTS },
  trees: {},
  activePane: {},
  /** 标签画布像素尺寸（TerminalArea 的 ResizeObserver 回写）：分屏前做最小
   * 尺寸预判用。缺标签键 = 未知（跳过预判，放行）。 */
  paneBounds: {} as Record<string, Rect>,
  searchSessionId: null,

  loadSettings: () => set({ settings: loadSettings() }),

  openTab: (host, opts) => {
    // forceNew（2026-10-20 用户需求「主机支持打开多个」）：跳过同主机去重，
    // 每次都开新标签（主机行双击与右键连接）；⌘K 仍复用已开标签。
    if (opts?.forceNew !== true) {
      const existing = get().sessions.find((s) => s.hostId === host.id);
      if (existing) {
        set({ activeId: existing.id });
        if (opts?.autoConnect !== false && existing.status === "disconnected") {
          // 同款 deferConnect（评审 I-1，fix 1/5）：set({activeId}) 后同任务同步
          // connect 与钉死触发面（同步 set → 同任务 invoke）同构——⌘K 再点已断线
          // 标签即真实路径。scheduleReconnect 的 connect 本就在 retry timer
          // （宏任务）里，不受影响；此处是漏网之鱼。
          deferConnect(existing.id);
        }
        return existing.id;
      }
    }
    const id = newSessionId();
    const session: Session = {
      id,
      hostId: host.id,
      hostName: host.name,
      address: host.address,
      port: host.port,
      username: host.username,
      protocol: host.protocol ?? "ssh",
      jumpChainId: host.jump_chain_id ?? null,
      status: "disconnected",
      restored: opts?.restored ?? false,
      rustId: null,
      attempt: 0,
      lastError: null,
      nextRetryAt: null,
      paneOf: null,
      encodingOverride: parseSessionEncoding(host.encoding_override) ?? "utf-8",
      encoding: parseSessionEncoding(host.encoding_override) ?? "utf-8",
      encodingHint: null,
      isProduction: host.is_production ?? false,
      monitorEnabled: host.monitor_enabled ?? false,
    };
    set((st) => {
      const sessions = [...st.sessions, session];
      persistOpenTabs(sessions);
      return {
        sessions,
        activeId: id,
        trees: { ...st.trees, [id]: leaf(id) },
        activePane: { ...st.activePane, [id]: id },
      };
    });
    if (opts?.autoConnect !== false) deferConnect(id);
    return id;
  },

  openLocalTab: () => {
    const id = newSessionId();
    const session: Session = {
      id,
      kind: "local",
      hostId: -1, // 哨兵：本地无主机行（消费面按 kind === "local" 分流）
      hostName: i18n.t("nav.localTerminal"),
      address: "127.0.0.1",
      port: 0,
      username: null,
      protocol: "ssh",
      jumpChainId: null,
      status: "disconnected",
      rustId: null,
      attempt: 0,
      lastError: null,
      nextRetryAt: null,
      paneOf: null,
      encodingOverride: "utf-8",
      encoding: "utf-8",
      encodingHint: null,
      isProduction: false,
      // 本机监控无需主机行开关：连接即采样（与 connect 的 isLocal 分支同口径）
      monitorEnabled: true,
    };
    set((st) => ({
      sessions: [...st.sessions, session],
      activeId: id,
      trees: { ...st.trees, [id]: leaf(id) },
      activePane: { ...st.activePane, [id]: id },
    }));
    deferConnect(id);
    return id;
  },

  /** 页签改名（2026-10-20 用户需求）：非空覆盖 hostName 展示、空 = 恢复默认。
   * 会话级（不持久化）。 */
  renameTab: (id, title) => {
    const trimmed = title.trim();
    set((st) => ({
      sessions: st.sessions.map((s) =>
        s.id === id ? { ...s, titleOverride: trimmed === "" ? undefined : trimmed } : s,
      ),
    }));
  },

  closeTab: (id) => {
    const st0 = get();
    // 分屏 pane 与标签同生命周期：根 + 全部 pane 一起收尾（drop/定时器/注册表）
    const doomed = st0.sessions.filter((s) => s.id === id || s.paneOf === id);
    for (const session of doomed) {
      cancelRetryTimer(session.id);
      cancelAttachWatchdog(session.id);
      unregisterSink(session.id);
      if (session.rustId) {
        // 主动 drop：Rust 转发循环就地取消（session-closed=cancelled，事件端忽略）
        void invoke("drop_session", { id: session.rustId }).catch(() => {});
      }
      // 会话收尾（Task 7 纪要）：关标签 = 会话结束（手动断开也生成，裁定 #1）
      emitSessionEnded(session);
      // AI 生命周期（Ask Ottr Task 2）：根与每个 pane 各派发一次 closed——
      // 会话已从状态移除，isAiTargetLive 查找即死；事件让 AI 即时清理运行，
      // 不必等下一次懒校验。
      emitSessionLifecycle("closed", session);
    }
    const doomedIds = new Set(doomed.map((s) => s.id));
    if (st0.hostKeyAsk && doomedIds.has(st0.hostKeyAsk.sessionId)) {
      // 关掉等待确认的标签：同步回拒绝，别让 Rust 侧问询白挂 60s
      void invoke("host_key_decision", {
        hostId: st0.hostKeyAsk.host_id,
        fingerprint: st0.hostKeyAsk.fingerprint,
        accept: false,
      }).catch(() => {});
      useModalStore.getState().close("hostKey");
    }
    // 队列里的 host-key 问询同样回拒绝（并发问询时可能有别的会话在排队）。
    for (const q of st0.hostKeyAskQueue) {
      if (!doomedIds.has(q.sessionId)) continue;
      void invoke("host_key_decision", {
        hostId: q.host_id,
        fingerprint: q.fingerprint,
        accept: false,
      }).catch(() => {});
    }
    if (st0.promptAsk && doomedIds.has(st0.promptAsk.sessionId)) {
      // 同理：关掉等待交互式作答的标签 → 回空答案（= 认证失败，fail-closed），
      // 别让 Rust 侧问询白挂 180s。
      void invoke("kbd_interactive_answer", {
        askId: st0.promptAsk.ask_id,
        answers: [],
      }).catch(() => {});
      useModalStore.getState().close("promptAsk");
    }
    // 队列里的问询同样要回空答案（并发问询时可能有别的会话在排队）。
    for (const q of st0.promptAskQueue) {
      if (!doomedIds.has(q.sessionId)) continue;
      void invoke("kbd_interactive_answer", {
        askId: q.ask_id,
        answers: [],
      }).catch(() => {});
    }
    // 显示中的问询随标签消亡 → 队列头接棒（2026-11-08 审计 C3）：幸存会话
    // 的问询此前会滞留队列无人展示（PromptDialog 只渲染 promptAsk 单槽），
    // 各卡空等 Rust 侧 180s 问询超时。answerPrompt 同款：队头顶上 + 开模态。
    const askDoomed = st0.promptAsk != null && doomedIds.has(st0.promptAsk.sessionId);
    const survivingQueue = st0.promptAskQueue.filter((a) => !doomedIds.has(a.sessionId));
    const promoted = askDoomed && survivingQueue.length > 0 ? survivingQueue[0] : null;
    // host-key 确认框同款队头接棒（2026-11-11 审计）：显示中的确认框随标签
    // 消亡时，幸存会话的排队问询顶上，不空等 Rust 侧 60s 问询超时。
    const hostKeyDoomed = st0.hostKeyAsk != null && doomedIds.has(st0.hostKeyAsk.sessionId);
    const survivingKeyQueue = st0.hostKeyAskQueue.filter((a) => !doomedIds.has(a.sessionId));
    const keyPromoted =
      hostKeyDoomed && survivingKeyQueue.length > 0 ? survivingKeyQueue[0] : null;
    set((st) => {
      const sessions = st.sessions.filter((s) => !doomedIds.has(s.id));
      persistOpenTabs(sessions);
      const activeId =
        st.activeId != null && doomedIds.has(st.activeId)
          ? (sessions.filter((s) => s.paneOf === null).slice(-1)[0]?.id ?? null)
          : st.activeId;
      const trees = { ...st.trees };
      const activePane = { ...st.activePane };
      delete trees[id];
      delete activePane[id];
      // 模块级 Map/记录收尾（2026-11 审计）：paneBounds（分屏几何，写后无删除面）、
      // generations / connectSeq（连接守卫与排序，键随标签单调增长）——长会话
      // 高频开关标签下缓慢累积。
      const paneBounds = { ...st.paneBounds };
      for (const sid of doomedIds) {
        delete paneBounds[sid];
        generations.delete(sid);
        connectSeq.delete(sid);
      }
      return {
        sessions,
        activeId,
        trees,
        activePane,
        paneBounds,
        hostKeyAsk: hostKeyDoomed ? keyPromoted : st.hostKeyAsk,
        hostKeyAskQueue: keyPromoted ? survivingKeyQueue.slice(1) : survivingKeyQueue,
        promptAsk: askDoomed ? promoted : st.promptAsk,
        promptAskQueue: promoted ? survivingQueue.slice(1) : survivingQueue,
        searchSessionId:
          st.searchSessionId != null && doomedIds.has(st.searchSessionId)
            ? null
            : st.searchSessionId,
      };
    });
    // 显示中的问询随标签消亡 → 槽位交接（本类队头 → 另一类等待中的问询；
    // 都空则释放）。
    if (askDoomed || hostKeyDoomed) settleAskModal();
  },

  setActive: (id) => set({ activeId: id }),

  disconnect: (id) => {
    cancelRetryTimer(id);
    cancelAttachWatchdog(id);
    // generation 守卫：作废在途 attach（迟到的成功不得覆盖手动态）
    const session = get().sessions.find((s) => s.id === id);
    if (session?.rustId) {
      void invoke("drop_session", { id: session.rustId }).catch(() => {});
    }
    if (session) {
      // 会话收尾（Task 7 纪要）：手动断开也是会话结束（裁定 #1）
      emitSessionEnded(session);
      // AI 生命周期（Ask Ottr Task 2）：手动断开 = 目标失效（下方 rustId 清空
      // 即死；事件供 AI 即时清理，不等懒校验）。
      emitSessionLifecycle("disconnected", session);
    }
    bumpGeneration(id);
    set((st) => ({
      sessions: patchSession(st.sessions, id, {
        status: "disconnected",
        rustId: null,
        attempt: 0,
        nextRetryAt: null,
        lastError: null,
      }),
    }));
  },

  connect: async (id) => {
    const session = get().sessions.find((s) => s.id === id);
    if (!session) return;
    // priorAttempts > 0 = 本会话曾连接成功过（这次 connect 是断线重连路径的一步）；
    // 首连失败不自动重连（认证/网络错误重试易变成打凭据的循环），只标终态。
    const priorAttempts = session.attempt;
    const gen = bumpGeneration(id);
    // connect 序号：问询归属要落到「最近发起 connect 的那个会话」——同一主机
    // 可能同时有多个会话在途（多标签/分屏），靠数组顺序归属会归错。
    connectSeq.set(id, ++connectSeqCounter);
    set((st) => ({
      sessions: patchSession(st.sessions, id, {
        status: "connecting",
        lastError: null,
        nextRetryAt: null,
      }),
    }));
    // 看门狗（BL-501 + robustness 审计 P3）：直连取 290s；链式 connect 预算
    // 按跳数累乘（Rust 侧每跳 = 两个问询窗口之和 + 网络余量），前端无跳数
    // 不可精确缩放——取跳数预算上限的保守封顶（×3 ≈ 870s，见常量注释），
    // 到点只复位 loading 态不做破坏性操作（迟到成功照常落 connected）。
    armAttachWatchdog(
      id,
      gen,
      session.jumpChainId == null ? ATTACH_WATCHDOG_MS : ATTACH_WATCHDOG_CHAIN_MAX_MS,
    );

    // FTP/FTPS 会话（Phase 2 Task 5）：纯文件面——无 PTY、无 on_data 通道、
    // 无 host key TOFU（Rust 侧 ftp_attach 直接连，不产生 host-key-ask 事件）。
    const isFtp = session.protocol === "ftp" || session.protocol === "ftps";
    // 本地终端（2026-10-20）：无 host key/凭据/编码/监控面——open 即连。
    // 会话收尾走同一 ottr://session-closed（shell_exit 不重连语义天然适用：
    // 用户敲 exit = 本地会话结束）。
    const isLocal = session.kind === "local";
    const chan = new Channel<unknown>();
    chan.onmessage = (m) => {
      try {
        // sink 每次 onmessage 现查（不闭包捕获）：openTab/splitPane 的同步 connect
        // 早于 Terminal 挂载注册 sink——捕获时恒为 undefined 会让整段会话输出静默。
        sinks.get(id)?.write(toBytes(m));
      } catch {
        // 非二进制帧忽略（Phase 0 探针路径不适用于正式会话）
      }
    };
    const size = sinks.get(id)?.getSize() ?? { cols: 80, rows: 24 };

    try {
      const rustId = isLocal
        ? await invoke<string>("local_term_open", {
            cols: size.cols,
            rows: size.rows,
            onData: chan,
          })
        : isFtp
        ? await invoke<string>("ftp_attach_host_session", { hostId: session.hostId })
        : await invoke<string>("attach_host_session", {
            hostId: session.hostId,
            cols: size.cols,
            rows: size.rows,
            onData: chan,
          });
      cancelAttachWatchdog(id);
      if (gen !== generations.get(id) || !get().sessions.some((s) => s.id === id)) {
        // 孤儿收尾（评审 I-1，fix 1/5）：标签已关/手动断开/已换代期间 attach 才
        // 成功——rustId 若不落地就没人持有（closeTab 时 rustId 还是 null 无可
        // drop），Channel send 永不失败、转发循环不退、keepalive 也杀不掉健康
        // 连接上的孤儿（服务端 shell 同样滞留）。best-effort 显式丢弃。
        // 状态不在此复位（BL-501 终审「复位 connecting」提议的语义裁定，T0）：
        // gen 失配时状态必已属于更新的 generation——disconnect 自身复位
        // disconnected、更新 connect 自置 connecting——此处再写状态会**覆盖更新
        // generation 的在途状态**；`!exists` 支则会话已删、无可复位。两支均无
        // 「停留 connecting」残留（状态机推演见 task-0 报告），静默返回即正确收尾。
        void invoke("drop_session", { id: rustId }).catch(() => {});
        return;
      }
      // 会话编码（Task 9；语义裁定 fix 1/5）：重连=新会话——编码一律从 host
      // encoding_override 重新派生（Rust attach 侧同一来源初始化，两处口径一致），
      // 无条件 set_session_encoding 显式对齐（含 utf-8，自愈式同步）；上一会话的
      // 手动切换不跨重连（切换不写回 host，徽标随 session.encoding 复位，
      // 与 Rust 实际解码一致）。把 Rust 侧残留的解码状态也一并覆盖。
      const override =
        parseSessionEncoding(
          get().sessions.find((s) => s.id === id)?.encodingOverride,
        ) ?? "utf-8";
      set((st) => ({
        sessions: patchSession(st.sessions, id, {
          status: "connected",
          rustId,
          // 连接代数 +1（Ask Ottr Task 2）：重连 = 新连接时代，旧捕获目标
          // （rustId+epoch 失配）即死。首连 0 → 1 同理。
          connectionEpoch:
            currentEpoch(st.sessions.find((s) => s.id === id) ?? {}) + 1,
          attempt: 0,
          nextRetryAt: null,
          lastError: null,
          encoding: override,
        }),
      }));
      // AI 生命周期：连接代数已变（含首连——消费方无既有目标时是 no-op）。
      const live = get().sessions.find((s) => s.id === id);
      if (live) emitSessionLifecycle("reconnected", live);
      if (!isLocal) {
        void invoke("set_session_encoding", { id: rustId, encoding: override }).catch(() => {});
      }
      // 监控采样启动（Phase 3 Task 1，B4 上半）：host 开了监控的标签根会话
      // attach 成功即开（仅根——分屏 pane 与根同主机，多份采样纯浪费）。
      // 会话收尾（关标签/断开）由 Rust 侧 session_down 摘除采样任务，前端
      // 无需对位 stop；重连 = 新 rustId = 新采样窗口。
      // 本地终端连接即采样（本机无主机行/开关面，sysinfo 5s 一次成本可忽略——
      // 2026-10-20 用户裁定「进程+监控都接本机」）；SSH 沿主机行开关。
      if ((session.monitorEnabled || isLocal) && session.paneOf === null) {
        void invoke("monitor_start", { id: rustId }).catch(() => {});
      }
    } catch (e) {
      const raw = e instanceof Error ? e.message : String(e);
      cancelAttachWatchdog(id);
      if (gen !== generations.get(id) || !get().sessions.some((s) => s.id === id)) return;
      // 交互式认证超时：Rust 问询超时回空答案 → 服务端拒 → 这里拿到的是
      // 「authentication rejected by server」（症状）。若会话上已记着「未作答」
      // 这个真因，就别用症状盖掉它。host-key 确认框超时同理（超时事件已把
      // 「未裁定」真因落进 lastError，随后的 HostKeyRejected 不盖掉它）。
      const prior = get().sessions.find((s) => s.id === id)?.lastError ?? "";
      const msg = isPromptTimeout(prior) || isHostKeyTimeout(prior) ? prior : raw;
      if (isHostKeyRejection(msg)) {
        // 主机密钥被拒（用户拒绝/超时/changed 默认拒）：终态，不自动重连
        set((st) => ({
          sessions: patchSession(st.sessions, id, {
            status: "disconnected",
            lastError: msg,
            rustId: null,
            nextRetryAt: null,
          }),
        }));
        return;
      }
      // 首次连接失败不自动重连；断线重连（此前连接成功过）才走 scheduleReconnect。
      if (priorAttempts > 0) {
        set((st) => ({
          sessions: patchSession(st.sessions, id, { status: "reconnecting", lastError: msg }),
        }));
        get().scheduleReconnect(id);
      } else {
        set((st) => ({
          sessions: patchSession(st.sessions, id, {
            status: "disconnected",
            lastError: msg,
            nextRetryAt: null,
          }),
        }));
      }
    }
  },

  scheduleReconnect: (id) => {
    const st = get();
    const session = st.sessions.find((s) => s.id === id);
    if (!session) return;
    const attempt = session.attempt + 1;
    if (attempt > st.settings.maxReconnectAttempts) {
      cancelRetryTimer(id);
      // 会话收尾（Task 7 纪要）：自动重连耗尽 = 会话终态（异常断开在重连进行中
      // 不生成——session_id 跨重连稳定，会话可能继续；耗尽才收口）
      emitSessionEnded(session);
      set((prev) => ({
        sessions: patchSession(prev.sessions, id, {
          status: "disconnected",
          nextRetryAt: null,
          rustId: null,
        }),
      }));
      return;
    }
    const delay = reconnectDelayMs(attempt);
    cancelRetryTimer(id);
    set((prev) => ({
      sessions: patchSession(prev.sessions, id, {
        attempt,
        status: "reconnecting",
        rustId: null,
        nextRetryAt: Date.now() + delay,
      }),
    }));
    retryTimers.set(
      id,
      setTimeout(() => {
        retryTimers.delete(id);
        void get().connect(id);
      }, delay),
    );
  },

  /** 用户显式要求继续重连（2026-10-29 用户需求：光标在终端内按回车）。
   *
   *  **重走整条退避链，不是单次重试**：耗尽终态下 attempt 已等于上限，单次
   *  重试一旦失败就会再次 scheduleReconnect → attempt 超上限 → 立刻回到
   *  「已耗尽」——用户再按回车仍是死路。重置计数后重走 1/2/4/8/16s 全链，
   *  才对得上「继续尝试重连」。
   *
   *  只在断连终态生效（connecting/reconnecting/connected 不动——那两态要么
   *  正在连、要么已经排在退避队列里，再插一次会双发 attach）。 */
  reconnectNow: (id) => {
    const session = get().sessions.find((s) => s.id === id);
    if (!session || session.status !== "disconnected") return;
    cancelRetryTimer(id);
    set((prev) => ({
      sessions: patchSession(prev.sessions, id, {
        attempt: 0,
        status: "reconnecting",
        nextRetryAt: null,
        rustId: null,
      }),
    }));
    // 计数清零后由退避器接管：attempt=1、退避 1s，第 1/5 次起步
    get().scheduleReconnect(id);
  },

  onHostKeyAsk: (payload) => {
    // 归属（Phase 2 Task 2）：链式连接的逐跳问询落在链上 hop 主机上——
    // origin_host_id 才是发起连接的主机（前端据此找到在途 connect 的标签）；
    // 直连问询无 origin 字段，host_id 即发起方。
    const originId = payload.origin_host_id ?? payload.host_id;
    const session = get().sessions.find(
      (s) => s.hostId === originId && s.status === "connecting",
    );
    if (!session) {
      // 无在途 connect 的问询（跳板链编辑器的「测试连接」/孤儿问询）：仍弹
      // 确认框——裁定的 host_key_decision 不依赖会话；不弹则 Rust 侧 60s
      // 超时按拒绝收尾。sessionId 空串 = 无关联会话（弹窗关闭只经裁定按钮）。
      enqueueHostKeyAsk({ ...payload, sessionId: "" });
      return;
    }
    set((st) => ({
      sessions: patchSession(st.sessions, session.id, { status: "waiting_host_key" }),
    }));
    // 并发问询（多标签同时首连 / 跳板链逐跳叠加）排队逐个展示，不顶掉显示中
    // 的问询（2026-11-11 审计：原单槽覆盖让第一条问询 UI 永久消失，其会话卡
    // 到 Rust 侧 60s 超时按拒绝收尾；changed 形态下即被静默自动拒）。
    enqueueHostKeyAsk({ ...payload, sessionId: session.id });
  },

  decideHostKey: async (accept) => {
    const st0 = get();
    const ask = st0.hostKeyAsk;
    if (!ask) return;
    // 裁定完当前 → 队列头接棒（并发问询不丢，answerPrompt/onPromptTimeout 同款）；
    // 另一类问询在等则交接给它（settleAskModal）。
    const next = st0.hostKeyAskQueue[0] ?? null;
    set({
      hostKeyAsk: next,
      hostKeyAskQueue: next ? st0.hostKeyAskQueue.slice(1) : [],
    });
    settleAskModal();
    try {
      await invoke("host_key_decision", {
        hostId: ask.host_id,
        fingerprint: ask.fingerprint,
        accept,
      });
    } catch (e) {
      // 问询已超时/已裁定：Rust 侧报错；会话按拒绝收尾（下方统一处理）
      if (accept) {
        set((st) => ({
          sessions: patchSession(st.sessions, ask.sessionId, {
            status: "disconnected",
            lastError: String(e),
          }),
        }));
        return;
      }
    }
    if (!accept) {
      // 拒绝：Rust 策略回 false → 在途 attach 以 host key rejected 失败（终态）。
      // 直接标 disconnected，文案由 connect 的错误路径或这里补齐。
      set((st) => ({
        sessions: patchSession(st.sessions, ask.sessionId, {
          status: "disconnected",
          lastError: "host key rejected by user decision",
        }),
      }));
    }
    // accept：不改状态——在途 attach 继续走（waiting_host_key → connected）。
    // 注意 waiting → connecting 的展示由 attach 解析自然完成（无中间动作）。
  },

  /**
   * `ottr://host-key-timeout` 事件入口：确认框等满 60s 未裁定（Rust 侧已摘槽
   * 并按拒绝收尾，kbdint 同款）。
   *
   * 关掉弹窗并把**真因**（未裁定）记到会话错误面——不让用户对着一个已经不会
   * 有人听的确认框点「信任并连接」（裁定落到已摘除的槽 → 报错被吞 → 点击零
   * 反馈）。问询可能在显示中也可能在队列里（并发问询），两处都要能找到。
   */
  onHostKeyTimeout: (payload) => {
    const st0 = get();
    const isTimedOut = (a: HostKeyAsk) =>
      a.host_id === payload.host_id && a.fingerprint === payload.fingerprint;
    const displayed = st0.hostKeyAsk != null && isTimedOut(st0.hostKeyAsk) ? st0.hostKeyAsk : null;
    const queued = st0.hostKeyAskQueue.find(isTimedOut) ?? null;
    const ask = displayed ?? queued;
    // 都不是 → 迟到的超时通知（已裁定 / 同键新问询已接手），忽略。
    if (!ask) return;
    if (displayed) {
      // 当前显示的：关掉它，并把队列里的下一个顶上。
      const next = st0.hostKeyAskQueue[0] ?? null;
      set({
        hostKeyAsk: next,
        hostKeyAskQueue: next ? st0.hostKeyAskQueue.slice(1) : [],
      });
      settleAskModal();
    } else {
      // 队列里的：直接从队列里摘掉（没显示过，弹窗不受影响）。
      set({ hostKeyAskQueue: st0.hostKeyAskQueue.filter((a) => a !== queued) });
    }
    if (!ask.sessionId) return;
    set((st) => ({
      sessions: patchSession(st.sessions, ask.sessionId, {
        status: "disconnected",
        lastError: HOST_KEY_TIMEOUT_MARKER,
        rustId: null,
        nextRetryAt: null,
      }),
    }));
  },

  onPromptAsk: (payload) => {
    // 归属：同 TOFU —— 链式逐跳问询落在链上 hop 主机上，origin_host_id
    // 才是发起连接的主机；直连问询无 origin 字段，host_id 即发起方。
    const originId = payload.origin_host_id ?? payload.host_id;
    // 连接在途的三种状态都算「这次问询属于这个会话」：
    //   connecting      —— 直连，认证前；
    //   waiting_host_key—— **TOFU 接受后状态不复位**（见 decideHostKey 的注释：
    //                      在途 attach 继续走），所以走完主机密钥确认、紧接着
    //                      进交互式认证时，状态仍是 waiting_host_key；
    //   waiting_prompt  —— 上一轮交互式认证（多轮问询）。
    // 只认 "connecting" 会把「TOFU 之后的交互式认证」误判成孤儿问询：弹窗照
    // 弹，但会话不进 waiting_prompt → attach 看门狗（100s）到点误报「后端无
    // 响应」，而用户明明在答题（真机 192.168.9.102 实测，2026-11-02）。
    // 归属：同主机可能多个会话在途 → 取**最近发起 connect** 的那个。
    const candidates = get().sessions.filter(
      (s) =>
        s.hostId === originId &&
        (s.status === "connecting" ||
          s.status === "waiting_host_key" ||
          s.status === "waiting_prompt"),
    );
    // 已经在等作答的会话（waiting_prompt）**不再接收新问询**——同一主机多标签
    // 同时认证时，两个问询必须落到不同会话（否则一个会话背两个 ask）。
    const fresh = candidates.filter(
      (s) => s.status === "connecting" || s.status === "waiting_host_key",
    );
    const pool = fresh.length > 0 ? fresh : candidates;
    const session = pool.sort(
      (a, b) => (connectSeq.get(b.id) ?? 0) - (connectSeq.get(a.id) ?? 0),
    )[0];
    if (!session) {
      // 无在途 connect（孤儿问询）：仍弹窗——不弹则 Rust 侧超时按空答案
      // 收尾（= 认证失败）。sessionId 空串 = 无关联会话。
      enqueuePromptAsk({ ...payload, sessionId: "" });
      return;
    }
    const ask: PromptAsk = { ...payload, sessionId: session.id };
    set((st) => ({
      sessions: patchSession(st.sessions, session.id, { status: "waiting_prompt" }),
    }));
    enqueuePromptAsk(ask);
  },

  /**
   * `ottr://kbd-interactive-timeout` 事件入口：问询等满时限仍无人作答。
   *
   * 关掉弹窗并把**真因**（未作答）记到会话错误面——不让用户对着一个已经不会
   * 有人听的输入框敲码，也不让随后那句无信息量的「认证被服务端拒绝」盖掉真因。
   */
  onPromptTimeout: (payload: PromptTimeoutPayload) => {
    const st0 = get();
    // 可能在显示中，也可能在队列里（并发问询）——两处都要能找到，
    // 否则并发场景下被覆盖的那个问询超时后真因丢失。
    const displayed = st0.promptAsk?.ask_id === payload.ask_id ? st0.promptAsk : null;
    const queued = st0.promptAskQueue.find((a) => a.ask_id === payload.ask_id) ?? null;
    const ask = displayed ?? queued;
    // 都不是 → 迟到的超时通知（已作答 / 已换问询），忽略。
    if (!ask) return;
    if (displayed) {
      // 当前显示的：关掉它，并把队列里的下一个顶上。
      const next = st0.promptAskQueue[0] ?? null;
      set({
        promptAsk: next,
        promptAskQueue: next ? st0.promptAskQueue.slice(1) : [],
      });
      settleAskModal();
    } else {
      // 队列里的：直接从队列里摘掉（没显示过，弹窗不受影响）。
      set({
        promptAskQueue: st0.promptAskQueue.filter((a) => a.ask_id !== payload.ask_id),
      });
    }
    if (!ask.sessionId) return;
    set((st) => ({
      sessions: patchSession(st.sessions, ask.sessionId, {
        status: "disconnected",
        lastError: PROMPT_TIMEOUT_MARKER,
        rustId: null,
        nextRetryAt: null,
      }),
    }));
  },

  answerPrompt: async (answers) => {
    const st0 = get();
    const ask = st0.promptAsk;
    if (!ask) return;
    // 作答完当前这个 → 把队列里下一个顶上（并发问询不丢）；另一类问询在等
    // 则交接给它（settleAskModal）。
    const next = st0.promptAskQueue[0] ?? null;
    set({
      promptAsk: next,
      promptAskQueue: next ? st0.promptAskQueue.slice(1) : [],
    });
    settleAskModal();
    try {
      await invoke("kbd_interactive_answer", { askId: ask.ask_id, answers });
    } catch (e) {
      // 问询已超时/已裁定：Rust 侧报错。放弃作答 = 认证失败（fail-closed），
      // 会话按断开收尾。
      if (ask.sessionId) {
        // 槽位已失效（超时/已裁定）→ 记「未作答」而不是把 Rust 的内部报错
        // （"no pending prompt ask for 7:1 …"）直接甩给用户看。
        const raw = String(e);
        set((st) => ({
          sessions: patchSession(st.sessions, ask.sessionId, {
            status: "disconnected",
            // 两种「问询已死」的形态都归并为「未作答」：槽位不存在（Rust 侧
            // 超时已回收）与接收端消失（connect 任务被外层超时 drop）。
            lastError:
              raw.includes("no pending prompt ask") || raw.includes("no longer waiting")
                ? PROMPT_TIMEOUT_MARKER
                : raw,
          }),
        }));
      }
    }
  },

  onSessionClosed: (payload) => {
    // 按 rustId 精确匹配（pty-N / local-* / ftpsess-N 同一逻辑）：FTP 文件
    // 会话（robustness 审计 P1）的 rustId 就是 ftpsess-N——Rust 侧心跳探测
    // 失败对它发 ottr://session-closed(closed)，此处自然命中既有重连状态机
    // （reason=closed 走 scheduleReconnect；cancelled/shell_exit 分支不适用）。
    const session = get().sessions.find((s) => s.rustId === payload.id);
    if (!session) return; // 未知会话（已关标签）——忽略
    // 主动关闭（关标签/手动断开）+ 用户主动退出 shell（exit/logout）——不重连
    // （2026-10-16 全面评审 ssh-0：原来 shell 退出与断线共用 Closed，敲 exit
    // 会被静默重开新 shell）。
    if (payload.reason === "shell_exit") {
      // shell 退出（Ask Ottr Task 2；评审 I-1 修复）：后端会话已亡——rustId
      // **就地清空**（SSH exit/logout 与本地 shell 关闭同走此路径），让死会话
      // 三面一起失效：resolveFocusedTerminal（rustId 空闸）、captureAiTarget
      // （抛错）、isAiTargetLive（rustId 失配）。连接代数 +1 保留（真实：旧
      // 连接时代终结）。标签保留、不重连、status 维持 connected（既有钉住
      // ——终端转发通道已关，展示自会收尾）。rustId 清空的副作用核查（评审
      // 要求）：⌘R 插入 / resizeSession / setSessionEncoding / 击键均以
      // rustId 为闸 → 对死会话静默拒绝（原先打到死 rustId 上也只是 Rust
      // 报错被吞，更正确）；纪要（SessionEndInfo）与重连浮层（status 驱动）
      // 不依赖 rustId；monitor 收尾在 Rust 侧 session_down。迟到重复的
      // session-closed 因 rustId 反查不到而忽略（顺带获得幂等）。
      set((st) => ({
        sessions: patchSession(st.sessions, session.id, {
          rustId: null,
          connectionEpoch: currentEpoch(session) + 1,
        }),
      }));
      emitSessionLifecycle(
        "closed",
        get().sessions.find((s) => s.id === session.id) ?? session,
      );
      return;
    }
    if (payload.reason === "cancelled") return;
    if (session.status !== "connected") return; // 手动断开/已在重连——忽略迟到事件
    set((st) => ({
      sessions: patchSession(st.sessions, session.id, { rustId: null }),
    }));
    get().scheduleReconnect(session.id);
  },

  restoreTabs: (hosts) => {
    const ids = loadOpenTabIds();
    let restored = 0;
    for (const hostId of ids) {
      const host = hosts.find((h) => h.id === hostId);
      if (!host) continue; // 主机已删除：跳过（持久化随下次开关标签自愈）
      // restored 标记驱动终端「未连接」横幅 + 重连浮层（2026-10-14 用户反馈：
      // 恢复标签静默空终端 + 光标闪烁被误读为卡死——必须显式给状态与出口）
      get().openTab(host, { autoConnect: false, restored: true, forceNew: true });
      restored++;
    }
    return restored;
  },

  // --- 分屏（Task 8） -------------------------------------------------------

  /** 画布尺寸回写（TerminalArea 布局面）。 */
  setPaneBounds: (tabId, rect) => {
    set((s0) => ({ paneBounds: { ...s0.paneBounds, [tabId]: rect } }));
  },

  splitPane: (tabId, dir) => {
    const st = get();
    const root = st.sessions.find((s) => s.id === tabId && s.paneOf === null);
    const tree = st.trees[tabId];
    if (!root || !tree) return;
    // 数量上限（入口全覆盖：工具行/右键菜单在此前置灰，快捷键/⌘K 走本守卫）
    if (leaves(tree).length >= MAX_PANES) {
      showToast(i18n.t("terminal.splitMax", { max: MAX_PANES }));
      return;
    }
    // 最小尺寸预判：锚点 pane 对半后必须仍有可用宽/高（未知画布尺寸时放行）
    const bounds = st.paneBounds[tabId];
    if (bounds && bounds.w > 0 && bounds.h > 0) {
      const anchor = st.activePane[tabId] ?? tabId;
      const anchorRect = layout(tree, bounds).get(anchor);
      if (anchorRect) {
        const halfW = (anchorRect.w - SPLIT_GAP) / 2;
        const halfH = (anchorRect.h - SPLIT_GAP) / 2;
        const tooSmall =
          dir === "row" ? halfW < MIN_PANE_PX.w : halfH < MIN_PANE_PX.h;
        if (tooSmall) {
          showToast(i18n.t("terminal.splitTooSmall"));
          return;
        }
      }
    }
    const from = st.activePane[tabId] ?? tabId;
    // 聚焦 pane 可能刚被关闭等竞态清掉：回退到树的第一个存活叶
    const anchor = leaves(tree).includes(from) ? from : leaves(tree)[0];
    if (!anchor) return;
    const newId = newSessionId();
    const paneSession: Session = {
      id: newId,
      kind: root.kind, // pane 与标签同源：本地标签分屏 = 再开一个本地 PTY，不按 hostId 连主机
      hostId: root.hostId,
      hostName: root.hostName,
      address: root.address,
      port: root.port,
      username: root.username,
      protocol: root.protocol,
      jumpChainId: root.jumpChainId, // pane 与标签同源（链式归属随根）
      status: "disconnected",
      rustId: null,
      attempt: 0,
      lastError: null,
      nextRetryAt: null,
      paneOf: tabId,
      encodingOverride: root.encodingOverride, // pane 与标签同源（重连派生一致）
      encoding: root.encoding, // 分屏 pane 沿用标签的会话编码
      encodingHint: null,
      isProduction: root.isProduction, // pane 与标签同源（分屏沿用生产标记）
      monitorEnabled: root.monitorEnabled, // pane 与标签同源（监控归属一致）
    };
    set((s0) => ({
      sessions: [...s0.sessions, paneSession],
      trees: { ...s0.trees, [tabId]: splitLeaf(s0.trees[tabId], anchor, newId, dir) },
      activePane: { ...s0.activePane, [tabId]: newId },
    }));
    // 分屏即连同一主机（iTerm 惯例：新 pane 就是新会话）；连接失败走横幅，不连坐原 pane
    deferConnect(newId);
  },

  closePane: (sessionId) => {
    const st = get();
    const session = st.sessions.find((s) => s.id === sessionId);
    if (!session) return;
    const tabId = session.paneOf ?? sessionId; // 根 pane 的关闭 = 关标签
    if (tabId === sessionId) {
      get().closeTab(sessionId);
      return;
    }
    const tree = st.trees[tabId];
    if (!tree) return;
    const next = closeLeaf(tree, sessionId);
    // 会话收尾（同 closeTab 的 pane 部分；定时器/注册表对已清项幂等）
    cancelRetryTimer(sessionId);
    cancelAttachWatchdog(sessionId);
    unregisterSink(sessionId);
    // AI 生命周期（Ask Ottr Task 2）：子 pane 关闭**必须**通知 AI 清理目标/
    // 运行——但刻意不走 emitSessionEnded：pane 关闭不生成会话纪要（Task 7
    // 裁定，纪要只属标签终态），两条钩子在此分道。
    emitSessionLifecycle("closed", session);
    if (session.rustId) {
      void invoke("drop_session", { id: session.rustId }).catch(() => {});
    }
    // 队列里属于该会话的问询：Rust 侧问询会白挂到超时，一并回空答案。
    for (const q of st.promptAskQueue) {
      if (q.sessionId !== sessionId) continue;
      void invoke("kbd_interactive_answer", { askId: q.ask_id, answers: [] }).catch(() => {});
    }
    // 队头接棒（2026-11-08 审计 C3，同 closeTab）：显示中的问询随 pane 消亡
    // 时，幸存会话的排队问询顶上，不空等 Rust 侧 180s 问询超时。
    const survivingQueue = st.promptAskQueue.filter((a) => a.sessionId !== sessionId);
    const promoted =
      st.promptAsk?.sessionId === sessionId && survivingQueue.length > 0
        ? survivingQueue[0]
        : null;
    const promptShowingDoomed = st.promptAsk?.sessionId === sessionId;
    const keyShowingDoomed = st.hostKeyAsk?.sessionId === sessionId;
    if (st.promptAsk?.sessionId === sessionId) {
      void invoke("kbd_interactive_answer", {
        askId: st.promptAsk.ask_id,
        answers: [],
      }).catch(() => {});
      useModalStore.getState().close("promptAsk");
    }
    if (st.hostKeyAsk?.sessionId === sessionId) {
      void invoke("host_key_decision", {
        hostId: st.hostKeyAsk.host_id,
        fingerprint: st.hostKeyAsk.fingerprint,
        accept: false,
      }).catch(() => {});
      useModalStore.getState().close("hostKey");
    }
    // host-key 队列里属于该会话的问询：Rust 侧问询会白挂 60s，一并回拒绝。
    for (const q of st.hostKeyAskQueue) {
      if (q.sessionId !== sessionId) continue;
      void invoke("host_key_decision", {
        hostId: q.host_id,
        fingerprint: q.fingerprint,
        accept: false,
      }).catch(() => {});
    }
    // host-key 队头接棒（2026-11-11 审计，同 closeTab）：显示中的确认框随
    // pane 消亡时，幸存会话的排队问询顶上，不空等 Rust 侧 60s 问询超时。
    const survivingKeyQueue = st.hostKeyAskQueue.filter((a) => a.sessionId !== sessionId);
    const keyPromoted =
      st.hostKeyAsk?.sessionId === sessionId && survivingKeyQueue.length > 0
        ? survivingKeyQueue[0]
        : null;
    set((s0) => ({
      sessions: s0.sessions.filter((s) => s.id !== sessionId),
      searchSessionId: s0.searchSessionId === sessionId ? null : s0.searchSessionId,
      hostKeyAsk: st.hostKeyAsk?.sessionId === sessionId ? keyPromoted : s0.hostKeyAsk,
      hostKeyAskQueue: keyPromoted ? survivingKeyQueue.slice(1) : survivingKeyQueue,
      promptAsk: st.promptAsk?.sessionId === sessionId ? promoted : s0.promptAsk,
      promptAskQueue: promoted ? survivingQueue.slice(1) : survivingQueue,
    }));
    // 显示中的问询随 pane 消亡 → 槽位交接（同 closeTab）。
    if (promptShowingDoomed || keyShowingDoomed) settleAskModal();
    if (next === null) {
      // 树空了（关掉最后一个 pane）→ 标签一并消亡；closeTab 幂等收尾剩余状态
      get().closeTab(tabId);
      return;
    }
    set((s0) => {
      const activePane = { ...s0.activePane };
      if (activePane[tabId] === sessionId) {
        activePane[tabId] = leaves(next)[0] ?? tabId; // 聚焦移交存活 pane
      }
      return { trees: { ...s0.trees, [tabId]: next }, activePane };
    });
  },

  setActivePane: (tabId, sessionId) =>
    set((st) => ({ activePane: { ...st.activePane, [tabId]: sessionId } })),

  setPaneRatio: (tabId, path, ratio) =>
    set((st) => {
      const tree = st.trees[tabId];
      if (!tree) return {};
      return { trees: { ...st.trees, [tabId]: setRatioAt(tree, path, ratio) } };
    }),

  openSearch: (sessionId) => set({ searchSessionId: sessionId }),

  insertToFocusedPane: (text) => {
    const st = get();
    const focused =
      st.activeId != null ? (st.activePane[st.activeId] ?? st.activeId) : null;
    const session = st.sessions.find((s) => s.id === focused);
    if (!session?.rustId) return; // 无活动终端/未连接：无处插入（静默）
    noteExternalInput(session.id); // 非按键外部写入：终端灰色建议当场作废
    void invoke("write_session", {
      id: session.rustId,
      bytes: Array.from(new TextEncoder().encode(text)),
    }).catch(() => {}); // 写失败（会话刚断）静默——同击键路径的容错口径
  },

  // --- 会话编码（Task 9，A9） -----------------------------------------------

  setSessionEncoding: (id, encoding) => {
    set((st) => ({
      sessions: patchSession(st.sessions, id, { encoding, encodingHint: null }),
    }));
    const session = get().sessions.find((s) => s.id === id);
    if (!session?.rustId) return; // 未连接：只记状态，connect 成功后统一下发
    void invoke<string>("set_session_encoding", { id: session.rustId, encoding })
      .then((flushed) => {
        // 残字结算文本（切换瞬间的批尾不完整序列，通常为空）写回终端——字节永不静默丢弃
        if (flushed) {
          sinks.get(id)?.write(new TextEncoder().encode(flushed));
        }
      })
      .catch(() => {});
  },

  onEncodingHint: (payload) => {
    // 挂账（fix 1/5 评审记录，不实现）：hint 事件与 connect resolve 存在理论
    // 竞态——探测任务在 attach 成功后 spawn，但 emit 若先于前端 rustId 落地，
    // 会被下方「未知会话」分支静默丢弃（该轮提示不弹，无重试）。概率极低
    // （同一 attach 完成事件的两条 IPC，事件通道通常后到）；若实测可复现，
    // 兜底方案 = 按 hostId 反查（payload 无 hostId，需 Rust 侧补字段）。
    const session = get().sessions.find((s) => s.rustId === payload.id);
    if (!session) return; // 未知会话（已关标签）——忽略
    if (session.encoding !== "utf-8") return; // 已在非 UTF-8 编码，无需提示
    if (loadDismissedEncodingHosts().includes(session.hostId)) return; // 同 host 一次性可关
    set((st) => ({
      sessions: patchSession(st.sessions, session.id, {
        encodingHint: parseSessionEncoding(payload.encoding) ?? "gbk",
      }),
    }));
  },

  acceptEncodingHint: (id) => {
    const session = get().sessions.find((s) => s.id === id);
    if (!session?.encodingHint) return;
    const encoding = session.encodingHint;
    persistDismissedEncodingHosts([
      ...new Set([...loadDismissedEncodingHosts(), session.hostId]),
    ]);
    get().setSessionEncoding(id, encoding);
  },

  dismissEncodingHint: (id) => {
    const session = get().sessions.find((s) => s.id === id);
    if (!session) return;
    persistDismissedEncodingHosts([
      ...new Set([...loadDismissedEncodingHosts(), session.hostId]),
    ]);
    set((st) => ({
      sessions: patchSession(st.sessions, id, { encodingHint: null }),
    }));
  },
}));

// --- generation 守卫 ---------------------------------------------------------
// 每次连接/手动断开递增；在途 attach 解析时代数不符即丢弃（StrictMode 双挂载、
// 手动断开竞态、重连期间旧 connect 迟到成功——都不允许覆盖当前状态）。
const generations = new Map<string, number>();
function bumpGeneration(id: string): number {
  const next = (generations.get(id) ?? 0) + 1;
  generations.set(id, next);
  return next;
}
