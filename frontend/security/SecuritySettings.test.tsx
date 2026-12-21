// SecuritySettings 组件测试（T11）：模式面分派（keyring 显示升级入口 / password
// 显示立即锁定 + 自动锁定配置）、升级向导三步（校验 → 进度事件 → 完成计数）、
// 安全配置改动写 settings（Rust 拒绝时回落）。
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { invoke } from "@tauri-apps/api/core";

// 词典断言用中文：在 import 前钉住 navigator.language（i18n 实例按它初始化）。
vi.hoisted(() => {
  Object.defineProperty(window.navigator, "language", {
    value: "zh-CN",
    configurable: true,
  });
});

type ProgressHandler = (e: { payload: { done: number; total: number } }) => void;
let progressHandler: ProgressHandler | null = null;

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
// 版本号取自 Tauri runtime（getVersion）——侧栏品牌卡与「关于」分区同源
vi.mock("@tauri-apps/api/app", () => ({ getVersion: () => Promise.resolve("9.9.9") }));
// vault API 面：McpSettings 的 effect 会调 relayPath()（Tauri 环境外无实现 →
// .then 报错污染渲染树）。本文件只关心设置分区本身，故给个空实现。
vi.mock("../vault/api", async () => {
  const actual = await vi.importActual<typeof import("../vault/api")>("../vault/api");
  return {
    ...actual,
    vaultApi: {
      ...actual.vaultApi,
      mcp: { ...actual.vaultApi.mcp, relayPath: () => Promise.resolve("") },
    },
  };
});
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn((_event: string, handler: ProgressHandler) => {
    progressHandler = handler;
    return Promise.resolve(() => {
      progressHandler = null;
    });
  }),
}));

import "../i18n";
import { useOrbStore } from "../ai/orbStore";
import { ThemeProvider } from "../theme/ThemeContext";
import { SecuritySettings, THEME_CHOICES, type SettingsPane } from "./SecuritySettings";
import { resetVaultLockStoreForTest, useVaultLockStore } from "./VaultLockStore";

// Ask Ottr 悬浮球（ask-ottr-orb Task 4）：mock orbStore（真实 zustand 壳 +
// spy 动作）——断言面 = 开关读写走 store、重置钮调 resetPosition，不真连
// vault（本文件既有 invoke mock 未列 settings_set 时的行为各测自定）。
vi.mock("../ai/orbStore", async () => {
  const { create } = await import("zustand");
  const useOrbStore = create(() => ({
    enabled: null as boolean | null,
    position: null as unknown,
    setEnabled: (v: boolean) => useOrbStore.setState({ enabled: v }),
    setPosition: () => {},
    resetPosition: vi.fn(),
  }));
  return { useOrbStore };
});

const mockedInvoke = invoke as unknown as Mock;

function renderDialog() {
  return render(
    <ThemeProvider>
      <SecuritySettings open onClose={() => {}} />
    </ThemeProvider>,
  );
}

/** 开关重演（rerender）：close → reopen（退场动画窗的 160ms 快速重开路径）。 */
function reopenDialog(ui: ReturnType<typeof renderDialog>) {
  ui.rerender(
    <ThemeProvider>
      <SecuritySettings open={false} onClose={() => {}} />
    </ThemeProvider>,
  );
  ui.rerender(
    <ThemeProvider>
      <SecuritySettings open onClose={() => {}} />
    </ThemeProvider>,
  );
}

function seedMode(mode: "keyring" | "password", locked = false) {
  useVaultLockStore.setState({ phase: locked ? "locked" : "unlocked", mode, error: null });
}

