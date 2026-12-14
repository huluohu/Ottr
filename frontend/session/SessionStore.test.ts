// SessionStore 状态机测试（Task 7 Step 1）：重连退避序列、手动断开不重连、
// 首连失败不自动重连、host key 问询/裁定、会话恢复（不自动连接）、标签持久化。
// invoke/Channel 全量 mock（真后端命令已在 Rust 侧接线，store 测试隔离 IPC）。
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { invoke } from "@tauri-apps/api/core";

const { channelInstances } = vi.hoisted(() => ({
  channelInstances: [] as Array<{ onmessage: ((m: unknown) => void) | null }>,
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  Channel: class {
    onmessage: ((m: unknown) => void) | null = null;
    constructor() {
      channelInstances.push(this);
    }
  },
}));

import {
  DEFAULT_MAX_RECONNECT_ATTEMPTS,
  OPEN_TABS_KEY,
  reconnectDelayMs,
  registerSink,
  resizeSession,
  setSessionEndHook,
  setSessionLifecycleHook,
  toBytes,
  unregisterSink,
  useSessionStore,
  type Session,
  type SessionEndInfo,
  type SessionLifecycleEvent,
} from "./SessionStore";
import {
  captureAiTarget,
  currentEpoch,
  isAiTargetLive,
  resolveFocusedTerminal,
} from "./aiTarget";
import { leaves, MAX_PANES } from "../terminal/split";
import { registerExternalInputListener, unregisterExternalInputListener } from "../terminal/externalInput";
import { useToastStore } from "../ui/toastStore";
import type { Host } from "../vault/api";

const mockedInvoke = invoke as unknown as Mock;

const hostA: Host = {
  id: 1,
  name: "web-01",
  group_id: null,
  tags: [],
  address: "10.0.0.1",
  port: 22,
  username: "deploy",
  protocol: "ssh",
  credential_id: 7,
  jump_chain_id: null,
  encoding_override: null,
  theme_override: null,
  monitor_enabled: false,
  is_production: false,
  notes: null,
  created_at: 1,
  updated_at: 1,
};
const hostB: Host = { ...hostA, id: 2, name: "db-01", address: "10.0.0.2", credential_id: 8 };
const hostC: Host = { ...hostA, id: 3, name: "cache-01", address: "10.0.0.3", credential_id: 9 };
const hostChain: Host = {
  ...hostA,
  id: 4,
  name: "via-chain",
  jump_chain_id: 7,
  credential_id: 10,
};

function resetStore() {
  useSessionStore.setState({
    sessions: [],
    activeId: null,
    hostKeyAsk: null,
    hostKeyAskQueue: [],
    promptAsk: null,
    promptAskQueue: [],
    settings: { maxReconnectAttempts: DEFAULT_MAX_RECONNECT_ATTEMPTS },
    trees: {},
    activePane: {},
    searchSessionId: null,
  });
  localStorage.clear();
}

/** 拿到 store 里最后一个 connect 触发的 attach 参数（断言 hostId 传递）。 */
function attachCalls(): Array<[string, Record<string, unknown>]> {
  return (mockedInvoke.mock.calls as Array<[string, Record<string, unknown>]>).filter(
    ([cmd]) => cmd === "attach_host_session",
  );
}

/** 手动把会话推到 connected（模拟一次成功 attach 后的状态，避免异步驱动）。 */
function markConnected(id: string, rustId: string): void {
  useSessionStore.setState((st) => ({
    sessions: st.sessions.map((s) =>
      s.id === id ? { ...s, status: "connected", rustId, attempt: 0 } : s,
    ),
  }));
}

beforeEach(() => {
  mockedInvoke.mockReset();
  vi.useFakeTimers();
  resetStore();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("reconnectDelayMs（简报：1/2/4/8/16/30s 封顶）", () => {
  it("指数退避且 30s 封顶", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 10].map(reconnectDelayMs)).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000,
    ]);
  });
});

describe("连接与断线重连", () => {
  it("openTab → attach_host_session(hostId) → connected；同主机重复开只激活", async () => {
    mockedInvoke.mockResolvedValue("pty-1");
    const id = useSessionStore.getState().openTab(hostA);
    await vi.advanceTimersByTimeAsync(0);
    expect(attachCalls()).toHaveLength(1);
    expect(attachCalls()[0][1]).toMatchObject({ hostId: 1, cols: 80, rows: 24 });
    expect(useSessionStore.getState().sessions[0].status).toBe("connected");
    expect(useSessionStore.getState().sessions[0].rustId).toBe("pty-1");

    // 双击同一主机 → 激活现有标签，不再 attach（已连接）
    const id2 = useSessionStore.getState().openTab(hostA);
    expect(id2).toBe(id);
    expect(useSessionStore.getState().activeId).toBe(id);
    expect(useSessionStore.getState().sessions).toHaveLength(1);
    expect(attachCalls()).toHaveLength(1);
  });

  it("断线（session-closed closed）→ 退避序列 1/2/4/8/16s，第 6 次超上限转 disconnected", async () => {
    let fail = false;
    mockedInvoke.mockImplementation((_cmd: string) =>
      fail ? Promise.reject(new Error("connection refused")) : Promise.resolve("pty-ok"),
    );
    const store = useSessionStore.getState();
    const id = store.openTab(hostA);
    await vi.advanceTimersByTimeAsync(0);
    markConnected(id, "pty-ok");

    // 连接丢失（对端 RST / keepalive 超时）
    act(() =>
      useSessionStore.getState().onSessionClosed({ id: "pty-ok", reason: "closed" }),
    );
    const delays: number[] = [];
    let prev = Date.now();
    for (let i = 0; i < 5; i++) {
      const s = useSessionStore.getState().sessions[0];
      expect(s.status).toBe("reconnecting");
      delays.push((s.nextRetryAt as number) - prev);
      prev = s.nextRetryAt as number;
      fail = true;
      await vi.advanceTimersByTimeAsync(reconnectDelayMs(i + 1));
    }
    // 退避序列 = 1/2/4/8/16s（封顶值出现在配置上限更高的场景）
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 16_000]);

    // 循环内第 5 次 advance 已触发第 5 次重连（失败）→ attempt 6 > 5 → disconnected
    expect(useSessionStore.getState().sessions[0].status).toBe("disconnected");
    expect(useSessionStore.getState().sessions[0].nextRetryAt).toBeNull();
    const attemptsSeen = attachCalls().length - 1; // 减去首连
    expect(attemptsSeen).toBe(5);
  });

  it("reconnectNow（2026-10-29 用户需求：终端内回车继续重连）：耗尽终态重走整条退避链", async () => {
    let fail = false;
    mockedInvoke.mockImplementation((_cmd: string) =>
      fail ? Promise.reject(new Error("connection refused")) : Promise.resolve("pty-ok"),
    );
    const store = useSessionStore.getState();
    const id = store.openTab(hostA);
    await vi.advanceTimersByTimeAsync(0);
    markConnected(id, "pty-ok");

    // 断线 → 5 次自动重连全败 → 耗尽终态
    act(() =>
      useSessionStore.getState().onSessionClosed({ id: "pty-ok", reason: "closed" }),
    );
    for (let i = 0; i < 5; i++) {
      fail = true;
      await vi.advanceTimersByTimeAsync(reconnectDelayMs(i + 1));
    }
    expect(useSessionStore.getState().sessions[0].status).toBe("disconnected");
    expect(useSessionStore.getState().sessions[0].attempt).toBe(5);
    const attachBefore = attachCalls().length;

    // 用户显式要求继续重连：计数归零 → 第 1/5 次起步，退避 1s
    act(() => useSessionStore.getState().reconnectNow(id));
    const s = useSessionStore.getState().sessions[0];
    expect(s.status).toBe("reconnecting");
    expect(s.attempt).toBe(1);
    expect(s.nextRetryAt).not.toBeNull();

    // 退避链重走：1s 后第 1 次重连（仍失败）→ attempt 2 → 继续 2s/4s/…
    await vi.advanceTimersByTimeAsync(reconnectDelayMs(1));
    expect(attachCalls().length).toBe(attachBefore + 1);
    expect(useSessionStore.getState().sessions[0].attempt).toBe(2);
    expect(useSessionStore.getState().sessions[0].status).toBe("reconnecting");
  });

  it("reconnectNow：非断连态不动作（connecting/reconnecting/connected 不双发 attach）", async () => {
    mockedInvoke.mockResolvedValue("pty-ok");
    const store = useSessionStore.getState();
    const id = store.openTab(hostA);
    await vi.advanceTimersByTimeAsync(0);
    markConnected(id, "pty-ok");
    const attachBefore = attachCalls().length;

    // 已连接：按回车不重连
    act(() => useSessionStore.getState().reconnectNow(id));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(attachCalls().length).toBe(attachBefore);
    expect(useSessionStore.getState().sessions[0].status).toBe("connected");
  });

  it("手动断开不重连：disconnect 后 session-closed / 定时器均不再触发 attach", async () => {
    mockedInvoke.mockResolvedValue("pty-1");
    const id = useSessionStore.getState().openTab(hostA);
    await vi.advanceTimersByTimeAsync(0);
    markConnected(id, "pty-1");

    useSessionStore.getState().disconnect(id);
    expect(useSessionStore.getState().sessions[0].status).toBe("disconnected");
    // 迟到的关闭事件（reason=closed）不得触发重连
    useSessionStore.getState().onSessionClosed({ id: "pty-1", reason: "closed" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(attachCalls()).toHaveLength(1); // 只有过首连
    expect(useSessionStore.getState().sessions[0].status).toBe("disconnected");
  });

  it("cancelled 关闭原因（drop_session 主动断开）不触发重连", async () => {
    mockedInvoke.mockResolvedValue("pty-1");
    const id = useSessionStore.getState().openTab(hostA);
    await vi.advanceTimersByTimeAsync(0);
    markConnected(id, "pty-1");
    useSessionStore.getState().onSessionClosed({ id: "pty-1", reason: "cancelled" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(attachCalls()).toHaveLength(1);
  });

  it("首连失败 → disconnected 终态（不自动重连），重试由手动 connect 发起", async () => {
    mockedInvoke.mockRejectedValue(new Error("AuthRejected"));
    useSessionStore.getState().openTab(hostA);
    await vi.advanceTimersByTimeAsync(0);
    const s = useSessionStore.getState().sessions[0];
    expect(s.status).toBe("disconnected");
    expect(s.lastError).toContain("AuthRejected");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(attachCalls()).toHaveLength(1);
  });

  it("孤儿收尾（评审 I-1）：connecting 期间关标签，迟到的 attach 成功也必须 drop_session", async () => {
    let resolveAttach: (v: string) => void = () => {};
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "attach_host_session") {
        return new Promise<string>((res) => (resolveAttach = res));
      }
      if (cmd === "drop_session") return Promise.resolve(undefined);
      return Promise.reject(new Error(`unexpected: ${cmd}`));
    });
    const id = useSessionStore.getState().openTab(hostA);
    await vi.advanceTimersByTimeAsync(0);
    expect(useSessionStore.getState().sessions).toHaveLength(1);

    // 复现路径：接受 TOFU 前后立即点 ×（attach 仍在途、rustId 尚未落地）
    useSessionStore.getState().closeTab(id);
    expect(useSessionStore.getState().sessions).toHaveLength(0);

    // 迟到的成功解析：若无守卫收尾，Rust 会话/服务端 shell 永久泄漏
    resolveAttach("pty-orphan");
    await vi.advanceTimersByTimeAsync(0);
    expect(mockedInvoke).toHaveBeenCalledWith("drop_session", { id: "pty-orphan" });
    // 且不得把已关标签复活
    expect(useSessionStore.getState().sessions).toHaveLength(0);
  });

  it("孤儿收尾（generation 失配变体）：connecting 期间手动断开，迟到成功同样 drop_session", async () => {
    let resolveAttach: (v: string) => void = () => {};
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "attach_host_session") {
        return new Promise<string>((res) => (resolveAttach = res));
      }
      if (cmd === "drop_session") return Promise.resolve(undefined);
      return Promise.reject(new Error(`unexpected: ${cmd}`));
    });
    const id = useSessionStore.getState().openTab(hostA);
    await vi.advanceTimersByTimeAsync(0);
    useSessionStore.getState().disconnect(id); // generation +1，attach 未解析
    resolveAttach("pty-orphan-2");
    await vi.advanceTimersByTimeAsync(0);
    expect(mockedInvoke).toHaveBeenCalledWith("drop_session", { id: "pty-orphan-2" });
    expect(useSessionStore.getState().sessions[0].status).toBe("disconnected");
    expect(useSessionStore.getState().sessions[0].rustId).toBeNull();
  });
});

