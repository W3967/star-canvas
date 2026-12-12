// 星空画布 · Rust 核心
//
// P001：窗口、托盘、单实例、关窗到托盘。
// P002：SQLite 六表数据层、媒体目录、缩略图、备份 zip。
// P003 起才接画布引擎（前端）。
//
// 红线：Rust 侧永远不向外暴露 API Key；生成请求由 Rust 发（P007）。
pub mod assets;
pub mod backup;
pub mod chat;
pub mod comfy;
pub mod db;
pub mod doubao;
pub mod doubao_app;
pub mod gc;
pub mod media;
pub mod preset;
pub mod queue;
pub mod secrets;
pub mod settings;

use base64::Engine as _;
use db::{
    Board, BoardData, CanvasEdge, CanvasGroup, CanvasNode, ChatMessage, Db, GenTask,
};
use serde::Serialize;
use std::path::PathBuf;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager, State,
};

/// 全局状态：一个数据库连接 + 数据目录。
pub struct AppState {
    pub db: Db,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn new_id() -> String {
    // 不额外引 uuid crate：时间戳 + 计数器足够做单机唯一键
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{:x}-{:x}", now_ms(), seq)
}

// --- 画布板 ----------------------------------------------------------------

#[tauri::command]
fn list_boards(state: State<AppState>) -> Result<Vec<Board>, String> {
    let conn = state.db.lock();
    db::list_boards(&conn)
}

#[tauri::command]
fn create_board(state: State<AppState>, title: String) -> Result<Board, String> {
    let conn = state.db.lock();
    db::create_board(&conn, &new_id(), &title, now_ms())
}

#[tauri::command]
fn rename_board(state: State<AppState>, id: String, title: String) -> Result<(), String> {
    let conn = state.db.lock();
    db::rename_board(&conn, &id, &title, now_ms())
}

/// 库删除成功之后才删这块板的媒体目录。删库失败（最后一张、板不存在）不动媒体。
/// 媒体目录删失败只留孤儿目录，不把已经删掉的板救回来。
pub fn remove_board(database: &Db, id: &str) -> Result<(), String> {
    let result = {
        let conn = database.lock();
        db::delete_board(&conn, id)
    };
    if result.is_ok() {
        media::delete_board_media(&database.data_dir, id).ok();
    }
    result
}

#[tauri::command]
fn delete_board(state: State<AppState>, id: String) -> Result<(), String> {
    remove_board(&state.db, &id)
}

#[tauri::command]
fn get_board_data(state: State<AppState>, board_id: String) -> Result<BoardData, String> {
    let conn = state.db.lock();
    db::get_board_data(&conn, &board_id)
}

// --- 节点 / 连线 / 分组 -----------------------------------------------------

#[tauri::command]
fn upsert_node(state: State<AppState>, node: CanvasNode) -> Result<(), String> {
    let conn = state.db.lock();
    db::upsert_node(&conn, &node)?;
    db::touch_board(&conn, &node.board_id, now_ms())
}

#[tauri::command]
fn delete_nodes(state: State<AppState>, board_id: String, ids: Vec<String>) -> Result<usize, String> {
    let conn = state.db.lock();
    // 删库 + 把不再被引用的媒体移进回收站（撤销时能搬回来，见 gc.rs）
    let moved = gc::delete_nodes_with_gc(&conn, &state.db.data_dir, &board_id, &ids)?;
    db::touch_board(&conn, &board_id, now_ms())?;
    Ok(moved)
}

#[tauri::command]
fn upsert_edge(state: State<AppState>, edge: CanvasEdge) -> Result<(), String> {
    let conn = state.db.lock();
    db::upsert_edge(&conn, &edge)?;
    db::touch_board(&conn, &edge.board_id, now_ms())
}

#[tauri::command]
fn upsert_group(state: State<AppState>, group: CanvasGroup) -> Result<(), String> {
    let conn = state.db.lock();
    db::upsert_group(&conn, &group)?;
    db::touch_board(&conn, &group.board_id, now_ms())
}

#[tauri::command]
fn upsert_task(state: State<AppState>, task: GenTask) -> Result<(), String> {
    let conn = state.db.lock();
    db::upsert_task(&conn, &task)
}

#[tauri::command]
fn upsert_message(state: State<AppState>, message: ChatMessage) -> Result<(), String> {
    let conn = state.db.lock();
    db::upsert_message(&conn, &message)
}

// --- 媒体 ------------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SavedMedia {
    original_key: String,
    thumb_key: String,
    original_bytes: usize,
    thumb_bytes: usize,
}

