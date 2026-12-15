// 输入埋点单元用例（包 A）：按键分类、百分位/统计、按键链路时间戳装配
// （T0-T7）、GhostTerm 代理（P2-P5/候选标记/灰字文本）、导出完整性。
// 全部走内存假件与 stub 的 requestAnimationFrame，不碰文件系统。
import { describe, expect, it, vi } from "vitest";
import {
  InputTrace,
  classifyKeyData,
  percentileOf,
  summarizeKeystrokeLatencies,
  type InputTraceTerm,
  type KeystrokeRecord,
} from "./inputTrace";

/** jsdom 环境缺 requestAnimationFrame（pretendToBeVisual 未开）：同步执行
 * 回调代替真实帧边界——埋点逻辑只依赖「rAF 后字段有值」，不依赖帧时序。 */
vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
  cb(performance.now());
  return 0;
});

/** 埋点消费的终端最小结构面假件：可手动触发 onRender/onWriteParsed 回调，
 * 缓冲区预置 count 行文本。 */
function fakeTerm(lines: string[] = ["$ ", "$ git ch"]): InputTraceTerm & {
  fireRender(start: number, end: number): void;
  fireWriteParsed(): void;
} {
  const renderCbs: Array<(r: { start: number; end: number }) => void> = [];
  const parsedCbs: Array<() => void> = [];
  return {
    cols: 80,
    rows: 24,
    buffer: {
      active: {
        baseY: 0,
        cursorY: lines.length - 1,
        cursorX: 7,
        length: lines.length,
        getLine: (y: number) =>
          y >= 0 && y < lines.length
            ? { translateToString: () => lines[y] }
            : undefined,
      },
    },
    textarea: null,
    onRender(cb) {
      renderCbs.push(cb);
      return { dispose() {} };
    },
    onWriteParsed(cb) {
      parsedCbs.push(cb);
      return { dispose() {} };
    },
    fireRender(start, end) {
      for (const cb of renderCbs) cb({ start, end });
    },
    fireWriteParsed() {
      for (const cb of parsedCbs) cb();
    },
  };
}

function newTrace(term?: ReturnType<typeof fakeTerm>): InputTrace {
  return InputTrace.attach({
    sessionId: `trace-test-${Math.random().toString(36).slice(2)}`,
    term: term ?? fakeTerm(),
    hostEl: document.createElement("div"),
  });
}

describe("classifyKeyData", () => {
  it("按 v1.7.27 按键语义分七类 + other 兜底", () => {
    expect(classifyKeyData("a")).toBe("printable");
    expect(classifyKeyData("文")).toBe("printable");
    expect(classifyKeyData("\x7f")).toBe("backspace");
    expect(classifyKeyData("\b")).toBe("backspace");
    expect(classifyKeyData("\t")).toBe("tab");
    expect(classifyKeyData("\r")).toBe("enter");
    expect(classifyKeyData("\x03")).toBe("enter");
    expect(classifyKeyData("\x1b")).toBe("esc");
    expect(classifyKeyData("\x1b[C")).toBe("cursor");
    expect(classifyKeyData("\x1b[A")).toBe("cursor");
    expect(classifyKeyData("\x1b[1;2C")).toBe("cursor");
    // 纯可打印多字符（无括号粘贴）按打字处理——v1.7.27 的 isPrintable
    // 分支正是这样累积 pending 的（方案第 3 节场景 7）
    expect(classifyKeyData("git ch")).toBe("printable");
    expect(classifyKeyData("")).toBe("other");
  });
});

describe("percentileOf", () => {
  it("空样本返回 null，P95 用最近秩法", () => {
    expect(percentileOf([], 0.95)).toBeNull();
    expect(percentileOf([1, 2, 3, 4], 0.95)).toBe(4); // ceil(0.95*4)=4 → 第 4 个
    expect(percentileOf([10, 20, 30], 0.5)).toBe(20); // ceil(0.5*3)=2 → 第 2 个
    expect(percentileOf([5, 1], 0.95)).toBe(5); // 升序后取秩
  });
});