describe("host key 问询（TOFU）", () => {
  function hangAttach(): void {
    mockedInvoke.mockImplementation(
      (cmd: string) =>
        cmd === "attach_host_session" ? new Promise(() => {}) : Promise.resolve(undefined),
    );
  }

  it("ottr://host-key-ask → waiting_host_key + 弹窗态；accept → host_key_decision → attach 成功转 connected", async () => {
    let resolveAttach: (v: string) => void = () => {};
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "attach_host_session") {
        return new Promise<string>((res) => (resolveAttach = res));
      }
      if (cmd === "host_key_decision") return Promise.resolve(undefined);
      return Promise.reject(new Error(`unexpected: ${cmd}`));
    });
    const id = useSessionStore.getState().openTab(hostA);
    await vi.advanceTimersByTimeAsync(0);
    expect(useSessionStore.getState().sessions[0].status).toBe("connecting");

    useSessionStore.getState().onHostKeyAsk({
      host_id: 1,
      host_name: "web-01",
      fingerprint: "SHA256:abc",
      kind: "first",
    });
    expect(useSessionStore.getState().sessions[0].status).toBe("waiting_host_key");
    expect(useSessionStore.getState().hostKeyAsk).toMatchObject({
      sessionId: id,
      fingerprint: "SHA256:abc",
      kind: "first",
    });

    await useSessionStore.getState().decideHostKey(true);
    expect(mockedInvoke).toHaveBeenCalledWith("host_key_decision", {
      hostId: 1,
      fingerprint: "SHA256:abc",
      accept: true,
    });
    expect(useSessionStore.getState().hostKeyAsk).toBeNull();

    resolveAttach("pty-9");
    await vi.advanceTimersByTimeAsync(0);
    expect(useSessionStore.getState().sessions[0].status).toBe("connected");
    expect(useSessionStore.getState().sessions[0].rustId).toBe("pty-9");
  });

  it("reject → disconnected 终态（host key 拒绝不重连）", async () => {
    hangAttach();
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "attach_host_session") return new Promise(() => {});
      if (cmd === "host_key_decision") return Promise.resolve(undefined);
      return Promise.reject(new Error(`unexpected: ${cmd}`));
    });
    useSessionStore.getState().openTab(hostA);
    await vi.advanceTimersByTimeAsync(0);
    useSessionStore.getState().onHostKeyAsk({
      host_id: 1,
      host_name: "web-01",
      fingerprint: "SHA256:abc",
      kind: "changed",
    });
    await useSessionStore.getState().decideHostKey(false);
    expect(mockedInvoke).toHaveBeenCalledWith("host_key_decision", {
      hostId: 1,
      fingerprint: "SHA256:abc",
      accept: false,
    });
    const s = useSessionStore.getState().sessions[0];
    expect(s.status).toBe("disconnected");
    await vi.advanceTimersByTime(60_000);
    expect(attachCalls()).toHaveLength(1); // 无自动重连
  });

  // --- Phase 2 Task 2 fix M-3：链式问询的两条新路径 ------------------------

  it("链式问询归属：origin_host_id 指向发起主机 → 归属到它的在途 connect（hop host_id 不是发起方）", async () => {
    hangAttach();
    useSessionStore.getState().openTab(hostB); // 经链连接 db-01（id=2）
    await vi.advanceTimersByTimeAsync(0);
    expect(useSessionStore.getState().sessions[0].status).toBe("connecting");

    // 问询落在链上 hop 主机（host_id=1，bastion）——origin_host_id=2 才是
    // 发起连接的主机；归属必须按 origin 找到 db-01 的会话。
    useSessionStore.getState().onHostKeyAsk({
      host_id: 1,
      host_name: "bastion-a",
      fingerprint: "SHA256:hop1",
      kind: "first",
      hop: 0,
      origin_host_id: 2,
    });
    const st = useSessionStore.getState();
    expect(st.hostKeyAsk).toMatchObject({
      sessionId: st.sessions[0].id,
      host_id: 1,
      hop: 0,
      origin_host_id: 2,
    });
    expect(st.sessions[0].status).toBe("waiting_host_key");
  });

  it("孤儿问询（跳板链测试连接，无在途 connect）→ 仍弹确认框（sessionId 空哨兵），会话状态不动", async () => {
    hangAttach();
    useSessionStore.getState().openTab(hostC);
    await vi.advanceTimersByTimeAsync(0);
    // 让唯一会话离开 connecting（孤儿问询的前提：没有任何在途 connect 匹配）。
    useSessionStore.setState((st) => ({
      sessions: st.sessions.map((s) => ({ ...s, status: "connected", rustId: "pty-1" })),
    }));

    useSessionStore.getState().onHostKeyAsk({
      host_id: 3,
      host_name: "cache-01",
      fingerprint: "SHA256:t",
      kind: "pending",
    });
    const st = useSessionStore.getState();
    expect(st.hostKeyAsk).toMatchObject({ sessionId: "", host_id: 3, kind: "pending" });
    expect(st.sessions[0].status).toBe("connected"); // 孤儿问询不改会话状态
  });
});