/// 前端把原图/视频的 base64 传进来：落媒体目录 + 生成缩略图。
/// 返回两个 blob_key，前端再写进节点字段。
#[tauri::command]
fn save_media(
    state: State<AppState>,
    board_id: String,
    node_id: String,
    mime: Option<String>,
    filename: Option<String>,
    original_base64: String,
    thumb_base64: Option<String>,
) -> Result<SavedMedia, String> {
    let engine = base64::engine::general_purpose::STANDARD;
    let original = engine
        .decode(original_base64.as_bytes())
        .map_err(|e| format!("原图 base64 解码失败: {e}"))?;

    let ext = media::guess_ext(mime.as_deref(), filename.as_deref());
    let original_key =
        media::save_original(&state.db.data_dir, &board_id, &node_id, &ext, &original)?;

    // 前端若已用 canvas 生成缩略图就用它，否则 Rust 侧现做
    let thumb = match thumb_base64 {
        Some(ref b64) if !b64.is_empty() => engine
            .decode(b64.as_bytes())
            .map_err(|e| format!("缩略图 base64 解码失败: {e}"))?,
        _ => media::make_thumbnail(&original, media::THUMB_MAX_DIM)?,
    };
    let thumb_key = media::save_thumbnail(&state.db.data_dir, &board_id, &node_id, &thumb)?;

    Ok(SavedMedia {
        original_key,
        thumb_key,
        original_bytes: original.len(),
        thumb_bytes: thumb.len(),
    })
}

#[tauri::command]
fn read_media(state: State<AppState>, blob_key: String) -> Result<String, String> {
    let bytes = media::read_blob(&state.db.data_dir, &blob_key)?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

// --- 备份 ------------------------------------------------------------------

#[tauri::command]
fn export_backup(state: State<AppState>, dest: String) -> Result<backup::BackupInfo, String> {
    backup::export(&state.db, &PathBuf::from(dest), now_ms())
}

#[tauri::command]
fn import_backup(state: State<AppState>, src: String) -> Result<backup::BackupInfo, String> {
    backup::import(&state.db, &PathBuf::from(src), now_ms())
}

/// P009c：把节点的原图复制到用户选好的路径。
/// 前端先用系统保存框拿到 dest，这里只负责拷贝，不弹任何界面。
#[tauri::command]
fn save_original_to(
    state: State<AppState>,
    board_id: String,
    node_id: String,
    dest: String,
) -> Result<(), String> {
    let data_dir = state.db.data_dir.clone();
    let key = {
        let conn = state.db.lock();
        let node = db::get_node(&conn, &board_id, &node_id)?
            .ok_or_else(|| format!("节点 {node_id} 不存在"))?;
        node.image_blob_key
            .or(node.poster_blob_key)
            .ok_or_else(|| "这个节点没有原图".to_string())?
    };
    let src = media::resolve_blob_path(&data_dir, &key)?;
    std::fs::copy(&src, &dest).map_err(|e| format!("保存到 {dest} 失败: {e}"))?;
    Ok(())
}

/// P007B：写入豆包（火山方舟）密钥。只在 Rust 侧加密落盘，不回传前端。
#[tauri::command]
fn set_ark_key(state: State<AppState>, key: String) -> Result<(), String> {
    secrets::seal_ark(&state.db.data_dir, &key)
}

#[tauri::command]
fn ark_key_configured(state: State<AppState>) -> Result<bool, String> {
    Ok(secrets::ark_configured(&state.db.data_dir))
}

/// P008：设置（默认通道 + 日阈值）。密钥不在这里。
#[tauri::command]
fn get_settings(state: State<AppState>) -> Result<settings::Settings, String> {
    Ok(settings::load(&state.db.data_dir))
}

#[tauri::command]
fn save_settings(state: State<AppState>, settings: settings::Settings) -> Result<(), String> {
    settings::save(&state.db.data_dir, &settings)
}

/// P008：用量统计（最近 N 天，默认 30）。
#[tauri::command]
fn usage_stats(
    state: State<AppState>,
    days: Option<i64>,
) -> Result<settings::UsageStats, String> {
    settings::usage(&state.db, days.unwrap_or(30))
}

/// P008：写入 DeepSeek 密钥（设置页用），与 set_ark_key 对称。
#[tauri::command]
fn set_deepseek_key(state: State<AppState>, key: String) -> Result<(), String> {
    secrets::seal(&state.db.data_dir, &key)
}

#[tauri::command]
fn deepseek_key_configured(state: State<AppState>) -> Result<bool, String> {
    Ok(secrets::configured(&state.db.data_dir))
}

/// 调试/验收用：当前 schema 版本与各表行数。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DataStats {
    schema_version: i64,
    data_dir: String,
    tables: Vec<(String, i64)>,
}

#[tauri::command]
fn data_stats(state: State<AppState>) -> Result<DataStats, String> {
    let conn = state.db.lock();
    let mut tables = Vec::new();
    for table in ["boards", "nodes", "edges", "groups", "tasks", "messages"] {
        let n: i64 = conn
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
            .map_err(|e| format!("统计 {table} 失败: {e}"))?;
        tables.push((table.to_string(), n));
    }
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    Ok(DataStats {
        schema_version: version,
        data_dir: state.db.data_dir.to_string_lossy().to_string(),
        tables,
    })
}

// --- P003：前端 api.* 22 个方法的语义命令 -----------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Conversation {
    messages: Vec<ChatMessage>,
    tasks: Vec<GenTask>,
}

