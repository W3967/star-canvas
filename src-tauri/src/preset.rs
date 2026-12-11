// 星空画布 · P005 模板板导入
//
// 设定集压缩包 → 14 个节点 + 5 个分组 + 12 条血缘。
// 节点文案、分组名和配色跟 mockBackend.buildPresetBoard / App.tsx computeArrange
// 对齐（口径以源码通读笔记第六节为准：设定集文本节点必有，不是提示词骨架）。
//
// 压缩包只提供 12 张 PNG。标题、锁定清单、参考关系说明、分组和连线是程序里的
// 固定内容，不从包里的 Markdown 读——这样仓库根目录、assets/ 子目录、
// GitHub「Download ZIP」多出来的那一层目录都能导入，多出来的 README / PDF 忽略。
//
// 原图不进库：字节落到 media/<boardId>/preset-*.png，缩略图用现有的
// make_thumbnail（最长边 720 的无损 webp）。节点高度按原图像素比例算。
use crate::db::{self, CanvasEdge, CanvasGroup, CanvasNode};
use crate::media;
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};

const TITLE_STRIP: f64 = 34.0;
const NODE_W: f64 = 260.0;
const TEXT_W: f64 = 340.0;
const GROUP_PAD: f64 = 30.0;
const GROUP_TITLE_H: f64 = 48.0;
const GROUP_GAP: f64 = 36.0;
const COLUMN_GAP: f64 = 300.0;
const MIDDLE_ROW_MAX: f64 = 1720.0;

/// 单张图上限。设定集 12 张合计约 25MB，40MB 足够，也挡住把压缩包当容器塞大文件。
const MAX_ENTRY_BYTES: u64 = 40 * 1024 * 1024;
/// 解压后合计上限。只累计我们真正读入内存的条目。
const MAX_TOTAL_BYTES: usize = 120 * 1024 * 1024;

struct SheetSpec {
    key: &'static str,
    filename: &'static str,
    title: &'static str,
    /// None 表示文本节点不会走到这里；图片节点必有。
    status: &'static str,
}

const SHEETS: &[SheetSpec] = &[
    SheetSpec {
        key: "s1",
        filename: "S1_half.png",
        title: "S1 半身主图 · 基准",
        status: "baseline",
    },
    SheetSpec {
        key: "s2",
        filename: "S2_full.png",
        title: "S2 全身",
        status: "candidate",
    },
    SheetSpec {
        key: "s3",
        filename: "S3_turnaround.png",
        title: "S3 三视图",
        status: "candidate",
    },
    SheetSpec {
        key: "s4",
        filename: "S4_faces.png",
        title: "S4 表情",
        status: "candidate",
    },
    SheetSpec {
        key: "s5",
        filename: "S5_winter.png",
        title: "S5 冬日",
        status: "candidate",
    },
    SheetSpec {
        key: "s6",
        filename: "S6_indoor.png",
        title: "S6 室内",
        status: "candidate",
    },
    SheetSpec {
        key: "s7",
        filename: "S7_indoor_bust.png",
        title: "S7 室内半身",
        status: "candidate",
    },
    SheetSpec {
        key: "s8",
        filename: "S8_gothic.png",
        title: "S8 猫耳哥特",
        status: "candidate",
    },
    SheetSpec {
        key: "s9",
        filename: "S9_gothic_kneel.png",
        title: "S9 哥特跪姿",
        status: "candidate",
    },
    SheetSpec {
        key: "s10",
        filename: "S10_detail_clothing.png",
        title: "S10 服装拆解",
        status: "candidate",
    },
    SheetSpec {
        key: "s11",
        filename: "S11_detail_accessories.png",
        title: "S11 配饰拆解",
        status: "candidate",
    },
    SheetSpec {
        key: "s12",
        filename: "S12_detail_eyes.png",
        title: "S12 眼部拆解",
        status: "candidate",
    },
];

const LABEL_TITLE: &str = "S1–S12 设定集 · v1.3.1";
const LABEL_BODY: &str = "\
S1 半身主图是唯一外形基准。\n\
S2 全身 · S3 三视图 · S4 表情 —— 参考 S1。\n\
S5–S9 服装差分 —— 参考 S1 的脸与 S2 的比例。\n\
S10–S12 局部拆解 —— 参考 S1 的发饰、服饰与眼部。";

const CHECKLIST_TITLE: &str = "锁定清单 · 兰未晞";
const CHECKLIST_ITEMS: &[&str] = &[
    "银白渐变紫发",
    "紫罗兰星芒瞳",
    "M 只在四处",
    "腰封无字",
    "面部无痣",
    "八芒星胸针",
    "右腕星光手链",
    "约7.5头身",
];

