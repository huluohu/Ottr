// SudoAutofill 测试（B9 裁定 #3）：检测正则（含真夹具金样提示串）、跨 chunk
// 拼接、冷却折叠、reset；触发链（取密 → 延迟 → 填充）与缺口分派。
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  FILL_DELAY_MS,
  SUDO_COOLDOWN_MS,
  SudoPromptDetector,
  runSudoAutofill,
  sudoFillText,
} from "./SudoAutofill";

afterEach(() => {
  vi.useRealTimers();
});

describe("SudoPromptDetector", () => {
  // 真夹具金样：desktop/tests/sudo_fixture.rs 实测的逐字提示
  // （ssh -tt spike@127.0.0.1 'sudo -S true' 的 PTY 流原样字节）。
  const FIXTURE_PROMPT = "[sudo] password for spike: ";

  it("真夹具金样提示命中；命令回显等噪声不命中", () => {
    const d = new SudoPromptDetector();
    expect(d.feed(FIXTURE_PROMPT, 1_000)).toBe(true);
    const d2 = new SudoPromptDetector();
    expect(d2.feed("sudo -S true\r\n", 1_000)).toBe(false);
    expect(d2.feed("$ ls -la\r\nottr README.md\r\n", 1_000)).toBe(false);
    expect(d2.feed("export SUDO_PROMPT_TESTING=1\r\n", 1_000)).toBe(false);
  });

  it("跨 chunk 拼接：提示串被传输切片也能命中", () => {
    const d = new SudoPromptDetector();
    const parts = ["[su", "do] pass", "word for s", "pike: "];
    const results = parts.map((p, i) => d.feed(p, 1_000 + i));
    expect(results).toEqual([false, false, false, true]);
  });

  it("变体：无用户名形 / 大写 SUDO / 多空白", () => {
    for (const line of ["[sudo] password: ", "[SUDO] Password for spike :", "[sudo]  password   for  ops:"]) {
      const d = new SudoPromptDetector();
      expect(d.feed(line, 1_000), line).toBe(true);
    }
  });

  it("多语言提示命中（2026-12-05：此前只认英文，中文等系统的服务器永不触发）", () => {
    const prompts = [
      "[sudo] muniu 的密码：", // zh-CN（全角冒号）
      "[sudo] muniu 的密碼：", // zh-TW
      "[sudo] 密码：", // zh 旧版无用户名形
      "[sudo] muniu のパスワード:", // ja
      "[sudo] muniu의 암호:", // ko
      "[sudo] Mot de passe de muniu : ", // fr
      "[sudo] Passwort für muniu:", // de
      "[sudo] contraseña para muniu:", // es
      "[sudo] senha para muniu:", // pt-BR
      "[sudo] пароль для muniu:", // ru
    ];
    for (const line of prompts) {
      const d = new SudoPromptDetector();
      expect(d.feed(`${line}`, 1_000), line).toBe(true);
      // 跨 chunk 切在多字节字符中间（传输按字节切片、解码后按字符拼）
      const d2 = new SudoPromptDetector();
      const half = Math.floor(line.length / 2);
      expect(d2.feed(line.slice(0, half), 1_000), line).toBe(false);
      expect(d2.feed(line.slice(half), 1_001), line).toBe(true);
    }
  });

  it("多语言不放宽误判面：含 [sudo] 的普通输出/日志行不命中（误判 = 明文密码进终端）", () => {
    const noise = [
      "[sudo] password policy: see /etc/sudoers\n",
      "[sudo] Error password is: \n",
      "[sudo] muniu : command not allowed ; TTY=pts/0\n",
      "[sudo] 密码错误次数：3\n",
      "[sudo] muniu 的密码错误次数：3\n",
      "Nov  5 09:00:00 host sudo:  muniu : TTY=pts/0 ; COMMAND=/bin/ls\n",
      "[sudo] muniu : 1 incorrect password attempt\n",
    ];
    for (const line of noise) {
      const d = new SudoPromptDetector();
      expect(d.feed(line, 1_000), line).toBe(false);
    }
  });

  it("冷却窗内重复命中折叠为 false；窗外再次提示（错密重试）再触发", () => {
    const d = new SudoPromptDetector();
    expect(d.feed(FIXTURE_PROMPT, 1_000)).toBe(true);
    expect(d.feed(FIXTURE_PROMPT, 1_000 + SUDO_COOLDOWN_MS - 1)).toBe(false);
    expect(d.feed(FIXTURE_PROMPT, 1_000 + SUDO_COOLDOWN_MS)).toBe(true);
  });

  it("blocked 命中清账（I-2 回归）：冷却内的陈旧 tail 不再随后续输出块再触发", () => {
    const d = new SudoPromptDetector();
    expect(d.feed(FIXTURE_PROMPT, 1_000)).toBe(true); // 真命中 → 填充
    // 2s 内误命中（输出里又出现提示样文本）：blocked，但 tail 必须清
    expect(d.feed(FIXTURE_PROMPT, 1_500)).toBe(false);
    // 冷却过期后任意无关输出进来：陈旧 tail 已清，不得再次触发
    // （否则 = 明文密码打进用户当前的普通提示符）
    expect(d.feed("user@host:~$ ls\r\n", 1_000 + SUDO_COOLDOWN_MS + 1)).toBe(false);
    // 错密重试不破坏：sudo 的**完整**提示随后 chunk 重达 → 照常触发
    expect(d.feed(FIXTURE_PROMPT, 1_000 + SUDO_COOLDOWN_MS + 2)).toBe(true);
  });

  it("reset 清账：重连后历史缓冲不再命中", () => {
    const d = new SudoPromptDetector();
    d.feed("…[sudo] password for spike: ", 1_000);
    d.reset();
    expect(d.feed("", 5_000)).toBe(false);
  });

  it("长噪声滚动后提示仍在 200 字符窗口内", () => {
    const d = new SudoPromptDetector();
    d.feed("x".repeat(5_000), 1_000);
    expect(d.feed(FIXTURE_PROMPT, 1_500)).toBe(true);
  });
});

describe("sudoFillText / runSudoAutofill", () => {
  it("填充串 = 密码 + 回车（单次写）", () => {
    expect(sudoFillText("spike-pass")).toBe("spike-pass\n");
  });

  it("触发链：取密 → 延迟 → 填充（延迟 ≥ FILL_DELAY_MS，等 sudo tcsetattr）", async () => {
    vi.useFakeTimers();
    const filled: string[] = [];
    const t0 = Date.now();
    let nowAtFill = 0;
    const p = runSudoAutofill({
      getSecret: async () => "spike-pass",
      fill: (text) => {
        nowAtFill = Date.now();
        filled.push(text);
      },
    });
    // sleep 未到点：尚未填充
    await vi.advanceTimersByTimeAsync(FILL_DELAY_MS - 1);
    expect(filled).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await p).toBe(true);
    expect(filled).toEqual(["spike-pass\n"]);
    expect(nowAtFill - t0).toBeGreaterThanOrEqual(FILL_DELAY_MS);
  });

  it("取密 null（gate 链缺口）不填充；空串走 onSkip(empty-secret)", async () => {
    const skips: string[] = [];
    const filled: string[] = [];
    const fill = (t: string) => filled.push(t);
    expect(
      await runSudoAutofill({ getSecret: async () => null, fill, onSkip: (r) => skips.push(r) }),
    ).toBe(false);
    expect(
      await runSudoAutofill({ getSecret: async () => "", fill, onSkip: (r) => skips.push(r) }),
    ).toBe(false);
    expect(skips).toEqual(["empty-secret"]);
    expect(filled).toEqual([]);
  });
});