describe("summarizeKeystrokeLatencies", () => {
  it("只统计两端齐全的样本，段差值正确", () => {
    const rec = (over: Partial<KeystrokeRecord>): KeystrokeRecord => ({
      seq: 1,
      key: "a",
      data: "a",
      mods: [],
      category: "printable",
      predictionEnabled: true,
      t0: 0,
      t1: null,
      t2: null,
      t3: null,
      t4: null,
      t5: null,
      t6: null,
      t7: null,
      p1: null,
      p2: null,
      p3: null,
      p4: null,
      p5: null,
      candidate: { appeared: false, cleared: false, accepted: false, suffix: null },
      echo: null,
      ...over,
    });
    const summary = summarizeKeystrokeLatencies([
      rec({ t0: 0, t4: 2, t7: 10, t1: 1, t3: 1.5 }), // forward=2, echo=10, sync=0.5
      rec({ t0: 0, t4: 4 }), // forward=4（无 T7：不进 echoVisible）
      rec({ t0: 0, p2: 5, p3: 7, p4: 12 }), // ghostRender=2, ghostVisible=12
    ]);
    expect(summary.inputForward.n).toBe(2);
    expect(summary.inputForward.p95).toBe(4);
    expect(summary.echoVisible.n).toBe(1);
    expect(summary.echoVisible.median).toBe(10);
    expect(summary.syncPredict.median).toBeCloseTo(0.5);
    expect(summary.ghostRender.p95).toBe(2);
    expect(summary.ghostVisible.median).toBe(12);
  });
});