beforeEach(() => {
  mockedInvoke.mockReset();
  progressHandler = null;
  resetVaultLockStoreForTest();
  // Ask Ottr 悬浮球 mock 面复位（重置钮 spy + 未加载态）
  (useOrbStore.getState().resetPosition as unknown as Mock).mockClear();
  useOrbStore.setState({ enabled: null, position: null });
  localStorage.clear();
  // jsdom 无 matchMedia（ThemeProvider 的 system 主题探测需要）
  vi.stubGlobal(
    "matchMedia",
    vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("侧栏品牌卡的版本号（2026-11-03 用户实机发现：这里曾写死 v1.5.19，与关于页对不上）", () => {
  it("与「关于」分区同源：都取 getVersion 的真实版本，不写死字面量", async () => {
    render(
      <ThemeProvider>
        <SecuritySettings open onClose={() => {}} />
      </ThemeProvider>,
    );
    await waitFor(() => {
      expect(screen.getByTestId("brand-version").textContent).toContain("v9.9.9");
    });
    // 源码里不得再有写死的版本号字面量
    const src = readFileSync(
      `${process.cwd()}/frontend/security/SecuritySettings.tsx`,
      "utf8",
    );
    expect(src).not.toMatch(/v1\.\d+\.\d+ · 稳定版/);
  });
});

describe("侧栏导航键盘上下键（2026-11-07 用户反馈）", () => {
  it("打开设置即自动落焦到侧栏当前项（↑/↓ 立即可用，不需鼠标点一下）", async () => {
    seedMode("keyring");
    renderDialog();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId("settings-nav-general")),
    );
    // 落焦后 ↑/↓ 直接生效。
    fireEvent.keyDown(screen.getByTestId("settings-nav-general"), { key: "ArrowDown" });
    expect(screen.getByTestId("settings-nav-security").getAttribute("aria-selected")).toBe("true");
  });

  it("ArrowDown 移到下一项并立即切档、焦点跟随（选择跟随焦点）", () => {
    seedMode("keyring");
    renderDialog();
    fireEvent.keyDown(screen.getByTestId("settings-nav-general"), { key: "ArrowDown" });
    expect(screen.getByTestId("settings-nav-security").getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(screen.getByTestId("settings-nav-security"));
    expect((screen.getByTestId("security-section") as HTMLElement).hidden).toBe(false);
    expect((screen.getByTestId("general-section") as HTMLElement).hidden).toBe(true);
  });

  it("ArrowUp 从首项回绕到末项；ArrowDown 从末项回绕到首项；Home/End 跳首尾", () => {
    seedMode("keyring");
    renderDialog();
    fireEvent.keyDown(screen.getByTestId("settings-nav-general"), { key: "ArrowUp" });
    expect(screen.getByTestId("settings-nav-about").getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(screen.getByTestId("settings-nav-about"));
    fireEvent.keyDown(screen.getByTestId("settings-nav-about"), { key: "ArrowDown" });
    expect(screen.getByTestId("settings-nav-general").getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(screen.getByTestId("settings-nav-general"), { key: "End" });
    expect(screen.getByTestId("settings-nav-about").getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(screen.getByTestId("settings-nav-about"), { key: "Home" });
    expect(screen.getByTestId("settings-nav-general").getAttribute("aria-selected")).toBe("true");
  });

  it("roving tabindex：选中项 0 可 Tab 进入，其余 -1 不进 Tab 序", () => {
    seedMode("keyring");
    renderDialog();
    expect(screen.getByTestId("settings-nav-general").tabIndex).toBe(0);
    expect(screen.getByTestId("settings-nav-security").tabIndex).toBe(-1);
    fireEvent.click(screen.getByTestId("settings-nav-about"));
    expect(screen.getByTestId("settings-nav-about").tabIndex).toBe(0);
    expect(screen.getByTestId("settings-nav-general").tabIndex).toBe(-1);
  });

  it("搜索隐藏的项被跳过：只剩「安全」可见时 ArrowDown 不落到隐藏的相邻项", () => {
    seedMode("keyring");
    renderDialog();
    fireEvent.change(screen.getByTestId("settings-search-input"), {
      target: { value: "安全" },
    });
    expect(screen.getByTestId("settings-nav-security").style.display).not.toBe("none");
    expect(screen.getByTestId("settings-nav-general").style.display).toBe("none");
    fireEvent.keyDown(screen.getByTestId("settings-nav-security"), { key: "ArrowDown" });
    expect(screen.getByTestId("settings-nav-security").getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(screen.getByTestId("settings-nav-security"));
  });

  it("选中项被搜索隐藏时，第一个可见项接棒成为 Tab 停靠点", () => {
    seedMode("keyring");
    renderDialog();
    fireEvent.click(screen.getByTestId("settings-nav-about"));
    fireEvent.change(screen.getByTestId("settings-search-input"), {
      target: { value: "安全" },
    });
    expect(screen.getByTestId("settings-nav-security").tabIndex).toBe(0);
    expect(screen.getByTestId("settings-nav-about").tabIndex).toBe(-1);
  });

  it("搜索框里的上下键保持原生光标行为，不切分区", () => {
    seedMode("keyring");
    renderDialog();
    const input = screen.getByTestId("settings-search-input");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getByTestId("settings-nav-general").getAttribute("aria-selected")).toBe("true");
    expect((screen.getByTestId("general-section") as HTMLElement).hidden).toBe(false);
  });

  // 2026-11-08 审计 B4/B5 回归：关闭时清搜索词 + 退场动画期快速重开仍落焦。
  // 此前搜索词跨开合残留——残留词把落焦目标 display:none 掉后 el.focus()
  // 必失败，rAF 重试 10 帧静默放弃 → 重开即落焦失效、↑↓ 不可用。
  it("关闭清空搜索词：重开后全部导航项可见且落焦恢复（B4/B5）", async () => {
    seedMode("keyring");
    const ui = renderDialog();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId("settings-nav-general")),
    );
    fireEvent.change(screen.getByTestId("settings-search-input"), {
      target: { value: "安全" },
    });
    expect(screen.getByTestId("settings-nav-general").style.display).toBe("none");

    // 开 → 关 → 开（close 重置块会在 open=false 那次渲染清搜索词）
    reopenDialog(ui);
    expect((screen.getByTestId("settings-search-input") as HTMLInputElement).value).toBe("");
    expect(screen.getByTestId("settings-nav-general").style.display).not.toBe("none");
    // 落焦重跑（open 入依赖）：重开后焦点回到侧栏当前项
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId("settings-nav-general")),
    );
  });
});

describe("SecuritySettings", () => {
  it("窗口状态记忆：开关回读真实值；切换写 window_state_set_remember", async () => {
    seedMode("keyring");
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "window_state_get") {
        return Promise.resolve({ rememberSize: false, maximized: false, x: null, y: null, width: null, height: null });
      }
      if (cmd === "settings_get") return Promise.resolve(null);
      return Promise.reject(new Error(cmd));
    });
    renderDialog();
    const toggle = await screen.findByTestId("window-remember-toggle") as HTMLInputElement;
    await waitFor(() => expect(toggle.checked).toBe(false));
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(mockedInvoke.mock.calls.some(([cmd, args]) =>
        cmd === "window_state_set_remember" && (args as { enabled: boolean }).enabled === true,
      )).toBe(true),
    );
  });

  it("keyring 模式：钥匙链徽标 + 升级入口；无「立即锁定」、无自动锁定配置", async () => {
    seedMode("keyring");
    renderDialog();
    await waitFor(() => expect(screen.getByTestId("vault-mode").textContent).toContain("系统钥匙链"));
    expect(screen.getByTestId("start-upgrade")).toBeTruthy();
    expect(screen.queryByTestId("lock-now")).toBeNull();
    expect(screen.queryByTestId("autolock-select")).toBeNull();
    // 剪贴板配置两种模式都有（复制动作在 keyring 模式同样存在）
    await waitFor(() => expect(screen.getByTestId("clipboard-select")).toBeTruthy());
  });

  it("password 模式：主密码徽标 + 立即锁定 + 自动锁定配置", async () => {
    seedMode("password");
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "settings_get") return Promise.resolve(null);
      return Promise.reject(new Error(cmd));
    });
    renderDialog();
    await waitFor(() => expect(screen.getByTestId("vault-mode").textContent).toContain("主密码"));
    expect(screen.getByTestId("lock-now")).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("autolock-select")).toBeTruthy());
    expect(screen.queryByTestId("start-upgrade")).toBeNull();
  });

  it("向导校验：短密码 / 两次不一致本地拦截，不发起升级", async () => {
    seedMode("keyring");
    renderDialog();
    fireEvent.click(screen.getByTestId("start-upgrade"));
    fireEvent.change(screen.getByTestId("wizard-password"), { target: { value: "short" } });
    fireEvent.change(screen.getByTestId("wizard-confirm"), { target: { value: "short" } });
    fireEvent.click(screen.getByTestId("wizard-start"));
    await waitFor(() =>
      expect(screen.getByTestId("wizard-error").textContent).toContain("至少 8 位"),
    );
    fireEvent.change(screen.getByTestId("wizard-password"), { target: { value: "long enough 1" } });
    fireEvent.click(screen.getByTestId("wizard-start"));
    await waitFor(() =>
      expect(screen.getByTestId("wizard-error").textContent).toContain("两次输入不一致"),
    );
    expect(
      mockedInvoke.mock.calls.filter(([cmd]) => cmd === "vault_upgrade_to_master_password"),
    ).toHaveLength(0);
  });

  // BL-202：长度口径必须与 Rust 侧权威校验（ottr-vault store.rs
  // MASTER_PASSWORD_MIN_LEN，`chars().count()` = Unicode 码点数）同语义。
  // JS `"😀".length` 是 UTF-16 码元数（增补平面字符 = 2），4 个 emoji 的
  // `.length` 恰为 8——旧口径会放行、后端再以「至少 8 位」拒绝（前端预检
  // 与权威门卫各说各话）。码点口径（[...password].length）下它必须本地拦截。
  it("向导校验：增补平面字符按码点计数——4 个 emoji（UTF-16 长度恰 8）本地拦截", async () => {
    seedMode("keyring");
    renderDialog();
    fireEvent.click(screen.getByTestId("start-upgrade"));
    const fourEmoji = "😀😀😀😀"; // 4 码点 / 8 UTF-16 码元
    expect(fourEmoji.length).toBe(8); // 守住本例与旧口径的分歧前提
    fireEvent.change(screen.getByTestId("wizard-password"), { target: { value: fourEmoji } });
    fireEvent.change(screen.getByTestId("wizard-confirm"), { target: { value: fourEmoji } });
    fireEvent.click(screen.getByTestId("wizard-start"));
    await waitFor(() =>
      expect(screen.getByTestId("wizard-error").textContent).toContain("至少 8 位"),
    );
    expect(
      mockedInvoke.mock.calls.filter(([cmd]) => cmd === "vault_upgrade_to_master_password"),
    ).toHaveLength(0);
  });

  it("向导完成：升级命令携密码、进度事件驱动计数、完成页展示字段数并翻模式", async () => {
    seedMode("keyring");
    let resolveUpgrade: ((v: { fields: number; dropped: string[] }) => void) | undefined;
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "settings_get") return Promise.resolve(null);
      if (cmd === "vault_upgrade_to_master_password") {
        return new Promise<{ fields: number; dropped: string[] }>((resolve) => {
          resolveUpgrade = resolve;
        });
      }
      return Promise.reject(new Error(cmd));
    });
    renderDialog();
    fireEvent.click(screen.getByTestId("start-upgrade"));
    fireEvent.change(screen.getByTestId("wizard-password"), { target: { value: "correct horse" } });
    fireEvent.change(screen.getByTestId("wizard-confirm"), { target: { value: "correct horse" } });
    fireEvent.click(screen.getByTestId("wizard-start"));

    // 进度事件（Rust ottr://reencrypt-progress）：2/4 → 文本即时更新
    await waitFor(() => expect(progressHandler).toBeTruthy());
    progressHandler!({ payload: { done: 2, total: 4 } });
    await waitFor(() =>
      expect(screen.getByTestId("wizard-progress-text").textContent).toBe("2/4"),
    );

    resolveUpgrade!({ fields: 4, dropped: [] });
    await waitFor(() => expect(screen.getByTestId("upgrade-done")).toBeTruthy());
    expect(screen.getByTestId("wizard-done-text").textContent).toContain("4");
    expect(mockedInvoke).toHaveBeenCalledWith("vault_upgrade_to_master_password", {
      password: "correct horse",
      dropUnreadable: false,
    });
  });

  // 2026-10-16 用户需求：升级遇历史坏字段（解密封失败）→ 向导给「丢弃并继续」
  // 选项——重试携 dropUnreadable=true，完成页点名被置空的字段。
  // 2026-11-08 起后端发「UNREADABLE_SEALED_FIELD + ASCII 明细」，前端按标记
  // 出本地化解释（此前整句中文 + 中文 includes 匹配，英文界面看中文）。
  it("解密封失败（UNREADABLE_SEALED_FIELD 标记）→ 本地化解释 + 丢弃并继续选项；重试携 dropUnreadable=true 且完成页点名", async () => {
    let failThenSucceed = true;
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "settings_get") return Promise.resolve(null);
      if (cmd === "vault_upgrade_to_master_password") {
        if (failThenSucceed) {
          failThenSucceed = false;
          return Promise.reject(
            new Error(
              "crypto error: UNREADABLE_SEALED_FIELD credentials.secret_enc row=1 sealed_bytes=35 open_err=aead::Error",
            ),
          );
        }
        return Promise.resolve({ fields: 3, dropped: ["credentials.secret_enc（行 1）"] });
      }
      return Promise.reject(new Error(cmd));
    });
    renderDialog();
    fireEvent.click(screen.getByTestId("start-upgrade"));
    fireEvent.change(screen.getByTestId("wizard-password"), { target: { value: "correct horse" } });
    fireEvent.change(screen.getByTestId("wizard-confirm"), { target: { value: "correct horse" } });
    fireEvent.click(screen.getByTestId("wizard-start"));
    const err = await waitFor(() => screen.getByTestId("wizard-error"));
    // 本地化解释上屏（含后端 ASCII 明细），不再是中文原句。
    expect(err.textContent).toContain("credentials.secret_enc row=1 sealed_bytes=35");
    expect(err.textContent).not.toContain("解密封失败：");
    expect(screen.queryByTestId("wizard-drop-continue")).toBeTruthy();

    fireEvent.click(screen.getByTestId("wizard-drop-continue"));
    await waitFor(() => expect(screen.getByTestId("upgrade-done")).toBeTruthy());
    // 成功路径随后会发 vault_security_status 刷新——按参数匹配而非「最后一次」
    expect(mockedInvoke).toHaveBeenCalledWith("vault_upgrade_to_master_password", {
      password: "correct horse",
      dropUnreadable: true,
    });
    const dropped = screen.getByTestId("wizard-dropped");
    expect(dropped.textContent).toContain("credentials.secret_enc");
  });

  it("升级失败：回第一步并展示错误（库原样未动，可重试）", async () => {
    seedMode("keyring");
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "settings_get") return Promise.resolve(null);
      if (cmd === "vault_upgrade_to_master_password") {
        return Promise.reject(new Error("crypto error: aead::Error"));
      }
      return Promise.reject(new Error(cmd));
    });
    renderDialog();
    fireEvent.click(screen.getByTestId("start-upgrade"));
    fireEvent.change(screen.getByTestId("wizard-password"), { target: { value: "correct horse" } });
    fireEvent.change(screen.getByTestId("wizard-confirm"), { target: { value: "correct horse" } });
    fireEvent.click(screen.getByTestId("wizard-start"));
    await waitFor(() =>
      expect(screen.getByTestId("wizard-error").textContent).toContain("aead::Error"),
    );
    // 回到第一步（密码输入框重新可见）
    expect(screen.getByTestId("wizard-password")).toBeTruthy();
  });

  it("配置改动写 settings：autolock=0（关闭）→ settings_set 载荷正确", async () => {
    seedMode("password");
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "settings_get") return Promise.resolve(null);
      if (cmd === "settings_set") return Promise.resolve(null);
      return Promise.reject(new Error(cmd));
    });
    renderDialog();
    const select = (await waitFor(() => screen.getByTestId("autolock-select"))) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("10")); // 缺省回显 10
    fireEvent.change(select, { target: { value: "0" } });
    await waitFor(() =>
      expect(mockedInvoke).toHaveBeenCalledWith("settings_set", {
        key: "security.autolock_minutes",
        value: 0,
      }),
    );
  });

  it("关窗到托盘（A12）：默认开（未设置）；取消勾选写 ui.close_to_tray=0", async () => {
    seedMode("password");
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "settings_get") return Promise.resolve(null);
      if (cmd === "settings_set") return Promise.resolve(null);
      return Promise.reject(new Error(cmd));
    });
    renderDialog();
    const toggle = (await waitFor(() =>
      screen.getByTestId("close-to-tray-toggle"),
    )) as HTMLInputElement;
    expect(toggle.checked).toBe(true); // 未设置 = 开（Rust 侧同口径）
    fireEvent.click(toggle);
    expect(toggle.checked).toBe(false);
    await waitFor(() =>
      expect(mockedInvoke).toHaveBeenCalledWith("settings_set", {
        key: "ui.close_to_tray",
        value: 0,
      }),
    );
  });

  it("关窗到托盘（A12）：ui.close_to_tray=0 回显关", async () => {
    seedMode("keyring");
    mockedInvoke.mockImplementation((cmd: string, args?: { key: string }) => {
      if (cmd === "settings_get") {
        return Promise.resolve(args?.key === "ui.close_to_tray" ? 0 : null);
      }
      if (cmd === "settings_set") return Promise.resolve(null);
      return Promise.reject(new Error(cmd));
    });
    renderDialog();
    const toggle = (await waitFor(() =>
      screen.getByTestId("close-to-tray-toggle"),
    )) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
  });

  it("shell 集成注入开关（T15 fix 1/5）：false 回显关；切换写 shell.integration 布尔；缺省回显开", async () => {
    seedMode("keyring");
    mockedInvoke.mockImplementation((cmd: string, args?: { key: string; value: unknown }) => {
      if (cmd === "settings_get") {
        return Promise.resolve(args?.key === "shell.integration" ? false : null);
      }
      if (cmd === "settings_set") return Promise.resolve(null);
      return Promise.reject(new Error(cmd));
    });
    renderDialog();
    // 存量 false → 回显关
    const toggle = (await waitFor(() =>
      screen.getByTestId("shell-integration-toggle"),
    )) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    // 切开 → settings_set 布尔 true
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(mockedInvoke).toHaveBeenCalledWith("settings_set", {
        key: "shell.integration",
        value: true,
      }),
    );

    // 缺省（settings_get 全 null）→ 回显开（Rust 侧缺省开同口径）
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "settings_get") return Promise.resolve(null);
      if (cmd === "settings_set") return Promise.resolve(null);
      return Promise.reject(new Error(cmd));
    });
    cleanup();
    renderDialog();
    const fresh = (await waitFor(() =>
      screen.getByTestId("shell-integration-toggle"),
    )) as HTMLInputElement;
    expect(fresh.checked).toBe(true);
  });

  it("手动锁定：vault_lock 调用 + store 落 locked", async () => {
    seedMode("password");
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "settings_get") return Promise.resolve(null);
      if (cmd === "vault_lock") return Promise.resolve(null);
      return Promise.reject(new Error(cmd));
    });
    renderDialog();
    fireEvent.click(await waitFor(() => screen.getByTestId("lock-now")));
    await waitFor(() => expect(useVaultLockStore.getState().phase).toBe("locked"));
    expect(mockedInvoke).toHaveBeenCalledWith("vault_lock");
  });

  // --- B9（Task 6）：主机指纹巡检 + sudo 自动填充 ---

  it("指纹巡检（B9）：缺省关；开启写布尔；出现间隔下拉并写间隔键", async () => {
    seedMode("keyring");
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "settings_get") return Promise.resolve(null);
      if (cmd === "settings_set") return Promise.resolve(null);
      return Promise.reject(new Error(cmd));
    });
    renderDialog();
    // 缺省 = 关（主动出网行为默认不开启）
    expect(screen.queryByTestId("hostkey-audit-interval-row")).toBeNull();
    const toggle = (await waitFor(() =>
      screen.getByTestId("hostkey-audit-toggle"),
    )) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(mockedInvoke).toHaveBeenCalledWith("settings_set", {
        key: "security.hostkey_audit_enabled",
        value: true,
      }),
    );
    // 开启后间隔下拉出现；改间隔写 settings（默认 24h=86400）
    const interval = (await waitFor(() =>
      screen.getByTestId("hostkey-audit-interval"),
    )) as HTMLSelectElement;
    expect(interval.value).toBe("86400");
    fireEvent.change(interval, { target: { value: "3600" } });
    await waitFor(() =>
      expect(mockedInvoke).toHaveBeenCalledWith("settings_set", {
        key: "security.hostkey_audit_interval_secs",
        value: 3600,
      }),
    );
  });

  // 巡检状态可见面（2026-10-13「Windows 静默空转」修复）：状态行渲染最近
  // 一轮快照；工具缺席 = 常驻提示；「立即巡检」调 audit_run 后刷新状态。
  it("巡检状态行：快照渲染 + 工具缺席提示 + 立即巡检刷新", async () => {
    seedMode("keyring");
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "settings_get") return Promise.resolve(null);
      if (cmd === "hostkey_audit_status") {
        return Promise.resolve({
          enabled: true,
          keyscan_available: false,
          last: { at: 1_700_000_000, checked: 0, changed: 0, error: "ssh-keyscan not found on PATH", available: false },
        });
      }
      if (cmd === "known_hosts_audit_run") {
        return Promise.reject(new Error("ssh-keyscan not found on PATH"));
      }
      return Promise.reject(new Error(cmd));
    });
    renderDialog();
    const status = await waitFor(() => screen.getByTestId("hostkey-audit-status-text"));
    // 工具缺席：状态行 = 缺席提示 + 常驻 hint
    expect(status.textContent).toContain("ssh-keyscan");
    expect(screen.getByTestId("hostkey-audit-unavailable-hint")).toBeTruthy();

    // 立即巡检：调 audit_run（失败被吞）→ 状态刷新
    fireEvent.click(screen.getByTestId("hostkey-audit-run"));
    await waitFor(() =>
      expect(mockedInvoke).toHaveBeenCalledWith("known_hosts_audit_run"),
    );
  });

  it("巡检状态行：可用态渲染检查/变更计数", async () => {
    seedMode("keyring");
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "settings_get") return Promise.resolve(null);
      if (cmd === "hostkey_audit_status") {
        return Promise.resolve({
          enabled: true,
          keyscan_available: true,
          last: { at: 1_700_000_000, checked: 3, changed: 1, error: null, available: true },
        });
      }
      return Promise.reject(new Error(cmd));
    });
    renderDialog();
    const status = await waitFor(() => screen.getByTestId("hostkey-audit-status-text"));
    expect(status.textContent).toContain("3");
    expect(status.textContent).toContain("1");
    expect(screen.queryByTestId("hostkey-audit-unavailable-hint")).toBeNull();
  });

  it("sudo 自动填充（B9）：keyring 模式隐藏（主密码模式限定）", async () => {
    seedMode("keyring");
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "settings_get") return Promise.resolve(null);
      return Promise.reject(new Error(cmd));
    });
    renderDialog();
    await waitFor(() => expect(screen.getByTestId("clipboard-select")).toBeTruthy());
    expect(screen.queryByTestId("sudo-autofill-row")).toBeNull();
  });

  it("sudo 自动填充（B9）：默认关；开启走确认框——取消保持关，确认才写 true", async () => {
    seedMode("password");
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "settings_get") return Promise.resolve(null);
      if (cmd === "settings_set") return Promise.resolve(null);
      return Promise.reject(new Error(cmd));
    });
    renderDialog();
    // 自动落焦（2026-11-07）的 rAF 首帧在 jsdom 里晚于测试动作——等它落定，
    // 循环在首次成功后自停，之后打开的确认框不会再被抢焦。
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId("settings-nav-general")),
    );
    const toggle = (await waitFor(() =>
      screen.getByTestId("sudo-autofill-toggle"),
    )) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    // 勾选 → 先弹确认框（风险说明），未确认不写 settings
    // jsdom 无 scrollIntoView（组件用 ?. 调用）——下桩记录调用（绕开
    // lib.dom 的重载签名，unknown 槽位直挂 vi.fn）
    const scrollSpy = vi.fn();
    (Element.prototype as unknown as { scrollIntoView?: unknown }).scrollIntoView =
      scrollSpy;
    fireEvent.click(toggle);
    await waitFor(() => expect(screen.getByTestId("sudo-autofill-dialog")).toBeTruthy());
    // 2026-10-15 用户反馈「点击无反应」事故防线：确认框插在长滚动页尾部，
    // 出现时必须滚动到可视区并聚焦——不能让用户以为开关坏了。
    expect(scrollSpy).toHaveBeenCalledWith({ behavior: "smooth", block: "center" });
    expect(document.activeElement).toBe(screen.getByTestId("sudo-autofill-dialog"));
    delete (Element.prototype as unknown as { scrollIntoView?: unknown }).scrollIntoView;
    // Phase 4 走查批：确认框必须预告「凭据不符会连续失败」——绑定的密码凭据
    // 与主机实际 sudo 密码不一致时，每轮 sudo 都会填错并被反复提示直至中止。
    // （本文件钉 zh-CN 词典，断言用中文。）
    expect(screen.getByTestId("sudo-autofill-dialog").textContent).toContain("连续填充失败");
    expect(
      mockedInvoke.mock.calls.filter(
        ([cmd, args]) => cmd === "settings_set" && (args as { key: string }).key === "security.sudo_autofill",
      ),
    ).toHaveLength(0);
    // 取消 → 开关保持关（写 false 是幂等的关闭语义）
    fireEvent.click(screen.getByTestId("sudo-autofill-cancel"));
    await waitFor(() => expect(screen.queryByTestId("sudo-autofill-dialog")).toBeNull());
    expect(toggle.checked).toBe(false);
    // 再勾选 → 确认 → 写 true、开关亮起
    fireEvent.click(toggle);
    await waitFor(() => expect(screen.getByTestId("sudo-autofill-dialog")).toBeTruthy());
    fireEvent.click(screen.getByTestId("sudo-autofill-accept"));
    await waitFor(() =>
      expect(mockedInvoke).toHaveBeenCalledWith("settings_set", {
        key: "security.sudo_autofill",
        value: true,
      }),
    );
    expect((screen.getByTestId("sudo-autofill-toggle") as HTMLInputElement).checked).toBe(true);
  });

  it("sudo 自动填充（B9）：已开启（settings true）回显开", async () => {
    seedMode("password");
    mockedInvoke.mockImplementation((cmd: string, args?: { key: string }) => {
      if (cmd === "settings_get") {
        return Promise.resolve(args?.key === "security.sudo_autofill" ? true : null);
      }
      return Promise.reject(new Error(cmd));
    });
    renderDialog();
    await waitFor(() =>
      expect((screen.getByTestId("sudo-autofill-toggle") as HTMLInputElement).checked).toBe(true),
    );
  });
});

