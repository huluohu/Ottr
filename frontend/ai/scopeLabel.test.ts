// AI 面板头部的目标名：本地会话显示「本机」，远程显示 user@host。
import { beforeEach, describe, expect, it } from "vitest";
import i18n from "../i18n";
import type { AiScope } from "./sessionApi";
import { aiScopeHeading } from "./scopeLabel";

function scope(over: Partial<AiScope>): AiScope {
  return {
    paneSessionId: "pane-local",
    rootTabId: "pane-local",
    rustId: "pty-local",
    connectionEpoch: 1,
    kind: "local",
    hostId: null,
    scopeId: "scope-1",
    endpoint: "local",
    username: null,
    local: null,
    ...over,
  };
}

beforeEach(async () => {
  await i18n.changeLanguage("zh-CN");
});

describe("aiScopeHeading", () => {
  it("本地会话 → 「本机」（不再显示英文 local）", () => {
    expect(aiScopeHeading(scope({ local: { os: "macos", shell: "zsh" } }))).toBe("本机");
  });

  it("远程会话 → user@host；没有用户名时只有地址", () => {
    expect(
      aiScopeHeading(
        scope({ kind: "ssh", hostId: 7, endpoint: "10.0.0.1:22", username: "deploy" }),
      ),
    ).toBe("deploy@10.0.0.1:22");
    expect(
      aiScopeHeading(scope({ kind: "ssh", hostId: 7, endpoint: "10.0.0.1:22" })),
    ).toBe("10.0.0.1:22");
  });
});
