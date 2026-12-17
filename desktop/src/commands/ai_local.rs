//! 本地终端会话的 AI 动作**本机实现**（2026-12-17）：纯函数，不依赖 AppState
//! ——作用域 / 档位 / 护栏 / 复核等所有闸门在 `ai_session.rs`，本模块只管
//! 「在用户本机上把一条命令跑起来、把家目录内的一个文件读出来」。
//!
//! **为什么是独立进程、不打进用户的终端**：远程会话的 AI 命令走独立的 exec
//! 通道（不落用户终端、不进 shell 历史、不抢行缓冲）。本地按同一口径——与
//! 本地终端**同一个 shell**（[`pick_shell`]，登录模式）、从家目录开始，但另起
//! 一个进程、输出直接接管。唯一连着用户终端的仍是 `ai_scope_insert`（只打字
//! 不回车）。
//!
//! **收尾纪律**（与 `SshSession::exec_with_timeout` 同款）：到点**整组杀掉**——
//! Unix 上子进程自成进程组（`process_group(0)`）后 `kill(-pgid, SIGKILL)`，
//! Windows 上 `taskkill /PID <pid> /T /F`，不留悬挂进程。子进程**已退出**时
//! 不杀组：后台子进程（`sleep 30 & echo done`）握着管道写端属正常，壳一退出
//! 就排空管道返回。
//!
//! 独立测试二进制 `tests/ai_local_exec.rs` 经 `ottr_lib::ai_local` 真跑本模块
//! （macOS / Windows 没有测试机，由 CI runner 实跑）。

use std::ffi::OsString;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::{ChildStderr, ChildStdout};

use super::ai_session::{
    AI_SCOPE_EXEC_MAX_BYTES, AI_SCOPE_FILE_HARD_MAX_BYTES, AI_SCOPE_FILE_MAX_BYTES,
    AI_SCOPE_IO_TIMEOUT, AI_SCOPE_LIST_MAX_ENTRIES, AiScopeEntry, AiScopeFile, AiScopeListing,
};
use super::local_term::{pick_shell, takes_login_flag};

/// 每路输出（stdout / stderr）最多保留的字节数 + 1：多留的 1 字节是「确实截断
/// 了」的判据（消费侧 `cap_exec_output` 截到上限并据此标记 truncated）。其余
/// 字节读出来即丢——一条 `cat /dev/zero` 既撑不爆内存，也不会因为没人读而
/// 卡住子进程。
const EXEC_KEEP_BYTES: usize = AI_SCOPE_EXEC_MAX_BYTES + 1;

/// 子进程退出后继续排空管道的宽限期：管道里剩余的输出通常瞬间读尽；后台子
/// 进程握着写端时到期即返回（不等它结束）。
const DRAIN_GRACE: Duration = Duration::from_millis(500);

/// 杀整组之后回收子进程的等待上限（到点仍没回收 → `kill_on_drop` 兜底）。
const REAP_WAIT: Duration = Duration::from_secs(5);

/// PowerShell 前导语句：把控制台输出编码设为 UTF-8——重定向到管道时
/// PowerShell 默认按系统 OEM 代码页输出（中文 Windows 上是 GBK）；设不成
/// （无控制台等）也不影响后面的命令。
const POWERSHELL_UTF8_PREAMBLE: &str =
    "try{[Console]::OutputEncoding=[Text.Encoding]::UTF8}catch{}";

/// Windows `CREATE_NO_WINDOW`：GUI 进程起控制台程序时不闪黑窗。
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// shell 家族（决定命令怎么传给它）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ShellKind {
    /// sh 家族（bash / zsh / dash …）：`[-l] -c <命令>`。
    Posix,
    /// Windows PowerShell：`-NoProfile -NonInteractive -Command <脚本>`。
    PowerShell,
    /// Windows cmd：`/d /c <命令>`。
    Cmd,
}

/// 一条命令的启动方式：程序 + 参数（末项含命令本身）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ShellInvocation {
    pub program: String,
    pub args: Vec<OsString>,
    pub kind: ShellKind,
}

/// shell 的短名：basename（`/` 与 `\` 都算分隔符）、小写、去掉 `.exe`——给
/// 前端的目标说明用（`zsh` / `powershell` / `cmd` …），也用于判断 shell 家族。
pub fn shell_label(shell: &str) -> String {
    let base = shell.rsplit(['/', '\\']).next().unwrap_or(shell);
    let base = base.to_ascii_lowercase();
    base.strip_suffix(".exe").unwrap_or(&base).to_string()
}

