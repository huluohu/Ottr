//! A12（Task 14）：三端原生交互 Rust 侧——macOS 原生菜单、三端托盘、关窗到托盘。
//!
//! 结构（spec §13「菜单结构三端一致、呈现方式各异」）：
//!   * 菜单树 = [`menu_tree`]/[`tray_tree`] **纯数据**（无运行时即可单测，钉住
//!     结构/键位/双语标签）；`build_menu` 只是把数据走成 muda 菜单——构建面薄到
//!     不需要运行时测试；
//!   * 键位与前端 `frontend/shortcuts/registry.ts` 互为镜像（TS 侧 MIRRORED 测试 +
//!     本侧 `menu_tree_accelerators_match_frontend_registry` 双向锁定，改动键位
//!     必须两侧同步）；
//!   * 动作分派 = [`dispatch_of`] 纯分类：前端动作（ActionId 同字面量）经
//!     `ottr://menu-action` 事件转发给前端 handleAction（一处 action 多入口），
//!     退出/缩放/托盘专属动作 Rust 侧就地处理；
//!   * 关窗到托盘：`ui.close_to_tray`（vault settings，明文面；0 = 关，未设置 =
//!     开）。简报裁定三端统一「关窗到托盘 + 托盘退出」，不按 mac 关窗即退惯例。
//!
//! 语言：菜单文案随 vault settings `ui.language`（前端 setLang 后发
//! `ottr://ui-language`，本模块监听重建 app 菜单与托盘菜单）。未设置 → En
//! （与前端系统检测的中立侧一致）。
//!
//! KDE 全局菜单适配（dbusmenu，spec §13 标注「可选」）：Phase 1 跳过，Linux 与
//! Windows 共用自绘标题栏 + 汉堡菜单（前端 TitleBar），原生菜单仅 macOS 构建。

use tauri::menu::{AboutMetadata, CheckMenuItem, MenuBuilder, MenuEvent, MenuItem, SubmenuBuilder};
#[cfg_attr(target_os = "windows", allow(unused_imports))]
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Listener, Manager, Runtime, Wry};

use crate::AppState;
use crate::vault::VaultState;

/// 菜单动作事件（载荷 = ActionId 字符串；前端 App.tsx 监听并分派 handleAction）。
pub const MENU_ACTION_EVENT: &str = "ottr://menu-action";
/// 前端语言切换通知（载荷为空，语义 = 「用 vault settings 现值重建菜单」）。
pub const UI_LANG_EVENT: &str = "ottr://ui-language";
const SHORTCUTS_CHANGED_EVENT: &str = "ottr://shortcuts-changed";
/// 托盘 id（重建菜单文案时按 id 取回 TrayIcon）。
pub const TRAY_ID: &str = "ottr-tray";
/// 关窗到托盘开关（vault settings 键；0 = 关）。
pub const CLOSE_TO_TRAY_KEY: &str = "ui.close_to_tray";
/// 前端 `i18n.LANG_SETTING_KEY` 的 Rust 镜像（同键同源）。
const LANG_SETTING_KEY: &str = "ui.language";

/// 托盘图标（2026-10-10 用户裁定：黑长条剪影无识别性 → 改彩色应用徽章
/// 32×32 圆角水獭，三端一致；模板位图 tray.png 保留在 icons/ 备查）。
const TRAY_ICON_BYTES: &[u8] = include_bytes!("../icons/32x32.png");

// ---------------------------------------------------------------------------
// 菜单语言
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Lang {
    /// 简体中文（zh-CN）。
    Zh,
    /// 繁體中文（zh-Hant，港澳台通用；2026-10-18 完整三语）。
    ZhTw,
    /// 文言（lzh，浅近文言；2026-10-31 用户需求。繁体字形，菜单文案以
    /// 浅近古语措辞）。
    Lzh,
    /// 日本語（ja；2026-11-01 随 README 六语配图新增）。
    Ja,
    /// 한국어（ko；2026-11-01）。
    Ko,
    /// Español（es；2026-11-01）。
    Es,
    /// Italiano（it；2026-11-01）。
    It,
    En,
}

/// vault settings `ui.language` → 菜单语言。未设置/非法值 → En（中立侧）。
pub fn lang_from_vault(vault: &ottr_vault::Vault) -> Lang {
    match ottr_vault::Settings::get_str(vault, LANG_SETTING_KEY)
        .ok()
        .flatten()
        .as_deref()
    {
        Some("zh-CN") => Lang::Zh,
        Some("zh-Hant") => Lang::ZhTw,
        Some("lzh") => Lang::Lzh,
        Some("ja") => Lang::Ja,
        Some("ko") => Lang::Ko,
        Some("es") => Lang::Es,
        Some("it") => Lang::It,
        _ => Lang::En,
    }
}

/// 当前菜单语言：vault settings 现读。vault 未就绪（Task 16.5：init 已移出
/// setup 主线程，菜单初始构建时 `VaultState` 尚未 manage）按 En 兜底——
/// vault-ready 后 `on_vault_ready` 会按 settings 真值重建纠偏，旧值最多存活到
/// 初始化完成。
fn menu_lang<R: Runtime>(app: &AppHandle<R>) -> Lang {
    app.try_state::<VaultState>()
        .map(|v| lang_from_vault(&v.0))
        .unwrap_or(Lang::En)
}

/// 快捷键改键（2026-10-21 改键设置）：从 vault settings 读覆盖表（动作 id →
/// 加速串）。读取失败/坏条目 → 逐条跳过（错误恢复：覆盖只是增强面，任何
/// 异常都回落默认键位，绝不让改键数据打断菜单）。menu_lang 的 try_state
/// 同款兜底：vault 未就绪 → 空表（默认键位），vault-ready 重建时纠偏。
/// mac 专属：原生 app 菜单只在 mac 构建（win/linux 汉堡菜单走前端
/// shortcutLabel，覆盖天然生效）。
#[cfg(target_os = "macos")]
fn shortcut_overrides<R: Runtime>(app: &AppHandle<R>) -> std::collections::HashMap<String, String> {
    let mut out = std::collections::HashMap::new();
    if let Some(vault) = app.try_state::<VaultState>() {
        let raw = ottr_vault::Settings::get(&vault.0, ottr_vault::SETTING_SHORTCUT_OVERRIDES)
            .unwrap_or(None);
        if let Some(obj) = raw.as_ref().and_then(|v| v.as_object()) {
            for (id, accel) in obj {
                if let Some(a) = accel.as_str() {
                    out.insert(id.clone(), a.to_string());
                }
            }
        }
    }
    out
}

/// 把覆盖表写进菜单树（只改镜像动作的 accelerator；未知 id / 空串跳过——
/// 错误恢复：坏条目回落默认键位）。就地修改。mac 专属（同上）。
#[cfg(target_os = "macos")]
fn apply_accel_overrides(
    tree: &mut [MenuNode],
    overrides: &std::collections::HashMap<String, String>,
) {
    for node in tree.iter_mut() {
        match node {
            MenuNode::Item {
                id, accelerator, ..
            } => {
                if let Some(accel) = overrides.get(*id)
                    && !accel.trim().is_empty()
                {
                    // MenuNode 持 &'static str：覆盖串 Box::leak 成 'static。
                    // 刻意的小泄漏（几十字节/次）——重建只发生在启动/改键/语言
                    // 切换这类稀有事件，量级有界。
                    *accelerator = Some(accel.clone().leak());
                }
            }
            MenuNode::Sub { items, .. } => apply_accel_overrides(items, overrides),
            _ => {}
        }
    }
}

/// 菜单文案表（新增四语 ja/ko/es/it；2026-11-01）：键 → 日/韩/西/意。
/// 键集与 `text_core` 的词条一一对应；表外键回落英文（`text_core` 的 else
/// 分支）。新增语言不改动既有三分支结构——机械扩展优于改写。
const TEXT_NEW_LANGS: &[(&str, &str, &str, &str, &str)] = &[
    ("settings", "設定…", "설정…", "Ajustes…", "Impostazioni…"),
    ("file", "ファイル", "파일", "Archivo", "File"),
    (
        "new_group",
        "新しいグループ",
        "새 그룹",
        "Nuevo grupo",
        "Nuovo gruppo",
    ),
    (
        "new_host",
        "新しいホスト",
        "새 호스트",
        "Nuevo host",
        "Nuovo host",
    ),
    (
        "import_host",
        "ホストをインポート…",
        "호스트 가져오기…",
        "Importar hosts…",
        "Importa host…",
    ),
    (
        "split_right",
        "右に分割",
        "오른쪽으로 분할",
        "Dividir a la derecha",
        "Dividi a destra",
    ),
    (
        "split_down",
        "下に分割",
        "아래로 분할",
        "Dividir hacia abajo",
        "Dividi in basso",
    ),
    (
        "toggle_sidebar",
        "ホストパネルの表示切替",
        "호스트 패널 전환",
        "Alternar panel de hosts",
        "Mostra/nascondi pannello host",
    ),
    ("edit", "編集", "편집", "Editar", "Modifica"),
    ("view", "表示", "보기", "Ver", "Vedi"),
    ("zoom_in", "拡大", "확대", "Acercar", "Ingrandisci"),
    ("zoom_out", "縮小", "축소", "Alejar", "Riduci"),
    (
        "zoom_reset",
        "実際のサイズ",
        "실제 크기",
        "Tamaño real",
        "Dimensione reale",
    ),
    ("window", "ウインドウ", "창", "Ventana", "Finestra"),
    ("help", "ヘルプ", "도움말", "Ayuda", "Aiuto"),
    (
        "palette",
        "コマンドパレット…",
        "명령 팔레트…",
        "Paleta de comandos…",
        "Palette dei comandi…",
    ),
    (
        "help_github",
        "プロジェクトのページ",
        "프로젝트 홈페이지",
        "Página del proyecto",
        "Sito del progetto",
    ),
    (
        "tray_show",
        "メインウインドウを表示",
        "기본 창 표시",
        "Mostrar ventana principal",
        "Mostra finestra principale",
    ),
    (
        "tray_disconnect_all",
        "すべて切断",
        "모두 연결 해제",
        "Desconectar todo",
        "Disconnetti tutto",
    ),
    ("theme", "テーマ", "테마", "Tema", "Tema"),
    ("theme_light", "浅瀬", "여울", "Bajíos", "Bassi fondali"),
    (
        "theme_dark",
        "深水",
        "깊은 물",
        "Agua profunda",
        "Acque profonde",
    ),
    ("theme_system", "システム", "시스템", "Sistema", "Sistema"),
    ("theme_oled", "深淵", "심연", "Abismo", "Abisso"),
    (
        "theme_amethyst",
        "生命の川",
        "야광 강",
        "Río biótico",
        "Fiume bioluminescente",
    ),
    ("theme_verdant", "河畔", "강변", "Ribera", "Riva verde"),
    (
        "theme_glass",
        "雨の硝子",
        "빗물 유리",
        "Vidrio de lluvia",
        "Vetro di pioggia",
    ),
    ("tools", "ツール", "도구", "Herramientas", "Strumenti"),
    ("theme_sepia", "砂州", "모래톱", "Arenal", "Barra di sabbia"),
    (
        "theme_forest",
        "松波",
        "소나무 물결",
        "Olas de pino",
        "Onde di pini",
    ),
    (
        "theme_ember",
        "川灯",
        "강변 등불",
        "Faroles del río",
        "Lanterne di fiume",
    ),
    (
        "tool_notify_center",
        "通知センター",
        "알림 센터",
        "Centro de notificaciones",
        "Centro notifiche",
    ),
    (
        "tool_credentials",
        "資格情報",
        "자격 증명",
        "Credenciales",
        "Credenziali",
    ),
    (
        "tool_alerts",
        "アラートルール",
        "알림 규칙",
        "Reglas de alerta",
        "Regole di avviso",
    ),
    (
        "tool_forwards",
        "ポートフォワーディング",
        "포트 포워딩",
        "Redirecciones de puertos",
        "Port forwarding",
    ),
    (
        "tool_jump_chains",
        "ジャンプチェーン",
        "점프 체인",
        "Cadenas de salto",
        "Catene di salto",
    ),
    ("tool_overview", "概要", "개요", "Resumen", "Panoramica"),
    (
        "tool_batch",
        "一括実行",
        "일괄 실행",
        "Ejecución por lotes",
        "Esecuzione per lotti",
    ),
    (
        "tool_cron",
        "定期タスク",
        "예약 작업",
        "Tareas programadas",
        "Attività pianificate",
    ),
    (
        "export_host",
        "ホストをエクスポート…",
        "호스트 내보내기…",
        "Exportar hosts…",
        "Esporta host…",
    ),
    (
        "tool_export_hosts",
        "ホストをエクスポート…",
        "호스트 내보내기…",
        "Exportar hosts…",
        "Esporta host…",
    ),
    (
        "update_check",
        "更新を確認…",
        "업데이트 확인…",
        "Buscar actualizaciones…",
        "Controlla aggiornamenti…",
    ),
    (
        "tray_quit",
        "Ottr を終了",
        "Ottr 종료",
        "Salir de Ottr",
        "Esci da Ottr",
    ),
    ("app", "Ottr", "Ottr", "Ottr", "Ottr"),
];