struct MiddleGroup {
    id: &'static str,
    title: &'static str,
    color: &'static str,
    keys: &'static [&'static str],
}

const MIDDLE: &[MiddleGroup] = &[
    MiddleGroup {
        id: "preset-group-core",
        title: "核心设定 S2–S4",
        color: "#9b8cf2",
        keys: &["s2", "s3", "s4"],
    },
    MiddleGroup {
        id: "preset-group-costume",
        title: "服装差分 S5–S9",
        color: "#7fb3e8",
        keys: &["s5", "s6", "s7", "s8", "s9"],
    },
    MiddleGroup {
        id: "preset-group-detail",
        title: "局部拆解 S10–S12",
        color: "#8fd0a8",
        keys: &["s10", "s11", "s12"],
    },
];

struct DecodedSheet {
    spec_index: usize,
    bytes: Vec<u8>,
    thumb: Vec<u8>,
    natural_w: u32,
    natural_h: u32,
}

struct Geom {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    group_id: String,
}

/// 把一份设定集 zip 导入到 `board_id` 这块板。
///
/// 成功时这块板上的节点、连线和分组被整表换成模板板（14 节点、12 连线、5 分组）。
/// 对话消息和生成任务记录不动。压缩包不合法时，在写库之前就返回，板上原内容保持原样。
/// 再导一次不会叠出第二套：结果仍是这一套固定 id 的模板节点。
pub fn import_character_sheet(
    conn: &Connection,
    data_dir: &Path,
    board_id: &str,
    zip_path: &Path,
) -> Result<(), String> {
    import_character_sheet_placing(conn, data_dir, board_id, zip_path, None)
}

/// 与 `import_character_sheet` 相同，但在成功落位 `fail_promote_after` 个文件后，
/// 下一个落位故意失败。失败时库和媒体都回到调用前。只给测试用。
pub fn import_character_sheet_fail_promote_after(
    conn: &Connection,
    data_dir: &Path,
    board_id: &str,
    zip_path: &Path,
    fail_promote_after: usize,
) -> Result<(), String> {
    import_character_sheet_placing(conn, data_dir, board_id, zip_path, Some(fail_promote_after))
}