/// 选定 shell 后，一条命令该怎么传：**纯函数**（参数形态可单测）。
///
/// * PowerShell：不加载 profile——快、输出干净；Windows 的 PATH 来自系统环境，
///   不靠 profile。前导语句把控制台输出编码设为 UTF-8，再接用户的命令。
/// * cmd：`/d`（不跑 AutoRun）`/c`。
/// * sh 家族：读 profile 的那几种（见 [`takes_login_flag`]）加 `-l`，然后 `-c`。
pub fn shell_invocation(shell: &str, command: &str) -> ShellInvocation {
    let program = shell.to_string();
    match shell_label(shell).as_str() {
        "powershell" | "pwsh" => ShellInvocation {
            program,
            args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]
                .map(OsString::from)
                .into_iter()
                .chain(std::iter::once(OsString::from(format!(
                    "{POWERSHELL_UTF8_PREAMBLE}; {command}"
                ))))
                .collect(),
            kind: ShellKind::PowerShell,
        },
        "cmd" => ShellInvocation {
            program,
            args: ["/d", "/c", command].map(OsString::from).to_vec(),
            kind: ShellKind::Cmd,
        },
        _ => {
            let mut args = Vec::with_capacity(3);
            if takes_login_flag(shell) {
                args.push(OsString::from("-l"));
            }
            args.push(OsString::from("-c"));
            args.push(OsString::from(command));
            ShellInvocation {
                program,
                args,
                kind: ShellKind::Posix,
            }
        }
    }
}

/// 家目录（与本地终端同源：`HOME` / `USERPROFILE`）；取不到即 `None`。
pub fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .filter(|p| !p.as_os_str().is_empty())
}

/// 对外入口：按本地终端同款规则选 shell（登录模式）、从家目录开始跑一条命令。
pub async fn exec_with_timeout(
    command: &str,
    timeout: Duration,
) -> Result<ottr_ssh::ExecOutcome, String> {
    let invocation = shell_invocation(&pick_shell(), command);
    run_shell(&invocation, home_dir().as_deref(), timeout).await
}

/// 一路输出的封顶缓冲。**取消安全**：已读到的内容留在 `kept` 里——等待被
/// 超时打断时，这段时间读到的输出照样带回给模型。
#[derive(Default)]
struct Capped {
    kept: Vec<u8>,
    discarded: u64,
}

async fn read_capped<R: AsyncRead + Unpin>(mut reader: R, buf: &mut Capped) -> std::io::Result<()> {
    let mut chunk = [0u8; 8192];
    loop {
        let n = reader.read(&mut chunk).await?;
        if n == 0 {
            return Ok(());
        }
        let keep = n.min(EXEC_KEEP_BYTES.saturating_sub(buf.kept.len()));
        buf.kept.extend_from_slice(&chunk[..keep]);
        buf.discarded += (n - keep) as u64;
    }
}

/// 两路输出并发读，直到两路都读到 EOF。
async fn collect_both(
    stdout: &mut ChildStdout,
    stderr: &mut ChildStderr,
    out: &mut Capped,
    err: &mut Capped,
) -> std::io::Result<()> {
    tokio::try_join!(
        read_capped(&mut *stdout, out),
        read_capped(&mut *stderr, err)
    )
    .map(|((), ())| ())
}

/// 等待阶段的结果：子进程退出了 / 两路管道先关了 / 到截止时刻都没发生。
enum ExitPhase {
    Exited(std::io::Result<std::process::ExitStatus>),
    PipesClosed,
    Deadline,
}