describe("InputTrace 按键链路", () => {
  it("T0 捕获监听 → T1-T7 依序落位，T7 帧带回显快照", async () => {
    const term = fakeTerm(["$ ", "$ git ch"]);
    const host = document.createElement("div");
    const trace = InputTrace.attach({ sessionId: "trace-chain", term, hostEl: host });
    // 真人按键：keydown 先到容器（capture 监听记 T0），onData 随后
    host.dispatchEvent(
      new KeyboardEvent("keydown", { key: "a", bubbles: true }),
    );
    trace.markOnData("a");
    trace.markAfterDanger();
    trace.markAfterGhost();
    trace.markWrite();
    trace.markServerData();
    term.fireWriteParsed();
    const [k] = trace.keystrokes;
    expect(k.seq).toBe(1);
    expect(k.key).toBe("a");
    expect(k.category).toBe("printable");
    expect(k.t0).toBeLessThanOrEqual(k.t1!);
    expect(k.t1!).toBeLessThanOrEqual(k.t2!);
    expect(k.t2!).toBeLessThanOrEqual(k.t3!);
    expect(k.t3!).toBeLessThanOrEqual(k.t4!);
    expect(k.t4!).toBeLessThanOrEqual(k.t5!);
    expect(k.t5!).toBeLessThanOrEqual(k.t6!);
    expect(k.t6!).toBeLessThanOrEqual(k.t7!);
    expect(k.echo).not.toBeNull();
    expect(k.echo!.lines).toEqual(["$ ", "$ git ch"]); // 快照取最后 5 行，不足取全部
    expect(k.candidate.appeared).toBe(false);
    expect(k.p1).toBeNull(); // P1 选 B：恒空
    trace.dispose();
  });

  it("无 keydown 的数据（粘贴）以当前时刻兜底 T0，键名截断", () => {
    const trace = newTrace();
    trace.markOnData("git checkout main");
    const [k] = trace.keystrokes;
    expect(k.t0).not.toBeNull();
    // 纯可打印多字符按打字分类（与 GhostController.isPrintable 分支一致）
    expect(k.category).toBe("printable");
    expect(k.key).toBe("git checkout main");
    trace.dispose();
  });

  it("T5 只回填到最近一条已发出输入的记录（shell 主动输出不污染按键链路）", () => {
    const trace = newTrace();
    trace.markOnData("a");
    trace.markWrite(); // 键 1 发出输入
    trace.markOnData("b");
    trace.markServerData(); // 到达的回显属于键 1（键 2 还没发出）
    expect(trace.keystrokes[0].t5).not.toBeNull();
    expect(trace.keystrokes[1].t5).toBeNull();
    trace.dispose();
  });

  it("⇧→ 采纳：类别记 accept，候选文本取 handleData 带出的写入文本", () => {
    const term = fakeTerm();
    const trace = InputTrace.attach({ sessionId: "trace-consume", term, hostEl: document.createElement("div") });
    const fake = fakeDecoration();
    const backingTerm = {
      ...term,
      registerMarker: () => ({ line: 0, dispose() {} }),
      registerDecoration: () => fake.deco,
    } as unknown as Parameters<InputTrace["createGhostTermProxy"]>[0];
    const proxy = trace.createGhostTermProxy(backingTerm);
    // 造一个可见灰字：注册回调（GhostController 在这里写文本）并触发一次渲染
    const marker = proxy.registerMarker(0);
    const deco = proxy.registerDecoration({ marker: marker!, x: 10, width: 8 });
    deco!.onRender((el) => {
      el.textContent = "eckout main";
    });
    fake.fire(document.createElement("div"));
    trace.markOnData("c");
    trace.markAfterGhost();
    // 真实链路：采纳先撤下灰字（装饰 dispose 把 activeGhostText 清空），候选文本
    // 写向 PTY 之后才回到 onData 记 T3——候选文本只能取 handleData 带出的那段
    trace.markOnData("\x1b[1;2C");
    deco!.dispose();
    trace.markWrite();
    trace.markGhostConsumed("\x1b[1;2C", { kind: "accepted", text: "eckout main" });
    const k = trace.keystrokes[1];
    expect(k.category).toBe("accept");
    expect(k.candidate.accepted).toBe(true);
    expect(k.candidate.suffix).toBe("eckout main");
    expect(k.t4).not.toBeNull();
    expect(trace.currentGhostText()).toBeNull();
    trace.dispose();
  });

  it("⇧→ 吞掉：类别记 accept，accepted 为 false、无候选文本、T4 为空", () => {
    const trace = newTrace();
    trace.markOnData("\x1b[1;2C");
    trace.markGhostConsumed("\x1b[1;2C", { kind: "swallowed" });
    const [k] = trace.keystrokes;
    expect(k.category).toBe("accept");
    expect(k.candidate.accepted).toBe(false);
    expect(k.candidate.suffix).toBeNull();
    expect(k.t3).not.toBeNull();
    expect(k.t4).toBeNull(); // 没写候选：不进 writeToSession，也就没有回显
    expect(k.t5).toBeNull();
    trace.dispose();
  });
});

/** 可手动触发 onRender 的假装饰（GhostTerm 代理用例与消费用例共用）。 */
function fakeDecoration() {
  const renderCbs: Array<(el: HTMLElement) => void> = [];
  let disposed = 0;
  return {
    deco: {
      onRender(cb: (el: HTMLElement) => void) {
        renderCbs.push(cb);
        return { dispose() {} };
      },
      dispose() {
        disposed += 1;
      },
    },
    fire(el: HTMLElement) {
      for (const cb of renderCbs) cb(el);
    },
    disposedCount: () => disposed,
  };
}

