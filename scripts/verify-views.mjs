#!/usr/bin/env node
// 全视图布局守卫（2026-11-10 用户要求「真实有效的方案」第 1 道防线）。
//
// 背景：v1.7.5 之前用户实报「切文件/进程/监控都是半屏 + 面板标题压标签栏 +
// 工具行切换钮点不动」——根因是面板被渲染在包裹容器之外，让位规则静默失效。
// 这类几何回归 jsdom 单测测不到（无布局引擎），CI 全绿、真机看走眼（v1.7.4
// 发版前的监控视图截图就是坏的，被当成了正常空态）。本脚本把「逐视图布局
// 走查」机械化：真实浏览器（Playwright 无头 chromium，dev-preview 的
// ?view=/?shot= 种子态，与 README 配图同一套基建）里逐视图断言几何关系：
//   * 视图切换钮可见且**可点**（elementFromPoint 中心命中钮自身——遮挡/推出
//     视口即红，直接钉死 z 层级与宽度这族）
//   * 终端行让位必须折叠（data-yield=true → 高度≈0）
//   * 活动面板铺满容器、不压工具行（半屏即红）
//   * 库级视图壳铺满主区
//   * 无横向溢出
//   * 设置模态盖住顶栏（z 刻度错序即红）
//   * 设置页九个页签：页标题一行、分组动作贴卡片右缘、同一卡片各行控件右缘
//     对齐、名称不折行（浅色 / 深色 / 窗口最小宽度各跑一遍）
// 任何一条不满足 → 非零退出并列出每条失败。
//
// 用法：
//   node scripts/verify-views.mjs                # 自起 vite（1420）→ 跑完即关
//   OTTR_VIEWS_URL=http://localhost:1420 node scripts/verify-views.mjs
//   node scripts/verify-views.mjs --out verify/views   # 截图输出目录
//   node scripts/verify-views.mjs --only settings-      # 只跑名字含该片段的视图（改版时快速复测）
//
// 截图落在 --out（默认 verify/views，gitignore）：作为人工复核证据留存；
// 与上一发布版的同名截图并排对比，任何肉眼可见的差异都该能被上面某条几何
// 断言解释——解释不了的就是新问题。
import { createRequire } from "node:module";
import { mkdirSync, existsSync, readdirSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import process from "node:process";

const require = createRequire(import.meta.url);

/** 视图清单：kind 决定断言集。session = 会话级（工具行切换器）；library =
 *  库级宽幅视图；modal = 模态对话框。 */
const VIEWS = [
  { name: "terminal", kind: "session", url: "?view=terminal" },
  { name: "files", kind: "session", url: "?view=files" },
  { name: "processes", kind: "session", url: "?view=processes" },
  { name: "monitor", kind: "session", url: "?view=monitor" },
  { name: "plugins", kind: "session", url: "?view=plugins" },
  // AI 面板在场（右栏挤压终端列的最恶劣形态；38vw 时代切换钮被推出视口的场景）
  { name: "ai-panel", kind: "session", url: "?shot=ai-panel" },
  // AI 面板「正在回答」形态（2026-11-12 用户报障「消息显示逻辑一会上面一会
  // 下面」）：停止/思考中必须排在对话流**下方**，且对话变长时贴底可见。
  { name: "ai-panel-running", kind: "ai-live", url: "?shot=ai-panel-running" },
  // AI 面板单一时间线形态（2026-12-01 用户反馈：不再把对话和指令执行分成上下两层）：
  // 历史执行卡必须留在发起轮次位置（位于后续 AI 总结上方），而非堆在底部大盒子里。
  { name: "ai-panel-timeline", kind: "ai-timeline", url: "?shot=ai-panel-timeline" },
  // AI 面板「带附件」形态（2026-12-18 附件功能）：待发区 + 提示条在场时输入条仍
  // 贴底可点、回形针菜单可点且不出面板、对话流不被挤没、面板不横向溢出。
  { name: "ai-panel-attach", kind: "ai-attach", url: "?shot=ai-panel-attach" },
  // AI 面板「上下文压缩」形态（2026-12-18）：压缩分隔行在时间线交界处，可展开摘要；
  // 展开后输入条仍贴底可点、对话流不被挤没。
  { name: "ai-panel-compact", kind: "ai-compact", url: "?shot=ai-panel-compact" },
  // AI 设置的模型配置表单（2026-12-21 真机走查）：表单沿用的「标签纵排」规则不得把
  // 横排的「支持图片」一行压成居中的一摞。
  { name: "settings-ai-form", kind: "settings-ai-form", url: "?settings=ai" },
  // 主机侧栏折叠/展开两态（2026-11-13 用户要求：侧栏要能折叠/展开，整体
  // 布局要适配）：胶囊态 64px + 无分隔条 + 展开入口可点；展开态有分隔条、
  // 有可见的折叠按钮，且主区紧贴侧栏（无空隙、无重叠）。
  { name: "sidebar-expanded", kind: "shell", url: "?shot=home" },
  { name: "sidebar-collapsed", kind: "shell", url: "?shot=home&collapsed=1" },
  { name: "overview", kind: "library", url: "?view=overview" },
  { name: "batch", kind: "library", url: "?view=batch" },
  { name: "cron", kind: "library", url: "?view=cron" },
  { name: "notifications", kind: "library", url: "?view=notifications" },
  { name: "forwards", kind: "library", url: "?view=forwards" },
  { name: "jumpchains", kind: "library", url: "?view=jumpchains" },
  // 模态遮罩必须盖住顶栏（z 刻度：--z-overlay > --z-topbar）
  { name: "settings", kind: "modal", url: "?settings=general" },
  // 设置页九个页签（2026-12-21 设置页统一版式）：每个页签浅色 / 深色各跑一遍。
  // 放在清单末尾——它们靠 window.name 带主题，跑完清掉，不影响前面的视图。
  ...[
    "general",
    "security",
    "sync",
    "alerts",
    "mcp",
    "appearance",
    "shortcuts",
    "ai",
    "about",
  ].map((pane) => ({ name: `settings-${pane}`, kind: "settings-pane", url: `?settings=${pane}` })),
];

const BASE_URL = process.env.OTTR_VIEWS_URL ?? "";
const OUT_DIR = path.resolve(process.cwd(), arg("out") ?? "verify/views");
/** 只跑名字含该片段的视图（缺省全跑）。 */
const ONLY = arg("only") ?? "";
const VIEWPORT = { width: 1280, height: 896 };

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** playwright 解析顺序（与 capture-screenshots 同款）：仓库依赖 →
 *  PLAYWRIGHT_PATH → npx 缓存里的最近一份。 */
function resolvePlaywright() {
  const candidates = [];
  if (process.env.PLAYWRIGHT_PATH) candidates.push(process.env.PLAYWRIGHT_PATH);
  candidates.push(path.resolve(process.cwd(), "node_modules/playwright"));
  const npxCache = path.join(process.env.HOME ?? "", ".npm/_npx");
  if (existsSync(npxCache)) {
    for (const dir of readdirSync(npxCache)) {
      candidates.push(path.join(npxCache, dir, "node_modules/playwright"));
    }
  }
  for (const c of candidates) {
    try {
      return require(c);
    } catch {
      /* 试下一个 */
    }
  }
  throw new Error(
    "playwright 未找到：请 npm i -D playwright，或用 PLAYWRIGHT_PATH=<playwright 的 node_modules 目录> 指定。",
  );
}

/** 自起 vite（除非外部给了 OTTR_VIEWS_URL）。返回 { url, close }。 */
async function ensureServer() {
  if (BASE_URL) return { url: BASE_URL, close: () => {} };
  const port = 1420;
  const child = spawn("npx", ["vite", "--port", String(port), "--strictPort"], {
    cwd: process.cwd(),
    stdio: "ignore",
    detached: false,
  });
  // 就绪轮询（vite 冷启动 ~1s；strictPort 冲突即失败，不静默换口）
  const url = `http://localhost:${port}`;
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      const res = await fetch(url);
      if (res.ok) return { url, close: () => child.kill("SIGTERM") };
    } catch {
      /* 未就绪继续等 */
    }
  }
  child.kill("SIGTERM");
  throw new Error("vite dev server 未能启动（60×500ms 内未就绪）");
}

