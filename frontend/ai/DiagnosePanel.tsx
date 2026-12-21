// DiagnosePanel（Task 13，核心卖点 UI）：侧栏流式「原因 / 修复命令」。
// * 诊断（exit_code≠0 自动开）与选中解释（右键）共用本面板；
// * 流式渲染：普通文本 + ``` 代码块两种块——代码块带「插入终端」按钮 =
//   danger 分级标注（classify）+ 分档确认（green 直插 / yellow 确认 /
//   red 二次确认红字），插入 = scope 通道 ai_scope_insert（一次性 actionId；
//   Task 3 插入隔离）——生成于哪个终端就只能插回哪个终端，跨目标禁用并给
//   「回到原终端」affordance。代码块行组件已抽为公共 InsertRow（Phase 2 B1：
//   ⌘J NL 命令条共用同一危险确认状态机——安全面单一来源）；
// * 脱敏口径（fix 1/5 M-1 定案）：面板命令区显示**原文**（本地行为，明文不出
//   本机）；发送给模型的请求体**按规则脱敏，可能漏报**（aiStore.run 内 redact 后才装配
//   messages——见 aiStore 步骤 3），面板以「已脱敏 N 处」标注外发侧命中；
// * 错误面：noProvider/noKey → 「去设置」按钮（App 注入 openSettings）；
//   request → 端点错误原文 + 重试；abort → 停止按钮（AbortController）；
// * 头部身份（Task 3）：主机 + provider/model + 后端捕获的账号@端点（scope）+
//   PROD 徽标 + 连接失效标记；重连换代 → 旧对话只读横幅（历史可见）。
import { Fragment, useEffect, useRef, useState, type ClipboardEvent } from "react";
import { useTranslation } from "react-i18next";
import i18n from "../i18n";
import { useAiStore, useSessionAi } from "./aiStore";
import { AI_PROVIDERS_CHANGED_EVENT, resolveProvider } from "./settings";
import type { ProviderMeta } from "./openai";
import { vaultApi } from "../vault/api";
import { CodeBlockRow, defaultInserter, type InsertTarget, type TerminalInserter } from "./InsertRow";
import { CopyButton } from "./CopyButton";
import { MarkdownText } from "./Markdown";
import { isAiTargetLive } from "../session/aiTarget";
import { useSessionStore } from "../session/SessionStore";
import { useTerminalFocus } from "../terminal/terminalFocus";
import {
  DEFAULT_AI_EXEC_MODE,
  awaitingPlanSteps,
  isAwaitingConfirmation,
  needsModeUpgrade,
  planStepsOf,
  type AiExecMode,
  type PlanStep,
  type PlanStepStatus,
} from "./aiModes";
import { HOST_TOOL_PREFIX } from "./mcpTools";
import { aiScopeHeading } from "./scopeLabel";
// 附件（2026-12-18 用户需求「支持粘贴、拖入和选择图片与文本类文件」）：
// 界面块在 attachmentsUi，加入动作在 attachActions，拖放订阅在 fileDrop。
import { fileExt, pathBaseName, summarizeDroppedPaths } from "./attachments";
import { addClipboardImage, addDroppedPaths, addFiles } from "./attachActions";
import { subscribeFileDrop } from "./fileDrop";
import { AttachmentPicker, AttachmentStrip, BubbleAttachments, DropOverlay, type DropHoverInfo } from "./attachmentsUi";
import { CompactionDivider } from "./CompactionDivider";

/** 工具返回文本在面板里的显示上限（**发给模型的完整文本不截断**——
 *  截断只发生在渲染面；MCP 侧本身有 1 MiB 上限）。 */
export const TOOL_RESULT_DISPLAY_LIMIT = 2000;

/** 工具返回文本的截断展示（超限则补「…（已截断）」）。 */
export function truncateToolResult(text: string, limit = TOOL_RESULT_DISPLAY_LIMIT): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}${i18n.t("ai.tool.truncated")}`;
}

/** 从 markdown 形态的回复中提取 ``` 围栏代码块（位置 + 内容），供插终端按钮。 */
export interface AnswerCodeBlock {
  code: string;
}

export function extractCodeBlocks(answer: string): AnswerCodeBlock[] {
  const blocks: AnswerCodeBlock[] = [];
  const re = /```[^\n]*\n([\s\S]*?)(?:```|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(answer)) !== null) {
    const code = m[1].replace(/\r?\n$/, "");
    if (code.trim() !== "") blocks.push({ code });
  }
  return blocks;
}

/** 回复渲染：按围栏代码块切分（流式过程中未闭合的尾部代码块也即时呈现）。
 *  binding 在位 = scope 通道（每个代码块按序号领一次性 actionId）；缺省 =
 *  legacy rustId 直写通道。 */
export function AnswerView({
  answer,
  rustId,
  binding = null,
  inserter,
  disabled = false,
  onInserted,
}: {
  answer: string;
  rustId: string | null;
  /** 本轮 run 的插入绑定（target + scopeId + runId）；null = legacy 通道。 */
  binding?: { target: InsertTarget["target"]; scopeId: string; runId: string } | null;
  inserter: TerminalInserter;
  disabled?: boolean;
  /** 插入成功回调（焦点交还 xterm；本面板仅在终端视图挂载，无需切视图）。 */
  onInserted?: () => void;
}) {
  const parts: { kind: "text" | "code"; content: string }[] = [];
  const re = /```[^\n]*\n([\s\S]*?)(?:```|$)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(answer)) !== null) {
    if (m.index > last) parts.push({ kind: "text", content: answer.slice(last, m.index) });
    parts.push({ kind: "code", content: m[1].replace(/\r?\n$/, "") });
    last = m.index + m[0].length;
  }
  if (last < answer.length) parts.push({ kind: "text", content: answer.slice(last) });

  let codeIndex = -1;
  return (
    <div className="ai-answer" data-testid="ai-answer">
      {parts.map((p, i) => {
        if (p.kind === "text") return <MarkdownText key={i} content={p.content} />;
        codeIndex += 1;
        const insertTarget: InsertTarget | null = binding
          ? { ...binding, blockIndex: codeIndex }
          : null;
        return (
          <CodeBlockRow
            key={i}
            code={p.content}
            rustId={rustId}
            insertTarget={insertTarget}
            inserter={inserter}
            disabled={disabled}
            onInserted={onInserted}
          />
        );
      })}
    </div>
  );
}

