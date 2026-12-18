//! Tauri 命令域子模块（Task 0 拆分，BL-004；终审风险提示②「先拆模块再加功能」）。
//!
//! * `state`：共享状态核（会话表/传输表/计数器/合批参数）——crate 内唯一定义点；
//! * `session`/`transfer`/`encoding`/`spike`：命令域，纯自 lib.rs 搬家（函数体
//!   零逻辑改动，`git diff -w` 逐段核对）；lib.rs 回归 use + generate_handler 薄装配；
//! * vault/keys/security/hosts/known_hosts 命令面已在既有 vault.rs / keys.rs /
//!   security.rs / ssh_config.rs 模块——不再二次搬家（见 task-0 报告选型论证）；
//! * Global Constraint「lib.rs 只减不增」：Phase 2 新命令一律进本目录对应域。
pub mod ai_session;
// 自动档策略命令域（Ask Ottr 执行模式第三步）：**命令分级器**（red 直接拒 /
// 只读白名单 / 逃逸降级 / 写类别）+ 逐主机自动执行授权 CRUD。分级规则表与
// frontend/ai/danger.ts 逐条对应（跨语言钉死测试）。
pub mod ai_policy;
pub mod encoding;
// 端口转发命令域（Phase 2 Task 1，B7 上半）：ForwardManager + pf_* 命令 +
// 会话断线/重连挂钩（Phase 2 新域，Global Constraint：新命令进本目录对应域）。
pub mod forward;
// 跳板链命令域（Phase 2 Task 2，B7 下半）：jc_* 命令 + 链上逐跳规格解析。
pub mod jump;
// 批量执行命令域（Phase 3 Task 4，B6）：并发池（Semaphore 上限 + 单主机
// tokio timeout + 双检查取消）+ batch_exec/batch_cancel + ottr://batch-result
// 逐主机结果事件。执行模型与测试面论证见模块文档。
pub mod batch;
// cron 定时任务命令域（Phase 4 Task 1，缺口① + 终审风险#2 清偿）：调度器
// spawn 点（vault 就绪后，hostkey_audit 同款挂点）+ cj_* 命令 +
// ottr://cron-run 事件。宿主裁定论证见模块文档与 ottr-monitor::cron。
pub mod cron;
// 监控采集命令域（Phase 3 Task 1，B4 上半）：MonitorManager（per-session
// 采样任务 owner，ForwardManager 同款模式）+ monitor_start/stop +
// ottr://monitor 事件推前端。
pub mod monitor;
// MCP 命令域（Phase 4 Task 3，C1）：MCP stdio server 引擎（UDS listener +
// 授权矩阵执行 + 逐次审批门）+ mcp_* 命令面。协议核在 crate::mcp，
// relay 子进程在 bin/ottr-mcp.rs；形态裁定论证见模块文档。
pub mod mcp;
// MCP 客户端命令域（Ottr 作为 MCP 客户端——连外部 MCP server）：server 清单
// CRUD + 列工具/调工具（一次性会话：起进程 → initialize → tools/* → 收进程）。
// 协议核在 crate::mcp_client，配置表在 ottr-vault 的 mcp_servers。
pub mod mcp_servers;
// 会话录制命令域（Phase 3 Task 5，B3）：RecordingHandle（tee 写盘线程 owner）
// + recording_start/stop/read/list/search/delete/export + 会话退出自动收尾。
pub mod recording;
// SMTP 通知命令域（Phase 3 Task 3，B5 渠道全矩阵）：smtp_send 单命令
// （lettre tokio1 + native-tls；选型与安全面论证见模块文档）。其余 11 渠道
// 适配器在前端 fetch（frontend/notify/channels/*），不经 Rust。
pub mod notify;
// 远端文件本地编辑域（Phase 2 Task 3，B10 上半）：编辑会话表 + 轮询防抖 +
// 冲突检测回传 + 清理（显式关闭/会话消失/App 退出/24h 惰性清扫）。
pub mod remote_edit;
// FTP/FTPS 会话域（Phase 2 Task 5，B10 下半第二后端）：ftp_attach_host_session
// + 会话表分派支撑（面板命令面在 transfer.rs 按 id 路由，命令名不变）。
pub mod ftp;
pub mod local_term;
// 本地终端会话的 AI 动作本机实现（2026-12-17）：独立进程执行 + 家目录内读取，
// 纯函数、不依赖 AppState——作用域 / 档位 / 护栏 / 复核等闸门全在 ai_session.rs。
// 独立测试二进制 tests/ai_local_exec.rs 在三平台 CI runner 上真跑本模块。
pub mod ai_local;
// AI 附件（2026-12-18）：读取**刚拖进主窗**的图片——授权只来自系统拖放事件的记账
//（lib.rs 启动时挂的旁观钩子），读取一次性、带有效期、只认四种图片扩展名。
pub mod ai_attach;
// 测量构建的测试驱动命令域（包 A：终端输入埋点与应用内测试驱动，2026-12-14）：
// driver_read_scenario / driver_write_result / driver_startup_check / driver_finish。
// 仅 input-trace-driver feature 编译——默认（发布）构建整个模块不存在，命令未
// 注册、webview invoke 不可达、二进制里搜不到标记字符串（lib.rs 注册表同步 cfg 门）。
#[cfg(feature = "input-trace-driver")]
pub mod driver;
// 测量构建的应用标识（desktop/tauri.measurement.conf.json 覆盖文件）。与正式版
// （com.ottr.app）/调试构建（com.ottr.app.devshot）隔离：单实例、数据目录、
// WebView 存储都按标识分开。无 cfg——startup_configuration_guard 的两个形态
// （feature 开/关）都要引用它。
pub const MEASUREMENT_IDENTIFIER: &str = "com.ottr.app.measurement";

