// 非按键外部写入通知用例：按会话登记、摘除、只通知目标会话。
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  noteExternalInput,
  registerExternalInputListener,
  unregisterExternalInputListener,
} from "./externalInput";

const SESSION = "tab-a";
const OTHER_SESSION = "tab-b";

describe("外部写入通知", () => {
  afterEach(() => {
    unregisterExternalInputListener(SESSION);
    unregisterExternalInputListener(OTHER_SESSION);
  });

  it("登记后 noteExternalInput 调用该会话的监听；没有登记的会话静默", () => {
    const listener = vi.fn();
    registerExternalInputListener(SESSION, listener);
    noteExternalInput(OTHER_SESSION);
    expect(listener).not.toHaveBeenCalled();
    noteExternalInput(SESSION);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("摘除后不再通知；同一会话重复登记以最后一次为准", () => {
    const first = vi.fn();
    const second = vi.fn();
    registerExternalInputListener(SESSION, first);
    registerExternalInputListener(SESSION, second);
    noteExternalInput(SESSION);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    unregisterExternalInputListener(SESSION);
    noteExternalInput(SESSION);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("没有登记任何监听：noteExternalInput 静默", () => {
    expect(() => noteExternalInput(OTHER_SESSION)).not.toThrow();
  });
});
