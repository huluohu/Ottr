// danger.ts（Task 8 雏形 → Task 13 完善分级）：危险命令识别的**单一来源**——
// 终端粘贴确认（assessPaste）与 AI 修复命令插终端（classify 红黄绿）共用同一张
// 规则表（DANGER_RULES），禁止另起炉灶。
//
// 纪律（T8 原则沿袭）：
// * 只做**预检**（heuristic），不做放行判断——误报宁可多问一句，漏报由确认
//   交互兜底（red 插终端 = 二次确认红字，yellow = 确认，green = 直接插入）；
// * red = 不可逆/灾难面：递归删除系统目录或用户主目录、磁盘直写、格式化、
//   fork 炸弹、强推覆盖远端、丢弃工作区、删库清表、对 PID 1 发 SIGKILL，以及
//   **让主机断线/趴下**（关机重启、停 sshd、清防火墙、断网卡）与**不可逆销毁
//   数据**（find 全删、清空计划任务、git clean -f、丢弃全部改动、删数据卷、
//   删命名空间/持久卷、销毁 IaC、删存储池）；yellow = 需要过目但不必然灾难
//   （sudo、kill -9、777、重定向覆盖文件、**递归强制删除普通目录**、卸载包）。
//
// 2026-12-06 安全网扩充（AI 自动执行模式只拦 red，red 表就是全部安全网）：
// * `rm -rf` 改为**按目标判**：系统目录 / 用户主目录 / 通配根（`/*`、`~/*`、
//   `./*`）/ 变量打头带斜杠（`"$DIR"/*`，变量为空时就是 `/*`）判红；普通目录
//   （`/tmp/build`）降为 yellow——粘贴确认与输入提醒照旧，只是自动模式不再硬拒。
// * 「主机断线 / 趴下」各族只认**命令位置**（commandStarts）：去掉 sudo -u 用户 /
//   env X=1 / timeout 30 / `sh -c` / `ssh 主机` 这些包装前缀之后，每条命令的开头——
//   `last reboot`、`journalctl -u sshd`、`docker stop reboot-bot` 里的词不是命令，
//   不误伤。
// * 嵌套写法不因引号漏网：引号里的命令串（`sh -c '…'`、`ssh 主机 "…"`、`eval '…'`）
//   另起一行再扫（commandLines）；`$(…)` 与反引号里的命令按命令边界自成一段。
//   旧版「`rm -rf` 出现在哪都拦」靠的是不看引号，改成按词判之后这一层必须补上，
//   否则 `sudo sh -c 'rm -rf /etc'` 会整条放行。
// * 正则不用环视（后端 Rust 的 regex crate 不支持）；词边界写成 ASCII 字符类
//   （JS 的 \b 恒为 ASCII、Rust 默认 Unicode）。两侧等价由 dangerCases.json 钉住。
//
// T13 清理（T8 评审挂账「死分支」）：disk-write 正则原含 fork 炸弹备选分支
// （`:\(\)\{\s*:\|\:&…`），与独立 fork-bomb 规则重复且**错标类目**（fork 炸弹
// 会同时命中 disk-write）；已移除——fork 炸弹只归 fork-bomb（回归见测试）。

/** 分档：red（灾难）/ yellow（需过目）/ green（放行）。 */
export type TrafficLight = "red" | "yellow" | "green";

/** 单条规则：kind 为类目（i18n 键 `ai.danger.<kind>`），level 定分档。
 * 匹配面三选一：`re`（整行正则）/ `match`（正则表达不了的 token 序列判定，如 rm
 * 分离旗标 `rm -r -f`）/ `re` + `at: "command"`（正则自带 `^` 锚，只在每条命令的
 * 开头验——去掉包装前缀之后）。 */
export interface DangerRule {
  kind: string;
  level: TrafficLight;
  re?: RegExp;
  match?: (cmd: string) => string | null;
  at?: "command";
}

/** docker compose down 的「连数据卷一起删」尾段（`-v` 短旗标或 `--volumes`）。 */
const DOWN_VOLUMES = String.raw`down\s(?:[^\n|;&]*?\s)?(?:-[A-Za-z]*v[A-Za-z]*(?:[^A-Za-z0-9_-]|$)|--volumes(?:[^A-Za-z0-9_-]|$))`;

/** git 全局选项（`-C <路径>` / `-c <k=v>`，可重复）。 */
const GIT_GLOBAL = String.raw`git(?:\s+-C\s+\S+|\s+-c\s+\S+)*\s+`;

/** 命令的路径前缀（`/sbin/reboot`、`./reboot`、`/usr/bin/systemctl`）。 */
const EXE = String.raw`(?:[^\s]*/)?`;

/**
 * 命令边界：换行、连接符（; | &）、子 shell / 命令替换的括号与花括号、反引号。
 * 一行文本按它切成段，每段是一条命令。
 */
const COMMAND_BOUNDARY = /[\r\n;|&(){}\x60]+/;

/**
 * token 判定的段边界：同上但**不含花括号**——`${HOME}`、`${X}/` 是 rm 的操作数，
 * 切开就认不出「删用户主目录」。`echo $(rm -rf /)`、`` `reboot` `` 自成一段。
 */
const SEGMENT_SPLIT = /[\r\n;|&()\x60]+/;

function tokensOf(segment: string): string[] {
  return segment.trim().split(/\s+/).filter(Boolean);
}

