//! 共享状态核（Task 0 拆分，BL-004）：会话表 / 传输表 / 转发计数器 / 合批参数。
//!
//! 「会话表等共享状态」的单一持有面——命令域子模块（session/transfer/spike）
//! 一律经 `use super::state::*` 消费（选型：不改为参数层层下发， crates 间公共
//! 状态仍走 Tauri manage；本模块是 crate 内唯一状态定义点，lib.rs 只 re-export）。
//! 拆分为纯搬家：结构/字段/常量零逻辑改动，仅加 `pub(crate)` 可见性。
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ottr_ssh::SshSession;
use ottr_term::encoding::StreamDecoder;
use ottr_term::ring::RingBuffer;
use ottr_term::stripper::Stripper;
use tokio::sync::Notify;

// ---------------------------------------------------------------------------
// 合批器参数（Task 7 复用同一语义）
// ---------------------------------------------------------------------------

/// 合批窗口：首字节到达后最多等这么久（有字节即写、窗口为最长等待）。
/// 默认 4ms —— spike 实验（2026-09-29，100 字符 @20ms，详见 docs/phase0-report.md §2）：
/// 16ms 洁净复测同样达标（p95=23/29）；4ms 时 p50=8/p95=10–14ms（余量 3.5–5×）；
/// 0ms（到即写）p50=5/p95=13ms 但完全失去合并能力。4ms 以可忽略的延迟税保留突发合并。
/// 可用 `OTTR_BATCH_WINDOW_MS` 覆盖（Task 7 吞吐场景窗口实验沿用同一旋钮）。
pub(crate) const BATCH_WINDOW: Duration = Duration::from_millis(4);
/// 合批上限：窗口内攒到 256KB 立即 flush，不等窗口到期。
/// 默认 256KB —— Task 7 实测定值（task-7-report.md §4）：64KB 无节流在 100MB
/// 洪流下触发 tauri Channel 静默停摆（~54MB 处整流冻结，wry#1644 同机制）；
/// 256KB 帧 + 16ms flush 间隔两跑账目零差、14 MiB/s、冻结 0。
/// 可用 `OTTR_BATCH_LIMIT_KB` 覆盖（实验/调试用）。
pub(crate) const BATCH_LIMIT: usize = 256 * 1024;