describe("标签持久化与恢复（open_host_ids）", () => {
  it("开/关标签写 localStorage；restoreTabs 还原为 disconnected 且不 attach（安全：不自动连接）", () => {
    const store = useSessionStore.getState();
    const a = store.openTab(hostA, { autoConnect: false });
    store.openTab(hostB, { autoConnect: false });
    store.openTab(hostC, { autoConnect: false });
    expect(JSON.parse(localStorage.getItem(OPEN_TABS_KEY) ?? "[]")).toEqual([1, 2, 3]);

    useSessionStore.getState().closeTab(hostB.id === 2 ? useSessionStore.getState().sessions[1].id : "");
    expect(JSON.parse(localStorage.getItem(OPEN_TABS_KEY) ?? "[]")).toEqual([1, 3]);

    // 模拟重启：清空会话，按持久化还原
    useSessionStore.setState({ sessions: [], activeId: null });
    localStorage.setItem(OPEN_TABS_KEY, JSON.stringify([1, 3, 42])); // 42 = 已删除主机
    const restored = useSessionStore.getState().restoreTabs([hostA, hostB, hostC]);
    expect(restored).toBe(2);
    const sessions = useSessionStore.getState().sessions;
    expect(sessions.map((s: Session) => s.hostId)).toEqual([1, 3]);
    expect(sessions.every((s: Session) => s.status === "disconnected")).toBe(true);
    // 恢复标记（2026-10-14）：驱动终端「未连接」横幅 + 重连浮层
    expect(sessions.every((s: Session) => s.restored === true)).toBe(true);
    expect(attachCalls()).toHaveLength(0);

    // 常规开标签不背 restored 标记（新建/分屏首帧的短暂 disconnected 不得
    // 触发恢复态 UI）
    // hostB 的标签在恢复前已关（无 existing 分支）——常规开标签不背 restored
    const plainId = useSessionStore.getState().openTab(hostB, { autoConnect: false });
    expect(
      useSessionStore.getState().sessions.find((s: Session) => s.id === plainId)?.restored ?? false,
    ).toBe(false);
    void a;
  });
});

describe("toBytes 通道解码", () => {
  it("ArrayBuffer 直传；base64 字符串 fallback 解码", () => {
    const src = new Uint8Array([1, 2, 3, 250]);
    const buf = src.slice().buffer;
    expect(toBytes(buf)).toEqual(src);
    expect(toBytes(btoa("\x01\x02\x03\xfa"))).toEqual(src);
  });
});