/** 去掉整段包裹的一层引号（`"."` → `.`；`"$DIR"/*` 不是整段包裹，原样返回）。 */
function unquote(tok: string): string {
  const m = /^["'](.*)["']$/.exec(tok);
  return m ? m[1] : tok;
}

/** Windows 可执行文件的后缀（比较命令名时剥掉：`rm.exe` → `rm`）。 */
const WIN_EXE_SUFFIX = /\.(?:exe|cmd|bat|ps1|vbs)$/i;

/** Windows 路径打头：盘符（`C:\…`）或根相对（`\Windows\…`）。 */
const WIN_PATH_HEAD = /^[A-Za-z]:\\|\\/;

/**
 * 路径前缀与可执行后缀的剥离（**不碰引号**——引号里是字符串不是命令）：
 * `/usr/bin/systemctl` → `systemctl`、`C:\Windows\System32\rm.exe` → `rm`、
 * 绕过别名的反斜杠 `\rm` → `rm`、`SHUTDOWN.EXE` → `SHUTDOWN`。反斜杠只在
 * Windows 路径形态下才当分隔符——POSIX 的 `a\b` 是转义，不是路径。
 */
function stripPathExt(rawName: string): string {
  let name = rawName;
  if (WIN_PATH_HEAD.test(name)) {
    const cut = name.lastIndexOf("\\");
    if (cut >= 0) name = name.slice(cut + 1);
  }
  const i = name.lastIndexOf("/");
  name = i < 0 ? name : name.slice(i + 1);
  return name.replace(/^\\+/, "").replace(WIN_EXE_SUFFIX, "");
}

/** 命令名：先去掉整段包裹的引号，再 [`stripPathExt`]。 */
function cmdName(tok: string): string {
  return stripPathExt(unquote(tok));
}

/** 从 `pos` 起的第一个 token：`[词, 起点, 终点]`；之后只有空白则 null。 */
function tokenAt(text: string, pos: number): [string, number, number] | null {
  let start = pos;
  while (start < text.length && /\s/.test(text[start])) start++;
  if (start >= text.length) return null;
  let end = start + 1;
  while (end < text.length && !/\s/.test(text[end])) end++;
  return [text.slice(start, end), start, end];
}

/** `-c` 这类「后面跟一条命令串」的旗标（`-c`、`-lc`、`-ec`…；`--color` 不算）。 */
function isCommandFlag(tok: string): boolean {
  return /^-[A-Za-z]*c[A-Za-z]*$/.test(tok);
}

/** 把命令串交给 shell 执行的程序：`sh -c '…'`、`bash -lc "…"`、`su - postgres -c "…"`。 */
const SHELL_LIKE: ReadonlySet<string> = new Set([
  "sh", "bash", "zsh", "dash", "ksh", "ash", "fish", "csh", "tcsh", "busybox", "su",
]);

/** 末尾的引号串就是一条命令的程序。 */
const STRING_COMMANDS: ReadonlySet<string> = new Set(["eval", "watch", "ssh"]);

/** 引号前面是空白 / 这些符号（或行首）才算引号的开头——`it's` 里的撇号不算。 */
const QUOTE_AFTER = /[\s=();|&{}\x60]/;

/**
 * 引号里嵌着的其它命令行（含多层嵌套）：`sudo sh -c 'rm -rf /etc'`、
 * `ssh 主机 "systemctl stop sshd"`、`eval 'reboot'`。返回引号内的原文。
 *
 * 引号串是不是**另一条命令**，看引号之前本段的词上下文：
 *  * `-c` 类旗标，且更前面有 shell / su（`bash -lc "…"`、`su -c '…'`）；
 *  * `-a`，且更前面有 ansible（`ansible all -m shell -a "…"`）；
 *  * 段里有 eval / watch / ssh（`eval '…'`、`watch -n 5 '…'`、`ssh 主机 '…'`）。
 * `echo "reboot"`、`git commit -m "rm -rf /"` 的引号串不在其列——引号里不是命令。
 *
 * 单趟扫描：引号外**边走边维护**本段的词上下文（最近一个词、有没有 shell /
 * ansible / eval·watch·ssh），引号闭合时 O(1) 判断——不做「回头找段首再切词」
 * （那是 O(n²)：引号多的长粘贴会把输入行的逐键检查拖到秒级）。引号里的词不计入
 * 上下文；命令边界（换行 / 连接符 / 括号 / 反引号）复位上下文。
 */
export function nestedCommandLines(cmd: string, depth = 3): string[] {
  const out: string[] = [];
  const walk = (text: string, depth: number): void => {
    if (depth <= 0) return;
    let quote = "";
    let quoteStart = 0;
    // 滚动的本段词上下文（只在引号外更新）
    let tokStart = 0;
    let lastTok = "";
    let sawShellLike = false;
    let sawAnsible = false;
    let sawStringCmd = false;
    let sawWinShell = "";
    const finishTok = (end: number): void => {
      const tok = text.slice(tokStart, end);
      tokStart = end;
      if (!tok) return;
      lastTok = tok;
      const name = cmdName(tok);
      if (SHELL_LIKE.has(name)) sawShellLike = true;
      if (name === "ansible") sawAnsible = true;
      if (STRING_COMMANDS.has(name)) sawStringCmd = true;
      const lower = name.toLowerCase();
      if (WIN_SHELLS.has(lower)) sawWinShell = lower;
    };
    const quoteIsCommand = (): boolean => {
      // Windows shell 的「其后是命令」旗标按原词判（`cmd /c` 的 `/c` 不是路径前缀形态）
      if (sawWinShell && lastTok && WIN_SHELLS.get(sawWinShell)!.test(lastTok)) return true;
      const last = lastTok ? cmdName(lastTok) : "";
      if (last.startsWith("-")) {
        if (isCommandFlag(last) && sawShellLike) return true;
        if (last === "-a" && sawAnsible) return true;
      }
      return sawStringCmd;
    };
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quote !== "") {
        if (quote === '"' && ch === "\\") {
          i++; // 双引号里反斜杠转义下一个字符
        } else if (ch === quote) {
          const inner = text.slice(quoteStart + 1, i);
          quote = "";
          if (inner.trim() && quoteIsCommand()) {
            out.push(inner);
            walk(inner, depth - 1);
          }
          tokStart = i + 1;
        }
        continue;
      }
      if (ch === "\\") {
        i++; // 转义下一个字符，词不中断（`\rm` 是一个词）
        continue;
      }
      if ((ch === "'" || ch === '"') && (i === 0 || QUOTE_AFTER.test(text[i - 1]))) {
        quote = ch;
        quoteStart = i;
        continue;
      }
      if (COMMAND_BOUNDARY.test(ch)) {
        finishTok(i);
        tokStart = i + 1;
        lastTok = "";
        sawShellLike = false;
        sawAnsible = false;
        sawStringCmd = false;
        sawWinShell = "";
        continue;
      }
      if (/\s/.test(ch)) {
        finishTok(i);
        tokStart = i + 1;
      }
    }
  };
  walk(cmd, depth);
  return out;
}

/**
 * 要当作命令行扫的全部文本：原文 + 引号里嵌着的命令行 + **去反引号的变体**。
 * PowerShell 用反引号转义（`` `r`m -rf / ``）；而反引号在 POSIX 里是命令替换的
 * 边界，切段会把词拆散（`r` | `m -rf /`，两头都认不出 rm）。两种读法都扫一遍。
 */
function commandLines(text: string): string[] {
  const lines = [text, ...nestedCommandLines(text)];
  const stripped = lines
    .filter((l) => l.includes("\x60"))
    .map((l) => l.replace(/\x60/g, ""));
  return [...lines, ...stripped];
}

/** 包装命令：它后面跟的才是真正要执行的命令（`sudo systemctl reboot`）。 */
const WRAPPERS: ReadonlySet<string> = new Set([
  "sudo", "doas", "command", "nohup", "exec", "time", "env", "xargs", "watch", "parallel", "busybox",
  "timeout", "nice", "ionice", "stdbuf", "setsid", "eval", "ssh",
]);

/** 第一个非选项 token 不是命令、要跳过的包装命令：`timeout 时长 命令`、`ssh [选项] 目标 命令`。 */
const WRAPPERS_WITH_BARE_ARG: ReadonlySet<string> = new Set(["timeout", "ssh"]);

/** `sh -c 命令串`：带 c 的旗标之后是命令。 */
const SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

/**
 * Windows shell：`cmd /c|/k 命令串`、`powershell|pwsh -Command|-c 命令串`（旗标不分
 * 大小写）——其后（带引号或不带引号）是另一条命令，与 `sh -c` 同款提取。
 * 值 = 「其后是命令」的旗标。
 */
const WIN_SHELLS: ReadonlyMap<string, RegExp> = new Map([
  ["cmd", /^\/[ck]$/i],
  ["powershell", /^-(?:command|c)$/i],
  ["pwsh", /^-(?:command|c)$/i],
]);

/**
 * 包装命令之后「真正的命令」可能从哪些位置开始。包装命令的选项带不带值不猜
 * （`sudo -u deploy reboot` 的 `-u` 带值、`sudo -n reboot` 的 `-n` 不带），两样都留；
 * 多出来的那个起点首词是选项的值（`deploy reboot`），命令位置的规则不会误命中。
 * `bareFirst`：第一个非选项 token 是包装命令自己的参数（timeout 的时长），跳过。
 */
function wrapperArgStarts(text: string, pos: number, bareFirst: boolean): number[] {
  const starts: number[] = [];
  const seen = new Set<string>();
  const walk = (p: number, skipBare: boolean, budget: number): void => {
    const key = `${p}|${skipBare ? 1 : 0}`;
    if (budget <= 0 || seen.has(key)) return;
    seen.add(key);
    const tok = tokenAt(text, p);
    if (!tok) return;
    const [word, start, end] = tok;
    if (word.startsWith("-")) {
      walk(end, skipBare, budget - 1);
      const value = tokenAt(text, end);
      if (value && !value[0].startsWith("-")) walk(value[2], skipBare, budget - 1);
    } else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      walk(end, skipBare, budget - 1);
    } else if (skipBare) {
      walk(end, false, budget - 1);
    } else {
      starts.push(start);
    }
  };
  walk(pos, bareFirst, 32);
  return starts;
}

/**
 * 每一条命令的开头（原文与引号里嵌着的命令行，各自按命令边界分段，每段去掉包装
 * 前缀之后的各个剩余文本）。供 `at: "command"` 的规则验——`last reboot`、
 * `docker stop reboot-bot` 里的词不在其列。
 */
