// Ask Ottr 悬浮球（Ask Ottr Task 4）：终端视图里的常驻 AI 提问入口。
//
// 【可见性门（全部订阅，隐藏即卸载——卸载的按钮不可聚焦，符合 a11y 门）】
//   mainView === terminal ∧ orb 开（enabled === true；null 未加载也隐藏防闪）
//   ∧ 聚焦 pane 有活目标（resolveFocusedTerminal + captureAiTarget +
//     isAiTargetLive 五元复检——无回退是 Task 2 的铁律，球绝不替用户挑会话）
//   ∧ 聚焦会话 AI 面板未开（request == null——面板头是入口，不摆第二颗球）
//   ∧ 无弹窗（modalStore.active == null）∧ 未锁定 ∧ vault 初始化就绪
//   ∧ 无 Otty 时刻在场（ottyStore.current == null）∧ 无 toast 在场
//     （toastStore.toasts 空）——plan「与 Toast、Otty 装饰动画避让」裁定 =
//     同一卸载路径让位（z150 覆盖层在场时不摆功能性控件；两者都是瞬态，
//     清场即自动回归，不做安全区数学）。
//
// 【拖拽】Pointer Events + setPointerCapture + window 级跟踪（捕获被夺仍能收
// 尾）；位移 <6px 视为点击（打开），≥6px 进拖拽态（实时吸附最近边），抬起
// 持久化边+分数并**吞掉紧随的 click**；pointercancel / lostpointercapture 一律
// 取消（不打开不持久化）。位置 = 边 + 分数（本机 localStorage，见 orbStore），
// 渲染时按 app-shell 矩形换算像素并钳制——窗口 resize 后分数天然比例适配，
// 极小视口由 orbPointFor 的终钳兜底；底部保留 ORB_BOTTOM_RESERVE 给终端输入
// 区，贴底不压输入行。
//
// 【静态铁律】闲置球零动画（无漂浮/呼吸）；hover/按压仅 --dur-fast 过渡。
// 琥珀问号徽标是品牌允许的点缀（Otty 在场必有 Amber），纯装饰 aria-hidden。
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useWorkspaceStore } from "../workspace/workspaceStore";
import { useModalStore } from "../ui/modalStore";
import { useOttyStore } from "../ui/otty/ottyStore";
import { showToast, useToastStore } from "../ui/toastStore";
import { useVaultLockStore } from "../security/VaultLockStore";
import { useVaultInitGate } from "../security/VaultInitGate";
import { useSessionStore } from "../session/SessionStore";
import { captureAiTarget, isAiTargetLive, isTerminalSession, resolveFocusedTerminal } from "../session/aiTarget";
import { useAiStore } from "./aiStore";
import { ORB_DEFAULT_POSITION, useOrbStore, type OrbEdge, type OrbPosition } from "./orbStore";
import { OttyMark } from "../ui/otty/OttyMark";

/** 球直径（44px 命中面）与 32px 微缩 mark（32-ask-orb.css 同值，改两处同步）。 */
export const ORB_SIZE = 44;
/** 距 app-shell 可拖拽域边缘的保持距。 */
export const ORB_MARGIN = 8;
/** 底部安全垫：贴底/贴侧时给终端输入行留出的空间（拖拽时按 app-shell 实测
 * 矩形参与钳制；极小视口挤不下时由终钳保证球仍在域内）。 */
export const ORB_BOTTOM_RESERVE = 48;
/** 拖拽激活阈值（px）：小于它 = 手抖，视为点击。 */
export const ORB_DRAG_THRESHOLD = 6;

/** app-shell 可拖拽域矩形。 */
export interface OrbRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** app-body 实测矩形（jsdom/无布局兜底 window 尺寸）。域收窄到 app-body
 *  （2026-11 审计）：app-shell 含 40px 顶栏——此前球可拖到顶栏上方、与顶栏
 *  按钮同层重叠（z 同为 40 后绘者在上）挡住点击；body 不含顶栏，球的活动
 *  域天然在顶栏之下。 */