/// 取默认板；没有就建一个。前端 api 层不传 boardId，由这里兜底。
#[tauri::command]
fn ensure_default_board(state: State<AppState>) -> Result<Board, String> {
    let conn = state.db.lock();
    if let Some(board) = db::list_boards(&conn)?.into_iter().next() {
        return Ok(board);
    }
    db::create_board(&conn, &new_id(), "兰未晞 · 设定与星空裙", now_ms())
}

#[tauri::command]
fn get_conversation(state: State<AppState>, board_id: String) -> Result<Conversation, String> {
    let conn = state.db.lock();
    let (messages, tasks) = db::get_conversation(&conn, &board_id)?;
    Ok(Conversation { messages, tasks })
}

#[tauri::command]
fn update_node(
    state: State<AppState>,
    board_id: String,
    id: String,
    patch: serde_json::Value,
) -> Result<(), String> {
    let conn = state.db.lock();
    db::update_node_fields(&conn, &board_id, &id, &patch)?;
    db::touch_board(&conn, &board_id, now_ms())
}

#[tauri::command]
fn update_geometry(
    state: State<AppState>,
    board_id: String,
    items: Vec<serde_json::Value>,
) -> Result<(), String> {
    let conn = state.db.lock();
    db::update_geometry(&conn, &board_id, &items)?;
    db::touch_board(&conn, &board_id, now_ms())
}

