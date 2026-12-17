//! 自动档（Ask Ottr 执行模式第三步）的**命令分级器**与**主机授权面**。
//!
//! # 为什么后端要自己判
//!
//! 前端也有一份危险分级（`frontend/ai/danger.ts`，用于给命令打红黄绿徽章），
//! 但**放行判断只能在后端**：webview 是信任边界内的，最后一道闸在 Rust 侧。
//! 两份规则表靠一条**跨语言钉死测试**（[`tests::red_rules_match_frontend_table`]
//! ——直接读 `frontend/ai/danger.ts` 比对规则源）保持一致：前端把命令显示成
//! 「绿色」而后端当成「红色」，就是安全面上的事故。
//!
//! # 分级语义（自动档的处置）
//!
//! **现行口径（2026-12-01 用户裁定 1A）：自动档只拦 Red，其余全部直接执行。**
//! Escape / ReadOnly / Write / Unknown 四档的区分只留给前端徽章与手动/计划档
//! 展示，不再影响自动档放行。
//!
//! | 分级 | 自动档处置（现行） | 曾经的处置（2026-11-04 初版，已废） |
//! |---|---|---|
//! | [`AiCommandClass::Red`] | **直接拒绝**（不降级、不执行、不登记） | 同左 |
//! | [`AiCommandClass::Escape`] | 直接执行 | 降级为逐条确认 |
//! | [`AiCommandClass::ReadOnly`] | 直接执行 | 直接执行 |
//! | [`AiCommandClass::Write`] | 直接执行 | 主机授权了对应类别才直接执行 |
//! | [`AiCommandClass::Unknown`] | 直接执行 | 降级为逐条确认 |
//!
//! # 边界（如实说）
//!
//! * **Red 规则表就是自动档的全部安全网**——它是灾难面清单，不是完备的「危险
//!   命令」清单。2026-12-06 扩充（用户授权后由代理定、标注为可裁定）：新增
//!   「主机断线 / 趴下」与「不可逆销毁数据」两族；`rm -rf` 改为按目标判（系统
//!   目录 / 用户主目录 / 通配根判红，普通目录放行）。改这张表 = 用户可感知的
//!   行为变更，扩与收都要先问。
//! * **嵌套写法**（2026-12-06 补）：引号里的命令串（`sh -c '…'`、`su -c "…"`、
//!   `eval '…'`、`ssh 主机 '…'`、`ansible -a "…"`）另起一行再扫（`command_lines`）；
//!   带值的包装参数（`sudo -u 用户 命令`、`env X=1 命令`、`timeout 30 命令`）与
//!   命令的路径前缀（`/sbin/reboot`）都认（`command_starts`）。旧版「`rm -rf`
//!   出现在哪都拦」靠的是不看引号；改成按词判之后这一层不补，`sudo sh -c
//!   'rm -rf /etc'` 会整条放行。
//! * **已知边界**：解释器代码里的字符串（`python -c "…"`、`awk '{…}'`）不解析；
//!   `docker exec 容器 命令` 这类不带引号的转发，只有按词判的三条规则看得见
//!   （`rm` 在段里任何位置都算），「只在命令位置验」的各族看不见；`shutdown -c`
//!   （取消关机）会被误拦。
//! * 白名单是**首段启发式**：别名、PATH 上的同名脚本都可能绕过
//!   → **不能宣称绝对安全**。
//! * 已发出的远端命令**无法回滚**。

use std::sync::LazyLock;

use ottr_vault::AiWriteCategory;
use regex::Regex;

/// 命令分级（自动档的判定结果）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AiCommandClass {
    /// 只读白名单命令：自动档可直接执行。
    ReadOnly,
    /// 写操作（带类别）：仅当该主机授权了对应类别时才自动执行。
    Write(AiWriteCategory),
    /// 逃逸形态：管道 / 重定向 / 命令替换 / 解释器 / 提权 → 一律降级确认。
    Escape,
    /// 不可逆/灾难面（red）：自动档**直接拒绝**。
    Red,
    /// 未识别的命令：降级为逐条确认（保守侧：不认识 = 不放行）。
    Unknown,
}

/// 分级结论（分级 + 人类可读的原因，供回灌模型与 UI 展示）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AiCommandVerdict {
    pub class: AiCommandClass,
    /// 命中原因（红档规则名 / 逃逸形态 / 写类别 / 未识别）。
    pub reason: String,
}

impl AiCommandVerdict {
    fn new(class: AiCommandClass, reason: impl Into<String>) -> Self {
        Self {
            class,
            reason: reason.into(),
        }
    }
}

// ---------------------------------------------------------------------------
// red 规则表（与 frontend/ai/danger.ts 的 red 档**逐条对应**）
// ---------------------------------------------------------------------------