function measureShell(): OrbRect {
  const el = document.querySelector(".app-body");
  const r = el?.getBoundingClientRect();
  if (!r || (r.width === 0 && r.height === 0)) {
    return { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
  }
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}

/** 位置 → 球左上角像素（含终钳：极小视口下 reserve 挤不进也不出界）。 */
export function orbPointFor(pos: OrbPosition, rect: OrbRect): { x: number; y: number } {
  const runX = Math.max(0, rect.width - ORB_SIZE - ORB_MARGIN * 2);
  const runY = Math.max(0, rect.height - ORB_SIZE - ORB_MARGIN * 2 - ORB_BOTTOM_RESERVE);
  const f = clamp01(pos.fraction);
  let x: number;
  let y: number;
  switch (pos.edge) {
    case "left":
      x = rect.left + ORB_MARGIN;
      y = rect.top + ORB_MARGIN + f * runY;
      break;
    case "right":
      x = rect.left + rect.width - ORB_SIZE - ORB_MARGIN;
      y = rect.top + ORB_MARGIN + f * runY;
      break;
    case "top":
      x = rect.left + ORB_MARGIN + f * runX;
      y = rect.top + ORB_MARGIN;
      break;
    case "bottom":
      x = rect.left + ORB_MARGIN + f * runX;
      y = rect.top + rect.height - ORB_SIZE - ORB_MARGIN - ORB_BOTTOM_RESERVE;
      break;
  }
  return {
    x: clamp(x, rect.left + ORB_MARGIN, rect.left + rect.width - ORB_MARGIN - ORB_SIZE),
    y: clamp(y, rect.top + ORB_MARGIN, rect.top + rect.height - ORB_MARGIN - ORB_SIZE),
  };
}

/** 球左上角 → 最近边吸附位置（边缘锚定的唯一归一口径）。 */
export function snapToEdge(px: number, py: number, rect: OrbRect): OrbPosition {
  const cx = px + ORB_SIZE / 2;
  const cy = py + ORB_SIZE / 2;
  const dist: Record<OrbEdge, number> = {
    left: cx - rect.left,
    right: rect.left + rect.width - cx,
    top: cy - rect.top,
    bottom: rect.top + rect.height - cy,
  };
  let edge: OrbEdge = "left";
  for (const e of ["right", "top", "bottom"] as const) {
    if (dist[e] < dist[edge]) edge = e;
  }
  const runX = Math.max(0, rect.width - ORB_SIZE - ORB_MARGIN * 2);
  const runY = Math.max(0, rect.height - ORB_SIZE - ORB_MARGIN * 2 - ORB_BOTTOM_RESERVE);
  const fraction =
    edge === "left" || edge === "right"
      ? clamp01((cy - rect.top - ORB_MARGIN) / (runY || 1))
      : clamp01((cx - rect.left - ORB_MARGIN) / (runX || 1));
  return { edge, fraction };
}

interface Gesture {
  startX: number;
  startY: number;
  baseX: number;
  baseY: number;
  rect: OrbRect;
}

export function AskOttrOrb({ onAsk }: { onAsk: () => void }) {
  const { t } = useTranslation();
  // --- 可见性门（各 store 独立订阅；App 同款读法） ---
  const mainView = useWorkspaceStore((s) => s.mainView);
  const orbEnabled = useOrbStore((s) => s.enabled);
  const orbDismissed = useOrbStore((s) => s.dismissed);
  const orbPosition = useOrbStore((s) => s.position);
  const activeModal = useModalStore((s) => s.active);
  const lockPhase = useVaultLockStore((s) => s.phase);
  const initPhase = useVaultInitGate((s) => s.phase);
  const focused = useSessionStore((s) => resolveFocusedTerminal(s));
  // 聚焦会话原貌（只滤 ftp/ftps 纯文件会话，不滤连接态）：未连接置灰态的判定面。
  const focusedAny = useSessionStore((s) => {
    const id = s.activeId != null ? (s.activePane[s.activeId] ?? s.activeId) : null;
    if (id == null) return null;
    const session = s.sessions.find((x) => x.id === id);
    return session != null && isTerminalSession(session) ? session : null;
  });
  const target = useMemo(() => (focused ? captureAiTarget(focused) : null), [focused]);
  const targetLive = useSessionStore((s) => (target ? isAiTargetLive(target, s) : false));
  const panelOpen = useAiStore((s) =>
    focused != null ? s.sessions[focused.id]?.request != null : false,
  );
  // 避让门（plan Task 4「与 Toast、Otty 装饰动画避让」，控制器裁定 = 让位卸载）：
  // 两者都是 z150 覆盖层，在场即让（瞬态——清场自动回归，不做安全区数学）。
  const ottyMomentActive = useOttyStore((s) => s.current !== null);
  const toastVisible = useToastStore((s) => s.toasts.length > 0);

  // --- 拖拽状态 ---
  const [dragging, setDragging] = useState(false);
  const [dragPos, setDragPos] = useState<OrbPosition | null>(null);
  const draggingRef = useRef(false);
  const dragPosRef = useRef<OrbPosition | null>(null);
  const gestureRef = useRef<Gesture | null>(null);
  const suppressedRef = useRef(false);
  // resize 触发重渲染（位置按矩形重算——fraction 天然比例适配）
  const [, bump] = useReducer((c: number) => c + 1, 0);
  useEffect(() => {
    window.addEventListener("resize", bump);
    return () => window.removeEventListener("resize", bump);
  }, [bump]);
  // app-body 自身尺寸变化同样要重算（2026-12-04 全项目审计）：侧栏展开/收起/
  // 拖宽只改 app-body 的矩形，不触发 window resize——左贴边的球会留在旧像素
  // 位（悬在终端区里，或压在刚展开的侧栏上），直到某次无关的重渲染才归位。
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return; // jsdom / 旧内核
    const el = document.querySelector(".app-body");
    if (!el) return;
    const observer = new ResizeObserver(() => bump());
    observer.observe(el);
    return () => observer.disconnect();
  }, [bump]);

  // window 级跟踪（捕获被夺/指针滑出按钮仍收尾；jsdom 经冒泡同样命中）。
  // 四个处理器必须恒为同一实例（useCallback []）：pointerdown 挂上的监听与
  // cleanupGesture 摘除的是同一组引用，重渲染不产生悬挂监听。它们只读 ref 与
  // React 稳定 setter，闭包不持过期状态。
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 引用同级 useCallback 常量，见上
  const cleanupGesture = useCallback(() => {
    window.removeEventListener("pointermove", onWindowMove);
    window.removeEventListener("pointerup", onWindowUp);
    window.removeEventListener("pointercancel", onWindowCancel);
    window.removeEventListener("lostpointercapture", onWindowCancel);
  }, []);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const onWindowMove = useCallback((e: PointerEvent): void => {
    const g = gestureRef.current;
    if (!g) return;
    const dx = e.clientX - g.startX;
    const dy = e.clientY - g.startY;
    if (!draggingRef.current) {
      if (Math.hypot(dx, dy) < ORB_DRAG_THRESHOLD) return;
      draggingRef.current = true;
      setDragging(true);
    }
    const nx = clamp(
      g.baseX + dx,
      g.rect.left + ORB_MARGIN,
      g.rect.left + g.rect.width - ORB_MARGIN - ORB_SIZE,
    );
    const ny = clamp(
      g.baseY + dy,
      g.rect.top + ORB_MARGIN,
      g.rect.top + g.rect.height - ORB_MARGIN - ORB_SIZE,
    );
    const next = snapToEdge(nx, ny, g.rect);
    dragPosRef.current = next;
    setDragPos(next);
  }, []);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const onWindowUp = useCallback((_e: PointerEvent): void => {
    const g = gestureRef.current;
    cleanupGesture();
    gestureRef.current = null;
    if (!g) return;
    if (draggingRef.current) {
      draggingRef.current = false;
      setDragging(false);
      // 拖过的抬起：落库 + 吞掉真浏览器紧随的 click（不开面板）
      suppressedRef.current = true;
      const final = dragPosRef.current;
      dragPosRef.current = null;
      setDragPos(null);
      if (final) useOrbStore.getState().setPosition(final);
    }
  }, [cleanupGesture]);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const onWindowCancel = useCallback((): void => {
    if (!gestureRef.current && !draggingRef.current) return; // 正常抬起后的 lostcapture 尾音
    cleanupGesture();
    gestureRef.current = null;
    draggingRef.current = false;
    setDragging(false);
    dragPosRef.current = null;
    setDragPos(null);
    suppressedRef.current = true; // 取消 ≠ 点击
  }, [cleanupGesture]);

  // 手势监听随卸载收尾（拖拽中途弹窗顶掉球等场景不留全局监听）
  useEffect(() => cleanupGesture, [cleanupGesture]);

  // 未连接置灰态（2026-12-04 用户报障「悬浮球自动消失且重置/开关均无法唤回」
  // 的根因）：聚焦的是终端会话但尚未连接（重启恢复未自动重连 / 掉线重连中 /
  // 等待提问应答）时，活目标门为关——此前球**整颗卸载**，而这块与悬浮球自身
  // 设置毫无关系，设置里反复开关/重置自然「唤不回」；终端又看起来一切正常，
  // 用户视角＝球凭空消失且坏了。现改为：球留在原位，置灰 + 停用 + 悬停说明，
  // 连接成功原地恢复可用。空态/ftp 等真正无终端会话的形态仍卸载（不摆无意义控件）。
  const dimmed = focusedAny != null && (!target || !targetLive);
  if (
    mainView !== "terminal" ||
    orbEnabled !== true ||
    orbDismissed ||
    panelOpen ||
    activeModal !== null ||
    lockPhase === "locked" ||
    initPhase !== "ready" ||
    ottyMomentActive ||
    toastVisible
  ) {
    return null; // 隐藏即卸载：不留可聚焦的幽灵按钮
  }
  if (!target || !targetLive) {
    if (!dimmed) return null; // 无聚焦终端会话（空态/ftp/聚焦失效）：不摆球
  }

  const pos = dragPos ?? orbPosition ?? ORB_DEFAULT_POSITION;
  const { x, y } = orbPointFor(pos, measureShell());
  const label = dimmed ? t("ai.orbDisconnectedTitle") : t("ai.orbLabel");

  return (
    // 包裹层（2026-11-27「主动关闭后就没了」修复）：定位（left/top）与 z 层
    // 上移到 wrap，球本体收进层内；隐藏 ✕ 是 wrap 里的第二个真按钮（嵌套
    // button 非法 HTML，故分层）——hover/focus 显示，隐藏 = 会话级 dismissed
    // （重启恢复；持久开关仍只有设置页）。位置数学（orbPointFor/钳制）不变。
    <div
      className={dragging ? "ask-orb-wrap dragging" : "ask-orb-wrap"}
      style={{ left: x, top: y }}
      data-disconnected={dimmed ? "true" : undefined}
      // 置灰说明同时挂在包裹层：Chromium 系（Windows WebView2）不给 disabled
      // 按钮派发鼠标事件，按钮自己的 title 悬停不出来——包裹层兜住。
      title={dimmed ? label : undefined}
    >
      <button
        type="button"
        className="ask-orb"
        data-testid="ask-ottr-orb"
        aria-label={label}
        title={label}
        disabled={dimmed}
        onPointerDown={(e) => {
          if (dimmed) return;
          const rect = measureShell();
          const base = orbPointFor(dragPos ?? orbPosition ?? ORB_DEFAULT_POSITION, rect);
          gestureRef.current = {
            startX: e.clientX,
            startY: e.clientY,
            baseX: base.x,
            baseY: base.y,
            rect,
          };
          suppressedRef.current = false; // 新手势重置吞咽旗标（键盘点击不受上次取消拖累）
          // 捕获 + window 双保险：真内核指针滑出仍归球管；jsdom 走冒泡路径。
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            // 捕获不可用（旧内核）：window 监听已覆盖
          }
          window.addEventListener("pointermove", onWindowMove);
          window.addEventListener("pointerup", onWindowUp);
          window.addEventListener("pointercancel", onWindowCancel);
          window.addEventListener("lostpointercapture", onWindowCancel);
        }}
        onClick={() => {
          if (suppressedRef.current) {
            suppressedRef.current = false;
            return; // 拖拽/取消后的 click 一律吞咽
          }
          onAsk();
        }}
        onKeyDown={(e) => {
          // 键盘激活不受上一手势吞咽旗标拖累
          if (e.key === "Enter" || e.key === " ") suppressedRef.current = false;
        }}
      >
        <OttyMark size={32} />
        <span className="ask-orb-badge" aria-hidden="true">
          ?
        </span>
      </button>
      {/* 置灰态不渲染 ✕：球本就不可用，再「隐藏」一次只会让重连后球被
          dismissed 挡住（恢复面又少一条路）。 */}
      {!dimmed && (
        <button
          type="button"
          className="ask-orb-close"
          data-testid="ask-ottr-orb-hide"
          aria-label={t("ai.orbHide")}
          title={t("ai.orbHide")}
          onClick={() => {
            // 会话级隐藏 + 一条引导 toast（「怎么再打开」的可发现性答案）；
            // 持久开关不被触碰（vault 真源不动）。
            useOrbStore.getState().setDismissed(true);
            showToast(t("ai.orbHiddenToast"));
          }}
        >
          <span aria-hidden="true">✕</span>
        </button>
      )}
    </div>
  );
}