/// 取新增四语文案；非新增语种或表外键 → None（调用方回落英文）。
fn text_new(lang: Lang, key: &str) -> Option<&'static str> {
    let row = TEXT_NEW_LANGS.iter().find(|(k, ..)| *k == key)?;
    Some(match lang {
        Lang::Ja => row.1,
        Lang::Ko => row.2,
        Lang::Es => row.3,
        Lang::It => row.4,
        _ => return None,
    })
}

/// 菜单文案取用入口：新增四语走表，其余走 `text_core`（zh/zh-Hant/lzh/en）。
fn text(lang: Lang, key: &str) -> &'static str {
    if let Some(s) = text_new(lang, key) {
        return s;
    }
    text_core(lang, key)
}

/// 菜单文案表（zh/en；PredefinedMenuItem 的系统项文案由系统自动本地化，不进表）。
// if_same_then_else 豁免：三分支机械统一（zh/hant/en 各一臂），部分词条简繁
// 同形（向右分屏类）触发同体告警——为保「每个词条三臂齐整、新增语言机械扩展」
// 的结构不变性，豁免优于逐条去重（去重后词条升臂/降臂会漂）。
#[allow(clippy::if_same_then_else)]
fn text_core(lang: Lang, key: &str) -> &'static str {
    let zh = lang == Lang::Zh;
    let hant = matches!(lang, Lang::ZhTw);
    let lzh = matches!(lang, Lang::Lzh);
    match key {
        "app" => "Ottr",
        "settings" => {
            if zh {
                "设置…"
            } else if hant {
                "設定…"
            } else if lzh {
                "設…"
            } else {
                "Settings…"
            }
        }
        "file" => {
            if zh {
                "文件"
            } else if hant {
                "檔案"
            } else if lzh {
                "檔案"
            } else {
                "File"
            }
        }
        "new_group" => {
            if zh {
                "新建分组"
            } else if hant {
                "新建分組"
            } else if lzh {
                "創一類"
            } else {
                "New Group"
            }
        }
        "new_host" => {
            if zh {
                "新建主机"
            } else if hant {
                "新建主機"
            } else if lzh {
                "增一機"
            } else {
                "New Host"
            }
        }
        "import_host" => {
            if zh {
                "导入主机…"
            } else if hant {
                "匯入主機…"
            } else if lzh {
                "輯"
            } else {
                "Import Hosts…"
            }
        }
        "split_right" => {
            if zh {
                "向右分屏"
            } else if hant {
                "向右分屏"
            } else if lzh {
                "複是席"
            } else {
                "Split Right"
            }
        }
        "split_down" => {
            if zh {
                "向下分屏"
            } else if hant {
                "向下分屏"
            } else if lzh {
                "易名"
            } else {
                "Split Down"
            }
        }
        // 2026-10-18 入口审计：⌘\ 折叠主机面板此前 mac 菜单缺席（仅快捷键 +
        // ⌘K），视图菜单补可见入口。
        "toggle_sidebar" => {
            if zh {
                "折叠/展开主机面板"
            } else if hant {
                "折疊/展開主機面板"
            } else if lzh {
                "闔是席"
            } else {
                "Toggle Host Panel"
            }
        }
        "edit" => {
            if zh {
                "编辑"
            } else if hant {
                "編輯"
            } else if lzh {
                "闔窗"
            } else {
                "Edit"
            }
        }
        "view" => {
            if zh {
                "视图"
            } else if hant {
                "視圖"
            } else if lzh {
                "納機"
            } else {
                "View"
            }
        }
        "zoom_in" => {
            if zh {
                "放大"
            } else if hant {
                "放大"
            } else if lzh {
                "出機"
            } else {
                "Zoom In"
            }
        }
        "zoom_out" => {
            if zh {
                "缩小"
            } else if hant {
                "縮小"
            } else if lzh {
                "去"
            } else {
                "Zoom Out"
            }
        }
        "zoom_reset" => {
            if zh {
                "实际大小"
            } else if hant {
                "實際大小"
            } else if lzh {
                "觀"
            } else {
                "Actual Size"
            }
        }
        "window" => {
            if zh {
                "窗口"
            } else if hant {
                "窗口"
            } else if lzh {
                "全屏"
            } else {
                "Window"
            }
        }
        "help" => {
            if zh {
                "帮助"
            } else if hant {
                "幫助"
            } else if lzh {
                "佐"
            } else {
                "Help"
            }
        }
        "palette" => {
            if zh {
                "命令面板…"
            } else if hant {
                "命令面板…"
            } else if lzh {
                "書"
            } else {
                "Command Palette…"
            }
        }
        "help_github" => {
            if zh {
                "项目主页"
            } else if hant {
                "項目主頁"
            } else if lzh {
                "新版"
            } else {
                "Project Homepage"
            }
        }
        "tray_show" => {
            if zh {
                "显示主窗口"
            } else if hant {
                "顯示主窗口"
            } else if lzh {
                "自敘"
            } else {
                "Show Main Window"
            }
        }
        "tray_disconnect_all" => {
            if zh {
                "断开全部连接"
            } else if hant {
                "斷開全部連接"
            } else if lzh {
                "察新…"
            } else {
                "Disconnect All"
            }
        }
        "theme" => {
            if zh {
                "主题"
            } else if hant {
                "主題"
            } else if lzh {
                "斂"
            } else {
                "Theme"
            }
        }
        "theme_light" => {
            if zh {
                "浅滩"
            } else if hant {
                "淺灘"
            } else if lzh {
                "張"
            } else {
                "Shallows"
            }
        }
        "theme_dark" => {
            if zh {
                "深河"
            } else if hant {
                "深河"
            } else if lzh {
                "居前"
            } else {
                "Deep Water"
            }
        }
        "theme_system" => {
            if zh {
                "跟随系统"
            } else if hant {
                "跟隨系統"
            } else if lzh {
                "匿"
            } else {
                "System"
            }
        }
        "theme_oled" => {
            if zh {
                "深渊"
            } else if hant {
                "深淵"
            } else if lzh {
                "匿諸他"
            } else {
                "Abyss"
            }
        }
        "theme_amethyst" => {
            if zh {
                "夜光河"
            } else if hant {
                "夜光河"
            } else if lzh {
                "悉陳"
            } else {
                "Bio River"
            }
        }
        "theme_verdant" => {
            if zh {
                "溪岸"
            } else if hant {
                "溪岸"
            } else if lzh {
                "役"
            } else {
                "Riverside"
            }
        }
        "theme_glass" => {
            if zh {
                "雨窗"
            } else if hant {
                "雨窗"
            } else if lzh {
                "削"
            } else {
                "Rain Glass"
            }
        }
        "tools" => {
            if zh {
                "工具"
            } else if hant {
                "工具"
            } else if lzh {
                "謄"
            } else {
                "Tools"
            }
        }
        "theme_sepia" => {
            if zh {
                "沙洲"
            } else if hant {
                "沙洲"
            } else if lzh {
                "黏"
            } else {
                "Sandbar"
            }
        }
        "theme_forest" => {
            if zh {
                "松涛"
            } else if hant {
                "松濤"
            } else if lzh {
                "悉擇"
            } else {
                "Pine Waves"
            }
        }
        "theme_ember" => {
            if zh {
                "河灯"
            } else if hant {
                "河燈"
            } else if lzh {
                "復行"
            } else {
                "River Lanterns"
            }
        }
        "tool_notify_center" => {
            if zh {
                "通知中心"
            } else if hant {
                "通知中心"
            } else if lzh {
                "悔"
            } else {
                "Notification Center"
            }
        }
        "tool_credentials" => {
            if zh {
                "凭据"
            } else if hant {
                "憑證"
            } else if lzh {
                "易色"
            } else {
                "Credentials"
            }
        }
        "tool_alerts" => {
            if zh {
                "告警规则"
            } else if hant {
                "告警規則"
            } else if lzh {
                "易語"
            } else {
                "Alert Rules"
            }
        }
        "tool_forwards" => {
            if zh {
                "端口转发"
            } else if hant {
                "端口轉發"
            } else if lzh {
                "即刻上鎖"
            } else {
                "Port Forwards"
            }
        }
        "tool_jump_chains" => {
            if zh {
                "跳板链"
            } else if hant {
                "跳板鏈"
            } else if lzh {
                "本機終端"
            } else {
                "Jump Chains"
            }
        }
        "tool_overview" => {
            if zh {
                "总览"
            } else if hant {
                "總覽"
            } else if lzh {
                "右分屏"
            } else {
                "Overview"
            }
        }
        "tool_batch" => {
            if zh {
                "批量执行"
            } else if hant {
                "批量執行"
            } else if lzh {
                "下分屏"
            } else {
                "Batch Exec"
            }
        }
        "tool_cron" => {
            if zh {
                "定时任务"
            } else if hant {
                "定時任務"
            } else if lzh {
                "令牌"
            } else {
                "Scheduled Tasks"
            }
        }
        "export_host" => {
            if zh {
                "导出主机…"
            } else {
                "Export Hosts…"
            }
        }
        "tool_export_hosts" => {
            if zh {
                "导出主机…"
            } else if hant {
                "匯出主機…"
            } else if lzh {
                "啟終端"
            } else {
                "Export Hosts…"
            }
        }
        "update_check" => {
            if zh {
                "检查更新…"
            } else if hant {
                "檢查更新…"
            } else if lzh {
                "檔"
            } else {
                "Check for Updates…"
            }
        }
        "tray_quit" => {
            if zh {
                "退出 Ottr"
            } else if hant {
                "退出 Ottr"
            } else if lzh {
                "諸程"
            } else {
                "Quit Ottr"
            }
        }
        _ => "",
    }
}