// 降级向导（no-lock 任务）：password → keyring「切换到免密模式」——当前模式
// 为 password 才显示入口；输当前主密码确认 → 进度（ottr://reencrypt-progress
// 同款事件）→ 完成态（说明文案）；成功后模式翻 keyring（badge/入口随 store
// refreshStatus 翻转）；失败回确认步显错（库原样未动可重试）。
describe("SecuritySettings 降级向导（password → keyring）", () => {
  it("password 模式显示降级入口；keyring 模式不显示", async () => {
    seedMode("keyring");
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "settings_get") return Promise.resolve(null);
      return Promise.reject(new Error(cmd));
    });
    renderDialog();
    await waitFor(() => expect(screen.getByTestId("start-upgrade")).toBeTruthy());
    expect(screen.queryByTestId("start-downgrade")).toBeNull();

    cleanup();
    seedMode("password");
    renderDialog();
    await waitFor(() => expect(screen.getByTestId("start-downgrade")).toBeTruthy());
  });

  it("空密码本地拦截，不发起降级命令", async () => {
    seedMode("password");
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "settings_get") return Promise.resolve(null);
      return Promise.reject(new Error(cmd));
    });
    renderDialog();
    fireEvent.click(await waitFor(() => screen.getByTestId("start-downgrade")));
    fireEvent.click(screen.getByTestId("downgrade-confirm"));
    await waitFor(() =>
      expect(screen.getByTestId("downgrade-error").textContent).toContain("请输入主密码"),
    );
    expect(
      mockedInvoke.mock.calls.filter(([cmd]) => cmd === "vault_downgrade_to_keychain"),
    ).toHaveLength(0);
  });

  it("成功路径：命令携密码、进度事件驱动计数、完成页说明、模式翻 keyring", async () => {
    seedMode("password");
    let resolveDowngrade: (() => void) | undefined;
    mockedInvoke.mockImplementation((cmd: string, args?: { password?: string }) => {
      if (cmd === "settings_get") return Promise.resolve(null);
      if (cmd === "vault_downgrade_to_keychain") {
        expect(args?.password).toBe("correct horse");
        return new Promise<void>((resolve) => {
          resolveDowngrade = resolve;
        });
      }
      if (cmd === "vault_security_status") {
        return Promise.resolve({ mode: "keyring", locked: false });
      }
      return Promise.reject(new Error(cmd));
    });
    renderDialog();
    fireEvent.click(await waitFor(() => screen.getByTestId("start-downgrade")));
    fireEvent.change(screen.getByTestId("downgrade-password"), {
      target: { value: "correct horse" },
    });
    fireEvent.click(screen.getByTestId("downgrade-confirm"));

    // 进度事件（Rust ottr://reencrypt-progress）：1/3 → 文本即时更新
    await waitFor(() => expect(progressHandler).toBeTruthy());
    progressHandler!({ payload: { done: 1, total: 3 } });
    await waitFor(() =>
      expect(screen.getByTestId("downgrade-progress-text").textContent).toBe("1/3"),
    );

    resolveDowngrade!();
    await waitFor(() => expect(screen.getByTestId("downgrade-done")).toBeTruthy());
    // 完成态说明文案：免密 + 安全性依赖本机账户。
    expect(screen.getByTestId("downgrade-done-text").textContent).toContain("钥匙链");
    expect(screen.getByTestId("downgrade-done-text").textContent).toContain("本机");
    // 模式翻转经 store refreshStatus：badge 变钥匙链、锁定/降级入口消失、升级入口回归。
    await waitFor(() =>
      expect(screen.getByTestId("vault-mode").textContent).toContain("系统钥匙链"),
    );
    expect(screen.queryByTestId("lock-now")).toBeNull();
    expect(screen.queryByTestId("start-downgrade")).toBeNull();
    expect(screen.getByTestId("start-upgrade")).toBeTruthy();
    expect(mockedInvoke).toHaveBeenCalledWith("vault_downgrade_to_keychain", {
      password: "correct horse",
    });
  });

  it("失败路径（密码错）：回确认步并展示错误，可重试", async () => {
    seedMode("password");
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "settings_get") return Promise.resolve(null);
      if (cmd === "vault_downgrade_to_keychain") {
        return Promise.reject(new Error("master password is incorrect"));
      }
      return Promise.reject(new Error(cmd));
    });
    renderDialog();
    fireEvent.click(await waitFor(() => screen.getByTestId("start-downgrade")));
    fireEvent.change(screen.getByTestId("downgrade-password"), {
      target: { value: "wrong password" },
    });
    fireEvent.click(screen.getByTestId("downgrade-confirm"));
    await waitFor(() =>
      expect(screen.getByTestId("downgrade-error").textContent).toContain(
        "master password is incorrect",
      ),
    );
    expect(screen.getByTestId("downgrade-password")).toBeTruthy();
    expect(screen.queryByTestId("downgrade-done")).toBeNull();
  });
});