describe("会话编码（Task 9，A9）", () => {
  const gbkHost: Host = { ...hostA, id: 9, name: "gbk-box", encoding_override: "gbk" };
  const big5Host: Host = { ...hostA, id: 10, name: "big5-box", encoding_override: "big5" };

  it("openTab：encoding_override 进初值（支持集内）；不支持集兜底 utf-8", () => {
    const store = useSessionStore.getState();
    store.openTab(gbkHost, { autoConnect: false });
    store.openTab(big5Host, { autoConnect: false });
    const sessions = useSessionStore.getState().sessions;
    expect(sessions[0].encoding).toBe("gbk");
    expect(sessions[1].encoding).toBe("utf-8"); // big5 无 Rust 解码器，兜底
  });

  it("connect 成功：无条件下发 host 派生编码（语义裁定 fix 1/5：重连=新会话）", async () => {
    // gbk override host：下发 gbk
    mockedInvoke.mockResolvedValue("pty-enc");
    useSessionStore.getState().openTab(gbkHost, { autoConnect: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(mockedInvoke).toHaveBeenCalledWith("set_session_encoding", {
      id: "pty-enc",
      encoding: "gbk",
    });
    expect(useSessionStore.getState().sessions[0].encoding).toBe("gbk");
  });

  it("重连=新会话：手动切换不跨重连，编码一律回 host.encoding_override（fix 1/5）", async () => {
    let rustSeq = 0;
    mockedInvoke.mockImplementation((cmd: string) =>
      cmd === "attach_host_session"
        ? Promise.resolve(`pty-r${++rustSeq}`)
        : cmd === "set_session_encoding"
          ? Promise.resolve("")
          : cmd === "drop_session"
            ? Promise.resolve(undefined)
            : Promise.reject(new Error(`unexpected: ${cmd}`)),
    );
    const id = useSessionStore.getState().openTab(gbkHost, { autoConnect: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(useSessionStore.getState().sessions[0].encoding).toBe("gbk");

    // 会话内手动切 gb18030（徽标/菜单路径）
    useSessionStore.getState().setSessionEncoding(id, "gb18030");
    expect(useSessionStore.getState().sessions[0].encoding).toBe("gb18030");

    // 断线重连：编码必须回到 host override（gbk），不是手动值
    useSessionStore.getState().onSessionClosed({ id: "pty-r1", reason: "closed" });
    await vi.advanceTimersByTimeAsync(reconnectDelayMs(1));
    expect(useSessionStore.getState().sessions[0].status).toBe("connected");
    expect(useSessionStore.getState().sessions[0].rustId).toBe("pty-r2");
    expect(useSessionStore.getState().sessions[0].encoding).toBe("gbk");
    expect(mockedInvoke).toHaveBeenLastCalledWith("set_session_encoding", {
      id: "pty-r2",
      encoding: "gbk",
    });

    // 对照：无 override 的 host（手动切过 GBK）→ 重连回 utf-8 且无条件下发 utf-8
    const id2 = useSessionStore.getState().openTab(hostA, { autoConnect: true });
    await vi.advanceTimersByTimeAsync(0);
    useSessionStore.getState().setSessionEncoding(id2, "gbk");
    useSessionStore.getState().onSessionClosed({ id: "pty-r3", reason: "closed" });
    await vi.advanceTimersByTimeAsync(reconnectDelayMs(1));
    const s2 = useSessionStore.getState().sessions[1];
    expect(s2.encoding).toBe("utf-8"); // 手动 GBK 不跨重连
    expect(mockedInvoke).toHaveBeenLastCalledWith("set_session_encoding", {
      id: "pty-r4",
      encoding: "utf-8",
    });
  });

  it("setSessionEncoding：状态即变 + 已连接下发 Rust + 残字结算写回终端", async () => {
    mockedInvoke.mockImplementation((cmd: string) =>
      cmd === "set_session_encoding"
        ? Promise.resolve("\u{FFFD}") // 模拟切换瞬间的残字结算文本
        : Promise.resolve("pty-1"),
    );
    const store = useSessionStore.getState();
    const id = store.openTab(hostA, { autoConnect: false });
    const writes: Uint8Array[] = [];
    registerSink(id, {
      write: (b) => writes.push(b),
      getSize: () => ({ cols: 80, rows: 24 }),
    });
    // 未连接：只记状态，不 invoke
    store.setSessionEncoding(id, "gbk");
    expect(useSessionStore.getState().sessions[0].encoding).toBe("gbk");
    expect(mockedInvoke).not.toHaveBeenCalledWith("set_session_encoding", expect.anything());

    markConnected(id, "pty-1");
    store.setSessionEncoding(id, "gb18030");
    expect(mockedInvoke).toHaveBeenCalledWith("set_session_encoding", {
      id: "pty-1",
      encoding: "gb18030",
    });
    await vi.advanceTimersByTimeAsync(0);
    // 残字结算文本写回终端 sink
    expect(writes.map((w) => new TextDecoder().decode(w))).toEqual(["\u{FFFD}"]);
    unregisterSink(id);
  });

  it("onEncodingHint：按 rustId 反查；非 utf-8 编码不提示", () => {
    mockedInvoke.mockResolvedValue("");
    const store = useSessionStore.getState();
    const id = store.openTab(hostA, { autoConnect: false });
    markConnected(id, "pty-h");
    useSessionStore.getState().onEncodingHint({ id: "pty-h", encoding: "gbk" });
    expect(useSessionStore.getState().sessions[0].encodingHint).toBe("gbk");

    // 已切 GBK 后再来的提示被忽略
    useSessionStore.getState().setSessionEncoding(id, "gbk");
    useSessionStore.getState().onEncodingHint({ id: "pty-h", encoding: "gbk" });
    expect(useSessionStore.getState().sessions[0].encodingHint).toBeNull();

    // 未知 rustId 忽略
    useSessionStore.getState().onEncodingHint({ id: "pty-ghost", encoding: "gbk" });
    expect(useSessionStore.getState().sessions).toHaveLength(1);
  });

  it("accept：切编码 + 同 host 记一次性可关；dismiss：只记不再提示", () => {
    mockedInvoke.mockResolvedValue("");
    const store = useSessionStore.getState();
    const id = store.openTab(hostA, { autoConnect: false });
    markConnected(id, "pty-a");
    useSessionStore.getState().onEncodingHint({ id: "pty-a", encoding: "gbk" });

    useSessionStore.getState().acceptEncodingHint(id);
    expect(useSessionStore.getState().sessions[0].encoding).toBe("gbk");
    expect(useSessionStore.getState().sessions[0].encodingHint).toBeNull();
    expect(JSON.parse(localStorage.getItem("ottr.encoding.hintDismissed") ?? "[]")).toEqual([1]);
    expect(mockedInvoke).toHaveBeenCalledWith("set_session_encoding", {
      id: "pty-a",
      encoding: "gbk",
    });

    // 同 host 重连后再来提示 → 已记「不再提示」，不再弹
    useSessionStore.getState().onEncodingHint({ id: "pty-a", encoding: "gbk" });
    expect(useSessionStore.getState().sessions[0].encodingHint).toBeNull();

    // dismiss 路径：另一个 host
    const id2 = useSessionStore.getState().openTab(hostB, { autoConnect: false });
    markConnected(id2, "pty-b");
    useSessionStore.getState().onEncodingHint({ id: "pty-b", encoding: "gbk" });
    useSessionStore.getState().dismissEncodingHint(id2);
    expect(useSessionStore.getState().sessions[1].encodingHint).toBeNull();
    expect(useSessionStore.getState().sessions[1].encoding).toBe("utf-8");
    expect(
      JSON.parse(localStorage.getItem("ottr.encoding.hintDismissed") ?? "[]").sort(),
    ).toEqual([1, 2]);
  });
});

describe("⌘R 历史插入（Task 15，insertToFocusedPane）", () => {
  it("聚焦 pane 已连接 → write_session 携带命令字节，**不带回车**（T13 惯例）", async () => {
    mockedInvoke.mockResolvedValue(undefined);
    const id = useSessionStore.getState().openTab(hostA, { autoConnect: false });
    markConnected(id, "pty-h1");
    useSessionStore.getState().insertToFocusedPane("docker logs ottr-api");
    await vi.advanceTimersByTimeAsync(0);
    expect(mockedInvoke).toHaveBeenCalledWith("write_session", {
      id: "pty-h1",
      bytes: Array.from(new TextEncoder().encode("docker logs ottr-api")),
    });
    const bytes = mockedInvoke.mock.calls.find((c) => c[0] === "write_session")?.[1]
      .bytes as number[];
    expect(bytes).not.toContain(0x0d); // 无 \r
    expect(bytes).not.toContain(0x0a); // 无 \n
  });

  it("外部写入通知（终端灰色建议）：聚焦 pane 上登记的监听在发出写入时被调用一次", () => {
    mockedInvoke.mockResolvedValue(undefined);
    const id = useSessionStore.getState().openTab(hostA, { autoConnect: false });
    markConnected(id, "pty-h1");
    const listener = vi.fn();
    registerExternalInputListener(id, listener);
    try {
      useSessionStore.getState().insertToFocusedPane("ls -la");
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      unregisterExternalInputListener(id);
    }
  });

  it("无活动标签 / 未连接（rustId=null）→ 不发 invoke（静默）", () => {
    useSessionStore.setState({ sessions: [], activeId: null, trees: {}, activePane: {} });
    useSessionStore.getState().insertToFocusedPane("ls");
    const id = useSessionStore.getState().openTab(hostB, { autoConnect: false }); // disconnected
    useSessionStore.getState().insertToFocusedPane("ls");
    expect(mockedInvoke).not.toHaveBeenCalledWith("write_session", expect.anything());
    expect(id).toBeTruthy();
  });

  it("分屏下插入目标是聚焦 pane（activePane），非标签根", async () => {
    mockedInvoke.mockImplementation((cmd: string) =>
      cmd === "attach_host_session" ? Promise.resolve("pty-h2") : Promise.resolve(undefined),
    );
    const tab = useSessionStore.getState().openTab(hostC, { autoConnect: true });
    await vi.advanceTimersByTimeAsync(0);
    useSessionStore.getState().splitPane(tab, "row");
    await vi.advanceTimersByTimeAsync(0);
    const state = useSessionStore.getState();
    const paneId = state.activePane[tab];
    const pane = state.sessions.find((s) => s.id === paneId);
    expect(pane && pane.id !== tab).toBeTruthy();
    useSessionStore.getState().insertToFocusedPane("htop");
    await vi.advanceTimersByTimeAsync(0);
    expect(mockedInvoke).toHaveBeenCalledWith("write_session", {
      id: pane?.rustId,
      bytes: Array.from(new TextEncoder().encode("htop")),
    });
  });
});

// act 兼容 shim（store 直驱时其实不需要 React act；保留直接调用形式）
function act<T>(fn: () => T): T {
  return fn();
}

// ---------------------------------------------------------------------------
// BL-501 防线（Phase 3 T0）：同步 connect 上下文丢 invoke 响应的实证修复面——
// deferConnect 宏任务投递 / onData sink 现查 / attach 看门狗 / 孤儿分支语义。
// ---------------------------------------------------------------------------
describe("BL-501 防线（T0）", () => {
  it("openTab 的新会话 connect 投递宏任务：同步期不发 attach，timer 刷新后发出并照常落 connected", async () => {
    mockedInvoke.mockImplementation((cmd: string) =>
      cmd === "set_session_encoding"
        ? Promise.resolve("")
        : cmd === "attach_host_session"
          ? Promise.resolve("pty-d1")
          : Promise.resolve(undefined),
    );
    const id = useSessionStore.getState().openTab(hostA);
    expect(attachCalls()).toHaveLength(0); // 同步上下文不再发 invoke（BL-501 触发面移除）
    await vi.advanceTimersByTimeAsync(0);
    expect(attachCalls()).toHaveLength(1);
    const s = useSessionStore.getState().sessions[0];
    expect(s.status).toBe("connected");
    expect(s.rustId).toBe("pty-d1");
    void id;
  });

  it("sink 后注册也收得到终端帧（onData 每次 onmessage 现查，不闭包捕获 undefined）", async () => {
    let resolveAttach: (v: string) => void = () => {};
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "attach_host_session")
        return new Promise<string>((res) => (resolveAttach = res));
      if (cmd === "set_session_encoding") return Promise.resolve("");
      return Promise.resolve(undefined);
    });
    const id = useSessionStore.getState().openTab(hostA);
    await vi.advanceTimersByTimeAsync(0);
    // attach 在途时 Terminal 才挂载（真实时序：sink 晚于 connect 注册）
    const writes: Uint8Array[] = [];
    registerSink(id, { write: (b) => writes.push(b), getSize: () => ({ cols: 80, rows: 24 }) });
    resolveAttach("pty-sink");
    await vi.advanceTimersByTimeAsync(0);
    expect(useSessionStore.getState().sessions[0].status).toBe("connected");
    const chan = channelInstances[channelInstances.length - 1];
    chan.onmessage?.(new Uint8Array([104, 105])); // "hi"
    expect(writes).toHaveLength(1);
    expect(new TextDecoder().decode(writes[0])).toBe("hi");
    unregisterSink(id);
  });

  it("attach 看门狗：invoke 永不 settle → 290s 复位 disconnected（可重试）；迟到响应 gen 未变时照常恢复", async () => {
    let resolveAttach: (v: string) => void = () => {};
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "attach_host_session")
        return new Promise<string>((res) => (resolveAttach = res));
      if (cmd === "set_session_encoding") return Promise.resolve("");
      if (cmd === "drop_session") return Promise.resolve(undefined);
      return Promise.reject(new Error(`unexpected: ${cmd}`));
    });
    const id = useSessionStore.getState().openTab(hostA);
    await vi.advanceTimersByTimeAsync(0);
    expect(useSessionStore.getState().sessions[0].status).toBe("connecting");

    // 290s 内（Rust 侧最坏合法等待 = connect 预算 255s + open_pty/request_shell
    // 各 10s ≈ 275s）不复位——看门狗必须比它大，否则会在 Rust 还在合法等待时
    // 把「用户没作答」误报成「后端无响应」。
    await vi.advanceTimersByTimeAsync(289_999);
    expect(useSessionStore.getState().sessions[0].status).toBe("connecting");

    // 290s 上限到：复位 disconnected + lastError（用户可重试，不再永久「正在连接」）
    await vi.advanceTimersByTimeAsync(1);
    const s = useSessionStore.getState().sessions[0];
    expect(s.status).toBe("disconnected");
    expect(s.lastError).toContain("watchdog");

    // 丢失的响应只是迟到（gen 未变）：照常落 connected（迟到自愈）
    resolveAttach("pty-late");
    await vi.advanceTimersByTimeAsync(0);
    expect(useSessionStore.getState().sessions[0].status).toBe("connected");
    expect(useSessionStore.getState().sessions[0].rustId).toBe("pty-late");
    void id;
  });

  it("孤儿分支不覆盖更新 generation 的在途状态（connect#2 在途时 connect#1 迟到成功只 drop）", async () => {
    const resolvers: Array<(v: string) => void> = [];
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "attach_host_session")
        return new Promise<string>((res) => resolvers.push(res));
      if (cmd === "drop_session") return Promise.resolve(undefined);
      if (cmd === "set_session_encoding") return Promise.resolve("");
      return Promise.reject(new Error(`unexpected: ${cmd}`));
    });
    // connect#1 在途（gen=G1）
    const id = useSessionStore.getState().openTab(hostA);
    await vi.advanceTimersByTimeAsync(0);
    // 用户重连（connect#2，gen=G2——状态从此归 connect#2 所有）
    void useSessionStore.getState().connect(id);
    await vi.advanceTimersByTimeAsync(0);
    expect(useSessionStore.getState().sessions[0].status).toBe("connecting");

    // connect#1 迟到成功：必须 drop（会话清理），且**不得动状态**——
    // 仍 connecting（connect#2 在途），复位成 disconnected/connected 都是覆盖
    resolvers[0]("pty-stale");
    await vi.advanceTimersByTimeAsync(0);
    expect(mockedInvoke).toHaveBeenCalledWith("drop_session", { id: "pty-stale" });
    expect(useSessionStore.getState().sessions[0].status).toBe("connecting");
    expect(useSessionStore.getState().sessions[0].rustId).toBeNull();

    // connect#2 正常成功收口
    resolvers[1]("pty-live");
    await vi.advanceTimersByTimeAsync(0);
    expect(useSessionStore.getState().sessions[0].status).toBe("connected");
    expect(useSessionStore.getState().sessions[0].rustId).toBe("pty-live");
  });

  it("defer 回归（评审 I-1）：openTab 已存在分支（重连已断线标签）的 connect 同款投递宏任务", async () => {
    mockedInvoke.mockImplementation((cmd: string) =>
      cmd === "set_session_encoding"
        ? Promise.resolve("")
        : cmd === "attach_host_session"
          ? Promise.resolve("pty-exist")
          : Promise.resolve(undefined),
    );
    // 先开一个不自动连的标签（⌘K 再点已断线标签的真实前置态）
    const id = useSessionStore.getState().openTab(hostA, { autoConnect: false });
    expect(attachCalls()).toHaveLength(0);

    // 第二次 openTab 命中已存在分支：同步期不得发 invoke（与新建分支同款 defer）
    const id2 = useSessionStore.getState().openTab(hostA);
    expect(id2).toBe(id);
    expect(attachCalls()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(attachCalls()).toHaveLength(1);
    const s = useSessionStore.getState().sessions[0];
    expect(s.status).toBe("connected");
    expect(s.rustId).toBe("pty-exist");
  });

  it("看门狗链式豁免（评审 I-2）：jump_chain 会话 100s 不误复位（Rust 侧 75s×(跳数+1) 预算兜底），迟到成功照常落 connected", async () => {
    let resolveAttach: (v: string) => void = () => {};
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "attach_host_session")
        return new Promise<string>((res) => (resolveAttach = res));
      if (cmd === "set_session_encoding") return Promise.resolve("");
      if (cmd === "drop_session") return Promise.resolve(undefined);
      return Promise.reject(new Error(`unexpected: ${cmd}`));
    });
    useSessionStore.getState().openTab(hostChain);
    await vi.advanceTimersByTimeAsync(0);
    expect(useSessionStore.getState().sessions[0].status).toBe("connecting");
    expect(useSessionStore.getState().sessions[0].jumpChainId).toBe(7);

    // 2 跳链合法最坏 ≈170s > 100s：看门狗不得在此复位（逐跳问询稍慢是合法挂起）
    await vi.advanceTimersByTimeAsync(100_000);
    expect(useSessionStore.getState().sessions[0].status).toBe("connecting");
    expect(useSessionStore.getState().sessions[0].lastError).toBeNull();

    // Rust 预算内完成 → 照常 connected（无孤儿 drop 误杀）
    resolveAttach("pty-chain");
    await vi.advanceTimersByTimeAsync(0);
    expect(useSessionStore.getState().sessions[0].status).toBe("connected");
    expect(useSessionStore.getState().sessions[0].rustId).toBe("pty-chain");
    expect(mockedInvoke).not.toHaveBeenCalledWith("drop_session", { id: "pty-chain" });
  });
});

