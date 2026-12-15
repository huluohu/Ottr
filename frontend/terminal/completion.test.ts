// 智能补全测试（Phase 2 Task 8，B8）：纯引擎 TDD（前缀/两段回退/排序/去重/
// 空输入/超长行/多行候选剔除）+ SuggestionController 组件语义（影子输入、回显
// 对账、按键语义、有效性判定、decoration 创建/清除、⇧→ 采纳）+
// **PTY 流纯净性**（ghost 显示期间透传字节与无 ghost 逐字节一致——核心回归）。
import { describe, expect, it, vi } from "vitest";
import {
  BUILTIN_COMMANDS,
  activeSegmentStart,
  cellWidthOf,
  clipToCells,
  dedupeCommands,
  lineTextUpToColumn,
  suggest,
  type CompletionSources,
  type GhostBufferLine,
  type GhostCellView,
  type GhostDecoration,
  type GhostMarker,
  type GhostDecorationOptions,
  type GhostTerm,
} from "./completion";
import { SuggestionController } from "./suggestion";

const SRC = (host: string[] = [], globalList: string[] = []): CompletionSources => ({
  hostHistory: host,
  globalHistory: globalList,
});

function suffixOf(
  line: string,
  host: string[],
  globalList: string[] = [],
): string | null {
  return suggest({ line, cursor: line.length }, SRC(host, globalList))?.suffix ?? null;
}

describe("suggest：纯引擎", () => {
  it("Pass A 行前缀续接：`docker ` → `ps -a`（host 历史）", () => {
    expect(suffixOf("docker ", ["docker ps -a"], [])).toBe("ps -a");
  });

  it("Pass A 词中前缀：`doc` → `ker ps`（自输入长度起补）", () => {
    const s = suggest({ line: "doc", cursor: 3 }, SRC(["docker ps"]));
    expect(s?.suffix).toBe("ker ps");
    expect(s?.source).toBe("host-history");
  });

  it("Pass B token 回退：`com` 命中历史任一 token → `mit -m fix`", () => {
    expect(suffixOf("com", ["git commit -m fix"])).toBe("mit -m fix");
  });

  it("Pass B：已输全 token 仍有参数可补：`status` → ` -s`", () => {
    expect(suffixOf("status", ["git status -s"])).toBe(" -s");
  });

  it("Pass B 无锚点：段尾空白（`zz ` 无候选）不回退", () => {
    expect(suffixOf("zz ", [])).toBeNull();
  });

  it("排序：host 历史 > 全局历史 > 内置表", () => {
    const sources = SRC(["git status -sb"], ["git status"]);
    const s = suggest({ line: "git status", cursor: 10 }, sources);
    expect(s?.source).toBe("host-history");
    expect(s?.suffix).toBe(" -sb");

    const s2 = suggest({ line: "git stat", cursor: 8 }, SRC([], ["git status"]));
    expect(s2?.source).toBe("global-history");
    expect(s2?.suffix).toBe("us");

    const s3 = suggest({ line: "git stat", cursor: 8 }, SRC([], []));
    expect(s3?.source).toBe("builtin");
    expect(s3?.suffix).toBe("us");
  });

  it("历史排序（最近优先）：index 0 最先命中", () => {
    expect(suffixOf("ls", ["ls -la", "ls /tmp"])).toBe(" -la");
  });

  it("去重：同命令重复入缓存由 dedupeCommands 收敛（保序首现）", () => {
    expect(dedupeCommands(["ls", "ls -la", "ls", ""])).toEqual(["ls", "ls -la"]);
  });

  it("内置表合并：空历史也能补 `doc` → `ker ps -a`", () => {
    const s = suggest({ line: "doc", cursor: 3 }, SRC([], []));
    expect(s?.source).toBe("builtin");
    expect(s?.suffix).toBe("ker ps -a");
  });

  it("空输入/纯空白/分隔符后空白：null（不打扰）", () => {
    expect(suffixOf("", ["ls"])).toBeNull();
    expect(suffixOf("   ", ["ls"])).toBeNull();
    expect(suffixOf("ls && ", ["ls"])).toBeNull();
  });

  it("分隔符锚定：`cd /tmp && doc` 只看活性段（段起点在 && 后，trimStart 在 suggest 内做）", () => {
    expect(activeSegmentStart("cd /tmp && doc")).toBe(10);
    expect(suffixOf("cd /tmp && doc", ["docker ps"])).toBe("ker ps");
  });

  it("超长行守卫：> MAX_INPUT_CHARS → null", () => {
    const long = "a".repeat(2001);
    expect(suggest({ line: long, cursor: long.length }, SRC(["abc"]))).toBeNull();
  });

  it("剔除包含换行、回车或控制序列的候选", () => {
    for (const control of ["\n", "\r", "\t", "\x1b"]) {
      expect(suffixOf("git add -A", ["git add -A" + control + "git commit"])).toBeNull();
    }
  });

  it("内置表纪律：非空、单行、无重复", () => {
    expect(BUILTIN_COMMANDS.length).toBeGreaterThanOrEqual(50);
    expect(dedupeCommands(BUILTIN_COMMANDS).length).toBe(BUILTIN_COMMANDS.length);
    for (const cmd of BUILTIN_COMMANDS) {
      expect(cmd).toBe(cmd.trim());
      expect(cmd.includes("\n")).toBe(false);
    }
  });

  it("光标在行中：只看光标前文本", () => {
    expect(suggest({ line: "docker", cursor: 3 }, SRC(["docker ps"]))?.suffix).toBe("ker ps");
  });
});

// ---------------------------------------------------------------------------
// SuggestionController（造假件）
// ---------------------------------------------------------------------------

interface FakeOpts {
  rows: string[];
  cursorY?: number;
  cursorX?: number;
  baseY?: number;
  cols?: number;
  /** 缓冲类型（C-1：alternate = 全屏 TUI，ghost 挂起）。 */
  bufferType?: "normal" | "alternate";
  /** 单元格级行（宽字符建模）：Array<[chars, width]>[]，优先于 rows。 */
  cellRows?: Array<Array<[string, number]>>;
}

function makeCell(chars: string, width: number): GhostCellView {
  return {
    getChars: () => chars,
    getWidth: () => width,
  };
}

/** 单元格行视图：cells 为逐格 [chars, width] 序列（宽字符一格计 2 列），序尾之外
    都是没有内容的空单元格。裁剪语义对齐 xterm 6.0.0 BufferLine：trimRight 只裁
    右边没有内容的单元格，被写上空格字符的格子算有内容、不裁；范围内的空单元格
    读作空格。 */
function cellLineView(cells: Array<[string, number]>): GhostBufferLine {
  return {
    translateToString(trimRight: boolean): string {
      let end = cells.length;
      while (trimRight && end > 0 && cells[end - 1][0] === "") end--;
      let text = "";
      for (let x = 0; x < end; x += cells[x][1] || 1) {
        text += cells[x][0] === "" ? " " : cells[x][0];
      }
      return text;
    },
    getCell(x: number): GhostCellView | undefined {
      const got = cells[x];
      return got ? makeCell(got[0], got[1]) : undefined;
    },
  };
}

type FakeDecoration = GhostDecoration & {
  fireRender(): void;
  element?: HTMLElement;
};