// theme-suite T2.4：主题选择从三选段控改网格卡片——七主题（含跟随系统卡），
// 每卡主题名 + 迷你色板预览条 + radio 选中态 aria；点击即切换并持久化。
describe("SecuritySettings 主题网格（theme-suite T2）", () => {
  it("主题卡齐全（= THEME_CHOICES 全集）；当前模式 aria-checked；点 OLED 即切（data-theme=oled）并写 vault", async () => {
    seedMode("keyring");
    renderDialog();
    for (const id of THEME_CHOICES) {
      expect(screen.getByTestId(`theme-card-${id}`)).toBeTruthy();
    }
    expect(screen.getByTestId("theme-card-system").getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("theme-card-oled").getAttribute("aria-checked")).toBe("false");

    fireEvent.click(screen.getByTestId("theme-card-oled"));
    expect(document.documentElement.dataset.theme).toBe("oled");
    expect(screen.getByTestId("theme-card-oled").getAttribute("aria-checked")).toBe("true");
    await waitFor(() =>
      expect(mockedInvoke).toHaveBeenCalledWith("settings_set", { key: "ui.theme", value: "oled" }),
    );
    localStorage.removeItem("ottr.settings.theme");
  });

  it("主题名走 settings.themes.* 词典：中文环境显示水域家族新名「深渊/溪岸/雨窗」（2026-10-16 更名）", async () => {
    seedMode("keyring");
    renderDialog();
    const grid = screen.getByTestId("theme-grid");
    expect(grid.textContent).toContain("深渊");
    expect(grid.textContent).toContain("溪岸");
    expect(grid.textContent).toContain("雨窗");
    expect(grid.textContent).toContain("跟随系统");
  });

  it("主题网格下方不再有旧名 → 新名的更名提示（2026-12-21 设置页统一版式：过渡期的映射提示取消，网格里直接用新名）", async () => {
    seedMode("keyring");
    renderDialog();
    expect(screen.queryByTestId("theme-rename-hint")).toBeNull();
    // 浅色 / 深色两种主题下都不出现
    const grid = screen.getByTestId("theme-grid");
    expect(grid.textContent).not.toContain("原亮色");
    expect(grid.textContent).not.toContain("原雾镜");
  });

  it("迷你色板预览条：每卡 4 个色块（纯 CSS，aria-hidden）", async () => {
    seedMode("keyring");
    renderDialog();
    const preview = screen.getByTestId("theme-card-verdant").querySelector(".theme-card-preview")!;
    expect(preview.getAttribute("aria-hidden")).toBe("true");
    expect(preview.querySelectorAll("i").length).toBe(4);
  });
});

