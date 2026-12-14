//! 测量构建的测试驱动命令域（包 A：终端输入埋点与应用内测试驱动，2026-12-14）。
//!
//! 整个模块仅在 `input-trace-driver` feature 下编译——默认（发布）构建里
//! 不存在这些命令，二进制里搜不到本模块的任何标记字符串。
//!
//! 职责（方案第 10 节「应用内测试驱动」）：
//! * 场景/结果的进出通道：文件读写只在 Rust 侧，路径只从启动环境变量
//!   `OTTR_DRIVER_SCENARIO`（场景 JSON）/ `OTTR_DRIVER_RESULT`（结果 JSON）
//!   读取；前端不碰文件系统、不开监听端口、不请求新的系统权限。
//! * 启动握手与环境元数据：前端开关开着才会调用 [`driver_startup_check`]；
//!   返回值供前端核对一致性并写进结果 JSON 的 env（数据目录、应用标识、
//!   钥匙串命名空间）。场景文件不存在不能静默：环境变量未设 → 前端驱动
//!   不启动；设了但读不到 → 前端把错误写进结果文件后经 [`driver_finish`]
//!   退出。

use std::sync::atomic::{AtomicBool, Ordering};

static FRONTEND_HANDSHAKE: AtomicBool = AtomicBool::new(false);

/// 前端驱动模块已完成握手（[`driver_startup_check`] 被调用过）。
pub fn frontend_handshake_seen() -> bool {
    FRONTEND_HANDSHAKE.load(Ordering::SeqCst)
}

/// 启动握手返回的环境元数据：前端写进结果 JSON 的 env，PR 里以此证明
/// 测量构建的数据目录 / 应用标识 / 钥匙串命名空间与正式版互相隔离。
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverEnvInfo {
    /// 当前应用标识（应为本 crate::commands::MEASUREMENT_IDENTIFIER）。
    pub identifier: String,
    /// 数据根目录（paths::data_root，便携感知）——测量构建独享。
    pub data_dir: String,
    /// 钥匙串命名空间（measurement-keychain feature 下为 ottr.dev.measurement）。
    pub keychain_service: String,
    /// Rust 侧 feature 编译状态（true = 本命令存在即成立）。
    pub feature_on: bool,
    /// 启动环境变量里是否配置了场景文件（未配置 = 前端驱动静默不启动）。
    pub scenario_configured: bool,
}

/// 启动握手 + 环境元数据。前端开关开着才会触发本调用；Rust 侧以此判定
/// 「编译了驱动但前端开关没开」的错配（见 commands::startup_configuration_guard
/// 的握手超时核对）。
#[tauri::command]
pub fn driver_startup_check(app: tauri::AppHandle) -> Result<DriverEnvInfo, String> {
    FRONTEND_HANDSHAKE.store(true, Ordering::SeqCst);
    let data_dir = crate::paths::data_root(&app)?;
    Ok(DriverEnvInfo {
        identifier: app.config().identifier.clone(),
        data_dir: data_dir.display().to_string(),
        keychain_service: ottr_vault::master_key::DEFAULT_SERVICE.to_string(),
        feature_on: true,
        scenario_configured: scenario_path().is_some(),
    })
}

/// 场景文件路径（每次调用现读环境变量，None = 未配置）。
fn scenario_path() -> Option<std::path::PathBuf> {
    std::env::var_os("OTTR_DRIVER_SCENARIO").map(std::path::PathBuf::from)
}

/// 场景读取返回载荷：path 供前端结果 JSON 记真实路径（前端不碰文件系统，
/// 只有 Rust 知道启动环境变量里的实际路径）；content 为场景 JSON 文本。
/// 未配置场景时两者皆 None（驱动静默不启动）。
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioPayload {
    /// 场景文件真实路径（未配置场景时为 None）。
    pub path: Option<String>,
    /// 场景 JSON 内容（未配置场景时为 None）。
    pub content: Option<String>,
}

/// 场景读取核心（纯函数，环境变量不参与）：None = 未配置（驱动静默不启动）；
/// 读不到 → Err（前端把错误写进结果文件后退出，绝不静默跳过——路径写错时
/// 静默会让人以为跑过了）。测试直接传值，不动进程环境（并行测试下改 env
/// 会互踩，且 edition 2024 起 remove_var 为 unsafe，直接排除这类写法）。
fn read_scenario_from(path: Option<std::path::PathBuf>) -> Result<ScenarioPayload, String> {
    let Some(path) = path else {
        return Ok(ScenarioPayload {
            path: None,
            content: None,
        });
    };
    let content = std::fs::read_to_string(&path)
        .map_err(|e| format!("读取场景文件 {} 失败: {e}", path.display()))?;
    Ok(ScenarioPayload {
        path: Some(path.display().to_string()),
        content: Some(content),
    })
}

