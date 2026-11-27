// AI 诊断面板布局量测（2026-11-02 用户反馈「顶部被遮盖」）。
//
// 布局类修复**不允许只靠截图目检**（remote-device-testing 纪律）：注入
// getBoundingClientRect 量测脚本，断言关键几何关系：
//   1. 面板顶边 ≤ 主区顶边（面板整高，标题不被上方工具行压住）；
//   2. 面板顶边 < 工具行底边 - 容差（面板顶在工具行**之上**，不是之下）；
//   3. 面板底边 = 主区底边（整高到窗口底部）；
//   4. 面板左边界 ≥ 工具行右边界（工具行不横跨面板列）。
//
// 用法：node scripts/measure-ai-panel.mjs
import { createRequire } from "node:module";
import { createServer } from "vite";

const require = createRequire(import.meta.url);
const { chromium } = require(
  process.env.PLAYWRIGHT_PATH ?? "/Users/guxiaolong/.npm/_npx/e41f203b7505f1fb/node_modules/playwright",
);

const server = await createServer({ server: { port: 1430 } });
await server.listen();

const browser = await chromium.launch({ headless: true });

async function measure(mode, viewport) {
  const page = await browser.newPage({ viewport });
  await page.goto(`http://localhost:1430/dev-preview.html?shot=${mode}`);
  await page.waitForSelector('[data-testid="main-area"]', { timeout: 15000 });
  await page.waitForTimeout(500);
  const geo = await page.evaluate(() => {
    const r = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return {
        top: b.top,
        bottom: b.bottom,
        left: b.left,
        right: b.right,
        width: b.width,
        height: b.height,
        // 内容高（盒子被压扁时 > height——气泡溢出盖住下一节的判据）
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      };
    };
    const bubbles = [...document.querySelectorAll(".ai-bubble")].map((el) => {
      const b = el.getBoundingClientRect();
      return {
        top: b.top,
        bottom: b.bottom,
        height: b.height,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        role: el.getAttribute("data-testid"),
      };
    });
    return {
      panel: r('[data-testid="ai-panel"]'),
      mainArea: r('[data-testid="main-area"]'),
      body: r(".main-area-body"),
      termRow: r(".term-main-row"),
      holder: r('[data-testid="term-holder"]'),
      toolbarRow: r(".term-toolbar-row"),
      badge: r('[data-testid="ai-exit-code"]'),
      panelHead: r(".ai-panel-head"),
      request: r('[data-testid="ai-request"]'),
      thread: r(".ai-thread"),
      usage: r('[data-testid="ai-usage"]'),
      followup: r(".ai-followup-row"),
      threadOverflowY: (() => {
        const el = document.querySelector(".ai-thread");
        return el ? getComputedStyle(el).overflowY : null;
      })(),
      panelOverflowY: (() => {
        const el = document.querySelector('[data-testid="ai-panel"]');
        return el ? getComputedStyle(el).overflowY : null;
      })(),
      bubbles,
    };
  });
  await page.close();
  return geo;
}

const withPanel = await measure("ai-panel", { width: 1440, height: 860 });
const withoutPanel = await measure("terminal", { width: 1440, height: 860 });
const narrow = await measure("ai-panel", { width: 1024, height: 860 });
// 超长诊断命令卡（2026-11-27 用户报障「title 跟随滚动」的触发条件）：
// 固定行合计被 300 行命令撑过面板高——头部/底部行必须结构性钉死，
// 命令卡内部滚动兜底。
const tall = await measure("ai-panel-tall", { width: 1440, height: 860 });

await browser.close();
await server.close();

console.log("with-panel:", JSON.stringify(withPanel, null, 2));