describe("定向分区消费（2026-10-13 修复：initialPane 此前从未被消费）", () => {
  it("initialPane=ai 打开即落 AI 分区（工具菜单「AI 设置」回归钉）", () => {
    render(
      <ThemeProvider>
        <SecuritySettings open initialPane="ai" onClose={() => {}} />
      </ThemeProvider>,
    );
    expect((screen.getByTestId("ai-pane") as HTMLElement).hidden).toBe(false);
    expect((screen.getByTestId("security-section") as HTMLElement).hidden).toBe(true);
  });

  it("initialPane=null = 默认通用区（2026-10-14 裁定：通用排第一、设置打开落地通用）", () => {
    render(
      <ThemeProvider>
        <SecuritySettings open initialPane={null} onClose={() => {}} />
      </ThemeProvider>,
    );
    expect((screen.getByTestId("general-section") as HTMLElement).hidden).toBe(false);
    expect((screen.getByTestId("ai-pane") as HTMLElement).hidden).toBe(true);
  });

  it("页签序：通用第一、关于最后（2026-10-14 用户裁定「走最佳实践」防漂移）", () => {
    const { container } = render(
      <ThemeProvider>
        <SecuritySettings open initialPane={null} onClose={() => {}} />
      </ThemeProvider>,
    );
    const tabs = Array.from(
      container.querySelectorAll('[data-testid="settings-nav"] [role="tab"]'),
    ) as HTMLElement[];
    expect(tabs[0].getAttribute("data-testid")).toBe("settings-nav-general");
    expect(tabs[tabs.length - 1].getAttribute("data-testid")).toBe("settings-nav-about");
  });
});