/// red 规则：(规则名, 正则源, JS 标志位)。
///
/// ★ **词边界必须显式写成 ASCII**（`(?:^|[^A-Za-z0-9_])` / `(?:[^A-Za-z0-9_]|$)`），
/// 不能直接用 `\b` / `\w`：
/// JS 的 `\b`/`\w` 在**无 u 标志**时恒为 ASCII（`[A-Za-z0-9_]`），而 Rust 的
/// regex crate 默认 **Unicode 词字符**。两边语义不同会出**危险方向**的错位
/// （2026-11-04 独立审查实测：前端判红、后端判只读 → 自动档会直接执行）。
///
/// ★ **不用环视**（Rust 的 regex crate 不支持 lookaround / lookbehind）。
///
/// ★ **「只在命令位置验」的规则**（第 4 个字段为 `true`）：正则自带 `^` 锚，只拿
/// [`command_starts`] 找出的「每条命令的开头」去验——`last reboot`、
/// `journalctl -u sshd`、`docker stop reboot-bot` 里的词不是命令，不误伤。包装
/// 前缀（`sudo -u 用户`、`env X=1`、`timeout 30`、`ssh 主机`）由走词法剥掉，
/// 不塞进正则：塞进去的话，选项带不带值有两种读法，遇到长输入会指数回溯。
///
/// ★ **正则源与 danger.ts 逐字符一致**：前端用 `String.raw` 免去斜杠转义，改
/// 任一侧都要照另一侧改；行为等价由 `dangerCases.json` 共享用例表钉死。
///
/// 标志位沿用 JS 原义：`i` = 忽略大小写、`s` = `.` 匹配换行（Rust 写成 `(?s)`）。
///
/// **两侧的等价性由行为钉死**（`dangerCases.json` 共享用例表：前端断言 JS
/// 判定、Rust 断言 Rust 判定），不再比对源码文本 —— 语义差异是文本比对
/// 测不出来的。
///
/// 规则分三族（2026-12-06 安全网扩充：自动档只拦 Red，这张表就是全部安全网）：
///  * 原有的灾难面：磁盘直写 / 格式化、fork 炸弹、kill -9 1、递归改根权限与
///    属主、强推、hard reset；
///  * **主机断线 / 趴下**：关机重启挂起、停 / 禁用 / 杀 sshd、清防火墙、断网卡、
///    sysrq / killall5——远程会话里没有「先问一句」的机会；
///  * **不可逆销毁数据**：`git clean -f`、丢 stash、DROP / TRUNCATE、无 WHERE 的
///    DELETE / FLUSH、删数据卷、删命名空间 / 持久卷、销毁 IaC、删存储池、
///    覆盖账号表、`crontab -r`。
///
/// 正则判不了的三条走 token 判定（见下方 `match_*`）：`delete-root`（rm 递归删
/// 受保护目标）、`find-mass-delete`、`git-discard-all`。
///
/// 每项：(规则名, 正则源, JS 标志位, 是否只在命令位置验)。`host-crash` 有两条
/// 同名规则（`> /proc/sysrq-trigger` 整行扫，`killall5` 只认命令位置）。
const RED_RULES: &[(&str, &str, &str, bool)] = &[
    (
        "disk-write",
        r"(?:^|[^A-Za-z0-9_])(dd\s+[^\n]*of=\/dev\/|mkfs(\.[A-Za-z0-9_]+)?\s|cp\s+\/dev\/(?:zero|urandom|random)\s+\/dev\/(?:sd|hd|nvme|vd|disk|mmcblk))",
        "i",
        false,
    ),
    // --- Windows / macOS：本地会话开放自动执行后的同族灾难面 ---------------------
    // 清盘：Windows 的存储 cmdlet 与 diskpart（任何脚本都可能清盘，出现即拦）、
    // `cipher /w`（擦除空闲空间）、cmd 的 `format X:`（`cargo fmt` / `dotnet format`
    // / `git format-patch` 不带盘符，不命中）；macOS 的 diskutil 擦除 / 分支族与
    // `tmutil delete`（删 Time Machine 备份）。
    (
        "windows-disk-wipe",
        r"^(?:format-volume|clear-disk|clear-volume|initialize-disk|remove-partition|diskpart)(?:[^A-Za-z0-9_-]|$)|^cipher\s+/w(?:[^A-Za-z0-9_]|$)|^format\s+[A-Za-z]:(?:[^A-Za-z0-9_]|$)",
        "i",
        true,
    ),
    (
        "macos-disk-wipe",
        r"^diskutil\s+(?:erase|zero|random|secure|partition|split|merge|removepartition)[A-Za-z]*(?:[^A-Za-z0-9_]|$)|^tmutil\s+delete(?:[^A-Za-z0-9_]|$)",
        "i",
        true,
    ),
    ("fork-bomb", r":\(\)\{.*\};\s*:", "s", false),
    (
        "kill9-init",
        r"(?:^|[^A-Za-z0-9_])kill\s+(-9|--sigkill|-s\s+sigkill)\s+(-1|1)(?:[^A-Za-z0-9_]|$)",
        "i",
        false,
    ),
    (
        "perm-open-recursive-root",
        r"(?:^|[^A-Za-z0-9_])chmod\s+-R\s+777\s+\/(\s|$)",
        "i",
        false,
    ),
    (
        "owner-change-root",
        r"(?:^|[^A-Za-z0-9_])chown\s+(-R\s+)?[A-Za-z0-9_.-]+\s+\/(\s|$)",
        "i",
        false,
    ),
    (
        "force-push",
        r#"(?:^|[^A-Za-z0-9_])git(?:\s+-C\s+\S+|\s+-c\s+\S+)*\s+push\s(?:[^\n|;&]*?\s)?(?:-[A-Za-z]*f[A-Za-z]*(?:[^A-Za-z0-9_-]|$)|--force(?:[^A-Za-z0-9_-]|$)|--force-with-lease|["']?\+[^\s]+)"#,
        "i",
        false,
    ),
    (
        "hard-reset",
        r"(?:^|[^A-Za-z0-9_])git(?:\s+-C\s+\S+|\s+-c\s+\S+)*\s+reset\s+--hard(?:[^A-Za-z0-9_]|$)",
        "i",
        false,
    ),
    (
        "git-clean-force",
        r"(?:^|[^A-Za-z0-9_])git(?:\s+-C\s+\S+|\s+-c\s+\S+)*\s+clean\s(?:[^\n|;&]*?\s)?(?:-[A-Za-z]*f[A-Za-z]*(?:[^A-Za-z0-9_-]|$)|--force(?:[^A-Za-z0-9_-]|$))",
        "i",
        false,
    ),
    (
        "git-stash-drop",
        r"(?:^|[^A-Za-z0-9_])git(?:\s+-C\s+\S+|\s+-c\s+\S+)*\s+stash\s+(?:clear|drop)(?:[^A-Za-z0-9_]|$)",
        "i",
        false,
    ),
    (
        "sql-drop",
        r#"(?:^|[^A-Za-z0-9_])(?:drop\s+(?:table|database|schema|tablespace)(?:[^A-Za-z0-9_]|$)|truncate\s+(?:table\s+)?(?:["'\x60]|[A-Za-z_]))"#,
        "i",
        false,
    ),
    (
        "data-wipe",
        r#"(?:^|[^A-Za-z0-9_])(?:delete\s+from\s+["'\x60]?[A-Za-z0-9_.]+["'\x60]?\s*(?:;|["'\x60]|\)|$)|flush(?:all|db)(?:[^A-Za-z0-9_]|$)|db\.(?:dropDatabase\(\)|[A-Za-z0-9_]+\.(?:drop\(\)|deleteMany\(\s*\{\s*\}\s*\)|remove\(\s*\{\s*\}\s*\))))"#,
        "i",
        false,
    ),
    (
        "device-redirect",
        r">>?\s*\/dev\/(?:sd|hd|nvme|vd|disk|mapper)",
        "i",
        false,
    ),
    (
        "disk-erase",
        r"(?:^|[^A-Za-z0-9_])(shred|wipefs|blkdiscard)(?:[^A-Za-z0-9_]|$)",
        "i",
        false,
    ),
    (
        "service-stop",
        r"^(?:[^\s]*\/)?(?:(?:reboot|shutdown|poweroff|halt)(?:[^A-Za-z0-9_./-]|$)|(?:telinit|init)\s+[06](?:[^A-Za-z0-9_]|$)|(?:systemctl|loginctl)\s+(?:-[^\s]+\s+)*(?:reboot|poweroff|halt|suspend|hibernate|rescue|emergency|kexec|soft-reboot)(?:[^A-Za-z0-9_-]|$))",
        "i",
        true,
    ),
    (
        "ssh-service-stop",
        r"^(?:[^\s]*\/)?(?:systemctl\s+(?:-[^\s]+\s+)*(?:stop|disable|mask|kill)\s+(?:-[^\s]+\s+)*(?:sshd?|sshd?\.(?:service|socket)|ssh\.(?:service|socket))(?:[^A-Za-z0-9_.-]|$)|service\s+(?:sshd?|ssh)\s+stop(?:[^A-Za-z0-9_]|$))",
        "i",
        true,
    ),
    (
        "sshd-kill",
        r#"^(?:[^\s]*\/)?(?:pkill|killall)\s+(?:-[^\s]+\s+)*["']?(?:[^\s/]+\/)?sshd["']?(?:[^A-Za-z0-9_.-]|$)"#,
        "i",
        true,
    ),
    (
        "firewall-wipe",
        r"^(?:[^\s]*\/)?(?:ip6?tables(?:-[A-Za-z]+)*\s(?:[^\n|;&]*?\s)?-[A-Za-z]*F[A-Za-z]*(?:[^A-Za-z0-9]|$)|ip6?tables(?:-[A-Za-z]+)*\s(?:[^\n|;&]*?\s)?-P\s+(?:INPUT|FORWARD)\s+DROP|nft\s+flush\s+ruleset|firewall-cmd\s+(?:--\S+\s+)*--panic-on)",
        "i",
        true,
    ),
    (
        "network-down",
        r"^(?:[^\s]*\/)?(?:ip\s+link\s+set\s+(?:dev\s+)?[^\s]+\s+down|ifconfig\s+[^\s]+\s+down|ifdown\s+[^\s]+|nmcli\s+(?:radio\s+wifi|networking)\s+off)(?:[^A-Za-z0-9_]|$)",
        "i",
        true,
    ),
    ("host-crash", r">\s*\/proc\/sysrq-trigger", "i", false),
    (
        "host-crash",
        r"^(?:[^\s]*\/)?killall5(?:[^A-Za-z0-9_]|$)",
        "i",
        true,
    ),
    // Windows：关机 / 重启的 cmdlet（`shutdown` 已在 service-stop）；破坏启动配置
    (
        "windows-host-crash",
        r"^(?:stop-computer|restart-computer)(?:[^A-Za-z0-9_-]|$)|^bcdedit\s(?:[^\n|;&]*?\s)?/(?:delete|cleanup|import)(?:[^A-Za-z0-9_]|$)",
        "i",
        true,
    ),
    // Windows：删卷影 / 还原点（`vssadmin delete`）、注销 WSL 发行版（整个发行版
    // 的文件随之删除）、删机器级注册表（`reg delete HKLM…`；HKCU 下的不拦）、把
    // 整个盘的权限开放给所有人（`icacls C:\ /grant … /t`，对应 chmod -R 777 /）
    (
        "windows-data-destroy",
        r"(?:^|[^A-Za-z0-9_])(?:vssadmin\s+delete|wsl\s+--unregister|reg\s+delete\s+HKLM)(?:[^A-Za-z0-9_]|$)|icacls\s+[A-Za-z]:\\(?:[^\n|;&]*?\s)?/grant[^\n|;&]*?/t(?:[^A-Za-z0-9_]|$)",
        "i",
        false,
    ),
    (
        "crontab-remove",
        r"(?:^|[^A-Za-z0-9_])crontab(?:\s+-[A-Za-z]+)*\s+-[A-Za-z]*r[A-Za-z]*(?:[^A-Za-z0-9_]|$)",
        "i",
        false,
    ),
    (
        "docker-volume-destroy",
        r"(?:^|[^A-Za-z0-9_])docker(?:-compose\sdown\s(?:[^\n|;&]*?\s)?(?:-[A-Za-z]*v[A-Za-z]*(?:[^A-Za-z0-9_-]|$)|--volumes(?:[^A-Za-z0-9_-]|$))|\s+(?:system\s+prune[^\n|;&]*--volumes|volume\s+(?:prune|rm)(?:[^A-Za-z0-9_]|$)|rm\s+(?:-[A-Za-z]+\s+)*-[A-Za-z]*v[A-Za-z]*(?:[^A-Za-z0-9_]|$)|compose\s(?:[^\n|;&]*?\s)?down\s(?:[^\n|;&]*?\s)?(?:-[A-Za-z]*v[A-Za-z]*(?:[^A-Za-z0-9_-]|$)|--volumes(?:[^A-Za-z0-9_-]|$))))",
        "i",
        false,
    ),
    (
        "k8s-mass-delete",
        r"(?:^|[^A-Za-z0-9_])(?:kubectl|k)\s+(?:-[^\s]+\s+)*(?:delete\s+(?:-[^\s]+\s+)*(?:ns|namespaces?|pv|persistentvolumes?|pvc|persistentvolumeclaims?|crd|crds|customresourcedefinitions?)|delete\s+(?:-[^\s]+\s+)*(?:--all|-A)|delete\s(?:[^\n|;&]*?\s)?--all)(?:[^A-Za-z0-9_-]|$)",
        "i",
        false,
    ),
    (
        "iac-destroy",
        r"(?:^|[^A-Za-z0-9_])(?:terraform\s+destroy|terraform\s+apply\s(?:[^\n|;&]*?\s)?-auto-approve(?:[^A-Za-z0-9_-]|$)|pulumi\s+destroy|cdk\s+destroy|kubeadm\s+reset)(?:[^A-Za-z0-9_]|$)",
        "i",
        false,
    ),
    (
        "storage-destroy",
        r"(?:(?:^|[^A-Za-z0-9_])(?:zpool\s+destroy|zfs\s+(?:-[^\s]+\s+)*destroy\s+(?:-[^\s]+\s+)*[^\s@#;]*(?:\s|$|;)|lvremove|vgremove|pvremove|sgdisk\s+(?:-[^\s]+\s+)*--zap-all|parted\s[^\n|;&]*(?:^|[^A-Za-z0-9_])(?:mklabel|mktable))(?:[^A-Za-z0-9_]|$)|(?:^|[^A-Za-z0-9_])truncate\s+-s\s*0\s+\/dev\/)",
        "i",
        false,
    ),
    (
        "system-file-clobber",
        r"(?:^|[^>])>(?:\s*\/etc\/|\/etc\/)(?:passwd|shadow|sudoers|fstab)(?:[^A-Za-z0-9_]|$)|(?:^|[^A-Za-z0-9_])tee\s+(?:-[A-Za-z]+\s+)*\/etc\/(?:passwd|shadow)(?:[^A-Za-z0-9_]|$)",
        "i",
        false,
    ),
];

/// 短旗标 token（`-rf` 这种）：**纯 ASCII 字母**才算（与 danger.ts 的
/// `/^-[a-zA-Z]+$/` 同义）。`rm -rf2 x` 因此**不算**递归——两侧一致。
fn is_short_flag_token(tok: &str) -> bool {
    let Some(letters) = tok.strip_prefix('-') else {
        return false;
    };
    // **单个字母也算**（`-r` / `-f`）——与 danger.ts 的 `/^-[a-zA-Z]+$/` 同义。
    !letters.is_empty() && letters.chars().all(|c| c.is_ascii_alphabetic())
}

/// 短旗标组含 r/R，或 `--recursive`。
fn is_recursive_flag(tok: &str) -> bool {
    tok == "--recursive"
        || (is_short_flag_token(tok) && tok[1..].chars().any(|c| c == 'r' || c == 'R'))
}

/// 整段包裹的一层引号（`"."` → `.`；首尾各一个引号即可，不要求同种——与
/// danger.ts 的 `/^["'](.*)["']$/` 同义）；其余原样返回。
fn unquote(tok: &str) -> &str {
    let b = tok.as_bytes();
    let is_quote = |c: u8| c == b'"' || c == b'\'';
    if b.len() >= 2 && is_quote(b[0]) && is_quote(b[b.len() - 1]) {
        &tok[1..tok.len() - 1]
    } else {
        tok
    }
}

/// `$HOME` / `${HOME}` / `"$HOME"` 打头统一成 `~`（danger.ts 的同名归一）。
fn normalize_home(t: &str) -> String {
    let rest = t.strip_prefix('"').unwrap_or(t);
    if let Some(after_dollar) = rest.strip_prefix('$') {
        let after_brace = after_dollar.strip_prefix('{').unwrap_or(after_dollar);
        if let Some(after_home) = after_brace.strip_prefix("HOME") {
            let rest = after_home.strip_prefix('}').unwrap_or(after_home);
            let rest = rest.strip_prefix('"').unwrap_or(rest);
            return format!("~{rest}");
        }
    }
    t.to_string()
}

/// 系统目录**本体**（其下的具体路径不在此列——`/etc/nginx`、`/var/lib/docker`
/// 是定向操作）。
const PROTECTED_SYSTEM_DIRS: &[&str] = &[
    "/bin",
    "/boot",
    "/dev",
    "/etc",
    "/home",
    "/lib",
    "/lib32",
    "/lib64",
    "/libx32",
    "/opt",
    "/proc",
    "/root",
    "/run",
    "/sbin",
    "/srv",
    "/sys",
    "/usr",
    "/usr/bin",
    "/usr/lib",
    "/usr/lib64",
    "/usr/local",
    "/usr/sbin",
    "/usr/share",
    "/var",
    "/var/lib",
    "/var/log",
    "/Users",
    "/etc/ssh",
    "/root/.ssh",
    "/root/.gnupg",
];