#[tauri::command]
fn duplicate_nodes(
    state: State<AppState>,
    board_id: String,
    ids: Vec<String>,
    dx: f64,
    dy: f64,
) -> Result<Vec<String>, String> {
    let conn = state.db.lock();
    let created = db::duplicate_nodes(&conn, &board_id, &ids, dx, dy, &new_id)?;
    db::touch_board(&conn, &board_id, now_ms())?;
    Ok(created)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EdgeCreated {
    id: String,
    created: bool,
}

#[tauri::command]
fn create_edge(
    state: State<AppState>,
    board_id: String,
    from_id: String,
    to_id: String,
    label: String,
) -> Result<EdgeCreated, String> {
    let conn = state.db.lock();
    let (id, created) = db::create_edge(&conn, &board_id, &from_id, &to_id, &label)?;
    db::touch_board(&conn, &board_id, now_ms())?;
    Ok(EdgeCreated { id, created })
}

#[tauri::command]
fn update_edge(state: State<AppState>, id: String, label: String) -> Result<(), String> {
    let conn = state.db.lock();
    db::update_edge(&conn, &id, &label)
}

#[tauri::command]
fn delete_edge(state: State<AppState>, id: String) -> Result<(), String> {
    let conn = state.db.lock();
    db::delete_edge(&conn, &id)
}

#[tauri::command]
fn delete_group(state: State<AppState>, board_id: String, id: String) -> Result<(), String> {
    let conn = state.db.lock();
    db::delete_group(&conn, &board_id, &id)
}

#[tauri::command]
fn apply_layout(state: State<AppState>, board_id: String, args: serde_json::Value) -> Result<(), String> {
    let conn = state.db.lock();
    db::apply_layout(&conn, &board_id, &args)?;
    db::touch_board(&conn, &board_id, now_ms())
}

#[tauri::command]
fn update_stack(state: State<AppState>, board_id: String, args: serde_json::Value) -> Result<(), String> {
    let conn = state.db.lock();
    db::update_stack(&conn, &board_id, &args)?;
    db::touch_board(&conn, &board_id, now_ms())
}

#[tauri::command]
fn restore_board(
    state: State<AppState>,
    board_id: String,
    snapshot: serde_json::Value,
) -> Result<usize, String> {
    let conn = state.db.lock();
    // 恢复快照 + 把重新出现、但还在回收站的媒体搬回来
    let restored = gc::restore_board_with_gc(&conn, &state.db.data_dir, &board_id, &snapshot)?;
    db::touch_board(&conn, &board_id, now_ms())?;
    Ok(restored)
}

#[tauri::command]
fn create_text_node(
    state: State<AppState>,
    board_id: String,
    title: String,
    body: String,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    connect_from_ids: Vec<String>,
) -> Result<String, String> {
    let conn = state.db.lock();
    let id = new_id();
    let max_z: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(z),0) FROM nodes WHERE board_id=?1",
            rusqlite::params![board_id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let node = CanvasNode {
        id: id.clone(),
        board_id: board_id.clone(),
        kind: "text".into(),
        title,
        body,
        status: None,
        x, y, w, h,
        z: max_z + 1,
        preset_key: None,
        image_blob_key: None,
        thumb_blob_key: None,
        orig_filename: None,
        mime: None,
        natural_w: None,
        natural_h: None,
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
    db::upsert_node(&conn, &node)?;
    for from in connect_from_ids {
        db::create_edge(&conn, &board_id, &from, &id, "参考")?;
    }
    db::touch_board(&conn, &board_id, now_ms())?;
    Ok(id)
}

fn media_node(
    state: &AppState,
    board_id: &str,
    kind: &str,
    title: String,
    filename: String,
    mime: String,
    natural_w: i64,
    natural_h: i64,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    original_base64: String,
    thumb_base64: Option<String>,
    connect_from_ids: Vec<String>,
    duration_sec: Option<f64>,
    poster_base64: Option<String>,
) -> Result<String, String> {
    let engine = base64::engine::general_purpose::STANDARD;
    let original = engine
        .decode(original_base64.as_bytes())
        .map_err(|e| format!("原文件 base64 解码失败: {e}"))?;
    let node_id = new_id();
    let ext = media::guess_ext(Some(&mime), Some(&filename));
    let original_key = media::save_original(&state.db.data_dir, board_id, &node_id, &ext, &original)?;

    let thumb = match thumb_base64 {
        Some(b64) if !b64.is_empty() => engine
            .decode(b64.as_bytes())
            .map_err(|e| format!("缩略图解码失败: {e}"))?,
        _ => {
            if kind == "image" {
                media::make_thumbnail(&original, media::THUMB_MAX_DIM)?
            } else {
                let poster = poster_base64
                    .as_deref()
                    .and_then(|b| engine.decode(b.as_bytes()).ok())
                    .unwrap_or_default();
                if poster.is_empty() { Vec::new() } else { poster }
            }
        }
    };
    let thumb_key = if thumb.is_empty() {
        None
    } else {
        Some(media::save_thumbnail(&state.db.data_dir, board_id, &node_id, &thumb)?)
    };

    let conn = state.db.lock();
    let max_z: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(z),0) FROM nodes WHERE board_id=?1",
            rusqlite::params![board_id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let node = CanvasNode {
        id: node_id.clone(),
        board_id: board_id.to_string(),
        kind: kind.to_string(),
        title,
        body: String::new(),
        status: None,
        x, y, w, h,
        z: max_z + 1,
        preset_key: None,
        image_blob_key: Some(original_key),
        thumb_blob_key: thumb_key,
        orig_filename: Some(filename),
        mime: Some(mime),
        natural_w: Some(natural_w),
        natural_h: Some(natural_h),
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
        duration_sec,
        poster_blob_key: None,
        generated_at: None,
    };
    db::upsert_node(&conn, &node)?;
    for from in connect_from_ids {
        db::create_edge(&conn, board_id, &from, &node_id, "参考")?;
    }
    db::touch_board(&conn, board_id, now_ms())?;
    Ok(node_id)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn create_image_node(
    state: State<AppState>,
    board_id: String,
    title: String,
    filename: String,
    mime: String,
    natural_w: i64,
    natural_h: i64,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    original_base64: String,
    thumb_base64: Option<String>,
    connect_from_ids: Vec<String>,
) -> Result<String, String> {
    media_node(
        &state, &board_id, "image", title, filename, mime, natural_w, natural_h, x, y, w, h,
        original_base64, thumb_base64, connect_from_ids, None, None,
    )
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn create_video_node(
    state: State<AppState>,
    board_id: String,
    title: String,
    filename: String,
    mime: String,
    natural_w: i64,
    natural_h: i64,
    duration_sec: Option<f64>,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    original_base64: String,
    poster_base64: Option<String>,
    poster_mime: Option<String>,
    connect_from_ids: Vec<String>,
) -> Result<String, String> {
    let _ = poster_mime;
    media_node(
        &state, &board_id, "video", title, filename, mime, natural_w, natural_h, x, y, w, h,
        original_base64, None, connect_from_ids, duration_sec, poster_base64,
    )
}

#[tauri::command]
fn create_group(
    state: State<AppState>,
    board_id: String,
    title: String,
    color: String,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    node_ids: Vec<String>,
) -> Result<String, String> {
    let conn = state.db.lock();
    let id = new_id();
    db::upsert_group(
        &conn,
        &CanvasGroup {
            id: id.clone(),
            board_id: board_id.clone(),
            title,
            color,
            x, y, w, h,
            items: node_ids.clone(),
        },
    )?;
    for nid in node_ids {
        conn.execute(
            "UPDATE nodes SET group_id=?3 WHERE board_id=?1 AND id=?2",
            rusqlite::params![board_id, nid, id],
        )
        .map_err(|e| e.to_string())?;
    }
    db::touch_board(&conn, &board_id, now_ms())?;
    Ok(id)
}

#[tauri::command]
fn update_group(
    state: State<AppState>,
    board_id: String,
    id: String,
    patch: serde_json::Value,
) -> Result<(), String> {
    let conn = state.db.lock();
    let sql = "SELECT id, board_id, title, color, x, y, w, h, items FROM groups WHERE board_id=?1 AND id=?2";
    let base = conn
        .query_row(sql, rusqlite::params![board_id, id], |r| {
            Ok(CanvasGroup {
                id: r.get(0)?,
                board_id: r.get(1)?,
                title: r.get(2)?,
                color: r.get(3)?,
                x: r.get(4)?,
                y: r.get(5)?,
                w: r.get(6)?,
                h: r.get(7)?,
                items: serde_json::from_str(&r.get::<_, String>(8)?).unwrap_or_default(),
            })
        })
        .ok()
        .ok_or_else(|| format!("分组 {id} 不存在"))?;
    let mut value = serde_json::to_value(&base).map_err(|e| e.to_string())?;
    if let (Some(t), Some(p)) = (value.as_object_mut(), patch.as_object()) {
        for (k, v) in p { t.insert(k.clone(), v.clone()); }
    }
    let merged: CanvasGroup = serde_json::from_value(value).map_err(|e| e.to_string())?;
    db::upsert_group(&conn, &merged)
}

// --- 对话与任务（P003 只做落库；真实生成通道在 P006/P007）------------------

/// 异步命令走 Tauri 的 async 运行时，不占主线程。
/// HTTP 是阻塞的 ureq，放进 spawn_blocking，避免卡住异步运行时。
/// 数据库锁只在读上下文和写回复时拿，请求期间不持有（见 chat::send_chat）。
#[tauri::command]
async fn send_message(
    state: State<'_, AppState>,
    board_id: String,
    body: String,
    ref_node_ids: Vec<String>,
    mode: String,
    ratio: String,
    count: i64,
    duration_tier: String,
    wake: bool,
    // 生图通道：comfy（默认）/ doubao。P007B 起可扩展。
    channel: Option<String>,
    // P012c：卡片加号发起时传发起卡片 id，任务节点落它右侧 +80px
    anchor_node_id: Option<String>,
    // Tauri 注入，用于生成完成后弹系统通知
    app: tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    let db = state.db.clone();
    drop(state);
    tauri::async_runtime::spawn_blocking(move || {
        let _ = wake;
        if mode == "chat" {
            // 文本通道。图片/视频仍走下面的排队，不假装在生成。
            chat::send_chat(
                &db,
                &board_id,
                &body,
                &ref_node_ids,
                &chat::ChatConfig::from_env(),
            )
        } else {
            let enqueued = enqueue_media_message(
                &db,
                &board_id,
                &body,
                &ref_node_ids,
                &mode,
                &ratio,
                count,
                &duration_tier,
                channel.as_deref(),
                anchor_node_id.as_deref(),
            )?;
            // P007：图片任务投进后台队列——先返回给前端（状态是 pending），
            // 真正的生图在另一个 blocking 线程里跑，前端 4s 轮询看状态推进。
            if mode == "image" {
                if let Some(task_id) = enqueued.get("taskId").and_then(|v| v.as_str()) {
                    let task_id = task_id.to_string();
                    let db_task = db.clone();
                    let app_task = app.clone();
                    tauri::async_runtime::spawn_blocking(move || {
                        if let Err(err) = crate::queue::run_image_task(&db_task, &task_id, Some(app_task)) {
                            eprintln!("[queue] 任务 {task_id} 执行失败: {err}");
                        }
                    });
                }
            }
            Ok(enqueued)
        }
    })
    .await
    .map_err(|err| format!("发送被中断: {err}"))?
}

/// 图片/视频只建 pending 任务，wake_state 保持 queued。P007 才接生图。
///
/// `anchor_node_id`：P012c 的卡片加号生成传发起卡片；任务节点落它右侧 +80px，
/// 连线标签用「生成自」（上游产物喂下游）。对话抽屉发起传 None，维持原来的行为。
#[allow(clippy::too_many_arguments)]
pub fn enqueue_media_message(
    database: &Db,
    board_id: &str,
    body: &str,
    ref_node_ids: &[String],
    mode: &str,
    ratio: &str,
    count: i64,
    duration_tier: &str,
    channel: Option<&str>,
    anchor_node_id: Option<&str>,
) -> Result<serde_json::Value, String> {
    let conn = database.lock();
    let now = now_ms();
    let message_id = new_id();
    db::upsert_message(
        &conn,
        &ChatMessage {
            id: message_id.clone(),
            board_id: board_id.to_string(),
            role: "user".into(),
            body: body.to_string(),
            created_at: now,
            ref_node_ids: ref_node_ids.to_vec(),
            result_node_ids: vec![],
            task_id: None,
        },
    )?;

    let task_node_id = new_id();
    let max_z: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(z),0) FROM nodes WHERE board_id=?1",
            rusqlite::params![board_id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    // 有锚点就落在发起卡片右侧 +80；没有就是老行为 (0,0)。
    let (node_x, node_y) = match anchor_node_id {
        Some(id) => match db::get_node(&conn, board_id, id)? {
            Some(anchor) => (anchor.x + anchor.w + 80.0, anchor.y),
            None => (0.0, 0.0),
        },
        None => (0.0, 0.0),
    };
    let task_node = CanvasNode {
        id: task_node_id.clone(),
        board_id: board_id.to_string(),
        kind: "task".into(),
        title: body.chars().take(40).collect::<String>(),
        body: body.to_string(),
        status: None,
        x: node_x,
        y: node_y,
        w: if mode == "video" { 300.0 } else { 280.0 },
        h: if mode == "video" { 220.0 } else { 200.0 },
        z: max_z + 1,
        preset_key: None,
        image_blob_key: None,
        thumb_blob_key: None,
        orig_filename: None,
        mime: None,
        natural_w: None,
        natural_h: None,
        group_id: None,
        stack_id: None,
        stack_order: 0,
        locked: false,
        pin_color: None,
        task_id: None,
        prompt: Some(body.to_string()),
        ratio: Some(ratio.to_string()),
        ref_node_ids: ref_node_ids.to_vec(),
        checklist: None,
        duration_sec: if mode == "video" {
            Some(match duration_tier { "short" => 5.0, "long" => 15.0, _ => 10.0 })
        } else { None },
        poster_blob_key: None,
        generated_at: None,
    };
    db::upsert_node(&conn, &task_node)?;

    let task_id = new_id();
    db::upsert_task(
        &conn,
        &GenTask {
            id: task_id.clone(),
            board_id: board_id.to_string(),
            task_node_id: Some(task_node_id.clone()),
            status: "pending".into(),
            // 永远 queued：P003 没有任何生成通道，不许假装"已通知"
            wake_state: "queued".into(),
            media_type: if mode == "video" { "video".into() } else { "image".into() },
            ratio: Some(ratio.to_string()),
            duration_tier: if mode == "video" { Some(duration_tier.to_string()) } else { None },
            count,
            ref_node_ids: ref_node_ids.to_vec(),
            result_node_ids: vec![],
            error: None,
            // P007：默认走本机 ComfyUI；前端可指定 doubao
            provider: Some(channel.unwrap_or("comfy").to_string()),
            created_at: now,
            updated_at: now,
        },
    )?;
    // P012c：卡片加号建的下游用「生成自」；对话抽屉发起的仍是「参考」。
    let edge_label = if anchor_node_id.is_some() { "生成自" } else { "参考" };
    for from in ref_node_ids {
        db::create_edge(&conn, board_id, from, &task_node_id, edge_label)?;
    }
    db::touch_board(&conn, board_id, now)?;
    Ok(serde_json::json!({
        "taskNodeId": task_node_id,
        "taskId": task_id,
        "wakeState": "queued"
    }))
}

fn touch_task(
    conn: &rusqlite::Connection,
    task_id: &str,
    board_id: Option<&str>,
    sql_status: &str,
) -> Result<(), String> {
    let now = now_ms();
    let n = match board_id {
        Some(board_id) => conn.execute(
            &format!(
                "UPDATE tasks SET status=?2, error=NULL, wake_state='queued', updated_at=?3
                 WHERE id=?1 AND board_id=?4"
            ),
            rusqlite::params![task_id, sql_status, now, board_id],
        ),
        None => conn.execute(
            &format!(
                "UPDATE tasks SET status=?2, error=NULL, wake_state='queued', updated_at=?3
                 WHERE id=?1"
            ),
            rusqlite::params![task_id, sql_status, now],
        ),
    }
    .map_err(|e| e.to_string())?;
    if n == 0 {
        return Err("任务不存在".into());
    }
    Ok(())
}

#[tauri::command]
fn cancel_task(
    state: State<AppState>,
    task_id: String,
    board_id: Option<String>,
) -> Result<(), String> {
    let conn = state.db.lock();
    touch_task(&conn, &task_id, board_id.as_deref(), "cancelled")
}

#[tauri::command]
async fn retry_task(
    state: State<'_, AppState>,
    task_id: String,
    board_id: Option<String>,
    app: tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    let db = state.db.clone();
    drop(state);
    tauri::async_runtime::spawn_blocking(move || {
        {
            let conn = db.lock();
            touch_task(&conn, &task_id, board_id.as_deref(), "pending")?;
        }
        // P007：重试要真的重新投递进队列，不能只把状态改回 pending 就完事。
        let db_task = db.clone();
        let task_id_task = task_id.clone();
        tauri::async_runtime::spawn_blocking(move || {
            if let Err(err) = crate::queue::run_image_task(&db_task, &task_id_task, Some(app)) {
                eprintln!("[queue] 重试任务 {task_id_task} 失败: {err}");
            }
        });
        Ok(serde_json::json!({ "wakeState": "queued" }))
    })
    .await
    .map_err(|err| format!("重试被中断: {err}"))?
}

// --- 开发/验收辅助 ---------------------------------------------------------

/// 导入设定集压缩包，把这块板的节点/连线/分组换成 S1–S12 模板板。
///
/// 压缩包字节由前端在用户选完文件后传来（空画布按钮弹出系统文件框，不改 App.tsx）。
/// 板上已有的节点、连线、分组会被换掉；消息和任务记录保留。
/// 压缩包不合法时在写库前失败，原内容不动。
#[tauri::command]
fn seed_preset(
    state: State<AppState>,
    board_id: String,
    zip_base64: String,
) -> Result<serde_json::Value, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(zip_base64.as_bytes())
        .map_err(|e| format!("设定集压缩包解码失败: {e}"))?;
    if bytes.len() > 120 * 1024 * 1024 {
        return Err("设定集压缩包过大，已拒绝导入".into());
    }
    let tmp = state.db.data_dir.join(".preset-import.zip");
    std::fs::write(&tmp, &bytes).map_err(|e| format!("暂存设定集失败: {e}"))?;
    let result = {
        let conn = state.db.lock();
        preset::import_character_sheet(&conn, &state.db.data_dir, &board_id, &tmp)
    };
    let _ = std::fs::remove_file(&tmp);
    result?;
    Ok(serde_json::json!({ "ok": true }))
}

// --- P012b：资产库 ---------------------------------------------------------

/// 资产库列表。缩略图 URL 由前端按 blob_key 拼（和节点一致走 asset 协议）。
#[tauri::command]
fn list_assets(state: State<AppState>) -> Result<Vec<assets::Asset>, String> {
    assets::list_of(&state.db)
}

/// 导入一张图片进资产库。字节由前端在用户选完文件后以 base64 传来。
#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn import_asset(
    state: State<AppState>,
    title: String,
    filename: String,
    mime: String,
    original_base64: String,
    natural_w: Option<i64>,
    natural_h: Option<i64>,
) -> Result<assets::Asset, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(original_base64.as_bytes())
        .map_err(|e| format!("资产 base64 解码失败: {e}"))?;
    if bytes.len() > 30 * 1024 * 1024 {
        return Err("资产超过 30MB，先压缩一下再导入".into());
    }
    let conn = state.db.lock();
    assets::insert(
        &conn,
        &state.db.data_dir,
        title,
        &filename,
        mime,
        &bytes,
        natural_w,
        natural_h,
    )
}

#[tauri::command]
fn rename_asset(state: State<AppState>, id: String, title: String) -> Result<(), String> {
    let conn = state.db.lock();
    assets::rename(&conn, &id, &title)
}

#[tauri::command]
fn set_asset_tags(state: State<AppState>, id: String, tags: Vec<String>) -> Result<(), String> {
    let conn = state.db.lock();
    assets::set_tags(&conn, &id, &tags)
}

/// 删除资产：文件进回收站（7 天内可通过备份找回），表行立即删掉。
#[tauri::command]
fn delete_asset(state: State<AppState>, id: String) -> Result<(), String> {
    let conn = state.db.lock();
    assets::delete(&conn, &state.db.data_dir, &id)
}

/// 从资产库拖到画布：复制文件和缩略图，建一个图片节点，返回新节点 id。
#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn add_asset_to_board(
    state: State<AppState>,
    board_id: String,
    asset_id: String,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    connect_from_ids: Vec<String>,
) -> Result<String, String> {
    let conn = state.db.lock();
    assets::add_to_board(
        &conn,
        &state.db.data_dir,
        &board_id,
        &asset_id,
        x,
        y,
        w,
        h,
        &connect_from_ids,
    )
}

