// 智能补全测试（Phase 2 Task 8，B8）：纯引擎 TDD（前缀/两段回退/排序/去重/
// 空输入/超长行/多行候选剔除）+ GhostController 组件语义（decoration 创建/
// 清除、Shift+→ 采纳、Esc 忽略、命令执行清除、回显对账、自转发键后待重读、
// 挂起不清态）+
// **PTY 流纯净性**（ghost 显示期间透传字节与无 ghost 逐字节一致——核心回归）。
import { describe, expect, it, vi } from "vitest";
import {
  BUILTIN_COMMANDS,
  GhostController,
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
// GhostController（造假件）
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

/** 单元格行视图：cells 为逐格 [chars, width] 序列（宽字符一格计 2 列）。 */
function cellLineView(cells: Array<[string, number]>): GhostBufferLine {
  return {
    translateToString(trimRight: boolean): string {
      let text = cells.map(([c]) => c).join("");
      if (trimRight) text = text.replace(/\s+$/, "");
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

/** 逐键驱动控制器，收集透传字节（返回 false 的 onData 原文）。 */
function type(controller: GhostController, keys: string[]): string[] {
  const forwarded: string[] = [];
  for (const k of keys) {
    if (!controller.handleData(k)) forwarded.push(k);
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

/** 唯一活着的装饰经渲染回调后展示的灰字（无活装饰 → 断言失败）。 */
function shownGhost(term: ReturnType<typeof fakeTerm>): string {
  const [live] = liveDecorations(term);
  expect(live).toBeTruthy();
  live.fireRender();
  return live.element!.textContent ?? "";
}

describe("GhostController：渲染与按键语义", () => {
  function setup(host: string[] = ["docker ps -a"], enabled = true) {
    const term = fakeTerm({ rows: ["root@h:~$ "], cursorX: 10, cols: 80 });
    const onAccept = vi.fn();
    const controller = new GhostController(term, {
      sources: () => SRC(host, []),
      enabled: () => enabled,
      onAccept,
    });
    controller.promptStart();
    return { term, controller, onAccept, host, setEnabled: (on: boolean) => { enabled = on; } };
  }

  function echo(term: ReturnType<typeof fakeTerm>, input: string, cursor = input.length) {
    term.setRow(0, cellLineView([...("root@h:~$ " + input)].map(ch => [ch, 1])));
    term.buffer.active.cursorX = 10 + cursor;
  }

  const accept = "\x1b[1;2C";

  function visible(host: string[] = ["docker ps -a"]) {
    const state = setup(host);
    const { controller, term } = state;
    type(controller, [..."doc"]);
    echo(term, "doc");
    controller.refresh();
    expect(liveDecorations(term)).toHaveLength(1);
    lastDecoration(term).fireRender();
    return state;
  }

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
    expect(controller.handleData(key)).toBe(false);
    expect(onAccept).not.toHaveBeenCalled();
    expect(liveDecorations(term)).toHaveLength(0);
  });

  it("只有 Shift+→ 采纳一次，写入内容与灰字一致", () => {
    const { term, controller, onAccept } = visible();
    const el = lastDecoration(term).element!;
    expect(el.textContent).toBe("ker ps -a");
    expect(el.style.whiteSpace).toBe("pre");
    expect(el.style.pointerEvents).toBe("none");
    expect(el.classList.contains("ottr-ghost")).toBe(true);
    expect(el.classList.contains("xterm-decoration")).toBe(true);
    expect(controller.handleData(accept)).toBe(true);
    expect(controller.handleData(accept)).toBe(false);
    expect(onAccept).toHaveBeenCalledTimes(1);
    expect(onAccept).toHaveBeenCalledWith("ker ps -a");
    expect(liveDecorations(term)).toHaveLength(0);
  });

  // 采纳不清态：采纳文本并入已记输入、锚点保留。回显到达前缓冲比已记输入短，
  // 现有对账自然不出灰字、不能采纳；回显到齐对账通过，按整行出新建议。
  it("采纳后回显到达，按整行出新建议", () => {
    const { term, controller, onAccept } = visible([
      "docker ps -a",
      "docker ps -a --filter status=exited",
    ]);
    expect(controller.handleData(accept)).toBe(true);
    expect(onAccept).toHaveBeenCalledWith("ker ps -a");
    expect(liveDecorations(term)).toHaveLength(0); // 只撤灰字，跟踪保留
    echo(term, "docker ps -a");
    controller.refresh();
    expect(shownGhost(term)).toBe(" --filter status=exited");
  });

  it("采纳后回显到达前再按 Shift+→：原样透传，不二次写入", () => {
    const { controller, onAccept } = visible();
    expect(controller.handleData(accept)).toBe(true);
    expect(controller.handleData(accept)).toBe(false);
    expect(onAccept).toHaveBeenCalledTimes(1);
  });

  it("采纳后回显到达前继续打字，回显后照常出建议", () => {
    const { term, controller, onAccept } = visible(["docker ps -a", "docker ps -al --latest"]);
    expect(controller.handleData(accept)).toBe(true);
    controller.refresh();
    expect(liveDecorations(term)).toHaveLength(0); // 回显未到：不出灰字
    expect(type(controller, ["l"])).toEqual(["l"]);
    echo(term, "docker ps -al"); // 采纳的后缀与补打的字符一并回显
    controller.refresh();
    expect(shownGhost(term)).toBe(" --latest");
    expect(controller.handleData(accept)).toBe(true);
    expect(onAccept).toHaveBeenLastCalledWith(" --latest");
  });

  it.each(["\t", "\r", "\x1b", "\x1b[1;5C", "\x1b[1;3C", "\x01", "\x1b[A", "paste"])(
    "%j 透传，撤下候选且旧回显不令其复活", (key) => {
      const { term, controller, onAccept } = visible();
      expect(controller.handleData(key)).toBe(false);
      controller.refresh();
      expect(liveDecorations(term)).toHaveLength(0);
      expect(controller.handleData(accept)).toBe(false);
      expect(onAccept).not.toHaveBeenCalled();
    },
  );

  it("Esc 透传到 shell 后，下一次击键恢复建议", () => {
    const { term, controller, onAccept } = visible();
    expect(controller.handleData("\x1b")).toBe(false);
    expect(liveDecorations(term)).toHaveLength(0);
    controller.refresh();
    expect(liveDecorations(term)).toHaveLength(0); // 旧回显不令其复活
    expect(type(controller, ["k"])).toEqual(["k"]);
    echo(term, "dock");
    controller.refresh();
    expect(shownGhost(term)).toBe("er ps -a");
    expect(controller.handleData(accept)).toBe(true);
    expect(onAccept).toHaveBeenCalledWith("er ps -a");
  });

  // 自转发键（Tab、粘贴、方向键、Home/End、Ctrl-A…）改了输入行而无法逐键追踪：
  // 保留锚点、清已记输入、标记待重读；下一个可打印键把锚点列到光标的现读
  // 文本加此键当作输入。标记未清之前不出灰字。
  it.each([
    ["Tab 补全", ["\t"], "docker ", "p", "s -a"],
    ["粘贴", ["cker"], "docker", " ", "ps -a"],
    ["Home 再 End", ["\x1b[H", "\x1b[F"], "doc", "k", "er ps -a"],
    ["Ctrl-A 再 Ctrl-E", ["\x01", "\x05"], "doc", "k", "er ps -a"],
    ["历史召回再退回", ["\x1b[A", "\x1b[B"], "doc", "k", "er ps -a"],
    ["Ctrl-W 删词", ["\x17"], "", "d", "ocker ps -a"],
  ] as const)("%s 之后继续打字出灰字", (_, keys, line, key, ghost) => {
    const { term, controller, onAccept } = visible(); // 已输入 doc
    for (const forwarded of keys) expect(controller.handleData(forwarded)).toBe(false);
    echo(term, line);
    controller.refresh();
    expect(liveDecorations(term)).toHaveLength(0); // 待重读：标记未清不出灰字
    expect(type(controller, [key])).toEqual([key]);
    echo(term, line + key);
    controller.refresh();
    expect(shownGhost(term)).toBe(ghost);
    expect(controller.handleData(accept)).toBe(true);
    expect(onAccept).toHaveBeenCalledWith(ghost);
  });

  it.each([
    ["粘贴", ["do"], "do", "c", "ker ps -a"],
    ["Home", ["\x1b[H"], "", "d", "ocker ps -a"],
  ] as const)("提示符后第一个键是%s：下一个可打印键从整行开始跟踪", (_, keys, line, key, ghost) => {
    const { term, controller, onAccept } = setup();
    for (const forwarded of keys) expect(controller.handleData(forwarded)).toBe(false);
    echo(term, line);
    controller.refresh();
    expect(term.decorations).toHaveLength(0); // 没有可打印键不出灰字
    expect(type(controller, [key])).toEqual([key]);
    echo(term, line + key);
    controller.refresh();
    expect(shownGhost(term)).toBe(ghost);
    expect(controller.handleData(accept)).toBe(true);
    expect(onAccept).toHaveBeenCalledWith(ghost);
  });

  it.each([
    ["回车", "\r"],
    ["Ctrl-C", "\x03"],
    ["Ctrl-L", "\x0c"],
    ["带换行的粘贴", "ps\n-a"],
  ] as const)("%s 透传后清态，等下一个提示符", (_, key) => {
    const { term, controller, onAccept } = visible();
    expect(controller.handleData(key)).toBe(false);
    expect(type(controller, ["k"])).toEqual(["k"]);
    echo(term, "dock");
    controller.refresh();
    expect(term.decorations).toHaveLength(1);
    expect(controller.handleData(accept)).toBe(false);
    expect(onAccept).not.toHaveBeenCalled();
  });

  it.each([
    ["光标换到下一行", (term: ReturnType<typeof fakeTerm>) => { term.buffer.active.cursorY++; }],
    ["锚点左侧文本被改写", (term: ReturnType<typeof fakeTerm>) =>
      term.setRow(0, cellLineView([..."root@h:~   doc"].map((ch) => [ch, 1])))],
  ] as const)("透传键后%s：待重读作废，清态等下一个提示符", (_, derange) => {
    const { term, controller } = visible();
    expect(controller.handleData("\t")).toBe(false);
    derange(term);
    expect(type(controller, ["k"])).toEqual(["k"]);
    controller.refresh();
    expect(term.decorations).toHaveLength(1);
  });

  it("透传键之后照旧核对光标右侧：右边有内容不出灰字", () => {
    const { term, controller, onAccept } = visible();
    expect(controller.handleData("\t")).toBe(false);
    echo(term, "docker ps -a", 7); // 补全整条，光标停在 docker 之后
    controller.refresh();
    expect(type(controller, ["p"])).toEqual(["p"]);
    echo(term, "docker pps -a", 8);
    controller.refresh();
    expect(term.decorations).toHaveLength(1);
    expect(controller.handleData(accept)).toBe(false);
    expect(onAccept).not.toHaveBeenCalled();
  });

  it("尺寸变化、滚动触发的失效仍清态，等下一个提示符", () => {
    const { term, controller, onAccept } = visible();
    controller.invalidateInput();
    expect(type(controller, ["k"])).toEqual(["k"]);
    echo(term, "dock");
    controller.refresh();
    expect(term.decorations).toHaveLength(1);
    expect(controller.handleData(accept)).toBe(false);
    expect(onAccept).not.toHaveBeenCalled();
  });

  it("失焦再聚焦后继续打字出灰字", () => {
    const { term, controller, onAccept, setEnabled } = visible();
    setEnabled(false); // 失焦：enabled() = false
    controller.refresh(); // 失焦期间回显到达：不出灰字，状态保留
    expect(liveDecorations(term)).toHaveLength(0);
    setEnabled(true); // 重新聚焦
    expect(type(controller, ["k"])).toEqual(["k"]);
    echo(term, "dock");
    controller.refresh();
    expect(shownGhost(term)).toBe("er ps -a");
    expect(controller.handleData(accept)).toBe(true);
    expect(onAccept).toHaveBeenCalledWith("er ps -a");
  });

  it("输入法上屏后继续跟踪，下一次击键出灰字", () => {
    const { term, controller, onAccept } = setup();
    type(controller, ["d"]);
    echo(term, "d");
    controller.refresh();
    expect(controller.handleData("o")).toBe(false); // 单字上屏：与击键一样记账
    echo(term, "do");
    controller.refresh();
    expect(shownGhost(term)).toBe("cker ps -a");
    expect(controller.handleData("ck")).toBe(false); // 整串上屏：多字符一次到达
    echo(term, "dock");
    controller.refresh();
    expect(liveDecorations(term)).toHaveLength(0); // 待重读：不出灰字
    expect(type(controller, ["e"])).toEqual(["e"]);
    echo(term, "docke");
    controller.refresh();
    expect(shownGhost(term)).toBe("r ps -a");
    expect(controller.handleData(accept)).toBe(true);
    expect(onAccept).toHaveBeenCalledWith("r ps -a");
  });

  it("退格删到已记输入之外不清态，继续打字照常出灰字", () => {
    const { term, controller } = visible();
    for (let i = 0; i < 4; i++) expect(controller.handleData("\x7f")).toBe(false);
    echo(term, "");
    controller.refresh();
    expect(liveDecorations(term)).toHaveLength(0);
    type(controller, [..."doc"]);
    echo(term, "doc");
    controller.refresh();
    expect(shownGhost(term)).toBe("ker ps -a");
  });

  it("无 A 或命令已执行时不提示，新的 A 恢复", () => {
    const { term, controller } = setup();
    controller.reset();
    for (const key of ["", "\r"]) {
      if (key) {
        controller.promptStart();
        controller.handleData(key);
      }
      expect(type(controller, [..."doc"])).toEqual([..."doc"]);
      echo(term, "doc");
      controller.refresh();
      expect(liveDecorations(term)).toHaveLength(0);
      echo(term, "");
    }
    controller.promptStart();
    type(controller, [..."doc"]);
    echo(term, "doc");
    controller.refresh();
    expect(liveDecorations(term)).toHaveLength(1);
  });

  it("部分回显等待，完整回显后只建一个装饰，未绘制不可采纳", () => {
    const { term, controller } = setup();
    type(controller, [..."doc"]);
    echo(term, "do");
    controller.refresh();
    expect(term.decorations).toHaveLength(0);
    echo(term, "doc");
    controller.refresh();
    controller.refresh();
    expect(term.decorations).toHaveLength(1);
    expect(controller.handleData(accept)).toBe(false);
  });

  it("退格后等待新的回显再采纳", () => {
    const { term, controller, onAccept } = visible();
    expect(controller.handleData("\x7f")).toBe(false);
    echo(term, "do");
    controller.refresh();
    lastDecoration(term).fireRender();
    expect(controller.handleData(accept)).toBe(true);
    expect(onAccept).toHaveBeenCalledWith("cker ps -a");
  });

  it("外部改写经 refresh 撤下，恢复原文也不复活", () => {
    const { term, controller } = visible();
    echo(term, "dog");
    controller.refresh();
    echo(term, "doc");
    controller.refresh();
    expect(liveDecorations(term)).toHaveLength(0);
  });

  it("行中开始输入不出灰字", () => {
    const { term, controller } = setup();
    echo(term, "ls", 0);
    type(controller, [..."doc"]);
    echo(term, "docls", 3);
    controller.refresh();
    expect(term.decorations).toHaveLength(0);
    expect(controller.handleData(accept)).toBe(false);
  });

  it("光标换行使装饰失效", () => {
    const { term, controller } = visible();
    term.buffer.active.cursorY++;
    controller.refresh();
    expect(liveDecorations(term)).toHaveLength(0);
    expect(controller.handleData(accept)).toBe(false);
  });

  it("禁用、备用缓冲、候选来源变化均不能采纳", () => {
    for (const change of ["disabled", "alternate", "source"]) {
        const { term, controller, onAccept, setEnabled, host } = visible();
      if (change === "alternate") term.buffer.active.type = "alternate";
      if (change === "disabled") setEnabled(false);
      if (change === "source") host[0] = "docker run";
      expect(controller.handleData(accept)).toBe(false);
      expect(onAccept).not.toHaveBeenCalled();
    }
  });

  it("没有匹配或开关关闭时不渲染", () => {
    for (const enabled of [false, true]) {
      const { term, controller } = setup(undefined, enabled);
      const input = enabled ? "zz" : "doc";
      expect(type(controller, [...input])).toEqual([...input]);
      echo(term, input);
      controller.refresh();
      expect(term.decorations).toHaveLength(0);
    }
  });

  it("CJK 提示符后的装饰位置按列计算", () => {
    const prompt = "用户@主机:~$ ";
    const term = fakeTerm({ rows: [prompt], cursorX: cellWidthOf(prompt), cols: 80 });
    const controller = new GhostController(term, {
      sources: () => SRC(["docker ps -a"], []),
      enabled: () => true,
      onAccept: vi.fn(),
    });
    controller.promptStart();
    type(controller, [..."doc"]);
    term.setRow(0, cellLineView([...(prompt + "doc")].map(ch => [ch, cellWidthOf(ch)])));
    term.buffer.active.cursorX += 3;
    controller.refresh();
    expect(term.decorationOptions[0].x).toBe(16);
    expect(term.decorationOptions[0].width).toBe(cellWidthOf("ker ps -a"));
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