/// 核心：用给定 shell 跑一条命令，接管输出，到点整组杀掉。
///
/// * 标准输入关闭——读 stdin 的命令立刻见到 EOF，不会挂到超时；
/// * Unix：子进程自成进程组；Windows：`CREATE_NO_WINDOW`；
/// * 以**子进程退出**为准收尾：一退出就拿到退出码，此后最多再排空
///   [`DRAIN_GRACE`] 的剩余输出即返回；
/// * 到截止时刻仍没退出：杀整组、回收，返回 `timed_out = true`、无退出码，
///   带上已读到的输出（与远程通道同口径）。
pub async fn run_shell(
    invocation: &ShellInvocation,
    cwd: Option<&Path>,
    timeout: Duration,
) -> Result<ottr_ssh::ExecOutcome, String> {
    let mut cmd = tokio::process::Command::new(&invocation.program);
    cmd.args(&invocation.args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    {
        // 子进程自成进程组（组号 == pid）：超时时整组一起杀，不留孙进程。
        cmd.process_group(0);
    }
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("spawn shell failed: {e}"))?;
    let Some(pid) = child.id() else {
        return Err("spawn shell failed: no process id".into());
    };
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| "spawn shell failed: stdout was not captured".to_string())?;
    let mut stderr = child
        .stderr
        .take()
        .ok_or_else(|| "spawn shell failed: stderr was not captured".to_string())?;
    let mut out = Capped::default();
    let mut err = Capped::default();
    let deadline = tokio::time::Instant::now() + timeout;

    let phase = {
        let collect = collect_both(&mut stdout, &mut stderr, &mut out, &mut err);
        tokio::pin!(collect);
        tokio::select! {
            status = child.wait() => ExitPhase::Exited(status),
            result = tokio::time::timeout_at(deadline, &mut collect) => match result {
                // 两路管道先关（进程把输出重定向走、自己继续跑）：继续等到
                // 截止时刻看它退不退，不提前判超时。
                Ok(_) => ExitPhase::PipesClosed,
                Err(_) => ExitPhase::Deadline,
            },
        }
    };
    let status = match phase {
        ExitPhase::Exited(status) => Some(status),
        ExitPhase::PipesClosed => tokio::time::timeout_at(deadline, child.wait()).await.ok(),
        ExitPhase::Deadline => None,
    };
    let Some(status) = status else {
        kill_tree(pid).await;
        let _ = tokio::time::timeout(REAP_WAIT, child.wait()).await;
        return Ok(ottr_ssh::ExecOutcome {
            stdout: out.kept,
            stderr: err.kept,
            exit_status: None,
            timed_out: true,
        });
    };
    let status = status.map_err(|e| format!("wait shell failed: {e}"))?;
    // 子进程已退出：排空管道里剩余的输出即返回。
    let _ = tokio::time::timeout(
        DRAIN_GRACE,
        collect_both(&mut stdout, &mut stderr, &mut out, &mut err),
    )
    .await;
    Ok(ottr_ssh::ExecOutcome {
        stdout: out.kept,
        stderr: err.kept,
        exit_status: status.code().map(|code| code as u32),
        timed_out: false,
    })
}

/// 杀掉子进程**及其所有后代**。只有超时路径调用——子进程已退出时不杀组
///（后台子进程属于用户，不属于这条超时的命令）。
#[cfg(unix)]
async fn kill_tree(pid: u32) {
    // SAFETY: `pid > 0`，且该子进程以 `process_group(0)` 启动——自成进程组，
    // 组号就是 pid；负 pid 表示向整个进程组发信号。组已不存在时 kill 只返回
    // ESRCH，没有副作用。
    if pid > 0 {
        unsafe {
            libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
        }
    }
}

#[cfg(windows)]
async fn kill_tree(pid: u32) {
    use tokio::process::Command;

    let pid_text = pid.to_string();
    let _ = Command::new("taskkill")
        .args(["/PID", &pid_text, "/T", "/F"])
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .await;
}

// ---------------------------------------------------------------------------
// 读取面：家目录为根，上限与远程 SFTP 面同值
// ---------------------------------------------------------------------------

/// 本机只读根 = 家目录（解析软链接后的真实路径）。与远程的「远端家目录」同
/// 口径。取不到家目录一律拒——边界说不清就不读。
pub async fn local_read_root() -> Result<PathBuf, String> {
    let home = home_dir()
        .ok_or_else(|| "AI read rejected: cannot determine the local home directory".to_string())?;
    tokio::fs::canonicalize(&home)
        .await
        .map_err(|e| format!("AI read rejected: cannot determine the local home directory: {e}"))
}

/// 路径静态校验：绝对路径、不含 NUL、不含 `..` 段（`/` 与 `\` 都算分隔符）。
/// 真正的边界判定在解析软链接之后（见 [`resolve_within`]）。
pub fn validate_local_path(path: &str) -> Result<(), String> {
    if path.is_empty() {
        return Err("AI read rejected: empty path".into());
    }
    if path.as_bytes().contains(&0) {
        return Err("AI read rejected: path contains NUL".into());
    }
    if !Path::new(path).is_absolute() {
        return Err("AI read rejected: path must be an absolute local path".into());
    }
    if path.split(['/', '\\']).any(|seg| seg == "..") {
        return Err("AI read rejected: path must not contain '..' segments".into());
    }
    Ok(())
}