function fakeTerm(opts: FakeOpts): GhostTerm & {
  markers: GhostMarker[];
  decorations: FakeDecoration[];
  decorationOptions: GhostDecorationOptions[];
  /** 测试期改写某行视图（模拟远端回显到达后的缓冲变化）。 */
  setRow(index: number, view: GhostBufferLine): void;
} {
  const markers: GhostMarker[] = [];
  const decorations: FakeDecoration[] = [];
  const decorationOptions: GhostDecorationOptions[] = [];
  const baseY = opts.baseY ?? 0;
  const lines: GhostBufferLine[] =
    opts.cellRows?.map(cellLineView) ??
    opts.rows.map((row) => {
      const cells = [...row].map<[string, number]>((ch) => [ch, cellWidthOf(ch)]);
      return cellLineView(cells);
    });
  return {
    cols: opts.cols ?? 80,
    markers,
    decorations,
    decorationOptions,
    buffer: {
      active: {
        type: opts.bufferType ?? "normal",
        baseY,
        cursorY: opts.cursorY ?? 0,
        cursorX: opts.cursorX ?? 0,
        length: lines.length,
        getLine(y: number) {
          return lines[y - baseY];
        },
      },
    },
    setRow(index: number, view: GhostBufferLine): void {
      lines[index - baseY] = view;
    },
    registerMarker() {
      const m: GhostMarker = {
        line: baseY + (opts.cursorY ?? 0),
        dispose: vi.fn(),
      };
      markers.push(m);
      return m;
    },
    registerDecoration(o: GhostDecorationOptions) {
      decorationOptions.push(o);
      let renderCb: ((el: HTMLElement) => void) | null = null;
      const d: FakeDecoration = {
        onRender(cb) {
          renderCb = cb;
          return { dispose: vi.fn() };
        },
        dispose: vi.fn(),
        fireRender() {
          const el = document.createElement("div");
          el.className = "xterm-decoration";
          d.element = el;
          renderCb?.(el);
        },
      };
      decorations.push(d);
      return d;
    },
  };
}

/** 逐键驱动控制器，收集透传字节（处置为 passthrough 的 onData 原文）。 */
function type(controller: SuggestionController, keys: string[]): string[] {
  const forwarded: string[] = [];
  for (const k of keys) {
    if (controller.handleData(k).kind === "passthrough") forwarded.push(k);
  }
  return forwarded;
}

/** 活着的 decoration（dispose 未被调用的）——重建语义下应恒 ≤1。 */
function liveDecorations(term: ReturnType<typeof fakeTerm>): FakeDecoration[] {
  return term.decorations.filter(
    (d) => (d.dispose as ReturnType<typeof vi.fn>).mock.calls.length === 0,
  );
}

function lastDecoration(term: ReturnType<typeof fakeTerm>): FakeDecoration {
  const last = term.decorations[term.decorations.length - 1];
  expect(last).toBeTruthy();
  return last;
}

/** 最近一次登记的装饰参数（x = 起始列，width = 占用单元格数）。 */
function lastOption(term: ReturnType<typeof fakeTerm>): GhostDecorationOptions {
  const last = term.decorationOptions[term.decorationOptions.length - 1];
  expect(last).toBeTruthy();
  return last;
}

/** 唯一活着的装饰经渲染回调后展示的灰字（无活装饰 → 断言失败）。 */
function shownGhost(term: ReturnType<typeof fakeTerm>): string {
  const [live] = liveDecorations(term);
  expect(live).toBeTruthy();
  live.fireRender();
  return live.element!.textContent ?? "";
}