fn protected_regex(source: &str) -> Regex {
    Regex::new(source).expect("受保护目标正则必须可编译（编译期常量）")
}

// 下面几条与 danger.ts `isProtectedRmTarget` 里的正则逐字符一致。
static RM_HOME_FORMS: LazyLock<Regex> = LazyLock::new(|| protected_regex(r"^~/?(\*/?|\*\*/?)?$"));
static RM_DOT_STAR_FORMS: LazyLock<Regex> =
    LazyLock::new(|| protected_regex(r"^(\*|\*\*|\.{1,2})/?(\*|\*\*)?/?$"));
static RM_ANCESTORS: LazyLock<Regex> = LazyLock::new(|| protected_regex(r"^(\.\./)+\.\.$"));
static RM_CRED_DIRS: LazyLock<Regex> =
    LazyLock::new(|| protected_regex(r"^~/\.(ssh|gnupg|aws|kube)(/\*)?$"));

/// `..` / `.` 段归一（`/tmp/../etc` → `/etc`；相对路径保留打头的 `..`）。
fn normalize_dots(t: &str) -> String {
    if !t.contains('/') {
        return t.to_string();
    }
    let absolute = t.starts_with('/');
    let mut out: Vec<&str> = Vec::new();
    let mut lead = 0usize;
    for part in t.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            if !out.is_empty() {
                out.pop();
            } else if !absolute {
                lead += 1;
            }
            // 绝对路径的 `..` 越过根 = 根，直接落空
            continue;
        }
        out.push(part);
    }
    if absolute {
        return format!("/{}", out.join("/"));
    }
    let mut s = "../".repeat(lead);
    if lead > 0 {
        s.pop();
        if !out.is_empty() {
            s.push('/');
        }
    }
    s.push_str(&out.join("/"));
    s
}

fn strip_trailing_slashes(mut s: &str) -> &str {
    while let Some(rest) = s.strip_suffix('/') {
        s = rest;
    }
    s
}

// ---------------------------------------------------------------------------
// 命令行与命令位置（danger.ts 的 commandLines / commandStarts 的 Rust 移植）
// ---------------------------------------------------------------------------

/// Windows 路径打头：盘符（`C:\…`）或根相对（`\Windows\…`）。
fn is_win_path_head(name: &str) -> bool {
    let b = name.as_bytes();
    (b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && b[2] == b'\\')
        || name.starts_with('\\')
}

/// 剥掉 Windows 可执行文件的后缀（`rm.exe` → `rm`；不分大小写；其余原样返回）。
fn strip_exe_suffix(name: &str) -> &str {
    const SUFFIXES: [&str; 5] = [".exe", ".cmd", ".bat", ".ps1", ".vbs"];
    for suffix in SUFFIXES {
        // `get` 而不是直接切片：起点若落在多字节字符中间（`cat ürm`）就不是后缀，不能 panic。
        if let Some(head) = name
            .len()
            .checked_sub(suffix.len())
            .and_then(|cut| name.get(..cut))
            && name[head.len()..].eq_ignore_ascii_case(suffix)
        {
            return head;
        }
    }
    name
}

/// 路径前缀与可执行后缀的剥离（**不碰引号**——引号里是字符串不是命令）：
/// `/usr/bin/systemctl` → `systemctl`、`C:\Windows\System32\rm.exe` → `rm`、
/// 绕过别名的反斜杠 `\rm` → `rm`、`SHUTDOWN.EXE` → `SHUTDOWN`。反斜杠只在
/// Windows 路径形态下才当分隔符——POSIX 的 `a\b` 是转义，不是路径。
fn strip_path_ext(raw_name: &str) -> &str {
    let mut name = raw_name;
    if is_win_path_head(name)
        && let Some(cut) = name.rfind('\\')
    {
        name = &name[cut + 1..];
    }
    let name = name.rsplit('/').next().unwrap_or(name);
    strip_exe_suffix(name.trim_start_matches('\\'))
}

/// 命令名：先去掉整段包裹的引号，再 [`strip_path_ext`]。
fn cmd_name(tok: &str) -> &str {
    strip_path_ext(unquote(tok))
}

/// Windows shell 的「其后是命令」旗标（不分大小写）：`cmd /c|/k`、
/// `powershell|pwsh -Command|-c`。入参须是小写 shell 名；返回原词的判定函数。
fn win_shell_flag(lower_shell: &str) -> Option<fn(&str) -> bool> {
    match lower_shell {
        "cmd" => Some(|tok| tok.eq_ignore_ascii_case("/c") || tok.eq_ignore_ascii_case("/k")),
        "powershell" | "pwsh" => {
            Some(|tok| tok.eq_ignore_ascii_case("-command") || tok.eq_ignore_ascii_case("-c"))
        }
        _ => None,
    }
}

/// 从 `pos` 起的第一个 token：`(词, 起点, 终点)`；之后只有空白则 `None`。
fn token_at(text: &str, pos: usize) -> Option<(&str, usize, usize)> {
    let rest = &text[pos..];
    let trimmed = rest.trim_start();
    let word = trimmed.split_whitespace().next()?;
    let start = pos + (rest.len() - trimmed.len());
    Some((word, start, start + word.len()))
}

/// `-c` 这类「后面跟一条命令串」的旗标（`-c`、`-lc`、`-ec`…；`--color` 不算）。
fn is_command_flag(tok: &str) -> bool {
    match tok.strip_prefix('-') {
        Some(letters) => {
            !letters.is_empty()
                && letters.chars().all(|c| c.is_ascii_alphabetic())
                && letters.contains('c')
        }
        None => false,
    }
}

/// 变量赋值（`X=1`、`PATH=/usr/bin`）。
fn is_assignment(word: &str) -> bool {
    let bytes = word.as_bytes();
    let Some(&first) = bytes.first() else {
        return false;
    };
    if !(first.is_ascii_alphabetic() || first == b'_') {
        return false;
    }
    let mut i = 1;
    while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
        i += 1;
    }
    bytes.get(i) == Some(&b'=')
}

/// 命令边界：换行、连接符（; | &）、子 shell / 命令替换的括号与花括号、反引号。
fn is_command_boundary(c: char) -> bool {
    matches!(
        c,
        '\r' | '\n' | ';' | '|' | '&' | '(' | ')' | '{' | '}' | '`'
    )
}

/// token 判定的段边界：同上但**不含花括号**——`${HOME}`、`${X}/` 是 rm 的操作数，
/// 切开就认不出「删用户主目录」。
const SEGMENT_BOUNDARY: &[char] = &['\r', '\n', ';', '|', '&', '(', ')', '`'];

/// 把命令串交给 shell 执行的程序：`sh -c '…'`、`bash -lc "…"`、`su - postgres -c "…"`。
const SHELL_LIKE: &[&str] = &[
    "sh", "bash", "zsh", "dash", "ksh", "ash", "fish", "csh", "tcsh", "busybox", "su",
];

/// 末尾的引号串就是一条命令的程序。
const STRING_COMMANDS: &[&str] = &["eval", "watch", "ssh"];

/// 引号前面是空白 / 这些符号（或行首）才算引号的开头——`it's` 里的撇号不算。
fn is_quote_after(c: char) -> bool {
    c.is_whitespace() || matches!(c, '=' | '(' | ')' | ';' | '|' | '&' | '{' | '}' | '`')
}

/// 引号里嵌着的其它命令行（含多层嵌套）：`sudo sh -c 'rm -rf /etc'`、
/// `ssh 主机 "systemctl stop sshd"`、`eval 'reboot'`。往 `out` 里追加引号内的原文。
///
/// 引号串是不是**另一条命令**，看引号之前本段的词上下文：
///  * `-c` 类旗标，且更前面有 shell / su（`bash -lc "…"`、`su -c '…'`）；
///  * `-a`，且更前面有 ansible（`ansible all -m shell -a "…"`）；
///  * 段里有 eval / watch / ssh（`eval '…'`、`watch -n 5 '…'`、`ssh 主机 '…'`）。
///
/// `echo "reboot"`、`git commit -m "rm -rf /"` 的引号串不在其列——引号里不是命令。
///
/// 单趟扫描：引号外**边走边维护**本段的词上下文，引号闭合时 O(1) 判断——不做
/// 「回头找段首再切词」（那是 O(n²)：引号多的长粘贴会把自动档的判定拖住）。
/// 引号里的词不计入上下文；命令边界复位上下文。
fn nested_command_lines<'a>(text: &'a str, depth: u32, out: &mut Vec<&'a str>) {
    fn walk<'a>(text: &'a str, depth: u32, out: &mut Vec<&'a str>) {
        if depth == 0 {
            return;
        }
        // 滚动的本段词上下文（只在引号外更新）
        #[derive(Default)]
        struct Roll<'a> {
            tok_start: usize,
            last_tok: Option<&'a str>,
            saw_shell_like: bool,
            saw_ansible: bool,
            saw_string_cmd: bool,
            /// 本段里出现过的 Windows shell 的「其后是命令」旗标判定。
            saw_win_shell: Option<fn(&str) -> bool>,
        }
        impl<'a> Roll<'a> {
            fn finish_tok(&mut self, text: &'a str, end: usize) {
                let tok = &text[self.tok_start..end];
                self.tok_start = end;
                if tok.is_empty() {
                    return;
                }
                self.last_tok = Some(tok);
                let name = cmd_name(tok);
                if SHELL_LIKE.contains(&name) {
                    self.saw_shell_like = true;
                }
                if name == "ansible" {
                    self.saw_ansible = true;
                }
                if STRING_COMMANDS.contains(&name) {
                    self.saw_string_cmd = true;
                }
                if let Some(is_flag) = win_shell_flag(&name.to_ascii_lowercase()) {
                    self.saw_win_shell = Some(is_flag);
                }
            }
            fn reset_segment(&mut self, pos: usize) {
                *self = Roll {
                    tok_start: pos,
                    ..Roll::default()
                };
            }
            fn quote_is_command(&self) -> bool {
                // Windows shell 的「其后是命令」旗标按**原词**判（`cmd /c` 的 `/c`
                // 不是路径前缀形态）。
                if let Some(is_flag) = self.saw_win_shell
                    && let Some(raw) = self.last_tok
                    && is_flag(raw)
                {
                    return true;
                }
                let Some(last) = self.last_tok else {
                    return self.saw_string_cmd;
                };
                let last = cmd_name(last);
                if last.starts_with('-') {
                    if is_command_flag(last) && self.saw_shell_like {
                        return true;
                    }
                    if last == "-a" && self.saw_ansible {
                        return true;
                    }
                }
                self.saw_string_cmd
            }
        }
        let mut roll = Roll::default();
        let mut quote: Option<char> = None;
        let mut quote_start = 0usize;
        let mut prev: Option<char> = None;
        let mut chars = text.char_indices();
        while let Some((i, c)) = chars.next() {
            if let Some(q) = quote {
                // 引号内不更新词上下文（prev 在引号内不会被读取）
                if q == '"' && c == '\\' {
                    chars.next();
                } else if c == q {
                    let inner = &text[quote_start + 1..i];
                    quote = None;
                    if !inner.trim().is_empty() && roll.quote_is_command() {
                        out.push(inner);
                        walk(inner, depth - 1, out);
                    }
                    roll.tok_start = i + 1;
                    prev = Some(c);
                }
                continue;
            }
            if c == '\\' {
                // 转义下一个字符，词不中断（`\rm` 是一个词）
                prev = chars.next().map(|(_, escaped)| escaped);
                continue;
            }
            if (c == '\'' || c == '"') && prev.is_none_or(is_quote_after) {
                quote = Some(c);
                quote_start = i;
                prev = Some(c);
                continue;
            }
            if is_command_boundary(c) {
                roll.finish_tok(text, i);
                roll.reset_segment(i + 1);
                prev = Some(c);
                continue;
            }
            if c.is_whitespace() {
                roll.finish_tok(text, i);
                roll.tok_start = i + 1;
            }
            prev = Some(c);
        }
    }
    walk(text, depth, out);
}

