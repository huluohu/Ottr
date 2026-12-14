/**
 * 测量驱动桩（默认构建专用）：vite.config.ts 的 driverStubInDefaultBuild
 * 插件在默认构建（command=build 且 mode≠measurement）下把 testDriver.ts
 * 重定向到这里。原因：动态 import 即使包在 INPUT_TRACE_ENABLED 死分支里，
 * 打包器（rolldown）也会为其分配 chunk，tree-shaking 裁不掉（实测默认构建
 * 曾产出含完整驱动代码与标记字符串的 testDriver chunk），必须在模块解析期
 * 换成无标记的桩，驱动逻辑才不进发布产物。测量构建（--mode measurement）
 * 与 vitest（command=serve）解析真文件 testDriver.ts。
 *
 * 桩接口只需覆盖构建期被动态 import 的三个绑定；类型签名与真文件保持兼容
 * （动态 import 的 tsc 类型来自真文件，此处仅供打包器解析）。
 */

/** 空实现：默认构建不启动驱动，直接返回。 */
export function bootDriver(): Promise<void> {
  return Promise.resolve();
}

/** 空实现：默认构建没有驱动注册表，无需登记。 */
export function registerDriverTerminal(): void {}

/** 空实现：默认构建没有驱动注册表，无需注销。 */
export function unregisterDriverTerminal(): void {}
