//! AI 附件：读取用户**刚拖进主窗**的图片（2026-12-18「问 Ottr」支持拖入图片）。
//!
//! 拖入走框架的拖放事件，拿到的是**文件路径**，网页读不了磁盘文件——由本模块的
//! 命令读出 base64 交给前端。
//!
//! **路径管控（不是任意文件读取接口）**：
//! * 记账只来自系统拖放事件：应用启动时把 [`record`] 挂在主窗的 webview 事件上
//!   （lib.rs），每次 Drop 把落下的路径 canonical 化后登记、带过期时间。网页没有
//!   第二条登记入口——它无从伪造授权。
//! * 读取只认**记账里还在有效期内的那一条**，且**一次性**（取走即删）：同一条
//!   路径第二次读、过期后读、从未拖入的路径，一律显式拒绝。
//! * 请求的路径先 canonical 化再比对——`..`、符号链接、相对路径都解析到真实文件
//!   后才和登记比对；类型只认四种图片扩展名，大小超过上限直接拒（先看 metadata，
//!   再按上限 + 1 字节读，文件中途变大也读不进内存）。
//! * 有效期 60 秒：足够前端收到事件后发起读取；过期作废，拖完没读的路径不会
//!   长期可读。
//!
//! 另有一条**剪贴板图片**路（ai_attach_clipboard_image）：Linux 的 WebKitGTK 对图片
//! 粘贴会触发事件但交出的数据是空的（真机探针实测），所以粘贴事件里既无文字也无
//! 文件时，由本模块读系统剪贴板里的图片。它不经过路径记账——读的是用户此刻剪贴板里
//! 的东西，触发点是用户在输入框里的粘贴动作。
//!
//! 与 trzsz 本地文件桥（trzsz_fs.rs）同一思路（授权白名单 + canonical 比对），
//! 区别在授权来源：那边由网页调命令登记，这边由 Rust 自己从系统事件记账。
//!
//! 测试：命令体是薄包装，逻辑在 `_inner` 纯函数，tempfile 单测覆盖。

use std::fs;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde::Serialize;
use tauri::{AppHandle, Manager, Runtime, State};

/// 单张图片的字节数上限（与前端 attachments.ts 的 MAX_IMAGE_BYTES 同值）。
pub const MAX_IMAGE_BYTES: u64 = 5 * 1024 * 1024;

/// 拖入路径的记账有效期。
const DROP_GRANT_TTL: Duration = Duration::from_secs(60);

/// 刚拖进主窗的文件路径（canonical 形态 → 过期时刻）。内部字段仅本模块触碰。
#[derive(Default)]
pub struct DroppedImages(Mutex<Vec<(PathBuf, Instant)>>);

/// `ai_attach_read_image` 的回包（前端 attachApi.ts 的 DroppedImage 同构）。
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiAttachImage {
    /// 文件名（前端用它做显示名）。
    pub name: String,
    /// MIME 类型（image/png | image/jpeg | image/webp | image/gif）。
    pub mime_type: String,
    /// 原始字节数。
    pub size: u64,
    /// base64（不带 data: 前缀）。
    pub data: String,
}

/// 从系统拖放事件记账（挂在主窗 webview 事件上的回调调用）。目录不记——只有
/// 文件才可能被读。
pub fn record<R: Runtime>(app: &AppHandle<R>, paths: Vec<PathBuf>) {
    let drops = app.state::<Arc<DroppedImages>>();
    record_inner(&drops, &paths, Instant::now());
}

fn prune(grants: &mut Vec<(PathBuf, Instant)>, now: Instant) {
    grants.retain(|(_, expires)| *expires > now);
}

/// 记账：清掉过期的，再把这次落下的每个**存在的文件** canonical 化后登记。
fn record_inner(drops: &DroppedImages, paths: &[PathBuf], now: Instant) -> usize {
    let mut grants = drops.0.lock().unwrap_or_else(|e| e.into_inner());
    prune(&mut grants, now);
    let mut recorded = 0;
    for path in paths {
        let Ok(canonical) = fs::canonicalize(path) else {
            continue;
        };
        if !canonical.is_file() {
            continue;
        }
        grants.retain(|(p, _)| p != &canonical);
        grants.push((canonical, now + DROP_GRANT_TTL));
        recorded += 1;
    }
    recorded
}