/// 要当作命令行扫的全部文本：原文 + 引号里嵌着的命令行 + **去反引号的变体**。
/// PowerShell 用反引号转义（`` `r`m -rf / ``）；而反引号在 POSIX 里是命令替换的
/// 边界，切段会把词拆散（`r` | `m -rf /`，两头都认不出 rm）。两种读法都扫一遍。
fn command_lines(cmd: &str) -> Vec<std::borrow::Cow<'_, str>> {
    use std::borrow::Cow;
    let mut nested = Vec::new();
    nested_command_lines(cmd, 3, &mut nested);
    let mut lines: Vec<Cow<'_, str>> = vec![Cow::Borrowed(cmd)];
    lines.extend(nested.into_iter().map(Cow::Borrowed));
    let mut stripped: Vec<Cow<'_, str>> = lines
        .iter()
        .filter(|line| line.contains('`'))
        .map(|line| Cow::Owned(line.replace('`', "")))
        .collect();
    lines.append(&mut stripped);
    lines
}

/// 包装命令：它后面跟的才是真正要执行的命令（`sudo systemctl reboot`）。
const WRAPPERS: &[&str] = &[
    "sudo", "doas", "command", "nohup", "exec", "time", "env", "xargs", "watch", "parallel",
    "busybox", "timeout", "nice", "ionice", "stdbuf", "setsid", "eval", "ssh",
];

/// 第一个非选项 token 不是命令、要跳过的包装命令：`timeout 时长 命令`、`ssh [选项] 目标 命令`。
const WRAPPERS_WITH_BARE_ARG: &[&str] = &["timeout", "ssh"];

/// `sh -c 命令串`：带 c 的旗标之后是命令。
const SHELLS: &[&str] = &["sh", "bash", "zsh", "dash", "ksh"];

/// 包装命令之后「真正的命令」可能从哪些位置开始。包装命令的选项带不带值不猜
/// （`sudo -u deploy reboot` 的 `-u` 带值、`sudo -n reboot` 的 `-n` 不带），两样都留；
/// 多出来的那个起点首词是选项的值（`deploy reboot`），命令位置的规则不会误命中。
/// `bare_first`：第一个非选项 token 是包装命令自己的参数（timeout 的时长），跳过。
fn wrapper_arg_starts(text: &str, pos: usize, bare_first: bool) -> Vec<usize> {
    fn walk(
        text: &str,
        p: usize,
        skip_bare: bool,
        budget: u32,
        starts: &mut Vec<usize>,
        seen: &mut std::collections::HashSet<(usize, bool)>,
    ) {
        if budget == 0 || !seen.insert((p, skip_bare)) {
            return;
        }
        let Some((word, start, end)) = token_at(text, p) else {
            return;
        };
        if word.starts_with('-') {
            walk(text, end, skip_bare, budget - 1, starts, seen);
            if let Some((_, _, value_end)) =
                token_at(text, end).filter(|(value, _, _)| !value.starts_with('-'))
            {
                walk(text, value_end, skip_bare, budget - 1, starts, seen);
            }
        } else if is_assignment(word) {
            walk(text, end, skip_bare, budget - 1, starts, seen);
        } else if skip_bare {
            walk(text, end, false, budget - 1, starts, seen);
        } else {
            starts.push(start);
        }
    }
    let mut starts = Vec::new();
    walk(
        text,
        pos,
        bare_first,
        32,
        &mut starts,
        &mut std::collections::HashSet::new(),
    );
    starts
}

/// 一段命令：记下它本身，再去掉包装前缀往后找。
fn walk_command<'a>(text: &'a str, depth: u32, out: &mut Vec<String>) {
    let Some((word, start, end)) = token_at(text, 0) else {
        return;
    };
    out.push(text[start..].to_string());
    let name = cmd_name(word);
    // 路径 / 可执行后缀形态的首词（`C:\…\rm.exe`）另给一份归一后的起点（`rm …`）；
    // 引号不剥（`'print("reboot")'` 里的 "reboot" 是字符串，不是命令）。
    let bare = strip_path_ext(word);
    if bare != word {
        out.push(format!("{bare}{}", &text[end..]));
    }
    if depth == 0 {
        return;
    }
    let win_flag = win_shell_flag(&name.to_ascii_lowercase());
    if WRAPPERS.contains(&name) {
        for p in wrapper_arg_starts(text, end, WRAPPERS_WITH_BARE_ARG.contains(&name)) {
            walk_command(&text[p..], depth - 1, out);
        }
    } else if SHELLS.contains(&name) || win_flag.is_some() {
        // 找到「其后是命令」的旗标（sh 的 `-c`；cmd 的 `/c`；PowerShell 的 `-Command`），
        // 其后是命令（带引号的由 nested_command_lines 取出，这里接着看引号之后 /
        // 不带引号的 `sh -c reboot`）
        let mut pos = end;
        for _ in 0..16 {
            let Some((tok, _, tok_end)) = token_at(text, pos) else {
                break;
            };
            let flag_like = tok.starts_with('-') || (win_flag.is_some() && tok.starts_with('/'));
            if !flag_like {
                break;
            }
            let is_flag = match win_flag {
                Some(is_flag) => is_flag(tok),
                None => is_command_flag(tok),
            };
            if is_flag {
                walk_command(&text[tok_end..], depth - 1, out);
                break;
            }
            pos = tok_end;
        }
    }
}

/// 每一条命令的开头（原文、引号里嵌着的命令行与去反引号的变体，各自按命令边界
/// 分段，每段去掉包装前缀之后的各个剩余文本）。供「只在命令位置验」的 red 规则
/// 用——`last reboot`、`docker stop reboot-bot` 里的词不在其列。
fn command_starts(cmd: &str) -> Vec<String> {
    let mut out = Vec::new();
    for line in command_lines(cmd) {
        for segment in line.split(is_command_boundary) {
            walk_command(segment, 8, &mut out);
        }
    }
    out
}

/// rm / find 的**受保护目标**判定（danger.ts `isProtectedRmTarget` 的 Rust 移植）。
///  * 通配根与当前目录：`/` `/*` `.` `./*` `*` `..` `../*` `~` `~/*` `$HOME` `$PWD`；
///  * **展开结果无法静态确定的目标**：变量打头（`$TARGET`、`"$DIR/cache"`——变量
///    为空时就是删根）与命令替换（`$(pwd)`、`` `cat list` ``）一律受保护。旧版只
///    认「变量 + `/` 收尾」，裸变量会漏；
///  * 用户主目录：`/home/<用户>`、`/Users/<用户>`、`~<用户>`；向上逃出家门的
///    `~/..` 同样受保护；
///  * 系统目录本体（`/etc`、`/usr`、`/var`、`/home` …，带或不带尾部 `/*`）；
///    其下的具体路径不在此列——但 `..` / `.` 段先归一再判；
///  * brace 展开的固定前缀落在系统目录（`/etc/{ssh,ssl}` 会展开出 `/etc/ssh`）；
///  * 凭据目录（`~/.ssh`、`~/.gnupg`、`~/.aws`、`~/.kube`、`/etc/ssh`、`/root/.ssh`）。
///
/// 整段**单引号**包裹 = shell 不展开，按字面量文件名判。
fn is_protected_rm_target(raw_tok: &str) -> bool {
    // 整段单引号包裹 = 字面量（shell 不展开）
    let literal = raw_tok.len() >= 2 && raw_tok.starts_with('\'') && raw_tok.ends_with('\'');
    // `$HOME` / `${HOME}` / `"$HOME"` 打头统一成 `~`，再归一 `.` / `..` 段
    let t = normalize_dots(&normalize_home(unquote(raw_tok)));
    if t == "/"
        || t.strip_prefix("/*")
            .is_some_and(|r| r.is_empty() || r == "/")
    {
        return true;
    }
    // 变量 / 命令替换打头：展开结果静态不可知 → 一律受保护（`$(…)` 被段边界
    // 切开后会剩下裸 `$`，一并按变量打头处理）
    if !literal
        && (t.starts_with('$') || t.starts_with("\"$") || t.contains("$(") || t.contains('`'))
    {
        return true;
    }
    if RM_HOME_FORMS.is_match(&t) {
        return true;
    }
    // 别名用户的主目录（`~alice`、`~alice/x`）
    if t.starts_with('~')
        && t[1..]
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-')
    {
        return true;
    }
    // 向上逃出家门（`~/..` = `/home` 或更上层）
    if t.starts_with("~/..") && (t.len() == 5 || t.as_bytes()[5] == b'/') {
        return true;
    }
    if RM_DOT_STAR_FORMS.is_match(&t) || RM_ANCESTORS.is_match(&t) {
        return true;
    }
    let step1 = strip_trailing_slashes(&t);
    let step2 = step1.strip_suffix("/*").unwrap_or(step1);
    let base = strip_trailing_slashes(step2);
    if RM_CRED_DIRS.is_match(base) {
        return true;
    }
    // 用户主目录（`/home/<用户>`、`/Users/<用户>`）
    if base.starts_with("/home/") || base.starts_with("/Users/") {
        return true;
    }
    // brace 展开的固定前缀落在系统目录（`/etc/{ssh,ssl}` 会展开出 `/etc/ssh`）
    if let Some(brace) = t.find('{') {
        let prefix = &t[..brace];
        let dir_end = prefix.rfind('/').map_or(0, |p| p + 1);
        let dir = prefix[..dir_end].trim_end_matches('/');
        if dir.is_empty() {
            if t.starts_with('/') {
                // `/{a,b}`：根下按系统目录保守处理
                return true;
            }
        } else if dir == "/" || PROTECTED_SYSTEM_DIRS.contains(&dir) {
            return true;
        }
    }
    base.is_empty() || PROTECTED_SYSTEM_DIRS.contains(&base)
}

fn excerpt(segment: &str) -> String {
    segment.trim().chars().take(80).collect()
}

