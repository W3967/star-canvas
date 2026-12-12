// 星空画布 · 媒体文件层（P002）
//
// 布局（对齐《方案.md》）：
//   <data_dir>/media/<boardId>/<nodeId>.<ext>        原图
//   <data_dir>/media/<boardId>/thumb/<nodeId>.webp   缩略图（max 720px）
//
// 规矩：
//   - 原图永不进 SQLite，库只存 blob_key（"<boardId>/<nodeId>.png" 这种相对路径）；
//   - 画布只加载缩略图，原图只在看大图/下载时取（空间版的既有分工）；
//   - 删板要连带删 media 目录，不然是磁盘泄漏。
use image::ImageReader;
use std::io::Cursor;
use std::path::{Path, PathBuf};

/// 缩略图边长上限，与空间版 canvas 版 `makeThumbnail` 的 720 一致。
pub const THUMB_MAX_DIM: u32 = 720;

pub fn media_root(data_dir: &Path) -> PathBuf {
    data_dir.join("media")
}

pub fn board_media_dir(data_dir: &Path, board_id: &str) -> PathBuf {
    media_root(data_dir).join(board_id)
}

/// 安全拼接 blob_key：只允许 `<boardId>/<file>` 或 `<boardId>/thumb/<file>`，
/// 拒绝绝对路径与 `..`，防止备份包里的恶意路径写到目录外。
pub fn resolve_blob_path(data_dir: &Path, blob_key: &str) -> Result<PathBuf, String> {
    if blob_key.starts_with('/') || blob_key.starts_with('\\') || blob_key.contains(':') {
        return Err(format!("非法 blob_key: {blob_key}"));
    }
    let mut out = media_root(data_dir);
    for part in blob_key.split(['/', '\\']) {
        if part.is_empty() || part == "." || part == ".." {
            return Err(format!("非法 blob_key: {blob_key}"));
        }
        out.push(part);
    }
    Ok(out)
}

pub fn save_original(
    data_dir: &Path,
    board_id: &str,
    node_id: &str,
    ext: &str,
    bytes: &[u8],
) -> Result<String, String> {
    let dir = board_media_dir(data_dir, board_id);
    std::fs::create_dir_all(&dir).map_err(|e| format!("建媒体目录失败: {e}"))?;
    let name = format!("{node_id}.{ext}");
    std::fs::write(dir.join(&name), bytes).map_err(|e| format!("写原图失败: {e}"))?;
    Ok(format!("{board_id}/{name}"))
}

pub fn save_thumbnail(
    data_dir: &Path,
    board_id: &str,
    node_id: &str,
    bytes: &[u8],
) -> Result<String, String> {
    let dir = board_media_dir(data_dir, board_id).join("thumb");
    std::fs::create_dir_all(&dir).map_err(|e| format!("建缩略图目录失败: {e}"))?;
    let name = format!("{node_id}.webp");
    std::fs::write(dir.join(&name), bytes).map_err(|e| format!("写缩略图失败: {e}"))?;
    Ok(format!("{board_id}/thumb/{name}"))
}

pub fn read_blob(data_dir: &Path, blob_key: &str) -> Result<Vec<u8>, String> {
    let path = resolve_blob_path(data_dir, blob_key)?;
    std::fs::read(&path).map_err(|e| format!("读 {blob_key} 失败: {e}"))
}

pub fn delete_blob(data_dir: &Path, blob_key: &str) -> Result<(), String> {
    let path = resolve_blob_path(data_dir, blob_key)?;
    if path.exists() {
        std::fs::remove_file(&path).map_err(|e| format!("删 {blob_key} 失败: {e}"))?;
    }
    Ok(())
}

pub fn delete_board_media(data_dir: &Path, board_id: &str) -> Result<(), String> {
    let dir = board_media_dir(data_dir, board_id);
    if dir.exists() {
        std::fs::remove_dir_all(&dir).map_err(|e| format!("删媒体目录失败: {e}"))?;
    }
    Ok(())
}

/// 按文件头嗅探图片格式。
///
/// 为什么要嗅探而不是信通道自己的说法：实测火山方舟 Seedream 的 `b64_json`
/// 里没有格式字段，返回的字节其实是 **JPEG**，而代码原先写死 `image/png`
/// —— 结果 JPEG 被存成 `.png`。浏览器靠 magic bytes 还能显示，但导出、
/// 交给别的软件就会认错格式（2026-12-12 实测踩到）。
pub fn sniff_image_mime(bytes: &[u8]) -> &'static str {
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return "image/jpeg";
    }
    if bytes.len() >= 8 && &bytes[0..8] == b"\x89PNG\r\n\x1a\n" {
        return "image/png";
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return "image/webp";
    }
    if bytes.len() >= 6 && (&bytes[0..6] == b"GIF87a" || &bytes[0..6] == b"GIF89a") {
        return "image/gif";
    }
    // 认不出来就退回老默认值，至少不破坏现有链路
    "image/png"
}