describe("关于分区的博客地址（2026-10-29 用户需求；2026-10-31 单独成行 + 分别标记）", () => {
  it("博客/项目各占一行且带标签（裸 URL 并排无法自明）；仓库链接仍在", () => {
    render(
      <ThemeProvider>
        <SecuritySettings open initialPane="about" onClose={() => {}} />
      </ThemeProvider>,
    );
    const card = screen.getByTestId("about-card");
    const blog = screen.getByTestId("about-blog");
    expect(blog.getAttribute("href")).toBe("https://www.huluohu.com");
    expect(blog.textContent).toContain("www.huluohu.com");
    expect(blog.getAttribute("target")).toBe("_blank");
    expect(blog.getAttribute("rel")).toBe("noreferrer");
    // 博客在独立链接区（.about-links），不在作者/许可元信息行内
    expect(blog.closest(".about-links")).toBeTruthy();
    expect(blog.closest(".about-meta")).toBeNull();
    // 标签在链接**之前**同行（Ottr 原生左对齐行式语言，非右对齐孤块）
    const blogLine = blog.closest(".about-link-line") as Element;
    expect(blogLine.querySelector(".about-link-label")?.textContent).toBe("博客");
    const afdian = screen.getByTestId("about-afdian");
    expect(afdian.getAttribute("href")).toBe("https://afdian.com/a/huluohu");
    expect(afdian.textContent).toContain("afdian.com/a/huluohu");
    expect(afdian.getAttribute("target")).toBe("_blank");
    expect(afdian.getAttribute("rel")).toBe("noreferrer");
    const afdianLine = afdian.closest(".about-link-line") as Element;
    expect(afdianLine.querySelector(".about-link-label")?.textContent).toBe("支持 Ottr");
    // 赞助是本页唯一主动作 → 行上带强调标记
    expect(afdianLine.classList.contains("about-link-primary")).toBe(true);
    const repo = card.querySelector('a[href="https://github.com/huluohu/Ottr"]') as Element;
    expect(repo).toBeTruthy();
    const repoLabel = repo.closest(".about-link-line")?.querySelector(".about-link-label");
    expect(repoLabel?.textContent).toBe("项目");
    const issues = card.querySelector('a[href="https://github.com/huluohu/Ottr/issues"]') as Element;
    expect(issues).toBeTruthy();
    // 顺序：网站在仓库之前
    expect(
      blog.compareDocumentPosition(repo) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});

describe("SecuritySettings Snapzy 风格侧边栏（品牌徽标卡片与搜索）", () => {
  it("渲染正统 Ottr 官方品牌卡片与设置搜索框", () => {
    render(
      <ThemeProvider>
        <SecuritySettings open onClose={() => {}} />
      </ThemeProvider>,
    );
    expect(screen.getByTestId("settings-brand-banner")).toBeTruthy();
    expect(screen.getByTestId("settings-search-input")).toBeTruthy();
  });

  it("搜索输入实时过滤匹配分区", () => {
    render(
      <ThemeProvider>
        <SecuritySettings open onClose={() => {}} />
      </ThemeProvider>,
    );
    const searchInput = screen.getByTestId("settings-search-input");
    fireEvent.change(searchInput, { target: { value: "外观" } });

    expect(screen.getByTestId("settings-nav-appearance").style.display).not.toBe("none");
    expect(screen.getByTestId("settings-nav-security").style.display).toBe("none");
  });
});

describe("SecuritySettings：Ask Ottr 悬浮球行（ask-ottr-orb Task 4）", () => {
  it("开关镜像 store：enabled=true 显示开，切换即调 setEnabled（乐观镜像翻转）", () => {
    seedMode("keyring");
    useOrbStore.setState({ enabled: true, position: null });
    renderDialog();
    const toggle = screen.getByTestId("ask-ottr-orb-toggle");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);
    // mock 面的 setEnabled = setState 镜像：翻转即「setEnabled 已被行触发」
    expect(useOrbStore.getState().enabled).toBe(false);
  });

  it("enabled 未加载（null）：显示按默认开（checked），交互暂禁（disabled）", () => {
    seedMode("keyring");
    useOrbStore.setState({ enabled: null });
    renderDialog();
    const toggle = screen.getByTestId("ask-ottr-orb-toggle") as HTMLInputElement;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(toggle.disabled).toBe(true);
  });

  it("重置位置按钮：点击恰调一次 resetPosition", () => {
    seedMode("keyring");
    useOrbStore.setState({ enabled: true });
    renderDialog();
    fireEvent.click(screen.getByTestId("orb-reset-position"));
    expect(useOrbStore.getState().resetPosition as unknown as Mock).toHaveBeenCalledTimes(1);
  });
});

// --- 设置页统一版式（2026-12-21 用户需求「每个页签下的设置项合理分组、优化
// 样式，现在看着很乱」）：通用与安全两个页签先做样板——每个页签由若干分组
// 组成，分组 = 小标题行 + 卡片；原来单摆浮搁的按钮并进所属的行或小标题。 ---
// 组名旁可能带 ⓘ（它的无障碍文字是一个 i），不算进组名
const groupTitleText = (h: Element) =>
  Array.from(h.childNodes)
    .filter((n) => !(n instanceof Element && n.classList.contains("info-hint")))
    .map((n) => n.textContent ?? "")
    .join("")
    .trim();

describe("设置页统一版式：通用与安全", () => {
  // 未选中的页签带 hidden 属性，按角色查不到——直接数分组小标题
  const groupTitles = (sectionTestId: string) =>
    Array.from(
      screen
        .getByTestId(sectionTestId)
        .querySelectorAll(".settings-group-title"),
    ).map(groupTitleText);
  it("通用页分成三组：语言 / 窗口 / 终端；开关各归其组", async () => {
    renderDialog();
    await waitFor(() => expect(screen.getByTestId("clipboard-select")).toBeTruthy());
    expect(groupTitles("general-section")).toEqual(["语言", "窗口", "终端"]);
    expect(screen.getByTestId("general-group-language").contains(screen.getByTestId("language-select"))).toBe(true);
    const windowGroup = screen.getByTestId("general-group-window");
    expect(windowGroup.contains(screen.getByTestId("close-to-tray-row"))).toBe(true);
    expect(windowGroup.contains(screen.getByTestId("window-remember-row"))).toBe(true);
    expect(windowGroup.contains(screen.getByTestId("shell-integration-row"))).toBe(false);
    const terminalGroup = screen.getByTestId("general-group-terminal");
    expect(terminalGroup.contains(screen.getByTestId("shell-integration-row"))).toBe(true);
    expect(terminalGroup.contains(screen.getByTestId("recording-save-dir-row"))).toBe(true);
  });

  it("安全页分成三组：锁定 / 指纹巡检 / 密码与剪贴板；升级入口并入「密钥模式」一行", async () => {
    seedMode("keyring");
    renderDialog();
    await waitFor(() => expect(screen.getByTestId("vault-mode").textContent).toContain("系统钥匙链"));
    expect(groupTitles("security-section")).toEqual(["锁定", "指纹巡检", "密码与剪贴板"]);
    const modeRow = screen.getByTestId("vault-mode");
    expect(modeRow.contains(screen.getByTestId("start-upgrade"))).toBe(true);
    const lockGroup = screen.getByTestId("security-group-lock");
    expect(lockGroup.contains(modeRow)).toBe(true);
    const auditGroup = screen.getByTestId("security-group-hostkey");
    expect(auditGroup.contains(screen.getByTestId("hostkey-audit-row"))).toBe(true);
    expect(auditGroup.contains(screen.getByTestId("hostkey-audit-status"))).toBe(true);
    expect(screen.getByTestId("security-group-secrets").contains(screen.getByTestId("clipboard-select"))).toBe(true);
  });

  it("主密码模式：「立即锁定」在「锁定」组的小标题右侧，降级入口并入「密钥模式」一行，自动锁定与 sudo 各归其组", async () => {
    seedMode("password");
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "settings_get") return Promise.resolve(null);
      return Promise.reject(new Error(cmd));
    });
    renderDialog();
    await waitFor(() => expect(screen.getByTestId("lock-now")).toBeTruthy());
    const lockGroup = screen.getByTestId("security-group-lock");
    expect(lockGroup.querySelector(".settings-group-actions")?.contains(screen.getByTestId("lock-now"))).toBe(true);
    expect(screen.getByTestId("vault-mode").contains(screen.getByTestId("start-downgrade"))).toBe(true);
    expect(lockGroup.contains(screen.getByTestId("autolock-select"))).toBe(true);
    await waitFor(() => expect(screen.getByTestId("sudo-autofill-row")).toBeTruthy());
    expect(screen.getByTestId("security-group-secrets").contains(screen.getByTestId("sudo-autofill-row"))).toBe(true);
  });

  it("巡检状态行隶属巡检开关行：紧跟其后、不另起一条设置", async () => {
    seedMode("keyring");
    renderDialog();
    const status = await screen.findByTestId("hostkey-audit-status");
    expect(status.classList.contains("settings-sub")).toBe(true);
    expect(status.previousElementSibling?.getAttribute("data-testid")).toBe("hostkey-audit-row");
    expect(status.contains(screen.getByTestId("hostkey-audit-run"))).toBe(true);
  });
});