fn import_character_sheet_placing(
    conn: &Connection,
    data_dir: &Path,
    board_id: &str,
    zip_path: &Path,
    fail_promote_after: Option<usize>,
) -> Result<(), String> {
    let exists: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM boards WHERE id=?1",
            params![board_id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if exists == 0 {
        return Err(format!("画布 {board_id} 不存在"));
    }
    if !zip_path.is_file() {
        return Err(format!("找不到设定集压缩包: {}", zip_path.display()));
    }

    let decoded = read_sheet(zip_path)?;
    // 节点/连线/分组的 id 是全局主键。第一张板沿用 P005 的 preset-s1 这套；
    // 别的板若这些 id 已被占用，就用带本板 id 的新键，避免 upsert 改到别人的行。
    let ids = resolve_sheet_ids(conn, board_id)?;
    let (nodes, edges, groups) = build_board(board_id, &decoded, &ids);

    // 先把新文件写到旁边，再挪开旧文件、把新文件落到最终路径，最后才提交数据库。
    // 落位或提交任何一步失败，都把媒体和库都退回调用前。
    let mut files = match stage_new_files(data_dir, board_id, &decoded, &ids) {
        Ok(files) => files,
        Err(err) => return Err(err),
    };
    if let Err(err) = place_files(&mut files, fail_promote_after) {
        return Err(err);
    }

    if let Err(err) = conn.execute_batch("BEGIN IMMEDIATE") {
        let _ = undo_placement(&mut files);
        return Err(format!("开始导入事务失败: {err}"));
    }
    let old_keys = match replace_canvas(conn, board_id, &nodes, &edges, &groups) {
        Ok(keys) => keys,
        Err(err) => {
            let _ = conn.execute_batch("ROLLBACK;");
            let _ = undo_placement(&mut files);
            return Err(err);
        }
    };
    if let Err(err) = conn.execute_batch("COMMIT") {
        let _ = conn.execute_batch("ROLLBACK;");
        let _ = undo_placement(&mut files);
        return Err(format!("提交导入失败: {err}"));
    }

    discard_backups(&files);
    let new_keys = blob_keys_of(&nodes);
    for key in old_keys {
        if new_keys.contains(&key) {
            continue;
        }
        // 模板文件已经在最终路径上；这里只搬走不再被引用的用户媒体。
        media::trash_blob(data_dir, &key)?;
    }
    Ok(())
}

fn legacy_node_id(key: &str) -> String {
    format!("preset-{key}")
}

/// 一块板自己的模板 id。节点、连线、分组三张表的主键都是全局的，
/// 所以第二块板不能再写 `preset-s1`，否则 ON CONFLICT 只改到第一块板的行，
/// 而且不会改 `board_id`。
struct SheetIds {
    node: HashMap<String, String>,
    group: HashMap<String, String>,
    edge: HashMap<String, String>,
}

impl SheetIds {
    fn node(&self, key: &str) -> &str {
        self.node.get(key).map(String::as_str).expect("preset node id")
    }
    fn group(&self, legacy: &str) -> &str {
        self.group.get(legacy).map(String::as_str).expect("preset group id")
    }
    fn edge(&self, legacy: &str) -> &str {
        self.edge.get(legacy).map(String::as_str).expect("preset edge id")
    }
}

fn resolve_sheet_ids(conn: &Connection, board_id: &str) -> Result<SheetIds, String> {
    let mut ids = SheetIds {
        node: HashMap::new(),
        group: HashMap::new(),
        edge: HashMap::new(),
    };
    for spec in SHEETS {
        ids.node.insert(spec.key.to_string(), resolve_image_node(conn, board_id, spec.key)?);
    }
    ids.node.insert(
        "label".into(),
        resolve_text_node(conn, board_id, "label", LABEL_TITLE)?,
    );
    ids.node.insert(
        "checklist".into(),
        resolve_text_node(conn, board_id, "checklist", CHECKLIST_TITLE)?,
    );

    ids.group.insert(
        "preset-group-base".into(),
        resolve_group(conn, board_id, "preset-group-base", "基准与锁定")?,
    );
    for group in MIDDLE {
        ids.group.insert(
            group.id.to_string(),
            resolve_group(conn, board_id, group.id, group.title)?,
        );
    }
    ids.group.insert(
        "preset-group-results".into(),
        resolve_group(conn, board_id, "preset-group-results", "生成结果")?,
    );

    let s1 = ids.node("s1").to_string();
    let checklist = ids.node("checklist").to_string();
    for spec in SHEETS.iter().skip(1) {
        let legacy = format!("preset-edge-s1-{}", spec.key);
        let to_id = ids.node(spec.key).to_string();
        let id = resolve_edge(conn, board_id, &legacy, &s1, &to_id, "参考")?;
        ids.edge.insert(legacy, id);
    }
    let lock = resolve_edge(conn, board_id, "preset-edge-lock", &checklist, &s1, "锁定")?;
    ids.edge.insert("preset-edge-lock".into(), lock);
    Ok(ids)
}

fn resolve_image_node(conn: &Connection, board_id: &str, key: &str) -> Result<String, String> {
    if let Some(id) = query_string(
        conn,
        "SELECT id FROM nodes WHERE board_id=?1 AND preset_key=?2",
        &[board_id, key],
    )? {
        return Ok(id);
    }
    let legacy = legacy_node_id(key);
    claim_id(conn, "nodes", board_id, &legacy)
}

fn resolve_text_node(
    conn: &Connection,
    board_id: &str,
    key: &str,
    title: &str,
) -> Result<String, String> {
    let legacy = legacy_node_id(key);
    if let Some(id) = query_string(
        conn,
        "SELECT id FROM nodes WHERE board_id=?1 AND id=?2",
        &[board_id, &legacy],
    )? {
        return Ok(id);
    }
    if let Some(id) = query_string(
        conn,
        "SELECT id FROM nodes WHERE board_id=?1 AND kind='text' AND title=?2",
        &[board_id, title],
    )? {
        return Ok(id);
    }
    claim_id(conn, "nodes", board_id, &legacy)
}

fn resolve_group(
    conn: &Connection,
    board_id: &str,
    legacy: &str,
    title: &str,
) -> Result<String, String> {
    if let Some(id) = query_string(
        conn,
        "SELECT id FROM groups WHERE board_id=?1 AND id=?2",
        &[board_id, legacy],
    )? {
        return Ok(id);
    }
    if let Some(id) = query_string(
        conn,
        "SELECT id FROM groups WHERE board_id=?1 AND title=?2",
        &[board_id, title],
    )? {
        return Ok(id);
    }
    claim_id(conn, "groups", board_id, legacy)
}

fn resolve_edge(
    conn: &Connection,
    board_id: &str,
    legacy: &str,
    from_id: &str,
    to_id: &str,
    label: &str,
) -> Result<String, String> {
    if let Some(id) = query_string(
        conn,
        "SELECT id FROM edges WHERE board_id=?1 AND from_id=?2 AND to_id=?3 AND label=?4",
        &[board_id, from_id, to_id, label],
    )? {
        return Ok(id);
    }
    if let Some(id) = query_string(
        conn,
        "SELECT id FROM edges WHERE board_id=?1 AND id=?2",
        &[board_id, legacy],
    )? {
        return Ok(id);
    }
    claim_id(conn, "edges", board_id, legacy)
}

/// 这套 legacy id 还没人用，或已经属于这块板，就继续用它（P005 已导入的板重导仍是 preset-s1）。
/// 被别的板占了就加上本板 id，避免主键冲突把行改到别人头上。
fn claim_id(conn: &Connection, table: &str, board_id: &str, legacy: &str) -> Result<String, String> {
    let owner = match table {
        "nodes" => query_string(conn, "SELECT board_id FROM nodes WHERE id=?1", &[legacy])?,
        "edges" => query_string(conn, "SELECT board_id FROM edges WHERE id=?1", &[legacy])?,
        "groups" => query_string(conn, "SELECT board_id FROM groups WHERE id=?1", &[legacy])?,
        _ => return Err(format!("未知表 {table}")),
    };
    match owner {
        Some(owner) if owner != board_id => Ok(format!("{legacy}--{board_id}")),
        _ => Ok(legacy.to_string()),
    }
}

fn query_string(conn: &Connection, sql: &str, params: &[&str]) -> Result<Option<String>, String> {
    let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
    stmt.query_row(rusqlite::params_from_iter(params.iter()), |row| row.get(0))
        .optional()
        .map_err(|e| e.to_string())
}

fn media_path(data_dir: &Path, board_id: &str, rel: &str) -> PathBuf {
    let mut path = data_dir.join("media").join(board_id);
    for part in rel.split('/') {
        path.push(part);
    }
    path
}

struct PlacedFile {
    staging: PathBuf,
    final_path: PathBuf,
    backup: Option<PathBuf>,
    moved_aside: bool,
    promoted: bool,
}

fn sidecar(final_path: &Path, suffix: &str) -> PathBuf {
    let mut name = final_path
        .file_name()
        .unwrap_or_default()
        .to_os_string();
    name.push(suffix);
    final_path.with_file_name(name)
}

fn stage_new_files(
    data_dir: &Path,
    board_id: &str,
    decoded: &[DecodedSheet],
    ids: &SheetIds,
) -> Result<Vec<PlacedFile>, String> {
    let mut files = Vec::with_capacity(decoded.len() * 2);
    let mut staged: Vec<PathBuf> = Vec::new();
    let outcome = (|| -> Result<(), String> {
        for sheet in decoded {
            let spec = &SHEETS[sheet.spec_index];
            let node_id = ids.node(spec.key);
            let pairs = [
                (
                    media_path(data_dir, board_id, &format!("{node_id}.png")),
                    sheet.bytes.as_slice(),
                ),
                (
                    media_path(data_dir, board_id, &format!("thumb/{node_id}.webp")),
                    sheet.thumb.as_slice(),
                ),
            ];
            for (final_path, bytes) in pairs {
                let staging = write_staging(&final_path, bytes)?;
                staged.push(staging.clone());
                files.push(PlacedFile {
                    staging,
                    final_path,
                    backup: None,
                    moved_aside: false,
                    promoted: false,
                });
            }
        }
        Ok(())
    })();
    if let Err(err) = outcome {
        for path in staged {
            let _ = fs::remove_file(path);
        }
        return Err(err);
    }
    Ok(files)
}

fn write_staging(final_path: &Path, bytes: &[u8]) -> Result<PathBuf, String> {
    if let Some(parent) = final_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("建媒体目录失败: {e}"))?;
    }
    let staging = sidecar(final_path, ".importing");
    fs::write(&staging, bytes).map_err(|e| format!("写媒体失败: {e}"))?;
    Ok(staging)
}