const EPS = 1.5;
const checks = [
  // --- 有面板：面板整高右栏，标题与徽章不被工具行压住 ---
  ["面板整高：面板顶 == 主区顶", Math.abs(withPanel.panel.top - withPanel.mainArea.top) <= EPS],
  [
    "面板在工具行之上：面板顶 < 工具行底",
    withPanel.panel.top < withPanel.toolbarRow.bottom - EPS,
  ],
  [
    "面板整高：面板底 == 主区底",
    Math.abs(withPanel.panel.bottom - withPanel.mainArea.bottom) <= EPS,
  ],
  [
    "工具行不横跨面板列：工具行右 <= 面板左",
    withPanel.toolbarRow.right <= withPanel.panel.left + EPS,
  ],
  [
    "标题在面板内（未被裁切）：面板头顶 >= 面板顶",
    withPanel.panelHead.top >= withPanel.panel.top - EPS,
  ],
  [
    "退出码徽章在面板内：徽章顶 >= 面板顶",
    withPanel.badge.top >= withPanel.panel.top - EPS,
  ],
  // --- 无面板：左列不得塌陷（内容区必须占满主区高度）---
  [
    "无面板：内容区未塌陷（term-main-row 高度 ≈ 主区高度）",
    withoutPanel.termRow.height > withoutPanel.mainArea.height * 0.8,
  ],
  [
    "无面板：左列铺满主区宽",
    Math.abs(withoutPanel.body.right - withoutPanel.mainArea.right) <= EPS,
  ],
  // --- 窄窗：面板仍整高且不越界 ---
  [
    "窄窗(1024)：面板整高不塌",
    Math.abs(narrow.panel.bottom - narrow.mainArea.bottom) <= EPS,
  ],
  [
    "窄窗(1024)：工具行不越面板列",
    narrow.toolbarRow.right <= narrow.panel.left + EPS,
  ],
  // --- 多轮气泡流（批次二 C 项）：气泡不得被 flex 压扁、不得画出线程框 ---
  //
  // 回归由来（真机 192.168.9.102 多轮追问时抓到）：`.ai-thread` 是 flex 列
  // 且 flex:1，气泡默认可收缩 → 内容高度超出盒子后**溢出**画到下一节
  // （用量行被答案文字穿过）。判据：
  //   a) 气泡内容高 ≤ 盒高（没被压扁）；
  //   b) 线程框自身裁剪内容（overflow-y=auto/scroll）且框底不越过用量行。
  ...withPanel.bubbles.map((b, i) => [
    `气泡 ${i} 未被压扁（内容高 ≤ 盒高）`,
    b.scrollHeight <= b.clientHeight + EPS,
  ]),
  [
    "线程内容被裁剪在框内（overflow-y=auto/scroll）",
    withPanel.threadOverflowY === "auto" || withPanel.threadOverflowY === "scroll",
  ],
  [
    "线程框底 ≤ 用量行顶（答案文字不压用量行）",
    withPanel.thread.bottom <= withPanel.usage.top + EPS,
  ],
  [
    "末气泡可见部分 ≤ 用量行顶（滚动区外不外溢）",
    withPanel.bubbles.length > 0 &&
      Math.min(
        withPanel.bubbles[withPanel.bubbles.length - 1].bottom,
        withPanel.thread.bottom,
      ) <= withPanel.usage.top + EPS,
  ],
  [
    "追问输入条在面板内（贴底不越界）",
    withPanel.followup != null &&
      withPanel.followup.bottom <= withPanel.panel.bottom + EPS,
  ],
  // --- 面板滚动收口（2026-11-27「title 跟随滚动」修复）：滚动只属于
  //     消息区与命令卡内部，面板本体不再是滚动容器 ---
  [
    "面板本体不是滚动容器（overflow-y=hidden）",
    withPanel.panelOverflowY === "hidden",
  ],
  [
    "长命令卡：面板滚动仍收口（结构不随内容翻转）",
    tall.panelOverflowY === "hidden",
  ],
  [
    "长命令卡：标题仍钉在面板内（top/底都不出面板可视区）",
    tall.panelHead != null &&
      tall.panelHead.top >= tall.panel.top - EPS &&
      tall.panelHead.bottom <= tall.panel.bottom + EPS,
  ],
  [
    "长命令卡：命令卡被 max-height 钳制（≤ 面板高 40% + 盒模型余量）",
    // 40% 按盒模型作用于内容盒（padding 6+6 / border 1+1 在外），放 16px 余量。
    tall.request != null &&
      tall.request.height <= tall.panel.height * 0.4 + 16 + EPS,
  ],
  [
    "长命令卡：消息区仍可用（高度 > 0）",
    tall.thread != null && tall.thread.height > 0,
  ],
  [
    "长命令卡：追问输入条仍贴底可达",
    tall.followup != null &&
      tall.followup.bottom <= tall.panel.bottom + EPS,
  ],
];

let ok = true;
for (const [name, pass] of checks) {
  console.log(`${pass ? "✓" : "✗"} ${name}`);
  if (!pass) ok = false;
}
console.log(ok ? "PANEL_LAYOUT_OK" : "PANEL_LAYOUT_FAIL");
process.exit(ok ? 0 : 1);