/** 各 kind 的几何断言（在页面里 evaluate）。返回失败清单（空 = 过）。 */
const CHECKS = {
  session: () => {
    const failures = [];
    const fmt = (r) =>
      `(${Math.round(r.left)},${Math.round(r.top)}) ${Math.round(r.width)}×${Math.round(r.height)}`;
    // 1) 视图切换钮：可见 + 中心点真命中钮自身（被遮挡/推出视口即红）
    const btns = [...document.querySelectorAll('button[data-testid^="view-"]')];
    if (btns.length === 0) failures.push("工具行没有任何视图切换钮（切换器丢失）");
    for (const b of btns) {
      const r = b.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) {
        failures.push(`切换钮 ${b.dataset.testid} 尺寸为 0`);
        continue;
      }
      if (r.right < 0 || r.left > window.innerWidth || r.bottom < 0 || r.top > window.innerHeight) {
        failures.push(`切换钮 ${b.dataset.testid} 在视口外 ${fmt(r)}`);
        continue;
      }
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      if (!hit || !(hit === b || b.contains(hit))) {
        const desc = hit
          ? `${hit.tagName.toLowerCase()}.${String(hit.className).split(" ")[0] || "(无类)"}`
          : "null";
        failures.push(`切换钮 ${b.dataset.testid} 中心点被 ${desc} 挡住（点击落不到钮上）`);
      }
    }
    // 2) 让位折叠：data-yield=true 的终端行必须 ≈0 高（不折叠 = 面板被均分半屏）
    const row = document.querySelector('.term-main-row[data-yield="true"]');
    if (row) {
      const h = row.getBoundingClientRect().height;
      if (h > 12) failures.push(`终端行让位未折叠（高 ${Math.round(h)}px）→ 面板被均分成半屏`);
    }
    // 2b) 非终端视图（文件/进程/监控/插件）不得渲染终端专属按钮（分屏/关闭分屏/问 Ottr/编码；2026-12-03 用户反馈）
    const termBtn = document.querySelector('button[data-testid="view-terminal"]');
    if (termBtn && termBtn.getAttribute("data-active") !== "true") {
      for (const tid of ["split-right", "split-down", "close-pane", "ask-ottr", "encoding-badge"]) {
        if (document.querySelector(`[data-testid="${tid}"]`)) {
          failures.push(`非终端视图仍渲染了终端专属控件 [data-testid="${tid}"]`);
        }
      }
    }
    // 2c) 分隔线不悬空（2026-12-05 全项目审计）：录制钮在子页签里不渲染，
    //     它前面的分隔线必须同进同退——.term-toolbar 里任何「后面没有可见
    //     兄弟」的 .toolbar-sep 即红（此前文件/进程/监控/插件视图的工具行右端
    //     悬着一根孤零零的 `|`，几何断言与单测都没覆盖）。
    for (const sep of document.querySelectorAll(".term-toolbar .toolbar-sep")) {
      const next = sep.nextElementSibling;
      if (!next || next.getClientRects().length === 0) {
        failures.push("工具行分隔线后没有可见控件（录制钮已隐藏，分隔线悬空）");
      }
    }
    // 3) 活动面板：高度对比**整个主区**（健康 ≈90%：主区减页签行/工具行；
    //    50/50 均分的半屏态 ≈50%）。基准用主区而不是面板自己的父容器——
    //    面板被挪出包裹层时，它在旧槽位里照样「自洽」，只有对主区的占比
    //    才暴露半屏（2026-11-10 files 视图漏报的教训）。
    const mainArea = document.querySelector(".main-area");
    const toolbar = document.querySelector(".term-toolbar-row");
    const panelSel = [".file-panel", ".proc-panel", ".workspace-view"].find((s) =>
      document.querySelector(s),
    );
    if (mainArea && toolbar && panelSel) {
      const panel = document.querySelector(panelSel);
      const pb = panel.getBoundingClientRect();
      const mb = mainArea.getBoundingClientRect();
      const tb = toolbar.getBoundingClientRect();
      if (pb.top < tb.bottom - 2) {
        failures.push(
          `面板顶部 ${Math.round(pb.top)} 压过工具行底部 ${Math.round(tb.bottom)}（层级错位）`,
        );
      }
      const ratio = pb.height / mb.height;
      if (ratio < 0.7) {
        failures.push(
          `面板高度只占主区 ${Math.round(ratio * 100)}%（应 ≈90%，下半屏被均分）`,
        );
      }
      if (pb.bottom < mb.bottom - 8) {
        failures.push(`面板距主区底部还差 ${Math.round(mb.bottom - pb.bottom)}px → 未铺满`);
      }
    }
    // 4) 横向溢出
    if (document.documentElement.scrollWidth > window.innerWidth + 1) {
      failures.push(
        `横向溢出：内容宽 ${document.documentElement.scrollWidth} > 视口 ${window.innerWidth}`,
      );
    }
    // 5) 对话流三类角色必须不重样（2026-11-13 用户报障「这对话也区分不出来
    //    用户提问和 AI 回复」：工具调用气泡此前与用户提问同款填充样式 →
    //    读起来像「用户说了这句话」）。有工具轮时比对用户气泡的底色/边框。
    const toolBubble = document.querySelector('[data-testid="ai-msg-tool-call"]');
    const userBubble = document.querySelector('[data-testid="ai-msg-user"]');
    if (toolBubble && userBubble) {
      const t = getComputedStyle(toolBubble);
      const u = getComputedStyle(userBubble);
      if (t.backgroundColor === u.backgroundColor && t.borderStyle === u.borderStyle) {
        failures.push("工具调用气泡与用户提问同款样式（分不清谁在说话）");
      }
    }
    return failures;
  },

  library: () => {
    const failures = [];
    // 库级视图不得出现终端工具行（2026-11-30 用户报障：定时任务/通知中心/
    // 端口转发/跳板链里还挂着「向右分屏/向下分屏/问 Ottr/UTF-8」——终端
    // pane 专属控件对库级内容毫无意义）。
    if (document.querySelector(".term-toolbar-row")) {
      failures.push("库级视图仍渲染终端工具行（.term-toolbar-row）→ 分屏/问 Ottr/UTF-8 泄漏");
    }
    const shell =
      document.querySelector(".workspace-view") ?? document.querySelector(".main-view");
    const container =
      document.querySelector(".main-area-body") ?? document.querySelector(".main-area");
    if (!shell || !container) {
      failures.push("视图壳或容器缺失（.workspace-view/.main-view/.main-area-body）");
      return failures;
    }
    const sb = shell.getBoundingClientRect();
    const cb = container.getBoundingClientRect();
    const ratio = sb.height / cb.height;
    if (ratio < 0.5) {
      failures.push(`视图壳高度只占主区 ${Math.round(ratio * 100)}% → 半屏`);
    }
    if (sb.bottom < cb.bottom - 24) {
      failures.push(`视图壳距主区底部还差 ${Math.round(cb.bottom - sb.bottom)}px → 未铺满`);
    }
    // 横向铺满（2026-11-12 补）：此前只查高度——而「卡片窄条」回归
    // （.workspace-view 缺 flex:1 → 收缩到内容宽）是**横向**问题，高度断言
    // 恒绿。右缘与底缘同口径查（壳是容器子项、内边距在 border-box 内）。
    if (sb.right < cb.right - 24) {
      failures.push(
        `视图壳距主区右缘还差 ${Math.round(cb.right - sb.right)}px → 横向未铺满（窄条回归）`,
      );
    }
    if (sb.left > cb.left + 24) {
      failures.push(
        `视图壳左缘比主区左缘缩进 ${Math.round(sb.left - cb.left)}px → 横向未铺满（窄条回归）`,
      );
    }
    if (document.documentElement.scrollWidth > window.innerWidth + 1) {
      failures.push(
        `横向溢出：内容宽 ${document.documentElement.scrollWidth} > 视口 ${window.innerWidth}`,
      );
    }

    // ── 2026-11-12 补强（用户质疑「这四个页面的布局和显示真的没问题吗」）：
    // 库级视图（定时任务/通知中心/端口转发/跳板链）此前只断言「壳铺满」——
    // 壳内的排版（页头压内容、按钮互相压盖、元素越界被裁、隐形按钮仍吃
    // 点击、相邻条目粘连、长列表撑高页面而非容器内滚）全部没人管。截图目检
    // 也看不出「两个元素重叠 2px」这类问题，故改为机器判定。
    const rectOf = (el) => {
      const b = el.getBoundingClientRect();
      return {
        x: Math.round(b.left),
        y: Math.round(b.top),
        w: Math.round(b.width),
        h: Math.round(b.height),
        right: Math.round(b.right),
        bottom: Math.round(b.bottom),
      };
    };
    const overlaps = (a, b) =>
      a.x < b.right && b.x < a.right && a.y < b.bottom && b.y < a.bottom;
    const clsOf = (el) => String(el.className || "").split(" ")[0] || el.tagName.toLowerCase();
    const chainOf = (el) => {
      const out = [];
      let p = el.parentElement;
      let d = 0;
      while (p && d < 8) {
        out.push(clsOf(p));
        p = p.parentElement;
        d += 1;
      }
      return out;
    };

    // 1) 页头与内容区不得重叠（页头压住列表/表单）
    const head = document.querySelector(".wv-head");
    const body = document.querySelector(".wv-body");
    if (head && body && overlaps(rectOf(head), rectOf(body))) {
      failures.push("页头与内容区重叠（页头压住下方内容）");
    }

    // 2) 交互元素：两两不得相交（祖先-后代包含 = 正常）；不得越出壳右缘；
    //    opacity:0 的隐形元素不得仍可命中。
    const controls = [];
    for (const el of document.querySelectorAll(
      "button, input, select, textarea, a[href], [role=checkbox], [role=button]",
    )) {
      const b = el.getBoundingClientRect();
      if (b.width === 0 || b.height === 0) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === "hidden" || cs.display === "none") continue;
      const label = (
        el.textContent ||
        el.getAttribute("aria-label") ||
        el.getAttribute("placeholder") ||
        ""
      )
        .trim()
        .slice(0, 24);
      const rec = { ...rectOf(el), label, chain: chainOf(el), invisible: cs.opacity === "0" };
      controls.push(rec);
      if (rec.invisible) {
        failures.push(`隐形但可命中：「${label}」(${rec.x},${rec.y},${rec.w}×${rec.h})`);
      }
      if (rec.right > sb.right + 1) {
        failures.push(`交互元素越出壳右缘 ${rec.right - sb.right}px：「${label}」`);
      }
    }
    for (let i = 0; i < controls.length; i++) {
      for (let j = i + 1; j < controls.length; j++) {
        const a = controls[i];
        const b = controls[j];
        if (!overlaps(a, b)) continue;
        const aInB = b.chain.some((c) => a.chain.includes(c));
        const bInA = a.chain.some((c) => b.chain.includes(c));
        if (aInB || bInA) continue; // 祖先-后代包含 = 正常
        failures.push(
          `交互元素重叠：「${a.label}」(${a.x},${a.y},${a.w}×${a.h}) × 「${b.label}」(${b.x},${b.y},${b.w}×${b.h})`,
        );
      }
    }

    // 3) 相邻条目不得重叠/粘连（同一父容器内的兄弟行）
    const groups = new Map();
    // 去重：多个选择器可能命中同一元素（CronPanel 复用 .forward-row 类名）
    // ——同一元素记两次会被当「相邻条目重叠」的假阳性。
    const seenRow = new Set();
    for (const sel of [
      ".notify-item",
      ".forward-row",
      ".pf-row",
      ".jump-row",
      ".jump-item",
      ".cron-row",
      ".cron-item",
    ]) {
      for (const el of document.querySelectorAll(sel)) {
        if (seenRow.has(el)) continue;
        seenRow.add(el);
        const b = el.getBoundingClientRect();
        if (b.height === 0) continue;
        const pe = el.parentElement;
        const key = pe
          ? `${clsOf(pe)}@${Math.round(pe.getBoundingClientRect().x)}`
          : "-";
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push({ cls: sel, ...rectOf(el) });
      }
    }
    for (const [key, list] of groups) {
      const sorted = [...list].sort((a, b) => a.y - b.y);
      for (let i = 0; i < sorted.length - 1; i++) {
        const gap = sorted[i + 1].y - sorted[i].bottom;
        if (gap < 0) {
          failures.push(
            `相邻条目重叠[${key}]：${sorted[i].cls} 底 ${sorted[i].bottom} > 下一条顶 ${sorted[i + 1].y}`,
          );
        } else if (gap < 2) {
          failures.push(
            `相邻条目视觉粘连（间距 ${gap}px）[${key}]：${sorted[i].cls} → ${sorted[i + 1].cls}`,
          );
        }
      }
    }

    // 4) 长列表必须在容器内滚动，不能把整个页面撑高（页面级滚动条出现在
    //    主区外 = 体验错位）。文档高度不得超出视口。
    if (document.documentElement.scrollHeight > window.innerHeight + 1) {
      failures.push(
        `页面被内容撑高（文档 ${document.documentElement.scrollHeight} > 视口 ${window.innerHeight}）→ 列表未在容器内滚动`,
      );
    }

    // 4b) 空态必须在其面板内垂直居中（2026-11-12 通知中心实证：空态挂在
    //     面板顶部，下方几百像素全空——量测偏差 219px）。偏差上限取面板
    //     高度的 15%（面板自身 padding/页头造成的小偏移不算问题）。
    {
      const panel = document.querySelector(
        ".notify-panel, .forward-list, .jump-list, .cron-list, .dock-entity",
      );
      if (panel) {
        const pb = panel.getBoundingClientRect();
        const empty = [...panel.querySelectorAll("*")]
          .filter((el) => {
            const t = (el.textContent || "").trim();
            return (
              /^(暂无|尚无|没有|还没有)/.test(t) &&
              t.length < 30 &&
              el.children.length <= 2
            );
          })
          .pop();
        if (empty) {
          const eb = empty.getBoundingClientRect();
          const off = Math.round(
            (eb.top + eb.bottom) / 2 - (pb.top + pb.bottom) / 2,
          );
          const limit = Math.max(24, Math.round(pb.height * 0.15));
          if (Math.abs(off) > limit) {
            failures.push(
              `空态未垂直居中（偏离面板中心 ${off}px，上限 ${limit}px）`,
            );
          }
        }
      }
    }
    // 4c) 死规则守卫（2026-11-12 实证）：.notify-empty-guide 的 CSS 规则一直
    //     存在，但 JSX 上的 div 只挂了 data-testid、没挂 className → 规则
    //     **从未生效**（空态因此一直不居中）。这类问题几何断言看不见（元素
    //     在、只是没样式），故用「面板存在时其关键子选择器必须有元素命中」
    //     来兜：命中不了 = 对应 CSS 规则是死规则。
    const DEAD_RULE_PROBES = [
      [".notify-panel", ".notify-empty-guide, .notify-list"],
      [".forward-list", ".forward-row, .forward-empty"],
      [".jump-list", ".jump-row, .jump-empty"],
    ];
    for (const [panelSel, childSel] of DEAD_RULE_PROBES) {
      if (!document.querySelector(panelSel)) continue;
      if (!document.querySelector(childSel)) {
        failures.push(
          `死规则嫌疑：${panelSel} 存在但 ${childSel} 无元素命中（对应 CSS 规则可能从未生效）`,
        );
      }
    }
    // 5) **有可见框的元素不得被无框元素压入**（2026-11-12 通知中心实证）：
    //    投递失败行（无框 div）与「重发」按钮（另一个 button，自带底色边框、
    //    字号比所在行大）压在条目卡片（有框 button）上——视觉上像第二张卡片
    //    粘在条目下面，且按钮向上溢出卡片 2px。这条规则不关心「卡片在哪
    //    一层」，只看**框与框的压盖关系**，所以任何结构调整都逃不掉。
    const hasVisibleBox = (el) => {
      const cs = getComputedStyle(el);
      const bw = parseFloat(cs.borderTopWidth) || 0;
      const bs = cs.borderTopStyle;
      const bg = cs.backgroundColor;
      const hasBorder = bw > 0 && bs !== "none" && bs !== "hidden";
      const hasBg =
        bg !== "transparent" && !/^rgba\(0,\s*0,\s*0,\s*0\)$/.test(bg);
      return hasBorder || hasBg;
    };
    const boxed = [];
    const plain = [];
    for (const el of document.querySelectorAll(
      ".workspace-view button, .workspace-view li, .workspace-view div, .workspace-view span",
    )) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === "hidden" || cs.display === "none") continue;
      (hasVisibleBox(el) ? boxed : plain).push({ el, r });
    }
    for (const box of boxed) {
      for (const p of plain) {
        if (box.el.contains(p.el) || p.el.contains(box.el)) continue; // 父子包含 = 正常
        // 只在同一「条目/卡片」语境内判定（否则外层容器与任意元素相交是常态）
        const li = box.el.closest("li") ?? p.el.closest("li");
        if (!li || li !== (p.el.closest("li") ?? li)) continue;
        if (!overlaps(box.r, p.r)) continue;
        const label = (p.el.textContent || "").trim().slice(0, 16);
        failures.push(
          `无框元素压进有框元素 ${Math.round(p.r.bottom - box.r.bottom)}px：「${label || p.el.tagName}」`,
        );
      }
    }
    return failures;
  },

  modal: () => {
    const failures = [];
    const dlg = document.querySelector(".settings-dialog");
    if (!dlg) {
      failures.push("设置对话框未渲染");
      return failures;
    }
    const r = dlg.getBoundingClientRect();
    if (r.left < 0 || r.right > window.innerWidth || r.top < 0 || r.bottom > window.innerHeight) {
      failures.push(
        `对话框超出视口 ${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}×${Math.round(r.height)}`,
      );
    }
    // 遮罩必须盖住顶栏：视口顶部中心命中的最顶层元素应位于 .overlay 之内
    const probe = document.elementFromPoint(window.innerWidth / 2, 12);
    if (!probe || !probe.closest(".overlay")) {
      const desc = probe
        ? `${probe.tagName.toLowerCase()}.${String(probe.className).split(" ")[0] || "(无类)"}`
        : "null";
      failures.push(`模态未盖住顶栏（顶部中心命中的是 ${desc}）→ 模态开着时顶栏仍可点`);
    }
    return failures;
  },

  // 「正在回答」形态的 AI 面板（2026-11-12 用户报障「消息显示逻辑一会上面
  // 一会下面」的守卫）：停止/思考中/错误必须排在**对话流下方、输入区上方**
  // ——一个固定位置；对话变长时新内容贴底可见（旧版既没有滚动跟随，也没
  // 有把活的状态固定在下方）。
  "ai-live": async () => {
    const failures = [];
    const thread = document.querySelector(".ai-thread");
    const band = document.querySelector(".ai-live-band");
    const modeRow = document.querySelector(".ai-input-mode-row");
    const stop = document.querySelector('[data-testid="ai-stop"]');
    const thinking = document.querySelector('[data-testid="ai-thinking"]');
    if (!thread) {
      failures.push("对话流缺失（.ai-thread）");
      return failures;
    }
    if (!band) {
      failures.push("活的状态带缺失（.ai-live-band）——停止/思考中没落在对话下方");
      return failures;
    }
    const tr = thread.getBoundingClientRect();
    const br = band.getBoundingClientRect();
    if (br.top < tr.bottom - 2) {
      failures.push(
        `活的状态带压在对话流上（对话底 ${Math.round(tr.bottom)} / 状态带顶 ${Math.round(br.top)}）`,
      );
    }
    if (modeRow) {
      const mr = modeRow.getBoundingClientRect();
      if (br.bottom > mr.top + 2) {
        failures.push(
          `活的状态带压到输入区（状态带底 ${Math.round(br.bottom)} / 输入区顶 ${Math.round(mr.top)}）`,
        );
      }
    }
    if (!stop) {
      failures.push("运行中却没有停止按钮");
    } else {
      const sr = stop.getBoundingClientRect();
      if (sr.width === 0 || sr.height === 0) {
        failures.push("停止按钮尺寸为 0（不可见）");
      } else {
        const hit = document.elementFromPoint(sr.left + sr.width / 2, sr.top + sr.height / 2);
        if (!hit || !(hit === stop || stop.contains(hit))) {
          failures.push("停止按钮点不到（被别的元素挡住）");
        }
      }
      if (sr.bottom > window.innerHeight + 1) {
        failures.push("停止按钮在视口外（对话一长就够不着）");
      }
    }
    if (thinking && !band.contains(thinking)) {
      failures.push("「思考中」不在活的状态带里（又回到面板顶部了）");
    }
    // 滚动跟随：对话超出可视高度时，内容应贴底（否则新回复落在折线以下，
    // 界面上看着「什么都没发生」）。
    const overflow = thread.scrollHeight - thread.clientHeight;
    if (overflow > 4) {
      const gap = thread.scrollHeight - thread.scrollTop - thread.clientHeight;
      if (gap > 4) {
        failures.push(`对话流没有贴底（距底 ${Math.round(gap)}px）——新消息可能落在折线以下`);
      }
    }
    // 「回到最新」：模拟用户往上翻 → 按钮应出现、可点、点了真的回到底，
    // 且**出现时不得压矮对话区**（浮动按钮，不占布局——占布局的形态会被
    // flex:1 的对话区吸收高度，用户正在看的内容跟着跳；2026-11-12 review
    // 自查①。注意量「对话区自身高度」而不是输入区位置：占布局时输入区
    // 纹丝不动，量它永远绿——本断言第一版就犯过这个错）。
    if (overflow > 24) {
      const threadH0 = thread.clientHeight;
      thread.scrollTop = 0;
      thread.dispatchEvent(new Event("scroll"));
      let jump = null;
      for (let i = 0; i < 20; i++) {
        jump = document.querySelector('[data-testid="ai-jump-latest"]');
        if (jump) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      if (!jump) {
        failures.push("往上翻了却没有「回到最新」按钮（回不到最新消息）");
      } else {
        const threadH1 = thread.clientHeight;
        if (Math.abs(threadH1 - threadH0) > 2) {
          failures.push(
            `「回到最新」出现把对话区压矮了 ${Math.round(threadH0 - threadH1)}px（应浮动、不占布局）`,
          );
        }
        const jr = jump.getBoundingClientRect();
        if (jr.width === 0 || jr.height === 0) {
          failures.push("「回到最新」按钮尺寸为 0（不可见）");
        } else {
          const hit = document.elementFromPoint(jr.left + jr.width / 2, jr.top + jr.height / 2);
          if (!hit || !(hit === jump || jump.contains(hit))) {
            failures.push("「回到最新」按钮点不到（被别的元素挡住）");
          }
        }
        jump.click();
        await new Promise((r) => setTimeout(r, 150));
        const gap2 = thread.scrollHeight - thread.scrollTop - thread.clientHeight;
        if (gap2 > 24) {
          failures.push(`点了「回到最新」也没回到底（距底 ${Math.round(gap2)}px）`);
        }
      }
    }
    return failures;
  },

  // AI 单一时间线守卫（2026-12-01）：验证对话与命令执行卡同流穿插，无独立底部命令盒子。
  "ai-attach": async () => {
    const failures = [];
    const r = (el) => el.getBoundingClientRect();
    const fmt = (b) => `(${Math.round(b.left)},${Math.round(b.top)}) ${Math.round(b.width)}×${Math.round(b.height)}`;
    const panel = document.querySelector('[data-testid="ai-panel"]');
    const thread = document.querySelector(".ai-thread");
    if (!panel || !thread) {
      failures.push("AI 面板 / 对话流缺失");
      return failures;
    }
    const pr = r(panel);
    // 1) 附件区的四块都在场
    const notice = document.querySelector('[data-testid="ai-attach-notice"]');
    const pending = document.querySelector('[data-testid="ai-attach-pending"]');
    const input = document.querySelector('[data-testid="ai-followup-input"]');
    const send = document.querySelector('[data-testid="ai-followup-send"]');
    const add = document.querySelector('[data-testid="ai-attach-add"]');
    const modeRow = document.querySelector(".ai-input-mode-row");
    if (!notice) failures.push("附件提示条缺失");
    if (!pending) failures.push("待发区缺失");
    if (!document.querySelector('[data-testid="ai-msg-attachment-image"]')) {
      failures.push("发出的气泡里没有附件（图片缩略图缺失）");
    }
    // 2) 对话流不被附件区挤没：待发区有高度上限，对话流仍占面板高度的三成以上
    const tr = r(thread);
    if (tr.height < pr.height * 0.3) {
      failures.push(`对话流被附件区挤没（对话 ${Math.round(tr.height)} / 面板 ${Math.round(pr.height)}）`);
    }
    // 3) 纵向顺序：对话流 → 提示条 → 待发区 → 执行方式行 → 输入条，互不重叠
    const stack = [thread, notice, pending, modeRow, document.querySelector(".ai-followup-row")].filter(Boolean);
    for (let i = 1; i < stack.length; i++) {
      const above = r(stack[i - 1]);
      const below = r(stack[i]);
      if (below.top < above.bottom - 2) {
        failures.push(`${stack[i].className} 压在 ${stack[i - 1].className} 上（上底 ${Math.round(above.bottom)} / 下顶 ${Math.round(below.top)}）`);
      }
    }
    // 4) 输入框 / 发送钮 / 回形针：在面板内、尺寸非 0、中心点真命中自身
    for (const el of [input, send, add]) {
      if (!el) {
        failures.push("输入条元素缺失（输入框 / 发送钮 / 回形针）");
        continue;
      }
      const b = r(el);
      const name = el.dataset.testid;
      if (b.width === 0 || b.height === 0) failures.push(`${name} 尺寸为 0`);
      if (b.bottom > pr.bottom + 1 || b.top < pr.top - 1 || b.right > pr.right + 1) {
        failures.push(`${name} 落在面板外 ${fmt(b)}（面板 ${fmt(pr)}）`);
      }
      const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      if (!hit || !(hit === el || el.contains(hit))) failures.push(`${name} 点不到（被别的元素挡住）`);
    }
    // 5) 回形针菜单：点开后在面板内、盖在对话之上、菜单项可点；再收起
    if (add) {
      add.click();
      await new Promise((resolve) => setTimeout(resolve, 150));
      const menu = document.querySelector('[data-testid="ai-attach-menu"]');
      if (!menu) {
        failures.push("点回形针后菜单没有出现");
      } else {
        const mr = r(menu);
        if (mr.bottom > pr.bottom + 1 || mr.top < pr.top - 1 || mr.left < pr.left - 1 || mr.right > pr.right + 1) {
          failures.push(`回形针菜单超出面板 ${fmt(mr)}（面板 ${fmt(pr)}）`);
        }
        const item = document.querySelector('[data-testid="ai-attach-pick-image"]');
        if (!item) failures.push("菜单里没有「选择图片」");
        else {
          const ir = r(item);
          const hit = document.elementFromPoint(ir.left + ir.width / 2, ir.top + ir.height / 2);
          if (!hit || !(hit === item || item.contains(hit))) failures.push("菜单项点不到（被别的元素挡住）");
        }
        document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 100));
        if (document.querySelector('[data-testid="ai-attach-menu"]')) failures.push("点到菜单外后菜单没有收起");
      }
    }
    // 7) 粘贴分流（真实引擎里才有 DataTransfer / File，jsdom 测不到这一层）：
    //    带图片文件条目 → 进待发区；纯文字 → 不动；空事件 → 让后端读剪贴板图片
    //    （Linux 的内核对图片粘贴触发事件却交出空数据，真机上粘贴图片全靠这条路）。
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const inputEl = document.querySelector('[data-testid="ai-followup-input"]');
    const pendingCount = () =>
      document.querySelectorAll('[data-testid="ai-attach-pending"] > *').length;
    if (!inputEl) {
      failures.push("输入框缺失，粘贴分流没法验");
    } else {
      const fire = (dt) =>
        inputEl.dispatchEvent(
          new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }),
        );
      const clipboardReads = () =>
        (window.__calls ?? []).filter(([cmd]) => cmd === "ai_attach_clipboard_image").length;
      const before = pendingCount();
      const withImage = new DataTransfer();
      withImage.items.add(
        new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" }),
      );
      const reads0 = clipboardReads();
      fire(withImage);
      await sleep(300);
      if (pendingCount() !== before + 1) failures.push("粘贴带图片文件条目的事件后，待发区没有多出一条");
      if (clipboardReads() !== reads0) failures.push("带文件条目的粘贴不该去读剪贴板图片");
      const withText = new DataTransfer();
      withText.setData("text/plain", "hello");
      fire(withText);
      await sleep(200);
      if (pendingCount() !== before + 1) failures.push("纯文字粘贴不该加附件");
      if (clipboardReads() !== reads0) failures.push("纯文字粘贴不该去读剪贴板图片");
      fire(new DataTransfer());
      await sleep(400);
      if (clipboardReads() !== reads0 + 1) failures.push("空粘贴事件没有去读剪贴板图片（Linux 上粘贴图片靠这条路）");
      if (pendingCount() !== before + 2) failures.push("读到剪贴板图片后，待发区没有多出一条");
    }
    // 6) 面板不横向溢出（长文件名 / 多个标签不许撑破面板）
    if (panel.scrollWidth > panel.clientWidth + 1) {
      failures.push(`面板横向溢出（scrollWidth ${panel.scrollWidth} > clientWidth ${panel.clientWidth}）`);
    }
    return failures;
  },

  // 设置页的一个页签（2026-12-21 设置页统一版式）：九个页签共用一套版式——
  // 页标题一行；分组 = 小标题行 + 卡片；行 = 名称在左、控件右靠。钉住：
  //   * 页标题有且只有一行，文字与左侧选中的导航项一致；
  //   * 内容不横向溢出；
  //   * 小标题与卡片左缘对齐；分组动作贴卡片右缘、与小标题同行、按钮文字不折行；
  //   * 行的名称不折成多行（表单类的定宽名称列允许折行）；
  //   * 同一张卡片里各行的控件右缘一致（控件被挤歪 / 悬空即红）。
  "settings-pane": () => {
    const failures = [];
    const r = (el) => el.getBoundingClientRect();
    const shown = (el) => {
      const b = r(el);
      return b.width > 0 && b.height > 0;
    };
    const dlg = document.querySelector(".settings-dialog");
    const panes = document.querySelector(".settings-panes");
    if (!dlg || !panes) return ["设置对话框未渲染"];
    const paneId = new URLSearchParams(location.search).get("settings");
    const pane = paneId ? document.getElementById(`settings-pane-${paneId}`) : null;
    if (!pane || pane.hidden) return ["当前页签没有渲染或没有显示"];
    // 页标题
    const titles = [...pane.querySelectorAll("h3.settings-pane-title")].filter(shown);
    if (titles.length !== 1) failures.push(`页标题应有且只有一行，实际 ${titles.length} 行`);
    const navSel = document.querySelector('.settings-nav button[aria-selected="true"]');
    if (titles.length === 1 && navSel && titles[0].textContent.trim() !== navSel.textContent.trim()) {
      failures.push(`页标题「${titles[0].textContent.trim()}」与选中的导航项「${navSel.textContent.trim()}」不一致`);
    }
    // 横向不溢出
    if (panes.scrollWidth > panes.clientWidth + 1) {
      failures.push(`页签内容横向溢出（内容 ${panes.scrollWidth} > 可视 ${panes.clientWidth}）`);
    }
    // 报错里引用的名称：去掉组名旁 ⓘ 的无障碍文字（一个 i）
    const name = (el) => {
      if (!el) return "";
      const copy = el.cloneNode(true);
      copy.querySelectorAll(".info-hint").forEach((x) => x.remove());
      return (copy.textContent || "").trim().replace(/\s+/g, " ").slice(0, 14);
    };
    // 分组小标题行
    for (const group of pane.querySelectorAll(".settings-group")) {
      if (!shown(group)) continue;
      const card = group.querySelector(".settings-card");
      const head = group.querySelector(".settings-group-head");
      const title = head?.querySelector(".settings-group-title");
      if (!card || !head || !title) {
        failures.push("分组缺小标题行或卡片");
        continue;
      }
      const label = name(title);
      if (Math.abs(r(title).left - r(card).left) > 1) failures.push(`「${label}」小标题与卡片左缘没对齐`);
      const actions = head.querySelector(".settings-group-actions");
      if (actions) {
        const ar = r(actions);
        const tr = r(title);
        if (Math.abs(ar.right - r(card).right) > 1) {
          failures.push(`「${label}」的分组动作没有贴到卡片右缘（差 ${Math.round(ar.right - r(card).right)}px）`);
        }
        if (Math.abs(ar.top + ar.height / 2 - (tr.top + tr.height / 2)) > 6) {
          failures.push(`「${label}」的分组动作与小标题不在同一行`);
        }
        for (const b of actions.querySelectorAll("button")) {
          if (r(b).height > 40) failures.push(`「${label}」的分组动作「${name(b)}」文字折成多行`);
        }
      }
    }
    // 行
    for (const card of pane.querySelectorAll(".settings-card")) {
      if (!shown(card)) continue;
      const cardRight = r(card).right;
      let edge = null;
      const rows = card.querySelectorAll(
        ":scope > .settings-row, :scope > .settings-item, :scope > .settings-foot, :scope > form > .settings-row, :scope > form > .settings-foot",
      );
      for (const row of rows) {
        if (!shown(row)) continue;
        const label = row.querySelector(":scope > .settings-label, :scope > .settings-item-name");
        if (label && !row.classList.contains("form-row") && !row.querySelector(":scope > .settings-item-name")) {
          const lh = parseFloat(getComputedStyle(label).lineHeight) || 20;
          if (r(label).height > lh * 1.6) failures.push(`行「${name(label)}」的名称折成多行`);
        }
        const tail = row.lastElementChild;
        if (!tail || tail === label) continue;
        const k = r(tail).right;
        const who = `行「${name(label) || name(tail) || tail.className || tail.tagName.toLowerCase()}」`;
        if (k > cardRight - 4) failures.push(`${who}的控件顶到了卡片边上`);
        if (edge === null) edge = k;
        else if (Math.abs(k - edge) > 1) {
          failures.push(`${who}的控件右缘与同卡片其它行不齐（差 ${Math.round(k - edge)}px）`);
        }
      }
    }
    return failures;
  },

  "settings-ai-form": async () => {
    const failures = [];
    const r = (el) => el.getBoundingClientRect();
    // 打开模型配置表单（幂等：窄窗复跑时表单已开着就不再点）
    if (!document.querySelector('[data-testid="ai-provider-form"]')) {
      const edit = [...document.querySelectorAll('[data-testid="ai-providers-section"] button')].find(
        (b) => b.textContent.trim() === "编辑",
      );
      if (!edit) return ["模型配置表单打不开（provider 行没有「编辑」钮）"];
      edit.click();
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    const sw = document.querySelector('[data-testid="ai-field-supports-images"]');
    const row = sw?.closest(".settings-row");
    if (!row) return ["「支持图片」一行缺失"];
    // 标签、ⓘ、开关必须横排在同一行：表单沿用的「标签纵排」规则会把这一行压成
    // 居中的一摞（2026-12-21 真机走查）——纵排时三者的垂直中心各不相同。
    const cy = (el) => {
      const b = r(el);
      return b.top + b.height / 2;
    };
    const rowCy = cy(row);
    const label = row.querySelector(".settings-label");
    const hint = row.querySelector(".info-hint");
    for (const [name, el] of [["标签", label], ["提示钮", hint], ["开关", sw]]) {
      if (!el) failures.push(`「支持图片」一行的${name}缺失`);
      else if (Math.abs(cy(el) - rowCy) > 4) {
        failures.push(`「支持图片」一行的${name}不在行内（被纵排：中心 ${Math.round(cy(el))} / 行 ${Math.round(rowCy)}）`);
      }
    }
    if (label && r(sw).left < r(label).right) failures.push("「支持图片」的开关没有排在标签右侧");
    if (hint && r(hint).left < r(label).right) failures.push("「支持图片」的提示钮没有排在标签右侧");
    // 「上下文长度」字段（2026-12-18 上下文压缩）：在表单里、数字输入、带占位说明；
    // 排在「单次回复上限」之后、「支持图片」之前；与「单次回复上限」左右缘对齐。
    const cw = document.querySelector('[data-testid="ai-field-context-window"]');
    const maxT = document.querySelector('[data-testid="ai-field-maxtokens"]');
    const form = document.querySelector('[data-testid="ai-provider-form"]');
    if (!cw) failures.push("「上下文长度」字段缺失");
    else if (form) {
      if (!form.contains(cw)) failures.push("「上下文长度」字段不在模型配置表单里");
      if (cw.type !== "number") failures.push("「上下文长度」字段不是数字输入");
      if (!/留空按 32768/.test(cw.placeholder)) failures.push("「上下文长度」字段没有占位说明（留空按 32768）");
      if (maxT) {
        if (r(cw).top < r(maxT).bottom - 1) failures.push("「上下文长度」没有排在「单次回复上限」之后");
        if (Math.abs(r(cw).left - r(maxT).left) > 1 || Math.abs(r(cw).right - r(maxT).right) > 1) {
          failures.push("「上下文长度」与「单次回复上限」左右缘没对齐");
        }
      }
      if (r(cw).top > r(sw).top) failures.push("「上下文长度」排到了「支持图片」之后");
    }
    return failures;
  },

  "ai-compact": async () => {
    const failures = [];
    const r = (el) => el.getBoundingClientRect();
    const panel = document.querySelector('[data-testid="ai-panel"]');
    const thread = document.querySelector(".ai-thread");
    if (!panel || !thread) {
      failures.push("AI 面板 / 对话流缺失");
      return failures;
    }
    const pr = r(panel);
    const divider = document.querySelector('[data-testid="ai-compact-divider"]');
    if (!divider) {
      failures.push("压缩分隔行缺失（已压缩过却没有「已压缩早先 N 轮对话」）");
      return failures;
    }
    if (!/已压缩早先 4 轮对话/.test(divider.textContent ?? "")) failures.push("分隔行没写明压缩的轮数");
    // 分隔行在对话流里、位于面板内
    if (!thread.contains(divider)) failures.push("分隔行不在对话流里");
    const dr = r(divider);
    if (dr.top < pr.top - 1 || dr.bottom > pr.bottom + 1) failures.push(`分隔行落在面板外 ${Math.round(dr.top)}–${Math.round(dr.bottom)}（面板 ${Math.round(pr.top)}–${Math.round(pr.bottom)}）`);
    // 分隔行在第一条保留原文的用户气泡之前
    const users = [...document.querySelectorAll('[data-testid="ai-msg-user"]')];
    if (users.length !== 3) failures.push(`用户气泡应有 3 条（被压缩的照旧显示），实际 ${users.length}`);
    else if (!(divider.compareDocumentPosition(users[2]) & Node.DOCUMENT_POSITION_FOLLOWING)) failures.push("分隔行没有排在保留原文的轮之前");
    // 摘要默认收起（同一页面会复测两遍：上一遍展开过的话先收起，再验「默认收起」）
    const alreadyOpen = document.querySelector('[data-testid="ai-compact-summary"]') != null;
    if (alreadyOpen) {
      document.querySelector('[data-testid="ai-compact-toggle"]').click();
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    if (document.querySelector('[data-testid="ai-compact-summary"]')) failures.push("摘要默认应收起");
    // 输入条与回形针可点
    for (const sel of ['[data-testid="ai-followup-input"]', '[data-testid="ai-followup-send"]', '[data-testid="ai-attach-add"]']) {
      const el = document.querySelector(sel);
      if (!el) {
        failures.push(`输入条元素缺失 ${sel}`);
        continue;
      }
      const b = r(el);
      if (b.bottom > pr.bottom + 1) failures.push(`${sel} 被挤出面板底`);
      const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      if (!hit || !(hit === el || el.contains(hit))) failures.push(`${sel} 点不到`);
    }
    // 展开摘要：摘要在面板内；输入条仍贴底可点；对话流仍占面板高度的两成以上
    const toggle = document.querySelector('[data-testid="ai-compact-toggle"]');
    toggle.click();
    await new Promise((resolve) => setTimeout(resolve, 150));
    const summary = document.querySelector('[data-testid="ai-compact-summary"]');
    if (!summary) failures.push("点「查看摘要」后摘要没有出现");
    else {
      const sr = r(summary);
      if (sr.top < pr.top - 1 || sr.bottom > pr.bottom + 1) failures.push("摘要落在面板外");
      if (sr.height > pr.height * 0.6) failures.push(`摘要占了面板的 ${Math.round((sr.height / pr.height) * 100)}%——长摘要应在摘要框内部滚动`);
      if (!/用户提出的要求/.test(summary.textContent ?? "")) failures.push("摘要正文没有显示出来");
    }
    const tr = r(thread);
    if (tr.height < pr.height * 0.2) failures.push(`展开摘要后对话流被挤没（对话 ${Math.round(tr.height)} / 面板 ${Math.round(pr.height)}）`);
    const send = document.querySelector('[data-testid="ai-followup-send"]');
    const sb = r(send);
    if (sb.bottom > pr.bottom + 1) failures.push("展开摘要后发送钮被挤出面板底");
    const hit = document.elementFromPoint(sb.left + sb.width / 2, sb.top + sb.height / 2);
    if (!hit || !(hit === send || send.contains(hit))) failures.push("展开摘要后发送钮点不到");
    if (panel.scrollWidth > panel.clientWidth + 1) failures.push("面板横向溢出");
    // 分隔行与摘要的截图证据留在默认窗宽那张里
    return failures;
  },

  "ai-timeline": async () => {
    const failures = [];
    const thread = document.querySelector(".ai-thread");
    if (!thread) {
      failures.push("对话流缺失（.ai-thread）");
      return failures;
    }
    if (document.querySelector('[data-testid="ai-plan"]')) {
      failures.push("仍存在独立的底部命令区（[data-testid=ai-plan]）——对话与执行未合并为单一时间线");
    }
    if (document.querySelector('[data-testid="ai-msg-tool-call"]')) {
      failures.push("已被执行卡承载的命令仍重复渲染了原始工具调用气泡");
    }
    const step1 = document.querySelector('[data-testid="ai-plan-step-step-1"]');
    const step2 = document.querySelector('[data-testid="ai-plan-step-step-2"]');
    const assistants = [...document.querySelectorAll('[data-testid="ai-msg-assistant"]')];
    const users = [...document.querySelectorAll('[data-testid="ai-msg-user"]')];
    if (!step1 || !step2 || assistants.length < 2 || users.length < 2) {
      failures.push(
        `时间线节点不完整（users=${users.length}, assistants=${assistants.length}, step1=${!!step1}, step2=${!!step2}）`,
      );
      return failures;
    }
    const r = (el) => el.getBoundingClientRect();
    // 严格从上到下：user1 -> step1 -> reply1 -> user2 -> reply2 -> step2
    const seq = [
      ["user1", users[0]],
      ["step1", step1],
      ["reply1", assistants[0]],
      ["user2", users[1]],
      ["reply2", assistants[1]],
      ["step2", step2],
    ];
    for (let i = 0; i < seq.length - 1; i++) {
      const [na, a] = seq[i];
      const [nb, b] = seq[i + 1];
      if (r(a).bottom > r(b).top + 2) {
        failures.push(
          `时间线错序或重叠：${na}(bottom=${Math.round(r(a).bottom)}) 未在 ${nb}(top=${Math.round(r(b).top)}) 上方`,
        );
      }
    }
    // 成功步骤默认折叠，点展开后出现输出且不撑出横向溢出
    if (document.querySelector('[data-testid="ai-plan-result-step-1"]')) {
      failures.push("已成功执行的命令卡默认未收起");
    }
    const toggle1 = document.querySelector('[data-testid="ai-plan-toggle-step-1"]');
    if (!toggle1) {
      failures.push("已成功执行的命令卡缺少展开切换钮");
    } else {
      toggle1.click();
      await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
      if (!document.querySelector('[data-testid="ai-plan-result-step-1"]')) {
        failures.push("点击展开后未显示执行结果");
      }
      toggle1.click();
      await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
    }
    // 待确认卡的执行钮必须可见可点
    const run2 = document.querySelector('[data-testid="ai-plan-run-step-2"]');
    if (!run2) {
      failures.push("待确认命令卡缺少执行按钮");
    } else {
      const rb = r(run2);
      const hit = document.elementFromPoint(rb.left + rb.width / 2, rb.top + rb.height / 2);
      if (!hit || !(hit === run2 || run2.contains(hit))) {
        failures.push("待确认命令卡的执行按钮点不到（被遮挡或越出可视区）");
      }
    }
    // 用户气泡与 AI 气泡必须左右分栏且底色可辨（2026-12-01 用户要求：类似微信聊天区分双方）
    const u0 = r(users[0]);
    const a0 = r(assistants[0]);
    const tr = r(thread);
    if (u0.left <= a0.left + 8) {
      failures.push(
        `用户气泡未靠右区分（user.left=${Math.round(u0.left)}, ai.left=${Math.round(a0.left)}）`,
      );
    }
    if (tr.right - u0.right > 24) {
      failures.push(
        `用户气泡未贴右侧（距对话右缘 ${Math.round(tr.right - u0.right)}px）`,
      );
    }
    const uBg = getComputedStyle(users[0]).backgroundColor;
    const aBg = getComputedStyle(assistants[0]).backgroundColor;
    if (uBg === aBg) {
      failures.push(`用户气泡与 AI 气泡底色相同（${uBg}），无法区分`);
    }
    // 风险等级徽章不得被挤成竖排多行（2026-12-01 截图自查抓到紧凑行里「需确认」三字竖排）
    for (const badge of document.querySelectorAll(".ai-exec-card .ai-level")) {
      const bb = r(badge);
      if (bb.height > 28) {
        failures.push(`风险等级徽章高度 ${Math.round(bb.height)}px > 28px（被挤成多行竖排）`);
      }
    }
    if (document.documentElement.scrollWidth > window.innerWidth + 1) {
      failures.push(
        `横向溢出：内容宽 ${document.documentElement.scrollWidth} > 视口 ${window.innerWidth}`,
      );
    }
    return failures;
  },

  // 主机侧栏的折叠/展开两态（2026-11-13 用户要求：侧栏要能折叠/展开，整体
  // 布局要适配；2026-12-02 裁定折叠 = 完全收起）。断言两态各自该有的样子。
  shell: () => {
    const failures = [];
    const sidebar = document.querySelector('[data-testid="app-sidebar"]');
    const main = document.querySelector(".main-area");
    const resizer = document.querySelector(".sidebar-resizer");
    const rail = document.querySelector(".icon-rail");
    if (!main) {
      failures.push("主区缺失（.main-area）");
      return failures;
    }
    const collapsed = sidebar == null;
    const sr = sidebar?.getBoundingClientRect();
    const mr = main.getBoundingClientRect();

    if (collapsed) {
      // 完全收起态（2026-12-02 用户裁定：折叠不再保留 64px 胶囊列）：
      // 侧栏整体不渲染，展开钮移到图标轨（锁定键正上方）。
      if (resizer) {
        failures.push("折叠态仍留着分隔条（拖拽条应随侧栏一起收掉）");
      }
      const expand = document.querySelector('[data-testid="rail-expand-sidebar"]');
      if (!expand) {
        failures.push("折叠态图标轨没有「展开主机面板」入口");
      } else {
        const er = expand.getBoundingClientRect();
        if (er.width === 0 || er.height === 0) {
          failures.push("「展开主机面板」按钮尺寸为 0（不可见）");
        } else {
          const hit = document.elementFromPoint(er.left + er.width / 2, er.top + er.height / 2);
          if (!hit || !(hit === expand || expand.contains(hit))) {
            failures.push("「展开主机面板」按钮点不到（被别的元素挡住）");
          }
          const lock = document.querySelector('[data-testid="rail-lock"]');
          if (lock && expand.nextElementSibling !== lock) {
            failures.push("展开钮不在锁定键正上方（两钮不相邻）");
          }
        }
      }
    } else {
      // 展开态：宽度是用户设定值 + 有分隔条 + **有可见的折叠按钮**
      if (Math.round(sr.width) <= 64) {
        failures.push(`展开态宽度 ${Math.round(sr.width)}px 异常（过窄）`);
      }
      if (!resizer) {
        failures.push("展开态没有分隔条（拖拽条丢了）");
      }
      const collapse = document.querySelector('[data-testid="sidebar-collapse"]');
      if (!collapse) {
        failures.push("展开态没有可见的「折叠」入口（只能记快捷键/翻菜单）");
      } else {
        const cr = collapse.getBoundingClientRect();
        if (cr.width === 0 || cr.height === 0) {
          failures.push("「折叠」按钮尺寸为 0（不可见）");
        } else {
          const hit = document.elementFromPoint(cr.left + cr.width / 2, cr.top + cr.height / 2);
          if (!hit || !(hit === collapse || collapse.contains(hit))) {
            failures.push("「折叠」按钮点不到（被别的元素挡住）");
          }
        }
      }
    }

    // 布局适配：主区必须紧贴侧栏右缘（无空隙），且不与图标轨重叠。
    // 只比侧栏右缘与主区左缘——分隔条用负边距（margin: 0 -3px）骑在边界上，
    // 把它算进「占用宽度」会把判据算歪。折叠态侧栏不存在 → 主区左缘应紧贴图标轨。
    if (sidebar) {
      const gap = mr.left - sr.right;
      if (Math.abs(gap) > 4) {
        failures.push(`侧栏与主区之间有 ${Math.round(gap)}px 空隙/重叠（布局没适配）`);
      }
      if (rail) {
        const rr = rail.getBoundingClientRect();
        if (sr.left < rr.right - 2) {
          failures.push("侧栏压住了图标轨（两栏重叠）");
        }
      }
    } else {
      if (rail) {
        const rr = rail.getBoundingClientRect();
        if (mr.left < rr.right - 2) {
          failures.push("折叠态主区压住了图标轨（两栏重叠）");
        }
      }
    }
    return failures;
  },
};

/**
 * 附件视图的 node 侧断言（2026-12-18 附件功能）：往两个隐藏的文件选择框里塞**真实文件**
 * （playwright setInputFiles），验证对话框之后的那一段——读取、判定、进待发区 / 出类型
 * 提示。原生对话框是系统提供的，无头环境验不了。
 */
async function attachPickerChecks(page) {
  const failures = [];
  const PNG_1X1 = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "base64",
  );
  const count = () =>
    page.evaluate(() => document.querySelectorAll('[data-testid="ai-attach-pending"] > *').length);
  const names = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('[data-testid="ai-attach-pending"] .ai-attach-name')].map(
        (n) => n.textContent ?? "",
      ),
    );
  const noticeText = () =>
    page.evaluate(() => document.querySelector('[data-testid="ai-attach-notice"]')?.textContent ?? "");
  const before = await count();
  // 一次选两个：一个真文本文件 + 一个扩展名是 .log、内容却是二进制的——前者进待发区，后者出类型提示。
  await page.setInputFiles('[data-testid="ai-attach-input-file"]', [
    { name: "chosen.yaml", mimeType: "text/plain", buffer: Buffer.from("host: 10.1.2.3\nport: 8080\n") },
    {
      name: "fake.log",
      mimeType: "application/octet-stream",
      buffer: Buffer.from([0x50, 0x4b, 0x00, 0x01, 0x41]),
    },
  ]);
  await page.waitForTimeout(400);
  const afterText = await count();
  if (afterText !== before + 1) {
    failures.push(`选择文本文件后待发区没有正好多出一条（前 ${before} / 后 ${afterText}）`);
  }
  if (!(await names()).includes("chosen.yaml")) failures.push("待发区里没有所选的文本文件名");
  if (await names().then((ns) => ns.includes("fake.log"))) failures.push("内容是二进制的伪文本文件进了待发区");
  const notice = await noticeText();
  if (!notice.includes("fake.log")) failures.push("内容是二进制的伪文本文件没有出类型提示");
  await page.setInputFiles('[data-testid="ai-attach-input-image"]', {
    name: "chosen.png",
    mimeType: "image/png",
    buffer: PNG_1X1,
  });
  await page.waitForTimeout(400);
  if ((await count()) !== afterText + 1) failures.push("选择图片后待发区没有多出一条");
  const thumb = await page.evaluate(() =>
    [...document.querySelectorAll('[data-testid="ai-attach-thumb"]')].some(
      (img) => img.getAttribute("alt") === "chosen.png",
    ),
  );
  if (!thumb) failures.push("待发区里没有所选图片的缩略图");
  return failures;
}