/// 旧文件先挪到 `.preset-bak`，新文件再落到最终路径。
/// 任一步失败都把已经动过的文件搬回去，调用方看到错误时媒体与调用前一致。
fn place_files(files: &mut [PlacedFile], fail_after: Option<usize>) -> Result<(), String> {
    let mut aside_error: Option<String> = None;
    for file in files.iter_mut() {
        match move_aside(&file.final_path) {
            Ok(backup) => {
                file.backup = backup;
                file.moved_aside = true;
            }
            Err(err) => {
                aside_error = Some(err);
                break;
            }
        }
    }
    if let Some(err) = aside_error {
        let _ = undo_placement(files);
        return Err(err);
    }

    let mut promote_error: Option<String> = None;
    for (index, file) in files.iter_mut().enumerate() {
        if fail_after == Some(index) {
            promote_error = Some("文件落位失败".into());
            break;
        }
        match fs::rename(&file.staging, &file.final_path) {
            Ok(()) => file.promoted = true,
            Err(err) => {
                promote_error = Some(format!("替换媒体失败: {err}"));
                break;
            }
        }
    }
    if let Some(err) = promote_error {
        let _ = undo_placement(files);
        return Err(err);
    }
    Ok(())
}

fn move_aside(final_path: &Path) -> Result<Option<PathBuf>, String> {
    let backup = sidecar(final_path, ".preset-bak");
    if backup.exists() && !final_path.exists() {
        fs::rename(&backup, final_path).map_err(|e| format!("恢复残留媒体失败: {e}"))?;
    } else if backup.exists() {
        fs::remove_file(&backup).map_err(|e| format!("清理残留备份失败: {e}"))?;
    }
    if !final_path.exists() {
        return Ok(None);
    }
    fs::rename(final_path, &backup).map_err(|e| format!("挪开原媒体失败: {e}"))?;
    Ok(Some(backup))
}