// --- P014：豆包客户端通道 ---------------------------------------------------

/// 客户端通道的当前状态（前端用来提示"豆包没开/没开调试口"）。
#[tauri::command]
fn doubao_app_status(state: State<AppState>) -> serde_json::Value {
    doubao_app::probe(&doubao_app::DoubaoAppConfig::from_env(&state.db.data_dir))
}

/// P015-③：把一句话扩写成完整的绘图提示词（用 DeepSeek）。
#[tauri::command]
fn enhance_prompt(state: State<AppState>, brief: String) -> Result<String, String> {
    chat::enhance_prompt(&state.db, &brief)
}

/// 生成 N 个测试节点，专门用于 P003 的 500 节点性能验收。
#[tauri::command]
fn bench_seed(state: State<AppState>, board_id: String, count: i64) -> Result<i64, String> {
    let conn = state.db.lock();
    let base_z: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(z),0) FROM nodes WHERE board_id=?1",
            rusqlite::params![board_id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    conn.execute_batch("BEGIN;").map_err(|e| e.to_string())?;
    let outcome = (|| -> Result<i64, String> {
        for i in 0..count {
            let col = i % 25;
            let row = i / 25;
            let node = CanvasNode {
                id: new_id(),
                board_id: board_id.clone(),
                kind: "text".into(),
                title: format!("性能节点 {i}"),
                body: format!("bench node {i}"),
                status: None,
                x: (col as f64) * 320.0,
                y: (row as f64) * 240.0,
                w: 280.0,
                h: 200.0,
                z: base_z + i + 1,
                preset_key: None,
                image_blob_key: None,
                thumb_blob_key: None,
                orig_filename: None,
                mime: None,
                natural_w: None,
                natural_h: None,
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
            db::upsert_node(&conn, &node)?;
        }
        Ok(count)
    })();
    match outcome {
        Ok(n) => {
            conn.execute_batch("COMMIT;").map_err(|e| e.to_string())?;
            Ok(n)
        }
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK;");
            Err(e)
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // 单实例：第二次启动直接唤回已有窗口，不新开一个进程。
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            reveal_main_window(app);
        }))
        // P007：生成完成/失败弹系统通知
        .plugin(tauri_plugin_notification::init())
        // P009c：下载原图走系统保存框
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            // ---- 数据目录：%APPDATA%/star-canvas ----
            let data_dir = app
                .path()
                .app_data_dir()
                .map_err(|e| format!("取应用数据目录失败: {e}"))?;
            let database = Db::open(&data_dir)?;
            // 环境变量里的 DeepSeek 密钥封存后从进程环境去掉，不进日志、不进前端。
            secrets::seal_from_env(&data_dir);
            // P007B：豆包（火山方舟）密钥同样处理
            secrets::seal_ark_from_env(&data_dir);
            // 启动时清掉回收站里超过 7 天的媒体（P004）
            let pruned = gc::startup_prune(&data_dir);
            if pruned > 0 {
                eprintln!("[gc] 回收站清理 {pruned} 个过期文件");
            }
            // P007：把上次没跑完的生图任务重新排上（进程死掉时卡在 generating 的也重跑）
            let db_resume = database.clone();
            let app_resume = app.handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                match crate::queue::resume_pending(&db_resume, Some(app_resume)) {
                    Ok(n) if n > 0 => eprintln!("[queue] 恢复 {n} 个未完成的任务"),
                    Err(err) => eprintln!("[queue] 恢复任务失败: {err}"),
                    _ => {}
                }
            });
            let db_watch = database.clone();
            app.manage(AppState { db: database });
            // 界面自刷新：数据库文件被谁改了都通知前端一声（MCP / 后台任务 / 另一个进程）
            spawn_data_watcher(app.handle().clone(), db_watch.data_dir.clone());

            let show_item = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出星空画布", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &quit_item])?;

            let mut builder = TrayIconBuilder::new()
                .menu(&menu)
                .show_menu_on_left_click(false)
                .tooltip("星空画布")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => reveal_main_window(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        reveal_main_window(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                builder = builder.icon(icon.clone());
            }
            builder.build(app)?;

            Ok(())
        })
        // 点关闭按钮 = 收进托盘继续跑（P007 起生成任务要在后台继续）。
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            list_boards,
            create_board,
            rename_board,
            delete_board,
            get_board_data,
            upsert_node,
            delete_nodes,
            upsert_edge,
            upsert_group,
            upsert_task,
            upsert_message,
            save_media,
            read_media,
            export_backup,
            import_backup,
            data_stats,
            set_ark_key,
            ark_key_configured,
            get_settings,
            save_settings,
            usage_stats,
            set_deepseek_key,
            deepseek_key_configured,
            save_original_to,
            // P003：前端 api.* 语义命令
            ensure_default_board,
            get_conversation,
            update_node,
            update_geometry,
            duplicate_nodes,
            create_edge,
            update_edge,
            delete_edge,
            delete_group,
            apply_layout,
            update_stack,
            restore_board,
            create_text_node,
            create_image_node,
            create_video_node,
            create_group,
            update_group,
            send_message,
            cancel_task,
            retry_task,
            bench_seed,
            seed_preset,
            // P012b：资产库
            list_assets,
            import_asset,
            rename_asset,
            set_asset_tags,
            delete_asset,
            add_asset_to_board,
            // P014：豆包客户端通道
            doubao_app_status,
            // P015-③：AI 帮写提示词
            enhance_prompt,
        ])
        .run(tauri::generate_context!())
        .expect("星空画布启动失败");
}

