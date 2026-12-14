// 测量构建的编译期开关（包 A：终端输入埋点与应用内测试驱动，2026-12-14）。
//
// 单独成文件的原因：inputTrace.ts / testDriver.ts 必须在默认（发布）构建里
// 被 tree-shaking 整段裁掉，而开关常量本身要留在主 bundle 里供接线点引用
// ——放那两个文件里会反过来把它们静态拉进产物。Vite 在构建期把
// import.meta.env.VITE_* 替换为字面量，默认构建下本常量折叠为 false，
// 接线分支成为死代码。
/** 测量构建开关：仅 `VITE_OTTR_INPUT_TRACE=1` 的构建为 true。 */
export const INPUT_TRACE_ENABLED = import.meta.env.VITE_OTTR_INPUT_TRACE === "1";
