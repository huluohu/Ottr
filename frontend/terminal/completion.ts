// suggest 只查询候选。GhostController 等待命令行回显，只有 Shift+→ 可写入建议后缀。
//
// 跟踪模型的动机：
// * 从提示符起点记锚点与输入：建议只对当前这条输入行有意义。记下提示符文本和
//   逐键累积的输入，才能随时拿终端缓冲对账，而不是猜光标左边是什么。
// * 采纳前现读核对：记的账可能与终端不一致（Tab 补全、粘贴、shell 改写）。采纳
//   会把文本写进 PTY，写错即误执行——只有缓冲里的行等于「提示符 + 已记输入」
//   且光标右侧无非空白时才写。
// * 待重读：Tab、粘贴、方向键这类自转发键改了输入行，无法逐键追踪。不清态，
//   只标记待重读，下一个可打印键到来时从缓冲把整行读回来，继续出建议。
// ---------------------------------------------------------------------------
// 纯引擎
// ---------------------------------------------------------------------------

/** 补全查询：line = 光标所在行文本（提示符剥离后），cursor = 光标字符索引。 */
export interface CompletionQuery {
  line: string;
  cursor: number;
}

/** 补全来源（缓存形态：数组序 = 最近优先序，index 0 最新）。 */
export interface CompletionSources {
  /** 本 host 历史（history_search 空 query 拉取的最近 N 条，前端规范化）。 */
  hostHistory: readonly string[];
  /** 跨 host 历史（hostId=null 同款拉取）。 */
  globalHistory: readonly string[];
}

export type CompletionSourceKind = "host-history" | "global-history" | "builtin";

export interface CompletionSuggestion {
  /** 追加在光标后的 ghost 文本（不改动已输入部分）。 */
  suffix: string;
  source: CompletionSourceKind;
}

/** 输入行长度守卫：超长行（如 cat 大文件后编辑）不做补全。 */
export const MAX_INPUT_CHARS = 2000;
/** 建议长度守卫：超长补全（多行命令残留等）不展示也不采纳。 */
export const MAX_SUFFIX_CHARS = 500;

/** 内置常用命令表（约 56 条；命令本身 i18n 无关）。数组序 = 同输入下的
 * 内置表内优先序（常用者在前）。 */
export const BUILTIN_COMMANDS: readonly string[] = [
  "ls -la",
  "ls",
  "cd ..",
  "pwd",
  "git status",
  "git log --oneline",
  "git diff",
  "git pull",
  "git push",
  "git branch",
  "git checkout",
  "git add -A",
  "git stash",
  "docker ps -a",
  "docker ps",
  "docker images",
  "docker logs -f",
  "docker exec -it",
  "docker compose up -d",
  "docker compose down",
  "kubectl get pods -A",
  "kubectl get pods",
  "kubectl logs -f",
  "kubectl apply -f",
  "systemctl status",
  "systemctl restart",
  "journalctl -xe",
  "journalctl -u",
  "tail -f",
  "tail -n 100",
  "grep -rn",
  "find . -name",
  "df -h",
  "du -sh",
  "free -h",
  "ps aux",
  "top",
  "htop",
  "ss -tlnp",
  "lsof -i",
  "netstat -tlnp",
  "ping -c 4",
  "curl -I",
  "wget",
  "tar -czf",
  "tar -xzf",
  "mkdir -p",
  "cp -r",
  // M-3（评审）：不放 rm -rf——rm+Tab 一步写出危险前缀不妥（产品口味；
  // 历史里真跑过的话仍会由 host 历史面命中，引擎不特判）
  "chmod +x",
  "ln -s",
  "vim",
  "nvim",
  "cat",
  "echo",
  "which",
  "history",
];

/** 命令分隔符后的段起点（`ls && doc` → 补全只看 `doc` 起的活性段）。 */
export function activeSegmentStart(before: string): number {
  let start = 0;
  for (const sep of ["&&", "||", ";", "|"]) {
    const i = before.lastIndexOf(sep);
    if (i >= 0) start = Math.max(start, i + sep.length);
  }
  return start;
}

