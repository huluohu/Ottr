import React from "react";
import ReactDOM from "react-dom/client";
// i18n 初始化必须在 App 渲染前完成（词典加载同步，首帧即有译文）
import "./i18n";
import App from "./App";
import { installExternalLinkOpener } from "./ui/externalLinks";
import { INPUT_TRACE_ENABLED } from "./terminal/traceEnabled";

// 外链交给系统浏览器（2026-12-04 全项目审计）：打包版 webview 对
// target="_blank" 无人处理（关于页/更新面板/AI 回复里的链接点了没反应）。
// 仅 Tauri 环境安装——浏览器 dev / 无头检查保持默认行为。
if ("__TAURI_INTERNALS__" in window) installExternalLinkOpener();

// 测量构建（包 A：终端输入埋点与应用内测试驱动，2026-12-14）：前端开关开
// 时启动应用内测试驱动。默认构建下 vite 插件把 testDriver 重定向到无标记
// 桩（testDriverStub.ts）——死分支里的动态 import 仍会被打包器分配 chunk，
// 不能靠 tree-shaking 裁掉（详见 vite.config.ts driverStubInDefaultBuild）。
if (INPUT_TRACE_ENABLED) {
  void import("./terminal/testDriver")
    .then((m) => m.bootDriver())
    .catch((e) => console.error("[driver] boot failed:", e));
}

// WebView 原生右键菜单屏蔽（2026-10-16 用户反馈）：Linux WebKitGTK 在无
// 自定义右键处理的区域弹出「Reload」等原生项——Reload 会整页重载前端，
// 运行态（终端视图/面板/弹框）尽失。全局 preventDefault 屏蔽原生菜单；
// 应用自定义右键菜单挂在具体元素上（事件先于 window 层触发），不受影响。
// 可编辑元素放行：输入框/文本域保留系统级复制粘贴菜单。
window.addEventListener("contextmenu", (e) => {
  const target = e.target as HTMLElement | null;
  if (target?.closest("input, textarea, [contenteditable]")) return;
  e.preventDefault();
});

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