/// rm 删**受保护目标**（`delete-root`；danger.ts `matchRmProtectedTarget` 的 Rust
/// 移植）。按 token 扫（正则表达不了「旗标分散在多个 token」）：命中 rm 后
/// **一次性收集**全部旗标与操作数，收尾统一判——GNU rm 允许选项后置
/// （`rm /etc -rf`），旧版「只看递归旗标之后的操作数」会漏掉旗标前的目标。
///  * 递归 = 短旗标组含 r/R，或 `--recursive`（带不带 `-f` 都算：`rm -r /etc`
///    在非交互执行下照样删）；
///  * `--no-preserve-root` + 递归 → 不论目标一律命中；
///  * xargs 喂进来的 rm（`… | xargs rm -rf`）：目标清单来自管道，静态不可知 →
///    递归即命中（保守侧，与旧版「出现在哪都拦」同级）；
///  * `--` 之后的 token 是操作数（`rm -rf -- /`），不再是旗标。
///
/// 段边界按 [`SEGMENT_BOUNDARY`] 切（旗标属各段；`echo $(rm -rf /)` 里的 rm 自成
/// 一段）。调用方传的是 [`command_lines`] 里的每一行——引号里嵌着的命令行也在其列。
fn match_rm_protected_target(cmd: &str) -> Option<String> {
    for segment in cmd.split(SEGMENT_BOUNDARY) {
        let mut saw_rm = false;
        let mut fed_by_xargs = false;
        let mut after_double_dash = false;
        let mut recursive = false;
        let mut no_preserve_root = false;
        let mut operands: Vec<&str> = Vec::new();
        for raw_tok in segment.split_whitespace() {
            if !saw_rm {
                let name = cmd_name(raw_tok);
                if name == "xargs" {
                    fed_by_xargs = true;
                }
                if name == "rm" {
                    saw_rm = true;
                }
                continue;
            }
            if !after_double_dash && raw_tok == "--" {
                after_double_dash = true;
                continue;
            }
            if !after_double_dash && raw_tok.starts_with('-') {
                if raw_tok == "--no-preserve-root" {
                    no_preserve_root = true;
                }
                if is_recursive_flag(raw_tok) {
                    recursive = true;
                }
                continue;
            }
            operands.push(raw_tok);
        }
        let target_unknown = fed_by_xargs || operands.iter().any(|op| is_protected_rm_target(op));
        if recursive && (no_preserve_root || target_unknown) {
            return Some(excerpt(segment));
        }
    }
    None
}

/// Windows 的删除类命令（PowerShell 的 Remove-Item、它的别名、cmd 的内建），不分
/// 大小写。值 = 递归旗标是否还认 cmd 风格（`/s`）。
const WIN_DELETE_NAMES: &[(&str, bool)] = &[
    ("remove-item", false),
    ("rm", false),
    ("ri", false),
    ("rmdir", true),
    ("rd", true),
    ("del", true),
    ("erase", true),
];

/// Windows 的递归旗标：`-r`、`-rec` … `-recurse`（PowerShell 参数可缩写）；cmd 风格另有 `/s`。
fn is_win_recursive_flag(tok: &str, cmd_style: bool) -> bool {
    let t = tok.to_ascii_lowercase();
    if cmd_style && t == "/s" {
        return true;
    }
    match t.strip_prefix('-') {
        Some(letters) => {
            !letters.is_empty()
                && letters.bytes().all(|b| b.is_ascii_lowercase())
                && "recurse".starts_with(letters)
        }
        None => false,
    }
}

/// Windows 系统环境变量 → 对应的位置（归一成路径形态后再判）。
const WIN_ENV_ROOTS: &[(&str, &str)] = &[
    ("systemdrive", "c:"),
    ("homedrive", "c:"),
    ("systemroot", "\\windows"),
    ("windir", "\\windows"),
    ("userprofile", "\\users\\me"),
    ("homepath", "\\users\\me"),
    ("programfiles", "\\program files"),
    ("programfiles(x86)", "\\program files (x86)"),
    ("programdata", "\\programdata"),
];

/// 盘符之外的系统目录（带不带盘符前缀都算）。
const WIN_SYSTEM_DIRS: &[&str] = &[
    "users",
    "windows",
    "program files",
    "program files (x86)",
    "programdata",
    "boot",
    "recovery",
];

static WIN_ROOT_FORMS: LazyLock<Regex> =
    LazyLock::new(|| protected_regex(r"^(?:[a-z]:)?\\(?:\*|\*\*)?$"));
static WIN_DOT_STAR_FORMS: LazyLock<Regex> =
    LazyLock::new(|| protected_regex(r"^(\*|\*\*|\.{1,2})(\\(\*|\*\*)?)?$"));
static WIN_HOME_FORMS: LazyLock<Regex> = LazyLock::new(|| protected_regex(r"^~\\?(\*|\*\*)?$"));
static WIN_MACHINE_HIVE: LazyLock<Regex> =
    LazyLock::new(|| protected_regex(r"^hk(?:lm|cr|u)(?::|\\)"));
static WIN_HIVE_ROOTS: LazyLock<Regex> =
    LazyLock::new(|| protected_regex(r"^hk(?:lm|cu|cr|u|cc):?\\?$"));
static WIN_ENV_PS: LazyLock<Regex> =
    LazyLock::new(|| protected_regex(r"^\$(?:\{env:|env:)([a-z_()]+)\}?"));
static WIN_ENV_CMD: LazyLock<Regex> = LazyLock::new(|| protected_regex(r"^%([a-z_()]+)%"));
static WIN_CMD_FLAG: LazyLock<Regex> = LazyLock::new(|| protected_regex(r"^/[a-z]+\??$"));

/// Windows 路径归一：小写、`/` → `\`、系统环境变量根换成路径（`%SystemDrive%\Windows`
/// → `c:\windows`）、`.` / `..` 段折叠。非系统的变量（`$env:TEMP`、`$dir`）原样保留
/// ——它们打头的路径不是受保护位置。
fn normalize_win_target(raw_tok: &str) -> String {
    let mut t = unquote(raw_tok).to_ascii_lowercase().replace('/', "\\");
    let env_var = WIN_ENV_PS
        .captures(&t)
        .map(|c| (c[1].to_string(), c[0].len()))
        .or_else(|| {
            WIN_ENV_CMD
                .captures(&t)
                .map(|c| (c[1].to_string(), c[0].len()))
        });
    if let Some((name, consumed)) = env_var
        && let Some((_, root)) = WIN_ENV_ROOTS.iter().find(|(key, _)| *key == name)
    {
        t = format!("{root}\\{}", &t[consumed..]);
    }
    let bytes = t.as_bytes();
    let drive_len = if bytes.len() >= 2 && bytes[0].is_ascii_lowercase() && bytes[1] == b':' {
        2
    } else {
        0
    };
    let absolute = drive_len > 0 || t.starts_with('\\');
    let mut out: Vec<&str> = Vec::new();
    let mut lead = 0usize;
    for part in t[drive_len..].split('\\') {
        match part {
            "" | "." => {}
            ".." => {
                if out.pop().is_none() && !absolute {
                    lead += 1;
                }
            }
            _ => out.push(part),
        }
    }
    let lead_part = if lead == 0 {
        String::new()
    } else {
        "..\\".repeat(lead)[..lead * 3 - 1].to_string()
    };
    let joined = out.join("\\");
    format!(
        "{}{}{lead_part}{}{joined}",
        &t[..drive_len],
        if absolute { "\\" } else { "" },
        if lead > 0 && !out.is_empty() {
            "\\"
        } else {
            ""
        },
    )
}

/// 去掉盘符与打头反斜杠之后的目录路径是不是系统目录本体（`\Users\<用户>` 算某个人的家目录）。
fn is_protected_win_system_path(base: &str) -> bool {
    let (first, rest) = match base.split_once('\\') {
        Some((first, rest)) => (first, rest),
        None => (base, ""),
    };
    if !WIN_SYSTEM_DIRS.contains(&first) {
        return false;
    }
    if rest.is_empty() {
        return true;
    }
    first == "users" && !rest.contains('\\')
}

/// Windows 的**受保护删除目标**（danger.ts `isProtectedWinTarget` 的 Rust 移植）：
///  * 任一盘符根及其全部内容（`C:\`、`C:`、`C:\*`、`\`）、系统环境变量根；
///  * 当前目录 / 上级目录 / 通配（AI 的命令从家目录开始，`.` 与 `*` 就是家目录的
///    全部内容）；
///  * 用户家目录本体（`~`、`~\*`；`~\Documents\proj` 这类其下的路径不在此列）；
///  * 系统目录本体（`\Users`、`\Windows`、`\Program Files`、`\ProgramData`、`\Boot`、
///    `\Recovery`，带或不带盘符）与 `\Users\<用户>`——其下的具体路径不在此列，
///    但 `..` / `.` 段先折叠再判；brace 展开的固定前缀落在系统目录也算；
///  * 注册表：机器级配置（HKLM / HKCR / HKU）整体，以及各根键本体。
fn is_protected_win_target(raw_tok: &str) -> bool {
    let t = normalize_win_target(raw_tok);
    // 盘符根（`c:`、`c:\`、`c:\*`）与根相对的根（`\`、`\*`）
    if t.len() == 2 && t.as_bytes()[1] == b':' && t.as_bytes()[0].is_ascii_lowercase() {
        return true;
    }
    if WIN_ROOT_FORMS.is_match(&t) {
        return true;
    }
    // 当前目录 / 上级目录 / 通配（`.` 归一后是空串）
    if t.is_empty() || WIN_DOT_STAR_FORMS.is_match(&t) {
        return true;
    }
    if WIN_HOME_FORMS.is_match(&t) {
        return true;
    }
    if WIN_MACHINE_HIVE.is_match(&t) || WIN_HIVE_ROOTS.is_match(&t) {
        return true;
    }
    let without_drive = if t.len() >= 2 && t.as_bytes()[1] == b':' {
        &t[2..]
    } else {
        &t[..]
    };
    // 只剥「尾部的 `\*` / `\**`」那一段通配（与前端同一写法）：`C:\Windows*`
    // 这种末段带通配的不在这里剥，由下面的展开判定处理。
    let unstarred = without_drive
        .strip_suffix("\\**")
        .or_else(|| without_drive.strip_suffix("\\*"))
        .unwrap_or(without_drive);
    let base = unstarred.trim_start_matches('\\');
    if is_protected_win_system_path(base) {
        return true;
    }
    // 通配 / brace 展开：固定前缀落在系统目录（`C:\Windows\{…}`），或盘符根下的
    // 末段前缀能匹配到系统目录名（`C:\Windows*`、`C:\Win*`）——都会删到系统目录
    // 本体。项目里的普通通配（`C:\proj\win*`）不在此列。
    let Some(expand) = base.find(['{', '*']) else {
        return false;
    };
    let head = &base[..expand];
    let (dir, partial) = match head.rfind('\\') {
        Some(cut) => (&head[..cut], &head[cut + 1..]),
        None => ("", head),
    };
    if is_protected_win_system_path(dir) {
        return true;
    }
    let drive_rooted = t.len() >= 2 && t.as_bytes()[1] == b':';
    dir.is_empty()
        && drive_rooted
        && (partial.is_empty() || WIN_SYSTEM_DIRS.iter().any(|d| d.starts_with(partial)))
}