/// 解析软链接后的真实路径必须落在只读根内（按路径段精确比较）。
async fn resolve_within(path: &str, root: &Path) -> Result<PathBuf, String> {
    let canonical = tokio::fs::canonicalize(path)
        .await
        .map_err(|e| format!("AI read rejected: resolve path failed: {e}"))?;
    let root = tokio::fs::canonicalize(root)
        .await
        .map_err(|e| format!("AI read rejected: resolve scope root failed: {e}"))?;
    if canonical.strip_prefix(&root).is_err() {
        return Err(format!(
            "AI read rejected: path {path} is outside the scope read root ({})",
            root.display()
        ));
    }
    Ok(canonical)
}

/// 读取面的整段 IO 都有上限（与远程面同款）：家目录挂在慢盘 / 网络卷上时不会
/// 把整条命令挂死。
async fn timed<T>(io: impl Future<Output = Result<T, String>>) -> Result<T, String> {
    tokio::time::timeout(AI_SCOPE_IO_TIMEOUT, io)
        .await
        .map_err(|_| {
            format!(
                "AI read rejected: timed out after {}s",
                AI_SCOPE_IO_TIMEOUT.as_secs()
            )
        })?
}

/// 本地读文件（解析真实路径 → 落在根内 → 目录即拒 → 硬上限 → 读 → 软上限截断）。
pub async fn read_file_within(root: &Path, path: &str) -> Result<AiScopeFile, String> {
    validate_local_path(path)?;
    let io = async {
        let canonical = resolve_within(path, root).await?;
        let meta = tokio::fs::metadata(&canonical)
            .await
            .map_err(|e| format!("AI read rejected: stat failed: {e}"))?;
        if meta.is_dir() {
            return Err("AI read rejected: path is a directory".to_string());
        }
        if meta.len() > AI_SCOPE_FILE_HARD_MAX_BYTES {
            return Err(format!(
                "AI read rejected: file exceeds the {} KiB read limit ({} bytes)",
                AI_SCOPE_FILE_HARD_MAX_BYTES / 1024,
                meta.len()
            ));
        }
        let file = tokio::fs::File::open(&canonical)
            .await
            .map_err(|e| format!("AI read rejected: read failed: {e}"))?;
        let mut bytes = Vec::with_capacity(meta.len() as usize + 1);
        // 最多读到硬上限 + 1 字节：stat 之后文件又长大了也不会整份读进内存。
        file.take(AI_SCOPE_FILE_HARD_MAX_BYTES + 1)
            .read_to_end(&mut bytes)
            .await
            .map_err(|e| format!("AI read rejected: read failed: {e}"))?;
        Ok::<_, String>((canonical, meta.len(), bytes))
    };
    let (canonical, size, bytes) = timed(io).await?;
    let cut = bytes.len().min(AI_SCOPE_FILE_MAX_BYTES);
    Ok(AiScopeFile {
        path: canonical.to_string_lossy().into_owned(),
        size: size.max(bytes.len() as u64),
        content: String::from_utf8_lossy(&bytes[..cut]).into_owned(),
        truncated: bytes.len() > AI_SCOPE_FILE_MAX_BYTES,
    })
}

/// 本地列目录（解析真实路径 → 落在根内 → 最多 512 条）。
pub async fn list_dir_within(root: &Path, path: &str) -> Result<AiScopeListing, String> {
    validate_local_path(path)?;
    let io = async {
        let canonical = resolve_within(path, root).await?;
        let mut dir = tokio::fs::read_dir(&canonical)
            .await
            .map_err(|e| format!("AI read rejected: list dir failed: {e}"))?;
        let mut entries = Vec::new();
        while entries.len() < AI_SCOPE_LIST_MAX_ENTRIES {
            let Some(entry) = dir
                .next_entry()
                .await
                .map_err(|e| format!("AI read rejected: list dir failed: {e}"))?
            else {
                break;
            };
            // 不跟随软链接（与 SFTP readdirplus 同口径）：类型 / 大小取目录项
            // 自身。取不到元数据的项跳过——列目录不因个别坏项整体失败。
            let Ok(meta) = tokio::fs::symlink_metadata(entry.path()).await else {
                continue;
            };
            entries.push(AiScopeEntry {
                name: entry.file_name().to_string_lossy().into_owned(),
                is_dir: meta.is_dir(),
                size: meta.len(),
            });
        }
        Ok::<_, String>(AiScopeListing {
            path: canonical.to_string_lossy().into_owned(),
            entries,
        })
    };
    timed(io).await
}
