//! 本地终端会话 AI 执行 / 读取的验收面（2026-12-17）。
//!
//! **独立测试二进制**：只经 `ottr_lib::ai_local` 的纯函数面，不引用 Tauri 界面层
//! ——这是它能在 Windows runner 上起得来的前提（引用界面层的测试二进制在
//! Windows 起不来：上游 tauri#14580；先例 `tests/mcp_pipe_fixture.rs`）。
//!
//! 真跑本机 shell：起进程、接管输出、超时杀整组进程、家目录内读取。Linux 随
//! 「全量 Rust 测试」任务跑；macOS / Windows 没有测试机，由 spike-build 矩阵
//! 任务在 CI runner 上实跑（这两平台的运行行为只有这里能验）。
//!
//! 平台差异只落在「用哪个 shell、命令怎么写」上：POSIX 侧统一用 `/bin/sh`
//! （不读 profile、不依赖 `$SHELL`，隔离且确定）；Windows 侧用 `cmd.exe` 与
//! `powershell.exe`。
//!
//! Run: `cargo test -p ottr --test ai_local_exec`

use std::time::{Duration, Instant};

use ottr_lib::ai_local::{
    ShellInvocation, ShellKind, exec_with_timeout, run_shell, shell_invocation, shell_label,
};

#[cfg(unix)]
fn sh(command: &str) -> ShellInvocation {
    shell_invocation("/bin/sh", command)
}

#[cfg(windows)]
fn cmd(command: &str) -> ShellInvocation {
    shell_invocation("cmd.exe", command)
}

#[cfg(windows)]
fn powershell(command: &str) -> ShellInvocation {
    shell_invocation("powershell.exe", command)
}

/// 行尾归一（Windows 的 cmd / PowerShell 输出带 CRLF）。
fn norm(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).replace("\r\n", "\n")
}

// ---------------------------------------------------------------------------
// shell_invocation / shell_label（纯函数）
// ---------------------------------------------------------------------------

#[test]
fn shell_invocation_sh_adds_login_and_c_command() {
    let inv = shell_invocation("/bin/zsh", "echo hi");
    assert_eq!(inv.program, "/bin/zsh");
    assert_eq!(inv.kind, ShellKind::Posix);
    let args: Vec<String> = inv
        .args
        .iter()
        .map(|a| a.to_string_lossy().into_owned())
        .collect();
    assert_eq!(args, vec!["-l", "-c", "echo hi"]);
}

#[test]
fn shell_invocation_cmd_uses_d_c() {
    let inv = shell_invocation("C:\\Windows\\System32\\cmd.exe", "echo hi");
    assert_eq!(inv.kind, ShellKind::Cmd);
    let args: Vec<String> = inv
        .args
        .iter()
        .map(|a| a.to_string_lossy().into_owned())
        .collect();
    assert_eq!(args, vec!["/d", "/c", "echo hi"]);
}

#[test]
fn shell_invocation_powershell_sets_utf8_console() {
    let inv = shell_invocation(
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
        "Get-Date",
    );
    assert_eq!(inv.kind, ShellKind::PowerShell);
    let args: Vec<String> = inv
        .args
        .iter()
        .map(|a| a.to_string_lossy().into_owned())
        .collect();
    for flag in ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"] {
        assert!(args.iter().any(|a| a == flag), "missing {flag}: {args:?}");
    }
    let script = args.last().unwrap();
    assert!(
        script.contains("OutputEncoding"),
        "no UTF-8 console setup: {script}"
    );
    assert!(
        script.ends_with("Get-Date"),
        "command must come last: {script}"
    );
}

#[test]
fn shell_label_strips_path_and_exe_suffix() {
    assert_eq!(shell_label("/bin/zsh"), "zsh");
    assert_eq!(shell_label("/usr/local/bin/fish"), "fish");
    assert_eq!(
        shell_label("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"),
        "powershell"
    );
    assert_eq!(shell_label("C:\\Windows\\System32\\cmd.exe"), "cmd");
}

// ---------------------------------------------------------------------------
// run_shell：真实起进程
// ---------------------------------------------------------------------------

#[tokio::test]
async fn exec_captures_stdout_and_reports_zero_exit() {
    #[cfg(unix)]
    let inv = sh("echo ottr-ok");
    #[cfg(windows)]
    let inv = cmd("echo ottr-ok");

    let out = run_shell(&inv, None, Duration::from_secs(20))
        .await
        .unwrap();
    assert!(!out.timed_out);
    assert_eq!(out.exit_status, Some(0));
    assert!(norm(&out.stdout).contains("ottr-ok"), "{:?}", out.stdout);
}