describe("InputTrace GhostTerm 代理", () => {
  it("registerDecoration 记 P2 + appeared + 帧计数；onRender 记 P3 与灰字文本；dispose 后 P5 + cleared", () => {
    const term = fakeTerm();
    const trace = InputTrace.attach({ sessionId: "trace-deco", term, hostEl: document.createElement("div") });
    const registered: Array<{ marker: unknown; x?: number; width?: number }> = [];
    const fake = fakeDecoration();
    const backingTerm = {
      ...term,
      registerMarker: () => ({ line: 0, dispose() {} }),
      registerDecoration: (opts: { marker: unknown; x?: number; width?: number }) => {
        registered.push(opts);
        return fake.deco;
      },
    } as unknown as Parameters<InputTrace["createGhostTermProxy"]>[0];
    const proxy = trace.createGhostTermProxy(backingTerm);
    trace.markOnData("g"); // 键 1：打字出灰字
    const marker = proxy.registerMarker(0);
    const deco = proxy.registerDecoration({ marker: marker!, x: 8, width: 11 });
    expect(deco).not.toBeNull();
    expect(registered).toHaveLength(1);
    const el = document.createElement("div");
    deco!.onRender((e) => {
      e.textContent = "it status";
    });
    fake.fire(el);
    const k1 = trace.keystrokes[0];
    expect(k1.p2).not.toBeNull();
    expect(k1.p3).not.toBeNull();
    expect(k1.p4).not.toBeNull(); // stub rAF 同步执行
    expect(k1.candidate.appeared).toBe(true);
    expect(k1.candidate.cleared).toBe(false);
    expect(trace.currentGhostText()).toBe("it status");
    expect(trace.decorationFrames).toHaveLength(1);
    expect(trace.decorationFrames[0].count).toBe(1);
    // 键 2：Ctrl-C 撤下（GhostController 会 dispose 旧装饰再登记新装饰）
    trace.markOnData("\x03");
    deco!.dispose();
    trace.markAfterGhost(); // 真实链路：handleData 返回后 T3 落定 cleared
    const k2 = trace.keystrokes[1];
    expect(fake.disposedCount()).toBe(1); // dispose 透传给真实装饰
    expect(k2.p5).not.toBeNull();
    expect(k2.candidate.cleared).toBe(true);
    expect(trace.currentGhostText()).toBeNull();
    trace.dispose();
  });

  it("buffer 与 cols 直接透传（GhostController 行为零变化）", () => {
    const term = fakeTerm();
    const trace = InputTrace.attach({ sessionId: "trace-pass", term, hostEl: document.createElement("div") });
    const proxy = trace.createGhostTermProxy(term as unknown as Parameters<InputTrace["createGhostTermProxy"]>[0]);
    expect(proxy.cols).toBe(80);
    expect(proxy.buffer).toBe(term.buffer);
    trace.dispose();
  });
});

describe("InputTrace 里程碑与导出", () => {
  it("A1/C1/D1 记时刻并发事件，导出含全部字段且 P1 恒 null", () => {
    const trace = newTrace(fakeTerm());
    const events: string[] = [];
    trace.onEvent((ev) => events.push(ev));
    trace.noteHistoryReady();
    trace.notePromptStart();
    trace.noteCommandStart();
    trace.noteCommandDone();
    trace.noteError("场景执行失败");
    expect(events).toEqual(["prompt-start", "command-done"]);
    const exp = trace.export();
    expect(exp.version).toBe(1);
    expect(exp.milestones.h1).not.toBeNull();
    expect(exp.milestones.a1).not.toBeNull();
    expect(exp.milestones.c1).not.toBeNull();
    expect(exp.milestones.d1).not.toBeNull();
    expect(exp.errors).toHaveLength(1);
    for (const k of exp.keystrokes) expect(k.p1).toBeNull();
    expect(exp.keystrokes).toHaveLength(0);
    trace.dispose();
  });

  it("dispose 后退出注册表（驱动按会话取不到已卸载的埋点）", () => {
    const trace = newTrace();
    expect(InputTrace.forSession(trace.sessionId)).not.toBeNull();
    trace.dispose();
    expect(InputTrace.forSession(trace.sessionId)).toBeNull();
  });

  it("snapshotTail 取缓冲尾部与光标行列", () => {
    const trace = newTrace(fakeTerm(["$ ls", "$ git ch", "$ docker"]));
    const snap = trace.snapshotTail(2);
    expect(snap.lines).toEqual(["$ git ch", "$ docker"]);
    expect(snap.cursorY).toBe(2);
  });
});
