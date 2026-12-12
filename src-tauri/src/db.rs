// 星空画布 · SQLite 数据层（P002）
//
// 六表与空间版一致：boards / nodes / edges / groups / tasks / messages。
// 设计要点：
//   - 迁移用 `PRAGMA user_version` + 版本化 SQL 脚本数组，永远只前进不回滚；
//   - 一个 board 的所有子表都挂 `board_id`，删板级联删除；
//   - 节点字段与 api.ts 的 CanvasNode 一一对应（snapshotOf 的 30 个持久化字段）；
//   - 数组/字典类型（ref_node_ids / checklist）存 JSON 文本，读写时编解码；
//   - 媒体原图不进库，库只存 blob_key（相对媒体目录的路径）。
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

/// 迁移脚本按版本顺序排列，索引 i 对应 user_version = i+1。
/// 规矩：已发布的脚本永不修改，只能追加新版本。
const MIGRATIONS: &[&str] = &[
    // ---- v1：六表初版 ----
    r#"
CREATE TABLE boards (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  archived    INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE nodes (
  id             TEXT PRIMARY KEY,
  board_id       TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  kind           TEXT NOT NULL,
  title          TEXT NOT NULL,
  body           TEXT NOT NULL DEFAULT '',
  status         TEXT,
  x              REAL NOT NULL,
  y              REAL NOT NULL,
  w              REAL NOT NULL,
  h              REAL NOT NULL,
  z              INTEGER NOT NULL,
  preset_key     TEXT,
  image_blob_key TEXT,
  thumb_blob_key TEXT,
  orig_filename  TEXT,
  mime           TEXT,
  natural_w      INTEGER,
  natural_h      INTEGER,
  group_id       TEXT,
  stack_id       TEXT,
  stack_order    INTEGER NOT NULL DEFAULT 0,
  locked         INTEGER NOT NULL DEFAULT 0,
  pin_color      TEXT,
  task_id        TEXT,
  prompt         TEXT,
  ratio          TEXT,
  ref_node_ids   TEXT NOT NULL DEFAULT '[]',
  checklist      TEXT,
  duration_sec   REAL,
  poster_blob_key TEXT,
  generated_at   INTEGER
);
CREATE INDEX idx_nodes_board ON nodes(board_id);

CREATE TABLE edges (
  id        TEXT PRIMARY KEY,
  board_id  TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  from_id   TEXT NOT NULL,
  to_id     TEXT NOT NULL,
  label     TEXT NOT NULL
);
CREATE INDEX idx_edges_board ON edges(board_id);

CREATE TABLE groups (
  id        TEXT PRIMARY KEY,
  board_id  TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  title     TEXT NOT NULL,
  color     TEXT NOT NULL,
  x         REAL NOT NULL,
  y         REAL NOT NULL,
  w         REAL NOT NULL,
  h         REAL NOT NULL,
  items     TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX idx_groups_board ON groups(board_id);

CREATE TABLE tasks (
  id              TEXT PRIMARY KEY,
  board_id        TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  task_node_id    TEXT,
  status          TEXT NOT NULL,
  wake_state      TEXT NOT NULL,
  media_type      TEXT NOT NULL,
  ratio           TEXT,
  duration_tier   TEXT,
  count           INTEGER NOT NULL DEFAULT 1,
  ref_node_ids    TEXT NOT NULL DEFAULT '[]',
  result_node_ids TEXT NOT NULL DEFAULT '[]',
  error           TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX idx_tasks_board ON tasks(board_id);

CREATE TABLE messages (
  id              TEXT PRIMARY KEY,
  board_id        TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  role            TEXT NOT NULL,
  body            TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  ref_node_ids    TEXT NOT NULL DEFAULT '[]',
  result_node_ids TEXT NOT NULL DEFAULT '[]',
  task_id         TEXT
);
CREATE INDEX idx_messages_board ON messages(board_id);
"#,
    // ---- v2：生图通道标识 + 费用记录（P007）----
    r#"
ALTER TABLE tasks ADD COLUMN provider TEXT;
ALTER TABLE tasks ADD COLUMN estimated_cost REAL;
ALTER TABLE tasks ADD COLUMN actual_cost REAL;
ALTER TABLE tasks ADD COLUMN confirmed INTEGER NOT NULL DEFAULT 0;
"#,
    // ---- v3：资产库（P012b）----
    //
    // 资产独立于画布存在：blob_key 指向 media/_assets/ 下，不在任何 board 目录里。
    // 拖到画布时是**复制**（新节点走自己的 <boardId>/<nodeId>.<ext>），所以删资产
    // 不影响已有节点、删节点也不影响资产。反过来，画布的媒体回收只看 nodes 表，
    // 天然不会碰这里的 blob。
    r#"
CREATE TABLE assets (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  blob_key    TEXT NOT NULL,
  thumb_key   TEXT,
  mime        TEXT NOT NULL,
  natural_w   INTEGER,
  natural_h   INTEGER,
  tags        TEXT NOT NULL DEFAULT '[]',
  created_at  INTEGER NOT NULL
);
CREATE INDEX idx_assets_created ON assets(created_at);
"#,
];

/// 连接包在 Arc 里，命令可以把它交给工作线程，不必占着主线程。
#[derive(Clone)]
pub struct Db {
    conn: Arc<Mutex<Connection>>,
    pub data_dir: PathBuf,
}

/// 统一的连接开法：WAL + 外键 + busy_timeout。
/// busy_timeout 必须有 —— 没它的时候锁冲突不是报错而是**无限等待**，
/// P002 的 reopen 测试就是这么挂死的。
fn open_conn(path: &Path) -> Result<Connection, String> {
    let conn = Connection::open(path).map_err(|e| format!("打开数据库失败: {e}"))?;
    conn.busy_timeout(std::time::Duration::from_secs(5))
        .map_err(|e| format!("设置 busy_timeout 失败: {e}"))?;
    conn.pragma_update(None, "journal_mode", "WAL")
        .map_err(|e| format!("设置 WAL 失败: {e}"))?;
    conn.pragma_update(None, "foreign_keys", "ON")
        .map_err(|e| format!("开启外键失败: {e}"))?;
    Ok(conn)
}

impl Db {
    /// 打开（或新建）数据库并跑到最新 schema；数据目录一并创建。
    pub fn open(data_dir: &Path) -> Result<Self, String> {
        std::fs::create_dir_all(data_dir).map_err(|e| format!("建数据目录失败: {e}"))?;
        let conn = open_conn(&data_dir.join("star-canvas.sqlite3"))?;
        migrate(&conn)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
            data_dir: data_dir.to_path_buf(),
        })
    }

    pub fn lock(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.conn.lock().expect("数据库互斥锁已损坏")
    }

    /// 关闭连接 → 做文件级操作（替换 .sqlite3 / media 目录）→ 重新打开。
    ///
    /// 为什么必须断连：SQLite 连接持有文件句柄与页缓存，直接 `fs::copy` 覆盖
    /// 一个打开中的库，**当前连接读到的还是旧内容**（备份导入就是这么失败的）。
    pub fn while_disconnected<F>(&self, f: F) -> Result<(), String>
    where
        F: FnOnce(&Path) -> Result<(), String>,
    {
        let mut guard = self.lock();
        // 用内存库占位，把真连接换出去 drop 掉，文件锁随之释放
        let placeholder = Connection::open_in_memory().map_err(|e| format!("占位连接失败: {e}"))?;
        let old = std::mem::replace(&mut *guard, placeholder);
        drop(old);

        let outcome = f(&self.data_dir);

        // 无论文件操作成败，都要把连接恢复回来，否则整个应用就废了
        match open_conn(&self.db_path()) {
            Ok(conn) => {
                if let Err(e) = migrate(&conn) {
                    return Err(format!("重开后迁移失败: {e}"));
                }
                *guard = conn;
                outcome
            }
            Err(e) => {
                *guard = Connection::open_in_memory().map_err(|e2| format!("{e}; {e2}"))?;
                Err(format!("重开数据库失败: {e}"))
            }
        }
    }

    /// 读 schema 版本。
    ///
    /// 注意：内部会 `lock()`。**调用方此刻若已持有 `lock()` 的 guard，会死锁**
    /// （`std::sync::Mutex` 不可重入）。需要和别的查询一起做时，
    /// 直接用 `lock()` 拿到的连接执行 `PRAGMA user_version`。
    pub fn schema_version(&self) -> Result<i64, String> {
        self.lock()
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .map_err(|e| e.to_string())
    }

    /// 备份用：把 WAL 落盘，保证复制出来的 .sqlite3 是完整的。
    pub fn checkpoint(&self) -> Result<(), String> {
        self.lock()
            .execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
            .map_err(|e| format!("WAL checkpoint 失败: {e}"))
    }

    pub fn db_path(&self) -> PathBuf {
        self.data_dir.join("star-canvas.sqlite3")
    }

    pub fn media_root(&self) -> PathBuf {
        self.data_dir.join("media")
    }
}

fn migrate(conn: &Connection) -> Result<(), String> {
    let current: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .map_err(|e| format!("读 schema 版本失败: {e}"))?;
    let target = MIGRATIONS.len() as i64;
    if current > target {
        return Err(format!(
            "数据库 schema v{current} 比程序支持的 v{target} 新，拒绝降级打开"
        ));
    }
    for (index, sql) in MIGRATIONS.iter().enumerate() {
        let version = index as i64 + 1;
        if current >= version {
            continue;
        }
        conn.execute_batch("BEGIN;")
            .map_err(|e| format!("开启迁移事务失败: {e}"))?;
        match conn.execute_batch(sql) {
            Ok(()) => {
                conn.pragma_update(None, "user_version", version)
                    .map_err(|e| format!("写入 v{version} 失败: {e}"))?;
                conn.execute_batch("COMMIT;")
                    .map_err(|e| format!("提交 v{version} 失败: {e}"))?;
            }
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK;");
                return Err(format!("迁移到 v{version} 失败: {e}"));
            }
        }
    }
    Ok(())
}