describe("SuggestionController：影子输入、回显对账与按键语义", () => {
  /** 提示符后的输入起点（列）。 */
  const INPUT_COL = 10;

  /** 装一个控制器：提示符 10 列宽，光标停在提示符后，处于 atPrompt。
      hooks 的三个开关可在 flags 上拨（开关关 / 切走 / 历史未就绪）。 */
  function setup(host: string[] = ["docker ps -a"], prompt = "root@h:~$ ") {
    const term = fakeTerm({ rows: [prompt], cursorX: cellWidthOf(prompt), cols: 80 });
    const onAccept = vi.fn();
    const flags = { enabled: true, active: true, ready: true };
    const controller = new SuggestionController(term, {
      sources: () => SRC(host, []),
      sourcesReady: () => flags.ready,
      enabled: () => flags.enabled,
      isActive: () => flags.active,
      onAccept,
    });
    controller.handlePromptStart();
    return { term, controller, onAccept, host, flags };
  }

  /** 模拟回显：行内容变成「提示符 + input」，光标停在 input 第 cursor 字符后。
      blanks = 光标右边被写上的空格数（zsh 用空格字符盖掉旧字，留在行上）。 */
  function echo(term: ReturnType<typeof fakeTerm>, input: string, cursor = input.length, blanks = 0) {
    const row = "root@h:~$ " + input + " ".repeat(blanks);
    term.setRow(0, cellLineView([...row].map((ch): [string, number] => [ch, 1])));
    term.buffer.active.cursorX = INPUT_COL + cursor;
  }

  const accept = "\x1b[1;2C";

  /** 已输入 doc 且回显到齐、灰字 ker ps -a 已画到屏幕上。 */
  function visible(host: string[] = ["docker ps -a"]) {
    const state = setup(host);
    const { controller, term } = state;
    type(controller, [..."doc"]);
    echo(term, "doc");
    controller.handleWriteParsed();
    expect(liveDecorations(term)).toHaveLength(1);
    lastDecoration(term).fireRender();
    return state;
  }

  // --- 影子输入：按键先在本地更新灰字，不等回显 ---

  it("影子输入：打字后不等回显立即出灰字，画在未回显输入之后", () => {
    const { term, controller } = setup();
    expect(type(controller, [..."doc"])).toEqual([..."doc"]);
    expect(shownGhost(term)).toBe("ker ps -a");
    expect(lastOption(term).x).toBe(INPUT_COL + cellWidthOf("doc"));
    expect(lastOption(term).width).toBe(cellWidthOf("ker ps -a"));
  });

  it("回显到齐：光标追上影子输入，同一装饰不重建", () => {
    const { term, controller } = setup();
    type(controller, [..."doc"]);
    const deco = lastDecoration(term);
    echo(term, "do"); // 部分回显
    controller.handleWriteParsed();
    echo(term, "doc");
    controller.handleWriteParsed();
    expect(liveDecorations(term)).toHaveLength(1);
    expect(lastDecoration(term)).toBe(deco);
    expect(term.decorations).toHaveLength(3); // d / o / c 各登记一次
  });

  it("采纳后不等回显：下一条建议立即接上，回显到齐灰字原地不重建", () => {
    const { term, controller, onAccept } = setup(["docker ps -a", "docker ps -al --latest"]);
    type(controller, [..."doc"]);
    shownGhost(term);
    expect(controller.handleData(accept).kind).toBe("accepted");
    expect(onAccept).toHaveBeenCalledWith("ker ps -a");
    expect(shownGhost(term)).toBe("l --latest"); // 回显还没到
    const deco = lastDecoration(term);
    const built = term.decorations.length;
    expect(lastOption(term).x).toBe(INPUT_COL + cellWidthOf("docker ps -a"));
    echo(term, "docker"); // 回显分批到达
    controller.handleWriteParsed();
    expect(lastDecoration(term)).toBe(deco);
    echo(term, "docker ps -a");
    controller.handleWriteParsed();
    expect(lastDecoration(term)).toBe(deco);
    expect(term.decorations).toHaveLength(built);
    expect(shownGhost(term)).toBe("l --latest");
    expect(controller.handleData(accept).kind).toBe("accepted");
    expect(onAccept).toHaveBeenLastCalledWith("l --latest");
  });

  it("采纳后回显到达前继续打字：影子叠加，不等回显", () => {
    const { term, controller, onAccept } = setup(["docker ps -a", "docker ps -al --latest"]);
    type(controller, [..."doc"]);
    shownGhost(term);
    expect(controller.handleData(accept).kind).toBe("accepted");
    expect(type(controller, ["l"])).toEqual(["l"]); // 采纳的文本还没回显就接着打
    expect(shownGhost(term)).toBe(" --latest");
    expect(lastOption(term).x).toBe(INPUT_COL + cellWidthOf("docker ps -al"));
    echo(term, "docker ps -al");
    controller.handleWriteParsed();
    expect(shownGhost(term)).toBe(" --latest");
    expect(controller.handleData(accept).kind).toBe("accepted");
    expect(onAccept).toHaveBeenLastCalledWith(" --latest");
  });

  // 采纳文本并入影子输入、锚点与跟踪保留。没有下一条建议时再按 ⇧→：吞掉，不
  // 二次写入，也不清跟踪——随后继续编辑照常出建议。
  it("采纳后没有下一条建议：再按 ⇧→ 吞掉不二次写入，跟踪保留", () => {
    const { term, controller, onAccept } = visible();
    expect(controller.handleData(accept).kind).toBe("accepted");
    expect(liveDecorations(term)).toHaveLength(0);
    expect(controller.handleData(accept).kind).toBe("swallowed");
    expect(onAccept).toHaveBeenCalledTimes(1);
    echo(term, "docker ps -a");
    controller.handleWriteParsed();
    // 之后每一步编辑，回显确认后建议都按缩短后的输入重出。一次退格只删末尾
    // 一个字符：`docker ps -` 退一格是 `docker ps `，空格还在。
    for (const [line, ghost] of [
      ["docker ps -", "a"],
      ["docker ps ", "-a"],
    ] as const) {
      expect(controller.handleData("\x7f").kind).toBe("passthrough");
      echo(term, line);
      controller.handleWriteParsed();
      expect(shownGhost(term)).toBe(ghost);
    }
  });

  it("没有灰字时按 ⇧→：吞掉并转待重读，之后第一个键回显确认后出灰字", () => {
    const { term, controller, onAccept } = setup();
    expect(controller.handleData(accept).kind).toBe("swallowed");
    expect(onAccept).not.toHaveBeenCalled();
    expect(type(controller, [..."doc"])).toEqual([..."doc"]);
    expect(liveDecorations(term)).toHaveLength(0); // 待重读：回显确认前不出
    echo(term, "doc");
    controller.handleWriteParsed();
    expect(shownGhost(term)).toBe("ker ps -a");
    expect(controller.handleData(accept).kind).toBe("accepted");
    expect(onAccept).toHaveBeenCalledWith("ker ps -a");
  });

  // --- ⇧→ 守卫：只有「候选已画到屏幕上 + 此刻有效」才采纳 ---

  it.each([
    ["普通右键", "doc", 3, "\x1b[C"],
    ["应用模式右键", "doc", 3, "\x1bOC"],
    ["光标左移", "doc", 2, accept],
    ["同长度改写", "dog", 3, accept],
    ["外部追加", "docs", 4, accept],
    ["光标右侧有内容", "docs", 3, accept],
    ["删除已回显内容", "do", 2, accept],
  ] as const)("%s 不采纳旧候选", (_, input, cursor, key) => {
    const { term, controller, onAccept } = visible();
    echo(term, input, cursor); // 输出已改变，onWriteParsed 尚未通知
    // 右键照旧透传；⇧→ 落空停在编辑态，吞掉
    expect(controller.handleData(key).kind).toBe(key === accept ? "swallowed" : "passthrough");
    expect(onAccept).not.toHaveBeenCalled();
    expect(liveDecorations(term)).toHaveLength(0);
  });

  it("只有 ⇧→ 采纳一次，写入内容与灰字一致", () => {
    const { term, controller, onAccept } = visible();
    const el = lastDecoration(term).element!;
    expect(el.textContent).toBe("ker ps -a");
    expect(el.style.whiteSpace).toBe("pre");
    expect(el.style.pointerEvents).toBe("none");
    expect(el.classList.contains("ottr-ghost")).toBe(true);
    expect(el.classList.contains("xterm-decoration")).toBe(true);
    // 采纳态带出的就是写入的文本；同一个候选连按两次只写一次，第二次落空吞掉
    expect(controller.handleData(accept)).toEqual({ kind: "accepted", text: "ker ps -a" });
    expect(controller.handleData(accept)).toEqual({ kind: "swallowed" });
    expect(onAccept).toHaveBeenCalledTimes(1);
    expect(onAccept).toHaveBeenCalledWith("ker ps -a");
    expect(liveDecorations(term)).toHaveLength(0);
  });

  it("未绘制不可采纳：装饰登记了但渲染回调还没触发", () => {
    const { term, controller, onAccept } = setup();
    type(controller, [..."doc"]);
    expect(liveDecorations(term)).toHaveLength(1);
    expect(controller.handleData(accept).kind).toBe("swallowed");
    expect(onAccept).not.toHaveBeenCalled();
    expect(liveDecorations(term)).toHaveLength(0);
  });

  it("灰字颜色取主题色（setColor）", () => {
    const { term, controller } = setup();
    controller.setColor("#123456");
    type(controller, ["d"]);
    expect(shownGhost(term)).toBe("ocker ps -a");
    // jsdom 把颜色序列化成 rgb()：与同色参照元素比对，不绑死写法
    const reference = document.createElement("div");
    reference.style.color = "#123456";
    expect(lastDecoration(term).element!.style.color).toBe(reference.style.color);
  });

  // --- 画出来的 = 写进去的：终端右缘放不下整个候选时灰字被截短，没完整显示的不可采纳 ---

  it.each([
    ["等于", 0],
    ["大于", 1],
  ] as const)("剩余列数%s灰字宽度：完整可见，⇧→ 采纳且写入文本 = 画出文本", (_, spare) => {
    const { term, controller, onAccept } = setup();
    term.cols = INPUT_COL + cellWidthOf("docker ps -a") + spare;
    type(controller, [..."doc"]);
    echo(term, "doc");
    controller.handleWriteParsed();
    expect(shownGhost(term)).toBe("ker ps -a");
    expect(controller.handleData(accept).kind).toBe("accepted");
    expect(onAccept).toHaveBeenCalledWith("ker ps -a");
  });

  it.each([
    ["差一列", "docker ps -a", "ker ps -"],
    ["末尾宽字符截在半个字上", "docker ps -a中文", "ker ps -a中"],
  ] as const)("灰字没完整显示（%s）：只画放得下的部分，⇧→ 不采纳、不写、吞掉", (_, command, shown) => {
    const { term, controller, onAccept } = setup([command]);
    term.cols = INPUT_COL + cellWidthOf(command) - 1; // 比整条命令放下少一列
    type(controller, [..."doc"]);
    echo(term, "doc");
    controller.handleWriteParsed();
    expect(shownGhost(term)).toBe(shown);
    expect(controller.handleData(accept).kind).toBe("swallowed");
    expect(onAccept).not.toHaveBeenCalled();
    expect(liveDecorations(term)).toHaveLength(0); // 候选作废，转待重读
  });

  it.each([
    ["一个空位都没有", "docker ps -a", "doc", 0],
    ["宽字符只剩一列", "docker中文", "docker", 1],
  ] as const)("灰字首字就放不下（%s）：不出灰字，⇧→ 不采纳、不写、吞掉", (_, command, typed, spare) => {
    const { term, controller, onAccept } = setup([command]);
    term.cols = INPUT_COL + cellWidthOf(typed) + spare;
    type(controller, [...typed]);
    echo(term, typed);
    controller.handleWriteParsed();
    expect(liveDecorations(term)).toHaveLength(0);
    expect(controller.handleData(accept).kind).toBe("swallowed");
    expect(onAccept).not.toHaveBeenCalled();
  });

  // --- ⇧→ 落空：命令行编辑态（开关开、在提示符、主缓冲、非组字、终端在位）下它是
  // 采纳键，没有可采纳的完整候选就吞掉——不写、也不转给终端 ---

  /** 摆出一种「⇧→ 落空」的局面，都停在命令行编辑态。 */
  const missCases: Array<[string, () => ReturnType<typeof setup>]> = [
    ["没有候选", () => setup()], // 提示符后空行
    ["右缘只画了一部分", () => {
      const state = setup();
      state.term.cols = INPUT_COL + cellWidthOf("docker ps -a") - 1;
      type(state.controller, [..."doc"]);
      echo(state.term, "doc");
      state.controller.handleWriteParsed();
      lastDecoration(state.term).fireRender();
      return state;
    }],
    ["光标在行中", () => {
      const state = visible();
      state.controller.handleData("\x01"); // Ctrl-A：光标回输入起点
      echo(state.term, "doc", 0);
      return state;
    }],
    ["待重读", () => {
      const state = visible();
      state.controller.handleData("\t"); // Tab：不可追踪的键，转待重读
      return state;
    }],
    ["退格在途", () => {
      const state = visible();
      state.controller.handleData("\x7f"); // 退格的回显还没到
      return state;
    }],
    ["新候选还没画出", () => {
      const state = setup();
      type(state.controller, [..."doc"]);
      echo(state.term, "doc");
      state.controller.handleWriteParsed(); // 装饰已登记，渲染回调还没触发
      return state;
    }],
    ["历史未就绪", () => {
      const state = setup();
      state.flags.ready = false;
      type(state.controller, [..."doc"]);
      echo(state.term, "doc");
      state.controller.handleWriteParsed();
      return state;
    }],
  ];

  it.each(missCases)("编辑态下 ⇧→ 落空（%s）：吞掉，不写、不透传", (_, arrange) => {
    const { term, controller, onAccept } = arrange();
    expect(controller.handleData(accept)).toEqual({ kind: "swallowed" });
    expect(onAccept).not.toHaveBeenCalled();
    expect(liveDecorations(term)).toHaveLength(0);
  });

  it("行中吞掉后回到行尾继续打字：建议照常出，⇧→ 可采纳", () => {
    const { term, controller, onAccept } = visible();
    expect(controller.handleData("\x01").kind).toBe("passthrough"); // Ctrl-A：光标回输入起点
    echo(term, "doc", 0);
    controller.handleWriteParsed();
    expect(controller.handleData(accept).kind).toBe("swallowed");
    expect(onAccept).not.toHaveBeenCalled();
    expect(controller.handleData("\x05").kind).toBe("passthrough"); // Ctrl-E：回行尾
    echo(term, "doc");
    controller.handleWriteParsed();
    expect(type(controller, ["k"])).toEqual(["k"]);
    expect(liveDecorations(term)).toHaveLength(0); // 待重读：这一键的回显确认前不出
    echo(term, "dock");
    controller.handleWriteParsed();
    expect(shownGhost(term)).toBe("er ps -a");
    expect(controller.handleData(accept)).toEqual({ kind: "accepted", text: "er ps -a" });
    expect(onAccept).toHaveBeenCalledTimes(1);
  });

  it("退格回显未到时吞掉：回显到、接着打字，建议照常出，⇧→ 可采纳", () => {
    const { term, controller, onAccept } = visible();
    expect(controller.handleData("\x7f").kind).toBe("passthrough");
    expect(controller.handleData(accept).kind).toBe("swallowed");
    expect(onAccept).not.toHaveBeenCalled();
    echo(term, "do");
    controller.handleWriteParsed();
    expect(type(controller, ["c"])).toEqual(["c"]);
    expect(liveDecorations(term)).toHaveLength(0); // 待重读：这一键的回显确认前不出
    echo(term, "doc");
    controller.handleWriteParsed();
    expect(shownGhost(term)).toBe("ker ps -a");
    expect(controller.handleData(accept)).toEqual({ kind: "accepted", text: "ker ps -a" });
    expect(onAccept).toHaveBeenCalledTimes(1);
  });

  // --- 不可追踪的键：撤下、透传、锚点保留；下一键以终端现读为基准，等回显确认 ---

  it.each(["\t", "\r", "\x1b", "\x1b[1;5C", "\x1b[1;3C", "\x01", "\x1b[A", "paste"])(
    "%j 透传，撤下候选且旧回显不令其复活",
    (key) => {
      const { term, controller, onAccept } = visible();
      expect(controller.handleData(key).kind).toBe("passthrough");
      controller.handleWriteParsed();
      expect(liveDecorations(term)).toHaveLength(0);
      // 回车后命令在执行：⇧→ 透传；其余键之后仍停在提示符：吞掉
      expect(controller.handleData(accept).kind).toBe(key === "\r" ? "passthrough" : "swallowed");
      expect(onAccept).not.toHaveBeenCalled();
    },
  );

  it("Esc 透传到 shell：候选收起，下一键回显确认后恢复", () => {
    const { term, controller, onAccept } = visible();
    expect(controller.handleData("\x1b").kind).toBe("passthrough");
    expect(liveDecorations(term)).toHaveLength(0);
    controller.handleWriteParsed();
    expect(liveDecorations(term)).toHaveLength(0); // 旧回显不令其复活
    expect(type(controller, ["k"])).toEqual(["k"]);
    expect(liveDecorations(term)).toHaveLength(0);
    echo(term, "dock");
    controller.handleWriteParsed();
    expect(shownGhost(term)).toBe("er ps -a");
    expect(controller.handleData(accept).kind).toBe("accepted");
    expect(onAccept).toHaveBeenCalledWith("er ps -a");
  });

  // Tab、粘贴、方向键、Home/End、Ctrl-A 这类自转发键改了输入行而无法逐键推定：
  // 保留锚点、丢掉在途输入。下一个键以终端现读为基准，回显确认后出灰字。
  it.each([
    ["Tab 补全", ["\t"], "docker ", "p", "s -a"],
    ["粘贴", ["cker"], "docker", " ", "ps -a"],
    ["Home 再 End", ["\x1b[H", "\x1b[F"], "doc", "k", "er ps -a"],
    ["Ctrl-A 再 Ctrl-E", ["\x01", "\x05"], "doc", "k", "er ps -a"],
    ["历史召回再退回", ["\x1b[A", "\x1b[B"], "doc", "k", "er ps -a"],
    ["Ctrl-W 删词", ["\x17"], "", "d", "ocker ps -a"],
  ] as const)("%s 之后继续打字：下一键回显确认后出灰字", (_, keys, line, key, ghost) => {
    const { term, controller, onAccept } = visible(); // 已输入 doc
    for (const forwarded of keys) expect(controller.handleData(forwarded).kind).toBe("passthrough");
    echo(term, line);
    controller.handleWriteParsed();
    expect(liveDecorations(term)).toHaveLength(0);
    expect(type(controller, [key])).toEqual([key]);
    expect(liveDecorations(term)).toHaveLength(0); // 这一键的回显确认前不出
    echo(term, line + key);
    controller.handleWriteParsed();
    expect(shownGhost(term)).toBe(ghost);
    expect(controller.handleData(accept).kind).toBe("accepted");
    expect(onAccept).toHaveBeenCalledWith(ghost);
  });

  // 锚点在 atPrompt 后的第一个输入事件记（不限可打印键）：此刻缓冲还是这个键
  // 生效前的样子，光标即输入起点。
  it.each([
    ["粘贴", ["do"], "do", "c", "ker ps -a"],
    ["Home", ["\x1b[H"], "", "d", "ocker ps -a"],
  ] as const)("提示符后第一个键是%s：锚点记在它生效之前，下一键按整行跟踪", (_, keys, line, key, ghost) => {
    const { term, controller, onAccept } = setup();
    for (const forwarded of keys) expect(controller.handleData(forwarded).kind).toBe("passthrough");
    echo(term, line);
    controller.handleWriteParsed();
    expect(term.decorations).toHaveLength(0);
    expect(type(controller, [key])).toEqual([key]);
    echo(term, line + key);
    controller.handleWriteParsed();
    expect(shownGhost(term)).toBe(ghost);
    expect(controller.handleData(accept).kind).toBe("accepted");
    expect(onAccept).toHaveBeenCalledWith(ghost);
  });

  it("空行粘贴「git 」后打 c：按「git c」算，不按「c」算", () => {
    const { term, controller, onAccept } = setup(["git checkout main"]);
    expect(controller.handleData("git ").kind).toBe("passthrough");
    echo(term, "git ");
    controller.handleWriteParsed();
    type(controller, ["c"]);
    echo(term, "git c");
    controller.handleWriteParsed();
    expect(shownGhost(term)).toBe("heckout main");
    expect(controller.handleData(accept).kind).toBe("accepted");
    expect(onAccept).toHaveBeenCalledWith("heckout main");
  });

  it("多字符可打印 onData（粘贴）：透传、撤下，不出灰字", () => {
    const { term, controller, onAccept } = visible();
    expect(controller.handleData("ker").kind).toBe("passthrough");
    expect(liveDecorations(term)).toHaveLength(0);
    echo(term, "docker");
    controller.handleWriteParsed();
    expect(liveDecorations(term)).toHaveLength(0);
    expect(controller.handleData(accept).kind).toBe("swallowed");
    expect(onAccept).not.toHaveBeenCalled();
  });

  // --- 令输入行不复存在的键 ---

  // 回车与带换行的粘贴之后命令在执行，⇧→ 透传；Ctrl-C、Ctrl-L 之后仍停在提示符
  // （行非空，封印到下一个提示符），⇧→ 落空吞掉。
  it.each([
    ["回车", "\r", "passthrough"],
    ["Ctrl-C", "\x03", "swallowed"],
    ["Ctrl-L", "\x0c", "swallowed"],
    ["带换行的粘贴", "ps\n-a", "passthrough"],
  ] as const)("%s 透传后不出灰字，等下一个提示符；其后 ⇧→ 是 %s", (_, key, kind) => {
    const { term, controller, onAccept } = visible();
    expect(controller.handleData(key).kind).toBe("passthrough");
    expect(liveDecorations(term)).toHaveLength(0);
    expect(type(controller, ["k"])).toEqual(["k"]);
    echo(term, "dock");
    controller.handleWriteParsed();
    expect(liveDecorations(term)).toHaveLength(0);
    expect(controller.handleData(accept).kind).toBe(kind);
    expect(onAccept).not.toHaveBeenCalled();
  });

  it.each([
    ["Ctrl-C", (c: SuggestionController) => c.handleData("\x03")],
    ["Ctrl-L", (c: SuggestionController) => c.handleData("\x0c")],
    ["尺寸变化", (c: SuggestionController) => c.handleResize()],
  ] as const)("行非空时%s：清锚并封印到下一个提示符", (_, act) => {
    const { term, controller, onAccept } = visible();
    const built = term.decorations.length;
    act(controller);
    expect(liveDecorations(term)).toHaveLength(0);
    expect(type(controller, [..."ls"])).toEqual([..."ls"]);
    echo(term, "ls");
    controller.handleWriteParsed();
    expect(term.decorations).toHaveLength(built); // 封印中：不出灰字
    expect(controller.handleData(accept).kind).toBe("swallowed");
    expect(onAccept).not.toHaveBeenCalled();
    echo(term, "");
    controller.handlePromptStart(); // 新提示符解封
    expect(type(controller, [..."ls"])).toEqual([..."ls"]);
    expect(shownGhost(term)).toBe(" -la");
  });

  it("待重读中行上仍有内容时 Ctrl-L：照样清锚封印，下一键不在行尾误记锚", () => {
    const { term, controller, onAccept } = visible();
    expect(controller.handleData("\t").kind).toBe("passthrough"); // Tab：转待重读，终端上是 docker
    echo(term, "docker ");
    controller.handleWriteParsed();
    expect(controller.handleData("\x0c").kind).toBe("passthrough");
    expect(type(controller, [..."ps"])).toEqual([..."ps"]);
    echo(term, "docker ps");
    controller.handleWriteParsed();
    expect(liveDecorations(term)).toHaveLength(0); // 行非空：封印到下一个提示符
    expect(controller.handleData(accept).kind).toBe("swallowed");
    expect(onAccept).not.toHaveBeenCalled();
  });

  it.each([
    ["Ctrl-C", (c: SuggestionController) => c.handleData("\x03")],
    ["Ctrl-L", (c: SuggestionController) => c.handleData("\x0c")],
    ["尺寸变化", (c: SuggestionController) => c.handleResize()],
  ] as const)("行空时%s：只清锚不封，下一个输入事件重新记锚", (_, act) => {
    const { term, controller } = setup();
    type(controller, ["d"]);
    echo(term, "d");
    controller.handleWriteParsed();
    expect(controller.handleData("\x7f").kind).toBe("passthrough"); // 删到行空
    echo(term, "");
    controller.handleWriteParsed();
    act(controller);
    expect(type(controller, [..."do"])).toEqual([..."do"]);
    echo(term, "do");
    controller.handleWriteParsed();
    expect(shownGhost(term)).toBe("cker ps -a");
  });

  // --- 回显对账：部分回显、回显到齐、退格缩短、失配作废 ---

  it("部分回显：已到部分从影子扣掉，候选不闪断", () => {
    const { term, controller, onAccept } = setup();
    type(controller, [..."doc"]); // 影子，未回显
    const deco = lastDecoration(term);
    deco.fireRender();
    const built = term.decorations.length;
    echo(term, "do"); // 回显到一半
    controller.handleWriteParsed();
    expect(liveDecorations(term)).toHaveLength(1);
    expect(lastDecoration(term)).toBe(deco);
    echo(term, "doc");
    controller.handleWriteParsed();
    expect(lastDecoration(term)).toBe(deco);
    expect(term.decorations).toHaveLength(built);
    expect(controller.handleData(accept).kind).toBe("accepted");
    expect(onAccept).toHaveBeenCalledWith("ker ps -a");
  });

  it("外部改行经对账撤下候选，恢复原文也不复活", () => {
    const { term, controller } = visible();
    echo(term, "dog");
    controller.handleWriteParsed();
    expect(liveDecorations(term)).toHaveLength(0);
    echo(term, "doc");
    controller.handleWriteParsed();
    expect(liveDecorations(term)).toHaveLength(0);
  });

  it("对账失败锚点保留：外部改行后候选撤、⇧→ 不采纳，下一键回显后按现读重出", () => {
    const { term, controller, onAccept } = visible(["docker ps -a", "dog --all"]);
    echo(term, "do"); // 行被改短（如 shell 的删词）
    controller.handleWriteParsed();
    expect(liveDecorations(term)).toHaveLength(0);
    expect(controller.handleData(accept).kind).toBe("swallowed");
    expect(onAccept).not.toHaveBeenCalled();
    expect(type(controller, ["g"])).toEqual(["g"]); // 没有新的提示符
    expect(liveDecorations(term)).toHaveLength(0);
    echo(term, "dog");
    controller.handleWriteParsed();
    expect(shownGhost(term)).toBe(" --all");
    expect(controller.handleData(accept).kind).toBe("accepted");
    expect(onAccept).toHaveBeenCalledWith(" --all");
  });

  // --- 非按键外部写入（AI 面板插入、历史面板插入）---

  it("外部写入通知：候选当场作废（不等回显），⇧→ 不采纳；锚点保留，下一键回显后重出", () => {
    const { term, controller, onAccept } = visible(["docker ps -a", "docker ps -a-x"]);
    controller.handleExternalInput();
    expect(liveDecorations(term)).toHaveLength(0);
    expect(controller.handleData(accept).kind).toBe("swallowed");
    expect(onAccept).not.toHaveBeenCalled();
    echo(term, "docker ps -a"); // 插入内容的回显这时才到
    controller.handleWriteParsed();
    expect(type(controller, ["-"])).toEqual(["-"]);
    expect(liveDecorations(term)).toHaveLength(0);
    echo(term, "docker ps -a-");
    controller.handleWriteParsed();
    expect(shownGhost(term)).toBe("x");
  });

  it("外部插入的回显到达（通知没赶上）：对账失配撤下候选，⇧→ 不采纳", () => {
    const { term, controller, onAccept } = visible(["docker ps -a", "docker ps -ax"]);
    echo(term, "docker ps -a");
    controller.handleWriteParsed();
    expect(liveDecorations(term)).toHaveLength(0);
    expect(controller.handleData(accept).kind).toBe("swallowed");
    expect(onAccept).not.toHaveBeenCalled();
  });

  // --- 退格：未回显部分回退影子立即重算；已回显部分等回显到、位置核对成立再出 ---

  it("退格删的是未回显的影子：立即按缩短后的输入重算候选，不等回显", () => {
    const { term, controller } = setup(["docker ps -a", "docker ps -al --latest"]);
    type(controller, [..."doc"]);
    shownGhost(term);
    expect(controller.handleData(accept).kind).toBe("accepted");
    expect(type(controller, ["l"])).toEqual(["l"]);
    expect(shownGhost(term)).toBe(" --latest");
    expect(controller.handleData("\x7f").kind).toBe("passthrough");
    expect(shownGhost(term)).toBe("l --latest");
    expect(lastOption(term).x).toBe(INPUT_COL + cellWidthOf("docker ps -a"));
    expect(controller.handleData("\x7f").kind).toBe("passthrough");
    expect(shownGhost(term)).toBe("a"); // 候选换了，不是恢复旧的
    expect(lastOption(term).x).toBe(INPUT_COL + cellWidthOf("docker ps -"));
  });

  it("行尾退格：当下撤下，回显到且位置核对成立后按缩短后的输入重出", () => {
    const { term, controller, onAccept } = visible();
    expect(controller.handleData("\x7f").kind).toBe("passthrough");
    expect(liveDecorations(term)).toHaveLength(0);
    echo(term, "do");
    controller.handleWriteParsed();
    expect(shownGhost(term)).toBe("cker ps -a");
    expect(controller.handleData(accept).kind).toBe("accepted");
    expect(onAccept).toHaveBeenCalledWith("cker ps -a");
  });

  it("退格后回显到达前补打一字：回显到后按「缩短 + 补字」出灰字", () => {
    const { term, controller } = visible(["docker ps -a", "dokku apps:list"]);
    expect(controller.handleData("\x7f").kind).toBe("passthrough");
    expect(type(controller, ["k"])).toEqual(["k"]);
    expect(liveDecorations(term)).toHaveLength(0);
    echo(term, "do"); // 退格的回显先到
    controller.handleWriteParsed();
    expect(shownGhost(term)).toBe("ku apps:list"); // 按 do + k 检索
    const deco = lastDecoration(term);
    echo(term, "dok"); // 补字的回显后到
    controller.handleWriteParsed();
    expect(lastDecoration(term)).toBe(deco);
  });

  it("退格删到已记输入之外不清态，继续打字照常出灰字", () => {
    const { term, controller } = visible();
    for (let i = 0; i < 4; i++) expect(controller.handleData("\x7f").kind).toBe("passthrough");
    echo(term, "");
    controller.handleWriteParsed();
    expect(liveDecorations(term)).toHaveLength(0);
    type(controller, [..."doc"]);
    echo(term, "doc");
    controller.handleWriteParsed();
    expect(shownGhost(term)).toBe("ker ps -a");
  });

  // --- zsh 改行：用空格字符盖掉旧字，被写上的空格留在光标右边（有内容，xterm 的
  // translateToString(true) 不裁；bash 的 CSI K 清成空单元格，无此形态）。光标右边
  // 只剩空白即行尾：照常出灰字、可采纳；右边有非空白字符照旧行中不出 ---

  it("zsh 退格：回显到齐后光标右边一格是被写上的空格，照常按缩短后的输入重出", () => {
    const { term, controller, onAccept } = visible();
    expect(controller.handleData("\x7f").kind).toBe("passthrough");
    expect(liveDecorations(term)).toHaveLength(0);
    echo(term, "do", 2, 1);
    controller.handleWriteParsed();
    expect(shownGhost(term)).toBe("cker ps -a");
    expect(lastOption(term).x).toBe(INPUT_COL + cellWidthOf("do"));
    expect(controller.handleData(accept).kind).toBe("accepted");
    expect(onAccept).toHaveBeenCalledWith("cker ps -a");
  });

  it("zsh 连续退格后重打：右边留着更长的空格，按下即出、回显到齐按现读重算", () => {
    const { term, controller } = setup(["docker ps -a", "dokku apps:list"]);
    type(controller, [..."doc"]);
    echo(term, "doc");
    controller.handleWriteParsed();
    for (let i = 0; i < 3; i++) expect(controller.handleData("\x7f").kind).toBe("passthrough");
    echo(term, "", 0, 3);
    controller.handleWriteParsed();
    expect(liveDecorations(term)).toHaveLength(0); // 行空：没有建议
    expect(type(controller, ["d"])).toEqual(["d"]);
    expect(shownGhost(term)).toBe("ocker ps -a"); // 影子输入：不等回显
    expect(lastOption(term).x).toBe(INPUT_COL + cellWidthOf("d"));
    echo(term, "d", 1, 2);
    controller.handleWriteParsed();
    expect(shownGhost(term)).toBe("ocker ps -a");
    expect(type(controller, ["o"])).toEqual(["o"]);
    echo(term, "do", 2, 1);
    controller.handleWriteParsed();
    expect(shownGhost(term)).toBe("cker ps -a");
    expect(type(controller, ["k"])).toEqual(["k"]);
    expect(shownGhost(term)).toBe("ku apps:list");
  });

  it("zsh 清行（Ctrl-A、Ctrl-K）：光标右边一串被写上的空格，第一个键回显确认后出灰字，之后的键按下即出", () => {
    const { term, controller, onAccept } = visible();
    for (const key of ["\x01", "\x0b"]) expect(controller.handleData(key).kind).toBe("passthrough");
    echo(term, "", 0, 3);
    controller.handleWriteParsed();
    expect(liveDecorations(term)).toHaveLength(0);
    expect(type(controller, ["d"])).toEqual(["d"]);
    expect(liveDecorations(term)).toHaveLength(0); // 第一个键：回显确认前不出
    echo(term, "d", 1, 2);
    controller.handleWriteParsed();
    expect(shownGhost(term)).toBe("ocker ps -a");
    expect(type(controller, ["o"])).toEqual(["o"]);
    expect(shownGhost(term)).toBe("cker ps -a"); // 之后的键：按下即出
    expect(controller.handleData(accept).kind).toBe("accepted");
    expect(onAccept).toHaveBeenCalledWith("cker ps -a");
  });

  it.each([
    ["doc", "ddoc"],
    ["  doc", "d  doc"],
  ] as const)("zsh 行中：光标右边「%s」有非空白字符，不出灰字、⇧→ 不采纳", (before, after) => {
    const { term, controller, onAccept } = visible();
    expect(controller.handleData("\x01").kind).toBe("passthrough"); // Ctrl-A：光标回输入起点
    echo(term, before, 0);
    controller.handleWriteParsed();
    expect(type(controller, ["d"])).toEqual(["d"]);
    echo(term, after, 1);
    controller.handleWriteParsed();
    expect(liveDecorations(term)).toHaveLength(0);
    expect(controller.handleData(accept).kind).toBe("swallowed");
    expect(onAccept).not.toHaveBeenCalled();
  });

  it("光标右边只有不换行空格（U+00A0）：是占位的内容字符，不算行尾，不出灰字、⇧→ 不采纳", () => {
    const { term, controller, onAccept } = visible();
    expect(controller.handleData("\x01").kind).toBe("passthrough"); // Ctrl-A：光标回输入起点
    const row = (input: string): GhostBufferLine =>
      cellLineView([...("root@h:~$ " + input)].map((ch): [string, number] => [ch, 1]));
    term.setRow(0, row("\u00a0"));
    term.buffer.active.cursorX = INPUT_COL;
    controller.handleWriteParsed();
    expect(type(controller, ["d"])).toEqual(["d"]);
    term.setRow(0, row("d\u00a0"));
    term.buffer.active.cursorX = INPUT_COL + 1;
    controller.handleWriteParsed();
    expect(liveDecorations(term)).toHaveLength(0);
    expect(controller.handleData(accept).kind).toBe("swallowed");
    expect(onAccept).not.toHaveBeenCalled();
  });

  // --- 有效性：行中不出、非命令行不出、失焦撤下、冷启动门控 ---

  it("光标落在行中打字：右侧有内容不出灰字，→ 透传、⇧→ 吞掉", () => {
    const { term, controller, onAccept } = setup();
    echo(term, "ls", 0);
    expect(type(controller, [..."doc"])).toEqual([..."doc"]);
    expect(liveDecorations(term)).toHaveLength(0);
    echo(term, "docls", 3);
    controller.handleWriteParsed();
    expect(liveDecorations(term)).toHaveLength(0);
    expect(controller.handleData("\x1b[C").kind).toBe("passthrough");
    expect(controller.handleData(accept).kind).toBe("swallowed");
    expect(onAccept).not.toHaveBeenCalled();
  });

  it("行首插入（Ctrl-A 后打字）不出灰字：不再出现 cd ..ls", () => {
    const { term, controller, onAccept } = setup(["ls -la"]);
    type(controller, [..."ls"]);
    shownGhost(term);
    expect(controller.handleData("\x01").kind).toBe("passthrough"); // Ctrl-A：光标回行首
    expect(liveDecorations(term)).toHaveLength(0);
    echo(term, "ls", 0);
    controller.handleWriteParsed();
    expect(type(controller, [..."cd"])).toEqual([..."cd"]);
    expect(liveDecorations(term)).toHaveLength(0);
    echo(term, "cdls", 2);
    controller.handleWriteParsed();
    expect(liveDecorations(term)).toHaveLength(0);
    expect(controller.handleData("\x1b[C").kind).toBe("passthrough");
    expect(controller.handleData(accept).kind).toBe("swallowed");
    expect(onAccept).not.toHaveBeenCalled();
  });

  it("透传键之后照旧核对光标右侧：右边有内容不出灰字", () => {
    const { term, controller, onAccept } = visible();
    expect(controller.handleData("\t").kind).toBe("passthrough");
    echo(term, "docker ps -a", 7); // 补全整条，光标停在 docker 之后
    controller.handleWriteParsed();
    expect(type(controller, ["p"])).toEqual(["p"]);
    echo(term, "docker pps -a", 8);
    controller.handleWriteParsed();
    expect(liveDecorations(term)).toHaveLength(0);
    expect(controller.handleData(accept).kind).toBe("swallowed");
    expect(onAccept).not.toHaveBeenCalled();
  });

  it("没见过 A：打字不出灰字，⇧→ 透传", () => {
    const { term, controller, onAccept } = setup();
    controller.reset();
    expect(type(controller, [..."doc"])).toEqual([..."doc"]);
    echo(term, "doc");
    controller.handleWriteParsed();
    expect(term.decorations).toHaveLength(0);
    expect(controller.handleData(accept).kind).toBe("passthrough");
    expect(onAccept).not.toHaveBeenCalled();
  });

  it("命令执行中（running，如 >>> 提示符后打字）不出灰字，⇧→ 透传", () => {
    const { term, controller, onAccept } = setup();
    controller.handleCommandStart();
    controller.handleCommandDone(); // 只有 D、没有 A：仍在 running
    expect(type(controller, [..."doc"])).toEqual([..."doc"]);
    echo(term, "doc");
    controller.handleWriteParsed();
    expect(term.decorations).toHaveLength(0);
    expect(controller.handleData(accept).kind).toBe("passthrough");
    expect(onAccept).not.toHaveBeenCalled();
  });

  it("回车后进入 running（sh 系无 C 标记），下一个 A 恢复出灰字", () => {
    const { term, controller } = visible();
    expect(controller.handleData("\r").kind).toBe("passthrough");
    expect(liveDecorations(term)).toHaveLength(0);
    type(controller, [..."ls"]);
    echo(term, "ls");
    controller.handleWriteParsed();
    expect(liveDecorations(term)).toHaveLength(0);
    echo(term, "");
    controller.handlePromptStart();
    type(controller, [..."ls"]);
    expect(shownGhost(term)).toBe(" -la");
  });

  it("光标换行后不出灰字，⇧→ 吞掉", () => {
    const { term, controller, onAccept } = visible();
    term.buffer.active.cursorY++;
    controller.handleWriteParsed();
    expect(liveDecorations(term)).toHaveLength(0);
    expect(controller.handleData(accept).kind).toBe("swallowed");
    expect(onAccept).not.toHaveBeenCalled();
  });

  it("失焦/切走：只撤下灰字，跟踪保留；回来后继续打字照常出", () => {
    const { term, controller, onAccept, flags } = visible();
    flags.active = false; // 失焦/切页签
    controller.dismiss();
    expect(liveDecorations(term)).toHaveLength(0);
    echo(term, "dock"); // 不在场期间有回显到达：不出灰字
    controller.handleWriteParsed();
    expect(liveDecorations(term)).toHaveLength(0);
    flags.active = true; // 回到本终端
    expect(type(controller, ["e"])).toEqual(["e"]);
    echo(term, "docke");
    controller.handleWriteParsed();
    expect(shownGhost(term)).toBe("r ps -a");
    expect(controller.handleData(accept).kind).toBe("accepted");
    expect(onAccept).toHaveBeenCalledWith("r ps -a");
  });

  it("失焦后 ⇧→ 透传，不采纳", () => {
    const { term, controller, onAccept, flags } = visible();
    flags.active = false; // 失焦/切页签：终端不在位，不在编辑态
    controller.dismiss();
    expect(liveDecorations(term)).toHaveLength(0);
    expect(controller.handleData(accept).kind).toBe("passthrough");
    expect(onAccept).not.toHaveBeenCalled();
  });

  it("滚离底部只是撤下：装饰移除，⇧→ 吞掉", () => {
    const { term, controller, onAccept } = visible();
    controller.dismiss();
    expect(liveDecorations(term)).toHaveLength(0);
    expect(controller.handleData(accept).kind).toBe("swallowed");
    expect(onAccept).not.toHaveBeenCalled();
  });

  it("输入法：组字撤下；上屏的那一次（含单字）按粘贴处理，不当打字", () => {
    const { term, controller, onAccept } = setup();
    type(controller, ["d"]);
    echo(term, "d");
    controller.handleWriteParsed();
    controller.handleCompositionStart();
    expect(liveDecorations(term)).toHaveLength(0);
    echo(term, "d");
    controller.handleWriteParsed();
    expect(liveDecorations(term)).toHaveLength(0); // 组字期间不出
    expect(controller.handleData(accept).kind).toBe("passthrough"); // 组字中：照旧到终端
    expect(onAccept).not.toHaveBeenCalled();
    controller.handleCompositionEnd();
    expect(controller.handleData("o").kind).toBe("passthrough"); // 单字上屏
    echo(term, "do");
    controller.handleWriteParsed();
    expect(liveDecorations(term)).toHaveLength(0);
    expect(type(controller, ["c"])).toEqual(["c"]); // 之后的击键恢复
    echo(term, "doc");
    controller.handleWriteParsed();
    expect(shownGhost(term)).toBe("ker ps -a");
    expect(controller.handleData(accept).kind).toBe("accepted");
    expect(onAccept).toHaveBeenCalledWith("ker ps -a");
  });

  it("冷启动：历史缓存未就绪不出灰字（含内置表），就绪后打字照常出", () => {
    const { term, controller, flags } = setup();
    flags.ready = false;
    expect(type(controller, [..."do"])).toEqual([..."do"]);
    echo(term, "do");
    controller.handleWriteParsed();
    expect(term.decorations).toHaveLength(0);
    flags.ready = true;
    type(controller, ["c"]);
    expect(shownGhost(term)).toBe("ker ps -a"); // 影子：不等回显
  });

  it("禁用、备用缓冲、候选来源变化均不能采纳", () => {
    for (const change of ["disabled", "alternate", "source"] as const) {
      const { term, controller, onAccept, flags, host } = visible();
      if (change === "alternate") term.buffer.active.type = "alternate";
      if (change === "disabled") flags.enabled = false;
      if (change === "source") host[0] = "docker run";
      // 开关关、备用缓冲：不在编辑态，透传；来源变了仍停在编辑态，落空吞掉
      expect(controller.handleData(accept).kind).toBe(change === "source" ? "swallowed" : "passthrough");
      expect(onAccept).not.toHaveBeenCalled();
    }
  });

  it("没有匹配或开关关闭时不渲染", () => {
    for (const enabled of [false, true]) {
      const { term, controller, flags } = setup();
      flags.enabled = enabled;
      const input = enabled ? "zz" : "doc";
      expect(type(controller, [...input])).toEqual([...input]);
      echo(term, input);
      controller.handleWriteParsed();
      expect(term.decorations).toHaveLength(0);
    }
  });

  it("CJK 提示符后的装饰位置按列计算", () => {
    const prompt = "用户@主机:~$ ";
    const { term, controller } = setup(["docker ps -a"], prompt);
    type(controller, [..."doc"]);
    term.setRow(0, cellLineView([...(prompt + "doc")].map((ch) => [ch, cellWidthOf(ch)])));
    term.buffer.active.cursorX += 3;
    controller.handleWriteParsed();
    expect(lastOption(term).x).toBe(16);
    expect(lastOption(term).width).toBe(cellWidthOf("ker ps -a"));
  });

  it.each(["reset", "dispose"] as const)("%s：撤下灰字并清态，新的 A 到达后恢复", (method) => {
    const { term, controller } = visible();
    controller[method]();
    expect(liveDecorations(term)).toHaveLength(0);
    echo(term, "");
    type(controller, [..."doc"]);
    echo(term, "doc");
    controller.handleWriteParsed();
    expect(liveDecorations(term)).toHaveLength(0);
    echo(term, "");
    controller.handlePromptStart();
    type(controller, [..."doc"]);
    expect(shownGhost(term)).toBe("ker ps -a");
  });

  it("宽度工具：CJK 计 2 列、按列截断", () => {
    expect(cellWidthOf("中a")).toBe(3);
    expect(clipToCells("ab中", 3)).toBe("ab");
    expect(clipToCells("ab中", 5)).toBe("ab中");
  });

  it("lineTextUpToColumn：宽字符行按列取前缀", () => {
    const view = cellLineView([
      ["中", 2],
      ["d", 1],
      ["o", 1],
    ]);
    expect(lineTextUpToColumn(view, 2)).toBe("中"); // 列 2 = 「中」之后
    expect(lineTextUpToColumn(view, 4)).toBe("中do");
    expect(lineTextUpToColumn(view, 3)).toBe("中d");
    expect(lineTextUpToColumn(view, 0)).toBe("");
  });

  it("I-1 宽字符间隙单元（width=0）不产出幽灵空格", () => {
    // xterm 真实形态：宽字符占 2 列，右半格是 width=0 的空单元
    const view = cellLineView([
      ["中", 2],
      ["", 0],
      ["a", 1],
    ]);
    expect(lineTextUpToColumn(view, 3)).toBe("中a"); // 非 "中 a"（幽灵空格会让 stripPromptPrefix 失配）
    expect(lineTextUpToColumn(view, 2)).toBe("中");
    // 组合字符单元（width=0、有 chars）：并入前一格，不重复追加
    const combining = cellLineView([
      ["e", 1],
      ["\u0301", 0],
      ["x", 1],
    ]);
    expect(lineTextUpToColumn(combining, 2)).toBe("ex");
  });

  it("M-3 内置表不收危险前缀（rm -rf）", () => {
    expect(BUILTIN_COMMANDS).not.toContain("rm -rf");
    expect(BUILTIN_COMMANDS).not.toContain("sudo");
    // 历史面照常：用户真跑过的 rm -rf 仍由 host 历史命中（引擎不特判）
    expect(suffixOf("rm -rf /tmp/x", ["rm -rf /tmp/x && echo done"])).toBe(
      " && echo done",
    );
  });
});