/// Windows 删除类命令删**受保护目标**（`windows-delete-root`；danger.ts
/// `matchWindowsDeleteRoot` 的 Rust 移植）。按 token 判，口径与
/// [`match_rm_protected_target`] 一致：命中删除命令后一次性收集递归旗标与操作数。
///  * 递归 = `-r` … `-recurse`，或 cmd 风格命令的 `/s`；
///  * 没给目标（由管道喂入，如 `Get-ChildItem C:\ | Remove-Item -Recurse`）且递归
///    → 目标静态不可知，命中；
///  * `-Filter` / `-Include` / `-Exclude` 的值是筛选条件，不算目标。
fn match_windows_delete_root(cmd: &str) -> Option<String> {
    for segment in cmd.split(SEGMENT_BOUNDARY) {
        let mut cmd_style: Option<bool> = None;
        let mut recursive = false;
        let mut skip_next = false;
        let mut operands: Vec<&str> = Vec::new();
        for raw_tok in segment.split_whitespace() {
            let tok = raw_tok.to_ascii_lowercase();
            if cmd_style.is_none() {
                if let Some((_, style)) = WIN_DELETE_NAMES
                    .iter()
                    .find(|(name, _)| *name == cmd_name(&tok))
                {
                    cmd_style = Some(*style);
                }
                continue;
            }
            let style = cmd_style.unwrap_or(false);
            if skip_next {
                skip_next = false;
                continue;
            }
            if is_win_recursive_flag(&tok, style) {
                recursive = true;
                continue;
            }
            if tok.starts_with('-') {
                if matches!(tok.as_str(), "-filter" | "-include" | "-exclude") {
                    skip_next = true;
                }
                continue;
            }
            // cmd 风格命令的旗标（`/s` `/q` `/f`）；PowerShell 风格的 `rm` 之后 `/…` 是操作数
            if style && WIN_CMD_FLAG.is_match(&tok) {
                continue;
            }
            operands.push(raw_tok);
        }
        if cmd_style.is_some()
            && recursive
            && (operands.is_empty() || operands.iter().any(|op| is_protected_win_target(op)))
        {
            return Some(excerpt(segment));
        }
    }
    None
}

/// find 的「有选择性」条件：限定了名字 / 路径 / 时间 / 大小 / 属主的，留下的是
/// 常规清理（`-type` 不算——`find . -type f -delete` 照样删光）。
const FIND_SELECTIVE: &[&str] = &[
    "-name", "-iname", "-path", "-ipath", "-regex", "-iregex", "-mtime", "-mmin", "-atime",
    "-ctime", "-newer", "-newermt", "-size", "-uid", "-gid", "-user", "-group", "-inum", "-links",
    "-empty",
];

/// find 自身的全局旗标（`-H/-L/-P` 与 `-Olevel/-D 调试选项`）——出现在起点路径
/// 之前。只认这几个：旧版「跳过任意 `-` 开头 token」会把 `find -delete` 的缺省
/// 起点（当前目录）错当成「还没出现」，整条漏判。
fn is_find_global_flag(tok: &str) -> bool {
    matches!(tok, "-H" | "-L" | "-P")
        || (tok.len() >= 3
            && (tok.starts_with("-O") || tok.starts_with("-D"))
            && tok[2..].chars().all(|c| c.is_ascii_alphanumeric()))
}

/// find 在**受保护根**上整体删除（`find-mass-delete`；danger.ts
/// `matchFindMassDelete` 的 Rust 移植）：任一起点是 `/` `.` `~` `$HOME` 或系统
/// 目录，且带 `-delete` / `-exec rm -r…`，且**没有任何选择性条件**。
///  * 起点路径 = 全局旗标之后连续的非旗标 token（可多个）；一个都没有 = 当前
///    目录（GNU find 的缺省起点，`find -delete` 照样删光当前目录）；
///  * `find /var/log -name "*.gz" -delete` 是常规清理 → 不命中；
///  * `find . -type f -delete`、`find / -name '*' -delete` 仍命中。
fn match_find_mass_delete(cmd: &str) -> Option<String> {
    for segment in cmd.split(SEGMENT_BOUNDARY) {
        let tokens: Vec<&str> = segment.split_whitespace().collect();
        let Some(i) = tokens.iter().position(|tok| cmd_name(tok) == "find") else {
            continue;
        };
        let mut j = i + 1;
        while j < tokens.len() && is_find_global_flag(tokens[j]) {
            j += 1;
        }
        // 起点路径：全局旗标之后连续的非旗标 token（可多个）
        let mut starts: Vec<&str> = Vec::new();
        while j < tokens.len()
            && !tokens[j].starts_with('-')
            && tokens[j] != "("
            && tokens[j] != "!"
        {
            starts.push(tokens[j]);
            j += 1;
        }
        if starts.is_empty() {
            starts.push(".");
        }
        if !starts.iter().any(|p| is_protected_rm_target(p)) {
            continue;
        }
        let mut selective = false;
        let mut destroy = false;
        while j < tokens.len() {
            let tok = tokens[j];
            if FIND_SELECTIVE.contains(&tok) {
                // `-name '*'` / `-iname "*"` 匹配所有文件名，不构成选择性
                let bare = unquote(tokens.get(j + 1).copied().unwrap_or(""));
                if bare != "*" && bare != "**" {
                    selective = true;
                }
            } else if tok == "-delete" {
                destroy = true;
            } else if (tok == "-exec" || tok == "-execdir")
                && tokens.get(j + 1).is_some_and(|next| cmd_name(next) == "rm")
            {
                for t in tokens.iter().skip(j + 2) {
                    if *t == "{}" || *t == "+" || *t == ";" || *t == "\\;" {
                        break;
                    }
                    if is_recursive_flag(t) {
                        destroy = true;
                        break;
                    }
                }
            }
            j += 1;
        }
        if destroy && !selective {
            return Some(excerpt(segment));
        }
    }
    None
}

/// git checkout / restore 中「带值选项」——下一个 token 是值，不是路径。
const GIT_VALUE_OPTS: &[&str] = &[
    "-b",
    "-B",
    "--orphan",
    "--conflict",
    "-s",
    "--source",
    "--pathspec-from-file",
    "-X",
    "--exclude",
];

/// git 一次性丢弃**全部**未提交改动（`git-discard-all`；danger.ts
/// `matchGitDiscardAll` 的 Rust 移植）：`git checkout .`、`git checkout -- .`、
/// `git checkout <分支> -- .`、`git restore .`。与 `git reset --hard` 同级。
///  * `git restore --staged .` 只取消暂存、不动工作区 → 不命中；
///    `git restore --staged --worktree .` 会动 → 命中；
///  * `git checkout -b <新分支>` 是建分支 → 不命中；
///  * 指定具体路径的（`git checkout -- config.yml`）→ 不命中。
fn match_git_discard_all(cmd: &str) -> Option<String> {
    for segment in cmd.split(SEGMENT_BOUNDARY) {
        let tokens: Vec<&str> = segment.split_whitespace().collect();
        let Some(i) = tokens.iter().position(|tok| cmd_name(tok) == "git") else {
            continue;
        };
        let mut j = i + 1;
        // 全局选项 -C <路径> / -c <k=v>（可重复）
        while j < tokens.len() && (tokens[j] == "-C" || tokens[j] == "-c") {
            j += 2;
        }
        let Some(sub) = tokens.get(j) else {
            continue;
        };
        if *sub != "checkout" && *sub != "restore" {
            continue;
        }
        j += 1;
        let mut staged_only = false;
        let mut worktree = false;
        let mut create = false;
        let mut after_double_dash = false;
        let mut operands: Vec<&str> = Vec::new();
        while j < tokens.len() {
            let tok = tokens[j];
            if !after_double_dash && tok == "--" {
                after_double_dash = true;
            } else if !after_double_dash && tok.starts_with('-') {
                if tok == "--staged" || tok == "-S" {
                    staged_only = true;
                }
                if tok == "--worktree" || tok == "-W" {
                    worktree = true;
                }
                if tok == "-b" || tok == "-B" || tok == "--orphan" {
                    create = true;
                }
                if GIT_VALUE_OPTS.contains(&tok) {
                    j += 1; // 选项的值不是路径
                }
            } else {
                operands.push(unquote(tok));
            }
            j += 1;
        }
        if create || (*sub == "restore" && staged_only && !worktree) {
            continue;
        }
        let paths: &[&str] = if after_double_dash {
            &operands
        } else {
            &operands[..operands.len().min(1)]
        };
        if paths
            .iter()
            .any(|p| matches!(*p, "." | "./*" | "*" | ":/" | ":"))
        {
            return Some(excerpt(segment));
        }
    }
    None
}

/// 预编译 red 规则表（进程内一次）。此前每次 [`scan_red`] 都重编译全部
/// 规则——`classify_command` 是自动档每条命令的必经点（提命令 + 执行前
/// 复核两处），热路径上的重复编译纯属浪费。
static RED_COMPILED: LazyLock<Vec<(&'static str, Regex, bool)>> = LazyLock::new(|| {
    RED_RULES
        .iter()
        .map(|(kind, pattern, flags, at_command)| {
            // JS 标志位 → Rust 内联标志（/i = 忽略大小写、/s = dot 匹配换行）。
            let mut prefix = String::new();
            if flags.contains('i') {
                prefix.push_str("(?i)");
            }
            if flags.contains('s') {
                prefix.push_str("(?s)");
            }
            let re = Regex::new(&format!("{prefix}{pattern}"))
                .expect("red 规则正则必须可编译（编译期常量）");
            (*kind, re, *at_command)
        })
        .collect()
});

/// 走 token 判定（非正则）的 red 规则名——[`scan_red`] 先判它们。
const TOKEN_RED_RULES: &[&str] = &[
    "delete-root",
    "windows-delete-root",
    "find-mass-delete",
    "git-discard-all",
];

/// 各 token 规则的判定函数，顺序与 [`TOKEN_RED_RULES`] 一致。
const TOKEN_RULE_FNS: [fn(&str) -> Option<String>; 4] = [
    match_rm_protected_target,
    match_windows_delete_root,
    match_find_mass_delete,
    match_git_discard_all,
];

/// 扫 red 规则（返回命中的规则名与片段）。三种匹配面各扫各的：
///  * token 判定与「只在命令位置验」的规则要看**嵌套命令行**（引号里的命令串）；
///  * 整行正则的词边界本来就穿得透引号，直接扫原文。
fn scan_red(cmd: &str) -> Option<(String, String)> {
    // token 判定在前——它们不是正则。
    let lines = command_lines(cmd);
    for (kind, rule) in TOKEN_RED_RULES.iter().zip(TOKEN_RULE_FNS) {
        if let Some(excerpt) = lines.iter().find_map(|line| rule(line)) {
            return Some(((*kind).to_string(), excerpt));
        }
    }
    let starts = command_starts(cmd);
    for (kind, re, at_command) in RED_COMPILED.iter() {
        let found = if *at_command {
            starts.iter().find_map(|start| re.find(start))
        } else {
            re.find(cmd)
        };
        if let Some(m) = found {
            return Some((
                (*kind).to_string(),
                m.as_str().trim().chars().take(80).collect(),
            ));
        }
    }
    None
}

