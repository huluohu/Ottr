import { afterEach, describe, expect, it, vi } from "vitest";
import {
  echoAiExecResult,
  echoAiExecStart,
  formatAiExecResult,
  formatAiExecStart,
  registerTerminalEcho,
  stripTerminalEscapes,
  unregisterTerminalEcho,
} from "./terminalEcho";

afterEach(() => {
  unregisterTerminalEcho("sess-a");
  unregisterTerminalEcho("sess-b");
});

describe("terminalEcho（2A：AI 命令同步回显到绑定终端）", () => {
  it("定向投递：只回显到注册的绑定会话，不串到其他终端", () => {
    const sinkA = vi.fn();
    const sinkB = vi.fn();
    registerTerminalEcho("sess-a", sinkA);
    registerTerminalEcho("sess-b", sinkB);

    expect(echoAiExecStart("sess-a", "uptime")).toBe(true);
    expect(sinkA).toHaveBeenCalledTimes(1);
    expect(sinkA.mock.calls[0][0]).toContain("[AI]");
    expect(sinkA.mock.calls[0][0]).toContain("$ uptime");
    expect(sinkB).not.toHaveBeenCalled();

    unregisterTerminalEcho("sess-a");
    expect(echoAiExecStart("sess-a", "uptime")).toBe(false);
  });

  it("剥除远端输出中的 OSC 133 / CSI / 切备用屏控制序列，防止误触发诊断或串屏", () => {
    const raw = "\x1b]133;D;1\x07\x1b[?1049h\x1b[31mhello\x1b[0m\nworld\x07";
    expect(stripTerminalEscapes(raw)).toBe("hello\nworld");

    const start = formatAiExecStart("echo \x1b]133;C\x07hi");
    expect(start).toContain("$ echo hi");
    expect(start).not.toContain("133;C");

    const res = formatAiExecResult({
      exitCode: 0,
      stdout: "ok\x1b]133;D;1\x07\nline2",
    });
    expect(res).toContain("ok\r\nline2\r\n");
    expect(res).not.toContain("133;D;1");
  });

  it("格式化正常退出、非零退出、stderr、超时与报错", () => {
    const ok = formatAiExecResult({ exitCode: 0, stdout: "Linux\n" });
    expect(ok).toContain("Linux\r\n");
    expect(ok).toContain("[AI] exit 0");

    const fail = formatAiExecResult({ exitCode: 2, stderr: "permission denied" });
    expect(fail).toContain("permission denied\r\n");
    expect(fail).toContain("[AI] exit 2");

    const timedOut = formatAiExecResult({ exitCode: null, timedOut: true });
    expect(timedOut).toContain("[AI] timed out");

    const errored = formatAiExecResult({ exitCode: null, error: "scope revoked" });
    expect(errored).toContain("[AI] error: scope revoked");
  });

  it("echoAiExecResult 正确投递格式化结果", () => {
    const sink = vi.fn();
    registerTerminalEcho("sess-a", sink);
    expect(echoAiExecResult("sess-a", { exitCode: 0, stdout: "OTTR_OK" })).toBe(true);
    expect(sink.mock.calls[0][0]).toContain("OTTR_OK");
    expect(sink.mock.calls[0][0]).toContain("[AI] exit 0");
  });
});
