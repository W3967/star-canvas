// P012b：资产库 —— 跨画布复用的图片素材。
//
// 为什么单独一张表而不是挂节点：图片现在只活在节点上，想复用只能复制节点或重新导入。
// 资产独立存在，可以跨板拖用。
//
// 三条规矩（技术卡第四节）：
//   1. 文件放 `<dataDir>/media/_assets/`，用下划线开头，和 boardId（数字开头）区分开；
//   2. **拖到画布是复制不是引用**：新节点拿到自己的 `<boardId>/<nodeId>.<ext>`，
//      所以删资产不影响已有节点，删节点也不影响资产；
//   3. 画布的媒体回收（db::collect_blob_keys / blob_keys_in_use）只查 nodes 表，
//      assets 的 blob 天然不在候选里，不会被误删。
//
// 删除进回收站（media::trash_blob），和画布节点一致 —— 删错了 7 天内还能捞回来。
use crate::db::{self, CanvasNode, Db};
use crate::media;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// 资产媒体目录名。下划线开头，避免和 boardId 冲突。
pub const ASSET_DIR: &str = "_assets";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Asset {
    pub id: String,
    pub title: String,
    /// 相对 media 目录：`_assets/<id>.<ext>`
    pub blob_key: String,
    /// 相对 media 目录：`_assets/thumb/<id>.webp`；生成失败时为 None（前端退回原图）
    pub thumb_key: Option<String>,
    pub mime: String,
    pub natural_w: Option<i64>,
    pub natural_h: Option<i64>,
    pub tags: Vec<String>,
    pub created_at: i64,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn new_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    format!("a{:x}-{:x}", now_ms(), seq)
}

fn asset_dir(data_dir: &Path) -> PathBuf {
    media::media_root(data_dir).join(ASSET_DIR)
}

fn asset_thumb_dir(data_dir: &Path) -> PathBuf {
    asset_dir(data_dir).join("thumb")
}

const ASSET_COLS: &str =
    "id, title, blob_key, thumb_key, mime, natural_w, natural_h, tags, created_at";

fn map_asset(r: &rusqlite::Row<'_>) -> rusqlite::Result<Asset> {
    let tags_raw: String = r.get(7)?;
    Ok(Asset {
        id: r.get(0)?,
        title: r.get(1)?,
        blob_key: r.get(2)?,
        thumb_key: r.get(3)?,
        mime: r.get(4)?,
        natural_w: r.get(5)?,
        natural_h: r.get(6)?,
        tags: serde_json::from_str(&tags_raw).unwrap_or_default(),
        created_at: r.get(8)?,
    })
}

pub fn list(conn: &rusqlite::Connection) -> Result<Vec<Asset>, String> {
    let sql = format!("SELECT {ASSET_COLS} FROM assets ORDER BY created_at DESC");
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| map_asset(r))
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

pub fn get(conn: &rusqlite::Connection, id: &str) -> Result<Option<Asset>, String> {
    let sql = format!("SELECT {ASSET_COLS} FROM assets WHERE id=?1");
    conn.query_row(&sql, params![id], |r| map_asset(r))
        .optional()
        .map_err(|e| e.to_string())
}

/// 导入一张图片进资产库：原图落 `_assets/`，缩略图落 `_assets/thumb/`，再插一行。
pub fn insert(
    conn: &rusqlite::Connection,
    data_dir: &Path,
    title: String,
    filename: &str,
    mime: String,
    bytes: &[u8],
    natural_w: Option<i64>,
    natural_h: Option<i64>,
) -> Result<Asset, String> {
    if bytes.is_empty() {
        return Err("资产内容是空的".to_string());
    }
    let id = new_id();
    let ext = media::guess_ext(Some(&mime), Some(filename));
    let dir = asset_dir(data_dir);
    std::fs::create_dir_all(&dir).map_err(|e| format!("建资产目录失败: {e}"))?;
    let name = format!("{id}.{ext}");
    std::fs::write(dir.join(&name), bytes).map_err(|e| format!("写资产文件失败: {e}"))?;
    let blob_key = format!("{ASSET_DIR}/{name}");

    // 缩略图生成失败不算导入失败：资产照样能用，只是网格里显示原图（慢一点）。
    let thumb_key = match media::make_thumbnail(bytes, media::THUMB_MAX_DIM) {
        Ok(thumb) => {
            let tdir = asset_thumb_dir(data_dir);
            std::fs::create_dir_all(&tdir).map_err(|e| format!("建资产缩略图目录失败: {e}"))?;
            let tname = format!("{id}.webp");
            std::fs::write(tdir.join(&tname), &thumb)
                .map_err(|e| format!("写资产缩略图失败: {e}"))?;
            Some(format!("{ASSET_DIR}/thumb/{tname}"))
        }
        Err(_) => None,
    };

    let asset = Asset {
        id,
        title,
        blob_key,
        thumb_key,
        mime,
        natural_w,
        natural_h,
        tags: Vec::new(),
        created_at: now_ms(),
    };
    conn.execute(
        "INSERT INTO assets (id, title, blob_key, thumb_key, mime, natural_w, natural_h, tags, created_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
        params![
            asset.id,
            asset.title,
            asset.blob_key,
            asset.thumb_key,
            asset.mime,
            asset.natural_w,
            asset.natural_h,
            serde_json::to_string(&asset.tags).unwrap_or_else(|_| "[]".into()),
            asset.created_at
        ],
    )
    .map_err(|e| format!("写资产记录失败: {e}"))?;
    Ok(asset)
}