// ---------------------------------------------------------------------------
// 会话结束钩子（Phase 2 Task 7 会话纪要）：closeTab / disconnect / 自动重连耗尽
// 三时机派发；异常断开在重连进行中不派发；钩子异常不反噬状态机。
// ---------------------------------------------------------------------------
// 缺陷 34（审计截图「命令回显不完整/提示符行缺失」）：PTY 尺寸变更接线——
// fit 后 resizeSession 把真实尺寸投给 resize_session（挂起槽 → window_change）。
describe("resizeSession（缺陷 34：PTY 尺寸下发）", () => {
  beforeEach(() => {
    mockedInvoke.mockResolvedValue(undefined);
  });

  it("connected 会话 → invoke resize_session(rustId, cols, rows)", () => {
    const id = useSessionStore.getState().openTab(hostA);
    markConnected(id, "pty-9");
    resizeSession(id, 117, 46);
    expect(mockedInvoke).toHaveBeenCalledWith("resize_session", {
      id: "pty-9",
      cols: 117,
      rows: 46,
    });
  });

  it("同尺寸去重（fit 每次布局都触发，不重复下发）；尺寸变化再下发", () => {
    const id = useSessionStore.getState().openTab(hostA);
    markConnected(id, "pty-9");
    resizeSession(id, 117, 46);
    resizeSession(id, 117, 46);
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    resizeSession(id, 80, 24);
    expect(mockedInvoke).toHaveBeenCalledTimes(2);
  });

  it("connecting（无 rustId）落空；重连换 rustId（新 PTY 进程）必然重发", () => {
    const id = useSessionStore.getState().openTab(hostA);
    resizeSession(id, 117, 46); // connecting：无 rustId → 不 invoke
    expect(mockedInvoke).not.toHaveBeenCalled();
    markConnected(id, "pty-9");
    resizeSession(id, 117, 46);
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    // 重连：rustId 换新（新 PTY 进程按 attach 尺寸重建，可能又是退化尺寸）
    markConnected(id, "pty-10");
    resizeSession(id, 117, 46);
    expect(mockedInvoke).toHaveBeenCalledTimes(2);
    expect(mockedInvoke).toHaveBeenLastCalledWith("resize_session", {
      id: "pty-10",
      cols: 117,
      rows: 46,
    });
  });

  it("非正尺寸不下发（隐藏窗格的 fit 噪声）", () => {
    const id = useSessionStore.getState().openTab(hostA);
    markConnected(id, "pty-9");
    resizeSession(id, 0, 24);
    resizeSession(id, 80, 0);
    expect(mockedInvoke).not.toHaveBeenCalled();
  });
});