fn undo_placement(files: &mut [PlacedFile]) -> Result<(), String> {
    let mut error: Option<String> = None;
    for file in files.iter_mut().rev() {
        if file.promoted && file.final_path.exists() {
            if let Err(err) = fs::remove_file(&file.final_path) {
                error.get_or_insert(format!("回滚新媒体失败: {err}"));
            }
        }
        file.promoted = false;
        if let Some(backup) = file.backup.take() {
            if backup.exists() {
                if file.final_path.exists() {
                    let _ = fs::remove_file(&file.final_path);
                }
                if let Err(err) = fs::rename(&backup, &file.final_path) {
                    error.get_or_insert(format!("恢复原媒体失败: {err}"));
                }
            }
        }
        file.moved_aside = false;
        if file.staging.exists() {
            let _ = fs::remove_file(&file.staging);
        }
    }
    match error {
        Some(err) => Err(err),
        None => Ok(()),
    }
}

fn discard_backups(files: &[PlacedFile]) {
    for file in files {
        if let Some(backup) = &file.backup {
            let _ = fs::remove_file(backup);
        }
    }
}

fn blob_keys_of(nodes: &[CanvasNode]) -> HashSet<String> {
    let mut set = HashSet::new();
    for node in nodes {
        if let Some(key) = &node.image_blob_key {
            set.insert(key.clone());
        }
        if let Some(key) = &node.thumb_blob_key {
            set.insert(key.clone());
        }
        if let Some(key) = &node.poster_blob_key {
            set.insert(key.clone());
        }
    }
    set
}

fn replace_canvas(
    conn: &Connection,
    board_id: &str,
    nodes: &[CanvasNode],
    edges: &[CanvasEdge],
    groups: &[CanvasGroup],
) -> Result<Vec<String>, String> {
    let old_ids = node_ids(conn, board_id)?;
    let old_keys = db::collect_blob_keys(conn, board_id, &old_ids)?;
    conn.execute("DELETE FROM edges WHERE board_id=?1", params![board_id])
        .map_err(|e| format!("清理旧连线失败: {e}"))?;
    conn.execute("DELETE FROM groups WHERE board_id=?1", params![board_id])
        .map_err(|e| format!("清理旧分组失败: {e}"))?;
    conn.execute("DELETE FROM nodes WHERE board_id=?1", params![board_id])
        .map_err(|e| format!("清理旧节点失败: {e}"))?;
    for node in nodes {
        db::upsert_node(conn, node)?;
    }
    for edge in edges {
        db::upsert_edge(conn, edge)?;
    }
    for group in groups {
        db::upsert_group(conn, group)?;
    }
    db::touch_board(conn, board_id, now_ms())?;
    Ok(old_keys)
}

fn node_ids(conn: &Connection, board_id: &str) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare("SELECT id FROM nodes WHERE board_id=?1")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![board_id], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

struct RankedBytes {
    rank: (i32, usize),
    bytes: Vec<u8>,
}