pub fn rename(conn: &rusqlite::Connection, id: &str, title: &str) -> Result<(), String> {
    let title = title.trim();
    if title.is_empty() {
        return Err("资产名不能为空".to_string());
    }
    let changed = conn
        .execute("UPDATE assets SET title=?2 WHERE id=?1", params![id, title])
        .map_err(|e| e.to_string())?;
    if changed == 0 {
        return Err("资产不存在".to_string());
    }
    Ok(())
}

pub fn set_tags(conn: &rusqlite::Connection, id: &str, tags: &[String]) -> Result<(), String> {
    let clean: Vec<String> = tags
        .iter()
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .collect();
    let raw = serde_json::to_string(&clean).map_err(|e| e.to_string())?;
    let changed = conn
        .execute("UPDATE assets SET tags=?2 WHERE id=?1", params![id, raw])
        .map_err(|e| e.to_string())?;
    if changed == 0 {
        return Err("资产不存在".to_string());
    }
    Ok(())
}

/// 删除资产：文件先进回收站，再删表行。表行没了就再也捞不回来（回收站只是延迟销毁）。
pub fn delete(conn: &rusqlite::Connection, data_dir: &Path, id: &str) -> Result<(), String> {
    let Some(asset) = get(conn, id)? else {
        return Ok(());
    };
    // 文件搬不动（比如已被人手工删掉）不该挡住删记录
    let _ = media::trash_blob(data_dir, &asset.blob_key);
    if let Some(thumb) = asset.thumb_key.as_deref() {
        let _ = media::trash_blob(data_dir, thumb);
    }
    conn.execute("DELETE FROM assets WHERE id=?1", params![id])
        .map_err(|e| format!("删资产记录失败: {e}"))?;
    Ok(())
}

/// 把资产拖到画布：**复制**文件和缩略图到该板的媒体目录，再建一个图片节点。
///
/// 返回新节点 id。尺寸由前端按自然宽高算好传进来（和 processFiles 的算法一致）。
pub fn add_to_board(
    conn: &rusqlite::Connection,
    data_dir: &Path,
    board_id: &str,
    asset_id: &str,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    connect_from_ids: &[String],
) -> Result<String, String> {
    let asset = get(conn, asset_id)?.ok_or_else(|| "资产不存在".to_string())?;
    let bytes = media::read_blob(data_dir, &asset.blob_key)?;
    let node_id = new_id();
    let ext = media::guess_ext(Some(&asset.mime), Some(&asset.blob_key));
    let original_key = media::save_original(data_dir, board_id, &node_id, &ext, &bytes)?;

    // 缩略图优先直接抄资产那份（省一次解码），抄不到再自己生成。
    let thumb_bytes = asset
        .thumb_key
        .as_deref()
        .and_then(|key| media::read_blob(data_dir, key).ok())
        .filter(|b| !b.is_empty())
        .or_else(|| media::make_thumbnail(&bytes, media::THUMB_MAX_DIM).ok());
    let thumb_key = match thumb_bytes {
        Some(thumb) => Some(media::save_thumbnail(data_dir, board_id, &node_id, &thumb)?),
        None => None,
    };

    let max_z: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(z),0) FROM nodes WHERE board_id=?1",
            params![board_id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let node = CanvasNode {
        id: node_id.clone(),
        board_id: board_id.to_string(),
        kind: "image".to_string(),
        title: asset.title.clone(),
        body: String::new(),
        status: None,
        x,
        y,
        w,
        h,
        z: max_z + 1,
        preset_key: None,
        image_blob_key: Some(original_key),
        thumb_blob_key: thumb_key,
        orig_filename: Some(
            asset
                .blob_key
                .rsplit('/')
                .next()
                .unwrap_or("asset.png")
                .to_string(),
        ),
        mime: Some(asset.mime.clone()),
        natural_w: asset.natural_w,
        natural_h: asset.natural_h,
        group_id: None,
        stack_id: None,
        stack_order: 0,
        locked: false,
        pin_color: None,
        task_id: None,
        prompt: None,
        ratio: None,
        ref_node_ids: vec![],
        checklist: None,
        duration_sec: None,
        poster_blob_key: None,
        generated_at: None,
    };
    db::upsert_node(conn, &node)?;
    for from in connect_from_ids {
        db::create_edge(conn, board_id, from, &node_id, "参考")?;
    }
    db::touch_board(conn, board_id, now_ms())?;
    Ok(node_id)
}

/// 给命令层用：把 `Db` 和连接一起拿，少写重复的 `let conn = db.lock()`。
pub fn list_of(db: &Db) -> Result<Vec<Asset>, String> {
    let conn = db.lock();
    list(&conn)
}