// ---------------------------------------------------------------------------
// 菜单树（纯数据；单测钉住结构与键位）
// ---------------------------------------------------------------------------

/// muda 预定义项（系统行为 + 系统文案；mac 上 AppKit 自动本地化）。
#[allow(dead_code)] // 同 menu_tree：win/linux 构建仅测试消费
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Predef {
    About,
    Services,
    Hide,
    HideOthers,
    Quit,
    CloseWindow,
    Undo,
    Redo,
    Cut,
    Copy,
    Paste,
    SelectAll,
    Minimize,
    Zoom,
    Fullscreen,
    BringAllToFront,
}

#[derive(Clone, Debug)]
pub enum MenuNode {
    /// 带动作的普通项。id = 前端 ActionId 或 Rust 专属动作（view.zoom* / tray.*）。
    Item {
        id: &'static str,
        label: &'static str,
        accelerator: Option<&'static str>,
    },
    /// 勾选项（主题七选）：构建为 CheckMenuItem；勾选状态由 [`ThemeMenuState`]
    /// 持有并经 `menu_set_theme` 命令驱动（前端 mode 单一来源）。
    Check {
        id: &'static str,
        label: &'static str,
    },
    Predef(Predef),
    Sep,
    Sub {
        label: &'static str,
        items: Vec<MenuNode>,
    },
}

/// 主题十态 id（与前端 THEME_IDS 同序同值；快切菜单/设置网格/原生菜单三处共用）。
/// 2026-10-18 家族续编：+沙洲(sepia)/松涛(forest)/河灯(ember)。
/// 「跟随系统」首位（2026-10-14 用户反馈）：与设置网格/侧栏快切菜单一致——
/// 系统推荐的缺省档排第一，具体主题跟在后。
pub const THEME_IDS: [&str; 10] = [
    "system", "light", "verdant", "sepia", "dark", "oled", "ember", "forest", "amethyst", "glass",
];

/// 原生「工具」菜单项 key（与前端 TopbarMenu 工具下拉同源，runToolAction 消费）。
/// 2026-10-14 设置类收敛：mcp（单一家 = 设置页 MCP 分区）与 sync（单一家 =
/// 设置页同步分区）退役——工具菜单不得出现设置概念项（前端 toolsRegistry.ts
/// 同批删除，13 → 11 项）。2026-10-16：overview 迁「视图」菜单首项（主区视图
/// 归位，用户裁定）——**键保留在本表**（分派校验按 id 前缀不按所在菜单），
/// 仅不再渲染进工具子菜单（镜像测试按 OVERVIEW_VIEW_MENU 标记排除）。
pub const TOOL_KEYS: [&str; 10] = [
    "cron",
    "alerts",
    "notify-center",
    "forwards",
    "jump-chains",
    "credentials",
    "overview",
    "batch",
    "import-hosts",
    "export-hosts",
];

/// 已迁出工具菜单、改挂「视图」菜单首项的 key（2026-10-16）：镜像测试与
/// 工具子菜单构建按此排除，分派校验仍认它。
pub const OVERVIEW_IN_VIEW: &str = "overview";

/// 已迁出工具菜单、改挂「文件」菜单的 key（2026-10-19 用户裁定：导入/导出
/// 主机是文件操作）。同 OVERVIEW_IN_VIEW 口径：键保留在 TOOL_KEYS（分派校验
/// 按前缀），镜像测试与工具子菜单构建按此排除。
pub const IMPORT_EXPORT_IN_FILE: [&str; 2] = ["import-hosts", "export-hosts"];

/// 主题子菜单 Check 节点（THEME_IDS 循环生成；id/label 泄漏换取 'static——
/// 重建仅发生在语言切换，频次极低，同托盘状态行先例）。
fn theme_check_items(lang: Lang) -> Vec<MenuNode> {
    THEME_IDS
        .iter()
        .map(|id| {
            let key = format!("theme_{id}");
            MenuNode::Check {
                id: Box::leak(format!("theme.set.{id}").into_boxed_str()),
                label: text(lang, &key),
            }
        })
        .collect()
}

/// 应用菜单树（HIG：应用/文件/编辑/视图/窗口/帮助）。
/// 带键位的条目与前端 registry 镜像（见模块文档）。
/// allow(dead_code)：win/linux 构建不装原生菜单（自绘标题栏承担），仅测试消费。
#[allow(dead_code)]
pub fn menu_tree(lang: Lang) -> Vec<MenuNode> {
    vec![
        MenuNode::Sub {
            label: text(lang, "app"),
            items: vec![
                MenuNode::Predef(Predef::About),
                MenuNode::Item {
                    id: "update.check",
                    label: text(lang, "update_check"),
                    accelerator: None,
                },
                MenuNode::Sep,
                MenuNode::Item {
                    id: "settings.open",
                    label: text(lang, "settings"),
                    accelerator: Some("CmdOrCtrl+,"),
                },
                MenuNode::Sep,
                MenuNode::Predef(Predef::Services),
                MenuNode::Predef(Predef::Hide),
                MenuNode::Predef(Predef::HideOthers),
                MenuNode::Sep,
                MenuNode::Predef(Predef::Quit),
            ],
        },
        MenuNode::Sub {
            label: text(lang, "file"),
            items: vec![
                MenuNode::Item {
                    id: "hosts.new",
                    label: text(lang, "new_host"),
                    accelerator: Some("CmdOrCtrl+N"),
                },
                MenuNode::Item {
                    id: "hosts.new_group",
                    label: text(lang, "new_group"),
                    accelerator: None,
                },
                MenuNode::Item {
                    id: "hosts.import",
                    label: text(lang, "import_host"),
                    accelerator: None,
                },
                MenuNode::Item {
                    // 2026-10-19 用户裁定：导入/导出归文件菜单（自工具菜单迁入；
                    // id 走 tool.export-hosts——分派校验按 TOOL_KEYS 前缀仍认）。
                    id: "tool.export-hosts",
                    label: text(lang, "export_host"),
                    accelerator: None,
                },
                MenuNode::Sep,
                MenuNode::Predef(Predef::CloseWindow),
            ],
        },
        MenuNode::Sub {
            label: text(lang, "edit"),
            // 标准剪辑菜单：mac 文本输入框的复制/粘贴必经（WebView 原生不带的兜底）。
            items: vec![
                MenuNode::Predef(Predef::Undo),
                MenuNode::Predef(Predef::Redo),
                MenuNode::Sep,
                MenuNode::Predef(Predef::Cut),
                MenuNode::Predef(Predef::Copy),
                MenuNode::Predef(Predef::Paste),
                MenuNode::Predef(Predef::SelectAll),
            ],
        },
        MenuNode::Sub {
            label: text(lang, "view"),
            // 总览（2026-10-16 用户裁定迁出工具菜单）：主区视图归「视图」
            // 菜单首项——id 仍是 tool.overview，分派走同一条前端直派链。
            items: vec![
                MenuNode::Item {
                    id: "tool.overview",
                    label: text(lang, "tool_overview"),
                    accelerator: None,
                },
                MenuNode::Sep,
                MenuNode::Item {
                    id: "session.splitRight",
                    label: text(lang, "split_right"),
                    accelerator: Some("CmdOrCtrl+D"),
                },
                MenuNode::Item {
                    id: "session.splitDown",
                    label: text(lang, "split_down"),
                    accelerator: Some("CmdOrCtrl+Shift+D"),
                },
                MenuNode::Sep,
                // 主题七选子菜单（2026-10-08 菜单栏启用批次）：与顶栏快切/
                // 设置网格同源同词；勾选态经 menu_set_theme 跟随前端 mode。
                // 「跟随系统」首位（2026-10-14 用户反馈，与 THEME_IDS 同序）；
                // 2026-10-16 水域家族更名 + 光量降序（浅滩→溪岸→深河→深渊→
                // 夜光河→雨窗），action id 不变。
                MenuNode::Sub {
                    label: text(lang, "theme"),
                    // 2026-10-18 注册表单源化：Check 节点由 THEME_IDS 循环生成
                    //（手写清单曾漏插新主题；leak 先例 = 托盘状态行，重建频次极低）。
                    items: theme_check_items(lang),
                },
                MenuNode::Sep,
                MenuNode::Item {
                    id: "view.zoom_in",
                    label: text(lang, "zoom_in"),
                    accelerator: Some("CmdOrCtrl+="),
                },
                MenuNode::Item {
                    id: "view.zoom_out",
                    label: text(lang, "zoom_out"),
                    accelerator: Some("CmdOrCtrl+-"),
                },
                MenuNode::Item {
                    id: "view.zoom_reset",
                    label: text(lang, "zoom_reset"),
                    accelerator: Some("CmdOrCtrl+0"),
                },
                MenuNode::Sep,
                MenuNode::Item {
                    id: "hosts.panelToggle",
                    label: text(lang, "toggle_sidebar"),
                    accelerator: Some("CmdOrCtrl+\\"),
                },
                MenuNode::Sep,
                MenuNode::Predef(Predef::Fullscreen),
            ],
        },
        // 工具菜单（2026-10-08 菜单栏启用批次）：与前端工具清单同源
        // （id = tool.<key>，前端 runToolAction 单一分派）；macOS 惯例位于
        // 视图与窗口之间。2026-10-14 设置类收敛：mcp/sync 退役（单一家在
        // 设置页对应分区），工具菜单不再出现设置概念项。
        MenuNode::Sub {
            label: text(lang, "tools"),
            // 2026-10-10 安家表分组（面板/主机）；id 仍 = tool.<key>。
            items: vec![
                MenuNode::Item {
                    id: "tool.cron",
                    label: text(lang, "tool_cron"),
                    accelerator: None,
                },
                MenuNode::Item {
                    id: "tool.alerts",
                    label: text(lang, "tool_alerts"),
                    accelerator: None,
                },
                MenuNode::Item {
                    id: "tool.notify-center",
                    label: text(lang, "tool_notify_center"),
                    accelerator: None,
                },
                MenuNode::Item {
                    id: "tool.forwards",
                    label: text(lang, "tool_forwards"),
                    accelerator: None,
                },
                MenuNode::Item {
                    id: "tool.jump-chains",
                    label: text(lang, "tool_jump_chains"),
                    accelerator: None,
                },
                MenuNode::Sep,
                MenuNode::Item {
                    id: "tool.credentials",
                    label: text(lang, "tool_credentials"),
                    accelerator: None,
                },
                MenuNode::Item {
                    id: "tool.batch",
                    label: text(lang, "tool_batch"),
                    accelerator: None,
                },
            ],
        },
        MenuNode::Sub {
            label: text(lang, "window"),
            items: vec![
                MenuNode::Predef(Predef::Minimize),
                MenuNode::Predef(Predef::Zoom),
                MenuNode::Sep,
                MenuNode::Predef(Predef::BringAllToFront),
            ],
        },
        MenuNode::Sub {
            label: text(lang, "help"),
            // MVP 无帮助文档：命令面板（命令即文档，搜索即发现）+ GitHub 仓库
            // （浏览器打开，Issue 反馈入口）。
            items: vec![
                MenuNode::Item {
                    id: "palette.toggle",
                    label: text(lang, "palette"),
                    accelerator: Some("CmdOrCtrl+K"),
                },
                MenuNode::Sep,
                MenuNode::Item {
                    id: "help.github",
                    label: text(lang, "help_github"),
                    accelerator: None,
                },
            ],
        },
    ]
}