// --- 结构体（与前端 api.ts 的 CanvasNode / CanvasEdge / ... 对齐）-----------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Board {
    pub id: String,
    pub title: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub archived: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanvasNode {
    pub id: String,
    /// 前端快照（snapshotOf）不带 boardId —— 恢复时用命令入参覆盖，这里必须允许缺省。
    #[serde(default)]
    pub board_id: String,
    pub kind: String,
    pub title: String,
    pub body: String,
    pub status: Option<String>,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub z: i64,
    pub preset_key: Option<String>,
    pub image_blob_key: Option<String>,
    pub thumb_blob_key: Option<String>,
    pub orig_filename: Option<String>,
    pub mime: Option<String>,
    pub natural_w: Option<i64>,
    pub natural_h: Option<i64>,
    pub group_id: Option<String>,
    pub stack_id: Option<String>,
    pub stack_order: i64,
    pub locked: bool,
    pub pin_color: Option<String>,
    pub task_id: Option<String>,
    pub prompt: Option<String>,
    pub ratio: Option<String>,
    pub ref_node_ids: Vec<String>,
    pub checklist: Option<serde_json::Value>,
    pub duration_sec: Option<f64>,
    pub poster_blob_key: Option<String>,
    pub generated_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanvasEdge {
    pub id: String,
    #[serde(default)]
    pub board_id: String,
    pub from_id: String,
    pub to_id: String,
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanvasGroup {
    pub id: String,
    #[serde(default)]
    pub board_id: String,
    pub title: String,
    pub color: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub items: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenTask {
    pub id: String,
    pub board_id: String,
    pub task_node_id: Option<String>,
    pub status: String,
    pub wake_state: String,
    pub media_type: String,
    pub ratio: Option<String>,
    pub duration_tier: Option<String>,
    pub count: i64,
    pub ref_node_ids: Vec<String>,
    pub result_node_ids: Vec<String>,
    pub error: Option<String>,
    /// 生图通道：comfy / dashscope；P007B 起还有 doubao / gemini
    #[serde(default)]
    pub provider: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    pub id: String,
    pub board_id: String,
    pub role: String,
    pub body: String,
    pub created_at: i64,
    pub ref_node_ids: Vec<String>,
    pub result_node_ids: Vec<String>,
    pub task_id: Option<String>,
}

/// 一块板的完整快照（getBoard 一次取出，undo 也复用这个形状）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardData {
    pub board: Board,
    pub nodes: Vec<CanvasNode>,
    pub edges: Vec<CanvasEdge>,
    pub groups: Vec<CanvasGroup>,
}

fn json_vec(raw: &str) -> Vec<String> {
    serde_json::from_str(raw).unwrap_or_default()
}

fn enc<T: Serialize>(value: &T) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "[]".into())
}