/// 取走一条授权：canonical 路径在记账里且未过期 → 删掉并返回 Ok。
fn take_grant(drops: &DroppedImages, canonical: &Path, now: Instant) -> Result<(), String> {
    let mut grants = drops.0.lock().unwrap_or_else(|e| e.into_inner());
    prune(&mut grants, now);
    let idx = grants.iter().position(|(p, _)| p == canonical);
    match idx {
        Some(i) => {
            grants.remove(i);
            Ok(())
        }
        None => Err(format!(
            "path not granted for AI attachment: {} — it was not just dropped onto the window",
            canonical.display()
        )),
    }
}

/// 扩展名 → 图片 MIME。表外（svg / bmp / heic / 无扩展名…）不算图片。
fn image_mime(path: &Path) -> Option<&'static str> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())?;
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        _ => None,
    }
}

fn read_image_inner(
    drops: &DroppedImages,
    raw: &str,
    now: Instant,
) -> Result<AiAttachImage, String> {
    let canonical = fs::canonicalize(raw).map_err(|_| format!("file not found: {raw}"))?;
    take_grant(drops, &canonical, now)?;
    let mime_type = image_mime(&canonical)
        .ok_or_else(|| format!("not a supported image type: {}", canonical.display()))?;
    let name = canonical
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();

    let file = fs::File::open(&canonical).map_err(|e| format!("open failed: {e}"))?;
    let size = file
        .metadata()
        .map_err(|e| format!("stat failed: {e}"))?
        .len();
    if size > MAX_IMAGE_BYTES {
        return Err(format!(
            "image too large: {size} bytes (limit {MAX_IMAGE_BYTES})"
        ));
    }
    // 读上限 + 1 字节：metadata 之后文件又变大，也不会把超限内容读进内存。
    let mut bytes = Vec::with_capacity(size as usize);
    let read = file
        .take(MAX_IMAGE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("read failed: {e}"))?;
    if read > MAX_IMAGE_BYTES as usize {
        return Err("image too large (grew while reading)".to_string());
    }
    Ok(AiAttachImage {
        name,
        mime_type: mime_type.to_string(),
        size: read as u64,
        data: base64::engine::general_purpose::STANDARD.encode(bytes),
    })
}

/// 读系统剪贴板里的图片（base64 PNG）。只在用户往「问 Ottr」输入框里粘贴、而粘贴
/// 事件既没带文字也没带文件时被前端调用（Linux 的内核不把图片数据交给网页）。
/// 剪贴板里没有图片 → Err。剪贴板访问与编码都在阻塞线程池。
#[tauri::command]
pub async fn ai_attach_clipboard_image() -> Result<AiAttachImage, String> {
    tokio::task::spawn_blocking(|| {
        let mut clipboard =
            arboard::Clipboard::new().map_err(|e| format!("clipboard unavailable: {e}"))?;
        clipboard_image_from(|| clipboard.get_image())
    })
    .await
    .map_err(|e| format!("clipboard task failed: {e}"))?
    .inspect_err(|err| {
        // 前端对失败静默（剪贴板里没有图片是常态）——原因留在这里，排障有据可查。
        eprintln!("[ai-attach] clipboard image not read: {err}");
    })
}

/// 读取一张**刚拖进主窗**的图片（base64）。路径不在记账里 / 已过期 / 不是图片 /
/// 超过上限 → Err。阻塞 IO 放到阻塞线程池，不占异步运行时。
#[tauri::command]
pub async fn ai_attach_read_image(
    path: String,
    drops: State<'_, Arc<DroppedImages>>,
) -> Result<AiAttachImage, String> {
    let drops = drops.inner().clone();
    tokio::task::spawn_blocking(move || read_image_inner(&drops, &path, Instant::now()))
        .await
        .map_err(|e| format!("read task failed: {e}"))?
        .inspect_err(|err| {
            // 前端把失败显示成「读取失败」——具体原因（多半是路径不在刚拖入的记账里）
            // 留在这里，真机排障有据可查。
            eprintln!("[ai-attach] dropped image not read: {err}");
        })
}