/// 托盘状态行会话计数（menu_set_tray_status 写入；托盘/语言重建时读取）。
#[derive(Default)]
pub struct TrayStatusState(pub std::sync::Mutex<u64>);

/// 托盘右键菜单树（三端一致；2026-10-10 产品级升级：禁用状态行 + 快捷组 +
/// 面板组 + 系统组 + 退出。状态行会话计数由 menu_set_tray_status 动态刷新，
/// 构建期取启动值（0）。
pub fn tray_tree(lang: Lang, session_count: u64) -> Vec<MenuNode> {
    let status = if session_count == 0 {
        match lang {
            Lang::Zh => "无活动会话".to_string(),
            Lang::ZhTw => "無活動工作階段".to_string(),
            Lang::Lzh => "無席在線".to_string(),
            Lang::Ja => "アクティブなセッションなし".to_string(),
            Lang::Ko => "활성 세션 없음".to_string(),
            Lang::Es => "Sin sesiones activas".to_string(),
            Lang::It => "Nessuna sessione attiva".to_string(),
            Lang::En => "No active sessions".to_string(),
        }
    } else {
        match lang {
            Lang::Zh => format!("{session_count} 个会话在线"),
            Lang::ZhTw => format!("{session_count} 個工作階段在線"),
            Lang::Lzh => format!("{session_count} 席在線"),
            Lang::Ja => format!("{session_count} 件のセッションがオンライン"),
            Lang::Ko => format!("활성 세션 {session_count}개"),
            Lang::Es => format!("{session_count} sesión(es) activa(s)"),
            Lang::It => format!("{session_count} sessione attive"),
            Lang::En => format!("{session_count} active session(s)"),
        }
    };
    vec![
        MenuNode::Item {
            id: "tray.status",
            // 动态串固定为 'static（MenuNode label 为 'static；托盘重建频次极低，
            // 每次泄漏 ~30B 可忽略——muda 动态菜单通行做法）。
            label: Box::leak(status.into_boxed_str()),
            accelerator: None,
        },
        MenuNode::Item {
            id: "tray.show",
            label: text(lang, "tray_show"),
            accelerator: None,
        },
        MenuNode::Sep,
        MenuNode::Item {
            id: "hosts.new",
            label: text(lang, "new_host"),
            accelerator: None,
        },
        MenuNode::Item {
            id: "palette.toggle",
            label: text(lang, "palette"),
            accelerator: None,
        },
        MenuNode::Sep,
        MenuNode::Item {
            id: "notify.center",
            label: text(lang, "tool_notify_center"),
            accelerator: None,
        },
        MenuNode::Item {
            id: "tray.disconnect_all",
            label: text(lang, "tray_disconnect_all"),
            accelerator: None,
        },
        MenuNode::Sep,
        MenuNode::Item {
            id: "update.check",
            label: text(lang, "update_check"),
            accelerator: None,
        },
        MenuNode::Item {
            id: "settings.open",
            label: text(lang, "settings"),
            accelerator: None,
        },
        MenuNode::Sep,
        MenuNode::Item {
            id: "tray.quit",
            label: text(lang, "tray_quit"),
            accelerator: None,
        },
    ]
}

/// Dock 右键菜单树：与托盘同源，去掉状态行（Dock 菜单为静态缓存，会话
/// 计数会陈旧；实时状态看托盘）。2026-10-10「Dock 右键没反应」的落地实现。
pub fn dock_tree(lang: Lang) -> Vec<MenuNode> {
    tray_tree(lang, 0)
        .into_iter()
        .filter(|n| {
            !matches!(
                n,
                MenuNode::Item {
                    id: "tray.status",
                    ..
                }
            )
        })
        .collect()
}

/// 菜单动作分类（纯函数，测试钉住「树里每个 Item id 都有分派」）。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Dispatch {
    /// 转发前端 handleAction（`ottr://menu-action` 载荷 = ActionId 字面量）。
    Frontend,
    /// 真退出（app.exit(0)；绕过关窗到托盘拦截）。
    Quit,
    ZoomIn,
    ZoomOut,
    ZoomReset,
    /// 托盘：显示主窗。
    TrayShow,
    /// 托盘：断开全部会话。
    TrayDisconnectAll,
    /// 帮助：浏览器打开 GitHub 仓库（Issue 反馈入口）。
    OpenGitHub,
}

pub fn dispatch_of(id: &str) -> Option<Dispatch> {
    // 主题七选（theme.set.<id>）与工具菜单（tool.<key>）：转前端统一分派
    // （App.tsx runToolAction / setMode；id 形状由 THEME_IDS/TOOL_KEYS 钉住）。
    if id
        .strip_prefix("theme.set.")
        .is_some_and(|t| THEME_IDS.contains(&t))
        || id
            .strip_prefix("tool.")
            .is_some_and(|k| TOOL_KEYS.contains(&k))
    {
        return Some(Dispatch::Frontend);
    }
    match id {
        "settings.open" | "hosts.new" | "hosts.new_group" | "hosts.import"
        | "session.splitRight" | "session.splitDown" | "palette.toggle" | "hosts.panelToggle" => {
            Some(Dispatch::Frontend)
        }
        "help.github" => Some(Dispatch::OpenGitHub),
        "update.check" | "tray.status" | "notify.center" => Some(Dispatch::Frontend),
        "app.quit" | "tray.quit" => Some(Dispatch::Quit),
        "view.zoom_in" => Some(Dispatch::ZoomIn),
        "view.zoom_out" => Some(Dispatch::ZoomOut),
        "view.zoom_reset" => Some(Dispatch::ZoomReset),
        "tray.show" => Some(Dispatch::TrayShow),
        "tray.disconnect_all" => Some(Dispatch::TrayDisconnectAll),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// 构建（薄：把 MenuNode 走成 muda 菜单；构建需 AppHandle，不做运行时单测）
// ---------------------------------------------------------------------------

#[allow(dead_code)] // 同 menu_tree：win/linux 构建仅测试消费
fn build_menu<R: Runtime>(
    app: &AppHandle<R>,
    tree: &[MenuNode],
) -> tauri::Result<tauri::menu::Menu<R>> {
    // 顶层平铺渲染（2026-11-27 修复）：托盘树顶层是平铺 Item/Sep——旧实现
    // 只认 Sub 包裹节点，平铺项被静默丢弃，Windows/Linux 托盘右键弹的一直
    // 是 0 项空菜单（用户报障「右键没有退出菜单」的根因；macOS 走 dock_menu
    // 原生旁路把这个 bug 掩盖了三轮修复）。主菜单树（menu_tree）顶层仍是
    // Sub 包裹，走 build_menu_with_checks。
    let mut mb = MenuBuilder::new(app);
    for node in tree {
        mb = match node {
            MenuNode::Sep => mb.separator(),
            MenuNode::Item {
                id,
                label,
                accelerator,
            } => mb.item(&MenuItem::with_id(app, *id, *label, true, *accelerator)?),
            MenuNode::Check { id, label } => mb.item(&CheckMenuItem::with_id(
                app,
                *id,
                *label,
                true,
                false,
                None::<&str>,
            )?),
            MenuNode::Predef(p) => add_predef_mb(mb, app, *p)?,
            MenuNode::Sub { label, items } => mb.item(&build_submenu(app, label, items)?),
        };
    }
    mb.build()
}

/// [`add_predef`] 的 MenuBuilder 版（托盘顶层平铺预定义项用；变体映射与
/// add_predef 一一对应——两处需同改，tauri 两类 builder 类型不同无法共用）。
#[allow(dead_code)] // 同 build_menu
fn add_predef_mb<'m, R: Runtime>(
    mb: MenuBuilder<'m, R, AppHandle<R>>,
    app: &AppHandle<R>,
    p: Predef,
) -> tauri::Result<MenuBuilder<'m, R, AppHandle<R>>> {
    Ok(match p {
        Predef::About => mb.about(Some(about_metadata(app))),
        Predef::Services => mb.services(),
        Predef::Hide => mb.hide(),
        Predef::HideOthers => mb.hide_others(),
        Predef::Quit => mb.quit(),
        Predef::CloseWindow => mb.close_window(),
        Predef::Undo => mb.undo(),
        Predef::Redo => mb.redo(),
        Predef::Cut => mb.cut(),
        Predef::Copy => mb.copy(),
        Predef::Paste => mb.paste(),
        Predef::SelectAll => mb.select_all(),
        Predef::Minimize => mb.minimize(),
        Predef::Zoom => mb.maximize(),
        Predef::Fullscreen => mb.fullscreen(),
        Predef::BringAllToFront => mb.bring_all_to_front(),
    })
}

