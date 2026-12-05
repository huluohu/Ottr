//! 主机清单 CSV 导出（BL-206：导出函数归 vault crate——实体 join 与序列化
//! 是数据层职责，随 Hosts/HostGroups 同库可独立单测；desktop 命令面只保留
//! 路径解析（下载目录缺省）与落盘，见 desktop vault.rs `export_hosts_csv`）。
//!
//! 口径（RFC4180）：分隔符 `,`、行尾 `\n`；含逗号/引号/换行的字段整体加引号、
//! 内部引号翻倍；无引号需求的字段原样。表头固定八列。

use std::collections::HashMap;

use crate::entities::{HostGroups, Hosts};
use crate::{Result, Vault};

/// 主机清单 CSV（RFC4180：含逗号/引号/换行的字段加引号、引号翻倍）。
/// 分组列按 group_id join 分组名（悬空/无分组 = 空串）。
/// 11 列含 protocol/monitor_enabled/is_production：CSV 往返此前丢这三项
/// （FTP/FTPS 主机导出再导入会静默变回 SSH、监控开关/生产标记归 false）。
/// 导入器对旧 8 列表头仍兼容（缺省值同旧语义）。
pub fn hosts_csv(vault: &Vault) -> Result<String> {
    let groups: HashMap<i64, String> = HostGroups::list(vault)?
        .into_iter()
        .map(|g| (g.id, g.name))
        .collect();
    let mut out = String::from(
        "name,username,address,port,group,tags,encoding,notes,protocol,monitor_enabled,is_production\n",
    );
    for h in Hosts::list(vault)? {
        let group = h
            .group_id
            .and_then(|id| groups.get(&id))
            .map(String::as_str)
            .unwrap_or("");
        let row: Vec<String> = vec![
            h.name.clone(),
            h.username.clone().unwrap_or_default(),
            h.address.clone(),
            h.port.to_string(),
            group.to_string(),
            h.tags.join("|"),
            h.encoding_override.clone().unwrap_or_default(),
            h.notes.clone().unwrap_or_default(),
            h.protocol.as_str().to_string(),
            h.monitor_enabled.to_string(),
            h.is_production.to_string(),
        ];
        let cells: Vec<String> = row.iter().map(|c| csv_field(c)).collect();
        out.push_str(&cells.join(","));
        out.push('\n');
    }
    Ok(out)
}

/// 单字段转义：危险字符（`,` `"` CR LF）任一出现即整体加引号、内部引号翻倍。
/// 先过 [`neutralize_formula`]（表格公式中和）。
fn csv_field(v: &str) -> String {
    let v = neutralize_formula(v);
    let v = v.as_str();
    if v.contains(',') || v.contains('"') || v.contains('\n') || v.contains('\r') {
        format!("\"{}\"", v.replace('"', "\"\""))
    } else {
        v.to_string()
    }
}

/// 表格公式中和（2026-12-04 全项目审计，CWE-1236）：name/username/address/
/// group/tags/notes 都是自由文本，首个非空白字符是 `= + - @` 时，Excel /
/// Numbers / WPS 打开导出的 CSV 会把它当公式算（`=HYPERLINK(...)`、`+cmd|…`）。
/// 导出侧前置一个 `'`（表格软件显示为文本）；导入侧
/// [`unneutralize_formula`] 对称剥回，CSV 往返不失真。
pub fn neutralize_formula(v: &str) -> String {
    let head = v.trim_start_matches([' ', '\t', '\r', '\n']);
    let is_formula = |c: char| matches!(c, '=' | '+' | '-' | '@');
    let formula_like = head.chars().next().is_some_and(is_formula);
    // 本来就带 `'` 的公式样值（`'=x`）再垫一层：导入只剥一层，往返才能原样
    // 回来；表格软件显示时吃掉最前面那个 `'`，正好露出原值。
    let already_guarded = head.starts_with('\'') && {
        let rest = head[1..].trim_start_matches([' ', '\t', '\r', '\n']);
        rest.chars()
            .next()
            .is_some_and(|c| c == '\'' || is_formula(c))
    };
    if formula_like || already_guarded {
        format!("'{v}")
    } else {
        v.to_string()
    }
}