// ---------------------------------------------------------------------------
// 逃逸形态（管道 / 重定向 / 命令替换 / 解释器 / 提权）
// ---------------------------------------------------------------------------

/// shell 元字符（出现即降级）：命令连接、重定向、命令替换、子 shell。
const ESCAPE_CHARS: &[char] = &[';', '&', '|', '>', '<', '`', '(', ')'];

/// 解释器 / 提权 / 任务包装类命令（首个 token 命中即降级——它们能把任意
/// 命令塞进来，白名单判定对它们没有意义）。
const ESCAPE_COMMANDS: &[&str] = &[
    // shell 解释器
    "sh", "bash", "zsh", "ksh", "dash", "csh", "tcsh", "fish", "ash", "busybox",
    // 包装 / 提权 / 任务
    "env", "xargs", "nohup", "setsid", "timeout", "watch", "nice", "ionice", "stdbuf", "sudo", "su",
    "doas", "eval", "exec", "source", "command", "builtin", "trap",
    // 脚本解释器（可执行任意代码）
    "perl", "python", "python3", "ruby", "node", "php", "awk", "sed", "make", "cargo", "go", "java",
    "dotnet", "deno", "bun", "lua", "tclsh", "expect",
];

/// 判定是否含逃逸形态（返回命中原因）。
fn scan_escape(cmd: &str) -> Option<String> {
    if let Some(c) = cmd.chars().find(|c| ESCAPE_CHARS.contains(c)) {
        return Some(format!("shell metacharacter {c:?}"));
    }
    if cmd.contains("$(") {
        return Some("command substitution $(...)".to_string());
    }
    if cmd.contains('\n') || cmd.contains('\r') {
        return Some("multi-line command".to_string());
    }
    // 首 token 是解释器 / 提权命令。
    let first = cmd.split_whitespace().next().unwrap_or("");
    let base = first.rsplit('/').next().unwrap_or(first);
    if ESCAPE_COMMANDS.contains(&base) {
        return Some(format!("interpreter/privileged command {base:?}"));
    }
    None
}

// ---------------------------------------------------------------------------
// 只读白名单与写操作类别
// ---------------------------------------------------------------------------

/// 单条命令的规格：只读子命令白名单（`None` = 整体只读）+ 写操作类别。
struct CommandSpec {
    /// 只读子命令白名单（`Some` 时：不在名单里的子命令按写操作处置）。
    read_only_subcommands: Option<&'static [&'static str]>,
    /// 写操作类别（`None` = 该命令不写盘）。
    write_category: Option<AiWriteCategory>,
}

/// 整体只读的命令（首段命中即只读）。
const READ_ONLY_COMMANDS: &[&str] = &[
    "ls",
    "cat",
    "df",
    "du",
    "ps",
    "grep",
    "find",
    "head",
    "tail",
    "wc",
    "stat",
    "free",
    "uptime",
    "id",
    "whoami",
    "uname",
    "which",
    "journalctl",
    "date",
    "hostname",
    "who",
    "groups",
    "file",
    "sort",
    "uniq",
    "cut",
    "diff",
    "cmp",
    "md5sum",
    "sha256sum",
    "tree",
    "basename",
    "dirname",
    "realpath",
    "readlink",
    "pwd",
    "echo",
    "printf",
    "column",
    "tr",
    "nl",
    "paste",
    "join",
    "expr",
    "seq",
    "tty",
    "stty",
    "locale",
    "getconf",
    "nproc",
    "lscpu",
    "lsblk",
    "mount",
    "vmstat",
    "iostat",
    "mpstat",
    "sar",
    "last",
    "w",
    "whereis",
    "type",
];

/// 带子命令语义 / 写操作类别的命令表。
fn command_spec(base: &str) -> Option<CommandSpec> {
    let spec = match base {
        // systemctl：status/show/list-* 只读；其余是服务写操作。
        "systemctl" => CommandSpec {
            read_only_subcommands: Some(&[
                "status",
                "show",
                "is-active",
                "is-enabled",
                "is-failed",
                "list-units",
                "list-unit-files",
                "list-timers",
                "list-sockets",
                "cat",
                "get-default",
            ]),
            write_category: Some(AiWriteCategory::Service),
        },
        // git：只读子命令 vs 写子命令。
        "git" => CommandSpec {
            read_only_subcommands: Some(&[
                "status",
                "log",
                "diff",
                "show",
                "blame",
                "ls-files",
                "shortlog",
                "describe",
                "rev-parse",
                "cat-file",
                "reflog",
                // ★ **不含 config**：`git config` 是**写命令**（写 ~/.gitconfig，
                //   或 `--file <路径>` 写任意文件）——当只读 = 自动档绕过写类别门。
            ]),
            write_category: Some(AiWriteCategory::Git),
        },
        // 包管理：查询子命令只读，安装/卸载是写操作。
        "apt" | "apt-get" | "apt-cache" | "dnf" | "yum" | "apk" | "pacman" | "brew" | "npm"
        | "pnpm" | "yarn" | "pip" | "pip3" | "gem" | "composer" => CommandSpec {
            read_only_subcommands: Some(&["list", "show", "policy", "search", "info", "outdated"]),
            write_category: Some(AiWriteCategory::Package),
        },
        // 文件写操作。
        "rm" | "rmdir" | "mv" | "cp" | "mkdir" | "touch" | "chmod" | "chown" | "ln" | "tee"
        | "truncate" | "shred" | "install" | "tar" | "unzip" | "zip" | "dd" | "mount"
        | "umount" | "chattr" => CommandSpec {
            read_only_subcommands: None,
            write_category: Some(AiWriteCategory::File),
        },
        // 服务控制。
        "service" | "rc-service" | "launchctl" | "pm2" | "supervisorctl" => CommandSpec {
            read_only_subcommands: None,
            write_category: Some(AiWriteCategory::Service),
        },
        _ => return None,
    };
    Some(spec)
}

/// 只读白名单里**带例外**的命令：命中「会写盘 / 改系统状态」的参数或形态
/// 就**不是只读**（降级为写类别，走主机授权门）。
///
/// ★ 判据是**能写**不是「看起来无害」：命令本身只读、但参数能写盘/改状态的
/// 形态必须逐个覆盖（2026-11-04 独立审查实测：`git config --file X a b`、
/// `git diff --output=X`、`sort -oX`、`find … -fprint0 X`、`find … -fls X`、
/// `date -s @…`、`hostname 新名` 全都真会写/改——之前都被当成只读 → 自动档
/// 直接执行，绕过 write_categories 门）。
///
/// 附着写法（`-oFILE`）与长选项（`--output=FILE`）都要覆盖。
fn read_only_exception(base: &str, args: &[&str]) -> Option<(AiWriteCategory, String)> {
    match base {
        // find：-delete/-exec 会删/跑；-fprint*/-fls 会写文件。
        "find" => args
            .iter()
            .find(|a| {
                matches!(
                    **a,
                    "-delete"
                        | "-exec"
                        | "-execdir"
                        | "-ok"
                        | "-okdir"
                        | "-fprint"
                        | "-fprint0"
                        | "-fprintf"
                        | "-fls"
                )
            })
            .map(|a| (AiWriteCategory::File, format!("find {a} writes"))),
        // sort / uniq：-o 与 --output 都写文件（-oFILE 是附着写法）。
        "sort" | "uniq" => args
            .iter()
            .find(|a| a.starts_with("--output") || (a.starts_with("-o") && a.len() > 2))
            .map(|a| (AiWriteCategory::File, format!("{base} {a} writes a file"))),
        // git：--output=<file> 把输出写进文件。
        "git" => args
            .iter()
            .find(|a| a.starts_with("--output"))
            .map(|a| (AiWriteCategory::File, format!("git {a} writes a file"))),
        // journalctl：--vacuum* / --rotate 会删日志。
        "journalctl" => args
            .iter()
            .find(|a| a.starts_with("--vacuum") || **a == "--rotate")
            .map(|a| {
                (
                    AiWriteCategory::File,
                    format!("journalctl {a} deletes logs"),
                )
            }),
        // date：-s / --set 改系统时钟。
        "date" => args
            .iter()
            .find(|a| **a == "-s" || a.starts_with("--set"))
            .map(|a| {
                (
                    AiWriteCategory::Service,
                    format!("date {a} changes the system clock"),
                )
            }),
        // hostname：带位置参数 = 改主机名（无参只读）。
        "hostname" => args.iter().find(|a| !a.starts_with('-')).map(|a| {
            (
                AiWriteCategory::Service,
                format!("hostname {a} changes the system hostname"),
            )
        }),
        _ => None,
    }
}