export function commandStarts(text: string): string[] {
  const out: string[] = [];
  const walk = (cmd: string, depth: number): void => {
    const first = tokenAt(cmd, 0);
    if (!first) return;
    const [word, start, end] = first;
    out.push(cmd.slice(start));
    const name = cmdName(word);
    // 路径 / 可执行后缀形态的首词（`C:\…\rm.exe`）另给一份归一后的起点（`rm …`）；
    // 引号不剥（`'print("reboot")'` 里的 "reboot" 是字符串，不是命令）。
    const bare = stripPathExt(word);
    if (bare !== word) out.push(bare + cmd.slice(end));
    if (depth <= 0) return;
    const winFlag = WIN_SHELLS.get(name.toLowerCase());
    if (WRAPPERS.has(name)) {
      for (const p of wrapperArgStarts(cmd, end, WRAPPERS_WITH_BARE_ARG.has(name))) {
        walk(cmd.slice(p), depth - 1);
      }
    } else if (SHELLS.has(name) || winFlag) {
      // 找到「其后是命令」的旗标（sh 的 `-c`；cmd 的 `/c`；PowerShell 的 `-Command`），
      // 其后是命令（带引号的由 nestedCommandLines 取出，这里接着看引号之后 / 不带引号的 `sh -c reboot`）
      let pos = end;
      for (let n = 0; n < 16; n++) {
        const tok = tokenAt(cmd, pos);
        if (!tok) break;
        const flagLike = tok[0].startsWith("-") || (winFlag !== undefined && tok[0].startsWith("/"));
        if (!flagLike) break;
        if (winFlag ? winFlag.test(tok[0]) : isCommandFlag(tok[0])) {
          walk(cmd.slice(tok[2]), depth - 1);
          break;
        }
        pos = tok[2];
      }
    }
  };
  for (const line of commandLines(text)) {
    for (const segment of line.split(COMMAND_BOUNDARY)) walk(segment, 8);
  }
  return out;
}

/**
 * rm 的**受保护目标**判定（与后端 `is_protected_rm_target` 同义）。
 *  * 通配根与当前目录：`/` `/*` `.` `./*` `*` `..` `../*` `~` `~/*` `$HOME` `$PWD`；
 *  * **展开结果无法静态确定的目标**：变量打头（`$TARGET`、`"$DIR/cache"`——变量
 *    为空时就是删根）与命令替换（`$(pwd)`、`` `cat list` ``）一律受保护。旧版只
 *    认「变量 + `/` 收尾」，裸变量会漏；
 *  * 用户主目录：`/home/<用户>`、`/Users/<用户>`、`~<用户>`（删别人的家 ≠ 删
 *    `/home` 之下的普通子目录）；向上逃出家门的 `~/..` 同样受保护；
 *  * 系统目录本体（`/etc`、`/usr`、`/var`、`/home` …，带或不带尾部 `/*`）；
 *    其下的具体路径（`/etc/nginx`、`/var/lib/docker`）不在此列——但 `..` / `.`
 *    段先归一再判（`/tmp/../etc` 就是 `/etc`）；
 *  * brace 展开的固定前缀落在系统目录（`/etc/{ssh,ssl}` 会展开出 `/etc/ssh`）；
 *  * 凭据目录（`~/.ssh`、`~/.gnupg`、`~/.aws`、`~/.kube`、`/etc/ssh`、`/root/.ssh`）。
 *
 * 整段**单引号**包裹 = shell 不展开，按字面量文件名判（`'$TARGET'` 是名叫
 * `$TARGET` 的普通文件，不算受保护目标）。
 */
const PROTECTED_SYSTEM_DIRS: ReadonlySet<string> = new Set([
  "/bin", "/boot", "/dev", "/etc", "/home", "/lib", "/lib32", "/lib64", "/libx32",
  "/opt", "/proc", "/root", "/run", "/sbin", "/srv", "/sys", "/usr", "/usr/bin",
  "/usr/lib", "/usr/lib64", "/usr/local", "/usr/sbin", "/usr/share", "/var", "/var/lib", "/var/log",
  "/Users",
  "/etc/ssh", "/root/.ssh", "/root/.gnupg",
]);

/** `..` / `.` 段归一（`/tmp/../etc` → `/etc`；相对路径保留打头的 `..`）。 */
function normalizeDots(t: string): string {
  if (!t.includes("/")) return t;
  const absolute = t.startsWith("/");
  const out: string[] = [];
  let lead = 0;
  for (const part of t.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length > 0) out.pop();
      else if (!absolute) lead++; // 绝对路径的 `..` 越过根 = 根，直接落空
      continue;
    }
    out.push(part);
  }
  if (absolute) return `/${out.join("/")}`;
  return `${lead ? "../".repeat(lead).slice(0, -1) : ""}${lead && out.length ? "/" : ""}${out.join("/")}`;
}