/// 「关于」预定义项的元数据（add_predef / add_predef_mb 共用）。
fn about_metadata<R: Runtime>(app: &AppHandle<R>) -> AboutMetadata<'_> {
    AboutMetadata {
        name: Some(
            app.config()
                .product_name
                .clone()
                .unwrap_or_else(|| "Ottr".into()),
        ),
        version: Some(app.package_info().version.to_string()),
        authors: Some(vec!["@huluohu".into()]),
        website: Some(REPO_URL.into()),
        website_label: Some("github.com/huluohu/Ottr".into()),
        credits: Some(format!("By @huluohu\n{REPO_URL}")),
        ..Default::default()
    }
}

/// 构建菜单并收集全部 Check 项（主题勾选状态管理的注册面）。
/// 同 menu_tree：win/linux 构建不装原生菜单（调用点在 cfg(macos) 块内），
/// Linux 视角 dead_code——allow 不沿调用链传播，被调者须各自标注
/// （v0.1.0 后 clippy 门首跑真绿时实测暴露）。
#[allow(dead_code)]
fn build_menu_with_checks<R: Runtime>(
    app: &AppHandle<R>,
    tree: &[MenuNode],
) -> tauri::Result<(tauri::menu::Menu<R>, Vec<CheckMenuItem<R>>)> {
    let mut checks = Vec::new();
    let mut mb = MenuBuilder::new(app);
    for node in tree {
        if let MenuNode::Sub { label, items } = node {
            mb = mb.item(&build_submenu_collect(app, label, items, &mut checks)?);
        }
    }
    Ok((mb.build()?, checks))
}

/// 通知中心菜单项状态（未读数进文案：「通知中心 (3)」；0/None = 素文案）。
/// 与 [`ThemeMenuState`] 同模式：构建时登记、命令面驱动、重建重放。
#[derive(Default)]
pub struct NotifyMenuState {
    item: std::sync::Mutex<Option<tauri::menu::MenuItem<Wry>>>,
    unread: std::sync::Mutex<Option<u64>>,
}

#[allow(dead_code)] // 同 menu_tree
fn build_submenu<R: Runtime>(
    app: &AppHandle<R>,
    label: &str,
    items: &[MenuNode],
) -> tauri::Result<tauri::menu::Submenu<R>> {
    build_submenu_collect(app, label, items, &mut Vec::new())
}

/// [`build_submenu`] 的收集版：Check 项构建为 CheckMenuItem 并登记到 `checks`
/// （主题勾选状态注册面）；嵌套 Sub 递归（2026-10-08 主题子菜单起两层以上）。
fn build_submenu_collect<R: Runtime>(
    app: &AppHandle<R>,
    label: &str,
    items: &[MenuNode],
    checks: &mut Vec<CheckMenuItem<R>>,
) -> tauri::Result<tauri::menu::Submenu<R>> {
    let mut sb = SubmenuBuilder::new(app, label);
    for node in items {
        sb = match node {
            MenuNode::Sep => sb.separator(),
            MenuNode::Predef(p) => add_predef(sb, app, *p)?,
            MenuNode::Item {
                id,
                label,
                accelerator,
            } => sb.item(&MenuItem::with_id(app, *id, *label, true, *accelerator)?),
            MenuNode::Check { id, label } => {
                let item = CheckMenuItem::with_id(app, *id, *label, true, false, None::<&str>)?;
                checks.push(item.clone());
                sb.item(&item)
            }
            MenuNode::Sub { label, items } => {
                sb.item(&build_submenu_collect(app, label, items, checks)?)
            }
        };
    }
    sb.build()
}

#[allow(dead_code)] // 同 menu_tree
fn add_predef<'m, R: Runtime>(
    sb: SubmenuBuilder<'m, R, AppHandle<R>>,
    app: &AppHandle<R>,
    p: Predef,
) -> tauri::Result<SubmenuBuilder<'m, R, AppHandle<R>>> {
    Ok(match p {
        Predef::About => sb.about(Some(about_metadata(app))),
        Predef::Services => sb.services(),
        Predef::Hide => sb.hide(),
        Predef::HideOthers => sb.hide_others(),
        Predef::Quit => sb.quit(),
        Predef::CloseWindow => sb.close_window(),
        Predef::Undo => sb.undo(),
        Predef::Redo => sb.redo(),
        Predef::Cut => sb.cut(),
        Predef::Copy => sb.copy(),
        Predef::Paste => sb.paste(),
        Predef::SelectAll => sb.select_all(),
        Predef::Minimize => sb.minimize(),
        Predef::Zoom => sb.maximize(),
        Predef::Fullscreen => sb.fullscreen(),
        Predef::BringAllToFront => sb.bring_all_to_front(),
    })
}

// ---------------------------------------------------------------------------
// 分派（app 菜单全局 handler + 托盘专属 handler）
// ---------------------------------------------------------------------------

/// app 菜单全局事件：前端动作转发事件；退出/缩放就地处理。
/// 托盘 id（tray.*）不在此处理（托盘 builder 自带 handler，避免双派）。
fn on_app_menu_event<R: Runtime>(app: &AppHandle<R>, event: MenuEvent) {
    let id = event.id().as_ref();
    match dispatch_of(id) {
        Some(Dispatch::Frontend) => {
            // 主窗隐藏（收进托盘）时菜单动作弹的 UI 用户看不见——先把主窗
            // 带回前台再转发（2026-10-16 用户反馈：托盘/菜单动作只有显示
            // 主窗与退出有效，其余「没有触发效果」）。
            show_main_window(app);
            if let Err(e) = app.emit(MENU_ACTION_EVENT, id.to_string()) {
                eprintln!("[menu] emit {MENU_ACTION_EVENT} failed: {e}");
            }
        }
        Some(Dispatch::Quit) => app.exit(0),
        Some(Dispatch::ZoomIn) => apply_zoom(app, Some(ZOOM_STEP)),
        Some(Dispatch::ZoomOut) => apply_zoom(app, Some(1.0 / ZOOM_STEP)),
        Some(Dispatch::ZoomReset) => apply_zoom(app, None),
        Some(Dispatch::OpenGitHub) => open_repo_url(),
        _ => {}
    }
}

/// 仓库地址（帮助菜单入口 + 关于面板共用）。
const REPO_URL: &str = "https://github.com/huluohu/Ottr";

/// 浏览器打开仓库页（spawn 即返回，不等浏览器）。
/// macOS `open` / Linux `xdg-open` / Windows `cmd /C start`——三端写法同
/// remote_edit `open_in_editor`。
#[allow(dead_code)] // 同 menu_tree：win/linux 构建不装原生菜单，仅测试消费
fn open_repo_url() {
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = std::process::Command::new("open");
        c.arg(REPO_URL);
        c
    };
    #[cfg(target_os = "linux")]
    let mut cmd = {
        let mut c = std::process::Command::new("xdg-open");
        c.arg(REPO_URL);
        c
    };
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = std::process::Command::new("cmd");
        c.args(["/C", "start", ""]);
        c.arg(REPO_URL);
        c
    };
    if let Err(e) = cmd.spawn() {
        eprintln!("[menu] open repo url failed: {e}");
    }
}

/// webview 缩放（视图菜单）：delta=None 重置 1.0；步进 ×1.1 / ÷1.1，clamp [0.5,3]。
/// 当前倍率记在 managed [`ZoomState`]（set_zoom 是绝对值语义，无读回）。
/// pub(crate)：commands::view::view_zoom（Win/Linux 键盘/面板入口）与 mac 菜单
/// Dispatch::Zoom* 共用此实现，三端单一状态源。
#[derive(Default)]
pub struct ZoomState(std::sync::Mutex<f64>);

pub(crate) const ZOOM_STEP: f64 = 1.1;

pub(crate) fn apply_zoom<R: Runtime>(app: &AppHandle<R>, delta: Option<f64>) {
    let state = app.state::<ZoomState>();
    let mut current = state.0.lock().unwrap();
    *current = match delta {
        None => 1.0,
        Some(d) => (*current * d).clamp(0.5, 3.0),
    };
    if let Some(w) = app.get_webview_window("main")
        && let Err(e) = w.set_zoom(*current)
    {
        eprintln!("[menu] set_zoom({}) failed: {e}", *current);
    }
}

/// 托盘/Dock 菜单动作处理器：与 on_app_menu_event 同一匹配表
/// （显示主窗/退出为 Rust 专属动作，其余转前端 handleAction）。
/// 仅 macOS——Win/Linux 托盘右键走 muda 内建菜单（on_menu_event 分派）。
#[cfg(target_os = "macos")]
pub(crate) fn tray_menu_action(app: &AppHandle<Wry>) -> crate::dock_menu::DockAction {
    let handle = app.clone();
    std::sync::Arc::new(move |id| match dispatch_of(id) {
        Some(Dispatch::TrayShow) => show_main_window(&handle),
        Some(Dispatch::Quit) => handle.exit(0),
        // macOS 托盘/Dock 菜单的「断开全部连接」走这条 objc 路径（muda 的
        // setMenu 路径在本机 macOS 静默失效，见 dock_menu.rs）——此前落到
        // `_` 是死项，点击零效果；与 Windows/Linux 的 muda 分派共用同一
        // 实现核（终端 + 本地终端 + FTP 全收尾）。
        Some(Dispatch::TrayDisconnectAll) => {
            let state = handle.state::<AppState>();
            let n = crate::disconnect_all_core(&state);
            eprintln!("[tray] disconnect all: {n} session(s)");
        }
        Some(Dispatch::Frontend) => {
            // 同上：先唤回主窗再转发，避免「弹在隐藏窗口里 = 没效果」。
            show_main_window(&handle);
            if let Err(e) = handle.emit(MENU_ACTION_EVENT, id) {
                eprintln!("[tray] emit {MENU_ACTION_EVENT} failed: {e}");
            }
        }
        _ => {}
    })
}

/// 主窗恢复原语：show + unminimize + set_focus。所有「把主窗带回来」的入口
/// （托盘左键切换、托盘/Dock 菜单显示项、macOS Dock 图标点击 RunEvent::Reopen）
/// 共用这一个实现，保证恢复行为一致。
pub(crate) fn show_main_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// 托盘左键：主窗显示/隐藏切换。已显示 → 隐藏；否则显示+聚焦。
/// 仅 Win/Linux（mac 左键 2026-10-14 起改弹与右键相同的菜单，本函数随之
/// 不再参与 mac 构建——差异显式声明于 on_tray_icon_event 注释）。
/// Windows：2026-11-27 起左键也切换主窗（此前无 Click 处理臂，
/// cfg_attr dead_code 压告警随之移除）。
#[cfg(not(target_os = "macos"))]
fn toggle_main_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(w) = app.get_webview_window("main") {
        if w.is_visible().unwrap_or(false) {
            let _ = w.hide();
        } else {
            show_main_window(app);
        }
    }
}