async function main() {
  const { chromium } = resolvePlaywright();
  const server = await ensureServer();
  // 服务起好后，后面任何一步失败（典型：无头浏览器可执行文件缺失）都必须
  // 收掉自起的 vite。此前 try/finally 只包了视图循环，launch 抛错时进程直接
  // 退出，1420 端口被孤儿 vite 占着（2026-12-05 本机复现：之后每次
  // `npm run dev` 都报端口被占，且后续守卫静默复用这个旧进程）。
  let browser = null;
  const results = [];
  let hadPageError = false;
  try {
    mkdirSync(OUT_DIR, { recursive: true });
    browser = await chromium.launch();
    const context = await browser.newContext({
      viewport: VIEWPORT,
      deviceScaleFactor: 1,
      locale: "zh-CN",
    });
    // 设置页签的主题带入：window.name 形如 ottr-theme:dark 时，在页面脚本启动前
    // 写入主题键（与 README 配图脚本同一把钥匙）。window.name 跨导航保留，所以
    // 每轮设置页签跑完要清掉，免得后面的视图被带着深色跑。
    await context.addInitScript(() => {
      const m = /^ottr-theme:(light|dark)$/.exec(window.name);
      if (!m) return;
      try {
        localStorage.setItem("ottr.settings.theme", m[1]);
      } catch {
        /* 隐私模式等写不进去：这一轮会在上面的「主题没带上」检查里现形 */
      }
    });
    const page = await context.newPage();
    page.on("pageerror", (e) => {
      hadPageError = true;
      process.stderr.write(`[pageerror] ${String(e.message)}\n`);
    });

    for (const view of VIEWS) {
      if (ONLY && !view.name.includes(ONLY)) continue;
      // 库级视图跑两轮（2026-11-12 补强）：空态（?empty=1）与有内容态。
      // 空态看不出列表密度下的排版问题，有内容态看不出空态的按钮悬空问题。
      const modes =
        view.kind === "library"
          ? ["data", "empty"]
          : view.kind === "settings-pane"
            ? ["light", "dark"]
            : ["data"];
      for (const mode of modes) {
        const query = mode === "empty" ? "&empty=1" : "";
        // 设置页签的主题经 window.name 带入（页面脚本启动前写入主题键，见 main 里登记的启动脚本）
        if (view.kind === "settings-pane") {
          await page.evaluate((m) => {
            window.name = `ottr-theme:${m}`;
          }, mode);
        }
        const url = `${server.url}/dev-preview.html${view.url}${query}&lang=zh-CN`;
        await page.goto(url, { waitUntil: "domcontentloaded" });
        await page.waitForFunction(() => window.__shotReady__ === true, null, {
          timeout: 20000,
        });
        await page.waitForTimeout(500); // 字体/布局落定
        let failures = await page.evaluate(CHECKS[view.kind]);
        const tag0 =
          mode === "empty" ? "空态" : mode === "dark" ? "深色" : mode === "light" ? "浅色" : "有数据";
        if (view.kind === "settings-pane") {
          // 主题没带上 = 这一轮白跑：必须亲眼确认页面确实是深色 / 浅色
          const applied = await page.evaluate(() => document.documentElement.getAttribute("data-theme") ?? "");
          const want = mode === "dark" ? "dark" : null;
          if (want !== null && applied !== want) failures.push(`主题没有切到深色（data-theme=${applied || "(无)"}）`);
        }
        // 智能页：点一次「测试连接」，等结果行出现后再查一遍（结果行可能是一整句带
        // 地址的报错：不折行就会右侧被裁、整页多出横向滚动条——2026-12-21 真机）。
        if (view.name === "settings-ai") {
          await page.evaluate(() => {
            document.querySelector('[data-testid^="ai-provider-test-"]')?.click();
          });
          const appeared = await page
            .waitForFunction(
              () => document.querySelector('[data-testid^="ai-test-result-"]') !== null,
              null,
              { timeout: 8000 },
            )
            .then(() => true)
            .catch(() => false);
          const after = appeared
            ? await page.evaluate(CHECKS[view.kind])
            : ["点「测试连接」后没有出现结果行"];
          failures.push(...after.map((f) => `测试连接后: ${f}`));
          if (appeared) {
            // 预览里的结果只有一句短话（Failed to fetch），撑不出问题——换成真机上那句带
            // 地址的长报错再量：不许把页签撑出横向滚动，也不许在卡片右侧被裁掉。
            const fit = await page.evaluate(() => {
              const row = document.querySelector('[data-testid^="ai-test-result-"]');
              const st = row?.querySelector(".settings-status");
              if (!st) return "结果行里没有状态文字";
              const node = [...st.childNodes].find((n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim());
              if (!node) return "状态文字不是文本节点";
              node.textContent =
                "无法连接到 http://127.0.0.1:18080：error sending request for url (http://127.0.0.1:18080/v1/chat/completions)";
              const card = row.closest(".settings-card");
              const panes = document.querySelector(".settings-panes");
              if (panes.scrollWidth > panes.clientWidth + 1) return "长报错把页签内容撑出了横向滚动";
              if (st.getBoundingClientRect().right > card.getBoundingClientRect().right - 4) {
                return "长报错在卡片右侧被裁掉";
              }
              return "";
            });
            if (fit) failures.push(`测试连接后: ${fit}`);
          }
        }
        // 每条失败只列一次（带这一轮的标签）——此前未带标签的原句也会再列一遍
        failures = failures.map((f) => `${tag0}: ${f}`);
        if (view.kind === "ai-attach") {
          const picker = await attachPickerChecks(page);
          failures.push(...picker.map((f) => `${tag0}: ${f}`));
        }
        // AI 面板在场的窄窗复测（2026-11-10 审计：38vw 口径在默认窗宽 1280 下
        // 不触发，窗口收窄后视图切换钮被推出可视区）：900px 宽重跑一遍会话断言。
        // 库级视图同样窄窗复测（长文本/多列在窄窗下的挤压）。
        if (
          view.kind === "session" ||
          view.kind === "library" ||
          view.kind === "ai-live" ||
          view.kind === "ai-attach" ||
          view.kind === "ai-compact" ||
          view.kind === "settings-ai-form" ||
          view.kind === "settings-pane"
        ) {
          // 设置页按窗口最小宽度（720）留边后复测：窄了名称折行、控件被挤歪都会在这里现形
          await page.setViewportSize(
            view.kind === "settings-pane" ? { width: 780, height: 720 } : { width: 900, height: 720 },
          );
          await page.waitForTimeout(400);
          const narrow = await page.evaluate(CHECKS[view.kind]);
          failures.push(...narrow.map((f) => `窄窗(${view.kind === "settings-pane" ? 780 : 900}px): ${f}`));
          await page.setViewportSize(VIEWPORT);
          await page.waitForTimeout(300);
        }
        const suffix =
          mode === "empty" ? "-empty" : view.kind === "settings-pane" ? `-${mode}` : "";
        const shot = path.join(OUT_DIR, `${view.name}${suffix}.png`);
        await page.screenshot({ path: shot });
        results.push({ view: `${view.name}/${mode}`, failures, shot });
        const tag = failures.length === 0 ? "PASS" : "FAIL";
        process.stdout.write(`${tag}  ${view.name}/${mode}\n`);
        for (const f of failures) process.stdout.write(`      ✗ ${f}\n`);
      }
      if (view.kind === "settings-pane") {
        await page.evaluate(() => {
          window.name = "";
        });
      }
    }
  } finally {
    await browser?.close().catch(() => {});
    server.close();
  }

  const bad = results.filter((r) => r.failures.length > 0);
  process.stdout.write(
    `\n${results.length - bad.length}/${results.length} 视图通过；截图在 ${OUT_DIR}\n`,
  );
  if (bad.length > 0 || hadPageError) {
    process.exitCode = 1;
  }
}

main().catch((e) => {
  process.stderr.write(String(e?.stack ?? e) + "\n");
  process.exit(1);
});