#[tokio::test]
async fn exec_reports_stderr_and_exit_code() {
    #[cfg(unix)]
    let inv = sh("echo ottr-err >&2; exit 3");
    #[cfg(windows)]
    let inv = cmd("echo ottr-err 1>&2 & exit /b 3");

    let out = run_shell(&inv, None, Duration::from_secs(20))
        .await
        .unwrap();
    assert!(!out.timed_out);
    assert_eq!(out.exit_status, Some(3));
    assert!(norm(&out.stderr).contains("ottr-err"), "{:?}", out.stderr);
}

#[tokio::test]
async fn exec_times_out_and_reports_it() {
    #[cfg(unix)]
    let inv = sh("sleep 30");
    #[cfg(windows)]
    let inv = powershell("Start-Sleep -Seconds 30");

    let started = Instant::now();
    let out = run_shell(&inv, None, Duration::from_secs(1)).await.unwrap();
    assert!(out.timed_out, "expected a timeout");
    assert_eq!(out.exit_status, None);
    assert!(
        started.elapsed() < Duration::from_secs(15),
        "timeout path took {:?}",
        started.elapsed()
    );
}

#[cfg(unix)]
#[tokio::test]
async fn exec_timeout_kills_the_whole_process_group() {
    let dir = tempfile::tempdir().unwrap();
    let pid_file = dir.path().join("pid");
    // 后台孙进程把 pid 落盘；壳自己再挂 60s → 必然超时。
    let inv = sh(&format!(
        "sleep 60 & printf %s $! > {}; sleep 60",
        pid_file.display()
    ));

    let out = run_shell(&inv, None, Duration::from_secs(1)).await.unwrap();
    assert!(out.timed_out);

    let pid = std::fs::read_to_string(&pid_file)
        .unwrap()
        .trim()
        .to_string();
    assert!(!pid.is_empty(), "grandchild pid was not recorded");
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let alive = std::process::Command::new("ps")
            .args(["-p", &pid])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        if !alive {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "grandchild {pid} survived the group kill"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

#[cfg(unix)]
#[tokio::test]
async fn exec_does_not_wait_for_background_children() {
    // 后台子进程握着 stdout 的写端：壳一退出就要返回，不能等到它结束。
    let inv = sh("sleep 30 & echo done");

    let started = Instant::now();
    let out = run_shell(&inv, None, Duration::from_secs(20))
        .await
        .unwrap();
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "waited {:?} for a background child",
        started.elapsed()
    );
    assert!(!out.timed_out);
    assert_eq!(out.exit_status, Some(0));
    assert!(norm(&out.stdout).contains("done"), "{:?}", out.stdout);
}

#[tokio::test]
async fn exec_keeps_only_the_first_64k_plus_one() {
    #[cfg(unix)]
    let inv = sh("head -c 200000 /dev/zero");
    #[cfg(windows)]
    let inv = powershell("[Console]::Out.Write('a' * 200000)");

    let out = run_shell(&inv, None, Duration::from_secs(30))
        .await
        .unwrap();
    assert!(!out.timed_out);
    // 多留的 1 字节是「确实截断了」的判据（消费侧 cap_exec_output 据此标记）。
    assert_eq!(
        out.stdout.len(),
        64 * 1024 + 1,
        "stdout = {} bytes",
        out.stdout.len()
    );
    assert!(out.stderr.is_empty(), "{:?}", out.stderr);
}

#[tokio::test]
async fn exec_stdin_is_closed() {
    // 读标准输入的命令必须立刻见到 EOF，不能挂到超时。
    #[cfg(unix)]
    let inv = sh("cat");
    #[cfg(windows)]
    let inv = cmd("findstr ottr-never-matches");

    let started = Instant::now();
    let out = run_shell(&inv, None, Duration::from_secs(20))
        .await
        .unwrap();
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "a stdin reader hung for {:?}",
        started.elapsed()
    );
    assert!(!out.timed_out);
    assert!(out.exit_status.is_some());
}

// ---------------------------------------------------------------------------
// exec_with_timeout：对外入口（本地终端同款 shell + 家目录）
// ---------------------------------------------------------------------------

#[tokio::test]
async fn exec_with_timeout_uses_the_users_shell() {
    let out = exec_with_timeout("echo ottr-local-ok", Duration::from_secs(30))
        .await
        .unwrap();
    assert!(!out.timed_out, "timed out: {:?}", out);
    assert_eq!(out.exit_status, Some(0), "{:?}", out);
    assert!(
        norm(&out.stdout).contains("ottr-local-ok"),
        "{:?}",
        out.stdout
    );
}