/// 读取场景文件内容与真实路径（前端结果 JSON 的 scenarioPath 记真实路径，
/// 不记环境变量名）。
#[tauri::command]
pub fn driver_read_scenario() -> Result<ScenarioPayload, String> {
    read_scenario_from(scenario_path())
}

/// 结果写入核心（纯函数，环境变量不参与）：路径未设 → Err（结果无处可写不能
/// 静默丢）。测试直接传值，不动进程环境。
fn write_result_to(path: Option<std::path::PathBuf>, json: &str) -> Result<(), String> {
    let Some(path) = path else {
        return Err("OTTR_DRIVER_RESULT 未设置：结果无处可写".into());
    };
    std::fs::write(&path, json.as_bytes())
        .map_err(|e| format!("写结果文件 {} 失败: {e}", path.display()))
}

/// 写结果 JSON。前端每步之后全量重写一次，异常退出时保留到最后一次落盘。
#[tauri::command]
pub fn driver_write_result(json: String) -> Result<(), String> {
    let path = std::env::var_os("OTTR_DRIVER_RESULT").map(std::path::PathBuf::from);
    write_result_to(path, &json)
}

/// 场景执行结束（跑完或致命错误都经此退出）：测量构建不留窗口打扰业主。
/// code = 0 表示跑完无错误，非零表示结果 errors 非空——无人值守脚本按退出码
/// 判断成败。
#[tauri::command]
pub fn driver_finish(code: i32) {
    std::process::exit(code);
}

/// 读取驱动凭据环境变量：场景夹具声明 `envVar` 时经此取密码密值。只放行
/// `OTTR_DRIVER_` 前缀（场景文件经驱动读进程环境的唯一入口，非前缀名一律
/// 拒绝，防止场景读到任意环境变量）；未设置报错，前端 failFast 记入结果。
#[tauri::command]
pub fn driver_read_secret(name: String) -> Result<String, String> {
    if !name.starts_with("OTTR_DRIVER_") {
        return Err(format!(
            "环境变量名必须以 OTTR_DRIVER_ 开头（拒绝读取：{name}）"
        ));
    }
    std::env::var(&name).map_err(|_| format!("环境变量 {name} 未设置"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 环境变量未设（纯函数传 None）：必须返回 None 载荷（驱动静默不启动），
    /// 不得报错——不碰进程环境（并行测试下改 env 会互踩，且 edition 2024 起
    /// remove_var 为 unsafe，直接排除这类写法）。
    #[test]
    fn read_scenario_returns_none_without_path() {
        let payload = read_scenario_from(None).unwrap();
        assert_eq!(payload.path, None);
        assert_eq!(payload.content, None);
    }

    /// 路径设了但读不到：必须报错（不能静默跳过——路径写错时静默会让人
    /// 以为跑过了）。
    #[test]
    fn read_scenario_errors_on_missing_file() {
        let e = read_scenario_from(Some(std::path::PathBuf::from(
            "/nonexistent/driver-scenario.json",
        )))
        .unwrap_err();
        assert!(e.contains("读取场景文件"), "报错要指明是读场景失败：{e}");
    }

    /// 读取成功时载荷要带回真实路径（前端结果 JSON 的 scenarioPath 依赖它）。
    /// 目录名带测试名：并行测试各用各的临时目录（同 pid 共名会互相 remove）。
    #[test]
    fn read_scenario_includes_real_path_in_payload() {
        let dir =
            std::env::temp_dir().join(format!("ottr-driver-test-read-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("scenario.json");
        std::fs::write(&path, "{\"version\":1,\"steps\":[]}").unwrap();
        let payload = read_scenario_from(Some(path.clone())).unwrap();
        assert_eq!(
            payload
                .path
                .as_deref()
                .map(|p| p.ends_with("scenario.json")),
            Some(true)
        );
        assert_eq!(
            payload.content.as_deref(),
            Some("{\"version\":1,\"steps\":[]}")
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 结果路径未设：写结果必须报错（结果无处可写不能静默丢）。
    #[test]
    fn write_result_requires_path() {
        assert!(write_result_to(None, "{}").is_err());
    }

    /// 结果路径有效：写入成功（临时文件，测完即删）。目录名带测试名：并行
    /// 测试各用各的临时目录（同 pid 共名会互相 remove）。
    #[test]
    fn write_result_writes_file() {
        let dir =
            std::env::temp_dir().join(format!("ottr-driver-test-write-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("result.json");
        write_result_to(Some(path.clone()), "{\"ok\":true}").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\"ok\":true}");
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 非 OTTR_DRIVER_ 前缀的环境变量名必须拒绝（场景文件读进程环境只有
    /// 这一个口子，前缀外的名字不能放行）。
    #[test]
    fn read_secret_rejects_non_prefixed_name() {
        let err = driver_read_secret("HOME".to_string()).unwrap_err();
        assert!(err.contains("OTTR_DRIVER_"));
        let err = driver_read_secret("OTTR_DRIVERX_HOME".to_string()).unwrap_err();
        assert!(err.contains("OTTR_DRIVER_"));
    }
}