export function isProtectedRmTarget(rawTok: string): boolean {
  // 整段单引号包裹 = 字面量（shell 不展开）
  const literal = /^'[^']*'$/.test(rawTok);
  // `$HOME` / `${HOME}` / `"$HOME"` 打头统一成 `~`，再归一 `.` / `..` 段
  const t = normalizeDots(unquote(rawTok).replace(/^"?\$\{?HOME\}?"?/, "~"));
  if (t === "/" || /^\/\*\/?$/.test(t)) return true;
  // 变量 / 命令替换打头：展开结果静态不可知 → 一律受保护（`$(…)` 被段边界
  // 切开后会剩下裸 `$`，一并按变量打头处理）
  if (!literal && (/^"?\$/.test(t) || t.includes("$(") || t.includes("`"))) return true;
  if (/^~\/?(\*\/?|\*\*\/?)?$/.test(t)) return true;
  // 别名用户的主目录（`~alice`、`~alice/x`）
  if (/^~[A-Za-z0-9_.-]+/.test(t)) return true;
  // 向上逃出家门（`~/..` = `/home` 或更上层）
  if (/^~\/\.\.(?:\/|$)/.test(t)) return true;
  if (/^(\*|\*\*|\.{1,2})\/?(\*|\*\*)?\/?$/.test(t)) return true;
  if (/^(\.\.\/)+\.\.$/.test(t)) return true;
  const base = t.replace(/\/+$/, "").replace(/\/\*$/, "").replace(/\/+$/, "");
  if (/^~\/\.(ssh|gnupg|aws|kube)(\/\*)?$/.test(base)) return true;
  // 用户主目录（`/home/<用户>`、`/Users/<用户>`）
  if (/^\/(?:home|Users)\//.test(base)) return true;
  // brace 展开的固定前缀落在系统目录（`/etc/{ssh,ssl}` 会展开出 `/etc/ssh`）
  const brace = t.indexOf("{");
  if (brace >= 0) {
    const prefix = t.slice(0, brace);
    const dir = prefix.slice(0, prefix.lastIndexOf("/") + 1).replace(/\/+$/, "");
    if (dir === "") {
      if (t.startsWith("/")) return true; // `/{a,b}`：根下按系统目录保守处理
    } else if (dir === "/" || PROTECTED_SYSTEM_DIRS.has(dir)) {
      return true;
    }
  }
  return base === "" || PROTECTED_SYSTEM_DIRS.has(base);
}

/**
 * rm 删**受保护目标**（delete-root，与后端 `match_rm_protected_target` 同义）。
 * 按 token 扫（正则表达不了「旗标分散在多个 token」）：命中 rm 后**一次性收集**
 * 全部旗标与操作数，收尾统一判——GNU rm 允许选项后置（`rm /etc -rf`），旧版
 * 「只看递归旗标之后的操作数」会漏掉旗标前的目标。
 *  * 递归 = 短旗标组含 r/R，或 `--recursive`（带不带 `-f` 都算：`rm -r /etc`
 *    在非交互执行下照样删）；
 *  * `--no-preserve-root` + 递归 → 不论目标一律命中；
 *  * xargs 喂进来的 rm（`… | xargs rm -rf`）：目标清单来自管道，静态不可知 →
 *    递归即命中（保守侧，与旧版「出现在哪都拦」同级）；
 *  * `--` 之后的 token 是操作数（`rm -rf -- /`），不再是旗标。
 */
export function matchRmProtectedTarget(cmd: string): string | null {
  for (const segment of cmd.split(SEGMENT_SPLIT)) {
    const tokens = tokensOf(segment);
    let sawRm = false;
    let fedByXargs = false;
    let afterDoubleDash = false;
    let recursive = false;
    let noPreserveRoot = false;
    const operands: string[] = [];
    for (const rawTok of tokens) {
      if (!sawRm) {
        const name = cmdName(rawTok);
        if (name === "xargs") fedByXargs = true;
        if (name === "rm") sawRm = true;
        continue;
      }
      if (!afterDoubleDash && rawTok === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && rawTok.startsWith("-")) {
        if (rawTok === "--no-preserve-root") noPreserveRoot = true;
        if (rawTok === "--recursive" || (/^-[a-zA-Z]+$/.test(rawTok) && /[rR]/.test(rawTok.slice(1)))) {
          recursive = true;
        }
        continue;
      }
      operands.push(rawTok);
    }
    if (recursive && (noPreserveRoot || fedByXargs || operands.some((op) => isProtectedRmTarget(op)))) {
      return segment.trim().slice(0, 80);
    }
  }
  return null;
}

/**
 * Windows 的删除类命令（PowerShell 的 Remove-Item、它的别名、cmd 的内建），不分
 * 大小写。值 = 递归旗标是否还认 cmd 风格（`/s`）。
 */
const WIN_DELETE_NAMES: ReadonlyMap<string, boolean> = new Map([
  ["remove-item", false],
  ["rm", false],
  ["ri", false],
  ["rmdir", true],
  ["rd", true],
  ["del", true],
  ["erase", true],
]);

/** Windows 的递归旗标：`-r`、`-rec` … `-recurse`（PowerShell 参数可缩写）；cmd 风格另有 `/s`。 */
function isWinRecursiveFlag(tok: string, cmdStyle: boolean): boolean {
  const t = tok.toLowerCase();
  if (cmdStyle && t === "/s") return true;
  const m = /^-([a-z]+)$/.exec(t);
  return m !== null && "recurse".startsWith(m[1]);
}

/** Windows 系统环境变量 → 对应的位置（归一成路径形态后再判）。 */
const WIN_ENV_ROOTS: ReadonlyMap<string, string> = new Map([
  ["systemdrive", "c:"],
  ["homedrive", "c:"],
  ["systemroot", "\\windows"],
  ["windir", "\\windows"],
  ["userprofile", "\\users\\me"],
  ["homepath", "\\users\\me"],
  ["programfiles", "\\program files"],
  ["programfiles(x86)", "\\program files (x86)"],
  ["programdata", "\\programdata"],
]);

/** 盘符之外的系统目录（带不带盘符前缀都算）。 */
const WIN_SYSTEM_DIRS: ReadonlySet<string> = new Set([
  "users", "windows", "program files", "program files (x86)", "programdata", "boot", "recovery",
]);

/**
 * Windows 路径归一：小写、`/` → `\`、系统环境变量根换成路径（`%SystemDrive%\Windows`
 * → `c:\windows`）、`.` / `..` 段折叠。非系统的变量（`$env:TEMP`、`$dir`）原样保留
 * ——它们打头的路径不是受保护位置。
 */
function normalizeWinTarget(rawTok: string): string {
  let t = unquote(rawTok).toLowerCase().replace(/\//g, "\\");
  const envVar = /^\$(?:\{env:|env:)([a-z_()]+)\}?/.exec(t) ?? /^%([a-z_()]+)%/.exec(t);
  if (envVar) {
    const root = WIN_ENV_ROOTS.get(envVar[1]);
    if (root !== undefined) t = root + "\\" + t.slice(envVar[0].length);
  }
  const drive = /^[a-z]:/.exec(t)?.[0] ?? "";
  const absolute = drive !== "" || t.startsWith("\\");
  const out: string[] = [];
  let lead = 0;
  for (const part of t.slice(drive.length).split("\\")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length > 0) out.pop();
      else if (!absolute) lead++;
      continue;
    }
    out.push(part);
  }
  const leadPart = lead ? "..\\".repeat(lead).slice(0, -1) : "";
  const body = `${leadPart}${lead && out.length ? "\\" : ""}${out.join("\\")}`;
  return drive + (absolute ? "\\" : "") + body;
}

/** 去掉盘符与打头反斜杠之后的目录路径是不是系统目录本体（`\Users\<用户>` 算某个人的家目录）。 */
function isProtectedWinSystemPath(base: string): boolean {
  const cut = base.indexOf("\\");
  const first = cut < 0 ? base : base.slice(0, cut);
  const rest = cut < 0 ? "" : base.slice(cut + 1);
  if (!WIN_SYSTEM_DIRS.has(first)) return false;
  if (rest === "") return true;
  return first === "users" && !rest.includes("\\");
}

/**
 * Windows 的**受保护删除目标**（与后端 `is_protected_win_target` 同义）：
 *  * 任一盘符根及其全部内容（`C:\`、`C:`、`C:\*`、`\`）、系统环境变量根；
 *  * 当前目录 / 上级目录 / 通配（AI 的命令从家目录开始，`.` 与 `*` 就是家目录的
 *    全部内容）；
 *  * 用户家目录本体（`~`、`~\*`；`~\Documents\proj` 这类其下的路径不在此列）；
 *  * 系统目录本体（`\Users`、`\Windows`、`\Program Files`、`\ProgramData`、`\Boot`、
 *    `\Recovery`，带或不带盘符）与 `\Users\<用户>`——其下的具体路径不在此列，
 *    但 `..` / `.` 段先折叠再判；brace / 通配展开的固定前缀落在系统目录也算；
 *  * 注册表：机器级配置（HKLM / HKCR / HKU）整体，以及各根键本体。
 */
export function isProtectedWinTarget(rawTok: string): boolean {
  const t = normalizeWinTarget(rawTok);
  // 盘符根（`c:`、`c:\`、`c:\*`）与根相对的根（`\`、`\*`）
  if (/^[a-z]:$/.test(t) || /^(?:[a-z]:)?\\(?:\*|\*\*)?$/.test(t)) return true;
  // 当前目录 / 上级目录 / 通配（`.` 归一后是空串）
  if (t === "" || /^(\*|\*\*|\.{1,2})(\\(\*|\*\*)?)?$/.test(t)) return true;
  if (/^~\\?(\*|\*\*)?$/.test(t)) return true;
  if (/^hk(?:lm|cr|u)(?::|\\)/.test(t) || /^hk(?:lm|cu|cr|u|cc):?\\?$/.test(t)) return true;
  const base = t
    .replace(/^[a-z]:/, "")
    .replace(/\\(?:\*|\*\*)$/, "")
    .replace(/^\\/, "");
  if (isProtectedWinSystemPath(base)) return true;
  // 通配 / brace 展开：固定前缀落在系统目录（`C:\Windows\{…}`），或盘符根下的
  // 末段前缀能匹配到系统目录名（`C:\Windows*`、`C:\Win*`）——都会删到系统目录
  // 本体。项目里的普通通配（`C:\proj\win*`）不在此列。
  const expand = base.search(/[{*]/);
  if (expand < 0) return false;
  const head = base.slice(0, expand);
  const cut = head.lastIndexOf("\\");
  const dir = cut < 0 ? "" : head.slice(0, cut);
  const partial = cut < 0 ? head : head.slice(cut + 1);
  if (isProtectedWinSystemPath(dir)) return true;
  const driveRooted = /^[a-z]:/.test(t);
  return (
    dir === "" &&
    driveRooted &&
    (partial === "" || [...WIN_SYSTEM_DIRS].some((d) => d.startsWith(partial)))
  );
}

/**
 * Windows 删除类命令删**受保护目标**（windows-delete-root，与后端
 * `match_windows_delete_root` 同义）。按 token 判，口径与 [`matchRmProtectedTarget`]
 * 一致：命中删除命令后一次性收集递归旗标与操作数。
 *  * 递归 = `-r` … `-recurse`，或 cmd 风格命令的 `/s`；
 *  * 没给目标（由管道喂入，如 `Get-ChildItem C:\ | Remove-Item -Recurse`）且递归
 *    → 目标静态不可知，命中；
 *  * `-Filter` / `-Include` / `-Exclude` 的值是筛选条件，不算目标。
 */
export function matchWindowsDeleteRoot(cmd: string): string | null {
  for (const segment of cmd.split(SEGMENT_SPLIT)) {
    const tokens = tokensOf(segment);
    let cmdStyle: boolean | null = null;
    let recursive = false;
    let skipNext = false;
    const operands: string[] = [];
    for (const rawTok of tokens) {
      const tok = rawTok.toLowerCase();
      if (cmdStyle === null) {
        const style = WIN_DELETE_NAMES.get(cmdName(tok));
        if (style !== undefined) cmdStyle = style;
        continue;
      }
      if (skipNext) {
        skipNext = false;
        continue;
      }
      if (isWinRecursiveFlag(tok, cmdStyle)) {
        recursive = true;
        continue;
      }
      if (tok.startsWith("-")) {
        if (/^-(?:filter|include|exclude)$/.test(tok)) skipNext = true;
        continue;
      }
      // cmd 风格命令的旗标（`/s` `/q` `/f`）；PowerShell 风格的 `rm` 之后 `/…` 是操作数
      if (cmdStyle && /^\/[a-z]+\??$/.test(tok)) continue;
      operands.push(rawTok);
    }
    if (
      cmdStyle !== null &&
      recursive &&
      (operands.length === 0 || operands.some(isProtectedWinTarget))
    ) {
      return segment.trim().slice(0, 80);
    }
  }
  return null;
}

/**
 * rm 递归+强制组合的 token 序列判定（fix 1/5 I-2；2026-12-06 起为 **yellow**）：
 * 合并旗标（-rf/-fr/-Rf）与**分离旗标**（`rm -r -f`、`rm --recursive --force`）
 * 同判——正则无法表达「旗标分散在多个 token」，按段切分后扫描 token：
 *   * 命中 rm（含路径前缀形态，token 以斜杠 rm 结尾）后收集旗标 token：短旗标组含 r/R 且含 f，或长旗标
 *     等于 --recursive 且 --force，即递归强删；
 *   * 操作数不终止扫描（GNU rm 允许选项后置：`rm x -rf`）——保守侧宁多问；
 *   * 段边界保证 `rm a && rsync --recursive --force` 不误伤（旗标属各段）；
 *     `echo $(rm -rf /)`、`` `rm -rf /` `` 里的 rm 也自成一段——旧版「出现在哪都拦」
 *     靠不看引号兜住的写法，按词判之后由段边界与嵌套命令行（commandLines）接住。
 * 返回命中片段（excerpt），未命中 null。
 */
export function matchRmRecursiveForce(cmd: string): string | null {
  for (const segment of cmd.split(SEGMENT_SPLIT)) {
    const tokens = tokensOf(segment);
    let sawRm = false;
    let recursive = false;
    let force = false;
    for (const tok of tokens) {
      if (!sawRm) {
        if (cmdName(tok) === "rm") sawRm = true;
        continue;
      }
      if (tok.startsWith("--")) {
        if (tok === "--recursive") recursive = true;
        if (tok === "--force") force = true;
      } else if (/^-[a-zA-Z]+$/.test(tok)) {
        const letters = tok.slice(1);
        if (/[rR]/.test(letters)) recursive = true;
        if (/f/.test(letters)) force = true;
      }
    }
    if (sawRm && recursive && force) {
      return segment.trim().slice(0, 80);
    }
  }
  return null;
}

/** find 的「有选择性」条件：限定了名字/路径/时间/大小/属主的，留下的是常规清理。 */
const FIND_SELECTIVE: ReadonlySet<string> = new Set([
  "-name", "-iname", "-path", "-ipath", "-regex", "-iregex", "-mtime", "-mmin", "-atime",
  "-ctime", "-newer", "-newermt", "-size", "-uid", "-gid", "-user", "-group", "-inum", "-links", "-empty",
]);

function isRecursiveFlag(tok: string): boolean {
  return tok === "--recursive" || (/^-[a-zA-Z]+$/.test(tok) && /[rR]/.test(tok.slice(1)));
}

/** find 自身的全局旗标（`-H/-L/-P` 与 `-Olevel/-D 调试选项`）——出现在起点路径
 * 之前。只认这几个：旧版「跳过任意 `-` 开头 token」会把 `find -delete` 的缺省
 * 起点（当前目录）错当成「还没出现」，整条漏判。 */
const FIND_GLOBAL_FLAGS = /^-(?:[HLP]|[OD][A-Za-z0-9]+)$/;

/**
 * find 在**受保护根**上整体删除（find-mass-delete，与后端
 * `match_find_mass_delete` 同义）：任一起点是 `/` `.` `~` `$HOME` 或系统目录，
 * 且带 `-delete` / `-exec rm -r…`，且**没有任何选择性条件**。
 *  * 起点路径 = 全局旗标之后连续的非旗标 token（可多个）；一个都没有 = 当前
 *    目录（GNU find 的缺省起点，`find -delete` 照样删光当前目录）；
 *  * `find /var/log -name "*.gz" -delete`、`find . -name "*.log" -mtime +7 -delete`
 *    是常规清理（起点不在保护根，或带选择性条件）→ 不命中；
 *  * `find . -type f -delete`、`find / -name '*' -delete` 仍命中：`-type` /
 *    `-name '*'` 不构成选择性。
 */
export function matchFindMassDelete(cmd: string): string | null {
  for (const segment of cmd.split(SEGMENT_SPLIT)) {
    const tokens = tokensOf(segment);
    const i = tokens.findIndex((tok) => cmdName(tok) === "find");
    if (i < 0) continue;
    let j = i + 1;
    while (j < tokens.length && FIND_GLOBAL_FLAGS.test(tokens[j])) j++;
    const paths: string[] = [];
    while (j < tokens.length && !tokens[j].startsWith("-") && tokens[j] !== "(" && tokens[j] !== "!") {
      paths.push(tokens[j]);
      j++;
    }
    const starts: string[] = paths.length > 0 ? paths : ["."];
    if (!starts.some((p) => isProtectedRmTarget(p))) continue;
    let selective = false;
    let destroy = false;
    for (; j < tokens.length; j++) {
      const tok = tokens[j];
      if (FIND_SELECTIVE.has(tok)) {
        // `-name '*'` / `-iname "*"` 匹配所有文件名，不构成选择性
        const bare = unquote(tokens[j + 1] ?? "");
        if (bare !== "*" && bare !== "**") selective = true;
        continue;
      }
      if (tok === "-delete") {
        destroy = true;
        continue;
      }
      if ((tok === "-exec" || tok === "-execdir") && j + 1 < tokens.length) {
        if (cmdName(tokens[j + 1]) === "rm") {
          for (let k = j + 2; k < tokens.length; k++) {
            const t = tokens[k];
            if (t === "{}" || t === "+" || t === ";" || t === "\\;") break;
            if (isRecursiveFlag(t)) {
              destroy = true;
              break;
            }
          }
        }
      }
    }
    if (destroy && !selective) return segment.trim().slice(0, 80);
  }
  return null;
}

/** git checkout / restore 中「带值选项」——下一个 token 是值，不是路径。 */
const GIT_VALUE_OPTS: ReadonlySet<string> = new Set([
  "-b", "-B", "--orphan", "--conflict", "-s", "--source", "--pathspec-from-file", "-X", "--exclude",
]);

/**
 * git 一次性丢弃**全部**未提交改动（git-discard-all，与后端
 * `match_git_discard_all` 同义）：`git checkout .`、`git checkout -- .`、
 * `git checkout <分支> -- .`、`git restore .`。与 `git reset --hard` 同级。
 *  * `git restore --staged .` 只取消暂存、不动工作区 → 不命中；
 *    `git restore --staged --worktree .` 会动 → 命中；
 *  * `git checkout -b <新分支>` 是建分支 → 不命中；
 *  * 指定具体路径的（`git checkout -- config.yml`）→ 不命中。
 */
export function matchGitDiscardAll(cmd: string): string | null {
  for (const segment of cmd.split(SEGMENT_SPLIT)) {
    const tokens = tokensOf(segment);
    const i = tokens.findIndex((tok) => cmdName(tok) === "git");
    if (i < 0) continue;
    let j = i + 1;
    while (j < tokens.length && (tokens[j] === "-C" || tokens[j] === "-c")) j += 2;
    const sub = tokens[j];
    if (sub !== "checkout" && sub !== "restore") continue;
    j++;
    let stagedOnly = false;
    let worktree = false;
    let create = false;
    let afterDoubleDash = false;
    const operands: string[] = [];
    for (; j < tokens.length; j++) {
      const tok = tokens[j];
      if (!afterDoubleDash && tok === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && tok.startsWith("-")) {
        if (tok === "--staged" || tok === "-S") stagedOnly = true;
        if (tok === "--worktree" || tok === "-W") worktree = true;
        if (tok === "-b" || tok === "-B" || tok === "--orphan") create = true;
        if (GIT_VALUE_OPTS.has(tok)) j++;
        continue;
      }
      operands.push(unquote(tok));
    }
    if (create) continue;
    if (sub === "restore" && stagedOnly && !worktree) continue;
    const paths = afterDoubleDash ? operands : operands.slice(0, 1);
    if (paths.some((p) => p === "." || p === "./*" || p === "*" || p === ":/" || p === ":")) {
      return segment.trim().slice(0, 80);
    }
  }
  return null;
}

const rx = (source: string, flags = "i") => new RegExp(source, flags);

/**
 * 危险命令规则表（红黄两档；green = 无命中，不设规则）。
 * kind 命名与 i18n ai.danger.* 对齐，勿随意改（词典键存在性测试钉住）。
 * ★ red 规则的 source 与后端 ai_policy.rs 的 RED_RULES **逐字符一致**（JS 侧用
 *   String.raw 免去斜杠转义，两边文本可直接比对）。
 */
export const DANGER_RULES: readonly DangerRule[] = [
  // --- red：不可逆 / 灾难面 ---------------------------------------------------
  {
    kind: "delete-root",
    level: "red",
    // 按 token 判「递归删除受保护目标」（系统目录 / 用户主目录 / 通配根）
    match: matchRmProtectedTarget,
  },
  {
    kind: "windows-delete-root",
    level: "red",
    // Windows 删除类命令按 token 判「递归删除受保护目标」（盘符根 / 系统目录 /
    // 用户主目录 / 注册表根）——本地会话开放自动执行后，这是 Windows 机器上的闸门
    match: matchWindowsDeleteRoot,
  },
  { kind: "find-mass-delete", level: "red", match: matchFindMassDelete },
  { kind: "git-discard-all", level: "red", match: matchGitDiscardAll },
  { kind: "disk-write", level: "red", re: rx(String.raw`(?:^|[^A-Za-z0-9_])(dd\s+[^\n]*of=/dev/|mkfs(\.[A-Za-z0-9_]+)?\s|cp\s+/dev/(?:zero|urandom|random)\s+/dev/(?:sd|hd|nvme|vd|disk|mmcblk))`) },
  { kind: "fork-bomb", level: "red", re: rx(String.raw`:\(\)\{.*\};\s*:`, "s") },
  // kill -9 对 PID 1 / 全部进程（容器/init 杀手）；普通 kill -9 归 yellow
  { kind: "kill9-init", level: "red", re: rx(String.raw`(?:^|[^A-Za-z0-9_])kill\s+(-9|--sigkill|-s\s+sigkill)\s+(-1|1)(?:[^A-Za-z0-9_]|$)`) },
  { kind: "perm-open-recursive-root", level: "red", re: rx(String.raw`(?:^|[^A-Za-z0-9_])chmod\s+-R\s+777\s+/(\s|$)`) },
  { kind: "owner-change-root", level: "red", re: rx(String.raw`(?:^|[^A-Za-z0-9_])chown\s+(-R\s+)?[A-Za-z0-9_.-]+\s+/(\s|$)`) },
  // 强推：旗标出现在任意位置都算（2026-12-04 全项目审计：原写法只认紧跟
  // push 的那一个——`git push origin main --force` / `git push origin +main` /
  // `git -C repo push -f` / 合并短旗标 `-fu` 全部漏网）。按 token 判：
  // 短旗标簇含 f、--force、--force-with-lease、`+` 开头的 refspec。
  {
    kind: "force-push",
    level: "red",
    re: rx(String.raw`(?:^|[^A-Za-z0-9_])` + GIT_GLOBAL + String.raw`push\s(?:[^\n|;&]*?\s)?(?:-[A-Za-z]*f[A-Za-z]*(?:[^A-Za-z0-9_-]|$)|--force(?:[^A-Za-z0-9_-]|$)|--force-with-lease|["']?\+[^\s]+)`),
  },
  { kind: "hard-reset", level: "red", re: rx(String.raw`(?:^|[^A-Za-z0-9_])` + GIT_GLOBAL + String.raw`reset\s+--hard(?:[^A-Za-z0-9_]|$)`) },
  // `git clean` 只要带强制旗标就真删未跟踪文件（还没 add 的新文件）；`-n` 预演不算
  {
    kind: "git-clean-force",
    level: "red",
    re: rx(String.raw`(?:^|[^A-Za-z0-9_])` + GIT_GLOBAL + String.raw`clean\s(?:[^\n|;&]*?\s)?(?:-[A-Za-z]*f[A-Za-z]*(?:[^A-Za-z0-9_-]|$)|--force(?:[^A-Za-z0-9_-]|$))`),
  },
  { kind: "git-stash-drop", level: "red", re: rx(String.raw`(?:^|[^A-Za-z0-9_])` + GIT_GLOBAL + String.raw`stash\s+(?:clear|drop)(?:[^A-Za-z0-9_]|$)`) },
  // 删库 / 清表：DROP、TRUNCATE（`truncate -s 0 文件` 是另一条命令，下一个字符是 `-`，不命中）
  { kind: "sql-drop", level: "red", re: rx(String.raw`(?:^|[^A-Za-z0-9_])(?:drop\s+(?:table|database|schema|tablespace)(?:[^A-Za-z0-9_]|$)|truncate\s+(?:table\s+)?(?:["'\x60]|[A-Za-z_]))`) },
  // 清空整表 / 整库：无 WHERE 的 DELETE、Redis FLUSH、Mongo 删库或清集合
  { kind: "data-wipe", level: "red", re: rx(String.raw`(?:^|[^A-Za-z0-9_])(?:delete\s+from\s+["'\x60]?[A-Za-z0-9_.]+["'\x60]?\s*(?:;|["'\x60]|\)|$)|flush(?:all|db)(?:[^A-Za-z0-9_]|$)|db\.(?:dropDatabase\(\)|[A-Za-z0-9_]+\.(?:drop\(\)|deleteMany\(\s*\{\s*\}\s*\)|remove\(\s*\{\s*\}\s*\))))`) },
  // 重定向直写块设备（> 覆盖写 /dev/sdX 等，与 dd of= 同级灾难）
  { kind: "device-redirect", level: "red", re: rx(String.raw`>>?\s*/dev/(?:sd|hd|nvme|vd|disk|mapper)`) },
  { kind: "disk-erase", level: "red", re: rx(String.raw`(?:^|[^A-Za-z0-9_])(shred|wipefs|blkdiscard)(?:[^A-Za-z0-9_]|$)`) },
  // --- Windows / macOS：本地会话开放自动执行后的同族灾难面 ---------------------
  // 清盘：Windows 的存储 cmdlet 与 diskpart（任何脚本都可能清盘，出现即拦）、
  // `cipher /w`（擦除空闲空间）、cmd 的 `format X:`（`cargo fmt` / `dotnet format`
  // / `git format-patch` 不带盘符，不命中）；macOS 的 diskutil 擦除 / 分支族与
  // `tmutil delete`（删 Time Machine 备份）。
  { kind: "windows-disk-wipe", level: "red", at: "command", re: rx(String.raw`^(?:format-volume|clear-disk|clear-volume|initialize-disk|remove-partition|diskpart)(?:[^A-Za-z0-9_-]|$)|^cipher\s+/w(?:[^A-Za-z0-9_]|$)|^format\s+[A-Za-z]:(?:[^A-Za-z0-9_]|$)`) },
  { kind: "macos-disk-wipe", level: "red", at: "command", re: rx(String.raw`^diskutil\s+(?:erase|zero|random|secure|partition|split|merge|removepartition)[A-Za-z]*(?:[^A-Za-z0-9_]|$)|^tmutil\s+delete(?:[^A-Za-z0-9_]|$)`) },
  // --- 主机断线 / 趴下 -------------------------------------------------------
  // 以下各族只认命令位置（`at: "command"`）：去掉包装前缀之后、每条命令的开头。
  // 命令路径前缀（`/sbin/reboot`、`/usr/sbin/ip`）各带一份；词尾边界排除 `.`、`/`、`-`
  // （`./reboot.sh`、`reboot-bot` 不是 reboot）。
  {
    kind: "service-stop",
    level: "red",
    at: "command",
    re: rx(String.raw`^` + EXE + String.raw`(?:(?:reboot|shutdown|poweroff|halt)(?:[^A-Za-z0-9_./-]|$)|(?:telinit|init)\s+[06](?:[^A-Za-z0-9_]|$)|(?:systemctl|loginctl)\s+(?:-[^\s]+\s+)*(?:reboot|poweroff|halt|suspend|hibernate|rescue|emergency|kexec|soft-reboot)(?:[^A-Za-z0-9_-]|$))`),
  },
  // 停掉 / 禁用 sshd：这次会话断了就再也连不上
  {
    kind: "ssh-service-stop",
    level: "red",
    at: "command",
    re: rx(String.raw`^` + EXE + String.raw`(?:systemctl\s+(?:-[^\s]+\s+)*(?:stop|disable|mask|kill)\s+(?:-[^\s]+\s+)*(?:sshd?|sshd?\.(?:service|socket)|ssh\.(?:service|socket))(?:[^A-Za-z0-9_.-]|$)|service\s+(?:sshd?|ssh)\s+stop(?:[^A-Za-z0-9_]|$))`),
  },
  {
    kind: "sshd-kill",
    level: "red",
    at: "command",
    re: rx(String.raw`^` + EXE + String.raw`(?:pkill|killall)\s+(?:-[^\s]+\s+)*["']?(?:[^\s/]+/)?sshd["']?(?:[^A-Za-z0-9_.-]|$)`),
  },
  // 清空防火墙规则 / 默认策略改 DROP（远程会话最常见的自锁）
  {
    kind: "firewall-wipe",
    level: "red",
    at: "command",
    re: rx(String.raw`^` + EXE + String.raw`(?:ip6?tables(?:-[A-Za-z]+)*\s(?:[^\n|;&]*?\s)?-[A-Za-z]*F[A-Za-z]*(?:[^A-Za-z0-9]|$)|ip6?tables(?:-[A-Za-z]+)*\s(?:[^\n|;&]*?\s)?-P\s+(?:INPUT|FORWARD)\s+DROP|nft\s+flush\s+ruleset|firewall-cmd\s+(?:--\S+\s+)*--panic-on)`),
  },
  {
    kind: "network-down",
    level: "red",
    at: "command",
    re: rx(String.raw`^` + EXE + String.raw`(?:ip\s+link\s+set\s+(?:dev\s+)?[^\s]+\s+down|ifconfig\s+[^\s]+\s+down|ifdown\s+[^\s]+|nmcli\s+(?:radio\s+wifi|networking)\s+off)(?:[^A-Za-z0-9_]|$)`),
  },
  // 让主机立即崩溃：`> /proc/sysrq-trigger` 出现在哪都算；killall5 只认命令位置
  { kind: "host-crash", level: "red", re: rx(String.raw`>\s*/proc/sysrq-trigger`) },
  {
    kind: "host-crash",
    level: "red",
    at: "command",
    re: rx(String.raw`^` + EXE + String.raw`killall5(?:[^A-Za-z0-9_]|$)`),
  },
  // Windows：关机 / 重启的 cmdlet（`shutdown` 已在 service-stop）；破坏启动配置
  {
    kind: "windows-host-crash",
    level: "red",
    at: "command",
    re: rx(String.raw`^(?:stop-computer|restart-computer)(?:[^A-Za-z0-9_-]|$)|^bcdedit\s(?:[^\n|;&]*?\s)?/(?:delete|cleanup|import)(?:[^A-Za-z0-9_]|$)`),
  },
  // --- 不可逆销毁数据 --------------------------------------------------------
  // Windows：删卷影 / 还原点（`vssadmin delete`）、注销 WSL 发行版（整个发行版的
  // 文件随之删除）、删机器级注册表（`reg delete HKLM…`；HKCU 下的不拦）、把整个
  // 盘的权限开放给所有人（`icacls C:\ /grant … /t`，对应 chmod -R 777 /）
  { kind: "windows-data-destroy", level: "red", re: rx(String.raw`(?:^|[^A-Za-z0-9_])(?:vssadmin\s+delete|wsl\s+--unregister|reg\s+delete\s+HKLM)(?:[^A-Za-z0-9_]|$)|icacls\s+[A-Za-z]:\\(?:[^\n|;&]*?\s)?/grant[^\n|;&]*?/t(?:[^A-Za-z0-9_]|$)`) },
  // `crontab -r` 删光当前用户全部计划任务（-r 与 -e 键位相邻，经典误触）
  { kind: "crontab-remove", level: "red", re: rx(String.raw`(?:^|[^A-Za-z0-9_])crontab(?:\s+-[A-Za-z]+)*\s+-[A-Za-z]*r[A-Za-z]*(?:[^A-Za-z0-9_]|$)`) },
  // 删数据卷（卷里是数据库）：`prune --volumes` / `volume prune|rm` / `rm -v` / `compose down -v`
  {
    kind: "docker-volume-destroy",
    level: "red",
    re: rx(String.raw`(?:^|[^A-Za-z0-9_])docker(?:-compose\s` + DOWN_VOLUMES + String.raw`|\s+(?:system\s+prune[^\n|;&]*--volumes|volume\s+(?:prune|rm)(?:[^A-Za-z0-9_]|$)|rm\s+(?:-[A-Za-z]+\s+)*-[A-Za-z]*v[A-Za-z]*(?:[^A-Za-z0-9_]|$)|compose\s(?:[^\n|;&]*?\s)?` + DOWN_VOLUMES + String.raw`))`),
  },
  // 删命名空间 / 持久卷 / CRD，或 `delete --all`（`kubectl delete pod <名字>` 是常规操作，不拦）
  {
    kind: "k8s-mass-delete",
    level: "red",
    re: rx(String.raw`(?:^|[^A-Za-z0-9_])(?:kubectl|k)\s+(?:-[^\s]+\s+)*(?:delete\s+(?:-[^\s]+\s+)*(?:ns|namespaces?|pv|persistentvolumes?|pvc|persistentvolumeclaims?|crd|crds|customresourcedefinitions?)|delete\s+(?:-[^\s]+\s+)*(?:--all|-A)|delete\s(?:[^\n|;&]*?\s)?--all)(?:[^A-Za-z0-9_-]|$)`),
  },
  { kind: "iac-destroy", level: "red", re: rx(String.raw`(?:^|[^A-Za-z0-9_])(?:terraform\s+destroy|terraform\s+apply\s(?:[^\n|;&]*?\s)?-auto-approve(?:[^A-Za-z0-9_-]|$)|pulumi\s+destroy|cdk\s+destroy|kubeadm\s+reset)(?:[^A-Za-z0-9_]|$)`) },
  // 删存储池 / 数据集（`zfs destroy 池/集@快照` 只删快照，不算）/ 分区表 / 抹掉块设备开头
  {
    kind: "storage-destroy",
    level: "red",
    re: rx(String.raw`(?:(?:^|[^A-Za-z0-9_])(?:zpool\s+destroy|zfs\s+(?:-[^\s]+\s+)*destroy\s+(?:-[^\s]+\s+)*[^\s@#;]*(?:\s|$|;)|lvremove|vgremove|pvremove|sgdisk\s+(?:-[^\s]+\s+)*--zap-all|parted\s[^\n|;&]*(?:^|[^A-Za-z0-9_])(?:mklabel|mktable))(?:[^A-Za-z0-9_]|$)|(?:^|[^A-Za-z0-9_])truncate\s+-s\s*0\s+/dev/)`),
  },
  // 覆盖写账号 / 提权 / 挂载表（`>` 清空或改写；`>>` 追加是常规维护，不拦）
  {
    kind: "system-file-clobber",
    level: "red",
    re: rx(String.raw`(?:^|[^>])>(?:\s*/etc/|/etc/)(?:passwd|shadow|sudoers|fstab)(?:[^A-Za-z0-9_]|$)|(?:^|[^A-Za-z0-9_])tee\s+(?:-[A-Za-z]+\s+)*/etc/(?:passwd|shadow)(?:[^A-Za-z0-9_]|$)`),
  },

  // --- yellow：需要过目（确认后放行）------------------------------------------
  // 递归强制删除**普通目录**（2026-12-06 由 red 降 yellow：受保护目标已由
  // delete-root 单独判红；`rm -rf /tmp/build` 这类常规清理在自动模式下放行，
  // 粘贴确认与输入提醒照旧）
  { kind: "recursive-delete", level: "yellow", match: matchRmRecursiveForce },
  { kind: "sudo", level: "yellow", re: /\bsudo\s+\S/i },
  { kind: "kill9", level: "yellow", re: /\bkill\s+(-9|--sigkill|-s\s+sigkill)\b/i },
  { kind: "perm-open", level: "yellow", re: /\bchmod\s+(-R\s+)?777\b/i },
  { kind: "owner-change", level: "yellow", re: /\bchown\s+(-R\s+)?[\w.-]+\s+\S/i },
  // 重定向覆盖已有写法（> 覆盖文件内容；>> 追加不拦；>&/2> 等 fd 复制不拦；
  // > /dev/null 不拦——黑洞是丢弃不是破坏）
  { kind: "overwrite-redirect", level: "yellow", re: /(^|[\s;|&])>(?![>&])\s*(?!\/dev\/null\b)\S/ },
  { kind: "pkg-purge", level: "yellow", re: /\b(apt|apt-get|yum|dnf|pacman|brew)\s+(remove|purge|erase|-R)\b/i },
];

/** 单条命中：kind 为规则类目（i18n / 分级展示用），excerpt 为命中片段。 */
export interface DangerFinding {
  kind: string;
  level: TrafficLight;
  excerpt: string;
}

/** 兼容别名（T8 粘贴面沿用 none/warn/danger 三档命名；warn↔yellow、danger↔red）。 */
export type DangerLevel = "none" | "warn" | "danger";

/**
 * 红黄绿分档（AI 修复命令插终端的判定入口，spec §6）：
 * 返回最高命中档（red > yellow > green）与全部命中。
 */
export function classify(cmd: string): { level: TrafficLight; findings: DangerFinding[] } {
  const findings = scanDanger(cmd);
  const level: TrafficLight = findings.some((f) => f.level === "red")
    ? "red"
    : findings.some((f) => f.level === "yellow")
      ? "yellow"
      : "green";
  return { level, findings };
}

/** 是否包含换行（粘贴确认的主触发条件：多行内容进了交互式 shell，
 * 回车即执行后续行——用户往往只看到第一行）。 */
export function isMultiline(text: string): boolean {
  return /\r\n|\r|\n/.test(text);
}

function firstHit(texts: string[], test: (text: string) => string | null): string | null {
  for (const text of texts) {
    const hit = test(text);
    if (hit) return hit;
  }
  return null;
}

/** 逐规则扫描，返回全部命中（每条规则至多一条，excerpt 是命中片段；多行命中的
 * 定位由消费方按 excerpt 自行展示）。三种匹配面各扫各的：
 *  * token 判定与命令位置规则要看**嵌套命令行**（引号里的命令串）；
 *  * 整行正则的词边界本来就穿得透引号，直接扫原文。 */
export function scanDanger(text: string): DangerFinding[] {
  const findings: DangerFinding[] = [];
  const lines = commandLines(text);
  const starts = commandStarts(text);
  for (const { kind, level, re, match, at } of DANGER_RULES) {
    if (findings.some((f) => f.kind === kind)) continue;
    const hit = match
      ? firstHit(lines, match)
      : at === "command"
        ? firstHit(starts, (s) => re?.exec(s)?.[0] ?? null)
        : (re?.exec(text)?.[0] ?? null);
    if (hit) {
      findings.push({ kind, level, excerpt: hit.trim().slice(0, 80) });
    }
  }
  return findings;
}

/** 粘贴预检结论（粘贴确认弹层的输入；T8 语义原样——任何规则命中都要确认，
 * red/yellow 在此同档，分级细节由 classify 面向 AI 插终端场景表达）：
 *  * danger —— 命中危险规则（无论单行多行，都要确认）；
 *  * warn   —— 无规则命中但内容多行（回车连发风险）；
 *  * none   —— 放行。 */
export function assessPaste(text: string): {
  level: DangerLevel;
  findings: DangerFinding[];
  multiline: boolean;
} {
  const findings = scanDanger(text);
  const multiline = isMultiline(text);
  if (findings.length > 0) return { level: "danger", findings, multiline };
  if (multiline) return { level: "warn", findings, multiline };
  return { level: "none", findings, multiline };
}

/**
 * 输入侧危险提醒（Phase 2 Task 11，B11 收口）：击键流上滚动的**当前输入行**
 * 逐次 classify——red/yellow 档命中 → 行内提醒（green 不打扰）。防打扰双闸：
 *   * 同类规则 30s 限频（minIntervalMs 可注入供测试）——rm -rf 提醒过后紧随的
 *     重复编辑不刷屏；
 *   * green 纯静默（sudo 类日常命令反复出现也不弹）。
 * 边界如实声明：shell 拥有输入行，本观察面只看得到**本会话键入的字符**
 * （↑ 历史召回/Tab 补全产生的文本不可见——那部分由确认交互/粘贴确认兜底），
 * 是 best-effort 预检而非行编辑器。
 */
export class InputDangerWatch {
  private readonly lastRemindedAt = new Map<string, number>();

  constructor(private readonly minIntervalMs: number = 30_000) {}

  /** 观察当前输入行累积文本（逐键膨胀；now 注入便于测试）。返回应展示的命中：
   * 无命中 / green / 同类限频窗口内 → null。 */
  observe(text: string, now: number): DangerFinding | null {
    const { level, findings } = classify(text);
    if (level === "green") return null;
    const top = findings.find((f) => f.level === level) ?? findings[0];
    const last = this.lastRemindedAt.get(top.kind);
    if (last !== undefined && now - last < this.minIntervalMs) return null;
    this.lastRemindedAt.set(top.kind, now);
    return top;
  }
}