// --- 剪贴板图片（2026-12-18）：Linux 的 WebKitGTK 触发 paste 事件但不把图片数据交给
//     网页（探针实测 types / items / files 全空）→ 粘贴事件里既无文字也无文件时，由
//     后端读系统剪贴板里的图片。macOS / Windows 的内核把图片当「文件」交给网页，不走
//     这条路；万一也交了空事件，这条路同样兜得住。 ---

/// 剪贴板图片单边像素上限：远超各看图模型的接受范围（Anthropic 8000、常见输入
/// 1568~4096）——先按尺寸拦，不去分配 / 编码。
const MAX_CLIPBOARD_EDGE: usize = 8192;

/// 剪贴板里的 RGBA 像素 → PNG（base64）。尺寸或像素长度不对、编码后超过上限 → Err。
fn encode_png_image(width: usize, height: usize, rgba: &[u8]) -> Result<AiAttachImage, String> {
    if width == 0 || height == 0 || width > MAX_CLIPBOARD_EDGE || height > MAX_CLIPBOARD_EDGE {
        return Err(format!(
            "image too large: {width}×{height} (edge limit {MAX_CLIPBOARD_EDGE}px)"
        ));
    }
    if rgba.len() != width * height * 4 {
        return Err(format!(
            "unexpected pixel data length {} for {width}×{height}",
            rgba.len()
        ));
    }
    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, width as u32, height as u32);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder
            .write_header()
            .map_err(|e| format!("png encode failed: {e}"))?
            .write_image_data(rgba)
            .map_err(|e| format!("png encode failed: {e}"))?;
    }
    if out.len() as u64 > MAX_IMAGE_BYTES {
        return Err(format!(
            "image too large: {} bytes after PNG encoding (limit {MAX_IMAGE_BYTES})",
            out.len()
        ));
    }
    Ok(AiAttachImage {
        // 通用名：前端据此换成「剪贴板图片」（与粘贴文件条目那条路同一套改名规则）。
        name: "image.png".to_string(),
        mime_type: "image/png".to_string(),
        size: out.len() as u64,
        data: base64::engine::general_purpose::STANDARD.encode(out),
    })
}