fn read_sheet(zip_path: &Path) -> Result<Vec<DecodedSheet>, String> {
    let file = fs::File::open(zip_path).map_err(|e| format!("打开设定集压缩包失败: {e}"))?;
    let mut archive =
        zip::ZipArchive::new(file).map_err(|e| format!("设定集压缩包不是有效 zip: {e}"))?;

    let mut found: HashMap<&'static str, RankedBytes> = HashMap::new();
    let mut total = 0usize;
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|e| format!("读 zip 条目失败: {e}"))?;
        let raw_name = entry.name().to_string();
        if raw_name.ends_with('/') || entry.is_dir() {
            continue;
        }
        let Some(safe) = entry.enclosed_name().map(|p| p.to_path_buf()) else {
            return Err(format!(
                "设定集压缩包包含非法路径（{raw_name}），已拒绝导入"
            ));
        };
        if entry.size() > MAX_ENTRY_BYTES {
            return Err(format!("设定集压缩包里的 {raw_name} 超过 40MB，已拒绝导入"));
        }
        let parts = path_parts(&safe);
        let Some(base) = parts.last() else {
            continue;
        };
        let Some(spec) = SHEETS
            .iter()
            .find(|spec| spec.filename.eq_ignore_ascii_case(base))
        else {
            continue;
        };
        let mut bytes = Vec::new();
        entry
            .read_to_end(&mut bytes)
            .map_err(|e| format!("读 {raw_name} 失败: {e}"))?;
        if bytes.len() as u64 > MAX_ENTRY_BYTES {
            return Err(format!(
                "设定集压缩包里的 {} 超过 40MB，已拒绝导入",
                spec.filename
            ));
        }
        total = total.saturating_add(bytes.len());
        if total > MAX_TOTAL_BYTES {
            return Err("设定集压缩包过大，已拒绝导入".into());
        }
        let rank = entry_rank(&parts);
        let replace = match found.get(spec.key) {
            None => true,
            Some(prev) => rank < prev.rank,
        };
        if replace {
            found.insert(spec.key, RankedBytes { rank, bytes });
        }
    }

    let missing: Vec<&str> = SHEETS
        .iter()
        .filter(|spec| !found.contains_key(spec.key))
        .map(|spec| spec.filename)
        .collect();
    if !missing.is_empty() {
        return Err(format!("设定集压缩包缺少：{}", missing.join("、")));
    }

    let mut decoded = Vec::with_capacity(SHEETS.len());
    for (index, spec) in SHEETS.iter().enumerate() {
        let bytes = found.remove(spec.key).expect("missing checked above").bytes;
        let (natural_w, natural_h, thumb) = decode_sheet_png(spec.filename, &bytes)?;
        decoded.push(DecodedSheet {
            spec_index: index,
            bytes,
            thumb,
            natural_w,
            natural_h,
        });
    }
    Ok(decoded)
}