describe("会话结束钩子（Task 7 会话纪要）", () => {
  afterEach(() => {
    setSessionEndHook(null);
  });

  it("disconnect 派发归属三元组（hostId/id/hostName）；未连接会话也派发（闸门在数据源）", () => {
    const seen: SessionEndInfo[] = [];
    setSessionEndHook((info) => seen.push(info));
    const id = useSessionStore.getState().openTab(hostA, { autoConnect: false });
    useSessionStore.getState().disconnect(id);
    expect(seen).toEqual([{ hostId: 1, id, hostName: "web-01" }]);
    // 状态机不受影响
    expect(useSessionStore.getState().sessions[0].status).toBe("disconnected");
  });

  it("closeTab 对根会话与分屏 pane 各派发一次", async () => {
    mockedInvoke.mockResolvedValue("pty-1");
    const seen: SessionEndInfo[] = [];
    setSessionEndHook((info) => seen.push(info));
    const tab = useSessionStore.getState().openTab(hostA);
    await vi.advanceTimersByTimeAsync(0);
    useSessionStore.getState().splitPane(tab, "row");
    await vi.advanceTimersByTimeAsync(0);
    const liveIds = useSessionStore.getState().sessions.map((s) => s.id);
    expect(liveIds).toHaveLength(2);
    seen.length = 0;
    useSessionStore.getState().closeTab(tab);
    expect(seen.map((s) => s.hostId)).toEqual([1, 1]);
    expect(seen.map((s) => s.id).sort()).toEqual([...liveIds].sort());
  });

  it("异常断开重连进行中不派发；重连耗尽转 disconnected 时派发一次", async () => {
    let fail = false;
    mockedInvoke.mockImplementation((_cmd: string) =>
      fail ? Promise.reject(new Error("connection refused")) : Promise.resolve("pty-ok"),
    );
    useSessionStore.setState({ settings: { maxReconnectAttempts: 1 } });
    const seen: SessionEndInfo[] = [];
    setSessionEndHook((info) => seen.push(info));
    const id = useSessionStore.getState().openTab(hostA);
    await vi.advanceTimersByTimeAsync(0);
    markConnected(id, "pty-ok");

    fail = true;
    useSessionStore.getState().onSessionClosed({ id: "pty-ok", reason: "closed" });
    expect(useSessionStore.getState().sessions[0].status).toBe("reconnecting");
    expect(seen).toEqual([]); // 重连还在路上：会话可能继续，不生成

    await vi.advanceTimersByTimeAsync(reconnectDelayMs(1));
    expect(useSessionStore.getState().sessions[0].status).toBe("disconnected");
    expect(seen).toEqual([{ hostId: 1, id, hostName: "web-01" }]); // 终态收口
  });

  it("钩子异常不反噬状态机（closeTab 照常收尾）", async () => {
    mockedInvoke.mockResolvedValue("pty-1");
    setSessionEndHook(() => {
      throw new Error("hook boom");
    });
    const id = useSessionStore.getState().openTab(hostA);
    await vi.advanceTimersByTimeAsync(0);
    expect(() => useSessionStore.getState().closeTab(id)).not.toThrow();
    expect(useSessionStore.getState().sessions).toHaveLength(0);
    expect(mockedInvoke).toHaveBeenCalledWith("drop_session", { id: "pty-1" });
  });

  it("未注入钩子（null）时三时机静默 no-op", async () => {
    mockedInvoke.mockResolvedValue("pty-1");
    const id = useSessionStore.getState().openTab(hostA);
    await vi.advanceTimersByTimeAsync(0);
    expect(() => {
      useSessionStore.getState().disconnect(id);
      useSessionStore.getState().closeTab(id);
    }).not.toThrow();
  });
});

// --- 本地终端（2026-10-20）：openLocalTab 开标签即连 local_term_open；--------
// 不持久化（restoreTabs 按 hostId 反查主机，本地无主机行）；shell_exit 不重连
// 的语义天然复用（store 侧对 shell_exit 本就提前返回）。
describe("SessionStore 本地终端", () => {
  beforeEach(() => {
    mockedInvoke.mockReset();
    localStorage.removeItem(OPEN_TABS_KEY);
    resetStore();
  });

  it("openLocalTab：开 kind=local 标签并立即连 local_term_open（携 onData 通道与尺寸）；不落持久化", async () => {
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "local_term_open") return Promise.resolve("local-1");
      return Promise.reject(new Error(`unexpected command: ${cmd}`));
    });
    const store = useSessionStore.getState();
    const id = store.openLocalTab();
    await vi.waitFor(() => {
      const session = useSessionStore.getState().sessions.find((s) => s.id === id);
      expect(session?.status).toBe("connected");
      expect(session?.rustId).toBe("local-1");
      expect(session?.kind).toBe("local");
    });
    expect(mockedInvoke).toHaveBeenCalledWith(
      "local_term_open",
      expect.objectContaining({ cols: expect.any(Number), rows: expect.any(Number) }),
    );
    // 不持久化：本地标签不进 open_host_ids（恢复语义属主机标签）
    expect(JSON.parse(localStorage.getItem(OPEN_TABS_KEY) ?? "[]")).toEqual([]);
  });

  it("本地终端敲 exit（session-closed shell_exit）→ 不触发重连、标签保留", async () => {
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "local_term_open") return Promise.resolve("local-2");
      return Promise.reject(new Error(`unexpected command: ${cmd}`));
    });
    const store = useSessionStore.getState();
    const id = store.openLocalTab();
    await vi.waitFor(() => {
      expect(useSessionStore.getState().sessions.find((s) => s.id === id)?.rustId).toBe("local-2");
    });
    useSessionStore.getState().onSessionClosed({ id: "local-2", reason: "shell_exit" });
    const session = useSessionStore.getState().sessions.find((s) => s.id === id);
    expect(session).toBeTruthy(); // 标签保留
    expect(session?.attempt).toBe(0); // 没有安排重连
    expect(session?.status).toBe("connected");
    // 评审 I-1：rustId 就地清空——死会话击键/⌘R/捕获全闸死（ SSH shell_exit 同路径）
    expect(session?.rustId).toBeNull();
  });

  // 2026-10-20 用户实测：本地标签分屏报「连接失败：host id=-1 not found」——
  // splitPane 复制根会话字段时漏了 kind，pane 被当 SSH 会话拿哨兵 hostId 连主机。
  it("本地标签分屏：pane 继承 kind=local，连接走 local_term_open 而非 attach_host_session", async () => {
    let opens = 0;
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "local_term_open") return Promise.resolve(`local-${++opens}`);
      if (cmd === "attach_host_session") return Promise.reject(new Error("host id=-1 not found"));
      return Promise.reject(new Error(`unexpected command: ${cmd}`));
    });
    const store = useSessionStore.getState();
    const tab = store.openLocalTab();
    await vi.waitFor(() => {
      expect(useSessionStore.getState().sessions.find((s) => s.id === tab)?.rustId).toBe("local-1");
    });
    useSessionStore.getState().splitPane(tab, "row");
    const pane = useSessionStore.getState().sessions.find((s) => s.paneOf === tab);
    expect(pane?.kind).toBe("local");
    await vi.waitFor(() => {
      const p = useSessionStore.getState().sessions.find((s) => s.paneOf === tab);
      expect(p?.status).toBe("connected");
      expect(p?.rustId).toBe("local-2");
    });
    expect(mockedInvoke).not.toHaveBeenCalledWith("attach_host_session", expect.anything());
  });
});