// ---------------------------------------------------------------------------
// 主题勾选状态（前端 mode 单一来源 → 原生菜单 checkmark 跟随）
// ---------------------------------------------------------------------------

/// 当前存活的主题 CheckMenuItem（按 id）+ 最近一次同步的主题 id。
/// 菜单重建（语言切换/vault-ready）换新实例后由 [`register_theme_checks`]
/// 重放勾选。win/linux 不装原生菜单，state 恒空（命令幂等 no-op）。
#[derive(Default)]
pub struct ThemeMenuState {
    items: std::sync::Mutex<std::collections::HashMap<String, CheckMenuItem<Wry>>>,
    current: std::sync::Mutex<Option<String>>,
}

/// 构建产物登记（重建时重放勾选，保状态不闪失）。
/// 同 build_menu_with_checks：仅 cfg(macos) 调用点可达。
#[allow(dead_code)]
fn register_theme_checks(app: &AppHandle<Wry>, checks: Vec<CheckMenuItem<Wry>>) {
    let state = app.state::<ThemeMenuState>();
    let remembered = state.current.lock().unwrap().clone();
    let mut items = state.items.lock().unwrap();
    items.clear();
    for item in checks {
        let id = item.id().as_ref().to_string();
        if let Some(theme) = remembered.as_deref()
            && id == format!("theme.set.{theme}")
            && let Err(e) = item.set_checked(true)
        {
            eprintln!("[menu] theme check replay failed: {e}");
        }
        items.insert(id, item);
    }
}

/// 前端主题同步命令：置对应项勾选、清其余（mode 变化即调；幂等）。
/// 未知 id（老版本前端/竞态）静默忽略——菜单勾选只是跟随显示，真源在前端。
#[tauri::command]
pub fn menu_set_theme(theme_id: String, app: AppHandle) -> Result<(), String> {
    let state = app.state::<ThemeMenuState>();
    *state.current.lock().unwrap() = Some(theme_id.clone());
    let items = state.items.lock().unwrap();
    for (id, item) in items.iter() {
        let checked = id == &format!("theme.set.{theme_id}");
        // 值未变时 set_checked 也安全（muda 幂等），不做读回优化（省一次 IPC 往返）。
        if let Err(e) = item.set_checked(checked) {
            return Err(format!("set theme check: {e}"));
        }
    }
    Ok(())
}

/// 构建产物登记通知中心菜单项（按 id 找 tool.notify-center；重建重放未读数）。
/// 同 build_menu_with_checks：仅 cfg(macos) 调用点可达。
#[allow(dead_code)]
fn register_notify_item(app: &AppHandle<Wry>, tree: &[MenuNode]) {
    fn find_label(tree: &[MenuNode], id: &str) -> Option<&'static str> {
        for node in tree {
            match node {
                MenuNode::Item { id: i, label, .. } if *i == id => return Some(label),
                MenuNode::Sub { items, .. } => {
                    if let Some(l) = find_label(items, id) {
                        return Some(l);
                    }
                }
                _ => {}
            }
        }
        None
    }
    if find_label(tree, "tool.notify-center").is_none() {
        return;
    };
    // P0 desktop-0（2026-10-16 全面评审）：原实现 with_id 新建孤儿实例——
    // set_text 对它无视觉效果（从未挂进菜单）。改从已构建菜单取真实项：
    // tauri Menu::get(id) 返回 MenuItemKind 枚举，匹配 MenuItem 变体提取。
    let item = app
        .menu()
        .and_then(|m| m.get("tool.notify-center"))
        .and_then(|kind| match kind {
            tauri::menu::MenuItemKind::MenuItem(item) => Some(item),
            _ => None,
        });
    let state = app.state::<NotifyMenuState>();
    *state.item.lock().unwrap() = item;
    // 重建重放：把记忆的未读数刷进新实例文案。
    let unread = *state.unread.lock().unwrap();
    if let (Some(item), Some(n)) = (state.item.lock().unwrap().as_ref(), unread)
        && let Some(l) = find_label(tree, "tool.notify-center")
    {
        let text = if n > 0 {
            format!("{l} ({n})")
        } else {
            l.to_string()
        };
        if let Err(e) = item.set_text(text) {
            eprintln!("[menu] notify item replay failed: {e}");
        }
    }
}

/// 托盘状态行会话计数同步（前端 sessions.length 变化即调；写状态+重建托盘）。
#[tauri::command]
pub fn menu_set_tray_status(count: u64, app: AppHandle) {
    {
        let state = app.state::<TrayStatusState>();
        *state.0.lock().unwrap() = count;
    }
    rebuild_menus(&app);
}

/// 前端未读数同步命令（useNotifyStore unread 变化即调；幂等）。
/// 文案 = 菜单树词条 + 计数后缀（0 = 素文案）。win/linux 无原生菜单 → no-op。
#[tauri::command]
pub fn menu_set_notify_count(unread: u64, app: AppHandle) -> Result<(), String> {
    let state = app.state::<NotifyMenuState>();
    *state.unread.lock().unwrap() = Some(unread);
    let guard = state.item.lock().unwrap();
    let Some(item) = guard.as_ref() else {
        return Ok(());
    };
    let base = item.text().map_err(|e| e.to_string())?;
    // 素文案 = 剥掉历史计数后缀（"通知中心 (3)" → "通知中心"），再按新值拼。
    let base = base.split(" (").next().unwrap_or(&base).to_string();
    let text = if unread > 0 {
        format!("{base} ({unread})")
    } else {
        base
    };
    item.set_text(text).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// setup（lib.rs run() 调用；mac 菜单 + 三端托盘 + 语言重建监听）
// ---------------------------------------------------------------------------

pub fn setup(app: &AppHandle<Wry>) -> tauri::Result<()> {
    // macOS 原生菜单（HIG）。win/linux：decorations:false 菜单栏不可见，
    // 对应交互由前端自绘标题栏/汉堡菜单承担（frontend/titlebar/TitleBar.tsx），
    // 故不构建（菜单 accelerator 的 win/linux 键盘面由前端 registry 全局监听兜住）。
    // 语言：Task 16.5 起 vault 就绪前此处拿不到 settings——menu_lang 按 En 兜底，
    // vault-ready 后 on_vault_ready 重建纠偏。
    app.manage(ThemeMenuState::default());
    app.manage(NotifyMenuState::default());
    app.manage(TrayStatusState::default());
    #[cfg(target_os = "macos")]
    {
        let lang = menu_lang(app);
        let (menu, checks) = build_menu_with_checks(app, &menu_tree(lang))?;
        app.set_menu(menu)?;
        register_theme_checks(app, checks);
        register_notify_item(app, &menu_tree(lang));
    }
    app.manage(ZoomState::default());
    app.on_menu_event(on_app_menu_event);

    // 托盘（三端）：模板图标 + 菜单。菜单弹出分工（2026-11-27 第三次修复）：
    // 菜单内容此前一直是空的——build_menu 只认 Sub 包裹节点，托盘树的平铺
    // Item/Sep 被静默丢弃，Windows 右键弹的「空菜单」被三轮误诊为「不弹」。
    // 菜单修好后：右键 = tray-icon 内建弹菜单（SetForegroundWindow +
    // TrackPopupMenu，社区标准路径）；show_menu_on_left_click(false) 三端统一
    // 关闭左键弹菜单，左键让给「切换主窗」（Linux 原有；Windows 本次补齐——
    // 此前 Windows 无任何 Click 处理臂，注释与实现不符）。macOS 两键仍走
    // dock_menu 原生 NSMenu 旁路（muda setMenu+performClick 在 macOS 静默
    // 失效的历史裁定不变）。Linux：show_menu_on_left_click 无实现，菜单经
    // AppIndicator 由桌面环境弹出。
    let lang = menu_lang(app);
    let tray_menu = build_menu(app, &tray_tree(lang, 0))?;
    let icon = tauri::image::Image::from_bytes(TRAY_ICON_BYTES)?;
    let builder = TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .icon_as_template(false)
        .tooltip("Ottr")
        .menu(&tray_menu)
        .show_menu_on_left_click(false);
    #[cfg(target_os = "windows")]
    {
        // 诊断面（OTTR_TRAY_DEBUG=1 落盘 data_root/tray-debug.log）：托盘
        // 构建与菜单替换全链留痕——菜单内容问题的定位面。
        if std::env::var_os("OTTR_TRAY_DEBUG").is_some() {
            tray_debug(
                app,
                &format!(
                    "setup: menu built ({} nodes), flat rendering",
                    tray_tree(lang, 0).len()
                ),
            );
        }
    }
    // 构建返回值仅 Windows 消费（set_menu 二次钉菜单）；mac/linux 的菜单/
    // 事件路径用的都是闭包参数——绑定按平台可能闲置，压告警。
    #[allow(unused_variables)]
    let tray = builder
        .on_menu_event(|app, event| match dispatch_of(event.id().as_ref()) {
            Some(Dispatch::TrayShow) => show_main_window(app),
            Some(Dispatch::TrayDisconnectAll) => {
                let state = app.state::<AppState>();
                // 与命令面同一实现核（终端 + 本地终端 + FTP 全收尾 + AI 作用域
                // 撤销）——此前托盘只收尾两张终端表，FTP 会话残留连接。
                let n = crate::disconnect_all_core(&state);
                eprintln!("[tray] disconnect all: {n} session(s)");
            }
            Some(Dispatch::Quit) => app.exit(0),
            // Frontend 族（新建主机/搜索/面板/检查更新/设置）：与 app 菜单同一
            // 分派（ottr://menu-action → App handleAction），托盘即第五入口。
            Some(Dispatch::Frontend) => {
                // 同上：先唤回主窗再转发（2026-10-16 用户反馈）。
                show_main_window(app);
                if let Err(e) = app.emit(MENU_ACTION_EVENT, event.id().as_ref()) {
                    eprintln!("[tray] emit {MENU_ACTION_EVENT} failed: {e}");
                }
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| match event {
            // 左键/右键（仅 macOS）= 同一原生 NSMenu 弹窗（2026-10-14 用户
            // 裁定：左键单击弹与右键相同的菜单，原「左键切换主窗」在 mac
            // 退役——窗口恢复走菜单「显示主窗」）。muda 0.20 的
            // setMenu+performClick 路径在本机 macOS 27 静默失效（见
            // dock_menu.rs popup_tray_menu），两键都走原生弹出；弹出位置 =
            // 当前光标位置（popup_tray_menu 内读 NSEvent::mouseLocation——
            // 状态栏图标可能被重排/折叠，事件坐标不可信，光标必然在图标上）。
            // Win/Linux：左键切换主窗（2026-11-27 Windows 补齐处理臂——
            // 此前落 `_ => {}` 空转，左键无反应）；右键 = 内建弹菜单（菜单
            // 内容修复后可用，不再走显式 show_menu）。Linux：菜单经
            // AppIndicator 由桌面环境自行弹出。
            #[cfg(target_os = "macos")]
            TrayIconEvent::Click {
                button: MouseButton::Left | MouseButton::Right,
                button_state: MouseButtonState::Up,
                ..
            } => {
                let app = tray.app_handle();
                crate::dock_menu::popup_tray_menu(
                    app,
                    dock_tree(menu_lang(app)),
                    tray_menu_action(app),
                );
            }
            #[cfg(not(target_os = "macos"))]
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } => toggle_main_window(tray.app_handle()),
            _ => {}
        })
        .build(app)?;
    #[cfg(target_os = "windows")]
    if let Err(e) = tray.set_menu(Some(tray_menu)) {
        // 重建式挂菜单（诊断面：内建 builder 挂菜单后若环境吞掉 hpopupmenu，
        // 显式 set_menu 二次钉一次——两路都留痕）
        tray_debug(app, &format!("set_menu after build failed: {e}"));
    }

    // Dock 右键菜单（仅 macOS）：与托盘同源树；动作分派同一匹配表。
    #[cfg(target_os = "macos")]
    {
        let handler = tray_menu_action(app);
        crate::dock_menu::install(dock_tree(menu_lang(app)), handler);
    }

    // 语言切换 → 重建 app 菜单（mac）与托盘菜单文案（前端 setLang 发事件）。
    let handle = app.clone();
    app.listen(UI_LANG_EVENT, move |_| rebuild_menus(&handle));
    // 快捷键改键（2026-10-21）：覆盖落库后前端发事件 → 重建（加速器换覆盖值）。
    let handle = app.clone();
    app.listen(SHORTCUTS_CHANGED_EVENT, move |_| rebuild_menus(&handle));
    Ok(())
}

/// vault 后台初始化就绪（Task 16.5，lib.rs 的 vault-init 线程调用）：初始菜单/
/// 托盘在 vault 就绪前以 En 兜底构建（menu_lang），这里按 settings 真值重建
/// 纠偏。语言本就是 En 时重建无害（同文案）。
pub fn on_vault_ready(app: &AppHandle<Wry>) {
    rebuild_menus(app);
}

/// 按 vault settings 现值重建 app 菜单（mac）与托盘菜单文案。UI_LANG_EVENT
/// 监听与 [`on_vault_ready`] 共用；vault 未就绪（try_state 落空）按 En 兜底。
fn rebuild_menus(handle: &AppHandle<Wry>) {
    let lang = menu_lang(handle);
    #[cfg(target_os = "macos")]
    let overrides = shortcut_overrides(handle);
    #[cfg(target_os = "macos")]
    {
        let mut tree = menu_tree(lang);
        // 快捷键改键（2026-10-21）：覆盖表写进镜像动作的加速器；读失败/坏
        // 条目在 shortcut_overrides/apply 层已回落默认。构建/set_menu 失败
        // 保旧菜单（下方 match 的错误臂）。
        apply_accel_overrides(&mut tree, &overrides);
        match build_menu_with_checks(handle, &tree) {
            Ok((menu, checks)) => {
                if let Err(e) = handle.set_menu(menu) {
                    eprintln!("[menu] rebuild failed: {e}");
                }
                register_theme_checks(handle, checks);
                let mut tree2 = menu_tree(lang);
                apply_accel_overrides(&mut tree2, &overrides);
                register_notify_item(handle, &tree2);
            }
            Err(e) => eprintln!("[menu] rebuild build failed: {e}"),
        }
    }
    #[cfg(target_os = "macos")]
    crate::dock_menu::rebuild(handle, dock_tree(lang));
    if let Some(tray) = handle.tray_by_id(TRAY_ID) {
        let n = *handle.state::<TrayStatusState>().0.lock().unwrap();
        match build_menu(handle, &tray_tree(lang, n)) {
            Ok(menu) => {
                if let Err(e) = tray.set_menu(Some(menu)) {
                    eprintln!("[tray] set_menu failed: {e}");
                    tray_debug(handle, &format!("rebuild set_menu failed: {e}"));
                } else {
                    tray_debug(handle, "rebuild set_menu ok");
                }
            }
            Err(e) => eprintln!("[tray] rebuild build failed: {e}"),
        }
    }
}

/// 托盘诊断日志（OTTR_TRAY_DEBUG=1 时启用）：追加写 data_root/tray-debug.log。
/// 「Windows 托盘菜单不弹」两轮修复均无法本地复现——本日志是环境层定位面
/// （用户跑一次安装版 + 设环境变量，把文件发回来即可看到死在哪一步）。
fn tray_debug(app: &AppHandle<Wry>, msg: &str) {
    if std::env::var_os("OTTR_TRAY_DEBUG").is_none() {
        return;
    }
    use crate::paths::data_root;
    let Ok(dir) = data_root(app) else { return };
    let _ = std::fs::create_dir_all(&dir);
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    use std::io::Write;
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("tray-debug.log"))
    {
        let _ = writeln!(f, "{ts} {msg}");
    }
}

// ---------------------------------------------------------------------------
// 关窗到托盘
// ---------------------------------------------------------------------------

/// `ui.close_to_tray`（0 = 关；未设置/其余 = 开）。读取失败按开（关窗到托盘是
/// 默认行为，读配置失败不应把「点 X」变成「丢会话退出」）。
pub fn close_to_tray_enabled(vault: &ottr_vault::Vault) -> bool {
    !matches!(
        ottr_vault::Settings::get_u64(vault, CLOSE_TO_TRAY_KEY),
        Ok(Some(0))
    )
}

/// CloseRequested 拦截：开关开 → prevent_close + 隐藏（会话保活，托盘可回）。
/// vault 未就绪（Task 16.5 启动窗口期）按开兜底——与下方配置读取失败同口径
/// （不把「点 X」变成「丢会话退出」）。
pub fn on_close_requested<R: Runtime>(app: &AppHandle<R>, api: &tauri::CloseRequestApi) {
    let enabled = app
        .try_state::<VaultState>()
        .map(|v| close_to_tray_enabled(&v.0))
        .unwrap_or(true);
    if enabled {
        api.prevent_close();
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.hide();
        }
    }
}