/// 运行时生效窗口（`OTTR_BATCH_WINDOW_MS` 覆盖；0 = 每条消息到即 flush）。
pub(crate) fn batch_window() -> Duration {
    std::env::var("OTTR_BATCH_WINDOW_MS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .map(Duration::from_millis)
        .unwrap_or(BATCH_WINDOW)
}

/// 运行时生效合批上限（`OTTR_BATCH_LIMIT_KB` 覆盖，向下取整到字节）。
pub(crate) fn batch_limit() -> usize {
    std::env::var("OTTR_BATCH_LIMIT_KB")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .map(|kb| (kb as usize) * 1024)
        .filter(|v| *v > 0)
        .unwrap_or(BATCH_LIMIT)
}

/// flush 节流：两次 flush 之间的最小间隔。**默认 16ms**（`OTTR_FLUSH_MIN_INTERVAL_MS`
/// 覆盖；显式设 0 = 关闭节流）。
///
/// 默认值来源（Task 7 实测，task-7-report.md §4）：tauri `Channel::send` 是入队即
/// 返回语义、无反压信号，无节流时 webview 取数管线在洪流下静默停摆（一次丢帧 =
/// 全流冻结，wry#1644 同机制）；16ms（≈16MB/s @256KB 帧）是实测通过边界之下、
/// 32MB/s（必停滞）之上的保守验证值——E6/E6b 账目零差、冻结 0、100MB 全量 8.6s。
/// 交互场景不受影响：击键间隔 ≥16ms 时节流永不生效（Task 4 延迟红线复测无回归）。
pub(crate) fn flush_min_interval() -> Option<Duration> {
    match std::env::var("OTTR_FLUSH_MIN_INTERVAL_MS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
    {
        Some(0) => None,
        Some(ms) => Some(Duration::from_millis(ms)),
        None => Some(Duration::from_millis(16)),
    }
}

// ---------------------------------------------------------------------------
// 会话表与计数器（Task 7 字节计数预埋）
// ---------------------------------------------------------------------------

/// 转发计数（驱动脚本/example 直驱 `forward_pty_loop` 时也要传入，故 pub；
/// 字段私有，读数走 `session_stats` 命令）。
#[derive(Default)]
pub struct SessionCounters {
    /// PTY 原始读出字节（合批前）。
    pub(crate) pty_read_bytes: AtomicU64,
    /// 合批+解码后向前端转发的字节（= 各 Raw 帧长度之和，**解码后的 UTF-8
    /// 文本字节数**，Task 9 起解码在 IPC 前完成）。解码有损（替换符变长、
    /// GBK 对 2B→汉字 3B）且批尾残字节（≤3B）滞留会话 Decoder 随下批转发，
    /// 故与 pty_read_bytes 不再严格逐批恒等；字节永不丢弃由 Decoder 残字
    /// 结算（set_encoding 返回值 / finish）保证。
    pub(crate) forwarded_bytes: AtomicU64,
    /// 向前端发送的帧数（合批次数）。
    pub(crate) frames: AtomicU64,
    /// 前端写向 PTY 的字节（击键级）。
    pub(crate) input_bytes: AtomicU64,
    /// write_session 调用次数。
    pub(crate) writes: AtomicU64,
    /// 【M-2 失败策略】on_data.send 失败而**丢弃**的帧数（不计入 forwarded/frames）。
    pub(crate) send_failed_frames: AtomicU64,
    /// 【M-2 失败策略】on_data.send 失败而**丢弃**的字节数。
    /// 解码前口径的失败字节（Task 9 起转发以解码后文本计，见 forwarded_bytes）。
    pub(crate) send_failed_bytes: AtomicU64,
    /// 【M-2 失败策略】会话级失败标志：任何 send 失败后置位，session_stats 可读。
    pub(crate) failed: AtomicBool,
}

pub(crate) struct SessionEntry {
    /// 既有 SSH 会话（Task 10）：SFTP 子系统/传输在**同一连接**上开新 channel，
    /// 不新建 SSH 连接。与转发循环共享同一 Arc（循环退出即 disconnect，SFTP
    /// 与传输随会话生命周期消亡）。链式会话（Phase 2 Task 2）时这里是
    /// **target** 会话（PTY/SFTP/转发全部开在它上面，消费面与直连同一形状）；
    /// 全链（每跳 + target）的 JumpSession 由注册阶段的转发循环任务独占持有
    /// （生命周期与循环严格同界：注册即持有、循环退出即全链显式拆除——与
    /// 直连路径「循环退出即 disconnect」同一收尾点，不需要第二份引用）。
    pub(crate) session: Arc<SshSession>,
    /// 归属主机 id（None = spike 驱动面直传连接，无 vault 主机行）。
    /// cron 调度器据此把任务 host_id 解析到在册会话（commands/cron.rs）。
    pub(crate) host_id: Option<i64>,
    /// host 端点（`address:port`，Fix round 1 C-1）：下载 journal 的 scope 身份——
    /// 同路径同大小的远端文件在不同主机各用各的 journal，绝不跨主机续传。
    pub(crate) endpoint: String,
    pub(crate) username: String,
    pub(crate) runtime_id: Arc<()>,
    /// PTY 写端（russh `make_writer()`，与读循环共享同一通道）。
    pub(crate) writer: Arc<tokio::sync::Mutex<Box<dyn tokio::io::AsyncWrite + Send + Unpin>>>,
    pub(crate) counters: Arc<SessionCounters>,
    /// 会话流式解码器（Task 9，A9）：合批 flush 后、IPC 前解码；
    /// `set_session_encoding` 即切即生效（残字节按旧编码结算回传前端）。
    pub(crate) decoder: Arc<Mutex<StreamDecoder>>,
    /// 会话文本尾缓冲（Task 13 AI 诊断）：转发循环解码后的文本剥 ANSI 入环，
    /// `session_tail` 命令按字节取尾（输出尾部 8KB 喂 AI）。
    pub(crate) text_tail: Arc<TextTail>,
    /// 取消信号：`drop_session` 触发，转发循环 select 到即就地退出（进程端任务取消）。
    pub(crate) cancel: Arc<Notify>,
    /// FilePanel 复用的 SFTP 客户端（Task 10，懒开 + 缓存；表项移除即消亡）。
    pub(crate) sftp: SftpSlot,
    /// remote(-R) 转发的入站路由（Phase 2 Task 1）：连接建立时随 Handler 挂进
    /// 连接（connect_with_keepalive 的 forward_router 参数），转发命令域按会话
    /// 取用。克隆零成本（内部 Arc）。
    pub(crate) forward_router: ottr_ssh::RemoteForwardRouter,
    /// 会话录制器槽位（Phase 3 Task 5，B3）：None = 未录制；recording_start
    /// 放入 handle、转发循环 flush_batch tee 副本、stop/循环退出 finalize。
    pub(crate) recorder: super::recording::RecorderSlot,
    /// PTY 初始尺寸（录制 header 的 width/height 面；运行期 resize 经
    /// [`SessionResizeSlot`] 追踪并下发 window_change，缺陷 34）。
    pub(crate) cols: u16,
    pub(crate) rows: u16,
    /// PTY 尺寸变更挂起槽（缺陷 34，2026-10-04）：`resize_session` 命令写入、
    /// 转发循环 select 唤醒后取走并下发 `window_change`。**为什么经槽中转**：
    /// russh `Channel::window_change` 需要 `&mut Channel`，而 channel 由转发
    /// 循环任务独占持有——命令面只能投槽 + Notify 唤醒，循环就地取用。
    pub(crate) resize: Arc<SessionResizeSlot>,
    /// 输出暂停门（2026-11-27 内存溢出修复）：webview 隐藏期间转发循环
    /// 停读 PTY，见 [`SessionOutputGate`]。
    pub(crate) output_gate: Arc<SessionOutputGate>,
}

/// 会话级输出暂停门（2026-11-27 用户报障「Windows 长挂机内存涨到 2GB+」）：
///
/// 【问题机制】窗口最小化/被遮挡时 WebView2 节流 JS（setTimeout ≥1s 甚至挂起），
/// xterm 的消化循环停滞，而 Tauri `Channel::send` 是同步投递即返回——输出仍以
/// 产出速率灌进 webview 的 IPC 队列与 writeBuffer，无任何一层背压能阻止积压
/// （1MB/s 输出 ≈ 3.6GB/h，与报障画像吻合）。SSH 流控窗口（8MB）只约束
/// sshd→Rust 段，Rust→webview 段此前无流控。
///
/// 【修法】前端 `visibilitychange` hidden → `set_output_paused(id, true)`；
/// 转发循环见 paused 即停读 PTY——SSH 侧 russh 不再消费窗口 → sshd 端写入
/// 阻塞 → 端到端背压（`flush_min_interval` 同款机制，2026-10-29 落地的先例）；
/// 本地终端侧 bounded mpsc（64×64KB）填满 → 读线程阻塞 → 子进程 stdout 阻塞。
/// 内存有界（SSH 窗口 + mpsc 容量 + 批缓冲），**数据不丢**（对端被限速而非被
/// 丢弃），恢复可见后 `paused=false` 续流。模式与 [`SessionResizeSlot`] 同构：
/// 命令面 set + 唤醒，循环就地取用。
#[derive(Default)]
pub struct SessionOutputGate {
    state: Mutex<bool>,
    /// std 侧唤醒（本地终端批量线程，非 tokio 上下文）。
    cv: std::sync::Condvar,
    /// tokio 侧唤醒（SSH 转发循环 select）。
    notify: Notify,
}

impl SessionOutputGate {
    /// 夹具/驱动面（examples、tests）跨 crate 构造用：字段全部 pub(crate)，
    /// 唯一跨 crate 可见面就是构造 + set/load/wait。
    pub fn new() -> Self {
        Self {
            state: Mutex::new(false),
            cv: std::sync::Condvar::new(),
            notify: Notify::new(),
        }
    }

    pub(crate) fn set(&self, paused: bool) {
        *self.state.lock().unwrap() = paused;
        self.cv.notify_all();
        // notify_one（单许可）：set 可能发生在循环尚未 registered 等待之前——
        // 许可存下待循环下一次 notified() 消费，唤醒不丢。
        self.notify.notify_one();
    }

    pub(crate) fn load(&self) -> bool {
        *self.state.lock().unwrap()
    }

    /// SSH 转发循环等待恢复。返回 true = 等待期间会话被取消（循环须就地退出）。
    /// 100ms 定时复查兜底：cancel 的 notify_waiters 不留许可，若恰好落在
    /// 「等待注册」前后的缝里会错过唤醒——定时复查保证取消/恢复的等待
    /// **有界**（暂停态每会话 10 次/秒的空转，藏在 hidden 窗口里可忽略）。
    pub(crate) async fn paused_wait(&self, cancel: &Notify) -> bool {
        loop {
            if !self.load() {
                return false;
            }
            tokio::select! {
                _ = self.notify.notified() => {}
                _ = cancel.notified() => return true,
                _ = tokio::time::sleep(std::time::Duration::from_millis(100)) => {}
            }
        }
    }

    /// 本地终端批量线程等待恢复（std 上下文）。返回 true = 会话被取消。
    /// wait_timeout_while：cancel 置位不经 set()，靠 100ms 定时复查兜底
    /// （drop_session 置 cancel + kill 后批量线程必须能自行退出，不依赖
    /// 有人再碰这个门）。
    pub(crate) fn paused_wait_std(&self, cancel: &AtomicBool) -> bool {
        let mut g = self.state.lock().unwrap();
        loop {
            if !*g {
                return false;
            }
            if cancel.load(Ordering::Relaxed) {
                return true;
            }
            let (next, _timeout) = self
                .cv
                .wait_timeout(g, std::time::Duration::from_millis(100))
                .unwrap();
            g = next;
        }
    }
}

/// PTY 尺寸变更挂起槽（缺陷 34）：**锁存最新值**（连续 resize 只保留末值——
/// 中间值从未被 readline 观察到，逐个下发只会多打无谓的重绘）；`take` 即清。
/// 内嵌 `Notify`（命令面 set 后唤醒转发循环）——循环 select 在 notified() 上。
/// 值语义 `(cols, rows)`，全部 > 0 才收（0 尺寸是隐藏窗格的 fit 噪声，不下发）。
pub struct SessionResizeSlot {
    pending: Mutex<Option<(u32, u32)>>,
    notify: Notify,
}

impl Default for SessionResizeSlot {
    fn default() -> Self {
        Self::new()
    }
}

impl SessionResizeSlot {
    pub fn new() -> Self {
        Self {
            pending: Mutex::new(None),
            notify: Notify::new(),
        }
    }

    /// 投递一次尺寸变更（覆盖未消费的旧值；非正值忽略）并唤醒转发循环。
    /// pub = fixture example 与命令面同一投递口（resize_artifact_probe 复现
    /// 「页签切换/面板开合伪影」必须走产线同一机制）。
    pub fn set(&self, cols: u32, rows: u32) {
        if cols == 0 || rows == 0 {
            return;
        }
        *self.pending.lock().unwrap() = Some((cols, rows));
        self.notify.notify_one();
    }

    /// 转发循环取走挂起值（有则返回并清槽）。
    pub(crate) fn take(&self) -> Option<(u32, u32)> {
        self.pending.lock().unwrap().take()
    }

    /// 循环 select 面（set → notified() 唤醒）。
    pub(crate) async fn notified(&self) {
        self.notify.notified().await;
    }
}

/// 会话文本缓冲（Task 13 尾环 + fix 1/5 头部原始探针）：
/// * 尾缓冲（AI 诊断）：Stripper（剥 ANSI，跨 chunk 状态）→ RingBuffer
///   （默认 10_000 行）。`session_tail` 按字节取尾（spec §6 输出尾部 8KB）。
/// * 头部原始探针（fix 1/5 shell 集成注入）：截留会话**开头**的解码原文
///   （剥 ANSI 前，OSC 133 标记完整保留），供注入任务判断「用户已自带
///   133 集成」（幂等探测，防双标记双入库）。上限 [`RAW_HEAD_CAP`] 字节
///   （banner + 首提示符绰绰有余），截满即停。
pub struct TextTail {
    stripper: Mutex<Stripper>,
    ring: Mutex<RingBuffer>,
    raw_head: Mutex<String>,
}

/// 头部原始探针上限（字节；字符串按字符截断，CJK 下字节数略低，无碍判断面）。
pub const RAW_HEAD_CAP: usize = 16 * 1024;

impl Default for TextTail {
    fn default() -> Self {
        Self::new()
    }
}

impl TextTail {
    /// pub = example/驱动脚本直驱面（与 forward_pty_loop 同一约定）。
    pub fn new() -> Self {
        TextTail {
            stripper: Mutex::new(Stripper::new()),
            ring: Mutex::new(RingBuffer::new()),
            raw_head: Mutex::new(String::new()),
        }
    }

    /// 喂入一段解码后的终端文本（合批 flush 的剥离副本入尾环；原文副本入头部探针）。
    pub(crate) fn push(&self, text: &[u8]) {
        self.note_raw(&String::from_utf8_lossy(text));
        let mut ring = self.ring.lock().unwrap();
        self.stripper.lock().unwrap().feed(text, &mut *ring);
    }

    /// 头部原始探针追加（截满即停：会话开头定性，无需滚动）。
    fn note_raw(&self, text: &str) {
        let mut head = self.raw_head.lock().unwrap();
        if head.len() >= RAW_HEAD_CAP {
            return;
        }
        let remaining = RAW_HEAD_CAP - head.len();
        if text.len() <= remaining {
            head.push_str(text);
            return;
        }
        // 按字符边界截断（String::get 对非边界返回 None，手动走 char_indices）
        let mut end = 0;
        for (i, _) in text.char_indices() {
            if i > remaining {
                break;
            }
            end = i;
        }
        head.push_str(&text[..end]);
    }

    /// 首输出是否已见 OSC 133 标记（用户自带集成的幂等判定面）。
    pub fn raw_head_has_133(&self) -> bool {
        self.raw_head.lock().unwrap().contains("\x1b]133;")
    }

    /// 原始头部是否包含给定子串（隐身注入等待 `stty -echo` 回显落地的判定面）。
    pub fn raw_head_contains(&self, needle: &str) -> bool {
        self.raw_head.lock().unwrap().contains(needle)
    }

    /// 头部原始探针当前长度（注入任务等待「输出稳定」的观察面）。
    pub fn raw_head_len(&self) -> usize {
        self.raw_head.lock().unwrap().len()
    }

    /// 取最后 `limit` 字节（完整行对齐；UTF-8 校验由入环前的 Stripper 保证，
    /// 此处 lossy 仅作纵深防御）。
    pub(crate) fn tail(&self, limit: usize) -> String {
        let bytes = self.ring.lock().unwrap().tail_bytes(limit);
        String::from_utf8_lossy(&bytes).into_owned()
    }
}

/// 每会话缓存的 [`SftpClient`]（懒开）。tokio Mutex：懒开**持锁跨 await**
/// （sftp_for 并发懒开时第二路等锁后复用第一路的实例——std Mutex 不允许
/// 跨 await，旧形态下并发双开各自 SFTP 子系统通道，输家整只客户端被丢、
/// 远端 sftp-server 子进程无 CHANNEL_CLOSE 残留到会话断开）。
pub(crate) type SftpSlot = Arc<tokio::sync::Mutex<Option<Arc<ottr_transfer::SftpClient>>>>;

/// FTP/FTPS 文件会话表项（Phase 2 Task 5）：客户端句柄 + 端点身份。
/// FTP 会话无 PTY/终端（纯文件面），与 SSH 会话表平行、按 id 前缀区分。
pub(crate) struct FtpSessionEntry {
    pub(crate) client: Arc<ottr_transfer::FtpClient>,
    /// `host:port`（下载 journal 的 scope 身份，与 SSH 端点同语义）。
    pub(crate) endpoint: String,
    /// 死活检测心跳的取消令牌（robustness 审计 P1）：drop/断开全部时先取消
    /// 再 QUIT——心跳不再对已关闭的会话发 session-closed。
    pub(crate) heartbeat_cancel: tokio_util::sync::CancellationToken,
    /// 传输闸门（robustness 审计 P1）：FTP 下载/上传**整程**持有客户端互斥锁
    /// （ottr-transfer 裁定：单控制连接串行协议）——心跳探测若与传输竞争同
    /// 一把锁，会在探测限时内等锁超时，把活会话误判成死会话。传输任务先持
    /// 本闸门再开传；心跳拿不到闸门 = 传输在途 = 本轮跳过探测。
    pub(crate) transfer_gate: Arc<tokio::sync::Mutex<()>>,
}

/// FTP/FTPS 会话表（id → 表项；drop_session / disconnect_all 统一清收）。
pub(crate) type FtpSessionMap = Arc<Mutex<HashMap<String, FtpSessionEntry>>>;

/// 会话表（Arc 共享：命令面与转发循环收尾任务都要增删）。
pub(crate) type SessionMap = Arc<Mutex<HashMap<String, SessionEntry>>>;

/// 注册生命周期共享入参（Phase 2 Task 2，commands/session.rs 拆分面）：
/// 直连 [`crate::commands::session::open_and_register`] 与链式 attach 共用。
pub(crate) struct RegisterArgs {
    pub(crate) sessions: SessionMap,
    pub(crate) close_event: Option<tauri::AppHandle>,
    /// PTY 所在会话（链式连接时 = target 会话，消费面与直连同一形状）。
    pub(crate) session: Arc<SshSession>,
    /// 归属主机 id（None = spike 驱动面直传连接）。随 register_opened 落入
    /// SessionEntry.host_id（cron 调度器的 host_id → 会话解析面）。
    pub(crate) host_id: Option<i64>,
    /// 跳板链 owner（None = 直连）。收尾断开必须经它拆全链（只断 session
    /// 会留下悬挂跳板连接——russh Handle::drop 不关连接）。
    pub(crate) chain: Option<Arc<ottr_ssh::JumpSession>>,
    pub(crate) forward_router: ottr_ssh::RemoteForwardRouter,
    pub(crate) endpoint: String,
    pub(crate) username: String,
    pub(crate) cols: u32,
    pub(crate) rows: u32,
    pub(crate) on_data: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>,
    pub(crate) initial_encoding: ottr_term::encoding::Encoding,
    pub(crate) ui_face: bool,
    pub(crate) shell_integration: bool,
}

/// 挂起中的 host key 问询（TOFU 确认框交互）。
/// key = `"{host_id}:{fingerprint}"`；value = 裁定回传端（`host_key_decision` 发送）。
/// TOFU 策略回调在 russh 连接专属任务内 `recv_timeout(60s)` 阻塞等待——
/// russh 的握手运行在 `connect_stream` spawn 的独立任务里（见 russh 0.63 源码），
/// 阻塞只挂起该连接自己的握手，这正是「connect 挂起等前端 confirm」的语义；
/// 60s 无裁定即按拒绝处理（超时安全侧）。
pub(crate) type HostKeyAsks = Arc<Mutex<HashMap<String, std::sync::mpsc::Sender<bool>>>>;

/// 挂起中的 keyboard-interactive 问询（TOTP / PAM 二次验证交互）。
/// key = ask_id（Rust 生成的单调序号，形如 `"{host_id}:{n}"`）；value = 答案回传端
/// （`kbd_interactive_answer` 发送一整组答案）。
///
/// 与 [`HostKeyAsks`] 同构：问询在 russh 连接专属任务内 `recv_timeout` 阻塞等待
/// 前端作答，60s 无答案即按**空答案**收尾（服务端拒绝 → 认证失败，fail-closed）。
/// **同键单槽覆盖**：并发同主机问询时顶掉旧端，旧等待方随 sender drop 立即
/// 断开（折算为空答案 = 拒绝），绝不双向放行。
pub(crate) type PromptAsks = Arc<Mutex<HashMap<String, std::sync::mpsc::Sender<Vec<String>>>>>;

/// 在途传输（Task 10）：取消令牌句柄表。键 = transfer_id；任务结束时自清
/// （cancel 后令牌仍在表里直到任务退出——重复 cancel 幂等无害）。
pub(crate) struct TransferEntry {
    pub(crate) cancel: ottr_transfer::CancelToken,
}

pub(crate) type TransferMap = Arc<Mutex<HashMap<String, TransferEntry>>>;

#[derive(Default)]
pub(crate) struct AppState {
    pub(crate) ai_scopes: Arc<super::ai_session::AiScopeRegistry>,
    pub(crate) sessions: SessionMap,
    /// FTP/FTPS 文件会话表（Phase 2 Task 5，commands/ftp.rs 注册）。
    pub(crate) ftp_sessions: FtpSessionMap,
    /// 本地终端会话表（2026-10-20，commands/local_term.rs）：与 SSH 表独立
    /// （SFTP/转发/cron 深度耦合 Arc<SshSession>），数据面命令双表回退。
    pub(crate) local_sessions: super::local_term::LocalTermMap,
    /// 本机监控采样器（2026-10-21 性能）：**全部本地会话共享一个实例**——
    /// sysinfo 的三张表（CPU 差分/网络/磁盘）跨轮复用才有效，逐会话各建会让
    /// N 个标签做 N 份每 5s 的全量刷新（含 IOKit/statfs I/O）。Mutex 串行化
    /// 采样轮，持锁毫秒级。
    pub(crate) local_sampler: Arc<Mutex<ottr_monitor::LocalSampler>>,
    pub(crate) host_key_asks: HostKeyAsks,
    /// 挂起中的 keyboard-interactive 问询（TOTP / PAM 2FA 交互登录）。
    pub(crate) prompt_asks: PromptAsks,
    /// 在途传输的取消令牌（Task 10）：键 = transfer_id；传输结束由任务自清。
    pub(crate) transfers: TransferMap,
    /// 端口转发生命周期 owner（Phase 2 Task 1，commands/forward.rs）：
    /// port_forward 行 id → 运行实例（取消令牌 + 状态快照 + 归属会话）。
    /// Arc 化：attach 成功的 on_session_up 挂钩要 spawn 脱离借用的事务
    /// （'static async），Manager 需可克隆的共享句柄。
    pub(crate) forwards: Arc<super::forward::ForwardManager>,
    /// 远端文件本地编辑会话表（Phase 2 Task 3，commands/remote_edit.rs）：
    /// session id → (远端路径 → 临时副本/远端快照/本地指纹)。
    pub(crate) edits: super::remote_edit::EditMap,
    /// 监控采样任务生命周期 owner（Phase 3 Task 1，commands/monitor.rs）：
    /// session id → 采样任务取消令牌（guard Drop 即停）。
    pub(crate) monitors: super::monitor::MonitorManager,
    /// 批量执行批次注册表（Phase 3 Task 4，commands/batch.rs）：
    /// batch_id → 取消令牌（batch_cancel 入口；池收尾自摘）。
    pub(crate) batches: super::batch::BatchManager,
}

pub(crate) static SESSION_SEQ: AtomicU64 = AtomicU64::new(0);
pub(crate) static TRANSFER_SEQ: AtomicU64 = AtomicU64::new(0);

/// 传输并发 worker 数（Task 8 spike 验证过的默认 4）。
pub(crate) const SFTP_CHUNKS: usize = 4;
/// 进度事件节流间隔（Task 10）：chunk 粒度回调 → 事件面按时间窗合并，
/// 首帧与末帧必发（进度条起点/终点不丢）。
pub(crate) const TRANSFER_PROGRESS_INTERVAL: Duration = Duration::from_millis(100);

/// attach_host_session 的传输层 keepalive 间隔（简报定值 60s）。
/// russh `Config::keepalive_interval`：每间隔发传输层 keepalive 全局请求
/// （**不进 channel 数据流**，不污染终端）；`keepalive_max`（默认 3）个周期
/// 收不到对端任何数据即 KeepaliveTimeout 断连 → 转发循环退出 → 前端重连状态机。
/// 对端 RST/FIN（容器被 kill 等）不依赖 keepalive，读循环立即感知。
pub(crate) const KEEPALIVE_INTERVAL: Duration = Duration::from_secs(60);

/// host key 问询超时（简报定值）：前端确认框挂起 connect 的最长等待。
pub(crate) const HOST_KEY_ASK_TIMEOUT: Duration = Duration::from_secs(60);

/// keyboard-interactive 问询超时（前端作答的最长等待）。
///
/// 取 **180s**：交互式提问要人参与（翻手机上的验证器、翻密码管理器、查工单）——
/// 60s 太短。短窗口的真实后果不是「拒了」，而是**前端弹窗还开着**：用户在
/// 一个已经死掉的问询上敲码，提交后只看到「认证被服务端拒绝」，与「我验证码
/// 过期了」完全分不开（真机 E2E 2026-11-02 实测）。
///
/// **必须小于 connect 预算**（见 [`CONNECT_BUDGET_PER_HOP`]）——否则 connect 的
/// `tokio::time::timeout` 先到期，用户拿到的是「连接超时」而非「认证未作答」。
pub(crate) const PROMPT_ASK_TIMEOUT: Duration = Duration::from_secs(180);

/// 每跳的连接限时 = 问询窗口之和（主机密钥 + 交互式认证）+ 网络预算余量。
///
/// 一跳里两个问询窗口可能**先后**都占满（先 TOFU 指纹确认、再交互式认证），
/// 故预算要装得下两者之和，而不是单个窗口——否则「先 TOFU 用满 60s、紧接着
/// 交互式认证」必然撞上 connect 超时，用户看到的是「连接超时」。
///
/// 15s 是网络余量（握手 + 通道打开 + 认证往返）。
pub(crate) const CONNECT_BUDGET_PER_HOP: Duration =
    Duration::from_secs(HOST_KEY_ASK_TIMEOUT.as_secs() + PROMPT_ASK_TIMEOUT.as_secs() + 15);

/// LANG 探测命令/超时（Task 9 detect_hint：连接建立后独立 exec 通道跑一次，
/// 不进 PTY 数据流、不阻塞 attach 返回；失败/超时 = 不提示，安全侧）。
pub(crate) const LANG_PROBE_CMD: &str = "echo $LANG";
pub(crate) const LANG_PROBE_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(serde::Serialize)]
pub struct SessionStats {
    pub pty_read_bytes: u64,
    pub forwarded_bytes: u64,
    pub frames: u64,
    pub input_bytes: u64,
    pub writes: u64,
    pub send_failed_frames: u64,
    pub send_failed_bytes: u64,
    pub failed: bool,
}

/// 计数器读数（`session_stats` 命令消费）。pub = 夹具集成测试直驱面
/// （tests/recording_fixture.rs 的 tee 字节账比对；run_batch 同惯例）。
pub fn snapshot(counters: &SessionCounters) -> SessionStats {
    SessionStats {
        pty_read_bytes: counters.pty_read_bytes.load(Ordering::Relaxed),
        forwarded_bytes: counters.forwarded_bytes.load(Ordering::Relaxed),
        frames: counters.frames.load(Ordering::Relaxed),
        input_bytes: counters.input_bytes.load(Ordering::Relaxed),
        writes: counters.writes.load(Ordering::Relaxed),
        send_failed_frames: counters.send_failed_frames.load(Ordering::Relaxed),
        send_failed_bytes: counters.send_failed_bytes.load(Ordering::Relaxed),
        failed: counters.failed.load(Ordering::Relaxed),
    }
}

#[cfg(test)]
mod tests {
    // 缺陷 34（审计截图「命令回显不完整/提示符行缺失」）契约：PTY 尺寸变更
    // 挂起槽的锁存语义。行为复现（真机 + headless 双证据，2026-10-04）：attach
    // 时前端 sink 未布局 → getSize() 返回 2×1 → PTY 以 2×1 创建 → readline 在
    // 2 列终端只发空重绘（\e[?2004h\e[K\r）不发提示符、回显退化为逐字符重绘
    // ——且全应用无 resize 接线，PTY 终身 2×1。修复 = 挂起槽 + 转发循环
    // window_change 下发（真窗复验：resize 后提示符/回显完整）。
    use super::{
        CONNECT_BUDGET_PER_HOP, HOST_KEY_ASK_TIMEOUT, PROMPT_ASK_TIMEOUT, SessionResizeSlot,
    };
    use std::sync::Arc;
    use std::sync::atomic::Ordering;
    use tokio::sync::Notify;

    #[test]
    fn resize_slot_latches_latest_and_take_clears() {
        let slot = SessionResizeSlot::new();
        assert_eq!(slot.take(), None, "空槽 take = None");

        slot.set(80, 24);
        assert_eq!(slot.take(), Some((80, 24)));
        assert_eq!(slot.take(), None, "take 即清（不重复下发）");

        // 连续 resize 只锁存末值（中间值从未被 readline 观察到）
        slot.set(80, 24);
        slot.set(100, 30);
        slot.set(117, 46);
        assert_eq!(slot.take(), Some((117, 46)));
    }

    #[test]
    fn resize_slot_rejects_degenerate_dimensions() {
        let slot = SessionResizeSlot::new();
        // 0 尺寸 = 隐藏窗格的 fit 噪声：不下发（下发 0 会话端报 protocol error）
        slot.set(0, 24);
        slot.set(80, 0);
        slot.set(0, 0);
        assert_eq!(slot.take(), None);
    }

    /// connect 预算必须**装得下**同一跳里先后可能占满的两个问询窗口
    /// （TOFU 指纹确认 → 交互式认证）——否则「先 TOFU 用满窗口、紧接着
    /// 交互式认证」必然撞上 connect 超时，用户看到的是「连接超时」而不是
    /// 「认证未作答」。
    #[test]
    fn connect_budget_fits_both_ask_windows() {
        assert!(
            CONNECT_BUDGET_PER_HOP >= HOST_KEY_ASK_TIMEOUT + PROMPT_ASK_TIMEOUT,
            "每跳预算必须 ≥ 两个问询窗口之和"
        );
    }

    /// 问询超时必须**小于** connect 预算——否则 connect 的 timeout 先到期，
    /// 归因错位（用户拿到「连接超时」而非「没人作答」）。
    #[test]
    fn prompt_ask_timeout_is_below_connect_budget() {
        assert!(
            PROMPT_ASK_TIMEOUT < CONNECT_BUDGET_PER_HOP,
            "问询超时必须小于 connect 预算"
        );
    }

    /// 输出暂停门（2026-11-27 内存溢出修复）std 侧语义：暂停 → 阻塞直至
    /// set(false) 放行；cancel 预置 → 即使仍 paused 也放行（返回 true 让
    /// 循环退出——drop_session 不能被暂停卡死）。
    #[test]
    fn output_gate_std_pause_resume_and_cancel() {
        use super::SessionOutputGate;
        use std::sync::atomic::AtomicBool;
        let gate = SessionOutputGate::new();
        assert!(!gate.load(), "默认不暂停");
        gate.set(true);
        assert!(gate.load());
        // 另线程恢复 → 等待者放行（阻塞等待有界：100ms 复查兜底也在）
        let g2 = Arc::new(SessionOutputGate::new());
        g2.set(true);
        let cancel = Arc::new(AtomicBool::new(false));
        let c2 = Arc::clone(&cancel);
        let g2_in_thread = Arc::clone(&g2);
        let handle = std::thread::spawn(move || g2_in_thread.paused_wait_std(&c2));
        std::thread::sleep(std::time::Duration::from_millis(150));
        g2.set(false);
        assert!(!handle.join().unwrap(), "恢复后放行且不算取消");
        // cancel 预置：不再有 set() 唤醒，100ms 复查兜底也要放行
        gate.set(true);
        cancel.store(true, Ordering::Relaxed);
        assert!(gate.paused_wait_std(&cancel), "取消优先于暂停");
    }

    /// tokio 侧语义：notify_one 单许可预存——set(true) 发生在等待者注册
    /// 之前也不丢唤醒；恢复后放行且不算取消。
    #[test]
    fn output_gate_async_pause_resume() {
        use super::SessionOutputGate;
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .expect("tokio rt");
        // 先 set(true) 再进等待（许可预存路径）
        let gate = Arc::new(SessionOutputGate::new());
        gate.set(true);
        let cancel = Notify::new();
        let handle = rt.spawn({
            let gate = Arc::clone(&gate);
            async move { gate.paused_wait(&cancel).await }
        });
        // 给等待者时间进入等待态（暂停下会一直挂），再恢复
        std::thread::sleep(std::time::Duration::from_millis(100));
        gate.set(false);
        let released = rt.block_on(async {
            tokio::time::timeout(std::time::Duration::from_secs(2), handle)
                .await
                .expect("等待不悬挂")
                .expect("join")
        });
        assert!(!released, "恢复后放行且不算取消");
    }

    /// tokio 侧取消路径：cancel 通知在等待中可达（drop_session 不被暂停卡死）。
    #[test]
    fn output_gate_async_cancel_wins() {
        use super::SessionOutputGate;
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .expect("tokio rt");
        let gate = Arc::new(SessionOutputGate::new());
        gate.set(true);
        let cancel = Arc::new(Notify::new());
        let handle = rt.spawn({
            let gate = Arc::clone(&gate);
            let cancel = Arc::clone(&cancel);
            async move { gate.paused_wait(&cancel).await }
        });
        let released = rt.block_on(async {
            // 运行时先驱动起来（等待者注册 notified），再发 cancel
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            cancel.notify_waiters();
            tokio::time::timeout(std::time::Duration::from_secs(2), handle)
                .await
                .expect("等待不悬挂")
                .expect("join")
        });
        assert!(released, "取消优先于暂停");
    }
}
