// 两类连接问询**跨类**共用一个模态槽的排队与交接测试（2026-12-04 全项目
// 审计）。
//
// 场景：批量连接/并发首连时，A 主机首次连接要确认主机密钥（host-key 问询），
// B 主机要输验证码（交互式认证问询）——两类问询先后到达。弹窗只有一个槽，
// 原实现各看各的单槽：认证问询一到就把显示中的密钥确认挤下去，而密钥确认框
// 被顶掉后**永不重回**，那条连接只能等 Rust 侧 60s 超时按拒绝收尾——用户眼里
// 是「没让我确认就连不上」。钉住：
//   1. 一类显示中，另一类到达 → 排队等待，不顶掉对方；
//   2. 显示中的走完（裁定/作答/超时/关标签）→ 等待中的那一类自动顶上；
//   3. 两类都空 → 槽位释放。
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { invoke } from "@tauri-apps/api/core";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  Channel: class {
    onmessage: ((m: unknown) => void) | null = null;
  },
}));

import { useSessionStore, type Session } from "./SessionStore";
import { useModalStore } from "../ui/modalStore";
import type { Host } from "../vault/api";

const hostA: Host = {
  id: 1,
  name: "bastion-a",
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
const hostB: Host = { ...hostA, id: 2, name: "db-01", address: "10.0.0.2" };

const mockedInvoke = invoke as unknown as Mock;

function seedSession(id: string, host: Host): Session {
  const session: Session = {
    id,
    kind: "ssh",
    hostId: host.id,
    hostName: host.name,
    address: host.address,
    port: host.port,
    username: host.username,
    protocol: "ssh",
    jumpChainId: null,
    status: "connecting",
    rustId: null,
    attempt: 0,
    lastError: null,
    nextRetryAt: null,
    paneOf: null,
    encoding: "utf-8",
    encodingOverride: "utf-8",
    encodingHint: null,
    isProduction: false,
  };
  useSessionStore.setState((st) => ({ sessions: [...st.sessions, session], activeId: id }));
  return session;
}

const keyAsk = (host_id: number, fingerprint: string) => ({
  host_id,
  host_name: host_id === 1 ? "bastion-a" : "db-01",
  fingerprint,
  kind: "first" as const,
});

const promptPayload = (ask_id: string, host_id: number) => ({
  ask_id,
  host_id,
  host_name: host_id === 1 ? "bastion-a" : "db-01",
  credential_id: 42,
  prompts: [{ text: "Verification code:", suggestion: "123456" }],
});

function resetAsks() {
  useSessionStore.setState({
    sessions: [],
    activeId: null,
    hostKeyAsk: null,
    hostKeyAskQueue: [],
    promptAsk: null,
    promptAskQueue: [],
  });
  useModalStore.setState({ active: null });
}

beforeEach(() => {
  mockedInvoke.mockReset();
  mockedInvoke.mockResolvedValue(null);
  resetAsks();
});

afterEach(resetAsks);

describe("host-key 确认与交互式认证跨类共用一个弹窗槽", () => {
  it("密钥确认显示中，认证问询到达：排队等待，不顶掉确认框", () => {
    seedSession("tab-a", hostA);
    seedSession("tab-b", hostB);

    useSessionStore.getState().onHostKeyAsk(keyAsk(1, "SHA256:abc"));
    expect(useModalStore.getState().active).toBe("hostKey");

    useSessionStore.getState().onPromptAsk(promptPayload("7:1", 2));
    const st = useSessionStore.getState();
    expect(st.hostKeyAsk).toMatchObject({ fingerprint: "SHA256:abc" });
    expect(st.promptAsk).toBeNull();
    expect(st.promptAskQueue).toEqual([expect.objectContaining({ ask_id: "7:1" })]);
    expect(useModalStore.getState().active).toBe("hostKey");
  });

  it("裁定完密钥确认：等待中的认证问询自动顶上；作答后槽位释放", async () => {
    seedSession("tab-a", hostA);
    seedSession("tab-b", hostB);
    useSessionStore.getState().onHostKeyAsk(keyAsk(1, "SHA256:abc"));
    useSessionStore.getState().onPromptAsk(promptPayload("7:1", 2));

    await useSessionStore.getState().decideHostKey(true);
    expect(mockedInvoke).toHaveBeenCalledWith("host_key_decision", {
      hostId: 1,
      fingerprint: "SHA256:abc",
      accept: true,
    });
    const st = useSessionStore.getState();
    expect(st.hostKeyAsk).toBeNull();
    expect(st.promptAsk).toMatchObject({ ask_id: "7:1" });
    expect(st.promptAskQueue).toEqual([]);
    expect(useModalStore.getState().active).toBe("promptAsk");

    await useSessionStore.getState().answerPrompt(["123456"]);
    expect(mockedInvoke).toHaveBeenCalledWith("kbd_interactive_answer", {
      askId: "7:1",
      answers: ["123456"],
    });
    expect(useSessionStore.getState().promptAsk).toBeNull();
    expect(useModalStore.getState().active).toBeNull();
  });

  it("反向：认证问询显示中，密钥确认到达 → 排队；作答后确认框顶上", async () => {
    seedSession("tab-a", hostA);
    seedSession("tab-b", hostB);
    useSessionStore.getState().onPromptAsk(promptPayload("7:1", 1));
    useSessionStore.getState().onHostKeyAsk(keyAsk(2, "SHA256:def"));

    let st = useSessionStore.getState();
    expect(st.promptAsk).toMatchObject({ ask_id: "7:1" });
    expect(st.hostKeyAsk).toBeNull();
    expect(st.hostKeyAskQueue).toEqual([expect.objectContaining({ fingerprint: "SHA256:def" })]);
    expect(useModalStore.getState().active).toBe("promptAsk");

    await useSessionStore.getState().answerPrompt(["123456"]);
    st = useSessionStore.getState();
    expect(st.promptAsk).toBeNull();
    expect(st.hostKeyAsk).toMatchObject({ fingerprint: "SHA256:def" });
    expect(useModalStore.getState().active).toBe("hostKey");
  });

  it("显示中的密钥确认超时被摘：等待中的认证问询顶上（不被一起带走）", () => {
    seedSession("tab-a", hostA);
    seedSession("tab-b", hostB);
    useSessionStore.getState().onHostKeyAsk(keyAsk(1, "SHA256:abc"));
    useSessionStore.getState().onPromptAsk(promptPayload("7:1", 2));

    useSessionStore
      .getState()
      .onHostKeyTimeout({ host_id: 1, host_name: "bastion-a", fingerprint: "SHA256:abc", seconds: 60 });
    const st = useSessionStore.getState();
    expect(st.hostKeyAsk).toBeNull();
    expect(st.promptAsk).toMatchObject({ ask_id: "7:1" });
    expect(useModalStore.getState().active).toBe("promptAsk");
  });

  it("关掉显示中确认框的标签：回拒绝；另一标签等待中的认证问询顶上", () => {
    const idA = seedSession("tab-a", hostA).id;
    seedSession("tab-b", hostB);
    useSessionStore.getState().onHostKeyAsk(keyAsk(1, "SHA256:abc"));
    useSessionStore.getState().onPromptAsk(promptPayload("7:1", 2));

    useSessionStore.getState().closeTab(idA);
    expect(mockedInvoke).toHaveBeenCalledWith("host_key_decision", {
      hostId: 1,
      fingerprint: "SHA256:abc",
      accept: false,
    });
    const st = useSessionStore.getState();
    expect(st.hostKeyAsk).toBeNull();
    expect(st.promptAsk).toMatchObject({ ask_id: "7:1" });
    expect(useModalStore.getState().active).toBe("promptAsk");
  });

  it("关掉的只是等待中问询的标签：显示中的确认框不受影响", () => {
    seedSession("tab-a", hostA);
    const idB = seedSession("tab-b", hostB).id;
    useSessionStore.getState().onHostKeyAsk(keyAsk(1, "SHA256:abc"));
    useSessionStore.getState().onPromptAsk(promptPayload("7:1", 2));

    useSessionStore.getState().closeTab(idB);
    const st = useSessionStore.getState();
    expect(st.hostKeyAsk).toMatchObject({ fingerprint: "SHA256:abc" });
    expect(st.promptAsk).toBeNull();
    expect(st.promptAskQueue).toEqual([]);
    expect(useModalStore.getState().active).toBe("hostKey");
  });

  it("无关时刻不抢槽位：另一弹窗叠在确认框上时，关别的标签不会把它顶掉", () => {
    seedSession("tab-a", hostA);
    seedSession("tab-b", hostB);
    useSessionStore.getState().onHostKeyAsk(keyAsk(1, "SHA256:abc"));
    // 用户从托盘菜单打开了设置（叠在确认框上）
    useModalStore.setState({ active: "settings" });

    useSessionStore.getState().closeTab("tab-b");
    expect(useModalStore.getState().active).toBe("settings");
  });
});