/// [`neutralize_formula`] 的逆：`'` 后面（允许空白）紧跟 `' = + - @` 才剥掉
/// **一个** `'`——其余以 `'` 开头的值原样保留（它本来就是用户数据）。
pub fn unneutralize_formula(v: &str) -> String {
    let Some(rest) = v.strip_prefix('\'') else {
        return v.to_string();
    };
    let head = rest.trim_start_matches([' ', '\t', '\r', '\n']);
    match head.chars().next() {
        Some('\'' | '=' | '+' | '-' | '@') => rest.to_string(),
        _ => v.to_string(),
    }
}

// --- 多格式导出（2026-10-16 用户需求：导出对齐导入四类型）-------------------
// Tabby JSON / Xshell 会话目录 / OpenSSH config 三格式与对应导入器解析面对表，
// 与 CSV 同一口径：**只出元数据，不出凭据**（秘密不出库）。

use crate::entities::HostProtocol;

/// SSH 域主机过滤：Tabby/Xshell/OpenSSH 三格式是 SSH 生态，FTP/FTPS 不进
/// （对应导入器同样只收 SSH）。
fn ssh_hosts(vault: &Vault) -> Result<Vec<crate::entities::Host>> {
    Ok(Hosts::list(vault)?
        .into_iter()
        .filter(|h| h.protocol == HostProtocol::Ssh)
        .collect())
}

/// Tabby 配置 JSON（`{"profiles":[…]}`）。字段与 `importers::tabby` 解析面对表：
/// name / type("ssh") / host / port / user（可空省略）；serde_json 端到端转义。
pub fn tabby_json(vault: &Vault) -> Result<String> {
    #[derive(serde::Serialize)]
    struct Profile<'a> {
        name: &'a str,
        #[serde(rename = "type")]
        kind: &'static str,
        host: &'a str,
        port: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        user: Option<&'a str>,
    }
    #[derive(serde::Serialize)]
    struct Doc<'a> {
        profiles: Vec<Profile<'a>>,
    }
    let hosts = ssh_hosts(vault)?;
    let profiles = hosts
        .iter()
        .map(|h| Profile {
            name: h.name.as_str(),
            kind: "ssh",
            host: h.address.as_str(),
            port: h.port,
            user: h.username.as_deref(),
        })
        .collect::<Vec<_>>();
    let doc = Doc { profiles };
    Ok(serde_json::to_string_pretty(&doc)?)
}

/// OpenSSH config 文本：每主机一个 Host 块（HostName/User/Port）。别名 = 主机
/// 名（OpenSSH pattern 不容空白，空白替换为 `-`）；分组/标签以注释行保留上下文。
///
/// 字段转义（2026-11-01 安全审计 P1-2）：OpenSSH config 是**行指令**文本，
/// 裸换行会让字段值越出本行、变成任意新指令（如 `ProxyCommand`）——恶意主机
/// 清单（CSV 多行字段）经导入落库、用户导出并合并进 `~/.ssh/config` 即被持久
/// 执行。入口已拒控制字符（entities::Hosts::validate），此处再兜一层存量脏
/// 数据：控制字符一律替换为空格，绝不产出第二行。
pub fn ssh_config_text(vault: &Vault) -> Result<String> {
    let groups: HashMap<i64, String> = HostGroups::list(vault)?
        .into_iter()
        .map(|g| (g.id, g.name))
        .collect();
    let mut out = String::from("# Exported from Ottr — OpenSSH compatible host entries\n");
    for h in ssh_hosts(vault)? {
        // 别名同样要净化：Host 行的 pattern 位置容不得换行（否则下一行成指令）。
        let alias = config_value(&h.name).replace([' ', '\t'], "-");
        let group = h
            .group_id
            .and_then(|id| groups.get(&id))
            .map(String::as_str)
            .unwrap_or("");
        out.push_str(&format!(
            "\n# {}\nHost {alias}\n  HostName {}\n",
            config_value(group),
            config_value(&h.address)
        ));
        if let Some(user) = h.username.as_deref().filter(|u| !u.is_empty()) {
            out.push_str(&format!("  User {}\n", config_value(user)));
        }
        out.push_str(&format!("  Port {}\n", h.port));
    }
    Ok(out)
}

