// 编辑状态机用例：三态流转、锚点在首事件记、清锚与封印分开。
import { describe, expect, it } from "vitest";
import { PromptState } from "./promptState";

describe("PromptState：编辑状态机", () => {
  it("初始 unknown：没见过集成标记，输入事件不记锚", () => {
    const s = new PromptState();
    s.onFirstInput({ row: 3, col: 10 });
    expect(s.phase).toBe("unknown");
    expect(s.anchor).toBeNull();
  });

  it("A → atPrompt；锚点在第一个输入事件记，A 时刻不记，之后不再移动", () => {
    const s = new PromptState();
    s.onPromptStart();
    expect(s.phase).toBe("atPrompt");
    expect(s.anchor).toBeNull(); // A 到达时提示符还没画完
    s.onFirstInput({ row: 3, col: 10 });
    s.onFirstInput({ row: 5, col: 2 }); // 后续输入事件不改锚
    expect(s.anchor).toEqual({ row: 3, col: 10 });
  });

  it("C → running；D 仍在 running；其间不记锚；下一个 A 回到 atPrompt 且锚点清空", () => {
    const s = new PromptState();
    s.onPromptStart();
    s.onCommandStart();
    expect(s.phase).toBe("running");
    s.onFirstInput({ row: 1, col: 5 }); // 命令执行期间的输入事件不记
    expect(s.anchor).toBeNull();
    s.onCommandDone();
    expect(s.phase).toBe("running");
    s.onPromptStart();
    expect(s.phase).toBe("atPrompt");
    expect(s.anchor).toBeNull();
  });

  it("atPrompt 下 Enter → running（sh 系只发 D+A，C 由按键补）；下一个 A 恢复", () => {
    const s = new PromptState();
    s.onPromptStart();
    s.onEnter();
    expect(s.phase).toBe("running");
    s.onCommandDone();
    expect(s.phase).toBe("running");
    s.onPromptStart();
    expect(s.phase).toBe("atPrompt");
  });

  it("非 atPrompt 下 Enter 不改状态", () => {
    const s = new PromptState();
    s.onEnter();
    expect(s.phase).toBe("unknown");
    s.onPromptStart();
    s.onCommandStart();
    s.onEnter();
    expect(s.phase).toBe("running");
  });

  it("行非空的 Ctrl-C / Ctrl-L / 尺寸变化：清锚并封印到下一个 A", () => {
    const s = new PromptState();
    s.onPromptStart();
    s.onFirstInput({ row: 0, col: 10 });
    s.onBreakLine(true);
    expect(s.phase).toBe("atPrompt");
    expect(s.anchor).toBeNull();
    s.onFirstInput({ row: 1, col: 4 }); // 封印中：不记
    expect(s.anchor).toBeNull();
    s.onBreakLine(false); // 封印期间再清也不解封
    s.onFirstInput({ row: 1, col: 4 });
    expect(s.anchor).toBeNull();
    s.onPromptStart();
    s.onFirstInput({ row: 1, col: 4 });
    expect(s.anchor).toEqual({ row: 1, col: 4 });
  });

  it("行空的 Ctrl-C / Ctrl-L / 尺寸变化：只清锚不封，下一个输入事件重新记", () => {
    const s = new PromptState();
    s.onPromptStart();
    s.onFirstInput({ row: 0, col: 10 });
    s.onBreakLine(false);
    expect(s.phase).toBe("atPrompt");
    expect(s.anchor).toBeNull();
    s.onFirstInput({ row: 1, col: 4 });
    expect(s.anchor).toEqual({ row: 1, col: 4 });
  });

  it("reconnectReset：全部归 unknown，直到下一个 A", () => {
    const s = new PromptState();
    s.onPromptStart();
    s.onFirstInput({ row: 0, col: 10 });
    s.reconnectReset();
    expect(s.phase).toBe("unknown");
    expect(s.anchor).toBeNull();
    s.onFirstInput({ row: 0, col: 10 });
    expect(s.anchor).toBeNull();
    s.onPromptStart();
    s.onFirstInput({ row: 2, col: 7 });
    expect(s.anchor).toEqual({ row: 2, col: 7 });
  });
});
