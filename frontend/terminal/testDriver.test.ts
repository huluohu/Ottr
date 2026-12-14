// 场景驱动合成按键用例（包 A）：对真 xterm 实例的 textarea 派发
// keydown（+ 按需 keypress），断言 onData 收到的字符与真人一致——
// 覆盖 keydown 留给 keypress 的空格与大写字母（xterm 6.0.0
// Keyboard.ts:357-360、CoreBrowserTerminal.ts:1070-1175）。
// jsdom 下 xterm.open() 可能失败（Terminal.tsx 同款容错）：失败时 textarea
// 缺席，用例退化为「open 失败也不炸」，真机最小场景兜底覆盖。
import { describe, expect, it, vi } from "vitest";
import { Terminal as XTerm } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { synthKey, INPUT_TRACE_DRIVER_MARKER, parseScenario, waitForTraceEvent } from "./testDriver";
import { InputTrace, type InputTraceTerm } from "./inputTrace";

/** 埋点消费的终端最小结构面假件（同 inputTrace.test.ts）：waitForTraceEvent
 * 只用 onEvent 事件流与 export 快照，不碰缓冲。 */
function newTrace(): InputTrace {
  const term: InputTraceTerm = {
    cols: 80,
    rows: 24,
    textarea: null,
    buffer: {
      active: {
        baseY: 0,
        cursorY: 0,
        cursorX: 0,
        length: 1,
        getLine: () => ({ translateToString: () => "$ " }),
      },
    },
    onRender: () => ({ dispose() {} }),
    onWriteParsed: () => ({ dispose() {} }),
  };
  return InputTrace.attach({
    sessionId: `driver-wait-test-${Math.random().toString(36).slice(2)}`,
    term,
    hostEl: document.createElement("div"),
  });
}

// xterm.open() 在 jsdom 需要 matchMedia（含旧式 addListener/removeListener——
// xterm 的分辨率监听用旧 API）与 ResizeObserver stub；补全后 open 可完整
// 成功，keydown/keypress 全链路可在 jsdom 验证（2026-12-14 实测）。
vi.stubGlobal(
  "matchMedia",
  vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    onchange: null,
    dispatchEvent: () => false,
  })),
);
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

describe("synthKey → 真 xterm onData", () => {
  it("小写字母经 keydown、空格与大写字母经 keypress、Enter 经 keydown", (ctx) => {
    const term = new XTerm({ allowProposedApi: true });
    const host = document.createElement("div");
    document.body.appendChild(host);
    let opened = false;
    try {
      term.open(host);
      opened = true;
    } catch {
      // jsdom open 失败（canvas/DOM 面）：真机最小场景兜底
    }
    try {
      const received: string[] = [];
      term.onData((d) => received.push(d));
      const ta = term.textarea;
      if (!ta) {
        // textarea 只在 open 成功后存在；jsdom 走不到就在真机验。
        // 明确标记跳过（报告里显示 skipped）——不能静默算通过，CI 要能
        // 区分「真验过」和「环境不支持没验成」。
        expect(opened).toBe(false);
        ctx.skip();
      } else {
        synthKey(ta, "a", new Set());
        synthKey(ta, " ", new Set());
        synthKey(ta, "A", new Set(["shift"]));
        synthKey(ta, "Enter", new Set());
        // '-' 的 ASCII 45 = Insert keyCode：码位直给会被 xterm 当 Insert 产出
        // \x1b[2~（真机实测）；标点须走 keypress 的 charCode。
        synthKey(ta, "-", new Set());
        synthKey(ta, ".", new Set());
        expect(received).toEqual(["a", " ", "A", "\r", "-", "."]);
      }
    } finally {
      term.dispose();
      host.remove();
    }
  });

  it("修饰键合成：⇧→ 由 xterm 键盘映射产出 ESC 序列", (ctx) => {
    const term = new XTerm({ allowProposedApi: true });
    const host = document.createElement("div");
    document.body.appendChild(host);
    try {
      term.open(host);
    } catch {
      // 同上：jsdom open 失败不炸
    }
    try {
      const received: string[] = [];
      term.onData((d) => received.push(d));
      const ta = term.textarea;
      if (!ta) ctx.skip(); // 真机兜底：明确标记跳过，不静默算通过
      else {
        synthKey(ta, "ArrowRight", new Set(["shift"]));
        expect(received).toEqual(["\x1b[1;2C"]);
      }
    } finally {
      term.dispose();
      host.remove();
    }
  });
});

describe("场景解析", () => {
  it("未知步骤类型直接报错（驱动只解释声明式步骤）", () => {
    expect(() => parseScenario('{"version":1,"steps":[{"type":"eval","code":"1+1"}]}')).toThrow(
      /未知步骤类型/,
    );
    expect(() => parseScenario('{"version":2,"steps":[]}')).toThrow(/version/);
    expect(() => parseScenario('{"version":1}')).toThrow(/steps/);
  });

  it("步骤缺必填字段或类型不对报错（不能静默成无效步骤）", () => {
    expect(() => parseScenario('{"version":1,"steps":[{"type":"press"}]}')).toThrow(/press.*key/);
    expect(() => parseScenario('{"version":1,"steps":[{"type":"type","text":42}]}')).toThrow(/type.*text/);
    expect(() => parseScenario('{"version":1,"steps":[{"type":"wait"}]}')).toThrow(/wait.*ms/);
    expect(() => parseScenario('{"version":1,"steps":[{"type":"prediction","value":"maybe"}]}')).toThrow(
      /on\/off\/toggle/,
    );
    expect(() => parseScenario('{"version":1,"steps":[{"type":"waitFor","event":"meh"}]}')).toThrow(
      /prompt-start/,
    );
  });

  it("合法场景通过解析", () => {
    const parsed = parseScenario(
      '{"version":1,"target":{"tab":0},"steps":[{"type":"wait","ms":10},{"type":"press","key":"a","mods":["shift"]}]}',
    );
    expect(parsed.steps).toHaveLength(2);
  });
});