/// 读剪贴板图片并编码；剪贴板里没有图片 → `no image on clipboard`（前端据此静默）。
/// 取图函数由调用方传入，便于不碰真实剪贴板做单测。
fn clipboard_image_from<'a>(
    get_image: impl FnOnce() -> Result<arboard::ImageData<'a>, arboard::Error>,
) -> Result<AiAttachImage, String> {
    let image = get_image().map_err(|e| match e {
        arboard::Error::ContentNotAvailable => String::from("no image on clipboard"),
        other => format!("clipboard read failed: {other}"),
    })?;
    encode_png_image(image.width, image.height, &image.bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\nfake-image-bytes";

    fn write(dir: &Path, name: &str, bytes: &[u8]) -> PathBuf {
        let path = dir.join(name);
        fs::write(&path, bytes).unwrap();
        path
    }

    #[test]
    fn mime_by_extension_only() {
        assert_eq!(image_mime(Path::new("/a/a.PNG")), Some("image/png"));
        assert_eq!(image_mime(Path::new("/a/b.jpeg")), Some("image/jpeg"));
        assert_eq!(image_mime(Path::new("/a/c.webp")), Some("image/webp"));
        assert_eq!(image_mime(Path::new("/a/d.gif")), Some("image/gif"));
        assert_eq!(image_mime(Path::new("/a/icon.svg")), None);
        assert_eq!(image_mime(Path::new("/a/old.bmp")), None);
        assert_eq!(image_mime(Path::new("/a/shot.png.pdf")), None);
        assert_eq!(image_mime(Path::new("/a/noext")), None);
    }

    #[test]
    fn recorded_image_can_be_read_once() {
        let dir = TempDir::new().unwrap();
        let path = write(dir.path(), "shot.png", PNG);
        let drops = DroppedImages::default();
        let now = Instant::now();
        assert_eq!(record_inner(&drops, std::slice::from_ref(&path), now), 1);

        let image = read_image_inner(&drops, &path.to_string_lossy(), now).unwrap();
        assert_eq!(image.mime_type, "image/png");
        assert_eq!(image.name, "shot.png");
        assert_eq!(image.size, PNG.len() as u64);
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(&image.data)
                .unwrap(),
            PNG
        );
    }

    #[test]
    fn grant_is_one_shot() {
        let dir = TempDir::new().unwrap();
        let path = write(dir.path(), "shot.png", PNG);
        let drops = DroppedImages::default();
        let now = Instant::now();
        record_inner(&drops, std::slice::from_ref(&path), now);
        assert!(read_image_inner(&drops, &path.to_string_lossy(), now).is_ok());
        let err = read_image_inner(&drops, &path.to_string_lossy(), now).unwrap_err();
        assert!(err.contains("not granted"), "{err}");
    }

    #[test]
    fn path_never_dropped_is_rejected() {
        let dir = TempDir::new().unwrap();
        let path = write(dir.path(), "secret.png", PNG);
        let drops = DroppedImages::default();
        let err = read_image_inner(&drops, &path.to_string_lossy(), Instant::now()).unwrap_err();
        assert!(err.contains("not granted"), "{err}");
    }

    #[test]
    fn expired_grant_is_rejected() {
        let dir = TempDir::new().unwrap();
        let path = write(dir.path(), "shot.png", PNG);
        let drops = DroppedImages::default();
        let now = Instant::now();
        record_inner(&drops, std::slice::from_ref(&path), now);
        let err = read_image_inner(
            &drops,
            &path.to_string_lossy(),
            now + DROP_GRANT_TTL + Duration::from_secs(1),
        )
        .unwrap_err();
        assert!(err.contains("not granted"), "{err}");
    }

    #[test]
    fn non_image_is_rejected() {
        let dir = TempDir::new().unwrap();
        let path = write(dir.path(), "notes.pdf", b"%PDF-1.7");
        let drops = DroppedImages::default();
        let now = Instant::now();
        record_inner(&drops, std::slice::from_ref(&path), now);
        let err = read_image_inner(&drops, &path.to_string_lossy(), now).unwrap_err();
        assert!(err.contains("not a supported image"), "{err}");
    }

    #[test]
    fn oversized_image_is_rejected() {
        let dir = TempDir::new().unwrap();
        let path = write(
            dir.path(),
            "big.png",
            &vec![0u8; MAX_IMAGE_BYTES as usize + 1],
        );
        let drops = DroppedImages::default();
        let now = Instant::now();
        record_inner(&drops, std::slice::from_ref(&path), now);
        let err = read_image_inner(&drops, &path.to_string_lossy(), now).unwrap_err();
        assert!(err.contains("too large"), "{err}");
    }

    #[test]
    fn directory_is_not_recorded() {
        let dir = TempDir::new().unwrap();
        let sub = dir.path().join("pictures");
        fs::create_dir(&sub).unwrap();
        let drops = DroppedImages::default();
        let now = Instant::now();
        assert_eq!(record_inner(&drops, std::slice::from_ref(&sub), now), 0);
        assert!(read_image_inner(&drops, &sub.to_string_lossy(), now).is_err());
    }

    #[test]
    fn aliases_resolve_to_the_granted_file() {
        let dir = TempDir::new().unwrap();
        let sub = dir.path().join("sub");
        fs::create_dir(&sub).unwrap();
        let path = write(&sub, "shot.png", PNG);
        let drops = DroppedImages::default();
        let now = Instant::now();
        record_inner(&drops, &[path], now);
        // `..` 绕一圈的别名
        let alias = dir
            .path()
            .join("sub")
            .join("..")
            .join("sub")
            .join("shot.png");
        assert!(read_image_inner(&drops, &alias.to_string_lossy(), now).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn symlink_to_granted_file_is_accepted() {
        let dir = TempDir::new().unwrap();
        let path = write(dir.path(), "shot.png", PNG);
        let link = dir.path().join("alias.png");
        std::os::unix::fs::symlink(&path, &link).unwrap();
        let drops = DroppedImages::default();
        let now = Instant::now();
        record_inner(&drops, &[path], now);
        assert!(read_image_inner(&drops, &link.to_string_lossy(), now).is_ok());
    }

    #[test]
    fn neighbor_file_is_rejected() {
        let dir = TempDir::new().unwrap();
        let granted = write(dir.path(), "a.png", PNG);
        let other = write(dir.path(), "a.png.bak", PNG);
        let drops = DroppedImages::default();
        let now = Instant::now();
        record_inner(&drops, std::slice::from_ref(&granted), now);
        // 授权的那条还在（未被别名读走），邻居读不了
        let err = read_image_inner(&drops, &other.to_string_lossy(), now).unwrap_err();
        assert!(err.contains("not granted"), "{err}");
    }

    // --- 剪贴板图片：RGBA 像素 → PNG ---
    #[test]
    fn rgba_is_encoded_as_png() {
        // 2×2 像素，四角各一种颜色（含半透明）
        let rgba: [u8; 16] = [
            255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 128,
        ];
        let image = encode_png_image(2, 2, &rgba).unwrap();
        assert_eq!(image.mime_type, "image/png");
        // 名字用通用名：前端据此换成「剪贴板图片」（与粘贴文件条目那条路同一套改名规则）
        assert_eq!(image.name, "image.png");
        let png = base64::engine::general_purpose::STANDARD
            .decode(&image.data)
            .unwrap();
        assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));
        assert_eq!(png.len() as u64, image.size);
        let mut reader = png::Decoder::new(std::io::Cursor::new(&png))
            .read_info()
            .unwrap();
        let (width, height) = (reader.info().width, reader.info().height);
        assert_eq!((width, height), (2, 2));
        let mut pixels = vec![0u8; reader.output_buffer_size()];
        reader.next_frame(&mut pixels).unwrap();
        assert_eq!(pixels, rgba.to_vec());
    }

    #[test]
    fn rgba_length_must_match_dimensions() {
        assert!(encode_png_image(2, 2, &[0u8; 15]).is_err());
        assert!(encode_png_image(0, 0, &[]).is_err());
    }

    #[test]
    fn absurd_dimensions_are_rejected_before_allocating() {
        let err = encode_png_image(1 << 20, 1 << 20, &[0u8; 4]).unwrap_err();
        assert!(err.contains("too large"), "{err}");
    }

    #[test]
    fn clipboard_image_over_limit_is_rejected() {
        // 1400×1400 的伪随机像素：原始 7.3 MB，PNG 压不动随机数据 → 编码后超过 5 MB 上限
        let (w, h) = (1400usize, 1400usize);
        let mut rgba = vec![0u8; w * h * 4];
        let mut x: u32 = 12345;
        for b in rgba.iter_mut() {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            *b = (x & 0xff) as u8;
        }
        let err = encode_png_image(w, h, &rgba).unwrap_err();
        assert!(err.contains("too large"), "{err}");
    }

    #[test]
    fn empty_clipboard_is_reported_as_no_image() {
        let err = clipboard_image_from(|| Err(arboard::Error::ContentNotAvailable)).unwrap_err();
        assert_eq!(err, "no image on clipboard");
    }

    #[test]
    fn clipboard_pixels_go_through_the_same_encoder() {
        let ok = clipboard_image_from(|| {
            Ok(arboard::ImageData {
                width: 1,
                height: 1,
                bytes: std::borrow::Cow::Owned(vec![1, 2, 3, 255]),
            })
        })
        .unwrap();
        assert_eq!(ok.mime_type, "image/png");
    }

    #[test]
    fn redropping_refreshes_the_grant() {
        let dir = TempDir::new().unwrap();
        let path = write(dir.path(), "shot.png", PNG);
        let drops = DroppedImages::default();
        let now = Instant::now();
        record_inner(&drops, std::slice::from_ref(&path), now);
        let err = read_image_inner(
            &drops,
            &path.to_string_lossy(),
            now + DROP_GRANT_TTL + Duration::from_secs(1),
        )
        .unwrap_err();
        assert!(err.contains("not granted"));
        // 再拖一次 → 又能读
        record_inner(&drops, std::slice::from_ref(&path), now);
        assert!(read_image_inner(&drops, &path.to_string_lossy(), now).is_ok());
    }
}
