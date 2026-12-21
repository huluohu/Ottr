// AISettings 组件测试（T13）：provider CRUD（key 走 secrets）、测试连接、
// 脱敏配置（hostname 开关 + 自定义规则正则预检）、通用开关。
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
// 测试连接的端点侧：fetch mock（openai 兼容面非流式一发）
vi.stubGlobal(
  "fetch",
  vi.fn().mockResolvedValue(new Response('{"choices":[{"message":{"content":"pong"}}]}')),
);

import i18n from "../i18n";
import { AISettings } from "./AISettings";

const mockedInvoke = invoke as unknown as Mock;

const EXISTING = [
  {
    id: "p1",
    name: "DeepSeek",
    kind: "openai-compatible",
    baseURL: "https://api.deepseek.com",
    model: "deepseek-chat",
  },
];

function backendInvoke(cmd: string, args?: { key?: string }) {
  switch (cmd) {
    case "settings_get":
      if (args?.key === "ai_providers") return Promise.resolve(EXISTING);
      if (args?.key === "ai.enabled") return Promise.resolve(true);
      if (args?.key === "ai.summary.enabled") return Promise.resolve(true);
      if (args?.key === "redaction")
        return Promise.resolve({ hostname: true, custom: [] });
      if (args?.key === "ai.max_tokens") return Promise.resolve(1024);
      return Promise.resolve(null);
    case "secret_get":
      return Promise.resolve("sk-saved");
    case "secret_contains":
      return Promise.resolve(true);
    case "secret_set":
    case "secret_delete":
    case "settings_set":
      return Promise.resolve(null);
    default:
      return Promise.resolve(null);
  }
}

function mockBackend() {
  mockedInvoke.mockImplementation(backendInvoke);
}

/** 最近一次 settings_set 落库的 provider 列表里第二个（新建的那个）的 id。 */
function getLastProviderId(): string {
  const calls = mockedInvoke.mock.calls.filter(([c]) => c === "settings_set");
  const last = calls[calls.length - 1]?.[1] as { value: { id: string }[] } | undefined;
  return last?.value[last.value.length - 1].id ?? "";
}

afterEach(() => cleanup());
beforeEach(async () => {
  mockedInvoke.mockReset();
  await i18n.changeLanguage("zh-CN");
  mockBackend();
});

