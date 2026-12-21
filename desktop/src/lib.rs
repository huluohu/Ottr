// 会话管理（Phase 1 Task 7）：在 Phase 0 数据面（合批转发 + 二进制通道）之上
// 补全连接生命周期——
//   * `attach_host_session(host_id, …)`：vault 取主机/凭据（明文只在 Rust 侧解密，
//     前端永不接触），TOFU host key 策略（首连 pending 入库 + 事件问询前端确认，
//     changed 默认拒绝 + 显式接受才放行），传输层 keepalive 60s；
//   * `host_key_decision`：前端确认框的裁定回传（挂起的 connect 就地放行/拒绝）；
//   * `ottr://session-closed` 事件：连接自行断开（对端关闭/keepalive 超时）时
//     通知前端触发重连状态机（关标签的主动 drop 不需要前端反应）。
// `attach_session`（host/port/username/password 直传、指纹 pin）保留为 scripts/
// 驱动脚本的命令面（台账裁定）；UI 侧 ?spike= 页面随多标签重构删除。
//
// Task 7 字节账目：Rust 侧转发计数（forwarded_bytes/frames/input_bytes/writes/pty_read_bytes）
// + send 失败显式计数（send_failed_bytes/send_failed_frames/failed —— M-2 失败策略，
// flush_batch 文档）经 `session_stats` 可读；`OTTR_BATCH_DEBUG=1` 时逐批打 debug 日志。
mod commands;
#[cfg(target_os = "macos")]
mod dock_menu;
pub mod hostkey_audit;
pub mod importers;
pub mod keys;
pub mod menu;
// 数据目录唯一出口（2026-10-13 Windows 便携版）：安装版 = app_data_dir，
// 便携版（exe 旁有 portable.flag）= exe 旁 data/。全部持久化落盘面经此。
pub mod paths;
mod vibrancy;
// MCP 协议核（Phase 4 Task 3，C1）：纯 JSON-RPC/MCP 消息层（无 tauri/IO 依赖），
// 引擎装配与命令面在 commands/mcp.rs，stdio relay 子进程在 bin/ottr-mcp.rs。
pub mod mcp;
// MCP 客户端协议核（Ottr 作为 MCP 客户端）：连**外部** MCP server（stdio 传输），
// 列工具 / 调工具。与上面的 server 侧协议核严格对偶，常量不复制一份。
pub mod mcp_client;
pub mod security;
pub mod ssh_config;
pub mod vault;

use std::sync::Arc;

use tauri::{Emitter, Manager};

