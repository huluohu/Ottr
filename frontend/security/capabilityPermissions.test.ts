// 能力清单守卫（2026-12-05 全项目审计）：前端调用的系统接口必须在
// desktop/capabilities/default.json 里放行——漏了不会编译报错、单测也测不出
// （jsdom 里系统接口都被模拟掉），只在打包版里表现为「点了没反应」。
// 实例：「切换全屏」（Windows/Linux 的 F11 + ⌘K 面板三端入口）自 2026-10-12
// 上线起一直是死的——setFullscreen 未放行，拒绝信息被 .catch(() => {}) 吞掉。
// 同族先例：外链 target="_blank" 无人处理（wry 无 new-window handler）。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

interface ScopedPermission {
  identifier: string;
  allow?: { url: string }[];
  deny?: { url: string }[];
}

interface CapabilityFile {
  windows: string[];
  permissions: (string | ScopedPermission)[];
}

const readJson = (rel: string): unknown =>
  JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf-8"));

const capability = (): CapabilityFile =>
  readJson("../../desktop/capabilities/default.json") as CapabilityFile;

const grantedIds = (): string[] => capability().permissions.map((p) => (typeof p === "string" ? p : p.identifier));

/** 窗口操作：前端直接调 getCurrentWindow().<方法>()，每项对应一个用户入口。 */
const WINDOW_CONTROLS: Record<string, string> = {
  "core:window:allow-start-dragging": "标题栏拖拽（data-tauri-drag-region）",
  "core:window:allow-minimize": "标题栏最小化",
  "core:window:allow-toggle-maximize": "标题栏最大化切换",
  "core:window:allow-set-fullscreen": "切换全屏（Windows/Linux F11 + ⌘K 面板）",
  "core:window:allow-close": "关闭窗口（转托盘）",
};

/** 系统插件：前端调用的功能面。插件默认集的内容见各插件 permissions/default.toml。 */
const PLUGIN_DEFAULTS: Record<string, string> = {
  "dialog:default": "文件对话框 open / save（导入导出、选目录、另存录制）",
  "updater:default": "检查 / 下载 / 安装更新",
  "opener:default": "外链交系统浏览器（http/https/mailto/tel）",
};

describe("能力清单（desktop/capabilities/default.json）", () => {
  it("能力绑定的窗口标签与主窗口配置一致", () => {
    const conf = readJson("../../desktop/tauri.conf.json") as {
      app?: { windows?: { label?: string }[] };
    };
    // tauri.conf.json 未写 label 时 Tauri 的缺省值是 "main"。
    const label = conf.app?.windows?.[0]?.label ?? "main";
    expect(capability().windows).toContain(label);
  });

  it("前端调用的窗口操作全部放行", () => {
    const ids = grantedIds();
    for (const [permission, feature] of Object.entries(WINDOW_CONTROLS)) {
      expect(ids, `${feature}需要 ${permission}——漏了在打包版里就是「点了没反应」`).toContain(
        permission,
      );
    }
  });

  it("前端调用的系统插件默认集全部放行", () => {
    const ids = grantedIds();
    for (const [permission, feature] of Object.entries(PLUGIN_DEFAULTS)) {
      expect(ids, `${feature}需要 ${permission}`).toContain(permission);
    }
  });

  it("出网范围（AI 端点与通知渠道共用）：https 任意主机 + 本机 http；元数据地址在拒绝段", () => {
    const http = capability().permissions.find(
      (p): p is ScopedPermission => typeof p !== "string" && p.identifier === "http:default",
    );
    expect(http, "http:default 作用域条目缺失").toBeDefined();
    const urls = (scope: { url: string }[]): string[] => scope.map((s) => s.url);
    const allow = urls(http?.allow ?? []);
    expect(allow).toContain("https://*:*/*");
    expect(allow).toContain("http://localhost:*/*");
    expect(allow).toContain("http://127.0.0.1:*/*");
    // 明文 http 不得放开到任意主机（会把 API key / webhook 令牌裸传在链路上）。
    expect(allow.some((u) => /^http:\/\/\*/.test(u))).toBe(false);
    expect(urls(http?.deny ?? [])).toContain("http://169.254.169.254/*");
  });
});
