//! 托盘菜单构建回归（2026-11-27「Windows 右键空菜单」实锤根因）：build_menu
//! 旧实现只认顶层 Sub 包裹节点，tray_tree 的平铺 Item/Sep 被静默丢弃 = 0 项
//! 空菜单——数据/分派两层测试全绿而空菜单并存。钉住：平铺树构建出的菜单
//! 项数 == 树节点数，且退出/显示主窗两项在。
//!
//! 【为何是集成测试而不是 lib 单测】lib 单测二进制在 Windows runner 上
//! 起不来（STATUS_ENTRYPOINT_NOT_FOUND：cargo 把 lib 单测二进制放进
//! `target/debug/build/<pkg>/<hash>/out`，其 DLL 搜索面缺所需依赖；同机的
//! 集成测试二进制（deps/）实跑正常——mcp_pipe_fixture 先例）。故本回归以
//! 集成测试形态落地（build_menu 已 pub 供此用）。
//!
//! 【平台门控】真实 muda 菜单构建只在 Windows 可跑（macOS muda 强制主线程
//! panic；Linux gtk 未 init 会 abort）。运行步骤挂 spike.yml Windows 构建
//! 任务；本机 Windows 开发者随手可跑。
//!
//! Run: `cargo test -p ottr --test menu_fixture`
#![cfg(windows)]
use ottr_lib::menu::{Lang, build_menu, tray_tree};

/// 平铺树 → 菜单项数恒等 + 退出/显示主窗在列（空菜单回归）。
#[test]
fn tray_menu_renders_flat_items() {
    let app = tauri::test::mock_app();
    let tree = tray_tree(Lang::En, 0);
    let menu = build_menu(app.app_handle(), &tree).expect("build tray menu");
    let items = menu.items().expect("list menu items");
    assert_eq!(
        items.len(),
        tree.len(),
        "顶层平铺节点被静默丢弃（空菜单回归）"
    );
    let ids: Vec<String> = items.iter().map(|kind| kind.id().0.clone()).collect();
    assert!(ids.iter().any(|i| i == "tray.quit"), "退出项缺失: {ids:?}");
    assert!(
        ids.iter().any(|i| i == "tray.show"),
        "显示主窗项缺失: {ids:?}"
    );
}