export function DiagnosePanel({
  sessionId,
  onOpenSettings,
  inserter = defaultInserter,
}: {
  /** 面板所属会话（方案 A 会话作用域：读写都落自己那份切片）。 */
  sessionId: string;
  onOpenSettings: () => void;
  inserter?: TerminalInserter;
}) {
  const { t } = useTranslation();
  const slice = useSessionAi(sessionId);
  const {
    request,
    status,
    answer,
    errorKind,
    error,
    redactions,
    settingsUsed,
    usage,
    modelUsed,
    elapsedMs,
    messages,
    target,
    scope,
    draft,
    conversationReadonly,
  } = slice;
  // 执行模式（2026-11-04 第一步）：会话级，缺省 = plan（只产计划、不执行）。
  const mode: AiExecMode = slice.mode ?? DEFAULT_AI_EXEC_MODE;
  // 计划步骤清单（plan 模式下登记的执行类动作；跨 run 累积、按命令去重）。
  const planSteps = planStepsOf(slice);
  // Manual 档（第二步）：待确认的执行步骤（登记后既没执行也没拒绝）。
  const awaitingSteps = awaitingPlanSteps(slice);
  // plan 档登记的步骤（后端按**登记时的档位**判定执行权 → plan 档登记的执行
  // 不了；手动档点「执行」时先由后端升档）。
  const manualMode = mode === "manual";
  /** 自动档降级待确认的步骤（登记为手动档）——只在自动档下算待确认。 */
  const hasDowngradedStep =
    mode === "auto" &&
    planSteps.some((s) => (s.registeredMode ?? "plan") === "manual" && s.status === "planned");
  /** 内联执行卡输出展开覆盖表：默认成功态收起（紧凑一行）、失败态展开；用户手动点切换后以手动为准。 */
  const [expandedSteps, setExpandedSteps] = useState<Record<string, boolean>>({});
  /** 只读主机工具 / 外部 MCP 工具输出展开覆盖表：默认收起，点开看完整内容。 */
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  /** 面板元素（拖入的位置判定：落点是否在面板内）。 */
  const panelRef = useRef<HTMLElement>(null);
  /** 拖到面板上时的悬停层内容；null = 没有拖入在进行。 */
  const [dropHover, setDropHover] = useState<DropHoverInfo | null>(null);
  // 拖入（2026-12-18 附件功能）：框架的拖放事件给的是文件路径与页面坐标。
  // 只有落点在面板内才接——同一个窗口里别处的拖放（主机树拖拽换组等）与它无关。
  // ★ 本 effect 必须留在 `if (!sessionId || !request) return null` **之前**（hook 顺序）。
  useEffect(() => {
    if (!sessionId) return;
    let disposed = false;
    let stop: (() => void) | null = null;
    const inside = (x: number, y: number): boolean => {
      const panel = panelRef.current;
      if (!panel) return false;
      const hit = document.elementFromPoint(x, y);
      return hit != null && panel.contains(hit);
    };
    void subscribeFileDrop((event) => {
      if (event.type === "leave") {
        setDropHover(null);
        return;
      }
      if (event.type === "drop") {
        setDropHover(null);
        if (inside(event.x, event.y)) void addDroppedPaths(sessionId, event.paths);
        return;
      }
      if (!inside(event.x, event.y)) {
        setDropHover(null);
        return;
      }
      if (event.type !== "enter") return; // over：悬停层内容不变
      const summary = summarizeDroppedPaths(event.paths);
      const names = (paths: string[]) => paths.map(pathBaseName).join("、");
      const skipped = [...summary.textFiles, ...summary.others];
      setDropHover({
        title:
          summary.images.length > 0
            ? t("ai.attach.dropTitle", { n: summary.images.length })
            : t("ai.attach.dropNone"),
        skip: skipped.length > 0 ? t("ai.attach.dropSkip", { names: names(skipped) }) : null,
        images: summary.images.length > 0,
      });
    }).then((unlisten) => {
      if (disposed) unlisten();
      else stop = unlisten;
    });
    return () => {
      disposed = true;
      stop?.();
    };
  }, [sessionId, t]);
  useEffect(() => {
    setExpandedSteps({});
    setExpandedTools({});
  }, [slice.conversationId]);
  /** 步骤状态文案（五态：待执行 / 执行中 / 已完成 / 失败 / 已拒绝）。 */
  const planStatusText = (status: PlanStepStatus): string => {
    if (status === "executing") return t("ai.plan.statusExecuting");
    if (status === "done") return t("ai.plan.statusDone");
    if (status === "failed") return t("ai.plan.statusFailed");
    if (status === "rejected") return t("ai.plan.statusRejected");
    return t("ai.plan.statusPlanned");
  };
  // 待确认的工具调用（批次五 P2）：模型发起、**用户点执行才真跑**。
  const pendingToolCalls = slice.pendingToolCalls ?? [];
  const runningToolCallId = slice.runningToolCallId ?? null;
  // 会话面（PROD 徽标；目标存活态随会话表变化重渲染）
  const session = useSessionStore((s) => s.sessions.find((x) => x.id === sessionId));
  const sessions = useSessionStore((s) => s.sessions);
  // 目标失活（断开/shell_exit/重连换代）→ 头部标记 + 插入面全禁（scope 已撤）
  const targetDead = target != null && !isAiTargetLive(target, {
    activeId: null,
    activePane: {},
    sessions,
  });
  // 追问草稿在 store（面板关闭保留；Task 3 对话语义）
  const setDraft = useAiStore((s) => s.patchDraft);
  const newConversation = useAiStore((s) => s.newConversation);

  // 插入成功：焦点交还 xterm——2026-10-16 用户反馈「插完还得再点一下才能执行」。
  // 定向请求（Task 2 terminalFocus）：指名绑定 pane 的终端响应，用户若已切走
  // 则不抢焦点。
  const onInserted = () => useTerminalFocus.getState().request(sessionId);

  // 展示用轮次：正常走 messages；**兜底**——messages 为空但 answer 非空时，
  // 把 answer 当作单条 assistant 轮（会话状态可能来自旧路径/恢复）。
  const threadTurns =
    messages.length > 0
      ? messages
      : answer !== ""
        ? [{ role: "assistant" as const, content: answer }]
        : [];

  // 最后一条助手消息的下标 = 流式进行中的那一轮（插入钮禁用只作用于它）。
  let lastAssistantIdx = -1;
  for (let i = 0; i < threadTurns.length; i++) {
    if (threadTurns[i].role === "assistant") lastAssistantIdx = i;
  }

  // 「待看」徽标口径：面板渲染 = 用户已看到（MainArea 只在所属会话激活时
  // 挂载本组件，key=sessionId——切走再切回会重挂并再次 markSeen，无害）。
  // 依赖必须含 request：本组件在终端视图无条件挂载（内部才判 null）——
  // 同会话首失败时 request 从无到有，依赖不变则 effect 不重跑，徽标常驻
  // （真机验收 2026-10-19 抓到的漏标记时序）。
  /** 追问输入条：面板打开时自动聚焦（真机 2026-11-03 验收发现焦点留在终端）。 */
  const inputRef = useRef<HTMLTextAreaElement>(null);

  /** 对话流滚动跟随（2026-11-12 用户报障「消息显示逻辑一会上面一会下面」
   *  的另一半）：此前完全没有滚动跟随——长对话里新回复落在折线以下，界面
   *  上「什么都没发生」。现在：新消息/流式增长时贴到底部；**用户往上翻看
   *  历史时不抢滚动**（贴底判定），他回到底部才恢复跟随。 */
  const threadRef = useRef<HTMLDivElement>(null);
  const stickBottom = useRef(true);
  /** 是否显示「回到最新」按钮（用户往回翻看历史时出现）。
   *  **浮动按钮**（见 .ai-jump-latest）：不占布局——占布局的形态在出现/
   *  收起的瞬间把对话区压矮/撑高约 30px，用户正在看的内容会跟着跳（review
   *  2026-11-12 自查①：与本次报障同族的「布局打架」）。 */
  const [showJump, setShowJump] = useState(false);
  /** 距底 24px 内算「还在底部」；超出 = 用户主动上翻，停止跟随并亮出按钮。 */
  const syncScrollState = (el: HTMLDivElement) => {
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickBottom.current = gap < 24;
    setShowJump(gap >= 24);
  };
  const onThreadScroll = () => {
    const el = threadRef.current;
    if (el) syncScrollState(el);
  };
  /** 一键回到最新：滚到底 + 恢复自动跟随（此前往上翻了只能一路拖回来）。 */
  const jumpToLatest = () => {
    const el = threadRef.current;
    if (!el) return;
    stickBottom.current = true;
    el.scrollTop = el.scrollHeight;
    setShowJump(false);
  };
  useEffect(() => {
    const el = threadRef.current;
    if (!el) return;
    // 消息骤减（新对话/清空）时内容可能矮于可视区——没有 scroll 事件可依，
    // 显式收起按钮，避免「悬空的回到最新」（review 自查③）。
    if (el.scrollHeight <= el.clientHeight) {
      setShowJump(false);
    }
    if (!stickBottom.current) return;
    el.scrollTop = el.scrollHeight;
  }, [messages, answer, status, pendingToolCalls.length, planSteps.length]);
  // 窗口尺寸变化 → 对话重排、内容变高 → 重新贴底（否则变窄后新消息落到
  // 折线以下，界面上看着「什么都没发生」；2026-11-12 守卫在 900px 窄窗
  // 实测抓到）。用户已上翻历史时不抢滚动。
  useEffect(() => {
    const onResize = () => {
      const el = threadRef.current;
      if (!el || !stickBottom.current) return;
      el.scrollTop = el.scrollHeight;
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  // 内容**异步**变高 → 重新贴底（2026-11-20 性能审计 P2：markdown 渲染器
  // 改为懒加载后，散文内容在状态稳定**之后**才到达——依赖 [answer] 的贴底
  // effect 早已跑完 → 新内容落在折线以下，界面上看着「什么都没发生」；
  // verify-views 守卫的「对话流贴底」断言即由此变红）。
  // MutationObserver 盯对话区的 DOM 变化：任何异步增高（懒加载 chunk、
  // 图片解码、行内码换行）都会重新贴底；用户已上翻历史时不抢滚动。
  useEffect(() => {
    const el = threadRef.current;
    if (!el || typeof MutationObserver === "undefined") return;
    const mo = new MutationObserver(() => {
      if (!stickBottom.current) return;
      const cur = threadRef.current;
      if (!cur) return;
      cur.scrollTop = cur.scrollHeight;
    });
    mo.observe(el, { childList: true, subtree: true, characterData: true });
    return () => mo.disconnect();
  }, []);
  const markSeen = useAiStore((s) => s.markSeen);
  useEffect(() => {
    if (sessionId && request) markSeen(sessionId);
  }, [sessionId, request, markSeen]);

  const abort = useAiStore((s) => s.abort);
  const run = useAiStore((s) => s.run);
  const close = useAiStore((s) => s.close);
  const resolveToolCall = useAiStore((s) => s.resolveToolCall);
  const resolvePlanStep = useAiStore((s) => s.resolvePlanStep);
  const interrupt = useAiStore((s) => s.interrupt);
  const setMode = useAiStore((s) => s.setMode);
  const setProvider = useAiStore((s) => s.setProvider);
  // 可选大模型列表（2026-12-03 用户需求：在输入区直接切换大模型）：
  // 面板打开时从 vault 读取当前已配置的 ai_providers，并监听设置页保存广播
  // 实时刷新；测试环境 mock 未返回数组时自动回落 settingsUsed.providers。
  const [vaultProviders, setVaultProviders] = useState<ProviderMeta[] | null>(null);
  useEffect(() => {
    if (!sessionId || !request) return;
    let alive = true;
    const refresh = () => {
      void (async () => {
        try {
          const list = await vaultApi.settings.get<ProviderMeta[]>("ai_providers");
          if (alive && Array.isArray(list)) setVaultProviders(list);
        } catch {
          // 读不到时沿用 settingsUsed 快照，不打断对话
        }
      })();
    };
    refresh();
    window.addEventListener(AI_PROVIDERS_CHANGED_EVENT, refresh);
    return () => {
      alive = false;
      window.removeEventListener(AI_PROVIDERS_CHANGED_EVENT, refresh);
    };
  }, [sessionId, request]);
  // 自动档授权前置闸已移除（2026-11-29 用户裁定）：所有远端主机在对话里
  // 选「自动执行」直接生效；分级闸（red 拒 / 逃逸降级）在后端保留。
  // 本地会话仍不给自动档（后端 auto_exec_scope 拒，本地终端不给 AI 执行权）。

  const running = status === "running";
  const canInterrupt = running && slice.streamStartedRunId === slice.runId && slice.runId != null;
  // 输入禁用面（2026-11-06 A 方案「打断插话」）：**运行中不再禁输入**——
  // 用户随时可以打字，点发送 = 自动停止当前回复 + 插话继续（interrupt）。
  // 其余禁用面不变：
  // * 外部 MCP 工具挂起 / 执行步骤待处置 → 禁（那次模型 tool call 还没被
  //   回答，插新的一轮会让 provider 协议缺 tool 消息，400）；
  // * 旧对话只读 → 禁（续问须新对话）。
  const inputDisabled =
    conversationReadonly ||
    pendingToolCalls.length > 0 ||
    runningToolCallId !== null ||
    slice.runningHostToolCallId != null ||
    awaitingSteps.length > 0 ||
    planSteps.some((step) => step.status === "executing");

  /** 有待处置的项（待确认的工具调用 / 待确认的执行步骤）——输入因此禁用。
   *  2026-11-13 用户报障「AI 回复完以后，输入框怎么无法输入」：禁用原因
   *  必须说清。2026-12-02 起原因直接写进输入框占位符（独立提示行+按钮
   *  被用户当成无关的设置区块）——占位符文案承载同一句 i18n。 */
  const pendingBlocking =
    pendingToolCalls.length > 0 || awaitingSteps.length > 0;

  // **输入框自动聚焦**（2026-11-03 真机验收抓到的缺陷）：主动打开「问 Ottr」
  // 面板后焦点仍留在终端的 xterm textarea —— 用户以为在面板里问，第一句话
  // 却被**打进终端并执行**（真机截图实证）。
  //
  // **命令失败自动诊断不抢焦点**（2026-12-03 用户反馈）：终端命令报错自动弹
  // 出诊断面板时，用户仍在终端里继续敲命令（↑ 改错重跑等），此时自动把
  // 光标拉进 AI 输入框会打断终端输入。仅用户主动打开面板（ask / explain）
  // 才自动聚焦输入框。
  //
  // 实现按 WebKitGTK 的老规矩来：一次性 focus() 会被吞 → rAF 连帧重试，
  // 命中 activeElement 即停（至多 10 帧）。禁用态不抢焦点（用户正在处置
  // 工具调用时抢走输入焦点会打断处置流程）。
  //
  // ★ 本 effect 必须在 `if (!sessionId || !request) return null` **之前**：
  // 早退之后再挂 hook 会让「先渲染 null、后出现 request」这条路径的 hook
  // 数量前后不一致 → React 报 "Rendered more hooks than during the
  // previous render"（2026-11-03 修这个缺陷时踩到）。
  useEffect(() => {
    if (inputDisabled || !request || request.kind === "diagnose") return;
    let raf = 0;
    let tries = 0;
    const tick = () => {
      const el = inputRef.current;
      if (!el) return;
      if (document.activeElement === el) return;
      el.focus();
      if (document.activeElement !== el && ++tries < 10) {
        raf = requestAnimationFrame(tick);
      }
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [sessionId, inputDisabled, request]);

  if (!sessionId || !request) return null;
  // 头部与模型切换器共用的 provider 列表与当前生效项（2026-12-03）：
  // 优先取本会话选定的 providerId，未选或已被禁用/删除时平滑回落首个未禁用项。
  const providers = vaultProviders ?? settingsUsed?.providers ?? [];
  const enabledProviders = providers.filter((p) => p.enabled !== false);
  const active = resolveProvider(providers, slice.providerId);
  // 若多个已启用 provider 配了同名 model，下拉项补挂 provider 名消歧。
  const modelCounts = new Map<string, number>();
  for (const p of enabledProviders) {
    const key = p.model.trim();
    modelCounts.set(key, (modelCounts.get(key) ?? 0) + 1);
  }
  const providerOptionLabel = (p: ProviderMeta): string => {
    const m = p.model.trim();
    if (!m) return p.name;
    return (modelCounts.get(m) ?? 0) > 1 && p.name ? `${m} (${p.name})` : m;
  };
  // 上下文压缩的交界（2026-12-18）：第一条「前面已有被压缩轮」的保留原文的轮——
  // 分隔行画在它前面。被压缩的轮本身照旧显示。
  const compaction = slice.compaction ?? null;
  const compactionBoundary = compaction
    ? messages.findIndex((m, i) => !m.compacted && messages.slice(0, i).some((x) => x.compacted))
    : -1;
  // 插入绑定随轮（scopeId/runId 落在 assistant 轮上）；无 scope 的轮回落
  // legacy 通道（诊断 = 请求的 rustId；绑定目标在场却无 scope → 不回退直写，
  // 避免 Bypass 一次性动作账本）。
  const turnBinding = (m: (typeof messages)[number]) =>
    target && m.scopeId && m.runId
      ? { target, scopeId: m.scopeId, runId: m.runId }
      : null;
  const legacyRustId = target == null && request.kind === "diagnose" ? request.rustId : null;

  // --- 单一时间线整合（2026-12-01 用户反馈：取消「上层对话 + 下层命令区」割裂）---
  // 每条执行步骤按其关联的 tool call id（兜底用 anchorTurnIndex）锚定到发起它的
  // 助手轮下方原地呈现；已被执行卡承载的 `role: "tool"` 气泡不再重复渲染。
  const turnByToolCallId = new Map<string, number>();
  threadTurns.forEach((m, idx) => {
    if (m.role === "assistant" && m.toolCalls) {
      for (const tc of m.toolCalls) {
        turnByToolCallId.set(tc.id, idx);
      }
    }
  });
  const stepsByTurn = new Map<number, PlanStep[]>();
  const unanchoredSteps: PlanStep[] = [];
  const coveredToolCallIds = new Set<string>();
  for (const s of planSteps) {
    const ids = [...(s.originToolCallIds ?? []), ...(s.toolCallIds ?? [])];
    for (const id of ids) coveredToolCallIds.add(id);
    let anchor: number | undefined;
    for (const id of ids) {
      const matched = turnByToolCallId.get(id);
      if (matched !== undefined && (anchor === undefined || matched > anchor)) {
        anchor = matched;
      }
    }
    if (
      anchor === undefined &&
      s.anchorTurnIndex != null &&
      s.anchorTurnIndex >= 0 &&
      s.anchorTurnIndex < threadTurns.length
    ) {
      anchor = s.anchorTurnIndex;
    }
    if (anchor !== undefined) {
      const bucket = stepsByTurn.get(anchor);
      if (bucket) bucket.push(s);
      else stepsByTurn.set(anchor, [s]);
    } else {
      unanchoredSteps.push(s);
    }
  }

  /** 渲染单条内联命令执行卡（待确认 / 执行中 / 已完成默认折叠 / 失败默认展开 / 已拒绝）。 */
  const renderExecStepCard = (s: PlanStep) => {
    const busy = s.status === "executing";
    // 跨步骤互斥（2026-11-08 审计 A1）：已有步骤在执行时，其余待确认钮置灰。
    const otherExecuting = !busy && planSteps.some((x) => x.status === "executing");
    // 自动档降级下来的步骤登记为 manual，必须照常给执行/拒绝钮。
    const stepNeedsConfirm =
      manualMode || (mode === "auto" && (s.registeredMode ?? "plan") === "manual");
    const showActions = stepNeedsConfirm && (s.status === "planned" || busy);
    const showModeHint =
      !manualMode &&
      !hasDowngradedStep &&
      s.status === "planned" &&
      (isAwaitingConfirmation(s) || needsModeUpgrade(s));
    const hasResultDetail = Boolean(
      s.result &&
        (s.result.stdout ||
          s.result.stderr ||
          s.result.error ||
          s.result.timedOut ||
          s.result.truncated),
    );
    // A 方案（2026-12-01 用户确认）：执行成功默认收起成紧凑一行，执行失败默认展开。
    const expanded = expandedSteps[s.id] ?? s.status === "failed";
    const compact = (s.status === "done" && !expanded) || s.status === "rejected";
    const ellipsizeCmd = compact && (hasResultDetail || s.status === "rejected");
    const levelBadge = (
      <span
        className={`ai-level ai-level-${s.danger}`}
        data-testid={`ai-plan-level-${s.id}`}
      >
        {t(
          s.danger === "red"
            ? "ai.levelRed"
            : s.danger === "yellow"
              ? "ai.levelYellow"
              : "ai.levelGreen",
        )}
      </span>
    );
    const statusBadge = (
      <span className="ai-plan-status" data-testid={`ai-plan-status-${s.id}`}>
        {planStatusText(s.status)}
      </span>
    );
    const resultControl =
      s.result &&
      (hasResultDetail ? (
        <button
          type="button"
          className="ai-exec-toggle"
          data-testid={`ai-plan-toggle-${s.id}`}
          aria-expanded={expanded}
          aria-label={`${t("ai.plan.result")}: ${s.command}`}
          onClick={() =>
            setExpandedSteps((prev) => ({ ...prev, [s.id]: !expanded }))
          }
        >
          <span className="ai-plan-exit" data-testid={`ai-plan-exit-summary-${s.id}`}>
            {t("ai.plan.exitCode", { code: s.result.exitCode ?? "-" })}
          </span>
          <span className="ai-exec-chevron" aria-hidden="true">
            {expanded ? "▾" : "▸"}
          </span>
        </button>
      ) : (
        <span className="ai-plan-exit" data-testid={`ai-plan-exit-summary-${s.id}`}>
          {t("ai.plan.exitCode", { code: s.result.exitCode ?? "-" })}
        </span>
      ));
    return (
      <div
        key={s.id}
        className={`ai-exec-card${compact ? " is-compact" : ""}`}
        data-testid={`ai-plan-step-${s.id}`}
        data-danger={s.danger}
        data-status={s.status}
        data-awaiting={showActions ? "true" : undefined}
      >
        <div className="ai-exec-card-head">
          <span
            className="ai-plan-dot"
            data-testid={`ai-plan-dot-${s.id}`}
            data-status={s.status}
            aria-hidden="true"
          />
          <code
            className={`ai-exec-card-cmd${ellipsizeCmd ? " is-ellipsized" : ""}`}
            data-testid={`ai-plan-cmd-${s.id}`}
            title={s.command}
          >
            {s.command}
          </code>
          {!showActions && (
            <>
              {levelBadge}
              {statusBadge}
              {resultControl}
            </>
          )}
        </div>
        {showActions && (
          <div className="ai-exec-card-footer">
            <span className="ai-exec-card-meta">
              {levelBadge}
              {statusBadge}
            </span>
            <span className="ai-plan-actions">
              <button
                type="button"
                className="btn-accent"
                data-testid={`ai-plan-run-${s.id}`}
                disabled={busy || otherExecuting}
                // 无障碍：按钮的可读名带上命令原文——一屏多张卡时，
                // 读屏用户能听出「执行」的是哪一条。
                aria-label={`${busy ? t("ai.plan.running") : t("ai.plan.run")}: ${s.command}`}
                onClick={() => void resolvePlanStep(sessionId, s.id, true)}
              >
                {busy ? t("ai.plan.running") : t("ai.plan.run")}
              </button>
              <button
                type="button"
                data-testid={`ai-plan-reject-${s.id}`}
                disabled={busy || otherExecuting}
                aria-label={`${t("ai.plan.reject")}: ${s.command}`}
                onClick={() => void resolvePlanStep(sessionId, s.id, false)}
              >
                {t("ai.plan.reject")}
              </button>
            </span>
          </div>
        )}
        {showModeHint && (
          <p className="ai-plan-hint" data-testid="ai-plan-mode-hint" role="status">
            {t("ai.plan.switchToManual")}
          </p>
        )}
        {s.result && expanded && (
          // 执行结果就地展示（退出码 + 截断输出）；role=status 让
          // 读屏在结果出现时播报一句。
          <div
            className="ai-plan-result"
            data-testid={`ai-plan-result-${s.id}`}
            role="status"
          >
            <span className="ai-plan-exit" data-testid={`ai-plan-exit-${s.id}`}>
              {t("ai.plan.exitCode", { code: s.result.exitCode ?? "-" })}
            </span>
            {s.result.timedOut && (
              <span className="ai-plan-timeout" data-testid={`ai-plan-timeout-${s.id}`}>
                {t("ai.plan.timedOut")}
              </span>
            )}
            {s.result.error && (
              <span className="ai-plan-error" data-testid={`ai-plan-error-${s.id}`}>
                {s.result.error}
              </span>
            )}
            {s.result.stdout && (
              <div className="ai-copyable">
                <pre className="ai-plan-output" data-testid={`ai-plan-output-${s.id}`}>
                  {s.result.stdout}
                </pre>
                <CopyButton
                  float
                  text={s.result.stdout}
                  testid={`ai-plan-output-copy-${s.id}`}
                />
              </div>
            )}
            {s.result.stderr && (
              <div className="ai-copyable">
                <pre className="ai-plan-output" data-testid={`ai-plan-stderr-${s.id}`}>
                  {s.result.stderr}
                </pre>
                <CopyButton
                  float
                  text={s.result.stderr}
                  testid={`ai-plan-stderr-copy-${s.id}`}
                />
              </div>
            )}
            {s.result.truncated && (
              <span className="ai-plan-truncated" data-testid={`ai-plan-truncated-${s.id}`}>
                {t("ai.tool.truncated")}
              </span>
            )}
          </div>
        )}
      </div>
    );
  };

  // 发送（2026-12-18 附件功能）：文字与待发区的附件一起发；只有附件、没有文字
  // 也能发（空文本交给 store 当一次提交，不会被当成「重试」）。
  const hasPendingAttachments = (slice.pendingAttachments ?? []).length > 0;
  const submit = (): void => {
    const text = draft.trim();
    if (text === "" && !hasPendingAttachments) return;
    // 运行中发送 = 打断插话（与按钮同语义）；空闲 = 普通发送。
    if (running) {
      if (!canInterrupt) return;
      void interrupt(sessionId, text, slice.runId);
    } else {
      void run(sessionId, text);
    }
  };
  /** 剪贴板里的图片默认叫 image.png 这种——换成「剪贴板图片.png」；有像样名字的照用。 */
  const pastedName = (f: File): string => {
    if (!/^image\.(png|jpe?g|webp|gif)$/i.test(f.name)) return f.name;
    const ext = fileExt(f.name) || (f.type.split(";")[0].split("/")[1] || "png").replace("jpeg", "jpg");
    return `${t("ai.attach.clipboardImage")}.${ext}`;
  };
  /** 粘贴：剪贴板里有图片 / 文件就加进待发区（纯文字照常粘贴，不拦）。
   *  既没文字也没文件的空事件 = 剪贴板里多半是一张图片、而内核没把数据交给网页
   *  （Linux 的 WebKitGTK 如此，真机探针实测）→ 改让后端读剪贴板；没有图片就静默。 */
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>): void => {
    if (inputDisabled) return;
    const items = Array.from(e.clipboardData?.items ?? []);
    const files = items
      .filter((item) => item.kind === "file")
      .map((item) => item.getAsFile())
      .filter((f): f is File => f != null);
    const hasText =
      items.some((item) => item.kind === "string") ||
      Array.from(e.clipboardData?.types ?? []).some((type) => type.startsWith("text/"));
    if (files.length === 0 && !hasText) {
      e.preventDefault();
      void addClipboardImage(sessionId);
      return;
    }
    if (files.length === 0) return;
    e.preventDefault();
    void addFiles(
      sessionId,
      files.map((f) => ({ file: f, name: pastedName(f) })),
    );
  };

  return (
    <aside
      className="ai-panel"
      data-testid="ai-panel"
      aria-label={t("ai.title")}
      ref={panelRef}
      data-drop-hover={dropHover ? "true" : undefined}
    >
      {dropHover && <DropOverlay info={dropHover} />}
      <div className="ai-panel-head">
        <span className="ai-panel-title">
          {request.kind === "diagnose"
            ? t("ai.panelDiagnose")
            : request.kind === "ask"
              ? t("ai.panelAsk")
              : t("ai.panelExplain")}
        </span>
        <span className="ai-panel-meta">
          {request.hostName ? `${request.hostName} · ` : ""}
          {scope ? `${aiScopeHeading(scope)} · ` : ""}
          {session?.isProduction ? `${t("tabs.prodBadge")} · ` : ""}
          {targetDead ? `${t("ai.headerDisconnected")} · ` : ""}
          {active?.name ?? ""}
          {active?.model ? ` · ${active.model}` : ""}
        </span>
        <button
          className="ai-panel-new"
          data-testid="ai-new-conversation"
          title={t("ai.newConversation")}
          aria-label={t("ai.newConversation")}
          onClick={() => newConversation(sessionId)}
        >
          {t("ai.newConversation")}
        </button>
        <button
          className="ai-panel-close"
          data-testid="ai-close"
          aria-label={t("common.close")}
          onClick={() => close(sessionId)}
        >
          ✕
        </button>
      </div>

      {conversationReadonly && (
        // 重连换代（Task 3）：旧对话只读——历史可见，续问须新对话（openAsk 对
        // 新代数目标自动开新对话，或点头部「新对话」）。
        <p className="ai-readonly-notice" data-testid="ai-readonly-notice" role="status">
          {t("ai.conversationReadonlyNotice")}
        </p>
      )}

      {request.kind === "diagnose" && (
        // ai-copyable（2026-11-28 用户反馈）：代码块右上 hover 出复制钮。
        <div className="ai-request ai-copyable" data-testid="ai-request">
          <span className="ai-exit-code" data-testid="ai-exit-code">
            {t("ai.exitCodeBadge", { code: request.exitCode ?? "?" })}
          </span>
          <pre className="ai-request-cmd" data-testid="ai-request-cmd">{request.command}</pre>
          <CopyButton float text={request.command} testid="ai-request-copy" />
        </div>
      )}

      {redactions.length > 0 && (
        // 脱敏计数留在顶部——它说明「这次外发遮掉了多少」，属于**本次请求
        // 的事实**，跟上方的失败命令卡片同属「上下文」。
        // **停止 / 已中止 / 思考中 / 错误不在这里**：它们是「正在发生的事」，
        // 一律排在对话流下方（.ai-live-band）。2026-11-12 用户报障「消息显示
        // 逻辑一会上面一会下面」：此前这些活的指示被钉在面板顶部，而真正在
        // 发生的对话在下面的滚动区里——模型一开始输出，指示就从顶部跳到
        // 底部；对话变长后「停止」还会被顶出可视区。
        <div className="ai-status-row">
          <span className="ai-redactions" data-testid="ai-redactions">
            {t("ai.redacted", { count: redactions.reduce((n, r) => n + r.count, 0) })}
          </span>
        </div>
      )}

      {/* 对话气泡流（多轮追问会话，2026-11-02 批次二 C 项）：
          user 轮 = 用户诉求（含首轮装配后的诊断上下文），assistant 轮 = 模型
          回答（沿用 AnswerView：围栏代码块带插终端三档确认）。
          **流式中的当前回答也在 messages 里**（末条 assistant 轮内容原地增长），
          故此处不重复渲染 answer。
          **tool 轮**（批次五 P2）= 工具调用结果：user 侧显示「调用 <server>.<tool>」，
          assistant 侧显示工具返回文本（长文本在面板里截断显示）。 */}
      <div className="ai-thread-wrap">
        {/* 「回到最新」浮在对话区底缘右下（review 2026-11-12 自查①：按钮曾
            独占一行——出现/收起的瞬间把对话区压矮/撑高约 30px，用户正在看
            的内容跟着跳。浮动化后不占布局，出现不再推挤任何内容）。 */}
        {showJump && (
          <button
            className="ai-jump-latest"
            data-testid="ai-jump-latest"
            aria-label={t("ai.jumpToLatest")}
            onClick={jumpToLatest}
          >
            ↓ {t("ai.jumpToLatest")}
          </button>
        )}
        <div
          className="ai-thread"
          data-testid="ai-thread"
          ref={threadRef}
          onScroll={onThreadScroll}
        >
        {threadTurns.map((m, i) => {
          // **首轮诊断上下文不进气泡流**：它的内容是「退出码 + 命令 + 最长
          // 8KB 原始终端输出 + 主机备注」——正是给模型看的 prompt。直接渲染
          // 会把面板第一屏淹没（原始终端输出），而且与上方 .ai-request 区块
          // 展示的退出码/命令重复。模型侧仍收到完整上下文（messages 里原样
          // 保留），这里只是**不把它当「用户说的话」显示**。
          const isDiagnosticContext = i === 0 && m.role === "user" && request.kind === "diagnose";
          if (isDiagnosticContext) return null;
          if (m.role === "tool") {
            // 已被内联执行卡承载的命令调用不再重复渲染原始工具输出气泡。
            if (m.toolCallId && coveredToolCallIds.has(m.toolCallId)) {
              return null;
            }
            // 内建主机工具（ottr_ 前缀）没有 MCP server 名——用主机工具标签，
            // 免得渲染成「调用 .ottr_exec_command」这种半截话。
            const isHostTool = (m.toolName ?? "").startsWith(HOST_TOOL_PREFIX);
            const toolKey = m.toolCallId ?? `tool-${i}`;
            const toolOpen = expandedTools[toolKey] ?? false;
            const toolLabel = isHostTool
              ? t("ai.tool.hostCallLabel", { tool: m.toolName ?? "" })
              : t("ai.tool.callLabel", {
                  server: m.serverName ?? "",
                  tool: m.toolName ?? "",
                });
            return (
              <div key={`t${i}`} className="ai-tool-inline" data-testid="ai-tool-inline">
                {/* 工具调用保持虚线小签样式（2026-11-13 三类角色可辨识性），
                    改为可折叠紧凑行：默认收起，点开查看完整工具返回文本。 */}
                <button
                  type="button"
                  className="ai-bubble ai-bubble-tool ai-tool-toggle"
                  data-testid="ai-msg-tool-call"
                  aria-expanded={toolOpen}
                  onClick={() =>
                    setExpandedTools((prev) => ({ ...prev, [toolKey]: !toolOpen }))
                  }
                >
                  <span className="ai-exec-chevron" aria-hidden="true">
                    {toolOpen ? "▾" : "▸"}
                  </span>
                  <span>{toolLabel}</span>
                </button>
                {toolOpen && (
                  <div
                    className="ai-bubble ai-bubble-assistant ai-copyable ai-tool-inline-body"
                    data-testid="ai-msg-tool-result"
                  >
                    <pre className="ai-tool-result" data-testid="ai-tool-result-text">
                      {truncateToolResult(m.content)}
                    </pre>
                    <CopyButton float text={m.content} testid={`ai-tool-result-copy-${i}`} />
                  </div>
                )}
              </div>
            );
          }
          if (m.role === "user") {
            return (
              <Fragment key={`u${i}`}>
              {i === compactionBoundary && (
                <CompactionDivider turns={compaction?.turns ?? 0} summary={compaction?.summary ?? ""} />
              )}
              <div className="ai-bubble ai-bubble-user" data-testid="ai-msg-user">
                {/* Ask 轮只显示用户的问题（2026-11-08 审计 A2）：首轮 content =
                    问题 + 输出尾 + 主机备注（给模型的装配面，输出尾可达 8KB），
                    整段渲染会把第一屏淹没。retryContent 挂着已脱敏的原问题
                    （追问轮与 content 同值；旧数据缺省回落 content）。
                    附件（2026-12-18）排在问题上方：图片缩略图 / 文件标签，
                    文件全文只发给模型、不在这里铺开。 */}
                <BubbleAttachments attachments={m.attachments} />
                {(() => {
                  const shown = request.kind === "ask" ? (m.retryContent ?? m.content) : m.content;
                  return shown.trim() === "" ? null : shown;
                })()}
              </div>
              </Fragment>
            );
          }
          const attachedSteps = stepsByTurn.get(i) ?? [];
          const hasText = m.content.trim() !== "";
          const showAssistantBubble =
            hasText || (attachedSteps.length === 0 && !(m.toolCalls && m.toolCalls.length > 0));
          return (
            <Fragment key={`a${i}`}>
              {i === compactionBoundary && (
                <CompactionDivider turns={compaction?.turns ?? 0} summary={compaction?.summary ?? ""} />
              )}
              {showAssistantBubble && (
                <div className="ai-bubble ai-bubble-assistant" data-testid="ai-msg-assistant">
                  <AnswerView
                    /* 只禁**流式中的当前轮**（列表最后一条助手消息）：会话级
                     * status 停在 error/aborted 时，此前把包括已完成历史轮在内的
                     * 全部插入钮一起灰死（且文案「生成完成后才能插入」对历史轮
                     * 不成立）。历史轮按各自 scope 活性判定（scope 失效时后端
                     * 会拒绝并给出原因）。 */
                    disabled={status === "running" && i === lastAssistantIdx}
                    answer={m.content}
                    rustId={legacyRustId}
                    binding={turnBinding(m)}
                    inserter={inserter}
                    onInserted={onInserted}
                  />
                </div>
              )}
              {attachedSteps.map(renderExecStepCard)}
            </Fragment>
          );
        })}

        {/* 未绑定具体轮次的遗留/测试注入步骤：仍以同一套内联卡片就地呈现。 */}
        {unanchoredSteps.map(renderExecStepCard)}

        {/* 待确认的工具调用（批次五 P2）：**模型发起、用户点执行才真跑**
            （与既有「AI 只给建议、用户执行」的安全模型一致——没有自动执行开关）。
            卡片：服务器名 + 工具名 + 参数（代码块）+ 执行/拒绝两钮。
            目标限制说明（Task 3）：MCP 工具在服务器侧执行，超出本面板绑定的
            终端——工具可用性照旧（用户逐次审批即安全模型），但限制必须说清。 */}
        {pendingToolCalls.length > 0 && (
          <div className="ai-tool-pending" data-testid="ai-tool-pending">
            <p className="ai-tool-pending-hint" data-testid="ai-tool-awaiting">
              {t("ai.tool.awaiting")}
            </p>
            <p className="settings-hint" data-testid="ai-tool-target-hint" role="status">
              {t("ai.tool.targetHint")}
            </p>
            {pendingToolCalls.map((p) => {
              const runningTool = runningToolCallId === p.id;
              const busy = runningToolCallId !== null;
              return (
                <div key={p.id} className="ai-tool-card" data-testid={`ai-tool-card-${p.id}`}>
                  <div className="ai-tool-card-head">
                    <span className="ai-tool-server" data-testid={`ai-tool-server-${p.id}`}>
                      {p.serverName}
                    </span>
                    <span className="ai-tool-name" data-testid={`ai-tool-name-${p.id}`}>
                      {p.tool}
                    </span>
                  </div>
                  <div className="ai-tool-args-wrap ai-copyable">
                    <pre className="ai-tool-args" data-testid={`ai-tool-args-${p.id}`}>
                      {p.args}
                    </pre>
                    <CopyButton float text={p.args} testid={`ai-tool-args-copy-${p.id}`} />
                  </div>
                  <div className="ai-tool-card-actions">
                    <button
                      type="button"
                      className="btn-accent"
                      data-testid={`ai-tool-approve-${p.id}`}
                      disabled={busy}
                      onClick={() => void resolveToolCall(sessionId, p.id, true)}
                    >
                      {runningTool ? t("ai.tool.running") : t("ai.tool.approve")}
                    </button>
                    <button
                      type="button"
                      data-testid={`ai-tool-reject-${p.id}`}
                      disabled={busy}
                      onClick={() => void resolveToolCall(sessionId, p.id, false)}
                    >
                      {t("ai.tool.reject")}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
      </div>

      {/* 活的状态带（2026-11-12 用户报障「消息显示逻辑一会上面一会下面」的
          修复）：停止 / 思考中 / 已中止 / 错误一律排在**对话流之下、输入框
          之上**——一个固定位置，不随对话长短挪窝，滚动时也不会被顶走。
          「思考中」紧贴最后一条消息，模型开始输出时它就地让位给正文。
          review 2026-11-12 自查②：错误态下 .ai-live-row 此前空渲染（最小
          高度 20px + 间距 = 约 28px 死空白），改为仅在有内容时渲染；
          自查④：旧条件 `(answer === "" || running)` 恒真（running 就是
          「正在运行」），简化。 */}
      {(status === "error" || status === "aborted" || running) && (
        <div className="ai-live-band" data-testid="ai-live-band">
          {status === "error" && (
            <div className="ai-error" data-testid="ai-error" role="alert">
              {errorKind === "noProvider" && (
                <>
                  <p>{t("ai.errNoProvider")}</p>
                  <button className="btn-accent" data-testid="ai-open-settings" onClick={onOpenSettings}>
                    {t("ai.openSettings")}
                  </button>
                </>
              )}
              {errorKind === "noKey" && (
                <>
                  <p>{t("ai.errNoKey")}</p>
                  <button className="btn-accent" data-testid="ai-open-settings" onClick={onOpenSettings}>
                    {t("ai.openSettings")}
                  </button>
                </>
              )}
              {errorKind === "imageUnsupported" && (
                <>
                  {/* 那一轮已撤回：文字与附件都在输入区，提示里带模型名（2026-12-18 附件功能）。 */}
                  <p data-testid="ai-error-message">
                    {t("ai.attach.imageUnsupported", { model: active?.model ?? modelUsed ?? "" })}
                  </p>
                  <button className="btn-accent" data-testid="ai-open-settings" onClick={onOpenSettings}>
                    {t("ai.openSettings")}
                  </button>
                </>
              )}
              {errorKind === "request" && (
                <>
                  <p data-testid="ai-error-message">{error ?? t("ai.failed")}</p>
                  <button className="btn-accent" data-testid="ai-retry" onClick={() => void run(sessionId)}>
                    {t("ai.retry")}
                  </button>
                </>
              )}
            </div>
          )}
          {(running || status === "aborted") && (
            <div className="ai-live-row">
              {status === "running" && answer === "" && (
                // aria-live=polite：只播状态短语，**不把流式正文塞进 live 区**——
                // 否则读屏会随着每个 token 反复播报正文（更糟）。
                // 压缩进行中（2026-12-18 上下文压缩）：说明这一步在干什么，别让人以为卡住了
                slice.compacting ? (
                  <p className="ai-thinking" data-testid="ai-compacting" role="status" aria-live="polite">
                    {t("ai.compact.running")}
                  </p>
                ) : (
                  <p className="ai-thinking" data-testid="ai-thinking" role="status" aria-live="polite">
                    {t("ai.thinking")}
                  </p>
                )
              )}
              {running && (
                <button className="ai-stop" data-testid="ai-stop" onClick={() => abort(sessionId)}>
                  {t("ai.stop")}
                </button>
              )}
              {status === "aborted" && (
                <span className="ai-aborted" data-testid="ai-aborted">
                  {t("ai.aborted")}
                </span>
              )}
            </div>
          )}
        </div>
      )}

      {/* 用量透明化（2026-11-02 批次一 B 项）：模型 · token · 耗时。
          端点不回 usage 时只显示模型与耗时（不显示 token 数）——透明化是
          增强项，拿不到就降级，绝不让面板空白。 */}
      {(status === "done" || status === "aborted") && (
        // 完成态播报：读屏用户需要知道「回答好了」（正文在气泡流里，不进 live）。
        <div className="ai-usage-row" data-testid="ai-usage" role="status" aria-live="polite">
          <span className="ai-usage-model">
            {modelUsed ?? active?.model ?? ""}
          </span>
          {usage && (
            <span className="ai-usage-tokens" data-testid="ai-usage-tokens">
              {t("ai.usageTokens", {
                input: usage.inputTokens,
                output: usage.outputTokens,
              })}
            </span>
          )}
          {elapsedMs !== null && (
            <span className="ai-usage-elapsed" data-testid="ai-usage-elapsed">
              {t("ai.usageElapsed", { ms: elapsedMs })}
            </span>
          )}
        </div>
      )}

      {/* 执行方式（2026-11-07 用户反馈第三条：不许让用户切模式才能操作）：
          下拉框两档——**逐条确认（默认）**：AI 提出的命令以待确认卡出现，
          点「执行」= 授权这一条；**自动执行**：仅当主机已在设置授权时可选。
          原「规划」档从面板移除——确认卡本身就是看得见的计划（裁定可改）。
          贴输入框正上方不变（2026-11-05 反馈）；运行中保持可用：切换只影响
          下一轮（每轮链起时取一次档，工具描述与实际档位同源，M-5 纪律不变）。 */}
      {/* 附件提示条 + 待发区（2026-12-18 附件功能）：都没有时不占位。 */}
      <AttachmentStrip sessionId={sessionId} />
      <div className="ai-input-mode-row" data-testid="ai-input-mode-row">
        <select
          className="ai-mode-select"
          data-testid="ai-mode-switch"
          aria-label={t("ai.mode.label")}
          value={mode}
          onChange={(e) => setMode(sessionId, e.target.value as AiExecMode)}
        >
          <option value="manual">{t("ai.mode.confirm")}</option>
          {/* 自动执行（2026-11-29 用户裁定授权前置闸移除）：所有远端主机
              直接可选——分级闸在后端（red 拒 / 逃逸降级）。本地会话仍不可用
              （后端拒，本地终端不给 AI 执行权）。 */}
          <option value="auto">{t("ai.mode.auto")}</option>
        </select>
        {enabledProviders.length > 0 && (
          <select
            className="ai-mode-select ai-model-select"
            data-testid="ai-model-switch"
            aria-label={t("ai.model.label")}
            title={active ? `${active.name}${active.model ? ` · ${active.model}` : ""}` : undefined}
            value={active?.id ?? ""}
            onChange={(e) => setProvider(sessionId, e.target.value || null)}
          >
            {enabledProviders.map((p) => (
              <option key={p.id} value={p.id}>
                {providerOptionLabel(p)}
              </option>
            ))}
          </select>
        )}
      </div>

      {/* 追问输入条（多轮追问会话，2026-11-02 批次二 C 项）：
          Enter 提交 / Shift+Enter 换行；运行中禁用输入（避免并发轮）；
          **有待确认的工具调用 / 待确认的执行步骤时同样禁用**（用户得先处置）；
          旧对话只读（重连换代）→ 输入禁用，提示另开新对话。 */}
      {/* 输入被待确认项挡住时不再整行堆叠提示+按钮（2026-12-02 用户反馈
          「对话栏底部哪来的设置」：提示行+按钮像无关的设置区块，且待确认卡
          就在对话流里一眼可见，整块提示是冗余摆设）。改为只把**禁用原因**
          写进输入框占位符——输入框自己说明自己为什么灰着；待确认卡本身
          就是入口（点卡片上的执行/拒绝即处置）。 */}
      <div className="ai-followup-row">
        <textarea
          className="ai-followup-input"
          data-testid="ai-followup-input"
          ref={inputRef}
          rows={2}
          aria-label={
            request.kind === "ask" && messages.length === 0
              ? t("ai.askPlaceholder")
              : t("ai.followupPlaceholder")
          }
          placeholder={
            pendingBlocking
              ? t("ai.followupBlockedPending")
              : running
                ? t("ai.interruptPlaceholder")
                : request.kind === "ask" && messages.length === 0
                  ? t("ai.askPlaceholder")
                  : t("ai.followupPlaceholder")
          }
          value={draft}
          disabled={inputDisabled}
          onChange={(e) => setDraft(sessionId, e.target.value)}
          onPaste={onPaste}
          onKeyDown={(e) => {
            // Enter 发送 / Shift+Enter 换行。textarea 的 Enter 默认是换行，
            // 这里在「无 Shift」时拦下并提交；Shift+Enter 保留原生换行。
            // IME 组字过程中的 Enter 是「上屏候选词」，不能当发送。
            if (e.key !== "Enter" || e.shiftKey) return;
            if (e.nativeEvent.isComposing) return;
            e.preventDefault();
            submit();
          }}
        />
        {/* 添加图片 / 文本文件（2026-12-18 附件功能）：回形针 → 菜单两项。 */}
        <AttachmentPicker sessionId={sessionId} disabled={inputDisabled} />
        {/* 按钮恒为「发送」（2026-11-07 用户反馈第二条：文案不再随状态变）。
            回答中草稿非空点击 = 打断并插入（同 Enter 语义）；纯停止仍由状态
            行的「停止」钮完成。准备阶段（流未开始）不可打断——首轮提问不能
            被替换，钮短暂禁用。 */}
        <button
          className="btn-accent"
          data-testid="ai-followup-send"
          disabled={
            inputDisabled ||
            (draft.trim() === "" && !hasPendingAttachments) ||
            (running && !canInterrupt)
          }
          onClick={submit}
        >
          {t("ai.send")}
        </button>
      </div>
    </aside>
  );
}
