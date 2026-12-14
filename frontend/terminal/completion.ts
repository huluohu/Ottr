// 智能补全纯引擎与宽度工具（终端灰色历史建议）。
//
// * suggest() 只查询候选：输入 = 光标所在行文本（提示符剥离后）+ 光标位置，
//   输出 = 追加在光标后的 ghost 文本。何时查、能不能采纳不在这里——候选模型
//   （suggestion.ts）、编辑状态机（promptState.ts）、灰字视图（suggestionView.ts）
//   各自承担。
// * 候选必须可当击键写回：历史里的多行、带回车或控制字符的命令一律不作候选
//   （安全红线）。
// * ACCEPT_SEQUENCE 是采纳键 ⇧→ 的 onData 序列：候选模型与输入埋点
//   （inputTrace.ts）共用这一个来源，防两边漂移。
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

/** 灰字建议消费的 xterm 最小结构面（候选模型与灰字视图共用；测试造假件同形）。 */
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

/** 采纳键 ⇧→ 的 onData 序列。候选模型（suggestion.ts）与输入埋点（inputTrace.ts）
 * 从这里引：单一来源，防两边漂移。 */
export const ACCEPT_SEQUENCE = "\x1b[1;2C";

/** data 是否全为可打印字符（无 C0/C1 控制字符）；空串为 false。单字符可打印
 * 的 onData 是「打字」，候选模型据此区分击键与控制序列/粘贴。 */
export function isPrintable(data: string): boolean {
  if (data === "") return false;
  for (const ch of data) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) return false;
  }
  return true;
}