// Task 0（BL-004）拆分装配：命令域在 commands/*（会话/传输/编码/spike），共享
// 状态核在 commands::state，lib.rs 回归薄装配（Global Constraint：lib.rs 只减
// 不增，Phase 2 新命令一律进 commands/ 对应域）。examples/驱动脚本与 menu.rs 的
// crate 根消费面（ottr_lib::{forward_pty_loop, SessionCounters, TextTail,
// SessionCloseReason, inject_shell_integration, ShellIntegrationOutcome} /
// crate::{AppState}）经一次 small re-export 保持原路径不变（disconnect_all_*
pub(crate) use commands::session::disconnect_all_core;
pub use commands::session::{
    SessionCloseReason, ShellIntegrationOutcome, forward_pty_loop, inject_shell_integration,
};
pub(crate) use commands::state::AppState;
pub use commands::state::{
    SessionCounters, SessionOutputGate, SessionResizeSlot, SessionStats, TextTail, snapshot,
};
// Phase 3 Task 6（B9）：指纹巡检面公开给夹具集成测试（tests/hostkey_fixture.rs：
// 真 ssh-keyscan 探测 → classify → mark_changed 全链）。
pub use hostkey_audit::{AuditOutcome, audit_once, keyscan_line_fingerprint, probe_endpoint};
// Phase 3 Task 5（B3）：录制面公开给夹具集成测试（tests/recording_fixture.rs
// 真容器全链：tee → auto-finalize → parse/FTS/export）与 example 直驱。
pub use commands::recording::{
    ExportEvent, RecorderSlot, RecordingHandle, auto_finalize_on_exit, export_recording,
    read_recording,
};
// Phase 2 Task 1（B7）：ForwardManager 公开给夹具集成测试（真容器断线恢复链）。
pub use commands::forward::ForwardManager;
// Phase 3 Task 4（B6）：批量执行池核公开给夹具集成测试（tests/batch_fixture.rs：
// 同容器双连 = 两主机，真 exec 通道跑并发池/超时）。
pub use commands::batch::{
    BatchResultEvent, BatchStatus, BatchTargetInput, ExecResolver, run_batch,
};
// 本地终端会话 AI 执行 / 读取的纯函数面公开给独立测试二进制
// （tests/ai_local_exec.rs：真起 shell、超时杀整组进程、家目录读取——macOS /
// Windows 没有测试机，由 CI runner 实跑；引用界面层的测试二进制在 Windows
// 起不来，见上游 tauri#14580）。
pub use commands::ai_local;
// Phase 2 Task 3（B10 上半）：远端编辑生命周期核公开给夹具集成测试
// （tests/remote_edit_fixture.rs：下载→编辑→回传→冲突→覆盖→清理全链）。
pub use commands::remote_edit::{
    EditEntry, EditMap, EditPollStatus, LocalDecision, LocalStamp, apply_save_bookkeeping,
    close_all_edits, edit_close, edit_close_session, edit_dismiss, edit_open, edit_poll, edit_save,
    local_stamp, poll_decision, sweep_stale_edits, temp_path_for, temp_root,
};
// Phase 4 Task 3（C1）：MCP 引擎核公开给夹具集成测试（tests/mcp_fixture.rs：
// relay 子进程 + UDS + 授权矩阵 + 真 exec/SFTP 全链）。spawn_listener 两端
// 各有实现（unix UDS / windows 命名管道），随源门控。
#[cfg(any(unix, windows))]
pub use commands::mcp::spawn_listener;
pub use commands::mcp::{ApprovalGate, HostSessionResolver, McpEngine};

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 单实例（「窗口回不来」此类问题三端收口 2026-10-12）：主窗隐藏（关窗到
    // 托盘默认开）后点任务栏固定图标/启动器会拉起第二进程——Win/Linux 没有
    // macOS 的 applicationShouldHandleReopen 语义，双开即双托盘 + vault 争锁。
    // 二实例启动即退，本回调在首实例里恢复主窗（等价 macOS Dock 点击）。
    // 三端实现（Win 命名互斥 / Linux D-Bus / macOS Unix socket），macOS 顺带
    // 防住 `open -n` 双开。官方要求最先注册——二实例尽早死，不做任何重活。
    // 与 app.restart()（vault_reset）的交互：restart 是 spawn→exit(0)，旧进程
    // socket 来不及走 RunEvent::Exit 清理即死亡，残留 socket 在新实例侧命中
    // 插件的 NotFound/ConnectionRefused 兜底（清理后自立为单例），不误杀。
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            menu::show_main_window(app);
        }))
        // Task 11 / Spike #8：系统通知（macOS 首次调用触发系统授权）。
        .plugin(tauri_plugin_notification::init())
        // 外发 HTTP 收口（告警渠道 webhook / AI Provider 测连）：前端 outboundFetch
        // 经本插件走 Rust reqwest——webview 裸 fetch 跨域必被 CORS 拦（Load failed）。
        .plugin(tauri_plugin_http::init())
        // Phase 2 Task 4（B10 下半）：trzsz 传输文件/目录选择（原生对话框）。
        .plugin(tauri_plugin_dialog::init())
        // 应用内检查更新（2026-10-09）：endpoints/pubkey 在 tauri.conf.json
        // plugins.updater；设置页通用面板经 JS 插件 check/downloadAndInstall。
        .plugin(tauri_plugin_updater::Builder::new().build())
        // 文件面板传输完成后的「打开 / 在文件夹中显示」（feat/file-panel-enhancements）。
        .plugin(tauri_plugin_opener::init())
        .manage(AppState::default())
        // T11（A7）：自动锁定计时状态（失焦起 N 分钟计时，重聚焦作废；
        // Arc 共享给窗口事件闭包与 spawn 的计时任务）。
        .manage(Arc::new(security::AutoLockState::default()))
        // Phase 2 Task 4 Fix round 1（I-1）：trzsz 本地文件桥的会话级授权白名单
        // （授权只来自对话框/拖拽登记 trzsz_grant；七命令入口校验；scope=前端会话 id）。
        .manage(commands::trzsz_fs::TrzszGrants::default())
        // AI 附件（2026-12-18）：刚拖进主窗的文件路径记账（ai_attach_read_image /
        // ai_attach_read_text_file 只认这里记下的路径；记账来自 setup 里挂的拖放事件
        // 旁观钩子）。
        .manage(Arc::new(commands::ai_attach::DroppedFiles::default()))
        // MCP server 生命周期 owner（Phase 4 Task 3，C1）：UDS listener 句柄 +
        // 审批登记表（Builder 即 manage——mcp_status 在 vault 初始化窗口可查）。
        .manage(commands::mcp::McpManager::default())
        // Task 16.5：vault 后台初始化状态（Builder 链上即 manage——无钥匙链
        // 访问零开销，`vault_init_status` 命令在初始化窗口期即可安全调用）。
        .manage(vault::VaultInit::default())
        .setup(|app| {
            // 包 A 启动一致性核对（2026-12-14）：前端开关、Rust feature、应用
            // 标识三者一致才放行，缺一报错退出（见 commands::startup_configuration_guard）。
            commands::startup_configuration_guard(app);
            // 默认窗口尺寸对屏收缩（2026-10-18 多平台审计）：tauri.conf 的
            // 1280×832 在小屏（1366×768 笔记本 / 1280×800 老 Air）会超出工作区，
            // tauri 创建窗口不自动 clamp——按主显示器 work_area 收缩（三平台，
            // Monitor::work_area 已有兜底语义）。失败静默：保留配置默认值。
            if let Some(win) = app.get_webview_window("main")
                && let Some(m) = app.primary_monitor().ok().flatten()
            {
                let wa = m.work_area();
                let scale = win.scale_factor().unwrap_or(1.0);
                let cur = win.outer_size().unwrap_or_default();
                // 配置值 = 逻辑 px；work_area = 物理 px，先换算再比较
                let oversized = (cur.width as f64 / scale) > (wa.size.width as f64 / scale)
                    || (cur.height as f64 / scale) > (wa.size.height as f64 / scale);
                if oversized {
                    let w = ((wa.size.width as f64 / scale) * 0.92) as u32;
                    let h = ((wa.size.height as f64 / scale) * 0.88) as u32;
                    let _ = win.set_size(tauri::LogicalSize::new(w, h));
                    let _ = win.center();
                }
                // A12 前置：Win/Linux 先关原生装饰再恢复几何——装饰改客户端
                // 区尺寸，先 apply 后去装饰会差出几 px（B8，跨平台审计表）。
                // macOS 保留原生装饰（红绿灯 + 系统菜单栏）。
                #[cfg(not(target_os = "macos"))]
                if let Err(e) = win.set_decorations(false) {
                    eprintln!("[setup] set_decorations(false) failed: {e}");
                }
                // 窗口状态记忆（2026-11-07 用户需求）：记住上次的窗口尺寸/
                // 位置/最大化，启动恢复（remember off = 保持 tauri.conf 默认；
                // 记忆值覆盖上面的配置收缩——它来自用户真实的上次会话）。
                commands::window_state::apply_on_launch(&win);
            }
            // Task 5：vault 打开并托管（app_data_dir + 钥匙链 Master Key）。
            // T16 判别实验（task-16-report.md §3，Exp10/14 阳性）：setup 主线程
            // 的钥匙链 SecItem 访问在 macOS 27 + ad-hoc 每次重建签名（ACL 失配）
            // 场景触发 securityd 交互路径，把主窗 frame 归零（打包产物整体不可
            // 用）；Exp13 证明纯阻塞无害——元凶是钥匙链访问本身，不是「耗时」。
            // Task 16.5 修复：init 移到后台线程（完成后 manage VaultState → 置
            // Ready → 发 ottr://vault-ready；失败置 Failed 发
            // ottr://vault-init-failed）。前端就绪门（VaultInitGate）在 Ready 前
            // 不发首批 vault 命令；T11 锁定语义矩阵不变（Ready 后照旧
            // status 查询 → keyring 模式进主 UI / password 模式进 LockScreen）。
            // 竞态契约：线程内 manage 严格先于 Ready 置位与事件（见 vault.rs
            // VaultInit 文档），就绪后命令面与旧实现逐字等价。
            // 线程在本 setup 尾部（menu::setup 之后）才 spawn：vault-ready 会触发
            // 菜单/托盘文案重建（on_vault_ready），晚 spawn 消除「重建与初始构建
            // 并发」的窗口——init 的钥匙链访问本就不占 setup 主线程，先后无碍。

            // AI 附件（2026-12-18）：记录系统拖放进主窗的文件路径——**只旁观**，不改变
            // 拖放行为（框架默认的拖放处理照旧把事件发给网页）。ai_attach_read_image /
            // ai_attach_read_text_file 只认这里记下的路径，网页无从伪造授权。
            //
            // 必须挂**窗口事件**（2026-12-21 Linux 真机抓到）：主窗口是「整个窗口就是
            // 网页」的形态，框架把系统拖放作为窗口事件派发（框架自己也是在窗口事件里
            // 才转成网页事件发给前端）；on_webview_event 只对子网页生效，首版挂错了
            // 地方 → 拖放从不记账、读取一律被拒。契约测试钉住这条。
            if let Some(win) = app.get_webview_window("main") {
                let drop_win = win.clone();
                win.on_window_event(move |event| {
                    if let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop {
                        paths, ..
                    }) = event
                    {
                        commands::ai_attach::record(drop_win.app_handle(), paths.clone());
                    }
                });
            }

            // A10（Task 1）：系统主题监听。前端主通道是 matchMedia(prefers-color-scheme)
            // （frontend/theme/ThemeContext.tsx）；这里补 Rust 侧兜底推送 `ottr://system-theme`
            // （payload: "light"/"dark"）——Linux WebKitGTK 对系统明暗动态跟随不可靠，
            // 由窗口 ThemeChanged 事件兜底。初始值无需推送：前端挂载时读 matchMedia。
            // T11：同一挂点接 Focused → security::AutoLockState（失焦自动锁定计时）。
            if let Some(win) = app.get_webview_window("main") {
                // （A12 set_decorations 已前置到窗口几何恢复之前，见上方 B8 注）
                // theme-suite T3：主窗毛玻璃效果**常开**（macOS vibrancy /
                // Windows acrylic / Linux 跳过——平台分支见 vibrancy.rs）。
                // 非 Glass 主题画满不透明背景，效果不可见；Glass 主题的半透明
                // 面透出系统模糊。失败不阻断启动（增强面，alpha 兜底可读）。
                match vibrancy::apply_window_vibrancy(&win) {
                    Ok(effect) => eprintln!("[setup] window vibrancy: {} applied", effect.label()),
                    Err(e) => eprintln!("[setup] window vibrancy: {e}"),
                }
                let autolock: Arc<security::AutoLockState> =
                    app.state::<Arc<security::AutoLockState>>().inner().clone();
                let watcher = win.clone();
                win.on_window_event(move |event| {
                    match event {
                        tauri::WindowEvent::ThemeChanged(theme) => {
                            let _ = watcher.emit("ottr://system-theme", theme.to_string());
                        }
                        // T11 自动锁定：失焦起计时 / 重聚焦作废（generation 机制见
                        // security.rs）。keyring 模式 / 已锁定 / 配置关闭时 no-op。
                        tauri::WindowEvent::Focused(focused) => {
                            autolock.on_focus_changed(watcher.app_handle(), *focused);
                        }
                        // A12（Task 14）关窗到托盘：开关开（默认）→ 拦截关闭 +
                        // 隐藏主窗（会话保活）；托盘菜单/左键可恢复。
                        tauri::WindowEvent::CloseRequested { api, .. } => {
                            // 窗口状态记忆：关窗（含关到托盘的隐藏路径）时几何
                            // 还在，先落盘再交给托盘语义。
                            commands::window_state::persist(&watcher);
                            menu::on_close_requested(watcher.app_handle(), api);
                        }
                        _ => {}
                    }
                });
            }

            // A12（Task 14）：macOS 原生菜单 + 三端托盘 + 关窗到托盘设置面 +
            // 语言切换重建监听（menu.rs 模块文档）。失败即启动失败——菜单/托盘
            // 是 A12 的承诺面，静默缺失会让功能面漂移。
            menu::setup(app.handle())?;

            // vault 后台初始化（Task 16.5，见上注释）：setup 主线程不再触碰
            // 钥匙链——主窗创建/显示不被阻塞，frame 归零路径就此消除。
            {
                let handle = app.handle().clone();
                let tracker = app.state::<vault::VaultInit>().inner().clone();
                std::thread::Builder::new()
                    .name("vault-init".into())
                    .spawn(move || {
                        let t0 = std::time::Instant::now();
                        match vault::init(&handle) {
                            Ok(vault_state) => {
                                // 顺序即契约：先 manage（此后 State 可解析），
                                // 再置 Ready、再发事件（前端见 Ready 即 State 必在）。
                                handle.manage(vault_state);
                                tracker.set(vault::VaultInitStatus::Ready);
                                let _ = handle.emit("ottr://vault-ready", ());
                                eprintln!(
                                    "[vault] background init ok in {}ms",
                                    t0.elapsed().as_millis()
                                );
                                // B9 指纹巡检调度器（Phase 3 Task 6）：vault 就绪
                                // 后起 60s 心跳（开关默认关；内部自检
                                // try_state/锁定/间隔，见 hostkey_audit.rs）。
                                hostkey_audit::spawn_audit_scheduler(handle.clone());
                                // cron 定时任务调度器（Phase 4 Task 1，缺口①）：
                                // vault 就绪后起 20s 心跳对账循环——**引擎宿主裁定
                                // 落地点**：跑在 Rust 运行时、与 webview 生命周期
                                // 解耦（关窗到托盘照跑；真退出即停，语义见
                                // commands/cron.rs 模块文档）。
                                commands::cron::spawn_cron_scheduler(handle.clone());
                                // 孤儿录制归档兜底（F-commands-2 下半）：强杀/
                                // 断电漏网的无行 .cast 在启动时入库归档（可见/
                                // 可删，只归档不删除；安全窗防误伤在录文件）。
                                commands::recording::spawn_orphan_sweep(handle.clone());
                                // MCP stdio server（Phase 4 Task 3，C1）：开关开着
                                // 则起 UDS listener（引擎形态与授权模型见
                                // commands/mcp.rs 模块文档；默认关）。
                                commands::mcp::on_vault_ready(&handle);
                                // 初始菜单/托盘在 vault 就绪前以 En 兜底构建；
                                // 就绪后按 settings ui.language 真值重建纠偏。
                                menu::on_vault_ready(&handle);
                            }
                            Err(e) => {
                                tracker.set(vault::VaultInitStatus::Failed {
                                    error: e.to_string(),
                                });
                                let _ = handle.emit("ottr://vault-init-failed", e.to_string());
                                eprintln!("[vault] background init failed: {e}");
                            }
                        }
                    })
                    .expect("spawn vault-init thread");
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // 夹具驱动面（直传密码 + 指纹钉死 + 不经库锁）：release 不注册
            // （2026-11-01 安全审计 P2-3，与 spike_* 同口径）。
            #[cfg(debug_assertions)]
            commands::session::attach_session,
            // 测量构建的测试驱动（包 A，2026-12-14）：仅 input-trace-driver
            // feature 注册——默认（发布）构建整个域不存在。
            #[cfg(feature = "input-trace-driver")]
            commands::driver::driver_startup_check,
            #[cfg(feature = "input-trace-driver")]
            commands::driver::driver_read_scenario,
            #[cfg(feature = "input-trace-driver")]
            commands::driver::driver_write_result,
            #[cfg(feature = "input-trace-driver")]
            commands::driver::driver_finish,
            #[cfg(feature = "input-trace-driver")]
            commands::driver::driver_read_secret,
            commands::session::attach_host_session,
            // FTP/FTPS 文件会话（Phase 2 Task 5；命令域 commands/ftp.rs）
            commands::ftp::ftp_attach_host_session,
            commands::session::host_key_decision,
            commands::session::kbd_interactive_answer,
            commands::session::credential_totp_code,
            commands::session::write_session,
            // AI 目标作用域（feat/ask-ottr-orb Task 1；commands/ai_session.rs）：
            // 作用域开立/上下文/一次性插入/撤销——写面钉死捕获的运行时身份，
            // 绝不按 hostId 兜底；普通击键 write_session 不经此路径。
            commands::ai_session::ai_scope_open,
            commands::ai_session::ai_scope_context,
            commands::ai_session::ai_scope_insert,
            commands::ai_session::ai_scope_revoke,
            // Ask Ottr 执行模式 第一步（Plan 档；commands/ai_session.rs）：
            // 只读面（列目录/读文件，路径规则沿用 read_file 口径）+ 执行面
            // （按模式分派：plan/manual 只登记计划步骤、绝不执行；auto 走
            // 后端放行判定链——授权 + 分级，见 commands/ai_policy.rs）。
            commands::ai_session::ai_scope_list_dir,
            commands::ai_session::ai_scope_read_file,
            commands::ai_session::ai_scope_exec,
            // Ask Ottr 执行模式 第二步（Manual 档；commands/ai_session.rs）：
            // 真执行面——只执行该作用域**已登记**的步骤（stepId 命中登记簿 +
            // actionId 与登记时一致），独立 exec 通道 + 消费侧硬超时（超时显式
            // 关通道，不留悬挂远端 shell），plan/auto 档一律拒。
            commands::ai_session::ai_scope_run_step,
            // 档位升级面（2026-11-04 修补 I-1）：把 plan 档登记的步骤以
            // manual 档**新登记**一条——命令原文只从该作用域的登记簿里取
            // （前端不传命令），新 actionId 一次性；升级只升级、不执行。
            commands::ai_session::ai_scope_upgrade_step,
            commands::ai_attach::ai_attach_read_image,
            commands::ai_attach::ai_attach_read_text_file,
            commands::ai_attach::ai_attach_clipboard_image,
            // Ask Ottr 执行模式 第三步（自动档；commands/ai_policy.rs）：
            // 逐主机自动执行授权 CRUD（默认全拒——无授权行 = 该主机不允许
            // AI 自动执行任何命令）+ 命令分级器（red 直接拒 / 只读白名单 /
            // 逃逸形态与写操作降级为逐条确认）。
            // 本地终端（2026-10-20）：连接本机 shell 的会话；写/缩放/尾部/
            // 关闭复用上方同名单命令（双表回退，见 commands/local_term.rs）。
            commands::local_term::local_term_open,
            commands::encoding::set_session_encoding,
            commands::session::drop_session,
            commands::session::quit_app,
            // 应用重启（2026-10-13）：更新安装完成后「立即重启」入口。
            commands::session::app_restart,
            // 便携模式查询（2026-10-13）：设置→关于据此隐藏「检查更新」。
            paths::app_portable,
            menu::menu_set_theme,
            menu::menu_set_notify_count,
            menu::menu_set_tray_status,
            commands::session::session_disconnect_all,
            commands::session::session_stats,
            commands::session::session_tail,
            // 端口转发中心（Phase 2 Task 1，B7 上半；命令域 commands/forward.rs）
            commands::forward::pf_list,
            commands::forward::pf_create,
            commands::forward::pf_update,
            commands::forward::pf_delete,
            commands::forward::pf_set_enabled,
            commands::forward::pf_start,
            commands::forward::pf_stop,
            // 跳板链（Phase 2 Task 2，B7 下半；命令域 commands/jump.rs）
            commands::jump::jc_list,
            commands::jump::jc_create,
            commands::jump::jc_update,
            commands::jump::jc_delete,
            commands::jump::jc_test,
            // 监控采集（Phase 3 Task 1，B4 上半；命令域 commands/monitor.rs）
            commands::monitor::monitor_start,
            commands::monitor::monitor_stop,
            // 进程浏览器（Phase 3 Task 2，B4 下半）：ps 只读采集 + kill（防注入）
            commands::monitor::monitor_ps,
            commands::monitor::monitor_kill,
            // 日志关键字采样（Phase 4 Task 2，缺口②）：stat+tail 只读复合命令
            commands::monitor::monitor_log_tail,
            // 批量执行（Phase 3 Task 4，B6；commands/batch.rs）：并发池 +
            // 单主机超时 + ottr://batch-result 逐主机结果事件
            commands::batch::batch_exec,
            commands::batch::batch_cancel,
            // 告警规则 + 通知渠道（Phase 3 Task 3，B5；vault 配置面，锁定即拒）
            vault::ar_list,
            vault::ar_create,
            vault::ar_update,
            vault::ar_delete,
            vault::ar_touch_fired,
            vault::nc_list,
            vault::nc_create,
            vault::nc_update,
            vault::nc_delete,
            vault::nc_reveal_config,
            // SMTP 渠道发送（Phase 3 Task 3，B5；commands/notify.rs，lettre）
            commands::notify::smtp_send,
            // cron 定时任务（Phase 4 Task 1，缺口①；commands/cron.rs）：
            // 配置面 CRUD 过锁定门卫，历史/输出读面明文豁免（notify 同款）
            commands::cron::cj_list,
            commands::cron::cj_create,
            commands::cron::cj_update,
            commands::cron::cj_delete,
            commands::cron::cj_runs,
            commands::cron::cj_trigger,
            commands::cron::cj_next_fire,
            commands::cron::cj_run_output,
            // MCP server（Phase 4 Task 3，C1；commands/mcp.rs）：状态/开关 +
            // 授权矩阵 CRUD（过锁定门卫）+ 逐次审批裁定回传
            commands::mcp::mcp_status,
            commands::mcp::mcp_relay_path,
            commands::mcp::mcp_set_enabled,
            commands::mcp::mcp_grants_list,
            commands::mcp::mcp_grants_upsert,
            commands::mcp::mcp_grants_delete,
            commands::mcp::mcp_approval_decision,
            // MCP 客户端（Ottr 作为 MCP 客户端——连外部 MCP server）：server
            // 清单 CRUD（过锁定门卫）+ 列工具/调工具（起子进程的一次性会话）
            commands::mcp_servers::mcp_servers_list,
            commands::mcp_servers::mcp_server_upsert,
            commands::mcp_servers::mcp_server_remove,
            commands::mcp_servers::mcp_server_env_delete,
            commands::mcp_servers::mcp_server_tools,
            commands::mcp_servers::mcp_server_call,
            // Task 13（AI BYOK）：secrets 密封 KV（provider api key）
            vault::secret_set,
            vault::secret_get,
            vault::secret_delete,
            vault::secret_contains,
            // Task 10（A5）：SFTP 文件面板 + 传输队列
            commands::transfer::sftp_list,
            commands::transfer::sftp_realpath,
            commands::transfer::sftp_mkdir,
            commands::transfer::sftp_mkdir_all,
            commands::transfer::sftp_rename,
            commands::transfer::sftp_remove,
            commands::transfer::sftp_chmod,
            commands::transfer::local_list,
            commands::transfer::local_home,
            commands::transfer::local_downloads_dir,
            commands::transfer::local_mkdir,
            commands::transfer::local_remove,
            commands::transfer::local_copy,
            commands::transfer::sftp_download,
            commands::transfer::sftp_upload,
            commands::transfer::transfer_cancel,
            // 远端文件本地编辑（Phase 2 Task 3，B10 上半；命令域 commands/remote_edit.rs）
            commands::remote_edit::remote_edit_open,
            commands::remote_edit::remote_edit_poll,
            commands::remote_edit::remote_edit_save,
            commands::remote_edit::remote_edit_dismiss,
            commands::remote_edit::remote_edit_close,
            // trzsz 本地文件桥（Phase 2 Task 4，B10 下半；命令域 commands/trzsz_fs.rs）
            // Fix round 1（I-1）：grant/revoke 是白名单生命周期（登记即整组替换 /
            // 传输收尾与会话关闭撤销）；七 fs 命令入口全部过白名单校验。
            commands::trzsz_fs::trzsz_grant,
            commands::trzsz_fs::trzsz_revoke,
            commands::trzsz_fs::trzsz_fs_stat,
            commands::trzsz_fs::trzsz_fs_read,
            commands::trzsz_fs::trzsz_fs_write,
            commands::trzsz_fs::trzsz_fs_list,
            commands::trzsz_fs::trzsz_fs_mkdir,
            commands::trzsz_fs::trzsz_fs_remove,
            commands::trzsz_fs::trzsz_fs_check,
            // spike 生产闸门（Task 0 Step 4，BL-002）：release 不注册不可达
            #[cfg(debug_assertions)]
            commands::spike::spike_report_latency,
            // spike 生产闸门（Task 0 Step 4，BL-002）：release 不注册不可达
            #[cfg(debug_assertions)]
            commands::spike::spike_probe_channel,
            // spike 生产闸门（Task 0 Step 4，BL-002）：release 不注册不可达
            #[cfg(debug_assertions)]
            commands::spike::spike_log,
            // spike 生产闸门（Task 0 Step 4，BL-002）：release 不注册不可达
            #[cfg(debug_assertions)]
            commands::spike::spike_keyring_set,
            // spike 生产闸门（Task 0 Step 4，BL-002）：release 不注册不可达
            #[cfg(debug_assertions)]
            commands::spike::spike_keyring_get,
            // spike 生产闸门（Task 0 Step 4，BL-002）：release 不注册不可达
            #[cfg(debug_assertions)]
            commands::spike::spike_keyring_del,
            // spike 生产闸门（Task 0 Step 4，BL-002）：release 不注册不可达
            #[cfg(debug_assertions)]
            commands::spike::spike_notify,
            // spike 生产闸门（Task 0 Step 4，BL-002）：release 不注册不可达
            #[cfg(debug_assertions)]
            commands::spike::spike_report_file,
            // T11（A7）：安全底座——锁定状态机 / 主密码升级 / settings / 剪贴板
            vault::vault_security_status,
            vault::vault_unlock,
            vault::vault_lock,
            vault::vault_upgrade_to_master_password,
            // 降级到免密钥匙链模式（no-lock 任务：password → keyring 向导本体）
            vault::vault_downgrade_to_keychain,
            vault::settings_get,
            vault::settings_set,
            // Phase 5 Task 3（同步编排）：分类快照导出/导入（过锁定门卫，
            // ottr-vault sync_snapshot 模块；编排引擎在 frontend/sync/SyncStore.ts）
            vault::sync_export_categories,
            vault::sync_import_categories,
            // Phase 5 Task 4（同步 UI 宿主桥，commands/sync_git.rs）：git 通道
            // 白名单 exec 桥（argv 形态钉死 + scratch 命名空间）+ 信封口令钥匙链
            commands::sync_git::sync_git_exec,
            commands::sync_git::sync_git_scratch,
            commands::sync_git::sync_git_scratch_write,
            commands::sync_git::sync_git_scratch_cleanup,
            commands::sync_git::sync_passphrase_set,
            commands::sync_git::sync_passphrase_get,
            commands::sync_git::sync_passphrase_del,
            // product-ready T4（BL-524 清偿，commands/sync_http.rs）：WebDAV
            // 通道 HTTP 代理——webview fetch 生产被 CORS 拦死，改走 Rust
            // reqwest（同源钉死 + method 白名单，安全面见模块文档）
            commands::sync_http::sync_http_fetch,
            // Task 16.5（0×0 主窗 frame 修复）：vault 后台初始化就绪门取数面
            vault::vault_init_status,
            // product-ready T5（BL-537 清偿）：锁定屏「忘记密码？」重置应用——
            // confirm 门卫 + 清库/钥匙链 + 进程重启回首启（破坏性命令，语义见
            // vault.rs 模块内注释）
            vault::vault_reset,
            // Task 12（spec §7）：通知管线①应用内通知中心（明文面，锁定可读写）
            vault::notify_insert,
            vault::notify_list,
            vault::notify_mark_read,
            vault::notify_clear,
            vault::notify_unread_count,
            // BL-530：投递失败标记持久化——标记/翻正清账落库（明文面，同上组
            // 锁定语义；前端 frontend/notify/core.ts 写穿，重启 refresh 恢复标记）
            vault::notify_mark_delivery_failed,
            vault::notify_clear_delivery_failure,
            // Task 15（spec §5）：统一历史搜索 ⌘R（明文面，锁定可读写）
            vault::history_insert,
            vault::history_search,
            // Phase 2 Task 7（B1）：会话纪要——数据源命令序列（明文面）+
            // 摘要密文面（summary_insert/list 过锁定门卫，同 secrets）
            vault::history_list_session,
            vault::summary_insert,
            vault::summary_list,
            // Phase 3 Task 5（B3）：会话录制审计回放（明文面，同 history 锁定语义；
            // tee 挂接在 flush_batch，导出经前端 redact，commands/recording.rs）
            commands::recording::recording_start,
            commands::recording::recording_stop,
            commands::recording::recording_list,
            commands::recording::recording_search,
            commands::recording::recording_read,
            commands::recording::recording_delete,
            commands::recording::recording_export,
            security::vault_copy_credential_secret,
            security::clipboard_clear,
            // vault（Task 5 接线，命令名契约见 frontend/vault/api.ts 文件头）
            vault::hosts_list,
            vault::hosts_get,
            vault::hosts_create,
            vault::hosts_update,
            vault::hosts_delete,
            vault::hosts_list_by_group,
            vault::hosts_search,
            vault::credentials_list,
            vault::credentials_get,
            vault::credentials_create,
            vault::credentials_update,
            vault::credentials_delete,
            vault::credentials_reveal,
            vault::host_groups_list,
            vault::host_groups_create,
            vault::host_groups_update,
            vault::host_groups_delete,
            vault::snippets_list,
            vault::snippets_get,
            vault::snippets_search,
            vault::snippets_create,
            vault::snippets_update,
            vault::snippets_delete,
            vault::known_hosts_list,
            vault::known_hosts_upsert,
            vault::known_hosts_verify,
            vault::known_hosts_mark_changed,
            vault::known_hosts_delete,
            vault::known_hosts_import,
            // 指纹巡检（Phase 3 Task 6，B9 收口；模块 hostkey_audit.rs）
            hostkey_audit::known_hosts_probe,
            hostkey_audit::known_hosts_audit_run,
            // 巡检状态面（2026-10-13「Windows 静默空转」修复的设置页可见面）
            hostkey_audit::hostkey_audit_status,
            vault::import_ssh_config,
            vault::import_hosts_csv,
            vault::export_hosts_csv,
            vault::export_hosts_tabby,
            vault::export_hosts_ssh_config,
            vault::export_hosts_xshell,
            // 迁移导入器（Phase 2 Task 10，B3；命令名契约见 frontend/vault/api.ts）
            vault::import_xshell_sessions,
            vault::import_tabby_config,
            // 密钥管理（Task 6，A4；命令名契约见 frontend/vault/api.ts keys 段）
            keys::key_generate,
            keys::key_inspect,
            keys::key_export,
            keys::key_deploy,
            // 视图域（2026-10-12 跨平台审计）：缩放的键盘/面板入口——mac 视图
            // 菜单 view.zoom* 之外的三端统一口（commands/view.rs 模块文档）。
            commands::view::view_zoom,
            // Win11 贴靠（2026-10-13 用户目标）：自绘标题栏布局选择器的落地面。
            commands::view::window_snap,
            // 窗口状态记忆（2026-11-07 用户需求：记住上次的窗口尺寸/最大化；
            // 机器本地文件，不进 vault——几何随设备同步是错的，见模块文档）。
            commands::window_state::window_state_get,
            commands::window_state::window_state_set_remember,
            // MCP 深化（2026-10-13 用户目标）：审批超时可配（改配重启 listener）。
            commands::mcp::mcp_set_approval_timeout,
            commands::session::resize_session,
            // 会话输出暂停门（2026-11-27 内存溢出修复）：webview 隐藏时前端
            // 置 paused，转发循环停读源（端到端背压），可见后恢复。
            commands::session::set_output_paused
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            match event {
                // 启动自激活兜底（2026-10-16「更新后要点一下 Dock 图标才见主页」
                // 修复层二）：经 LaunchServices 启动时系统已激活，本调用幂等无害；
                // 经裸子进程拉起（旧版 restart / 直接 exec 二进制）时补上应用激活
                // ——tao 的 set_focus = makeKeyAndOrderFront + activateIgnoring-
                // OtherApps，窗口上前并成为 key。注意：若未来加「启动隐藏到托盘」
                // 类特性，此处 show 须按该开关让位。
                // cfg 门：修的是 mac 的激活模型；Win/Linux 子进程拉起本就随窗口
                // 创建自激活，保持启动路径零改动（跨平台审计表随修复交付）。
                tauri::RunEvent::Ready => {
                    #[cfg(target_os = "macos")]
                    menu::show_main_window(app);
                }
                // App 退出清理（Phase 2 Task 3）：编辑临时目录随进程收尾。
                // RunEvent::Exit 对 quit_app / 菜单退出 / 正常退出路径统一触发；
                // 异常死亡的漏网残留由 24h 惰性清扫兜底（remote_edit 模块文档）。
                // 窗口状态记忆：托盘「退出」对隐藏窗口不发 per-window
                // CloseRequested——在 ExitRequested（退出已定、窗口仍可查）时
                // 落一次盘；remember off 时 persist 内部 no-op。
                tauri::RunEvent::ExitRequested { .. } => {
                    if let Some(win) = app.get_webview_window("main") {
                        commands::window_state::persist(&win);
                    }
                }
                tauri::RunEvent::Exit => {
                    // 在途录制退出收尾（F-commands-2）：quit_app/托盘退出/⌘Q
                    // 全部 app.exit(0) 直杀，转发循环收尾任务与录制 worker 都
                    // 不会跑——只有这里同步遍历会话表收尾，在录 .cast 才不会
                    // 沦为无库行的孤儿（幂等：已自行收尾的槽位 no-op）。
                    commands::recording::finalize_all_recordings_at_exit(app);
                    commands::remote_edit::close_all_edits(&app.state::<AppState>().edits);
                }
                // macOS 点 Dock 图标（applicationShouldHandleReopen）：主窗被隐藏
                // （关窗到托盘默认开 / 托盘左键切隐藏）时 has_visible_windows=false，
                // tao 原样返回 false，AppKit 不做任何恢复动作——不处理就是用户报告
                // 的「Dock 图标点了没反应」（2026-10-12）。true（窗口可见/最小化）
                // 交给 AppKit 激活/还原，不插手。
                // cfg(macos) 硬门：Reopen 变体本身是 macos-only（tauri app.rs
                // #[cfg]），不门控则 Linux/Windows 编译直接失败——v0.9.0 首次
                // 打 tag 时 CI 三平台构建抓住（2026-10-13），教训 = macOS 专属
                // API 的引用点必须与变体同门。
                #[cfg(target_os = "macos")]
                tauri::RunEvent::Reopen {
                    has_visible_windows: false,
                    ..
                } => {
                    eprintln!("[menu] Reopen(has_visible_windows=false) → show main window");
                    menu::show_main_window(app);
                }
                _ => {}
            }
        });
}