describe("定向打开时的落焦（2026-12-21 设置页统一版式走查时发现）", () => {
  it("initialPane=ai：焦点落在「智能」导航项，而不是第一项「通用」", async () => {
    render(
      <ThemeProvider>
        <SecuritySettings open initialPane="ai" onClose={() => {}} />
      </ThemeProvider>,
    );
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("settings-nav-ai")));
  });

  it("普通打开（initialPane=null）：焦点仍在第一项「通用」", async () => {
    render(
      <ThemeProvider>
        <SecuritySettings open initialPane={null} onClose={() => {}} />
      </ThemeProvider>,
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId("settings-nav-general")),
    );
  });
});

describe("设置页统一版式：外观与关于", () => {
  const groupTitles = (sectionTestId: string) =>
    Array.from(
      screen.getByTestId(sectionTestId).querySelectorAll(".settings-group-title"),
    ).map(groupTitleText);

  it("外观页分成三组：主题 / 悬浮球 / 终端；导入配色并入配色行；主题改名提示已移除", async () => {
    seedMode("keyring");
    renderDialog();
    await waitFor(() => expect(screen.getByTestId("terminal-theme-row")).toBeTruthy());
    expect(groupTitles("appearance-section")).toEqual(["主题", "悬浮球", "终端"]);
    const theme = screen.getByTestId("appearance-group-theme");
    expect(theme.contains(screen.getByTestId("theme-grid"))).toBe(true);
    expect(theme.contains(screen.getByTestId("otty-moments-row"))).toBe(true);
    expect(screen.queryByTestId("theme-rename-hint")).toBeNull();
    const orb = screen.getByTestId("appearance-group-orb");
    expect(orb.contains(screen.getByTestId("ask-ottr-orb-row"))).toBe(true);
    expect(orb.contains(screen.getByTestId("orb-reset-row"))).toBe(true);
    const terminal = screen.getByTestId("appearance-group-terminal");
    for (const id of [
      "terminal-theme-row",
      "terminal-font-row",
      "terminal-font-size-row",
      "terminal-screen-reader-row",
    ]) {
      expect(terminal.contains(screen.getByTestId(id))).toBe(true);
    }
    expect(screen.getByTestId("terminal-theme-row").contains(screen.getByTestId("terminal-theme-import"))).toBe(true);
  });

  it("悬浮球「位置」行：名称是「位置」，按钮是「重置位置」（不再名称与按钮同一句话）", () => {
    seedMode("keyring");
    renderDialog();
    expect(screen.getByTestId("orb-reset-row").querySelector(".settings-label span")?.textContent).toBe("位置");
    expect(screen.getByTestId("orb-reset-position").textContent).toBe("重置位置");
  });

  it("关于页：品牌块与四条外链同在一张卡片里、外链各占一行（标签在前、链接在后）；更新自成一个分组，「检查更新」在小标题右侧", async () => {
    render(
      <ThemeProvider>
        <SecuritySettings open initialPane="about" onClose={() => {}} />
      </ThemeProvider>,
    );
    expect(screen.getByTestId("about-section").querySelector(".settings-pane-title")?.textContent).toBe("关于");
    const card = await screen.findByTestId("about-card");
    expect(card.classList.contains("settings-card")).toBe(true);
    const links = screen.getByTestId("about-support-group");
    // 品牌块在上、外链四行在下，同属一张卡片
    expect(card.contains(links)).toBe(true);
    const brand = card.querySelector(".settings-card-pad");
    expect(brand!.compareDocumentPosition(links) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const labels = Array.from(links.querySelectorAll(".about-link-label")).map((e) => e.textContent);
    expect(labels).toEqual(["博客", "项目", "报告错误", "支持 Ottr"]);
    const update = await screen.findByTestId("update-group");
    expect(update.querySelector(".settings-group-title")?.textContent).toBe("更新");
    expect(update.querySelector(".settings-group-actions")?.contains(screen.getByTestId("update-check-button"))).toBe(true);
    expect(update.contains(screen.getByTestId("update-auto-check-row"))).toBe(true);
  });
});

describe("设置页统一版式：九个页签的页标题", () => {
  it("每个页签都有且只有一行页标题，文字与左侧选中的导航项一致", () => {
    seedMode("keyring");
    const panes: SettingsPane[] = [
      "general",
      "security",
      "sync",
      "alerts",
      "mcp",
      "appearance",
      "shortcuts",
      "ai",
      "about",
    ];
    for (const pane of panes) {
      const { unmount } = render(
        <ThemeProvider>
          <SecuritySettings open initialPane={pane} onClose={() => {}} />
        </ThemeProvider>,
      );
      const shown = document.getElementById(`settings-pane-${pane}`);
      expect(shown, `页签 ${pane} 没有渲染`).toBeTruthy();
      expect(shown!.hidden, `页签 ${pane} 没有显示`).toBe(false);
      const titles = Array.from(shown!.querySelectorAll("h3.settings-pane-title")).map((h) =>
        h.textContent?.trim(),
      );
      const nav = screen.getByTestId(`settings-nav-${pane}`);
      expect(nav.getAttribute("aria-selected"), `页签 ${pane} 的导航项没有选中`).toBe("true");
      expect(titles, `页签 ${pane} 的页标题`).toEqual([nav.textContent?.trim()]);
      unmount();
    }
  });
});