// ---------------------------------------------------------------------------
// 测试（纯数据面：树结构 / 键位镜像 / 分派全覆盖 / 双语标签 / 托盘开关）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn item_ids(tree: &[MenuNode]) -> Vec<&'static str> {
        let mut ids = Vec::new();
        for node in tree {
            match node {
                MenuNode::Item { id, .. } | MenuNode::Check { id, .. } => ids.push(*id),
                MenuNode::Sub { items, .. } => ids.extend(item_ids(items)),
                _ => {}
            }
        }
        ids
    }

    #[test]
    fn app_menu_tree_matches_hig_layout() {
        let tree = menu_tree(Lang::En);
        let subs: Vec<&str> = tree
            .iter()
            .filter_map(|n| match n {
                MenuNode::Sub { label, .. } => Some(*label),
                _ => None,
            })
            .collect();
        assert_eq!(
            subs,
            vec!["Ottr", "File", "Edit", "View", "Tools", "Window", "Help"]
        );
    }

    /// 与前端 registry（frontend/shortcuts/registry.ts MIRRORED 测试）互为镜像：
    /// 改键位必须两侧同步（TS 侧断言 ⌘K/Ctrl+K 展示，本侧钉 accelerator 字面量）。
    #[test]
    fn dock_tree_excludes_status_and_all_items_dispatchable() {
        let tree = dock_tree(Lang::Zh);
        // 状态行不进 Dock 菜单（静态缓存会陈旧）
        assert!(tree.iter().all(|n| !matches!(
            n,
            MenuNode::Item {
                id: "tray.status",
                ..
            }
        )));
        // 其余每个 Item id 都有分派（与托盘同一匹配表）
        for node in &tree {
            if let MenuNode::Item { id, .. } = node {
                assert!(dispatch_of(id).is_some(), "dock_tree id 无分派: {id}");
            }
        }
        // 分隔符之外至少含核心入口：显示主窗/新建主机/退出
        let ids: Vec<&str> = tree
            .iter()
            .filter_map(|n| match n {
                MenuNode::Item { id, .. } => Some(*id),
                _ => None,
            })
            .collect();
        assert!(ids.contains(&"tray.show"));
        assert!(ids.contains(&"hosts.new"));
        assert!(ids.contains(&"tray.quit"));
    }

    /// 托盘菜单构建回归（2026-11-27「Windows 右键没有退出菜单」实锤根因）：
    /// build_menu 旧实现只认顶层 Sub 包裹节点，tray_tree 的平铺 Item/Sep 被
    /// 静默丢弃 = 0 项空菜单——数据/分派两层测试全绿而空菜单并存。钉住：
    /// 平铺树构建出的菜单项数 == 树节点数，且退出/显示主窗两项在。
    /// 平台门控：真实 muda 菜单构建只在 Windows 可跑（macOS muda 强制主线程
    /// panic；Linux gtk 未 init 会 abort）——Windows CI 构建任务里加了
    /// cargo test 步骤（见 spike.yml），本机 Windows 开发者随手可跑。
    #[cfg(target_os = "windows")]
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

    /// 快捷键改键（2026-10-21）：覆盖表写进镜像动作加速器；未知 id 不产生
    /// 新条目、无覆盖的动作保持默认。（mac 专属函数，同 cfg。）
    #[cfg(target_os = "macos")]
    #[test]
    fn apply_accel_overrides_rewrites_mirror_accel_and_ignores_unknown() {
        fn collect(tree: &[MenuNode], id: &str) -> Option<String> {
            for node in tree {
                match node {
                    MenuNode::Item {
                        id: nid,
                        accelerator,
                        ..
                    } if *nid == id => {
                        return accelerator.as_ref().map(|s| (*s).to_string());
                    }
                    MenuNode::Sub { items, .. } => {
                        if let Some(a) = collect(items, id) {
                            return Some(a);
                        }
                    }
                    _ => {}
                }
            }
            None
        }
        let mut tree = menu_tree(Lang::En);
        let mut overrides = std::collections::HashMap::new();
        overrides.insert(
            "palette.toggle".to_string(),
            "CmdOrCtrl+Shift+K".to_string(),
        );
        overrides.insert("no.such.action".to_string(), "CmdOrCtrl+X".to_string());
        apply_accel_overrides(&mut tree, &overrides);
        assert_eq!(
            collect(&tree, "palette.toggle").as_deref(),
            Some("CmdOrCtrl+Shift+K")
        );
        assert_eq!(
            collect(&tree, "hosts.new").as_deref(),
            Some("CmdOrCtrl+N"),
            "无覆盖动作保持默认"
        );
        assert_eq!(collect(&tree, "no.such.action"), None);
    }

    #[test]
    fn menu_tree_accelerators_match_frontend_registry() {
        let tree = menu_tree(Lang::En);
        let mut accels: Vec<(&str, &str)> = Vec::new();
        for node in &tree {
            if let MenuNode::Sub { items, .. } = node {
                for n in items {
                    if let MenuNode::Item {
                        id,
                        accelerator: Some(a),
                        ..
                    } = n
                    {
                        accels.push((id, *a));
                    }
                }
            }
        }
        assert_eq!(
            accels,
            vec![
                ("settings.open", "CmdOrCtrl+,"),
                ("hosts.new", "CmdOrCtrl+N"),
                ("session.splitRight", "CmdOrCtrl+D"),
                ("session.splitDown", "CmdOrCtrl+Shift+D"),
                ("view.zoom_in", "CmdOrCtrl+="),
                ("view.zoom_out", "CmdOrCtrl+-"),
                ("view.zoom_reset", "CmdOrCtrl+0"),
                // 视图菜单折叠主机面板（2026-10-18 入口审计补齐；视图子菜单在
                // 应用子菜单之前遍历，故排 palette.toggle 前）
                ("hosts.panelToggle", "CmdOrCtrl+\\"),
                ("palette.toggle", "CmdOrCtrl+K"),
            ]
        );
    }

    #[test]
    fn every_item_id_has_dispatch_and_ids_unique() {
        for (name, tree) in [
            ("app", menu_tree(Lang::En)),
            ("tray", tray_tree(Lang::Zh, 2)),
        ] {
            let ids = item_ids(&tree);
            let mut sorted = ids.clone();
            sorted.sort_unstable();
            sorted.dedup();
            assert_eq!(sorted.len(), ids.len(), "{name}: duplicate ids");
            for id in ids {
                assert!(
                    dispatch_of(id).is_some(),
                    "{name}: id {id} 无分派（事件会黑洞）"
                );
            }
        }
    }

    #[test]
    fn predefined_items_cover_edit_and_window() {
        let tree = menu_tree(Lang::En);
        let mut predefs = Vec::new();
        for node in &tree {
            if let MenuNode::Sub { label, items } = node {
                for n in items {
                    if let MenuNode::Predef(p) = n {
                        predefs.push((*label, *p));
                    }
                }
            }
        }
        // 编辑菜单标准剪辑（文本输入必需）+ 窗口菜单最小化/缩放/前置
        assert!(predefs.contains(&("Edit", Predef::Copy)));
        assert!(predefs.contains(&("Edit", Predef::Paste)));
        assert!(predefs.contains(&("Edit", Predef::SelectAll)));
        assert!(predefs.contains(&("Window", Predef::Minimize)));
        assert!(predefs.contains(&("Window", Predef::Zoom)));
        assert!(predefs.contains(&("Ottr", Predef::Quit)));
        assert!(predefs.contains(&("Ottr", Predef::About)));
    }

    #[test]
    fn bilingual_labels_nonempty() {
        for lang in [Lang::Zh, Lang::En] {
            for tree in [menu_tree(lang), tray_tree(lang, 0)] {
                for node in &tree {
                    match node {
                        MenuNode::Sub { label, .. } => assert!(!label.is_empty()),
                        MenuNode::Item { label, .. } | MenuNode::Check { label, .. } => {
                            assert!(!label.is_empty())
                        }
                        _ => {}
                    }
                }
            }
        }
        assert_eq!(text(Lang::Zh, "tray_disconnect_all"), "断开全部连接");
        assert_eq!(text(Lang::En, "tray_disconnect_all"), "Disconnect All");
        // 总览条目名（2026-10-14 用户裁定）：与 ⌘K/设置侧同词「总览」，
        // 不再叫「多主机总览」。
        assert_eq!(text(Lang::Zh, "tool_overview"), "总览");
        assert_eq!(text(Lang::En, "tool_overview"), "Overview");
    }

    /// 主题子菜单（视图下）：七项 = 前端 THEME_IDS 同序（dispatch 前缀测试
    /// 另行覆盖 id 合法性）。2026-10-08 菜单栏启用批次起钉住。
    #[test]
    fn theme_submenu_lists_all_themes() {
        let tree = menu_tree(Lang::En);
        let view = tree
            .iter()
            .find_map(|n| match n {
                MenuNode::Sub {
                    label: "View",
                    items,
                } => Some(items),
                _ => None,
            })
            .expect("View submenu");
        let theme = view
            .iter()
            .find_map(|n| match n {
                MenuNode::Sub {
                    label: "Theme",
                    items,
                } => Some(items),
                _ => None,
            })
            .expect("Theme submenu");
        let ids: Vec<String> = theme
            .iter()
            .map(|n| match n {
                MenuNode::Check { id, .. } => (*id).to_string(),
                _ => panic!("theme submenu only contains checks"),
            })
            .collect();
        let expected: Vec<String> = THEME_IDS.iter().map(|t| format!("theme.set.{t}")).collect();
        assert_eq!(ids, expected);
    }

    /// 工具菜单：9 项 = 前端工具清单同源（tool.<key>；monitor/plugins 2026-10-18 退役——会话子页签不进全局面）。
    #[test]
    fn tools_submenu_mirrors_topbar_tools() {
        let tree = menu_tree(Lang::Zh);
        let tools = tree
            .iter()
            .find_map(|n| match n {
                MenuNode::Sub {
                    label: "工具",
                    items,
                } => Some(items),
                _ => None,
            })
            .expect("工具 submenu（zh）");
        let ids: Vec<String> = tools
            .iter()
            .filter_map(|n| match n {
                MenuNode::Item { id, .. } => Some((*id).to_string()),
                _ => None, // 2026-10-10 分组分隔线（Sep）合法存在
            })
            .collect();
        // 2026-10-16：overview 迁「视图」菜单首项——工具子菜单不再含它。
        let expected: Vec<String> = TOOL_KEYS
            .iter()
            .filter(|k| **k != OVERVIEW_IN_VIEW && !IMPORT_EXPORT_IN_FILE.contains(k))
            .map(|k| format!("tool.{k}"))
            .collect();
        assert_eq!(ids, expected);
    }

    /// 总览挂「视图」菜单首项（2026-10-16 用户裁定：主区视图归视图菜单）。
    #[test]
    fn overview_is_first_item_of_view_menu() {
        for lang in [Lang::Zh, Lang::En] {
            let tree = menu_tree(lang);
            let find_sub = |label: &str| {
                tree.iter().find_map(|n| match n {
                    MenuNode::Sub { label: l, items } if *l == label => Some(items),
                    _ => None,
                })
            };
            let view = find_sub(text(lang, "view")).expect("视图 submenu");
            match view.first().expect("视图首项 = 总览") {
                MenuNode::Item { id, .. } => assert_eq!(*id, "tool.overview"),
                other => panic!("视图首项应为 Item(tool.overview)，实际 {other:?}"),
            }
            let tools = find_sub(text(lang, "tools")).expect("工具 submenu");
            assert!(
                !tools
                    .iter()
                    .any(|n| matches!(n, MenuNode::Item { id, .. } if **id == *"tool.overview")),
                "总览不得出现在工具菜单"
            );
        }
    }

    #[test]
    fn tray_menu_grouped_layout() {
        let ids = item_ids(&tray_tree(Lang::Zh, 2));
        assert_eq!(
            ids,
            vec![
                "tray.status",
                "tray.show",
                "hosts.new",
                "palette.toggle",
                "notify.center",
                "tray.disconnect_all",
                "update.check",
                "settings.open",
                "tray.quit",
            ]
        );
    }

    #[test]
    fn close_to_tray_defaults_on_and_zero_disables() {
        let dir = tempfile::tempdir().unwrap();
        let vault = ottr_vault::Vault::open_with(
            dir.path(),
            &ottr_vault::master_key::InMemoryStorage::new(),
        )
        .expect("open in-memory vault");
        // 未设置 = 开（默认关窗到托盘）
        assert!(close_to_tray_enabled(&vault));
        ottr_vault::Settings::set_u64(&vault, CLOSE_TO_TRAY_KEY, 0).unwrap();
        assert!(!close_to_tray_enabled(&vault));
        ottr_vault::Settings::set_u64(&vault, CLOSE_TO_TRAY_KEY, 1).unwrap();
        assert!(close_to_tray_enabled(&vault));
    }

    #[test]
    fn menu_lang_follows_vault_setting() {
        let dir = tempfile::tempdir().unwrap();
        let vault = ottr_vault::Vault::open_with(
            dir.path(),
            &ottr_vault::master_key::InMemoryStorage::new(),
        )
        .expect("open in-memory vault");
        assert_eq!(lang_from_vault(&vault), Lang::En, "未设置 → En");
        ottr_vault::Settings::set_str(&vault, LANG_SETTING_KEY, "zh-CN").unwrap();
        assert_eq!(lang_from_vault(&vault), Lang::Zh);
        ottr_vault::Settings::set_str(&vault, LANG_SETTING_KEY, "fr-FR").unwrap();
        assert_eq!(lang_from_vault(&vault), Lang::En, "非法值 → En");
    }

    /// 2026-11-01 新增四语：vault 值 → 菜单语言；文案表命中且非英文。
    #[test]
    fn new_langs_map_from_vault_and_have_labels() {
        let dir = tempfile::tempdir().unwrap();
        let vault = ottr_vault::Vault::open_with(
            dir.path(),
            &ottr_vault::master_key::InMemoryStorage::new(),
        )
        .expect("open in-memory vault");
        for (value, expect) in [
            ("ja", Lang::Ja),
            ("ko", Lang::Ko),
            ("es", Lang::Es),
            ("it", Lang::It),
        ] {
            ottr_vault::Settings::set_str(&vault, LANG_SETTING_KEY, value).unwrap();
            assert_eq!(lang_from_vault(&vault), expect, "vault {value} → 菜单语言");
        }

        // 四语文案表：键集与英文表一致（非空、且不等于英文原文）
        let en_keys: Vec<&str> = TEXT_NEW_LANGS.iter().map(|(k, ..)| *k).collect();
        assert!(!en_keys.is_empty(), "文案表非空");
        for (key, ja, ko, es, it) in TEXT_NEW_LANGS {
            for (lang, label) in [
                (Lang::Ja, *ja),
                (Lang::Ko, *ko),
                (Lang::Es, *es),
                (Lang::It, *it),
            ] {
                assert!(!label.is_empty(), "{key} 的 {lang:?} 文案非空");
                assert_eq!(text(lang, key), label, "{key} 的 {lang:?} 文案走新增语种表");
            }
        }
        // 主题名与界面词典一致（菜单与窗口同一语言同一叫法）
        assert_eq!(text(Lang::Ja, "theme_dark"), "深水");
        assert_eq!(text(Lang::Ko, "theme_dark"), "깊은 물");
    }
}