// --- 读 --------------------------------------------------------------------

pub fn get_board_data(conn: &Connection, board_id: &str) -> Result<BoardData, String> {
    let board = conn
        .query_row(
            "SELECT id, title, created_at, updated_at, archived FROM boards WHERE id=?1",
            params![board_id],
            |r| {
                Ok(Board {
                    id: r.get(0)?,
                    title: r.get(1)?,
                    created_at: r.get(2)?,
                    updated_at: r.get(3)?,
                    archived: r.get::<_, i64>(4)? != 0,
                })
            },
        )
        .optional()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("画布 {board_id} 不存在"))?;

    let mut stmt = conn
        .prepare(
            "SELECT id, board_id, kind, title, body, status, x, y, w, h, z,
                    preset_key, image_blob_key, thumb_blob_key, orig_filename, mime,
                    natural_w, natural_h, group_id, stack_id, stack_order, locked,
                    pin_color, task_id, prompt, ratio, ref_node_ids, checklist,
                    duration_sec, poster_blob_key, generated_at
             FROM nodes WHERE board_id=?1 ORDER BY z ASC",
        )
        .map_err(|e| e.to_string())?;
    let nodes = stmt
        .query_map(params![board_id], |r| {
            Ok(CanvasNode {
                id: r.get(0)?,
                board_id: r.get(1)?,
                kind: r.get(2)?,
                title: r.get(3)?,
                body: r.get(4)?,
                status: r.get(5)?,
                x: r.get(6)?,
                y: r.get(7)?,
                w: r.get(8)?,
                h: r.get(9)?,
                z: r.get(10)?,
                preset_key: r.get(11)?,
                image_blob_key: r.get(12)?,
                thumb_blob_key: r.get(13)?,
                orig_filename: r.get(14)?,
                mime: r.get(15)?,
                natural_w: r.get(16)?,
                natural_h: r.get(17)?,
                group_id: r.get(18)?,
                stack_id: r.get(19)?,
                stack_order: r.get(20)?,
                locked: r.get::<_, i64>(21)? != 0,
                pin_color: r.get(22)?,
                task_id: r.get(23)?,
                prompt: r.get(24)?,
                ratio: r.get(25)?,
                ref_node_ids: json_vec(&r.get::<_, String>(26)?),
                checklist: r
                    .get::<_, Option<String>>(27)?
                    .and_then(|raw| serde_json::from_str(&raw).ok()),
                duration_sec: r.get(28)?,
                poster_blob_key: r.get(29)?,
                generated_at: r.get(30)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    let mut estmt = conn
        .prepare("SELECT id, board_id, from_id, to_id, label FROM edges WHERE board_id=?1")
        .map_err(|e| e.to_string())?;
    let edges = estmt
        .query_map(params![board_id], |r| {
            Ok(CanvasEdge {
                id: r.get(0)?,
                board_id: r.get(1)?,
                from_id: r.get(2)?,
                to_id: r.get(3)?,
                label: r.get(4)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    let mut gstmt = conn
        .prepare("SELECT id, board_id, title, color, x, y, w, h, items FROM groups WHERE board_id=?1")
        .map_err(|e| e.to_string())?;
    let groups = gstmt
        .query_map(params![board_id], |r| {
            Ok(CanvasGroup {
                id: r.get(0)?,
                board_id: r.get(1)?,
                title: r.get(2)?,
                color: r.get(3)?,
                x: r.get(4)?,
                y: r.get(5)?,
                w: r.get(6)?,
                h: r.get(7)?,
                items: json_vec(&r.get::<_, String>(8)?),
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    Ok(BoardData {
        board,
        nodes,
        edges,
        groups,
    })
}

pub fn list_boards(conn: &Connection) -> Result<Vec<Board>, String> {
    let mut stmt = conn
        .prepare("SELECT id, title, created_at, updated_at, archived FROM boards ORDER BY updated_at DESC")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok(Board {
                id: r.get(0)?,
                title: r.get(1)?,
                created_at: r.get(2)?,
                updated_at: r.get(3)?,
                archived: r.get::<_, i64>(4)? != 0,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

// --- 写 --------------------------------------------------------------------

fn require_title(title: &str) -> Result<&str, String> {
    let trimmed = title.trim();
    if trimmed.is_empty() {
        return Err("画布名称不能为空".into());
    }
    Ok(trimmed)
}

pub fn create_board(conn: &Connection, id: &str, title: &str, now: i64) -> Result<Board, String> {
    let title = require_title(title)?;
    conn.execute(
        "INSERT INTO boards (id, title, created_at, updated_at, archived) VALUES (?1, ?2, ?3, ?3, 0)",
        params![id, title, now],
    )
    .map_err(|e| format!("建板失败: {e}"))?;
    Ok(Board {
        id: id.to_string(),
        title: title.to_string(),
        created_at: now,
        updated_at: now,
        archived: false,
    })
}

pub fn rename_board(conn: &Connection, id: &str, title: &str, now: i64) -> Result<(), String> {
    let title = require_title(title)?;
    let n = conn
        .execute(
            "UPDATE boards SET title=?2, updated_at=?3 WHERE id=?1",
            params![id, title, now],
        )
        .map_err(|e| e.to_string())?;
    if n == 0 {
        return Err(format!("画布 {id} 不存在"));
    }
    Ok(())
}

pub fn delete_board(conn: &Connection, id: &str) -> Result<(), String> {
    // 数板和删除在同一个事务里，避免并发下删掉最后一张。
    conn.execute_batch("BEGIN IMMEDIATE")
        .map_err(|e| format!("开始删板事务失败: {e}"))?;
    let exists: i64 = match conn.query_row(
        "SELECT COUNT(*) FROM boards WHERE id=?1",
        params![id],
        |r| r.get(0),
    ) {
        Ok(n) => n,
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK;");
            return Err(e.to_string());
        }
    };
    if exists == 0 {
        let _ = conn.execute_batch("ROLLBACK;");
        return Err(format!("画布 {id} 不存在"));
    }
    let count: i64 = match conn.query_row("SELECT COUNT(*) FROM boards", [], |r| r.get(0)) {
        Ok(n) => n,
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK;");
            return Err(e.to_string());
        }
    };
    if count <= 1 {
        let _ = conn.execute_batch("ROLLBACK;");
        return Err("至少保留一张画布".into());
    }
    if let Err(e) = conn.execute("DELETE FROM boards WHERE id=?1", params![id]) {
        let _ = conn.execute_batch("ROLLBACK;");
        return Err(e.to_string());
    }
    if let Err(e) = conn.execute_batch("COMMIT") {
        let _ = conn.execute_batch("ROLLBACK;");
        return Err(format!("提交删板失败: {e}"));
    }
    Ok(())
}

pub fn upsert_node(conn: &Connection, n: &CanvasNode) -> Result<(), String> {
    conn.execute(
        "INSERT INTO nodes (
            id, board_id, kind, title, body, status, x, y, w, h, z,
            preset_key, image_blob_key, thumb_blob_key, orig_filename, mime,
            natural_w, natural_h, group_id, stack_id, stack_order, locked,
            pin_color, task_id, prompt, ratio, ref_node_ids, checklist,
            duration_sec, poster_blob_key, generated_at
        ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11,
            ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22,
            ?23, ?24, ?25, ?26, ?27, ?28, ?29, ?30, ?31
        )
        ON CONFLICT(id) DO UPDATE SET
            kind=excluded.kind, title=excluded.title, body=excluded.body,
            status=excluded.status, x=excluded.x, y=excluded.y, w=excluded.w,
            h=excluded.h, z=excluded.z, preset_key=excluded.preset_key,
            image_blob_key=excluded.image_blob_key, thumb_blob_key=excluded.thumb_blob_key,
            orig_filename=excluded.orig_filename, mime=excluded.mime,
            natural_w=excluded.natural_w, natural_h=excluded.natural_h,
            group_id=excluded.group_id, stack_id=excluded.stack_id,
            stack_order=excluded.stack_order, locked=excluded.locked,
            pin_color=excluded.pin_color, task_id=excluded.task_id,
            prompt=excluded.prompt, ratio=excluded.ratio,
            ref_node_ids=excluded.ref_node_ids, checklist=excluded.checklist,
            duration_sec=excluded.duration_sec, poster_blob_key=excluded.poster_blob_key,
            generated_at=excluded.generated_at",
        params![
            n.id, n.board_id, n.kind, n.title, n.body, n.status, n.x, n.y, n.w, n.h, n.z,
            n.preset_key, n.image_blob_key, n.thumb_blob_key, n.orig_filename, n.mime,
            n.natural_w, n.natural_h, n.group_id, n.stack_id, n.stack_order,
            n.locked as i64, n.pin_color, n.task_id, n.prompt, n.ratio,
            enc(&n.ref_node_ids),
            n.checklist.as_ref().map(enc),
            n.duration_sec, n.poster_blob_key, n.generated_at
        ],
    )
    .map_err(|e| format!("写节点 {} 失败: {e}", n.id))?;
    Ok(())
}

pub fn delete_nodes(conn: &Connection, board_id: &str, ids: &[String]) -> Result<(), String> {
    let mut stmt = conn
        .prepare("DELETE FROM nodes WHERE board_id=?1 AND id=?2")
        .map_err(|e| e.to_string())?;
    for id in ids {
        stmt.execute(params![board_id, id]).map_err(|e| e.to_string())?;
    }
    // 连线一并清掉，不留悬空引用
    let mut estmt = conn
        .prepare("DELETE FROM edges WHERE board_id=?1 AND (from_id=?2 OR to_id=?2)")
        .map_err(|e| e.to_string())?;
    for id in ids {
        estmt.execute(params![board_id, id]).map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn upsert_edge(conn: &Connection, e: &CanvasEdge) -> Result<(), String> {
    conn.execute(
        "INSERT INTO edges (id, board_id, from_id, to_id, label)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(id) DO UPDATE SET from_id=excluded.from_id, to_id=excluded.to_id, label=excluded.label",
        params![e.id, e.board_id, e.from_id, e.to_id, e.label],
    )
    .map_err(|e| format!("写连线失败: {e}"))?;
    Ok(())
}

pub fn upsert_group(conn: &Connection, g: &CanvasGroup) -> Result<(), String> {
    conn.execute(
        "INSERT INTO groups (id, board_id, title, color, x, y, w, h, items)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(id) DO UPDATE SET title=excluded.title, color=excluded.color,
            x=excluded.x, y=excluded.y, w=excluded.w, h=excluded.h, items=excluded.items",
        params![g.id, g.board_id, g.title, g.color, g.x, g.y, g.w, g.h, enc(&g.items)],
    )
    .map_err(|e| format!("写分组失败: {e}"))?;
    Ok(())
}

pub fn upsert_task(conn: &Connection, t: &GenTask) -> Result<(), String> {
    conn.execute(
        "INSERT INTO tasks (id, board_id, task_node_id, status, wake_state, media_type,
            ratio, duration_tier, count, ref_node_ids, result_node_ids, error, created_at, updated_at, provider)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15)
         ON CONFLICT(id) DO UPDATE SET status=excluded.status, wake_state=excluded.wake_state,
            task_node_id=excluded.task_node_id, result_node_ids=excluded.result_node_ids,
            error=excluded.error, updated_at=excluded.updated_at, provider=excluded.provider",
        params![
            t.id, t.board_id, t.task_node_id, t.status, t.wake_state, t.media_type,
            t.ratio, t.duration_tier, t.count, enc(&t.ref_node_ids),
            enc(&t.result_node_ids), t.error, t.created_at, t.updated_at, t.provider
        ],
    )
    .map_err(|e| format!("写任务失败: {e}"))?;
    Ok(())
}

pub fn upsert_message(conn: &Connection, m: &ChatMessage) -> Result<(), String> {
    conn.execute(
        "INSERT INTO messages (id, board_id, role, body, created_at, ref_node_ids, result_node_ids, task_id)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8)
         ON CONFLICT(id) DO UPDATE SET body=excluded.body, result_node_ids=excluded.result_node_ids",
        params![
            m.id, m.board_id, m.role, m.body, m.created_at,
            enc(&m.ref_node_ids), enc(&m.result_node_ids), m.task_id
        ],
    )
    .map_err(|e| format!("写消息失败: {e}"))?;
    Ok(())
}

pub fn touch_board(conn: &Connection, board_id: &str, now: i64) -> Result<(), String> {
    conn.execute("UPDATE boards SET updated_at=?2 WHERE id=?1", params![board_id, now])
        .map_err(|e| e.to_string())?;
    Ok(())
}

// --- P003：前端 api.* 22 个方法需要的语义操作 -------------------------------

fn map_node(row: &rusqlite::Row<'_>) -> rusqlite::Result<CanvasNode> {
    Ok(CanvasNode {
        id: row.get(0)?,
        board_id: row.get(1)?,
        kind: row.get(2)?,
        title: row.get(3)?,
        body: row.get(4)?,
        status: row.get(5)?,
        x: row.get(6)?,
        y: row.get(7)?,
        w: row.get(8)?,
        h: row.get(9)?,
        z: row.get(10)?,
        preset_key: row.get(11)?,
        image_blob_key: row.get(12)?,
        thumb_blob_key: row.get(13)?,
        orig_filename: row.get(14)?,
        mime: row.get(15)?,
        natural_w: row.get(16)?,
        natural_h: row.get(17)?,
        group_id: row.get(18)?,
        stack_id: row.get(19)?,
        stack_order: row.get(20)?,
        locked: row.get::<_, i64>(21)? != 0,
        pin_color: row.get(22)?,
        task_id: row.get(23)?,
        prompt: row.get(24)?,
        ratio: row.get(25)?,
        ref_node_ids: json_vec(&row.get::<_, String>(26)?),
        checklist: row
            .get::<_, Option<String>>(27)?
            .and_then(|raw| serde_json::from_str(&raw).ok()),
        duration_sec: row.get(28)?,
        poster_blob_key: row.get(29)?,
        generated_at: row.get(30)?,
    })
}

const NODE_COLS: &str = "id, board_id, kind, title, body, status, x, y, w, h, z,
    preset_key, image_blob_key, thumb_blob_key, orig_filename, mime,
    natural_w, natural_h, group_id, stack_id, stack_order, locked,
    pin_color, task_id, prompt, ratio, ref_node_ids, checklist,
    duration_sec, poster_blob_key, generated_at";

pub fn get_node(conn: &Connection, board_id: &str, id: &str) -> Result<Option<CanvasNode>, String> {
    let sql = format!("SELECT {NODE_COLS} FROM nodes WHERE board_id=?1 AND id=?2");
    conn.query_row(&sql, params![board_id, id], |r| map_node(r))
        .optional()
        .map_err(|e| e.to_string())
}

/// 部分字段更新：读 → 合并 patch → 写回。
/// 节点本身很小，比起动态拼 SQL 更不容易出错；拖拽高频路径走 update_geometry。
pub fn update_node_fields(
    conn: &Connection,
    board_id: &str,
    id: &str,
    patch: &serde_json::Value,
) -> Result<(), String> {
    let node = get_node(conn, board_id, id)?
        .ok_or_else(|| format!("节点 {id} 不存在"))?;
    let mut value = serde_json::to_value(&node).map_err(|e| e.to_string())?;
    if let (Some(target), Some(src)) = (value.as_object_mut(), patch.as_object()) {
        for (k, v) in src {
            target.insert(k.clone(), v.clone());
        }
    }
    let merged: CanvasNode = serde_json::from_value(value).map_err(|e| format!("字段不合法: {e}"))?;
    upsert_node(conn, &merged)
}

/// 批量几何更新（拖拽/缩放松手后落库）。一条事务，避免 500 节点时逐条提交。
pub fn update_geometry(
    conn: &Connection,
    board_id: &str,
    items: &[serde_json::Value],
) -> Result<(), String> {
    conn.execute_batch("BEGIN;").map_err(|e| e.to_string())?;
    let outcome = (|| -> Result<(), String> {
        let mut stmt = conn
            .prepare(
                "UPDATE nodes SET x=?3, y=?4, w=?5, h=?6, z=COALESCE(?7, z)
                 WHERE board_id=?1 AND id=?2",
            )
            .map_err(|e| e.to_string())?;
        for item in items {
            let id = item.get("id").and_then(|v| v.as_str()).unwrap_or_default();
            let num = |k: &str| item.get(k).and_then(|v| v.as_f64());
            let z = item.get("z").and_then(|v| v.as_i64());
            stmt.execute(params![
                board_id,
                id,
                num("x").unwrap_or(0.0),
                num("y").unwrap_or(0.0),
                num("w").unwrap_or(0.0),
                num("h").unwrap_or(0.0),
                z
            ])
            .map_err(|e| format!("更新几何 {id} 失败: {e}"))?;
        }
        Ok(())
    })();
    match outcome {
        Ok(()) => conn.execute_batch("COMMIT;").map_err(|e| e.to_string()),
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK;");
            Err(e)
        }
    }
}

/// 复制节点：新 id、偏移 dx/dy、原节点之间的连线一并复制。
pub fn duplicate_nodes(
    conn: &Connection,
    board_id: &str,
    ids: &[String],
    dx: f64,
    dy: f64,
    new_id: &dyn Fn() -> String,
) -> Result<Vec<String>, String> {
    let sql = format!("SELECT {NODE_COLS} FROM nodes WHERE board_id=?1 AND id=?2");
    let mut created = Vec::new();
    let mut id_map: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    let mut copies: Vec<CanvasNode> = Vec::new();

    for id in ids {
        let Some(src) = conn
            .query_row(&sql, params![board_id, id], |r| map_node(r))
            .optional()
            .map_err(|e| e.to_string())?
        else {
            continue;
        };
        let mut copy = src.clone();
        copy.id = new_id();
        copy.x += dx;
        copy.y += dy;
        id_map.insert(src.id.clone(), copy.id.clone());
        created.push(copy.id.clone());
        copies.push(copy);
    }

    for copy in &copies {
        upsert_node(conn, copy)?;
    }
    // 复制出来的节点之间保留原有连线
    let all_edges_sql = "SELECT id, board_id, from_id, to_id, label FROM edges WHERE board_id=?1";
    let mut stmt = conn.prepare(all_edges_sql).map_err(|e| e.to_string())?;
    let edges = stmt
        .query_map(params![board_id], |r| {
            Ok(CanvasEdge {
                id: r.get(0)?,
                board_id: r.get(1)?,
                from_id: r.get(2)?,
                to_id: r.get(3)?,
                label: r.get(4)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    drop(stmt);
    for e in edges {
        if let (Some(from), Some(to)) = (id_map.get(&e.from_id), id_map.get(&e.to_id)) {
            upsert_edge(
                conn,
                &CanvasEdge {
                    id: new_id(),
                    board_id: board_id.to_string(),
                    from_id: from.clone(),
                    to_id: to.clone(),
                    label: e.label,
                },
            )?;
        }
    }
    Ok(created)
}

/// 建连线；已存在同一对 from/to 则返回 created=false。
pub fn create_edge(
    conn: &Connection,
    board_id: &str,
    from_id: &str,
    to_id: &str,
    label: &str,
) -> Result<(String, bool), String> {
    let existing: Option<String> = conn
        .query_row(
            "SELECT id FROM edges WHERE board_id=?1 AND from_id=?2 AND to_id=?3",
            params![board_id, from_id, to_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some(id) = existing {
        return Ok((id, false));
    }
    let id = format!("{:x}", std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0));
    upsert_edge(
        conn,
        &CanvasEdge {
            id: id.clone(),
            board_id: board_id.to_string(),
            from_id: from_id.to_string(),
            to_id: to_id.to_string(),
            label: label.to_string(),
        },
    )?;
    Ok((id, true))
}

pub fn update_edge(conn: &Connection, id: &str, label: &str) -> Result<(), String> {
    conn.execute("UPDATE edges SET label=?2 WHERE id=?1", params![id, label])
        .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn delete_edge(conn: &Connection, id: &str) -> Result<(), String> {
    conn.execute("DELETE FROM edges WHERE id=?1", params![id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn delete_group(conn: &Connection, board_id: &str, id: &str) -> Result<(), String> {
    conn.execute("DELETE FROM groups WHERE board_id=?1 AND id=?2", params![board_id, id])
        .map_err(|e| e.to_string())?;
    // 解散分组不删节点，只解除归属
    conn.execute(
        "UPDATE nodes SET group_id=NULL WHERE board_id=?1 AND group_id=?2",
        params![board_id, id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// 整理画布：批量几何 + 分组增删，一个事务里做完。
pub fn apply_layout(conn: &Connection, board_id: &str, args: &serde_json::Value) -> Result<(), String> {
    let node_updates = args.get("nodeUpdates").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let group_upserts = args.get("groupUpserts").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let group_deletes = args.get("groupDeletes").and_then(|v| v.as_array()).cloned().unwrap_or_default();

    conn.execute_batch("BEGIN;").map_err(|e| e.to_string())?;
    let outcome = (|| -> Result<(), String> {
        for u in &node_updates {
            let id = u.get("id").and_then(|v| v.as_str()).unwrap_or_default();
            conn.execute(
                "UPDATE nodes SET x=?3,y=?4,w=?5,h=?6,group_id=?7 WHERE board_id=?1 AND id=?2",
                params![
                    board_id,
                    id,
                    u.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0),
                    u.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0),
                    u.get("w").and_then(|v| v.as_f64()).unwrap_or(0.0),
                    u.get("h").and_then(|v| v.as_f64()).unwrap_or(0.0),
                    u.get("groupId").and_then(|v| v.as_str())
                ],
            )
            .map_err(|e| e.to_string())?;
        }
        for g in &group_upserts {
            let id = g.get("id").and_then(|v| v.as_str()).unwrap_or_default();
            conn.execute(
                "INSERT INTO groups (id, board_id, title, color, x, y, w, h, items)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,'[]')
                 ON CONFLICT(id) DO UPDATE SET title=excluded.title, color=excluded.color,
                    x=excluded.x, y=excluded.y, w=excluded.w, h=excluded.h",
                params![
                    id,
                    board_id,
                    g.get("title").and_then(|v| v.as_str()).unwrap_or(""),
                    g.get("color").and_then(|v| v.as_str()).unwrap_or("#9b8cf2"),
                    g.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0),
                    g.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0),
                    g.get("w").and_then(|v| v.as_f64()).unwrap_or(0.0),
                    g.get("h").and_then(|v| v.as_f64()).unwrap_or(0.0)
                ],
            )
            .map_err(|e| e.to_string())?;
        }
        for d in &group_deletes {
            if let Some(id) = d.as_str() {
                conn.execute("DELETE FROM groups WHERE board_id=?1 AND id=?2", params![board_id, id])
                    .map_err(|e| e.to_string())?;
                conn.execute(
                    "UPDATE nodes SET group_id=NULL WHERE board_id=?1 AND group_id=?2",
                    params![board_id, id],
                )
                .map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    })();
    match outcome {
        Ok(()) => conn.execute_batch("COMMIT;").map_err(|e| e.to_string()),
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK;");
            Err(e)
        }
    }
}

pub fn update_stack(conn: &Connection, board_id: &str, args: &serde_json::Value) -> Result<(), String> {
    let items = args.get("assignments").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    conn.execute_batch("BEGIN;").map_err(|e| e.to_string())?;
    let outcome = (|| -> Result<(), String> {
        for a in &items {
            let id = a.get("id").and_then(|v| v.as_str()).unwrap_or_default();
            conn.execute(
                "UPDATE nodes SET stack_id=?3, stack_order=?4, x=?5, y=?6 WHERE board_id=?1 AND id=?2",
                params![
                    board_id,
                    id,
                    a.get("stackId").and_then(|v| v.as_str()),
                    a.get("stackOrder").and_then(|v| v.as_i64()).unwrap_or(0),
                    a.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0),
                    a.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0)
                ],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(())
    })();
    match outcome {
        Ok(()) => conn.execute_batch("COMMIT;").map_err(|e| e.to_string()),
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK;");
            Err(e)
        }
    }
}

/// 撤销/重做落库：用快照整体替换本板内容。
pub fn restore_board(conn: &Connection, board_id: &str, snap: &serde_json::Value) -> Result<(), String> {
    let nodes: Vec<CanvasNode> = serde_json::from_value(
        snap.get("nodes").cloned().unwrap_or(serde_json::json!([])),
    )
    .map_err(|e| format!("快照 nodes 不合法: {e}"))?;
    let edges: Vec<CanvasEdge> = serde_json::from_value(
        snap.get("edges").cloned().unwrap_or(serde_json::json!([])),
    )
    .map_err(|e| format!("快照 edges 不合法: {e}"))?;
    let groups: Vec<CanvasGroup> = serde_json::from_value(
        snap.get("groups").cloned().unwrap_or(serde_json::json!([])),
    )
    .map_err(|e| format!("快照 groups 不合法: {e}"))?;

    conn.execute_batch("BEGIN;").map_err(|e| e.to_string())?;
    let outcome = (|| -> Result<(), String> {
        conn.execute("DELETE FROM nodes WHERE board_id=?1", params![board_id]).map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM edges WHERE board_id=?1", params![board_id]).map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM groups WHERE board_id=?1", params![board_id]).map_err(|e| e.to_string())?;
        for mut n in nodes {
            n.board_id = board_id.to_string();
            upsert_node(conn, &n)?;
        }
        for mut e in edges {
            e.board_id = board_id.to_string();
            upsert_edge(conn, &e)?;
        }
        for mut g in groups {
            g.board_id = board_id.to_string();
            upsert_group(conn, &g)?;
        }
        Ok(())
    })();
    match outcome {
        Ok(()) => conn.execute_batch("COMMIT;").map_err(|e| e.to_string()),
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK;");
            Err(e)
        }
    }
}

pub fn get_conversation(conn: &Connection, board_id: &str) -> Result<(Vec<ChatMessage>, Vec<GenTask>), String> {    let mut mstmt = conn
        .prepare(
            "SELECT id, board_id, role, body, created_at, ref_node_ids, result_node_ids, task_id
             FROM messages WHERE board_id=?1 ORDER BY created_at ASC",
        )
        .map_err(|e| e.to_string())?;
    let messages = mstmt
        .query_map(params![board_id], |r| {
            Ok(ChatMessage {
                id: r.get(0)?,
                board_id: r.get(1)?,
                role: r.get(2)?,
                body: r.get(3)?,
                created_at: r.get(4)?,
                ref_node_ids: json_vec(&r.get::<_, String>(5)?),
                result_node_ids: json_vec(&r.get::<_, String>(6)?),
                task_id: r.get(7)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    let mut tstmt = conn
        .prepare(
            "SELECT id, board_id, task_node_id, status, wake_state, media_type, ratio,
                    duration_tier, count, ref_node_ids, result_node_ids, error, created_at, updated_at, provider
             FROM tasks WHERE board_id=?1 ORDER BY created_at ASC",
        )
        .map_err(|e| e.to_string())?;
    let tasks = tstmt
        .query_map(params![board_id], |r| {
            Ok(GenTask {
                id: r.get(0)?,
                board_id: r.get(1)?,
                task_node_id: r.get(2)?,
                status: r.get(3)?,
                wake_state: r.get(4)?,
                media_type: r.get(5)?,
                ratio: r.get(6)?,
                duration_tier: r.get(7)?,
                count: r.get(8)?,
                ref_node_ids: json_vec(&r.get::<_, String>(9)?),
                result_node_ids: json_vec(&r.get::<_, String>(10)?),
                error: r.get(11)?,
                created_at: r.get(12)?,
                updated_at: r.get(13)?,
                provider: r.get(14)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    Ok((messages, tasks))
}

// --- P004：媒体 GC 用到的 blob 查询 -----------------------------------------

/// 收集指定节点的全部媒体 blob_key（原图 / 缩略图 / 海报）。
pub fn collect_blob_keys(
    conn: &Connection,
    board_id: &str,
    ids: &[String],
) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    let mut stmt = conn
        .prepare(
            "SELECT image_blob_key, thumb_blob_key, poster_blob_key
             FROM nodes WHERE board_id=?1 AND id=?2",
        )
        .map_err(|e| e.to_string())?;
    for id in ids {
        let row: Option<(Option<String>, Option<String>, Option<String>)> = stmt
            .query_row(params![board_id, id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some((a, b, c)) = row {
            out.extend([a, b, c].into_iter().flatten());
        }
    }
    Ok(out)
}

/// 本板当前仍被任何节点引用的 blob_key 集合（判断能否回收 / 能否从回收站搬回）。
pub fn blob_keys_in_use(
    conn: &Connection,
    board_id: &str,
) -> Result<std::collections::HashSet<String>, String> {
    let mut set = std::collections::HashSet::new();
    let mut stmt = conn
        .prepare("SELECT image_blob_key, thumb_blob_key, poster_blob_key FROM nodes WHERE board_id=?1")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![board_id], |r| {
            Ok((
                r.get::<_, Option<String>>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        let (a, b, c) = row.map_err(|e| e.to_string())?;
        for k in [a, b, c].into_iter().flatten() {
            set.insert(k);
        }
    }
    Ok(set)
}

// --- P007：生图任务 ---------------------------------------------------------

const TASK_COLS: &str = "id, board_id, task_node_id, status, wake_state, media_type, ratio,
    duration_tier, count, ref_node_ids, result_node_ids, error, created_at, updated_at, provider";

fn map_task(r: &rusqlite::Row<'_>) -> rusqlite::Result<GenTask> {
    Ok(GenTask {
        id: r.get(0)?,
        board_id: r.get(1)?,
        task_node_id: r.get(2)?,
        status: r.get(3)?,
        wake_state: r.get(4)?,
        media_type: r.get(5)?,
        ratio: r.get(6)?,
        duration_tier: r.get(7)?,
        count: r.get(8)?,
        ref_node_ids: json_vec(&r.get::<_, String>(9)?),
        result_node_ids: json_vec(&r.get::<_, String>(10)?),
        error: r.get(11)?,
        created_at: r.get(12)?,
        updated_at: r.get(13)?,
        provider: r.get(14)?,
    })
}

pub fn get_task(conn: &Connection, task_id: &str) -> Result<Option<GenTask>, String> {
    let sql = format!("SELECT {TASK_COLS} FROM tasks WHERE id=?1");
    conn.query_row(&sql, params![task_id], |r| map_task(r))
        .optional()
        .map_err(|e| e.to_string())
}

/// 启动时捞回来要重跑的任务：pending 的，以及上次进程死掉时卡在 generating 的。
pub fn list_tasks_needing_run(conn: &Connection) -> Result<Vec<GenTask>, String> {
    let sql = format!(
        "SELECT {TASK_COLS} FROM tasks
         WHERE status IN ('pending','generating') AND media_type='image'
         ORDER BY created_at ASC"
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |r| map_task(r)).map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}