// 2026-10-21 用户问询后定案：每标签上限 4 块 pane（2×2）+ 分屏前最小尺寸
// 预判。守卫单点在 splitPane（工具行/右键菜单前置灰只是呈现，快捷键/⌘K 走
// 这里弹 toast），测试钉行为不钉入口。
describe("分屏上限与最小尺寸", () => {
  beforeEach(() => {
    mockedInvoke.mockReset();
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "attach_host_session") return Promise.resolve(`pty-${Math.random()}`);
      return Promise.reject(new Error(`unexpected command: ${cmd}`));
    });
    localStorage.removeItem(OPEN_TABS_KEY);
    resetStore();
  });

  function leafCount(tabId: string): number {
    const tree = useSessionStore.getState().trees[tabId];
    return tree ? leaves(tree).length : 0;
  }

  it("第 5 块 pane 拒绝：不新增会话、弹 toast", async () => {
    const tab = useSessionStore.getState().openTab(hostA);
    await vi.advanceTimersByTimeAsync(0);
    useSessionStore.getState().setPaneBounds(tab, { x: 0, y: 0, w: 4000, h: 2000 });
    while (leafCount(tab) < 4) {
      useSessionStore.getState().splitPane(tab, leafCount(tab) % 2 === 0 ? "row" : "column");
    }
    expect(leafCount(tab)).toBe(MAX_PANES);
    const before = useSessionStore.getState().sessions.length;
    const showSpy = vi.spyOn(useToastStore.getState(), "show");
    useSessionStore.getState().splitPane(tab, "row");
    expect(leafCount(tab)).toBe(MAX_PANES);
    expect(useSessionStore.getState().sessions.length).toBe(before);
    expect(showSpy).toHaveBeenCalledTimes(1);
    showSpy.mockRestore();
  });

  it("锚点 pane 对半后小于最小像素：拒绝并弹 toast", async () => {
    const tab = useSessionStore.getState().openTab(hostA);
    await vi.advanceTimersByTimeAsync(0);
    // 画布 240px 宽：row 对半后 117px < MIN_PANE_PX.w(160)
    useSessionStore.getState().setPaneBounds(tab, { x: 0, y: 0, w: 240, h: 900 });
    const before = useSessionStore.getState().sessions.length;
    const showSpy = vi.spyOn(useToastStore.getState(), "show");
    useSessionStore.getState().splitPane(tab, "row");
    expect(leafCount(tab)).toBe(1);
    expect(showSpy).toHaveBeenCalledTimes(1);
    // 画布足够宽时同方向放行
    useSessionStore.getState().setPaneBounds(tab, { x: 0, y: 0, w: 4000, h: 900 });
    useSessionStore.getState().splitPane(tab, "row");
    expect(leafCount(tab)).toBe(2);
    expect(useSessionStore.getState().sessions.length).toBe(before + 1);
    showSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// AI 会话生命周期与连接代数（Ask Ottr，Task 2）：连接代数在 attach 成功时 +1、
// shell_exit 时 +1（rustId 保留的既有裁定不动，靠代数作废旧目标）；生命周期
// 钩子覆盖 关标签（根+每 pane）/ 关子 pane（必须通知但不生成纪要）/ 手动断开 /
// shell_exit / 重连成功。store 不反向依赖 ai/*：钩子由消费方注入（App.tsx 惯例）。
// ---------------------------------------------------------------------------
describe("AI 生命周期与连接代数（Ask Ottr Task 2）", () => {
  afterEach(() => {
    setSessionLifecycleHook(null);
    setSessionEndHook(null);
  });

  it("connect 成功：connectionEpoch 落 1；重连成功 +1 → 旧捕获目标失效 + reconnected 事件", async () => {
    let rustSeq = 0;
    mockedInvoke.mockImplementation((cmd: string) =>
      cmd === "attach_host_session"
        ? Promise.resolve(`pty-r${++rustSeq}`)
        : cmd === "set_session_encoding"
          ? Promise.resolve("")
          : Promise.resolve(undefined),
    );
    const seen: SessionLifecycleEvent[] = [];
    setSessionLifecycleHook((e) => seen.push(e));
    const id = useSessionStore.getState().openTab(hostA);
    await vi.advanceTimersByTimeAsync(0);
    const s1 = useSessionStore.getState().sessions[0];
    expect(s1.status).toBe("connected");
    expect(s1.rustId).toBe("pty-r1");
    expect(currentEpoch(s1)).toBe(1);
    const t1 = captureAiTarget(s1);
    expect(isAiTargetLive(t1, useSessionStore.getState())).toBe(true);

    // 断线 → 自动重连成功（新 rustId）
    useSessionStore.getState().onSessionClosed({ id: "pty-r1", reason: "closed" });
    await vi.advanceTimersByTimeAsync(reconnectDelayMs(1));
    const s2 = useSessionStore.getState().sessions[0];
    expect(s2.rustId).toBe("pty-r2");
    expect(currentEpoch(s2)).toBe(2);
    // 旧目标必死（rustId + epoch 双失配）；新捕获即活
    expect(isAiTargetLive(t1, useSessionStore.getState())).toBe(false);
    expect(isAiTargetLive(captureAiTarget(s2), useSessionStore.getState())).toBe(true);
    // 首连与重连成功各派发一次 reconnected（代数变化即通知；首连时消费方
    // 无既有目标，是 no-op）
    expect(seen.map((e) => e.type)).toEqual(["reconnected", "reconnected"]);
    expect(seen[1].session.id).toBe(id);
    expect(seen[1].session.rustId).toBe("pty-r2");
  });

  it("shell_exit：rustId 清空 + epoch +1（评审 I-1）、closed 事件、不重连（SSH 路径）", async () => {
    mockedInvoke.mockImplementation((cmd: string) =>
      cmd === "attach_host_session"
        ? Promise.resolve("pty-shell")
        : cmd === "set_session_encoding"
          ? Promise.resolve("")
          : Promise.resolve(undefined),
    );
    const seen: SessionLifecycleEvent[] = [];
    setSessionLifecycleHook((e) => seen.push(e));
    const id = useSessionStore.getState().openTab(hostA);
    await vi.advanceTimersByTimeAsync(0);
    const t1 = captureAiTarget(useSessionStore.getState().sessions[0]);
    expect(isAiTargetLive(t1, useSessionStore.getState())).toBe(true);
    seen.length = 0;

    useSessionStore.getState().onSessionClosed({ id: "pty-shell", reason: "shell_exit" });
    const s = useSessionStore.getState().sessions[0];
    expect(s.status).toBe("connected"); // 既有钉住行为：标签/状态保留、不重连
    expect(s.rustId).toBeNull(); // 评审 I-1：rustId 就地清空——死会话三面（解析/捕获/存活）一起失效
    expect(currentEpoch(s)).toBe(2); // 代数 +1 保留：旧连接时代确实终结
    const stAfter = useSessionStore.getState();
    expect(isAiTargetLive(t1, stAfter)).toBe(false);
    // 评审 I-1 正面：聚焦解析排除死会话、捕获拒绝（不得再产出「看似活」的目标）
    expect(resolveFocusedTerminal(stAfter)).toBeNull();
    expect(() => captureAiTarget(s)).toThrow();
    expect(seen).toEqual([{ type: "closed", session: expect.objectContaining({ id }) }]);
    // 零效应侧：没有安排重连（attach 只有过首连一次）、attempt 仍 0
    expect(s.attempt).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(attachCalls()).toHaveLength(1);
  });

  it("shell_exit（分屏子 pane）：该 pane 三面即死、聚焦解析排除（不回退根）；兄弟零效应", async () => {
    mockedInvoke.mockImplementation((cmd: string) =>
      cmd === "attach_host_session"
        ? Promise.resolve(`pty-${Math.random()}`)
        : Promise.resolve(undefined),
    );
    const lifecycle: SessionLifecycleEvent[] = [];
    setSessionLifecycleHook((e) => lifecycle.push(e));
    const tab = useSessionStore.getState().openTab(hostA);
    await vi.advanceTimersByTimeAsync(0);
    useSessionStore.getState().splitPane(tab, "row");
    await vi.advanceTimersByTimeAsync(0);
    const st0 = useSessionStore.getState();
    const paneId = st0.activePane[tab]; // splitPane 聚焦新 pane
    const pane = st0.sessions.find((s) => s.id === paneId)!;
    const root = st0.sessions.find((s) => s.id === tab)!;
    const rootTarget = captureAiTarget(root);
    const paneTarget = captureAiTarget(pane);
    lifecycle.length = 0;

    useSessionStore.getState().onSessionClosed({ id: pane.rustId!, reason: "shell_exit" });
    const st1 = useSessionStore.getState();
    const paneAfter = st1.sessions.find((s) => s.id === paneId)!;
    expect(paneAfter.rustId).toBeNull();
    // 聚焦 pane 即死 pane：解析 null（绝不回退根）；捕获拒绝；旧目标死
    expect(resolveFocusedTerminal(st1)).toBeNull();
    expect(() => captureAiTarget(paneAfter)).toThrow();
    expect(isAiTargetLive(paneTarget, st1)).toBe(false);
    expect(lifecycle.map((e) => `${e.type}:${e.session.id}`)).toEqual([
      `closed:${paneId}`,
    ]);
    // 兄弟（根）零效应：目标仍 live、rustId 原样；聚焦移交后照常解析
    expect(isAiTargetLive(rootTarget, st1)).toBe(true);
    expect(st1.sessions.find((s) => s.id === tab)?.rustId).toBe(root.rustId);
    useSessionStore.getState().setActivePane(tab, tab);
    expect(resolveFocusedTerminal(useSessionStore.getState())?.id).toBe(tab);
  });

  it("shell_exit 迟到重复事件：rustId 已清 → 按「未知会话」忽略（不重复 bump / 不重复派发）", async () => {
    mockedInvoke.mockResolvedValue("pty-dup");
    const seen: SessionLifecycleEvent[] = [];
    setSessionLifecycleHook((e) => seen.push(e));
    useSessionStore.getState().openTab(hostA);
    await vi.advanceTimersByTimeAsync(0);
    seen.length = 0; // 首连的 reconnected 不在本次断言面
    useSessionStore.getState().onSessionClosed({ id: "pty-dup", reason: "shell_exit" });
    expect(useSessionStore.getState().sessions[0].rustId).toBeNull();
    expect(currentEpoch(useSessionStore.getState().sessions[0])).toBe(2);
    expect(seen).toHaveLength(1);
    // 迟到重复通知：rustId 反查不到 → 静默
    useSessionStore.getState().onSessionClosed({ id: "pty-dup", reason: "shell_exit" });
    expect(currentEpoch(useSessionStore.getState().sessions[0])).toBe(2);
    expect(seen).toHaveLength(1);
  });

  it("closeTab：根 + 每 pane 各派发一个 closed；纪要钩子行为不回归", async () => {
    mockedInvoke.mockImplementation((cmd: string) =>
      cmd === "attach_host_session"
        ? Promise.resolve(`pty-${Math.random()}`)
        : cmd === "set_session_encoding"
          ? Promise.resolve("")
          : Promise.resolve(undefined),
    );
    const lifecycle: SessionLifecycleEvent[] = [];
    const ended: SessionEndInfo[] = [];
    setSessionLifecycleHook((e) => lifecycle.push(e));
    setSessionEndHook((info) => ended.push(info));
    const tab = useSessionStore.getState().openTab(hostA);
    await vi.advanceTimersByTimeAsync(0);
    useSessionStore.getState().splitPane(tab, "row");
    await vi.advanceTimersByTimeAsync(0);
    const liveIds = useSessionStore.getState().sessions.map((s) => s.id).sort();
    expect(liveIds).toHaveLength(2);
    lifecycle.length = 0;
    ended.length = 0;

    useSessionStore.getState().closeTab(tab);
    expect(lifecycle.map((e) => e.type)).toEqual(["closed", "closed"]);
    expect(lifecycle.map((e) => e.session.id).sort()).toEqual(liveIds);
    // 纪要路径不回归：closeTab 仍逐会话派发（Task 7 裁定）
    expect(ended.map((s) => s.id).sort()).toEqual(liveIds);
  });

  it("closePane（子 pane）：closed 生命周期必须通知；不触发纪要（emitSessionEnded）", async () => {
    mockedInvoke.mockImplementation((cmd: string) =>
      cmd === "attach_host_session"
        ? Promise.resolve(`pty-${Math.random()}`)
        : cmd === "set_session_encoding"
          ? Promise.resolve("")
          : Promise.resolve(undefined),
    );
    const lifecycle: SessionLifecycleEvent[] = [];
    const ended: SessionEndInfo[] = [];
    setSessionLifecycleHook((e) => lifecycle.push(e));
    setSessionEndHook((info) => ended.push(info));
    const tab = useSessionStore.getState().openTab(hostA);
    await vi.advanceTimersByTimeAsync(0);
    useSessionStore.getState().splitPane(tab, "row");
    await vi.advanceTimersByTimeAsync(0);
    const paneId = useSessionStore.getState().activePane[tab];
    expect(paneId).not.toBe(tab);
    lifecycle.length = 0;
    ended.length = 0;

    useSessionStore.getState().closePane(paneId);
    expect(lifecycle).toEqual([
      { type: "closed", session: expect.objectContaining({ id: paneId }) },
    ]);
    // 关键零效应侧：pane 关闭不生成纪要（既有裁定），只通知 AI 清理
    expect(ended).toEqual([]);

    // 随后关标签：根会话照常双路径（纪要 + 生命周期）；lifecycle 里此时是
    // [pane, root] 两条 closed，纪要只有根一条
    useSessionStore.getState().closeTab(tab);
    expect(lifecycle.map((e) => e.session.id)).toEqual([paneId, tab]);
    expect(ended.map((s) => s.id)).toEqual([tab]);
  });

  it("disconnect：disconnected 事件 + rustId 清空即目标死", async () => {
    mockedInvoke.mockResolvedValue("pty-d");
    const seen: SessionLifecycleEvent[] = [];
    setSessionLifecycleHook((e) => seen.push(e));
    const id = useSessionStore.getState().openTab(hostA);
    await vi.advanceTimersByTimeAsync(0);
    const t1 = captureAiTarget(useSessionStore.getState().sessions[0]);
    seen.length = 0;

    useSessionStore.getState().disconnect(id);
    expect(seen).toEqual([
      { type: "disconnected", session: expect.objectContaining({ id }) },
    ]);
    expect(useSessionStore.getState().sessions[0].rustId).toBeNull();
    expect(isAiTargetLive(t1, useSessionStore.getState())).toBe(false);
    // 零效应侧：只此一个事件（不与纪要路径耦合、无重复派发）
    expect(seen).toHaveLength(1);
  });

  it("forceNew 同主机双标签：两个目标各自存活、互不串扰；聚焦解析随 activeId", async () => {
    mockedInvoke.mockImplementation((cmd: string) =>
      cmd === "attach_host_session" ? Promise.resolve(`pty-${Math.random()}`) : Promise.resolve(undefined),
    );
    const t1 = useSessionStore.getState().openTab(hostA, { forceNew: true });
    await vi.advanceTimersByTimeAsync(0);
    const t2 = useSessionStore.getState().openTab(hostA, { forceNew: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(t1).not.toBe(t2);
    const st = useSessionStore.getState();
    const s1 = st.sessions.find((s) => s.id === t1)!;
    const s2 = st.sessions.find((s) => s.id === t2)!;
    expect(s1.hostId).toBe(s2.hostId); // 同主机
    const target1 = captureAiTarget(s1);
    const target2 = captureAiTarget(s2);
    expect(target1.paneSessionId).toBe(t1);
    expect(target2.paneSessionId).toBe(t2);
    // 双活：B 聚焦时 A 的目标依然 live（存活 ≠ 聚焦）
    expect(isAiTargetLive(target1, useSessionStore.getState())).toBe(true);
    expect(isAiTargetLive(target2, useSessionStore.getState())).toBe(true);
    expect(resolveFocusedTerminal(useSessionStore.getState())?.id).toBe(t2);
    // 切回 A：解析跟随 activeId，绝不漂到 B
    useSessionStore.getState().setActive(t1);
    expect(resolveFocusedTerminal(useSessionStore.getState())?.id).toBe(t1);
    // A 断开只杀 A 的目标，B 不连坐
    useSessionStore.getState().disconnect(t1);
    expect(isAiTargetLive(target1, useSessionStore.getState())).toBe(false);
    expect(isAiTargetLive(target2, useSessionStore.getState())).toBe(true);
  });

  it("未注入钩子（null）：全路径静默 no-op", async () => {
    mockedInvoke.mockResolvedValue("pty-q");
    const id = useSessionStore.getState().openTab(hostA);
    await vi.advanceTimersByTimeAsync(0);
    expect(() => {
      useSessionStore.getState().onSessionClosed({ id: "pty-q", reason: "shell_exit" });
      useSessionStore.getState().disconnect(id);
      useSessionStore.getState().closeTab(id);
    }).not.toThrow();
  });

  it("钩子异常不反噬状态机（closeTab 照常收尾）", async () => {
    mockedInvoke.mockResolvedValue("pty-boom");
    setSessionLifecycleHook(() => {
      throw new Error("lifecycle boom");
    });
    const id = useSessionStore.getState().openTab(hostA);
    await vi.advanceTimersByTimeAsync(0);
    expect(() => useSessionStore.getState().closeTab(id)).not.toThrow();
    expect(useSessionStore.getState().sessions).toHaveLength(0);
    expect(mockedInvoke).toHaveBeenCalledWith("drop_session", { id: "pty-boom" });
  });
});