fn reveal_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// 数据文件变化监听（界面自刷新）。
///
/// 以前 MCP server 或后台任务写完数据库，界面要切板/重启才看得见 —— 因为
/// 前端只在 React Query 失效时才重新拉数据，而「另一个进程写了 SQLite」这件事
/// 它根本不知道。
///
/// 做法：轮询数据库文件的 (mtime, size)。WAL 模式下任何写入都会落到
/// `star-canvas.sqlite3-wal`，所以不管谁写的（MCP、另一个进程、本进程的后台
/// 线程），文件都会动一下。变了就往前端发 `data-changed`。
///
/// 只读文件元数据，1.2 秒一次，开销可以忽略。用轮询而不是 notify 是为了不引新依赖。
/// 自己写库引起的抖动由前端侧过滤（本地刚有 mutation 就不刷）。
fn spawn_data_watcher(app: tauri::AppHandle, data_dir: PathBuf) {
    use std::time::{Duration, SystemTime};

    fn stamp(path: &std::path::Path) -> (u128, u64) {
        match std::fs::metadata(path) {
            Ok(meta) => {
                let ms = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis())
                    .unwrap_or(0);
                (ms, meta.len())
            }
            Err(_) => (0, 0),
        }
    }

    let main_db = data_dir.join("star-canvas.sqlite3");
    let wal = data_dir.join("star-canvas.sqlite3-wal");

    std::thread::spawn(move || {
        let mut last = (stamp(&main_db), stamp(&wal));
        loop {
            std::thread::sleep(Duration::from_millis(1200));
            let now = (stamp(&main_db), stamp(&wal));
            if now == last {
                continue;
            }
            last = now;
            // 带上时间戳，前端只当成一个「有变化」的信号
            let _ = app.emit("data-changed", serde_json::json!({ "at": now_ms() }));
        }
    });
}