/// 启动一致性判定结论：Allow = 放行；Abort(reason) = 打印原因并退出。
#[derive(Debug, PartialEq)]
pub enum StartupVerdict {
    /// 放行。
    Allow,
    /// 拒绝启动（reason 是给人看的完整原因，guard 打到 stderr 后退出）。
    Abort(String),
}

/// 启动一致性判定（纯函数，供真机 guard 与单测共用）：三种不一致各有结论。
/// * `feature_on`：input-trace-driver 是否编译；
/// * `identifier_matches`：当前应用标识是否等于 MEASUREMENT_IDENTIFIER；
/// * `handshake_seen`：前端驱动握手状态——None = 启动时刻（还没握手机会，
///   不判这项）；Some(false) = 看门狗超时时刻前端仍未握手（前端开关没开）。
///
/// 正式形态（feature 关 + 非测量标识）恒放行，握手状态无关。
pub fn evaluate_startup_configuration(
    feature_on: bool,
    identifier_matches: bool,
    handshake_seen: Option<bool>,
) -> StartupVerdict {
    match (feature_on, identifier_matches) {
        (true, false) => StartupVerdict::Abort(format!(
            "input-trace-driver 已编译但应用标识不是 {MEASUREMENT_IDENTIFIER}：测量构建须带 desktop/tauri.measurement.conf.json 覆盖。"
        )),
        (false, true) => StartupVerdict::Abort(format!(
            "应用标识是测量标识（{MEASUREMENT_IDENTIFIER}）但 input-trace-driver feature 未开启：测量构建须同时带 desktop/tauri.measurement.conf.json 覆盖与 --features input-trace-driver。"
        )),
        (true, true) => match handshake_seen {
            Some(false) => StartupVerdict::Abort(
                "Rust 编译了驱动但前端 10 秒内未握手（前端 VITE_OTTR_INPUT_TRACE 开关未开或驱动模块未加载）。".into(),
            ),
            _ => StartupVerdict::Allow,
        },
        (false, false) => StartupVerdict::Allow,
    }
}