describe("provider 列表与 CRUD", () => {
  it("打开时载入 provider 列表（默认徽标在首项）", async () => {
    render(<AISettings open onClose={() => {}} />);
    await waitFor(() => {
      expect(screen.getByTestId("ai-provider-p1")).toBeTruthy();
    });
    expect(screen.getByTestId("ai-provider-p1").textContent).toContain("默认");
    expect(screen.getByTestId("ai-provider-p1").textContent).toContain("deepseek-chat");
  });

  it("mock kind provider 卡带「测试用」徽标；真实 kind 无徽标（批次三 T3，审计 16）", async () => {
    mockedInvoke.mockImplementation((cmd: string, args?: { key?: string }) => {
      if (cmd === "settings_get" && args?.key === "ai_providers") {
        return Promise.resolve([
          ...EXISTING,
          {
            id: "pm",
            name: "本地 Mock",
            kind: "mock",
            baseURL: "http://127.0.0.1:8080/v1",
            model: "mock-model",
          },
        ]);
      }
      return backendInvoke(cmd, args);
    });
    render(<AISettings open onClose={() => {}} />);
    await waitFor(() => {
      expect(screen.getByTestId("ai-provider-pm")).toBeTruthy();
    });
    expect(screen.getByTestId("ai-mock-badge-pm").textContent).toBe("测试用");
    // kind 摘要行显示 Mock（非「OpenAI 兼容」）
    expect(screen.getByTestId("ai-provider-pm").textContent).toContain("Mock（测试端点） · mock-model");
    // 真实 provider 无徽标
    expect(screen.queryByTestId("ai-mock-badge-p1")).toBeNull();
  });

  it("表单 kind 选 Mock：不自动填 baseURL（测试端点地址显式给）", async () => {
    render(<AISettings open onClose={() => {}} />);
    fireEvent.click(await screen.findByTestId("ai-add-provider"));
    fireEvent.change(screen.getByTestId("ai-field-kind"), { target: { value: "mock" } });
    expect((screen.getByTestId("ai-field-baseurl") as HTMLInputElement).value).toBe("");
    // 对照：切回 openai 兼容自动填官方端点（既有行为不回归）
    fireEvent.change(screen.getByTestId("ai-field-kind"), {
      target: { value: "openai-compatible" },
    });
    expect((screen.getByTestId("ai-field-baseurl") as HTMLInputElement).value).not.toBe("");
  });

  it("新增 provider（填 key）→ settings_set 全量 + secret_set 密封", async () => {
    render(<AISettings open onClose={() => {}} />);
    fireEvent.click(await screen.findByTestId("ai-add-provider"));
    fireEvent.change(screen.getByTestId("ai-field-name"), { target: { value: "Ollama 本地" } });
    fireEvent.click(screen.getByTestId("ai-preset-ollama"));
    fireEvent.change(screen.getByTestId("ai-field-model"), { target: { value: "qwen2.5:7b" } });
    fireEvent.change(screen.getByTestId("ai-field-apikey"), { target: { value: "sk-new" } });
    fireEvent.click(screen.getByTestId("ai-form-save"));
    await waitFor(() => {
      const setCall = mockedInvoke.mock.calls.find(([c]) => c === "settings_set");
      expect(setCall?.[1].value).toHaveLength(2);
      expect(setCall?.[1].value[1]).toMatchObject({ name: "Ollama 本地", baseURL: "http://localhost:11434/v1" });
    });
    const secretCall = mockedInvoke.mock.calls.find(([c]) => c === "secret_set");
    expect(secretCall?.[1].value).toBe("sk-new");
    expect(String(secretCall?.[1].key)).toMatch(/^ai\.apikey\.prov-/);
  });

  it("智谱预设：按钮渲染（i18n 展示名）+ 点击填 baseURL 与默认模型 glm-4-flash（BL-404 R5 前置）", async () => {
    render(<AISettings open onClose={() => {}} />);
    fireEvent.click(await screen.findByTestId("ai-add-provider"));
    // 预设按钮沿既有 ai-preset-{key} 形态自动出现；展示名走 i18n（zh：智谱 GLM）
    const btn = screen.getByTestId("ai-preset-zhipu");
    expect(btn.textContent).toBe("智谱 GLM");
    fireEvent.click(btn);
    expect((screen.getByTestId("ai-field-baseurl") as HTMLInputElement).value).toBe(
      "https://open.bigmodel.cn/api/paas/v4",
    );
    // 默认模型随手填（仅 draft.model 为空时；既有 preset 不带默认模型不受影响）
    expect((screen.getByTestId("ai-field-model") as HTMLInputElement).value).toBe("glm-4-flash");
    // 预设仅 baseURL/模型捷径，不含 key（key 走 vault secrets，表单留空可保存）
    expect((screen.getByTestId("ai-field-apikey") as HTMLInputElement).value).toBe("");
    fireEvent.change(screen.getByTestId("ai-field-name"), { target: { value: "智谱" } });
    fireEvent.click(screen.getByTestId("ai-form-save"));
    await waitFor(() => {
      const setCall = mockedInvoke.mock.calls.find(([c]) => c === "settings_set");
      const saved = (setCall?.[1].value as { name: string; baseURL: string; model: string }[])[1];
      expect(saved).toMatchObject({
        name: "智谱",
        kind: "openai-compatible",
        baseURL: "https://open.bigmodel.cn/api/paas/v4",
        model: "glm-4-flash",
      });
    });
    // 无 key 的新建 openai 兼容 provider 允许保存（同 Ollama 口径）：无 secret_set
    expect(mockedInvoke.mock.calls.some(([c]) => c === "secret_set")).toBe(false);
  });

  it("既有 preset 不受默认模型面影响（ollama 只填 baseURL）", async () => {
    render(<AISettings open onClose={() => {}} />);
    fireEvent.click(await screen.findByTestId("ai-add-provider"));
    fireEvent.click(screen.getByTestId("ai-preset-ollama"));
    expect((screen.getByTestId("ai-field-baseurl") as HTMLInputElement).value).toBe(
      "http://localhost:11434/v1",
    );
    expect((screen.getByTestId("ai-field-model") as HTMLInputElement).value).toBe("");
  });

  // 2026-12-03 用户需求：按模型精配单次回复上限（各模型上限差异巨大）。
  it("按模型精配回复上限：填写后随 provider 落库；列表行展示数值", async () => {
    render(<AISettings open onClose={() => {}} />);
    fireEvent.click(await screen.findByTestId("ai-add-provider"));
    fireEvent.change(screen.getByTestId("ai-field-name"), { target: { value: "GLM-4.6" } });
    fireEvent.click(screen.getByTestId("ai-preset-zhipu"));
    fireEvent.change(screen.getByTestId("ai-field-model"), { target: { value: "glm-4.6" } });
    fireEvent.change(screen.getByTestId("ai-field-maxtokens"), { target: { value: "131072" } });
    fireEvent.click(screen.getByTestId("ai-form-save"));
    await waitFor(() => {
      const setCall = mockedInvoke.mock.calls.find(([c]) => c === "settings_set");
      expect(setCall?.[1].value[1]).toMatchObject({ name: "GLM-4.6", maxTokens: 131072 });
    });
    // 列表行 meta 区展示精配数值
    expect(screen.getAllByText(/131072/).length).toBeGreaterThan(0);
  });

  it("回复上限留空 = 不落该字段（跟随全局）；越界值保存被拒并报区间错误", async () => {
    render(<AISettings open onClose={() => {}} />);
    fireEvent.click(await screen.findByTestId("ai-add-provider"));
    fireEvent.change(screen.getByTestId("ai-field-name"), { target: { value: "NoCap" } });
    fireEvent.click(screen.getByTestId("ai-preset-ollama"));
    fireEvent.change(screen.getByTestId("ai-field-model"), { target: { value: "qwen2.5:7b" } });
    fireEvent.click(screen.getByTestId("ai-form-save"));
    await waitFor(() => {
      const calls = mockedInvoke.mock.calls.filter(([c]) => c === "settings_set");
      const last = calls[calls.length - 1]?.[1] as { value: { maxTokens?: number }[] } | undefined;
      expect(last?.value[1]).toBeDefined();
      expect(last!.value[1]).not.toHaveProperty("maxTokens");
    });

    fireEvent.click(screen.getByTestId("ai-add-provider"));
    fireEvent.change(screen.getByTestId("ai-field-name"), { target: { value: "BadCap" } });
    fireEvent.click(screen.getByTestId("ai-preset-ollama"));
    fireEvent.change(screen.getByTestId("ai-field-model"), { target: { value: "qwen2.5:7b" } });
    fireEvent.change(screen.getByTestId("ai-field-maxtokens"), { target: { value: "10" } });
    fireEvent.click(screen.getByTestId("ai-form-save"));
    expect(screen.getByTestId("ai-form-error").textContent).toContain("64");
    const saves = mockedInvoke.mock.calls.filter(([c]) => c === "settings_set");
    // 越界被拒：未新增第二次保存
    expect(saves).toHaveLength(1);
  });

  it("模型行「启用」开关的无障碍名称带模型名（2026-12-21 真机走查抓到：占位符写成单花括号，读屏照着念「启用 {name}」）", async () => {
    render(<AISettings open onClose={() => {}} />);
    const toggle = await screen.findByTestId("ai-provider-enabled-p1");
    expect(toggle.getAttribute("aria-label")).toBe("启用 DeepSeek");
  });

  // 2026-12-18 上下文压缩：自动压缩开关 + 每个模型的上下文长度。
  it("「对话过长时自动压缩上下文」开关：默认开，关掉落库 ai.compaction.enabled=false", async () => {
    render(<AISettings open onClose={() => {}} />);
    const box = (await screen.findByTestId("ai-compaction-enabled")) as HTMLInputElement;
    expect(box.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(box);
    await waitFor(() => {
      const call = mockedInvoke.mock.calls.find(([c]) => c === "settings_set");
      expect(call?.[1]).toMatchObject({ key: "ai.compaction.enabled", value: false });
    });
  });

  it("「上下文长度」留空 = 不落该字段（按 32K 算）；填了随 provider 落库", async () => {
    render(<AISettings open onClose={() => {}} />);
    fireEvent.click(await screen.findByTestId("ai-add-provider"));
    fireEvent.change(screen.getByTestId("ai-field-name"), { target: { value: "GLM" } });
    fireEvent.click(screen.getByTestId("ai-preset-zhipu"));
    fireEvent.change(screen.getByTestId("ai-field-model"), { target: { value: "glm-4.6" } });
    fireEvent.click(screen.getByTestId("ai-form-save"));
    await waitFor(() => {
      const calls = mockedInvoke.mock.calls.filter(([c]) => c === "settings_set");
      const last = calls[calls.length - 1]?.[1] as { value: Record<string, unknown>[] };
      expect(last?.value[1]).toBeDefined();
      expect(last?.value[1]).not.toHaveProperty("contextWindow");
    });
    // 编辑：填 200000 保存
    fireEvent.click(await screen.findByTestId("ai-provider-edit-" + getLastProviderId()));
    fireEvent.change(screen.getByTestId("ai-field-context-window"), { target: { value: "200000" } });
    fireEvent.click(screen.getByTestId("ai-form-save"));
    await waitFor(() => {
      const calls = mockedInvoke.mock.calls.filter(([c]) => c === "settings_set");
      const last = calls[calls.length - 1]?.[1] as { value: Record<string, unknown>[] };
      expect(last?.value[1]).toMatchObject({ name: "GLM", contextWindow: 200000 });
    });
  });

  it("「上下文长度」越界保存被拒并报区间错误；回显已保存的值", async () => {
    mockedInvoke.mockImplementation((cmd: string, args?: { key?: string }) => {
      if (cmd === "settings_get" && args?.key === "ai_providers") {
        return Promise.resolve([{ ...EXISTING[0], contextWindow: 200000 }]);
      }
      return backendInvoke(cmd, args);
    });
    render(<AISettings open onClose={() => {}} />);
    fireEvent.click(await screen.findByTestId("ai-provider-edit-p1"));
    expect((screen.getByTestId("ai-field-context-window") as HTMLInputElement).value).toBe("200000");
    fireEvent.change(screen.getByTestId("ai-field-context-window"), { target: { value: "10" } });
    fireEvent.click(screen.getByTestId("ai-form-save"));
    await waitFor(() => {
      expect(screen.getByTestId("ai-form-error").textContent).toContain("1024");
    });
  });

  // 2026-12-18 附件功能：每个模型一个「支持图片」开关（只影响报错的解释，不影响能否加入图片）。
  it("「支持图片」默认关：不打开时保存不落该字段", async () => {
    render(<AISettings open onClose={() => {}} />);
    fireEvent.click(await screen.findByTestId("ai-add-provider"));
    fireEvent.change(screen.getByTestId("ai-field-name"), { target: { value: "GLM-4.6V" } });
    fireEvent.click(screen.getByTestId("ai-preset-zhipu"));
    fireEvent.change(screen.getByTestId("ai-field-model"), { target: { value: "glm-4.6v" } });
    fireEvent.click(screen.getByTestId("ai-form-save"));
    await waitFor(() => {
      const calls = mockedInvoke.mock.calls.filter(([c]) => c === "settings_set");
      const last = calls[calls.length - 1]?.[1] as { value: Record<string, unknown>[] } | undefined;
      expect(last?.value[1]).toBeDefined();
      expect(last?.value[1]).not.toHaveProperty("supportsImages");
    });
  });

  it("打开「支持图片」后保存：随 provider 落库", async () => {
    render(<AISettings open onClose={() => {}} />);
    fireEvent.click(await screen.findByTestId("ai-add-provider"));
    fireEvent.change(screen.getByTestId("ai-field-name"), { target: { value: "GLM-4.6V" } });
    fireEvent.click(screen.getByTestId("ai-preset-zhipu"));
    fireEvent.change(screen.getByTestId("ai-field-model"), { target: { value: "glm-4.6v" } });
    expect((screen.getByTestId("ai-field-supports-images") as HTMLInputElement).getAttribute("aria-checked")).toBe("false");
    fireEvent.click(screen.getByTestId("ai-field-supports-images"));
    fireEvent.click(screen.getByTestId("ai-form-save"));
    await waitFor(() => {
      const calls = mockedInvoke.mock.calls.filter(([c]) => c === "settings_set");
      const last = calls[calls.length - 1]?.[1] as { value: Record<string, unknown>[] } | undefined;
      expect(last?.value[1]).toMatchObject({ name: "GLM-4.6V", supportsImages: true });
    });
  });

  it("编辑已打开「支持图片」的模型、只改名字：开关状态不丢", async () => {
    mockedInvoke.mockImplementation((cmd: string, args?: { key?: string }) => {
      if (cmd === "settings_get" && args?.key === "ai_providers") {
        return Promise.resolve([{ ...EXISTING[0], supportsImages: true }]);
      }
      return backendInvoke(cmd, args);
    });
    render(<AISettings open onClose={() => {}} />);
    fireEvent.click(await screen.findByTestId("ai-provider-edit-p1"));
    expect((screen.getByTestId("ai-field-supports-images") as HTMLInputElement).getAttribute("aria-checked")).toBe("true");
    fireEvent.change(screen.getByTestId("ai-field-name"), { target: { value: "DeepSeek Vision" } });
    fireEvent.click(screen.getByTestId("ai-form-save"));
    await waitFor(() => {
      const calls = mockedInvoke.mock.calls.filter(([c]) => c === "settings_set");
      const last = calls[calls.length - 1]?.[1] as { value: Record<string, unknown>[] } | undefined;
      expect(last?.value[0]).toMatchObject({ id: "p1", name: "DeepSeek Vision", supportsImages: true });
    });
  });

  it("删除 provider → 列表移除 + secret_delete（防孤儿密文）", async () => {
    render(<AISettings open onClose={() => {}} />);
    fireEvent.click(await screen.findByTestId("ai-provider-delete-p1"));
    await waitFor(() => {
      const setCall = mockedInvoke.mock.calls.find(([c]) => c === "settings_set");
      expect(setCall?.[1].value).toHaveLength(0);
    });
    expect(mockedInvoke.mock.calls.some(([c]) => c === "secret_delete")).toBe(true);
  });

  it("测试连接：secret 出库 + 非流式一发成功展示回文", async () => {
    render(<AISettings open onClose={() => {}} />);
    fireEvent.click(await screen.findByTestId("ai-provider-test-p1"));
    await waitFor(() => {
      expect(screen.getByTestId("ai-test-result-p1").textContent).toContain("pong");
    });
    expect(mockedInvoke.mock.calls.some(([c]) => c === "secret_get")).toBe(true);
    const body = JSON.parse((fetch as Mock).mock.calls[0][1].body);
    expect(body.stream).toBe(false);
  });

  it("测试连接失败：错误消息原样展示", async () => {
    (fetch as Mock).mockResolvedValueOnce(
      new Response('{"error":{"message":"bad key"}}', { status: 401 }),
    );
    render(<AISettings open onClose={() => {}} />);
    fireEvent.click(await screen.findByTestId("ai-provider-test-p1"));
    await waitFor(() => {
      expect(screen.getByTestId("ai-test-result-p1").textContent).toContain("bad key");
    });
  });

  // provider 启用/禁用（2026-10-16 用户需求）：行内开关即时全量落库。
  it("行内启用开关：点击禁用 → settings_set 全量含 enabled:false；再点恢复 true", async () => {
    render(<AISettings open onClose={() => {}} />);
    const sw = (await screen.findByTestId("ai-provider-enabled-p1")) as HTMLInputElement;
    expect(sw.checked).toBe(true);
    fireEvent.click(sw);
    await waitFor(() => {
      const setCall = mockedInvoke.mock.calls
        .filter(([c, a]) => c === "settings_set" && (a as { key?: string })?.key === "ai_providers")
        .pop();
      expect(setCall?.[1].value[0]).toMatchObject({ id: "p1", enabled: false });
    });
    fireEvent.click(sw);
    await waitFor(() => {
      const setCall = mockedInvoke.mock.calls
        .filter(([c, a]) => c === "settings_set" && (a as { key?: string })?.key === "ai_providers")
        .pop();
      expect(setCall?.[1].value[0]).toMatchObject({ id: "p1", enabled: true });
    });
  });

  it("禁用行：显示「已禁用」徽标 + 开关 off；编辑保存不洗掉禁用态", async () => {
    mockedInvoke.mockImplementation((cmd: string, args?: { key?: string }) => {
      if (cmd === "settings_get" && args?.key === "ai_providers") {
        return Promise.resolve([{ ...EXISTING[0], enabled: false }]);
      }
      return backendInvoke(cmd, args);
    });
    render(<AISettings open onClose={() => {}} />);
    await waitFor(() => {
      expect((screen.getByTestId("ai-provider-enabled-p1") as HTMLInputElement).checked).toBe(false);
    });
    expect(screen.getByTestId("ai-disabled-badge-p1").textContent).toBe("已禁用");
    // 编辑（key 留空 = 保留现值）保存 → enabled 随全量落库保留
    fireEvent.click(screen.getByTestId("ai-provider-edit-p1"));
    fireEvent.click(screen.getByTestId("ai-form-save"));
    await waitFor(() => {
      const setCall = mockedInvoke.mock.calls
        .filter(([c, a]) => c === "settings_set" && (a as { key?: string })?.key === "ai_providers")
        .pop();
      expect(setCall?.[1].value[0]).toMatchObject({ id: "p1", enabled: false });
    });
  });
});

describe("脱敏配置", () => {
  it("hostname 开关 → redaction 落库", async () => {
    render(<AISettings open onClose={() => {}} />);
    const box = (await screen.findByTestId("ai-redact-hostname")) as HTMLInputElement;
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    await waitFor(() => {
      const call = mockedInvoke.mock.calls.find(
        ([c, a]) => c === "settings_set" && (a as { key?: string })?.key === "redaction",
      );
      expect(call?.[1].value).toMatchObject({ hostname: false });
    });
  });

  it("自定义规则：合法正则入库", async () => {
    render(<AISettings open onClose={() => {}} />);
    fireEvent.change(await screen.findByTestId("ai-rule-name"), { target: { value: "order_id" } });
    fireEvent.change(screen.getByTestId("ai-rule-pattern"), { target: { value: "OTTR-\\d{6}" } });
    fireEvent.click(screen.getByTestId("ai-rule-add"));
    await waitFor(() => {
      const call = mockedInvoke.mock.calls.find(
        ([c, a]) => c === "settings_set" && (a as { key?: string })?.key === "redaction",
      );
      expect(call?.[1].value.custom).toHaveLength(1);
      expect(call?.[1].value.custom[0]).toMatchObject({ name: "order_id" });
    });
    expect(screen.getByTestId("ai-rule-0")).toBeTruthy();
  });

  it("非法正则：显式报错不落库", async () => {
    render(<AISettings open onClose={() => {}} />);
    fireEvent.change(await screen.findByTestId("ai-rule-name"), { target: { value: "bad" } });
    fireEvent.change(screen.getByTestId("ai-rule-pattern"), { target: { value: "([unclosed" } });
    fireEvent.click(screen.getByTestId("ai-rule-add"));
    expect(await screen.findByTestId("ai-settings-error")).toBeTruthy();
    expect(
      mockedInvoke.mock.calls.some(
        ([c, a]) => c === "settings_set" && (a as { key?: string })?.key === "redaction",
      ),
    ).toBe(false);
  });

  it("规则删除", async () => {
    render(<AISettings open onClose={() => {}} />);
    fireEvent.change(await screen.findByTestId("ai-rule-name"), { target: { value: "r1" } });
    fireEvent.change(screen.getByTestId("ai-rule-pattern"), { target: { value: "x+" } });
    fireEvent.click(screen.getByTestId("ai-rule-add"));
    await screen.findByTestId("ai-rule-0");
    fireEvent.click(screen.getByTestId("ai-rule-delete-0"));
    await waitFor(() => {
      expect(screen.queryByTestId("ai-rule-0")).toBeNull();
    });
  });
});

describe("通用", () => {
  it("ai.enabled 开关落库", async () => {
    render(<AISettings open onClose={() => {}} />);
    const box = (await screen.findByTestId("ai-enabled")) as HTMLInputElement;
    fireEvent.click(box);
    await waitFor(() => {
      const call = mockedInvoke.mock.calls.find(
        ([c, a]) => c === "settings_set" && (a as { key?: string })?.key === "ai.enabled",
      );
      expect(call?.[1].value).toBe(false);
    });
  });

  it("ai.summary.enabled 开关落库（BL-510④：纪要独立开关）", async () => {
    render(<AISettings open onClose={() => {}} />);
    const box = (await screen.findByTestId("ai-summary-enabled")) as HTMLInputElement;
    expect(box.checked).toBe(true); // 默认开
    fireEvent.click(box);
    await waitFor(() => {
      const call = mockedInvoke.mock.calls.find(
        ([c, a]) => c === "settings_set" && (a as { key?: string })?.key === "ai.summary.enabled",
      );
      expect(call?.[1].value).toBe(false);
    });
  });

  // 2026-11-04 第一步：新对话默认执行模式（**本机偏好 → localStorage**，
  // 不进 vault/不同步——默认档是安全档，随设备走会传播宽松选择）。
  // 2026-11-07 用户反馈：新对话默认执行模式随面板同款两档（逐条确认默认 /
  // 自动执行）；「规划」档从 UI 移除。本机偏好 → localStorage（不进 vault）。
  it("新对话默认执行模式：下拉两档、默认逐条确认，改选「自动执行」写本机偏好", async () => {
    localStorage.clear();
    render(<AISettings open onClose={() => {}} />);
    const select = (await screen.findByTestId("ai-default-exec-mode")) as HTMLSelectElement;
    const options = Array.from(select.querySelectorAll("option"));
    expect(options.map((o) => o.value)).toEqual(["manual", "auto"]);
    expect(select.value).toBe("manual");
    fireEvent.change(select, { target: { value: "auto" } });
    expect(localStorage.getItem("ottr.ai.defaultMode")).toBe("auto");
    expect(select.value).toBe("auto");
  });

  it("关闭（open=false）不渲染", () => {
    const { container } = render(<AISettings open={false} onClose={() => {}} />);
    expect(container.firstChild).toBeNull();
  });

  // 2026-11-04 修补 B3：AI 只读探查总开关（**本机偏好 → localStorage**，
  // 不进 vault/不同步——「关掉」是本机的隐私选择）。
  it("AI 只读探查总开关：默认开，关掉写本机 localStorage（不进 vault）", async () => {
    localStorage.clear();
    render(<AISettings open embedded />);
    const box = (await screen.findByTestId("ai-read-probe")) as HTMLInputElement;
    expect(box.checked).toBe(true); // 默认开
    fireEvent.click(box);
    await waitFor(() => {
      expect(localStorage.getItem("ottr.ai.readProbe")).toBe("off");
    });
    expect(box.checked).toBe(false);
    // 不落 vault（vault 落库会出现 settings_set 调用——本开关不进 vault）
    expect(
      mockedInvoke.mock.calls.some(([c]) => c === "settings_set"),
    ).toBe(false);
  });

  it("Provider 表单弹框化（2026-10-30 用户需求）：点击添加/编辑时弹框叠在设置之上，点取消关闭", async () => {
    render(<AISettings open embedded />);
    // 初始态无弹框
    expect(document.body.querySelector('[data-testid="ai-provider-dialog"]')).toBeNull();
    // 点击「添加模型服务」→ 弹框 portal 到 body
    fireEvent.click(await screen.findByTestId("ai-add-provider"));
    expect(document.body.querySelector('[data-testid="ai-provider-dialog"]')).toBeTruthy();
    expect(screen.getByTestId("ai-provider-form")).toBeTruthy();
    // 点击取消 → 弹框收起
    fireEvent.click(screen.getByTestId("ai-form-cancel"));
    await waitFor(() =>
      expect(document.body.querySelector('[data-testid="ai-provider-dialog"]')).toBeNull(),
    );
  });
});

// --- 设置页统一版式（2026-12-21 用户需求「每个页签下的设置项合理分组、优化
// 样式」）：智能页签照通用/安全样板断言——四组标题顺序、开关各归其组、
// 数字框带单位、模型条目四段（开关 / 名称与标记 / 说明 / 操作）、默认胶囊。 ---
describe("设置页统一版式：智能", () => {
  // 组名取标题行首个文本节点（组名旁的 ⓘ 徽标文字会混进 textContent）
  const groupTitles = () =>
    Array.from(document.querySelectorAll(".settings-group-title")).map(
      (h) => h.childNodes[0]?.textContent?.trim(),
    );

  it("分成四组，顺序为模型服务 / 对话 / 执行 / 脱敏；添加入口在小标题右侧", async () => {
    render(<AISettings open embedded onClose={() => {}} />);
    await screen.findByTestId("ai-provider-p1");
    expect(groupTitles()).toEqual(["模型服务", "对话", "执行", "脱敏"]);
    const providersGroup = screen.getByTestId("ai-providers-section");
    expect(
      providersGroup
        .querySelector(".settings-group-actions")
        ?.contains(screen.getByTestId("ai-add-provider")),
    ).toBe(true);
  });

  it("开关与数字框各归其组：对话三项 + 回复上限在「对话」，执行五项在「执行」", async () => {
    render(<AISettings open embedded onClose={() => {}} />);
    await screen.findByTestId("ai-provider-p1");
    const chat = screen.getByTestId("ai-group-chat");
    expect(chat.contains(screen.getByTestId("ai-enabled"))).toBe(true);
    expect(chat.contains(screen.getByTestId("ai-summary-enabled"))).toBe(true);
    expect(chat.contains(screen.getByTestId("ai-compaction-enabled"))).toBe(true);
    expect(chat.contains(screen.getByTestId("ai-max-tokens"))).toBe(true);
    const exec = screen.getByTestId("ai-group-exec");
    expect(exec.contains(screen.getByTestId("ai-default-exec-mode"))).toBe(true);
    expect(exec.contains(screen.getByTestId("ai-exec-timeout"))).toBe(true);
    expect(exec.contains(screen.getByTestId("ai-auto-max-steps"))).toBe(true);
    expect(exec.contains(screen.getByTestId("ai-auto-max-duration"))).toBe(true);
    expect(exec.contains(screen.getByTestId("ai-read-probe"))).toBe(true);
    // 不串组：对话开关不落在执行组，主机读取开关不落在对话组
    expect(exec.contains(screen.getByTestId("ai-enabled"))).toBe(false);
    expect(chat.contains(screen.getByTestId("ai-read-probe"))).toBe(false);
    expect(screen.getByTestId("ai-redaction-section").contains(screen.getByTestId("ai-redact-hostname"))).toBe(true);
  });

  it("数字框后面有单位：回复上限 tokens、超时与总时长秒；步数上限无单位", async () => {
    render(<AISettings open embedded onClose={() => {}} />);
    await screen.findByTestId("ai-provider-p1");
    const unitOf = (testid: string) =>
      screen.getByTestId(testid).closest(".settings-row")?.querySelector(".settings-unit")?.textContent;
    expect(unitOf("ai-max-tokens")).toBe("tokens");
    expect(unitOf("ai-exec-timeout")).toBe("秒");
    expect(unitOf("ai-auto-max-duration")).toBe("秒");
    expect(unitOf("ai-auto-max-steps")).toBeUndefined();
  });

  it("模型条目四段：行首开关 / 名称与标记 / 灰字说明 / 操作；测试结果隶属条目下方", async () => {
    mockedInvoke.mockImplementation((cmd: string, args?: { key?: string }) => {
      if (cmd === "settings_get" && args?.key === "ai_providers") {
        return Promise.resolve([
          ...EXISTING,
          {
            id: "pm",
            name: "本地 Mock",
            kind: "mock",
            baseURL: "http://127.0.0.1:8080/v1",
            model: "mock-model",
            enabled: false,
          },
        ]);
      }
      return backendInvoke(cmd, args);
    });
    render(<AISettings open embedded onClose={() => {}} />);
    const item = await screen.findByTestId("ai-provider-pm");
    expect(item.classList.contains("settings-item")).toBe(true);
    // leading：行首启用开关
    expect(item.querySelector(":scope > .ui-switch")).toBe(screen.getByTestId("ai-provider-enabled-pm"));
    // name：名称 + 标记（「测试用」「已禁用」走状态文字）
    expect(item.querySelector(":scope > .settings-item-name")?.textContent).toContain("本地 Mock");
    expect(screen.getByTestId("ai-mock-badge-pm").textContent).toBe("测试用");
    expect(screen.getByTestId("ai-disabled-badge-pm").textContent).toBe("已禁用");
    // meta：类型 · 模型（弱化说明段）
    expect(item.querySelector(":scope > .settings-item-meta")?.textContent).toBe(
      "Mock（测试端点） · mock-model",
    );
    // actions：非默认项有「设为默认」，与测试 / 编辑 / 删除同排
    const actions = item.querySelector(":scope > .settings-item-actions")!;
    expect(actions.contains(screen.getByTestId("ai-provider-default-pm"))).toBe(true);
    expect(actions.contains(screen.getByTestId("ai-provider-test-pm"))).toBe(true);
    expect(actions.contains(screen.getByTestId("ai-provider-edit-pm"))).toBe(true);
    expect(actions.contains(screen.getByTestId("ai-provider-delete-pm"))).toBe(true);
    // 默认项没有「设为默认」
    expect(screen.queryByTestId("ai-provider-default-p1")).toBeNull();
    // 测试结果行（SettingsSub）紧跟条目，不另起一条设置
    fireEvent.click(screen.getByTestId("ai-provider-test-p1"));
    const result = await screen.findByTestId("ai-test-result-p1");
    expect(result.classList.contains("settings-sub")).toBe(true);
    expect(result.previousElementSibling?.getAttribute("data-testid")).toBe("ai-provider-p1");
  });

  it("默认模型带「默认」胶囊；没有模型服务时卡片里是一行提示", async () => {
    render(<AISettings open embedded onClose={() => {}} />);
    const item = await screen.findByTestId("ai-provider-p1");
    expect(item.querySelector(".settings-item-name > .settings-pill")?.textContent).toBe("默认");
    cleanup();
    mockedInvoke.mockImplementation((cmd: string, args?: { key?: string }) => {
      if (cmd === "settings_get" && args?.key === "ai_providers") return Promise.resolve([]);
      return backendInvoke(cmd, args);
    });
    render(<AISettings open embedded onClose={() => {}} />);
    const empty = await screen.findByTestId("ai-providers-empty");
    expect(empty.closest(".settings-empty")).toBeTruthy();
    expect(empty.textContent).toBe("尚未配置模型服务。添加一个即可启用诊断与解释。");
  });
});