/// 命令分级（**自动档的放行判断入口**）。
///
/// 顺序：**red 先判**（逃逸形态里也可能有 red——`echo x; rm -rf /` 必须拒，
/// 不能因为「有 `;`」就降级放行），再判逃逸，最后只读/写/未知。
pub fn classify_command(cmd: &str) -> AiCommandVerdict {
    let trimmed = cmd.trim();
    if trimmed.is_empty() {
        return AiCommandVerdict::new(AiCommandClass::Unknown, "empty command");
    }
    // 1) red：不可逆/灾难面 → 直接拒绝。
    if let Some((kind, excerpt)) = scan_red(trimmed) {
        return AiCommandVerdict::new(
            AiCommandClass::Red,
            format!("red rule {kind} matched: {excerpt}"),
        );
    }
    // 2) 逃逸形态 → 降级确认。
    if let Some(reason) = scan_escape(trimmed) {
        return AiCommandVerdict::new(AiCommandClass::Escape, reason);
    }
    // 3) 只读 / 写 / 未知。
    let mut tokens = trimmed.split_whitespace();
    let first = tokens.next().unwrap_or("");
    let base = first.rsplit('/').next().unwrap_or(first);
    let args: Vec<&str> = tokens.collect();
    if let Some(spec) = command_spec(base) {
        if let Some(sub_ro) = spec.read_only_subcommands {
            let sub = args.first().copied().unwrap_or("");
            // 「只读子命令 + 不会写盘的参数」→ 只读；否则按写操作处置。
            // 例外命中的按**例外自己的类别**算（`git diff --output=X` 是写文件，
            // 不是写 git 仓库）。
            if let Some((cat, reason)) = read_only_exception(base, &args) {
                return AiCommandVerdict::new(AiCommandClass::Write(cat), reason);
            }
            if sub_ro.contains(&sub) {
                return AiCommandVerdict::new(
                    AiCommandClass::ReadOnly,
                    format!("read-only subcommand {base} {sub}"),
                );
            }
            // 不在只读子命令名单里 → 按写操作处置（无类别 = 未识别）。
            return match spec.write_category {
                Some(cat) => AiCommandVerdict::new(
                    AiCommandClass::Write(cat),
                    format!("write command {base} ({cat:?})"),
                ),
                None => AiCommandVerdict::new(
                    AiCommandClass::Unknown,
                    format!("unrecognized subcommand {base} {sub}"),
                ),
            };
        }
        if let Some((cat, reason)) = read_only_exception(base, &args) {
            return AiCommandVerdict::new(AiCommandClass::Write(cat), reason);
        }
        return match spec.write_category {
            Some(cat) => AiCommandVerdict::new(
                AiCommandClass::Write(cat),
                format!("write command {base} ({cat:?})"),
            ),
            None => AiCommandVerdict::new(
                AiCommandClass::Unknown,
                format!("unrecognized command {base}"),
            ),
        };
    }
    if READ_ONLY_COMMANDS.contains(&base) {
        if let Some((cat, reason)) = read_only_exception(base, &args) {
            return AiCommandVerdict::new(AiCommandClass::Write(cat), reason);
        }
        return AiCommandVerdict::new(
            AiCommandClass::ReadOnly,
            format!("read-only command {base}"),
        );
    }
    AiCommandVerdict::new(
        AiCommandClass::Unknown,
        format!("unrecognized command {base}"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_only_commands_are_auto_executable() {
        for cmd in [
            "ls -la /var/log",
            "df -h /",
            "cat /etc/hostname",
            "ps aux",
            "grep -r pattern /etc",
            "uptime",
            "systemctl status nginx",
            "journalctl -n 50",
            "git status",
            "git log --oneline",
        ] {
            let v = classify_command(cmd);
            assert_eq!(
                v.class,
                AiCommandClass::ReadOnly,
                "只读命令应放行: {cmd} ({:?})",
                v.class
            );
        }
    }

    #[test]
    fn red_commands_are_rejected_outright() {
        for cmd in [
            "rm -rf /",
            "rm -rf /*",
            "rm -r -f /var",
            "dd if=/dev/zero of=/dev/sda",
            "mkfs.ext4 /dev/sdb1",
            ":(){ :|:& };:",
            "kill -9 1",
            "chmod -R 777 /",
            "chown -R root /",
            "git push --force origin main",
            "git reset --hard HEAD~1",
            "DROP TABLE users;",
            "shred /dev/sda",
            "echo x > /dev/sda",
        ] {
            let v = classify_command(cmd);
            assert_eq!(
                v.class,
                AiCommandClass::Red,
                "red 命令必须直接拒: {cmd}（实际 {:?}）",
                v.class
            );
        }
    }

    /// 2026-12-07 补口：目标无法静态钉死的递归删除——变量 / 命令替换打头、
    /// 用户主目录、`..` 归一后落到系统目录、brace 落在系统目录、选项后置、
    /// xargs 喂目标——都不放行（与前端 danger.test.ts 同一批用例）。
    #[test]
    fn rm_targets_that_cannot_be_pinned_down_stay_red() {
        for cmd in [
            "rm /etc -rf",
            "rm -f /var -r",
            "rm -rf $TARGET",
            "rm -rf \"$TARGET\"",
            "rm -rf \"$DIR/cache\"",
            "rm -rf $(pwd)",
            "rm -rf /home/alice",
            "rm -rf /Users/alice",
            "rm -rf ~alice",
            "rm -rf /etc/.",
            "rm -rf /tmp/../etc",
            "rm -rf ./../..",
            "rm -rf /etc/{ssh,ssl}",
            "echo /etc | sudo xargs rm -rf",
        ] {
            let v = classify_command(cmd);
            assert_eq!(
                v.class,
                AiCommandClass::Red,
                "目标无法钉死的递归删除必须拒: {cmd}（实际 {:?}）",
                v.class
            );
        }
        // 字面量（单引号包死）与普通目录不拦。
        assert_ne!(
            classify_command("rm -rf '$TARGET'").class,
            AiCommandClass::Red
        );
        assert_ne!(
            classify_command("rm /tmp/build -rf").class,
            AiCommandClass::Red
        );
    }

    /// find 删除起点判定（2026-12-07 补口）：省略起点 = 当前目录（GNU find
    /// 缺省）；多起点任一受保护即拦；`-name '*'` 不构成选择性。
    #[test]
    fn find_mass_delete_covers_all_start_points() {
        for cmd in [
            "find -delete",
            "find -type f -delete",
            "find -L -delete",
            "find /tmp /etc -delete",
            "find / -name '*' -delete",
        ] {
            let v = classify_command(cmd);
            assert_eq!(
                v.class,
                AiCommandClass::Red,
                "find 整体删除必须拦: {cmd}（实际 {:?}）",
                v.class
            );
        }
        assert_ne!(
            classify_command("find / -name '*.tmp' -delete").class,
            AiCommandClass::Red
        );
        assert_ne!(
            classify_command("find /tmp -delete").class,
            AiCommandClass::Red
        );
    }

    #[test]
    fn escape_forms_are_downgraded_not_executed() {
        for cmd in [
            "cat /etc/passwd > /tmp/x",
            "ls | grep root",
            "echo $(whoami)",
            "sh -c 'rm -rf /tmp/x'",
            "bash -c ls",
            "sudo ls /root",
            "env FOO=1 ls",
            "xargs rm",
            "python3 -c 'print(1)'",
            "cat a && cat b",
        ] {
            let v = classify_command(cmd);
            assert_eq!(
                v.class,
                AiCommandClass::Escape,
                "逃逸形态必须降级: {cmd}（实际 {:?}）",
                v.class
            );
        }
    }

    #[test]
    fn write_commands_carry_their_category() {
        assert_eq!(
            classify_command("apt install nginx").class,
            AiCommandClass::Write(AiWriteCategory::Package)
        );
        assert_eq!(
            classify_command("systemctl restart nginx").class,
            AiCommandClass::Write(AiWriteCategory::Service)
        );
        assert_eq!(
            classify_command("rm /tmp/x").class,
            AiCommandClass::Write(AiWriteCategory::File)
        );
        assert_eq!(
            classify_command("git commit -m x").class,
            AiCommandClass::Write(AiWriteCategory::Git)
        );
    }

    #[test]
    fn read_only_exceptions_fall_back_to_write() {
        // find -delete / -exec 会写 → 不是只读。
        assert_ne!(
            classify_command("find /tmp -name '*.log' -delete").class,
            AiCommandClass::ReadOnly
        );
        assert_ne!(
            classify_command("find /tmp -name '*.log' -exec rm {} ;").class,
            AiCommandClass::ReadOnly
        );
        // journalctl --vacuum 会删日志。
        assert_ne!(
            classify_command("journalctl --vacuum-time=7d").class,
            AiCommandClass::ReadOnly
        );
        // systemctl 非只读子命令 → 服务写操作。
        assert_eq!(
            classify_command("systemctl restart nginx").class,
            AiCommandClass::Write(AiWriteCategory::Service)
        );
    }

    #[test]
    fn unknown_commands_are_downgraded() {
        assert_eq!(
            classify_command("frobnicate --all").class,
            AiCommandClass::Unknown
        );
        assert_eq!(classify_command("").class, AiCommandClass::Unknown);
    }

    #[test]
    fn red_wins_over_escape() {
        // 有 `;`（逃逸形态）但内容是 red → 必须拒，不能降级放行。
        assert_eq!(
            classify_command("echo hi; rm -rf /").class,
            AiCommandClass::Red
        );
    }

    #[test]
    fn path_prefixed_commands_are_classified_by_base_name() {
        assert_eq!(
            classify_command("/usr/bin/ls -la").class,
            AiCommandClass::ReadOnly
        );
        assert_eq!(classify_command("/bin/rm -rf /").class, AiCommandClass::Red);
    }

    /// **跨语言钉死（行为面）**：共享用例表 `frontend/ai/dangerCases.json`
    /// ——前端用 `danger.ts` 的 `classify()` 断言 jsLevel、Rust 用
    /// `classify_command` 断言 rustClass，**同一批命令两边必须同结论**。
    ///
    /// 为什么不用「比对源码文本」：文本比对测不出**正则引擎的语义差异**
    /// （JS 的 `\b`/`\w` 恒为 ASCII，Rust 的 regex crate 默认 Unicode）——
    /// 正是那种差异让 `cat ürm -rf /` 前端判红、后端判只读 → 自动档会直接
    /// 执行前端标红的命令（2026-11-04 独立审查实测）。
    #[test]
    fn shared_danger_cases_match_frontend_classification() {
        let raw = include_str!("../../../frontend/ai/dangerCases.json");
        let doc: serde_json::Value = serde_json::from_str(raw).expect("用例表是合法 JSON");
        let cases = doc["cases"].as_array().expect("cases 是数组");
        assert!(!cases.is_empty(), "用例表不能为空");
        for c in cases {
            let cmd = c["cmd"].as_str().expect("cmd 是字符串");
            let want = c["rustClass"].as_str().expect("rustClass 是字符串");
            let js_level = c["jsLevel"].as_str().expect("jsLevel 是字符串");
            let got = classify_command(cmd);
            let got_class = match &got.class {
                AiCommandClass::ReadOnly => "readonly".to_string(),
                AiCommandClass::Escape => "escape".to_string(),
                AiCommandClass::Red => "red".to_string(),
                AiCommandClass::Unknown => "unknown".to_string(),
                AiCommandClass::Write(cat) => format!("write:{}", cat.as_str()),
            };
            assert_eq!(
                got_class, want,
                "命令 {cmd:?} 的 Rust 判定与用例表不符（前端判 {js_level}）"
            );
            // **危险方向的红**：前端判红 → 后端必须也判红（否则自动档会执行
            // 前端标红的命令）。
            if js_level == "red" {
                assert_eq!(
                    got.class,
                    AiCommandClass::Red,
                    "命令 {cmd:?} 前端判红、后端没判红 —— 两侧语义必须一致"
                );
            }
        }
    }

    /// red 规则表与前端 danger.ts 的**规则名**双向覆盖（新增规则漏一边会红）。
    #[test]
    fn red_rules_match_frontend_table() {
        let ts = include_str!("../../../frontend/ai/danger.ts");
        for (kind, _pattern, _flags, _at_command) in RED_RULES {
            assert!(
                ts.contains(&format!("kind: \"{kind}\"")),
                "前端 danger.ts 缺少 red 规则 {kind}（Rust 侧有）"
            );
        }
        // 反向：前端 red 档的每个 kind 都得在 Rust 侧有对应条目
        // （token 判定的三条不是正则，单列）。
        for kind in [
            "delete-root",
            "windows-delete-root",
            "find-mass-delete",
            "git-discard-all",
            "disk-write",
            "fork-bomb",
            "kill9-init",
            "perm-open-recursive-root",
            "owner-change-root",
            "force-push",
            "hard-reset",
            "git-clean-force",
            "git-stash-drop",
            "sql-drop",
            "data-wipe",
            "device-redirect",
            "disk-erase",
            "service-stop",
            "ssh-service-stop",
            "sshd-kill",
            "firewall-wipe",
            "network-down",
            "host-crash",
            "crontab-remove",
            "docker-volume-destroy",
            "k8s-mass-delete",
            "iac-destroy",
            "storage-destroy",
            "system-file-clobber",
            "windows-disk-wipe",
            "macos-disk-wipe",
            "windows-host-crash",
            "windows-data-destroy",
        ] {
            let in_rust =
                RED_RULES.iter().any(|(k, _, _, _)| *k == kind) || TOKEN_RED_RULES.contains(&kind);
            assert!(in_rust, "Rust 侧缺少 red 规则 {kind}");
        }
    }
}