/// 由原图字节生成缩略图（webp 无损）。
///
/// 说明：空间版在浏览器里用 `canvas.toBlob("image/webp", 0.82)` 做有损压缩；
/// Rust 侧 image crate 只有无损 webp 编码器。无损在"尺寸缩到 720"之后
/// 体积仍然远小于原图，够用；等 P005 导入设定集时如果觉得大，再换 libwebp。
pub fn make_thumbnail(original: &[u8], max_dim: u32) -> Result<Vec<u8>, String> {
    let reader = ImageReader::new(Cursor::new(original))
        .with_guessed_format()
        .map_err(|e| format!("识别图片格式失败: {e}"))?;
    let img = reader
        .decode()
        .map_err(|e| format!("解码图片失败: {e}"))?;
    let thumb = img.thumbnail(max_dim, max_dim);
    let mut out = Vec::new();
    let encoder = image::codecs::webp::WebPEncoder::new_lossless(&mut out);
    thumb
        .write_with_encoder(encoder)
        .map_err(|e| format!("编码缩略图失败: {e}"))?;
    Ok(out)
}

/// 按 MIME / 文件名猜扩展名。
pub fn guess_ext(mime: Option<&str>, filename: Option<&str>) -> String {
    if let Some(m) = mime {
        let lower = m.to_ascii_lowercase();
        if let Some(sub) = lower.strip_prefix("image/") {
            return sub.split([';', '+']).next().unwrap_or("png").replace("jpeg", "jpg");
        }
        if let Some(sub) = lower.strip_prefix("video/") {
            return sub.split([';', '+']).next().unwrap_or("mp4").to_string();
        }
    }
    if let Some(name) = filename {
        if let Some(dot) = name.rfind('.') {
            let ext = name[dot + 1..].to_ascii_lowercase();
            if !ext.is_empty() && ext.len() <= 5 && ext.chars().all(|c| c.is_ascii_alphanumeric()) {
                return ext;
            }
        }
    }
    "bin".to_string()
}

// --- 媒体 GC：回收站式延迟删除 (P004) ---------------------------------------
//
// 为什么不是立即删：撤销栈是**快照式**的（`snapshotOf` 存 30 个字段，含 blob_key），
// 一次 Ctrl+Z 会把早就删掉的节点连 blob_key 一起恢复回来。立即删文件 = 撤销后变空图。
//
// 方案：删节点时把文件 move 到 `<data_dir>/trash/<blob_key>`，撤销恢复时再 move 回来；
// trash 里的东西超过 7 天才真正删除。代价是磁盘会多占几天，换来"撤销永不丢图"。

pub const TRASH_KEEP_DAYS: u64 = 7;

pub fn trash_root(data_dir: &Path) -> PathBuf {
    data_dir.join("trash")
}

/// 把 blob 从 media 移进回收站（不销毁）。
pub fn trash_blob(data_dir: &Path, blob_key: &str) -> Result<bool, String> {
    let src = resolve_blob_path(data_dir, blob_key)?;
    if !src.exists() {
        return Ok(false);
    }
    let dst = trash_root(data_dir).join(blob_key);
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("建回收站目录失败: {e}"))?;
    }
    std::fs::rename(&src, &dst).map_err(|e| format!("移入回收站失败: {e}"))?;
    Ok(true)
}

/// 撤销恢复时把 blob 从回收站搬回 media。返回是否真的搬了。
pub fn restore_blob(data_dir: &Path, blob_key: &str) -> Result<bool, String> {
    let src = trash_root(data_dir).join(blob_key);
    if !src.exists() {
        return Ok(false);
    }
    let dst = resolve_blob_path(data_dir, blob_key)?;
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("建媒体目录失败: {e}"))?;
    }
    std::fs::rename(&src, &dst).map_err(|e| format!("从回收站恢复失败: {e}"))?;
    Ok(true)
}

/// 清掉回收站里超过 max_age_days 的文件，返回删除数量。
pub fn prune_trash(data_dir: &Path, max_age_days: u64) -> usize {
    fn walk(dir: &Path, cutoff: std::time::SystemTime, removed: &mut usize) {
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                walk(&path, cutoff, removed);
            } else if let Ok(meta) = entry.metadata() {
                if meta.modified().map(|t| t < cutoff).unwrap_or(false) {
                    if std::fs::remove_file(&path).is_ok() {
                        *removed += 1;
                    }
                }
            }
        }
    }
    let root = trash_root(data_dir);
    if !root.exists() {
        return 0;
    }
    let cutoff = std::time::SystemTime::now()
        .checked_sub(std::time::Duration::from_secs(max_age_days * 24 * 3600))
        .unwrap_or(std::time::UNIX_EPOCH);
    let mut removed = 0;
    walk(&root, cutoff, &mut removed);
    removed
}