describe("场景解析（主机夹具与三步骤）", () => {
  it("openSsh/split/aiInsert 缺必填字段或取值非法报错", () => {
    expect(() => parseScenario('{"version":1,"steps":[{"type":"openSsh"}]}')).toThrow(/openSsh.*host/);
    expect(() => parseScenario('{"version":1,"steps":[{"type":"split","dir":"diagonal"}]}')).toThrow(
      /row\/column/,
    );
    expect(() => parseScenario('{"version":1,"steps":[{"type":"split"}]}')).toThrow(/split.*dir/);
    expect(() => parseScenario('{"version":1,"steps":[{"type":"aiInsert"}]}')).toThrow(/aiInsert.*text/);
  });

  it("合法三步骤场景通过解析", () => {
    const parsed = parseScenario(
      '{"version":1,"hosts":[{"name":"spike","address":"127.0.0.1","port":2222,"username":"driver","credential":{"kind":"password","secret":"pw"}}],"steps":[{"type":"openSsh","host":"spike"},{"type":"aiInsert","text":"git status"},{"type":"split","dir":"row"}]}',
    );
    expect(parsed.hosts).toHaveLength(1);
    expect(parsed.steps).toHaveLength(3);
  });

  it("主机夹具缺字段报错（失败在解析期，不拖到连接时）", () => {
    expect(() => parseScenario('{"version":1,"hosts":[{"address":"h","username":"u"}],"steps":[]}')).toThrow(
      /name/,
    );
    expect(() =>
      parseScenario('{"version":1,"hosts":[{"name":"a","username":"u"}],"steps":[]}'),
    ).toThrow(/address/);
    expect(() =>
      parseScenario('{"version":1,"hosts":[{"name":"a","address":"h"}],"steps":[]}'),
    ).toThrow(/username/);
  });

  it("port 超范围报错（1-65535 整数，不等连接时才失败）", () => {
    expect(() =>
      parseScenario('{"version":1,"hosts":[{"name":"a","address":"h","username":"u","port":0}],"steps":[]}'),
    ).toThrow(/1-65535/);
    expect(() =>
      parseScenario(
        '{"version":1,"hosts":[{"name":"a","address":"h","username":"u","port":65536}],"steps":[]}',
      ),
    ).toThrow(/1-65535/);
    expect(() =>
      parseScenario(
        '{"version":1,"hosts":[{"name":"a","address":"h","username":"u","port":2222.5}],"steps":[]}',
      ),
    ).toThrow(/1-65535/);
  });

  it("凭据密值必须 secret/envVar 二选一，kind 只支持 password", () => {
    expect(() =>
      parseScenario(
        '{"version":1,"hosts":[{"name":"a","address":"h","username":"u","credential":{"kind":"key"}}],"steps":[]}',
      ),
    ).toThrow(/password/);
    expect(() =>
      parseScenario(
        '{"version":1,"hosts":[{"name":"a","address":"h","username":"u","credential":{"kind":"password"}}],"steps":[]}',
      ),
    ).toThrow(/二选一/);
    expect(() =>
      parseScenario(
        '{"version":1,"hosts":[{"name":"a","address":"h","username":"u","credential":{"kind":"password","secret":"pw","envVar":"OTTR_DRIVER_PW"}}],"steps":[]}',
      ),
    ).toThrow(/二选一/);
  });

  it("凭据可省略（建无凭据主机条目）", () => {
    const parsed = parseScenario(
      '{"version":1,"hosts":[{"name":"a","address":"h","username":"u"}],"steps":[]}',
    );
    expect(parsed.hosts).toHaveLength(1);
  });
});

describe("驱动标记", () => {
  it("标记字符串存在且稳定（发布产物检查以它判泄漏）", () => {
    expect(INPUT_TRACE_DRIVER_MARKER).toBe("OTTR-INPUT-TRACE-DRIVER-V1");
  });
});

describe("waitForTraceEvent", () => {
  it("只认 since 之后新发生的一次：since 之前已发生的里程碑不放过（两条命令中间的 waitFor 不空等）", async () => {
    const trace = newTrace();
    trace.notePromptStart(); // 上一条命令的 A1 已发生
    const timeline: string[] = [];
    const waiting = waitForTraceEvent(trace, "prompt-start", 2000, performance.now() + 5).then(() =>
      timeline.push("resolved"),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(timeline).toEqual([]); // since（现在 +5ms）之前的 A1 不算数：还在等
    trace.notePromptStart(); // 新 A1（at > since）：此刻才放行
    await waiting;
    expect(timeline).toEqual(["resolved"]);
    trace.dispose();
  });

  it("type 回车后 shell 响应快于步骤间隙：waitFor 挂上监听前事件已发生也要放行", async () => {
    const trace = newTrace();
    const typeStartedAt = performance.now();
    trace.notePromptStart(); // shell 响应快：A 在 type 期间到达（waitFor 还没开始等）
    // since = type 开始时刻 → 已发生的 A 在 since 之后 → 不空等，立即放行。
    // 基线对比写法在这里会错过（基线读到的是 A 之后的里程碑值，干等到超时）。
    await waitForTraceEvent(trace, "prompt-start", 2000, typeStartedAt);
    trace.dispose();
  });
});