/** 去重（保序，首个出现者胜 = 最近者优先）；空串剔除。 */
export function dedupeCommands(commands: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const cmd of commands) {
    if (cmd === "" || seen.has(cmd)) continue;
    seen.add(cmd);
    out.push(cmd);
  }
  return out;
}

function usableCandidate(cmd: string): boolean {
  // 历史中的回车、换行或其他控制字符不能作为击键写回。
  return isPrintable(cmd);
}

function clippedSuffix(suffix: string): string | null {
  return suffix.length > MAX_SUFFIX_CHARS ? null : suffix;
}

/** cmd 中首个以 token 为前缀的词 → 自「已输入长度」起的剩余文本；无可补
 * （命中词后无内容）→ null。`com` vs `git commit -m x` → `mit -m x`。 */
function tokenRemainder(cmd: string, token: string): string | null {
  const word = /\S+/g;
  let m: RegExpExecArray | null;
  while ((m = word.exec(cmd)) !== null) {
    if (!m[0].startsWith(token)) continue;
    const rest = cmd.slice(m.index + token.length);
    if (rest.trim() === "") continue; // 命中词是命令末尾：没有可补内容
    return rest;
  }
  return null;
}

/**
 * 补全主入口。匹配两段式（fish 语义）：
 *   Pass A 行前缀续接：`doc` → `ker ps -a`、`docker ` → `ps -a`；
 *   Pass B token 前缀回退：当前词命中历史任一 token → 补该词余部 + 后文。
 * 排序 = 来源优先（host 历史 > 全局历史 > 内置表），来源内数组序（最近优先）
 * 首个命中即返回（去重由缓存层 + 首中即返共同保证）。无候选 → null。
 */