/// 包 A 启动一致性核对（2026-12-14）：前端开关、Rust feature、应用标识三者
/// 必须一致，缺一报错退出。判定收在 evaluate_startup_configuration（纯函数，
/// 有自动化用例），本函数只负责取运行时状态、打印原因与退出。
/// 两种形态注意：**「前端开关开、Rust feature 没编译」这一形态拦不住**——
/// feature 没编译时这些命令与核对代码都不存在，前端只出红条（driver_startup_check
/// 调不到，testDriver 自报错误），数据无风险（隔离面不成立前无命令可达），
/// 发布产物泄漏检查兜底；其余形态都硬拦。
pub fn startup_configuration_guard(app: &tauri::App) {
    #[cfg(not(feature = "input-trace-driver"))]
    let feature_on = false;
    #[cfg(feature = "input-trace-driver")]
    let feature_on = true;
    match evaluate_startup_configuration(
        feature_on,
        app.config().identifier == MEASUREMENT_IDENTIFIER,
        None,
    ) {
        StartupVerdict::Allow => {}
        StartupVerdict::Abort(reason) => {
            eprintln!("[driver] {reason}退出。");
            std::process::exit(1);
        }
    }
    #[cfg(feature = "input-trace-driver")]
    {
        std::thread::Builder::new()
            .name("driver-handshake-watchdog".into())
            .spawn(|| {
                std::thread::sleep(std::time::Duration::from_secs(10));
                // 标识已核对过（走到这里必为测量标识），看门狗只判握手。
                match evaluate_startup_configuration(
                    true,
                    true,
                    Some(driver::frontend_handshake_seen()),
                ) {
                    StartupVerdict::Allow => {}
                    StartupVerdict::Abort(reason) => {
                        eprintln!("[driver] {reason}退出。");
                        std::process::exit(1);
                    }
                }
            })
            .expect("spawn driver handshake watchdog");
    }
}
// 同步通道宿主桥（Phase 5 Task 4）：git 通道白名单 exec 桥（argv 形态钉死，
// 清偿 task-2-report 披露的「webview 生产 exec 桥未落」）+ 信封口令钥匙链
// （task-2 裁定「存钥匙链归 Task 4」）。模块文档见本文件。
pub mod session;
pub mod sync_git;
// 同步 WebDAV 通道 HTTP 代理（product-ready T4，BL-524 清偿）：webview 原生
// fetch 生产被 CORS 拦死，改经 invoke 走 Rust reqwest（同源钉死 + method
// 白名单 + Basic 头 Rust 侧拼接）。模块文档见本文件。
pub mod sync_http;
// spike 命令面生产闸门（Task 0 Step 4，终审C-2/BL-002）：Phase 0 测量/取数命令
// 不进 release 产物——`spike_report_file` 是 webview 可达的任意路径写原语（路径
// 白名单只是纵深防御）。debug 构建保留供 scripts/验收驱动面；release 构建整个
// 模块不存在 → 命令未注册、webview invoke 不可达（lib.rs 注册表同步 cfg 门）。
#[cfg(debug_assertions)]
pub mod spike;
pub mod state;
pub mod transfer;
// 视图命令域（2026-10-12 跨平台审计）：webview 缩放的键盘/面板入口
// （view_zoom → menu.rs apply_zoom 同一状态源），模块文档见本文件。
pub mod view;
pub mod window_state;
// trzsz 本地文件桥（Phase 2 Task 4，B10 下半）：trzsz.js node 模式的 fs 垫片
// invoke 落点（stat/read/write/list/mkdir/remove/check），模块文档见本文件。
pub mod trzsz_fs;

#[cfg(test)]
mod startup_tests {
    use super::*;

    /// feature 开但标识不是测量标识：拦（忘带 tauri.measurement.conf.json 覆盖）。
    #[test]
    fn feature_on_without_measurement_identifier_aborts() {
        match evaluate_startup_configuration(true, false, None) {
            StartupVerdict::Abort(reason) => assert!(reason.contains("应用标识"), "{reason}"),
            other => panic!("应拦，实际 {other:?}"),
        }
    }

    /// 测量标识但 feature 没编译：拦（忘带 --features 的最常见错）。
    #[test]
    fn measurement_identifier_without_feature_aborts() {
        match evaluate_startup_configuration(false, true, None) {
            StartupVerdict::Abort(reason) => assert!(reason.contains("feature"), "{reason}"),
            other => panic!("应拦，实际 {other:?}"),
        }
    }

    /// feature 与标识都对但前端没握手：拦（前端开关没开，看门狗超时时刻）。
    #[test]
    fn feature_and_identifier_ok_without_handshake_aborts() {
        match evaluate_startup_configuration(true, true, Some(false)) {
            StartupVerdict::Abort(reason) => assert!(reason.contains("握手"), "{reason}"),
            other => panic!("应拦，实际 {other:?}"),
        }
    }

    /// 正式形态（feature 关 + 非测量标识）放行；启动时刻（握手 None）与
    /// 已握手都放行。
    #[test]
    fn production_form_and_ok_forms_allow() {
        assert_eq!(
            evaluate_startup_configuration(false, false, None),
            StartupVerdict::Allow
        );
        assert_eq!(
            evaluate_startup_configuration(true, true, None),
            StartupVerdict::Allow
        );
        assert_eq!(
            evaluate_startup_configuration(true, true, Some(true)),
            StartupVerdict::Allow
        );
    }
}