fn path_parts(path: &Path) -> Vec<String> {
    path.components()
        .filter_map(|component| match component {
            std::path::Component::Normal(part) => Some(part.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect()
}

/// 越小越优先：正式的 assets/ 目录胜过散落在根上的同名文件，
/// 也胜过 macOS 压缩出来的 `__MACOSX` 副本。
fn entry_rank(parts: &[String]) -> (i32, usize) {
    let apple = parts
        .iter()
        .any(|part| part == "__MACOSX" || part.starts_with("._"));
    let in_assets = parts.iter().any(|part| part.eq_ignore_ascii_case("assets"));
    let class = if apple {
        2
    } else if in_assets {
        0
    } else {
        1
    };
    (class, parts.len())
}

fn decode_sheet_png(filename: &str, bytes: &[u8]) -> Result<(u32, u32, Vec<u8>), String> {
    let format =
        image::guess_format(bytes).map_err(|e| format!("{filename} 不是可识别的图片: {e}"))?;
    if format != image::ImageFormat::Png {
        return Err(format!("{filename} 必须是 PNG"));
    }
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(16_384);
    limits.max_image_height = Some(16_384);
    limits.max_alloc = Some(256 * 1024 * 1024);
    let mut reader = image::ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| format!("{filename} 识别失败: {e}"))?;
    reader.limits(limits);
    let image = reader
        .decode()
        .map_err(|e| format!("{filename} 解码失败: {e}"))?;
    let (natural_w, natural_h) = (image.width(), image.height());
    if natural_w == 0 || natural_h == 0 {
        return Err(format!("{filename} 尺寸无效（{natural_w}×{natural_h}）"));
    }
    drop(image);
    let thumb = media::make_thumbnail(bytes, media::THUMB_MAX_DIM)
        .map_err(|e| format!("{filename} 缩略图失败: {e}"))?;
    Ok((natural_w, natural_h, thumb))
}

fn image_size(natural_w: u32, natural_h: u32) -> (f64, f64) {
    let media_h = (NODE_W * f64::from(natural_h) / f64::from(natural_w)).round();
    (NODE_W, media_h + TITLE_STRIP)
}

fn checklist_body() -> String {
    CHECKLIST_ITEMS
        .iter()
        .map(|item| format!("☐ {item}"))
        .collect::<Vec<_>>()
        .join("\n")
}

/// 与 App.tsx `packGroup` 同一套规则：行内横向排，超过 max_row_w 才换行。
fn pack_group(items: &[(String, f64, f64)], max_row_w: f64) -> (f64, f64, Vec<(String, f64, f64)>) {
    if items.is_empty() {
        return (780.0, 540.0, Vec::new());
    }
    let mut row_x: f64 = 0.0;
    let mut row_y: f64 = 0.0;
    let mut row_h: f64 = 0.0;
    let mut content_w: f64 = 0.0;
    let mut pos = Vec::with_capacity(items.len());
    for (id, w, h) in items {
        if row_x > 0.0 && row_x + w > max_row_w {
            row_y += row_h + GROUP_GAP;
            row_x = 0.0;
            row_h = 0.0;
        }
        pos.push((id.clone(), GROUP_PAD + row_x, GROUP_TITLE_H + row_y));
        row_x += w + GROUP_GAP;
        row_h = row_h.max(*h);
        content_w = content_w.max(row_x - GROUP_GAP);
    }
    (
        content_w + GROUP_PAD * 2.0,
        GROUP_TITLE_H + row_y + row_h + GROUP_PAD,
        pos,
    )
}

struct Frame {
    id: String,
    title: String,
    color: String,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    items: Vec<String>,
    pos: Vec<(String, f64, f64)>,
}

fn arrange(
    sizes: &HashMap<String, (f64, f64)>,
    ids: &SheetIds,
) -> (HashMap<String, Geom>, Vec<Frame>) {
    let size_of = |id: &str| sizes.get(id).copied().unwrap_or((TEXT_W, 200.0));
    let label_id = ids.node("label").to_string();
    let checklist_id = ids.node("checklist").to_string();
    let s1_id = ids.node("s1").to_string();

    let base_items = vec![
        (label_id.clone(), size_of(&label_id)),
        (checklist_id, size_of(ids.node("checklist"))),
        (s1_id, size_of(ids.node("s1"))),
    ];
    let base_items: Vec<(String, f64, f64)> = base_items
        .into_iter()
        .map(|(id, (w, h))| (id, w, h))
        .collect();
    let base_max = base_items
        .iter()
        .map(|(_, w, _)| *w)
        .fold(320.0_f64, f64::max);
    let (base_w, base_h, base_pos) = pack_group(&base_items, base_max);

    let mut frames = vec![Frame {
        id: ids.group("preset-group-base").to_string(),
        title: "基准与锁定".into(),
        color: "#f2c572".into(),
        x: 0.0,
        y: 0.0,
        w: base_w,
        h: base_h,
        items: base_items.iter().map(|(id, _, _)| id.clone()).collect(),
        pos: base_pos,
    }];

    let middle_x = base_w + COLUMN_GAP;
    let mut middle_y: f64 = 0.0;
    let mut middle_w: f64 = 0.0;
    for group in MIDDLE {
        let items: Vec<(String, f64, f64)> = group
            .keys
            .iter()
            .map(|key| {
                let id = ids.node(key).to_string();
                let (w, h) = size_of(&id);
                (id, w, h)
            })
            .collect();
        if items.is_empty() {
            continue;
        }
        let (w, h, pos) = pack_group(&items, MIDDLE_ROW_MAX);
        frames.push(Frame {
            id: ids.group(group.id).to_string(),
            title: group.title.into(),
            color: group.color.into(),
            x: middle_x,
            y: middle_y,
            w,
            h,
            items: items.iter().map(|(id, _, _)| id.clone()).collect(),
            pos,
        });
        middle_y += h + 90.0;
        middle_w = middle_w.max(w);
    }

    let (results_w, results_h, results_pos) = pack_group(&[], 1150.0);
    frames.push(Frame {
        id: ids.group("preset-group-results").to_string(),
        title: "生成结果".into(),
        color: "#e79ec4".into(),
        x: middle_x + middle_w + COLUMN_GAP,
        y: 0.0,
        w: results_w,
        h: results_h,
        items: Vec::new(),
        pos: results_pos,
    });

    let mut geom = HashMap::new();
    for frame in &mut frames {
        frame.x = frame.x.round();
        frame.y = frame.y.round();
        frame.w = frame.w.round();
        frame.h = frame.h.round();
        for (id, rel_x, rel_y) in &frame.pos {
            let (w, h) = size_of(id);
            geom.insert(
                id.clone(),
                Geom {
                    x: (frame.x + rel_x).round(),
                    y: (frame.y + rel_y).round(),
                    w: w.round(),
                    h: h.round(),
                    group_id: frame.id.clone(),
                },
            );
        }
    }
    (geom, frames)
}

fn build_board(
    board_id: &str,
    decoded: &[DecodedSheet],
    ids: &SheetIds,
) -> (Vec<CanvasNode>, Vec<CanvasEdge>, Vec<CanvasGroup>) {
    let mut sizes = HashMap::new();
    for sheet in decoded {
        let spec = &SHEETS[sheet.spec_index];
        let (w, h) = image_size(sheet.natural_w, sheet.natural_h);
        sizes.insert(ids.node(spec.key).to_string(), (w, h));
    }
    sizes.insert(ids.node("label").to_string(), (TEXT_W, 150.0));
    sizes.insert(ids.node("checklist").to_string(), (TEXT_W, 300.0));
    let (geom, frames) = arrange(&sizes, ids);

    let mut nodes = Vec::with_capacity(14);
    for (index, sheet) in decoded.iter().enumerate() {
        let spec = &SHEETS[sheet.spec_index];
        let id = ids.node(spec.key).to_string();
        let place = geom.get(&id).expect("image placed");
        nodes.push(image_node(
            board_id,
            spec,
            sheet,
            &id,
            place,
            (index as i64) + 1,
        ));
    }
    let label_id = ids.node("label").to_string();
    let checklist_id = ids.node("checklist").to_string();
    nodes.push(text_node(
        board_id,
        &label_id,
        LABEL_TITLE,
        LABEL_BODY,
        geom.get(&label_id).expect("label placed"),
        13,
    ));
    nodes.push(text_node(
        board_id,
        &checklist_id,
        CHECKLIST_TITLE,
        &checklist_body(),
        geom.get(&checklist_id).expect("checklist placed"),
        14,
    ));

    let s1 = ids.node("s1").to_string();
    let mut edges = Vec::with_capacity(12);
    for spec in SHEETS.iter().skip(1) {
        let legacy = format!("preset-edge-s1-{}", spec.key);
        let to_id = ids.node(spec.key).to_string();
        edges.push(CanvasEdge {
            id: ids.edge(&legacy).to_string(),
            board_id: board_id.to_string(),
            from_id: s1.clone(),
            to_id,
            label: "参考".into(),
        });
    }
    edges.push(CanvasEdge {
        id: ids.edge("preset-edge-lock").to_string(),
        board_id: board_id.to_string(),
        from_id: checklist_id,
        to_id: s1,
        label: "锁定".into(),
    });

    let groups = frames
        .into_iter()
        .map(|frame| CanvasGroup {
            id: frame.id,
            board_id: board_id.to_string(),
            title: frame.title,
            color: frame.color,
            x: frame.x,
            y: frame.y,
            w: frame.w,
            h: frame.h,
            items: frame.items,
        })
        .collect();
    (nodes, edges, groups)
}

fn image_node(
    board_id: &str,
    spec: &SheetSpec,
    sheet: &DecodedSheet,
    id: &str,
    place: &Geom,
    z: i64,
) -> CanvasNode {
    CanvasNode {
        id: id.to_string(),
        board_id: board_id.to_string(),
        kind: "image".into(),
        title: spec.title.into(),
        body: String::new(),
        status: Some(spec.status.into()),
        x: place.x,
        y: place.y,
        w: place.w,
        h: place.h,
        z,
        preset_key: Some(spec.key.into()),
        image_blob_key: Some(format!("{board_id}/{id}.png")),
        thumb_blob_key: Some(format!("{board_id}/thumb/{id}.webp")),
        orig_filename: Some(spec.filename.into()),
        mime: Some("image/png".into()),
        natural_w: Some(i64::from(sheet.natural_w)),
        natural_h: Some(i64::from(sheet.natural_h)),
        group_id: Some(place.group_id.clone()),
        stack_id: None,
        stack_order: 0,
        locked: false,
        pin_color: None,
        task_id: None,
        prompt: None,
        ratio: None,
        ref_node_ids: Vec::new(),
        checklist: None,
        duration_sec: None,
        poster_blob_key: None,
        generated_at: None,
    }
}

fn text_node(
    board_id: &str,
    id: &str,
    title: &str,
    body: &str,
    place: &Geom,
    z: i64,
) -> CanvasNode {
    CanvasNode {
        id: id.to_string(),
        board_id: board_id.to_string(),
        kind: "text".into(),
        title: title.into(),
        body: body.into(),
        status: None,
        x: place.x,
        y: place.y,
        w: place.w,
        h: place.h,
        z,
        preset_key: None,
        image_blob_key: None,
        thumb_blob_key: None,
        orig_filename: None,
        mime: None,
        natural_w: None,
        natural_h: None,
        group_id: Some(place.group_id.clone()),
        stack_id: None,
        stack_order: 0,
        locked: false,
        pin_color: None,
        task_id: None,
        prompt: None,
        ratio: None,
        ref_node_ids: Vec::new(),
        checklist: None,
        duration_sec: None,
        poster_blob_key: None,
        generated_at: None,
    }
}