export function suggest(
  query: CompletionQuery,
  sources: CompletionSources,
): CompletionSuggestion | null {
  const { line } = query;
  if (line.length > MAX_INPUT_CHARS) return null; // 超长行守卫
  const cursor = Math.min(Math.max(query.cursor, 0), line.length);
  const before = line.slice(0, cursor);
  const segment = before.slice(activeSegmentStart(before)).replace(/^\s+/, "");
  if (segment === "") return null; // 空输入/纯空白：不打扰
  const lists: Array<[readonly string[], CompletionSourceKind]> = [
    [sources.hostHistory, "host-history"],
    [sources.globalHistory, "global-history"],
    [BUILTIN_COMMANDS, "builtin"],
  ];
  for (const [list, source] of lists) {
    for (const cmd of list) {
      if (!usableCandidate(cmd) || !cmd.startsWith(segment)) continue;
      const suffix = clippedSuffix(cmd.slice(segment.length));
      if (suffix !== null && suffix !== "") return { suffix, source };
    }
  }
  const tokenMatch = /(\S+)$/.exec(segment);
  if (!tokenMatch) return null; // 段尾是空白：token 回退无锚点
  const token = tokenMatch[1];
  for (const [list, source] of lists) {
    for (const cmd of list) {
      if (!usableCandidate(cmd)) continue;
      const rest = tokenRemainder(cmd, token);
      const suffix = rest !== null ? clippedSuffix(rest) : null;
      if (suffix !== null) return { suffix, source };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// 渲染层：xterm 缓冲/装饰的结构面（测试造假件；真 XTerm 结构兼容——方法
// 双变参数，同 CommandWatch MinimalTerm 惯例）
// ---------------------------------------------------------------------------

export interface GhostCellView {
  getChars(): string;
  getWidth(): number;
}

export interface GhostBufferLine {
  translateToString(trimRight: boolean): string;
  getCell(x: number): GhostCellView | undefined;
}

export interface GhostMarker {
  line: number;
  dispose(): void;
}

export interface GhostDecoration {
  onRender(cb: (element: HTMLElement) => void): { dispose(): void };
  dispose(): void;
}

export interface GhostDecorationOptions {
  marker: GhostMarker;
  x?: number;
  width?: number;
}

/** GhostController 消费的 xterm 最小结构面。 */
export interface GhostTerm {
  cols: number;
  buffer: {
    active: {
      /** 主/备缓冲（C-1：alt buffer = 全屏 TUI，ghost 挂起全透传）。 */
      type: "normal" | "alternate";
      baseY: number;
      cursorY: number;
      cursorX: number;
      length: number;
      getLine(y: number): GhostBufferLine | undefined;
    };
  };
  registerMarker(cursorYOffset?: number): GhostMarker | undefined;
  registerDecoration(options: GhostDecorationOptions): GhostDecoration | undefined;
}

// ---------------------------------------------------------------------------
// 宽度工具（CJK 宽字符的列↔字符换算；emoji/全角按 2 列）
// ---------------------------------------------------------------------------

const WIDE_RANGES: Array<[number, number]> = [
  [0x1100, 0x115f],
  [0x2e80, 0x303e],
  [0x3041, 0x33ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xa000, 0xa4cf],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe30, 0xfe4f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x1f300, 0x1faff],
  [0x20000, 0x3fffd],
];

export function charCellWidth(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  for (const [lo, hi] of WIDE_RANGES) {
    if (cp >= lo && cp <= hi) return 2;
  }
  return 1;
}

export function cellWidthOf(text: string): number {
  let width = 0;
  for (const ch of text) width += charCellWidth(ch);
  return width;
}

/** 按 ≤maxCells 列截断文本（装饰宽度与文本一致，防溢出换行）。 */
export function clipToCells(text: string, maxCells: number): string {
  let width = 0;
  let out = "";
  for (const ch of text) {
    const w = charCellWidth(ch);
    if (width + w > maxCells) break;
    out += ch;
    width += w;
  }
  return out;
}

/** 行内光标列（单元格数）→ 字符前缀（CJK 宽字符不漂移；空单元格计空白）。 */
export function lineTextUpToColumn(line: GhostBufferLine, colX: number): string {
  let text = "";
  let width = 0;
  for (let x = 0; width < colX && x < 5000; x++) {
    const cell = line.getCell(x);
    if (!cell) break;
    const w = cell.getWidth();
    // I-1：width=0 的间隙单元（宽字符右半格）与组合字符单元不追加字符——
    // 宽字符本体已在上一格 getChars()，把间隙当空格会在 CJK 行文本插幽灵
    // 空格、令输入对账失配
    if (w === 0) continue;
    const chars = cell.getChars();
    text += chars === "" ? " " : chars;
    width += w;
  }
  return text;
}

// ---------------------------------------------------------------------------
// GhostController：decoration 渲染 + onData 按键语义
// ---------------------------------------------------------------------------

export interface GhostHooks {
  /** 补全来源现取（会话 host 维度，缓存层供）。 */
  sources: () => CompletionSources;
  /** 挂起开关（设置关、失焦、切走 pane、传输态等）：false = 不出灰字不采纳，
      跟踪状态保留。 */
  enabled: () => boolean;
  /** Shift+→ 采纳回调：把补全剩余文本写入 PTY（与击键同一 write_session 路）。 */
  onAccept: (suffix: string) => void;
}

/** 采纳键 ⇧→ 的 onData 序列。埋点的采纳判定（inputTrace.ts）从这里引：
 * 单一来源，防两边漂移。 */
export const ACCEPT_SEQUENCE = "\x1b[1;2C";
/** 令输入行不复存在的键，命中即整体清态：回车/换行执行命令，Ctrl-C 弃行，
 * Ctrl-L 清屏重绘提示符。 */
const LINE_ENDING_KEYS: readonly string[] = ["\r", "\n", "\x03", "\x0c"];

export class GhostController {
  private decoration: GhostDecoration | null = null;
  private marker: GhostMarker | null = null;
  private suffix: string | null = null;
  private rendered = false;
  private atPrompt = false;
  private anchor: { row: number; col: number; prompt: string } | null = null;
  private input = "";
  private dismissed = false;
  /** 待重读：自转发键改了输入行，下一个可打印键从缓冲重读；标记未清不出灰字。 */
  private reread = false;
  private color = "#808080";

  constructor(
    private readonly term: GhostTerm,
    private readonly hooks: GhostHooks,
  ) {}

  /** ghost 灰字颜色（语义令牌：主题 ANSI brightBlack = 注释灰）。 */
  setColor(color: string): void {
    this.color = color;
  }

  promptStart(): void {
    this.reset();
    this.atPrompt = true;
  }

  /** onData 前置按键语义，返回 true = 已消费（采纳），否则原样透传。只跟踪 A
      之后锚点所在行上的编辑：可打印键、采纳的文本与退格逐键记账；Tab、粘贴、
      方向键等改了输入行而无法逐键追踪的键转为待重读。无法跟踪时等下一个 A。 */
  handleData(data: string): boolean {
    if (!this.atPrompt) return false;
    if (data === ACCEPT_SEQUENCE) {
      const accepted = this.rendered && this.suffix && this.currentSuffix() === this.suffix
        ? this.suffix : null;
      if (!accepted) {
        this.reset(); // 核对不过：清态，等下一个提示符
        return false;
      }
      // 采纳文本并入已记输入，锚点与跟踪保留：同一行继续打字照常出新建议。
      // 只撤灰字；并入后超长则清态
      this.clearDecoration();
      this.input += accepted;
      if (this.input.length > MAX_INPUT_CHARS) this.reset();
      this.hooks.onAccept(accepted);
      return true;
    }
    this.clearDecoration();
    if (data === "\x1b") {
      this.dismissed = true;
      return false;
    }
    this.dismissed = false;
    if (data === "\x7f" || data === "\b") {
      // 退格删的是已记输入才可追踪；删到未读文本（含待重读中）转为待重读
      if (this.input && !this.reread) this.input = [...this.input].slice(0, -1).join("");
      else this.requestReread();
    } else if (data.length <= 2 && isPrintable(data) && [...data].length === 1) {
      if (this.reread) this.rereadInput(data);
      else if (this.input.length + data.length > MAX_INPUT_CHARS) this.reset(); // 超长行守卫
      else if (this.anchor || this.placeAnchor()) this.input += data;
    } else if (LINE_ENDING_KEYS.some((key) => data.includes(key))) {
      this.reset();
    } else {
      this.requestReread(); // Tab、粘贴、方向键、Home/End、Ctrl-A 等原样透传
    }
    return false;
  }

  /** 待重读中来了可打印键：以缓冲里锚点列到光标的现读文本加此键为输入并清标记。
      光标不在锚点行、锚点左侧文本已变或超长 → 整体清态。 */
  private rereadInput(data: string): void {
    const a = this.anchor;
    const buf = this.term.buffer.active;
    const line = a && buf.baseY + buf.cursorY === a.row ? buf.getLine(a.row) : undefined;
    const text = line ? lineTextUpToColumn(line, buf.cursorX) : "";
    if (
      !a || buf.type !== "normal" || !text.startsWith(a.prompt) ||
      text.length - a.prompt.length + data.length > MAX_INPUT_CHARS
    ) {
      this.reset();
      return;
    }
    this.input = text.slice(a.prompt.length) + data;
    this.reread = false;
  }

  /** 自转发键改了输入行而无法逐键追踪：清掉已记输入并标记待重读。尚无锚点则
      先在当前光标建锚点——此刻缓冲还是本键生效前的样子，光标即输入起点。 */
  private requestReread(): void {
    if (!this.anchor && !this.placeAnchor()) return;
    this.input = "";
    this.reread = true;
  }

  /** 在当前光标处建锚点。行不可读或备用缓冲（全屏 TUI）→ 整体清态并返回 false。 */
  private placeAnchor(): boolean {
    const buf = this.term.buffer.active;
    const row = buf.baseY + buf.cursorY;
    const line = buf.getLine(row);
    if (!line || buf.type !== "normal") {
      this.reset();
      return false;
    }
    this.anchor = { row, col: buf.cursorX, prompt: lineTextUpToColumn(line, buf.cursorX) };
    return true;
  }

  /** 解析输出和采纳时都现读缓冲。部分回显只等待，不展示也不采纳；挂起
      （enabled=false）与待重读只不出灰字，不清状态。 */
  private currentSuffix(): string | null {
    const a = this.anchor;
    if (!a || this.dismissed || this.reread || !this.hooks.enabled()) return null;
    const buf = this.term.buffer.active;
    const line = buf.getLine(a.row);
    if (
      buf.type !== "normal" || !line ||
      buf.baseY + buf.cursorY !== a.row || buf.cursorX < a.col
    ) {
      this.reset();
      return null;
    }
    const prefix = lineTextUpToColumn(line, buf.cursorX);
    const expected = a.prompt + this.input;
    if (
      line.translateToString(true).length > prefix.length ||
      !expected.startsWith(prefix) || !prefix.startsWith(a.prompt) ||
      (this.suffix !== null && prefix !== expected)
    ) {
      this.reset();
      return null;
    }
    if (prefix !== expected || buf.cursorX !== a.col + cellWidthOf(this.input)) return null;
    return suggest({ line: this.input, cursor: this.input.length }, this.hooks.sources())?.suffix ?? null;
  }

  refresh(): void {
    if (!this.anchor) return;
    const suffix = this.currentSuffix();
    if (suffix) this.render(suffix);
    else this.clearDecoration();
  }

  /** 锚点所在行不再可信（尺寸变化、滚离底部）：正在跟踪则整体清态。 */
  invalidateInput(): void {
    if (this.anchor) this.reset();
  }

  /** 暂时性中断（失焦、切走 pane、输入法开始组字）：只撤下灰字，跟踪状态
      保留，下一次击键或回显到达时按有效性重新出。 */
  suspend(): void {
    this.clearDecoration();
  }

  reset(): void {
    this.atPrompt = false;
    this.anchor = null;
    this.input = "";
    this.dismissed = false;
    this.reread = false;
    this.clearDecoration();
  }

  dispose(): void {
    this.reset();
  }

  private clearDecoration(): void {
    this.rendered = false;
    this.suffix = null;
    try {
      this.decoration?.dispose();
      this.marker?.dispose();
    } catch {
      // 已 dispose 竞态（终端重装/alt buffer），忽略
    }
    this.decoration = null;
    this.marker = null;
  }

  private render(suffix: string): void {
    if (this.suffix === suffix && this.decoration !== null) return; // 同建议不重建（防闪烁）
    this.clearDecoration();
    try {
      const buf = this.term.buffer.active;
      const marker = this.term.registerMarker(0);
      if (!marker) return;
      const x = buf.cursorX;
      const colsLeft = this.term.cols - x;
      const cells = Math.min(cellWidthOf(suffix), colsLeft);
      if (cells <= 0) {
        marker.dispose();
        return;
      }
      const deco = this.term.registerDecoration({ marker, x, width: cells });
      if (!deco) {
        marker.dispose();
        return;
      }
      const shown = clipToCells(suffix, cells);
      deco.onRender((el) => {
        if (this.decoration !== deco || !shown) return;
        this.rendered = el.style.display !== "none";
        el.textContent = shown;
        el.classList.add("ottr-ghost"); // 保留 xterm-decoration 的定位样式
        el.style.color = this.color;
        el.style.whiteSpace = "pre";
        el.style.pointerEvents = "none";
      });
      this.decoration = deco;
      this.marker = marker;
      this.suffix = suffix;
    } catch {
      this.clearDecoration(); // 未 open 的终端（jsdom/竞态）→ 放弃渲染
    }
  }
}

function isPrintable(data: string): boolean {
  if (data === "") return false;
  for (const ch of data) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) return false;
  }
  return true;
}