/// OpenSSH config 字段值净化：控制字符（\r\n\t 等）→ 空格。
///
/// 只处理控制字符（其余原样保留：OpenSSH config 的值允许大部分非 ASCII 与
/// 空格语义之外的字符，粗暴白名单会破坏 IPv6 地址/中文主机名等合法值）。
fn config_value(raw: &str) -> String {
    raw.chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect()
}

/// Xshell 会话条目（每主机一个 .xsh）：返回 `(文件名, 内容)`；键面与
/// `importers::xshell` 解析面对表（description/host/port/username 跨 section
/// 大小写不敏感）。INI 是 Windows 血统：CRLF 行尾，UTF-8 BOM 由落盘方统一加。
/// 文件名 sanitize：Windows 文件名保留字符与首尾空白替换为 `_`，防落盘失败。
pub fn xshell_sessions(vault: &Vault) -> Result<Vec<(String, String)>> {
    fn safe_name(name: &str) -> String {
        let cleaned: String = name
            .chars()
            .map(|c| match c {
                '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
                _ => c,
            })
            .collect();
        let trimmed = cleaned.trim();
        if trimmed.is_empty() {
            "_".to_string()
        } else {
            trimmed.to_string()
        }
    }
    let mut out = Vec::new();
    for h in ssh_hosts(vault)? {
        let name = safe_name(&h.name);
        let content = format!(
            "[{}]\r\ndescription={}\r\nhost={}\r\nport={}\r\nprotocol=SSH\r\nusername={}\r\n",
            name,
            h.name,
            h.address,
            h.port,
            h.username.as_deref().unwrap_or_default(),
        );
        out.push((format!("{name}.xsh"), content));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    /// 转义纯函数直测面（集成测试经 `hosts_csv` 间接覆盖行级转义）。
    #[test]
    fn csv_field_quotes_only_when_needed() {
        assert_eq!(super::csv_field("plain"), "plain");
        assert_eq!(super::csv_field("a,b"), "\"a,b\"");
        assert_eq!(super::csv_field("he said \"hi\""), "\"he said \"\"hi\"\"\"");
        assert_eq!(super::csv_field("line\nbreak"), "\"line\nbreak\"");
        assert_eq!(super::csv_field("carriage\rreturn"), "\"carriage\rreturn\"");
    }

    /// 表格公式中和（CWE-1236）：`= + - @` 开头（含前置空白/制表 evasion）
    /// 前置 `'`；其余不动；导入侧对称剥回，往返不失真。
    #[test]
    fn formula_like_cells_are_neutralized_and_round_trip() {
        for raw in [
            "=HYPERLINK(\"http://x\")",
            "+8613800000000 是运维电话",
            "-dev",
            "@admin",
            "  =1+1",
            "\t=cmd",
        ] {
            let out = super::neutralize_formula(raw);
            assert!(out.starts_with('\''), "{raw:?} → {out:?}");
            assert_eq!(super::unneutralize_formula(&out), raw, "round trip {raw:?}");
        }
        for plain in ["plain", "web-01", "10.0.0.1", "", "a,b", "'ops"] {
            assert_eq!(super::neutralize_formula(plain), plain);
            assert_eq!(super::unneutralize_formula(plain), plain);
        }
        // 本来就以 `'` + 公式符开头的值：导出再垫一层、导入只剥一层——**本工具
        // 导出的文件**往返原样。只有手工写的外来 CSV 里这种值才会在导入时少
        // 一个 `'`（无从区分「导出加的」和「本来就有的」，可接受的已知边界）。
        for raw in ["'=x", "''=x", "  '-dev"] {
            let once = super::neutralize_formula(raw);
            assert_eq!(
                super::unneutralize_formula(&once),
                raw,
                "round trip {raw:?}"
            );
        }
        assert_eq!(super::neutralize_formula("'=x"), "''=x");
        assert_eq!(super::unneutralize_formula("'=x"), "=x");
        // 非公式符开头的值剥回时不动
        assert_eq!(super::unneutralize_formula("'ops"), "'ops");
    }
}
