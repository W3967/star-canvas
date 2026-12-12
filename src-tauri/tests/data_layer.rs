// P002 数据层验收测试
//
// 覆盖用户要求的三项证据：
//   1. 建板/删板/备份往返一致性
//   2. 杀进程重开数据完整（用"关连接再新开"等价模拟进程重启）
//   3. 迁移前后表结构 diff
use ranmiki_canvas_lib::backup;
use ranmiki_canvas_lib::db::{self, CanvasEdge, CanvasGroup, CanvasNode, ChatMessage, Db, GenTask};
use ranmiki_canvas_lib::preset;
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

fn tmp_dir(tag: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("star-canvas-test-{tag}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn sample_node(board_id: &str, id: &str, title: &str) -> CanvasNode {
    CanvasNode {
        id: id.into(),
        board_id: board_id.into(),
        kind: "image".into(),
        title: title.into(),
        body: String::new(),
        status: Some("baseline".into()),
        x: 10.5,
        y: 20.25,
        w: 260.0,
        h: 294.0,
        z: 3,
        preset_key: Some("s1".into()),
        image_blob_key: Some(format!("{board_id}/{id}.png")),
        thumb_blob_key: Some(format!("{board_id}/thumb/{id}.webp")),
        orig_filename: Some("S1_half.png".into()),
        mime: Some("image/png".into()),
        natural_w: Some(1024),
        natural_h: Some(1024),
        group_id: None,
        stack_id: None,
        stack_order: 0,
        locked: false,
        pin_color: Some("#f2c572".into()),
        task_id: None,
        prompt: None,
        ratio: None,
        ref_node_ids: vec!["ref-a".into(), "ref-b".into()],
        checklist: Some(serde_json::json!({"银白渐变紫发": "pass"})),
        duration_sec: None,
        poster_blob_key: None,
        generated_at: None,
    }
}

/// 迁移：空库打开后应到最新版本，表齐全，字段数符合设计。
#[test]
fn migration_creates_six_tables_with_expected_columns() {
    let dir = tmp_dir("migrate");
    let database = Db::open(&dir).unwrap();

    assert_eq!(
        database.schema_version().unwrap(),
        3,
        "应迁移到 v3（P012b 加了资产库 assets 表）"
    );

    let conn = database.lock();
    let expected = [
        ("boards", 5),
        ("nodes", 31),
        ("edges", 5),
        ("groups", 9),
        ("tasks", 18),
        ("messages", 8),
        ("assets", 9),
    ];
    for (table, want_cols) in expected {
        let cols: i64 = conn
            .query_row(
                &format!("SELECT COUNT(*) FROM pragma_table_info('{table}')"),
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(cols, want_cols, "{table} 字段数不符");
    }

    // 索引与外键开关
    let fk: i64 = conn
        .query_row("PRAGMA foreign_keys", [], |r| r.get(0))
        .unwrap();
    assert_eq!(fk, 1, "外键必须开启，删板才能级联");
}

/// 建板 → 写节点/连线/分组 → 读回 → 删板级联清空。
#[test]
fn board_create_read_delete_cascade() {
    let dir = tmp_dir("crud");
    let database = Db::open(&dir).unwrap();
    let board = {
        let conn = database.lock();
        db::create_board(&conn, "board-1", "兰未晞 · 设定与星空裙", 1000).unwrap()
    };
    assert_eq!(board.title, "兰未晞 · 设定与星空裙");

    {
        let conn = database.lock();
        let n1 = sample_node("board-1", "n1", "S1 半身主图");
        let n2 = sample_node("board-1", "n2", "S2 全身");
        db::upsert_node(&conn, &n1).unwrap();
        db::upsert_node(&conn, &n2).unwrap();
        db::upsert_edge(
            &conn,
            &CanvasEdge {
                id: "e1".into(),
                board_id: "board-1".into(),
                from_id: "n1".into(),
                to_id: "n2".into(),
                label: "参考".into(),
            },
        )
        .unwrap();
        db::upsert_group(
            &conn,
            &CanvasGroup {
                id: "g1".into(),
                board_id: "board-1".into(),
                title: "基准与锁定".into(),
                color: "#f2c572".into(),
                x: 0.0,
                y: 0.0,
                w: 400.0,
                h: 854.0,
                items: vec!["n1".into(), "n2".into()],
            },
        )
        .unwrap();
    }

    {
        let conn = database.lock();
        let data = db::get_board_data(&conn, "board-1").unwrap();
        assert_eq!(data.nodes.len(), 2);
        assert_eq!(data.edges.len(), 1);
        assert_eq!(data.groups.len(), 1);
        // JSON 字段往返
        assert_eq!(data.nodes[0].ref_node_ids, vec!["ref-a", "ref-b"]);
        assert_eq!(
            data.nodes[0].checklist.as_ref().unwrap()["银白渐变紫发"],
            "pass"
        );
        assert_eq!(data.nodes[0].x, 10.5);
        assert!(data.nodes[0].pin_color.is_some());
    }

    {
        let conn = database.lock();
        // 最后一张不能删，先留一块空板，再验证删 board-1 会级联清掉它的子表。
        db::create_board(&conn, "keeper", "留一张", 1).unwrap();
        db::delete_board(&conn, "board-1").unwrap();
        // 级联：子表全空
        let nodes: i64 = conn
            .query_row("SELECT COUNT(*) FROM nodes", [], |r| r.get(0))
            .unwrap();
        let edges: i64 = conn
            .query_row("SELECT COUNT(*) FROM edges", [], |r| r.get(0))
            .unwrap();
        let groups: i64 = conn
            .query_row("SELECT COUNT(*) FROM groups", [], |r| r.get(0))
            .unwrap();
        assert_eq!((nodes, edges, groups), (0, 0, 0), "删板必须级联清空子表");
    }
}

/// 杀进程重开：关掉连接、重新 open，数据和 schema 版本都在。
#[test]
fn reopen_after_restart_keeps_data() {
    let dir = tmp_dir("restart");
    {
        let database = Db::open(&dir).unwrap();
        let conn = database.lock();
        db::create_board(&conn, "board-r", "重启测试", 2000).unwrap();
        db::upsert_node(&conn, &sample_node("board-r", "nr", "S1")).unwrap();
    } // 连接在这里 drop，等价于杀进程

    let database = Db::open(&dir).unwrap();
    // 注意顺序：schema_version() 内部会 lock()，必须先查完再拿 conn，
    // 否则同一线程对 std::sync::Mutex 重入 lock = 死锁（P002 第一次跑就挂在这）。
    assert_eq!(database.schema_version().unwrap(), 3);
    let conn = database.lock();
    let data = db::get_board_data(&conn, "board-r").unwrap();
    assert_eq!(data.board.title, "重启测试");
    assert_eq!(data.nodes.len(), 1);
    assert_eq!(data.nodes[0].title, "S1");
}

/// 备份往返：导出 → 清空 → 导入 → 数据逐字段一致；含媒体文件时也一致。
#[test]
fn backup_roundtrip_is_lossless() {
    let dir = tmp_dir("backup");
    let database = Db::open(&dir).unwrap();

    // 造数据 + 媒体文件
    {
        let conn = database.lock();
        db::create_board(&conn, "b1", "备份板", 3000).unwrap();
        let mut node = sample_node("b1", "bn1", "S1 基准");
        node.ref_node_ids = vec![];
        node.checklist = Some(serde_json::json!({"紫罗兰星芒瞳": "pass", "面部无痣": "na"}));
        db::upsert_node(&conn, &node).unwrap();
    }
    let media_dir = database.data_dir.join("media").join("b1");
    fs::create_dir_all(media_dir.join("thumb")).unwrap();
    fs::write(media_dir.join("bn1.png"), b"PNGDATA-0123456789").unwrap();
    fs::write(media_dir.join("thumb").join("bn1.webp"), b"WEBP-0123").unwrap();

    let before = {
        let conn = database.lock();
        db::get_board_data(&conn, "b1").unwrap()
    };

    let zip_path = dir.join("backup.zip");
    let info = backup::export(&database, &zip_path, 4000).unwrap();
    assert!(info.bytes > 0);
    assert!(zip_path.exists());

    // 删掉备份板（系统必须还留一张，所以先放一块空板）
    {
        let conn = database.lock();
        db::create_board(&conn, "keeper", "留一张", 1).unwrap();
        db::delete_board(&conn, "b1").unwrap();
    }
    fs::remove_dir_all(database.data_dir.join("media")).unwrap();
    assert_eq!(db::list_boards(&database.lock()).unwrap().len(), 1);

    // 导入
    backup::import(&database, &zip_path, 5000).unwrap();

    let after = {
        let conn = database.lock();
        db::get_board_data(&conn, "b1").unwrap()
    };
    assert_eq!(after.board.title, before.board.title);
    assert_eq!(after.nodes.len(), before.nodes.len());
    assert_eq!(after.nodes[0].title, before.nodes[0].title);
    assert_eq!(after.nodes[0].checklist, before.nodes[0].checklist);
    assert_eq!(after.nodes[0].status, before.nodes[0].status);

    // 媒体文件也要回来
    let png = database.data_dir.join("media").join("b1").join("bn1.png");
    let webp = database
        .data_dir
        .join("media")
        .join("b1")
        .join("thumb")
        .join("bn1.webp");
    assert_eq!(fs::read(png).unwrap(), b"PNGDATA-0123456789");
    assert_eq!(fs::read(webp).unwrap(), b"WEBP-0123");
}

/// 恶意备份包：zip 里带 `../` 越界路径必须被拒（且不写穿目录）。
#[test]
fn import_rejects_path_traversal() {
    let dir = tmp_dir("zip-slip");
    let database = Db::open(&dir).unwrap();

    let evil = dir.join("evil.zip");
    {
        use std::io::Write;
        let file = fs::File::create(&evil).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default();
        zip.start_file("../escape.txt", opts).unwrap();
        zip.write_all(b"pwned").unwrap();
        zip.start_file("star-canvas.sqlite3", opts).unwrap();
        zip.write_all(b"not-a-db").unwrap();
        zip.finish().unwrap();
    }

    let err = backup::import(&database, &evil, 6000).unwrap_err();
    assert!(!err.is_empty(), "必须报错");
    assert!(
        !dir.join("..").join("escape.txt").exists(),
        "越界文件不能被写出"
    );
}

/// 导入留底目录只保留最近 3 份。
#[test]
fn rollback_dirs_kept_at_most_three() {
    fn count(d: &std::path::Path) -> usize {
        fs::read_dir(d)
            .unwrap()
            .flatten()
            .filter(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with("backup-before-import-")
            })
            .count()
    }
    let dir = tmp_dir("prune");
    for i in 0..5 {
        fs::create_dir_all(dir.join(format!("backup-before-import-{}", 1000 + i))).unwrap();
        // 拉开 mtime，prune 是按修改时间排序的
        std::thread::sleep(std::time::Duration::from_millis(15));
    }
    assert_eq!(count(&dir), 5);
    ranmiki_canvas_lib::backup::prune_rollbacks(&dir, 3);
    assert_eq!(count(&dir), 3, "应只保留最近 3 份留底");
}

/// 撤销快照**不带 boardId**（前端 snapshotOf 的形状），restore 必须能接受。
/// 这是 P004 实测抓到的真 bug：缺 boardId 时反序列化失败，撤销整块失效。
#[test]
fn restore_board_accepts_snapshot_without_board_id() {
    let dir = tmp_dir("restore-noid");
    let database = Db::open(&dir).unwrap();
    let board_id = "b-restore";
    {
        let conn = database.lock();
        db::create_board(&conn, board_id, "撤销测试", 1000).unwrap();
        db::upsert_node(&conn, &sample_node(board_id, "r1", "节点1")).unwrap();
        db::upsert_node(&conn, &sample_node(board_id, "r2", "节点2")).unwrap();
        db::upsert_group(
            &conn,
            &CanvasGroup {
                id: "rg".into(),
                board_id: board_id.into(),
                title: "组".into(),
                color: "#9b8cf2".into(),
                x: 0.0,
                y: 0.0,
                w: 10.0,
                h: 10.0,
                items: vec!["r1".into()],
            },
        )
        .unwrap();
    }

    // 模拟前端快照：**没有 boardId 字段**
    let snapshot = serde_json::json!({
        "nodes": [
            {"id":"r1","kind":"image","title":"节点1","body":"","status":null,
             "x":1.0,"y":2.0,"w":3.0,"h":4.0,"z":1,
             "presetKey":null,"imageBlobKey":null,"thumbBlobKey":null,
             "origFilename":null,"mime":null,"naturalW":null,"naturalH":null,
             "groupId":null,"stackId":null,"stackOrder":0,"locked":false,
             "pinColor":null,"taskId":null,"prompt":null,"ratio":null,
             "refNodeIds":[],"checklist":null,"durationSec":null,
             "posterBlobKey":null,"generatedAt":null}
        ],
        "edges": [],
        "groups": []
    });

    let conn = database.lock();
    db::restore_board(&conn, board_id, &snapshot).expect("不带 boardId 的快照必须能恢复");
    let data = db::get_board_data(&conn, board_id).unwrap();
    assert_eq!(data.nodes.len(), 1, "快照里只剩 1 个节点");
    assert_eq!(data.nodes[0].title, "节点1");
    assert_eq!(data.nodes[0].board_id, board_id, "boardId 应由入参补上");
    assert_eq!(data.groups.len(), 0, "快照里没有分组，应被清空");
}

/// 媒体 GC：删节点把未引用的媒体移进回收站；撤销恢复再把它们搬回来。
/// 这两个要求必须同时成立，所以测试把它们串在一条链上验。
#[test]
fn gc_trashes_media_on_delete_and_restores_on_undo() {
    use ranmiki_canvas_lib::gc;

    let dir = tmp_dir("gc");
    let database = Db::open(&dir).unwrap();
    let board_id = "board-gc";

    {
        let conn = database.lock();
        db::create_board(&conn, board_id, "GC 测试", 1000).unwrap();
    }

    // 真实媒体文件
    let media_dir = database.data_dir.join("media").join(board_id);
    fs::create_dir_all(media_dir.join("thumb")).unwrap();
    fs::write(media_dir.join("gn1.png"), b"ORIGINAL-BYTES").unwrap();
    fs::write(media_dir.join("thumb").join("gn1.webp"), b"THUMB-BYTES").unwrap();

    let mut node = sample_node(board_id, "gn1", "带图节点");
    node.image_blob_key = Some(format!("{board_id}/gn1.png"));
    node.thumb_blob_key = Some(format!("{board_id}/thumb/gn1.webp"));
    {
        let conn = database.lock();
        db::upsert_node(&conn, &node).unwrap();
    }

    // 撤销要用的快照（形状 = restore_board 期待的 {nodes,edges,groups}）
    let snapshot = {
        let conn = database.lock();
        let data = db::get_board_data(&conn, board_id).unwrap();
        serde_json::json!({ "nodes": data.nodes, "edges": data.edges, "groups": data.groups })
    };

    // --- 删节点：库记录消失，媒体进回收站 ---
    let moved = {
        let conn = database.lock();
        gc::delete_nodes_with_gc(&conn, &dir, board_id, &["gn1".to_string()]).unwrap()
    };
    assert_eq!(moved, 2, "原图 + 缩略图都应移入回收站");
    assert!(!media_dir.join("gn1.png").exists(), "原图应离开 media");
    assert!(
        dir.join("trash").join(board_id).join("gn1.png").exists(),
        "原图应进回收站"
    );
    assert!(
        dir.join("trash")
            .join(board_id)
            .join("thumb")
            .join("gn1.webp")
            .exists(),
        "缩略图应进回收站"
    );
    {
        let conn = database.lock();
        assert!(db::get_node(&conn, board_id, "gn1").unwrap().is_none());
    }

    // --- 撤销：快照恢复，媒体从回收站搬回来，字节一致 ---
    let restored = {
        let conn = database.lock();
        gc::restore_board_with_gc(&conn, &dir, board_id, &snapshot).unwrap()
    };
    assert_eq!(restored, 2, "两个文件都该搬回");
    assert!(media_dir.join("gn1.png").exists(), "撤销后原图必须回来");
    assert_eq!(
        fs::read(media_dir.join("gn1.png")).unwrap(),
        b"ORIGINAL-BYTES",
        "回来的必须是同一份字节"
    );
    {
        let conn = database.lock();
        assert!(db::get_node(&conn, board_id, "gn1").unwrap().is_some());
    }
}

/// 共用媒体不能被误删：两个节点指向同一 blob，删一个，文件应原地不动。
#[test]
fn gc_keeps_blob_still_referenced_by_another_node() {
    use ranmiki_canvas_lib::gc;

    let dir = tmp_dir("gc-shared");
    let database = Db::open(&dir).unwrap();
    let board_id = "board-share";
    {
        let conn = database.lock();
        db::create_board(&conn, board_id, "共用测试", 1000).unwrap();
    }
    let media_dir = database.data_dir.join("media").join(board_id);
    fs::create_dir_all(&media_dir).unwrap();
    fs::write(media_dir.join("shared.png"), b"SHARED").unwrap();

    let mut a = sample_node(board_id, "a", "A");
    a.image_blob_key = Some(format!("{board_id}/shared.png"));
    a.thumb_blob_key = None;
    let mut b = sample_node(board_id, "b", "B");
    b.image_blob_key = Some(format!("{board_id}/shared.png"));
    b.thumb_blob_key = None;
    {
        let conn = database.lock();
        db::upsert_node(&conn, &a).unwrap();
        db::upsert_node(&conn, &b).unwrap();
    }

    let moved = {
        let conn = database.lock();
        gc::delete_nodes_with_gc(&conn, &dir, board_id, &["a".to_string()]).unwrap()
    };
    assert_eq!(moved, 0, "还有节点引用，不该回收");
    assert!(media_dir.join("shared.png").exists(), "文件必须原地保留");
}

/// 回收站过期清理：7 天前的文件会被删，新文件保留。
#[test]
fn trash_prune_removes_only_expired_files() {
    use ranmiki_canvas_lib::media;

    let dir = tmp_dir("trash-prune");
    let stale = dir.join("trash").join("b").join("old.png");
    let fresh = dir.join("trash").join("b").join("new.png");
    fs::create_dir_all(stale.parent().unwrap()).unwrap();
    fs::write(&stale, b"old").unwrap();
    fs::write(&fresh, b"new").unwrap();

    // 把 old.png 的 mtime 拨到 10 天前
    let old_time = std::time::SystemTime::now() - std::time::Duration::from_secs(10 * 24 * 3600);
    filetime_set(&stale, old_time);

    let removed = media::prune_trash(&dir, media::TRASH_KEEP_DAYS);
    assert_eq!(removed, 1, "只删过期的那一个");
    assert!(!stale.exists(), "10 天前的应被删");
    assert!(fresh.exists(), "新的必须保留");
}

/// Rust std 没有改 mtime 的 API。Windows 用 PowerShell，其它系统用 GNU touch。
fn filetime_set(path: &std::path::Path, time: std::time::SystemTime) {
    if cfg!(windows) {
        let _ = std::process::Command::new("powershell")
            .args([
                "-NoProfile",
                "-Command",
                &format!(
                    "(Get-Item -LiteralPath '{}').LastWriteTime = (Get-Date).AddDays(-10)",
                    path.display()
                ),
            ])
            .output();
        return;
    }
    let secs = time
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let stamp = format!("@{secs}");
    let status = std::process::Command::new("touch")
        .args(["-d", &stamp, &path.display().to_string()])
        .status()
        .expect("touch 应存在");
    assert!(status.success(), "touch 没能把 mtime 拨到过去");
}

/// 缩略图生成：尺寸不超过 720，且能解码回来。
#[test]
fn thumbnail_is_capped_and_decodable() {
    // 造一张 1600x1200 的 PNG
    let img = image::RgbImage::from_fn(1600, 1200, |x, y| {
        image::Rgb([(x % 256) as u8, (y % 256) as u8, 128])
    });
    let mut png = Vec::new();
    img.write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
        .unwrap();

    let thumb = ranmiki_canvas_lib::media::make_thumbnail(&png, 720).unwrap();
    let decoded = image::load_from_memory(&thumb).unwrap();
    assert!(decoded.width() <= 720 && decoded.height() <= 720);
    assert!(thumb.len() < png.len(), "缩略图应比原图小");
}

// --- P005 模板板导入 -------------------------------------------------------

const SHEET_FILES: &[&str] = &[
    "S1_half.png",
    "S2_full.png",
    "S3_turnaround.png",
    "S4_faces.png",
    "S5_winter.png",
    "S6_indoor.png",
    "S7_indoor_bust.png",
    "S8_gothic.png",
    "S9_gothic_kneel.png",
    "S10_detail_clothing.png",
    "S11_detail_accessories.png",
    "S12_detail_eyes.png",
];

const LABEL_BODY: &str = "\
S1 半身主图是唯一外形基准。\n\
S2 全身 · S3 三视图 · S4 表情 —— 参考 S1。\n\
S5–S9 服装差分 —— 参考 S1 的脸与 S2 的比例。\n\
S10–S12 局部拆解 —— 参考 S1 的发饰、服饰与眼部。";

fn png_bytes(w: u32, h: u32, color: [u8; 3]) -> Vec<u8> {
    let image = image::RgbImage::from_pixel(w, h, image::Rgb(color));
    let mut buf = Vec::new();
    image
        .write_to(&mut std::io::Cursor::new(&mut buf), image::ImageFormat::Png)
        .unwrap();
    buf
}

fn write_zip(path: &Path, files: &[(String, Vec<u8>)]) {
    let file = fs::File::create(path).unwrap();
    let mut zip = zip::ZipWriter::new(file);
    let opts = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);
    for (name, bytes) in files {
        zip.start_file(name, opts).unwrap();
        zip.write_all(bytes).unwrap();
    }
    zip.finish().unwrap();
}

/// `sizes` 与 SHEET_FILES 一一对应。返回文件名 → 原始 PNG 字节，方便核对原图没被重编码。
fn build_sheet_zip(path: &Path, prefix: &str, sizes: &[(u32, u32)]) -> HashMap<String, Vec<u8>> {
    assert_eq!(sizes.len(), SHEET_FILES.len());
    let mut files = Vec::new();
    let mut by_name = HashMap::new();
    for (name, &(w, h)) in SHEET_FILES.iter().zip(sizes) {
        let bytes = png_bytes(w, h, [30, 60, 90]);
        by_name.insert((*name).to_string(), bytes.clone());
        files.push((format!("{prefix}{name}"), bytes));
    }
    files.push((
        "ranmiki-character-sheet-main/README.md".into(),
        b"# not an image".to_vec(),
    ));
    write_zip(path, &files);
    by_name
}

fn layout_sizes() -> Vec<(u32, u32)> {
    vec![
        (100, 100),
        (50, 100),
        (2000, 1000),
        (100, 100),
        (100, 100),
        (100, 100),
        (100, 100),
        (100, 100),
        (100, 100),
        (100, 100),
        (100, 100),
        (200, 40),
    ]
}

fn open_board(tag: &str) -> (PathBuf, Db, String) {
    let dir = tmp_dir(tag);
    let database = Db::open(&dir).unwrap();
    let id = format!("board-{tag}");
    {
        let conn = database.lock();
        db::create_board(&conn, &id, "测试板", 1).unwrap();
    }
    (dir, database, id)
}

fn node<'a>(data: &'a db::BoardData, id: &str) -> &'a CanvasNode {
    data.nodes
        .iter()
        .find(|node| node.id == id)
        .unwrap_or_else(|| panic!("缺少节点 {id}"))
}

fn group<'a>(data: &'a db::BoardData, title: &str) -> &'a CanvasGroup {
    data.groups
        .iter()
        .find(|group| group.title == title)
        .unwrap_or_else(|| panic!("缺少分组 {title}"))
}

/// GitHub「Download ZIP」那种多一层目录 + assets/ 的压缩包，导入后是 14 节点、5 组、12 条线。
#[test]
fn preset_import_builds_fourteen_nodes_five_groups_and_lineage() {
    let (dir, database, board) = open_board("preset-layout");
    let zip_path = dir.join("sheet.zip");
    let payloads = build_sheet_zip(
        &zip_path,
        "ranmiki-character-sheet-main/assets/",
        &layout_sizes(),
    );
    {
        let conn = database.lock();
        preset::import_character_sheet(&conn, &dir, &board, &zip_path).unwrap();
        let data = db::get_board_data(&conn, &board).unwrap();

        assert_eq!(data.nodes.len(), 14, "12 图 + 锁定清单 + 设定集文本");
        assert_eq!(data.edges.len(), 12, "11 条参考 + 1 条锁定");
        assert_eq!(data.groups.len(), 5);

        let s1 = node(&data, "preset-s1");
        assert_eq!(s1.title, "S1 半身主图 · 基准");
        assert_eq!(s1.status.as_deref(), Some("baseline"));
        assert_eq!(s1.preset_key.as_deref(), Some("s1"));
        assert_eq!(s1.natural_w, Some(100));
        assert_eq!(s1.natural_h, Some(100));
        assert_eq!(s1.w, 260.0);
        assert_eq!(s1.h, 294.0);
        assert_eq!(s1.x, 30.0);
        assert_eq!(s1.y, 570.0);
        assert_eq!(s1.orig_filename.as_deref(), Some("S1_half.png"));
        assert_eq!(s1.mime.as_deref(), Some("image/png"));
        assert!(!s1.locked);

        let s2 = node(&data, "preset-s2");
        assert_eq!(s2.status.as_deref(), Some("candidate"));
        assert_eq!(s2.natural_w, Some(50));
        assert_eq!(s2.natural_h, Some(100));
        assert_eq!(s2.h, 554.0, "高度跟原图比例走，不写死");
        assert_eq!(s2.x, 730.0);
        assert_eq!(s2.y, 48.0);

        let s3 = node(&data, "preset-s3");
        assert_eq!(s3.natural_w, Some(2000));
        assert_eq!(s3.natural_h, Some(1000));
        assert_eq!(s3.h, 164.0);
        assert_eq!(s3.x, 1026.0);
        assert_eq!(s3.y, 48.0);
        assert_eq!(node(&data, "preset-s4").x, 1322.0);

        let s12 = node(&data, "preset-s12");
        assert_eq!(s12.natural_w, Some(200));
        assert_eq!(s12.natural_h, Some(40));
        assert_eq!(s12.h, 86.0);
        assert!(s12.h < node(&data, "preset-s10").h);

        let label = node(&data, "preset-label");
        assert_eq!(label.kind, "text");
        assert_eq!(label.title, "S1–S12 设定集 · v1.3.1");
        assert_eq!(label.body, LABEL_BODY);
        assert!(label.preset_key.is_none());
        assert_eq!(label.x, 30.0);
        assert_eq!(label.y, 48.0);
        assert_eq!(label.w, 340.0);
        assert_eq!(label.h, 150.0);

        let checklist = node(&data, "preset-checklist");
        assert_eq!(checklist.title, "锁定清单 · 兰未晞");
        assert!(checklist.body.contains("☐ 银白渐变紫发"));
        assert!(checklist.body.contains("☐ 八芒星胸针"));
        assert!(checklist.body.contains("☐ 右腕星光手链"));
        assert!(checklist.body.contains("☐ 约7.5头身"));
        assert_eq!(checklist.body.lines().count(), 8);
        assert_eq!(checklist.x, 30.0);
        assert_eq!(checklist.y, 234.0);
        assert_eq!(checklist.w, 340.0);
        assert_eq!(checklist.h, 300.0);
        assert!(
            checklist.checklist.is_none(),
            "勾选状态是 P008，这里只放正文"
        );

        assert!(data.nodes.iter().all(|node| !node.title.contains("提示词")));

        let base = group(&data, "基准与锁定");
        assert_eq!(base.color, "#f2c572");
        assert_eq!(base.x, 0.0);
        assert_eq!(base.y, 0.0);
        assert_eq!(base.w, 400.0);
        assert_eq!(base.h, 894.0);
        assert_eq!(
            base.items,
            vec!["preset-label", "preset-checklist", "preset-s1"]
        );

        let core = group(&data, "核心设定 S2–S4");
        assert_eq!(core.color, "#9b8cf2");
        assert_eq!(core.x, 700.0);
        assert_eq!(core.y, 0.0);
        assert_eq!(core.w, 912.0);
        assert_eq!(core.h, 632.0);
        assert_eq!(core.items, vec!["preset-s2", "preset-s3", "preset-s4"]);

        let costume = group(&data, "服装差分 S5–S9");
        assert_eq!(costume.color, "#7fb3e8");
        assert_eq!(costume.x, 700.0);
        assert_eq!(costume.y, 722.0);
        assert_eq!(costume.w, 1504.0);
        assert_eq!(costume.h, 372.0);
        assert_eq!(node(&data, "preset-s5").x, 730.0);
        assert_eq!(node(&data, "preset-s5").y, 770.0);
        assert_eq!(node(&data, "preset-s9").x, 1914.0);
        assert_eq!(node(&data, "preset-s9").y, 770.0);

        let detail = group(&data, "局部拆解 S10–S12");
        assert_eq!(detail.color, "#8fd0a8");
        assert_eq!(detail.y, 1184.0);
        assert!(detail.y > costume.y);
        assert_eq!(node(&data, "preset-s12").x, 1322.0);
        assert_eq!(node(&data, "preset-s12").y, 1232.0);

        let results = group(&data, "生成结果");
        assert_eq!(results.color, "#e79ec4");
        assert_eq!(results.x, 2504.0);
        assert!(results.x > core.x);
        assert_eq!(results.w, 780.0);
        assert_eq!(results.h, 540.0);
        assert!(results.items.is_empty());
        assert!(data
            .nodes
            .iter()
            .all(|node| node.group_id.as_deref() != Some(&results.id)));

        let refs: Vec<&CanvasEdge> = data
            .edges
            .iter()
            .filter(|edge| edge.label == "参考")
            .collect();
        assert_eq!(refs.len(), 11);
        for key in [
            "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9", "s10", "s11", "s12",
        ] {
            assert!(
                refs.iter().any(
                    |edge| edge.from_id == "preset-s1" && edge.to_id == format!("preset-{key}")
                ),
                "S1 → {key} 应标「参考」"
            );
        }
        let lock = data.edges.iter().find(|edge| edge.label == "锁定").unwrap();
        assert_eq!(lock.from_id, "preset-checklist");
        assert_eq!(lock.to_id, "preset-s1");
    }

    let original = dir.join("media").join(&board).join("preset-s1.png");
    let thumb = dir
        .join("media")
        .join(&board)
        .join("thumb")
        .join("preset-s3.webp");
    assert_eq!(fs::read(&original).unwrap(), payloads["S1_half.png"]);
    let decoded = image::open(&thumb).unwrap();
    assert_eq!(decoded.width(), 720);
    assert_eq!(decoded.height(), 360);
    assert!(
        walk_files(&dir.join("media")).into_iter().all(|path| !path
            .file_name()
            .unwrap()
            .to_string_lossy()
            .ends_with(".importing")),
        "成功后不应留下临时文件"
    );
}

/// 再导一次不叠节点。板上已有的节点/分组被换掉，消息和任务记录还在。
/// 坏压缩包在写库前失败，不会把已经导好的板清掉。
#[test]
fn preset_reimport_replaces_canvas_keeps_conversation_and_rejects_bad_zip() {
    let (dir, database, board) = open_board("preset-again");
    let zip_path = dir.join("sheet.zip");
    build_sheet_zip(&zip_path, "assets/", &layout_sizes());
    let user_blob = format!("{board}/user-extra.png");
    {
        let conn = database.lock();
        preset::import_character_sheet(&conn, &dir, &board, &zip_path).unwrap();

        let mut moved = sample_node(&board, "preset-s1", "S1 半身主图 · 基准");
        moved.x = 9999.0;
        db::upsert_node(&conn, &moved).unwrap();
        db::upsert_node(&conn, &sample_node(&board, "user-extra", "用户自己的图")).unwrap();
        db::upsert_group(
            &conn,
            &CanvasGroup {
                id: "user-group".into(),
                board_id: board.clone(),
                title: "我的组".into(),
                color: "#ffffff".into(),
                x: 1.0,
                y: 1.0,
                w: 10.0,
                h: 10.0,
                items: vec!["user-extra".into()],
            },
        )
        .unwrap();
        let media = dir.join("media").join(&board);
        fs::create_dir_all(&media).unwrap();
        fs::write(media.join("user-extra.png"), b"user-bytes").unwrap();
        db::upsert_message(
            &conn,
            &ChatMessage {
                id: "msg-1".into(),
                board_id: board.clone(),
                role: "user".into(),
                body: "别删我".into(),
                created_at: 1,
                ref_node_ids: vec![],
                result_node_ids: vec![],
                task_id: None,
            },
        )
        .unwrap();
        db::upsert_task(
            &conn,
            &GenTask {
                id: "task-1".into(),
                board_id: board.clone(),
                task_node_id: Some("user-extra".into()),
                status: "pending".into(),
                wake_state: "queued".into(),
                media_type: "image".into(),
                ratio: Some("1:1".into()),
                duration_tier: None,
                count: 1,
                ref_node_ids: vec![],
                result_node_ids: vec![],
                error: None,
                provider: Some("comfy".into()),
                created_at: 1,
                updated_at: 1,
            },
        )
        .unwrap();

        preset::import_character_sheet(&conn, &dir, &board, &zip_path).unwrap();
        let data = db::get_board_data(&conn, &board).unwrap();
        assert_eq!(data.nodes.len(), 14);
        assert_eq!(data.edges.len(), 12);
        assert_eq!(data.groups.len(), 5);
        assert_eq!(node(&data, "preset-s1").x, 30.0, "再导入把模板节点摆回原位");
        assert!(data.nodes.iter().all(|node| node.id != "user-extra"));
        assert!(data.groups.iter().all(|group| group.id != "user-group"));
        let (messages, tasks) = db::get_conversation(&conn, &board).unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].body, "别删我");
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0].id, "task-1");
    }
    let trashed = dir.join("trash").join(&user_blob);
    assert!(trashed.is_file(), "被换掉的用户媒体应进回收站");
    assert!(!dir.join("media").join(&user_blob).exists());

    let bad = dir.join("bad.zip");
    fs::write(&bad, b"this is not a zip").unwrap();
    let conn = database.lock();
    let err = preset::import_character_sheet(&conn, &dir, &board, &bad).unwrap_err();
    assert!(err.contains("不是有效 zip"), "{err}");
    let data = db::get_board_data(&conn, &board).unwrap();
    assert_eq!(data.nodes.len(), 14, "坏包不能清掉已经导好的板");
    assert_eq!(node(&data, "preset-s1").natural_w, Some(100));
}

#[test]
fn preset_import_rejects_bad_archives_without_writing() {
    let (dir, database, board) = open_board("preset-bad");
    let conn = database.lock();

    let missing_board =
        preset::import_character_sheet(&conn, &dir, "no-such-board", &dir.join("missing.zip"))
            .unwrap_err();
    assert!(missing_board.contains("不存在"), "{missing_board}");

    let not_zip = dir.join("not.zip");
    fs::write(&not_zip, b"hello").unwrap();
    let err = preset::import_character_sheet(&conn, &dir, &board, &not_zip).unwrap_err();
    assert!(err.contains("不是有效 zip"), "{err}");

    let mut sizes = layout_sizes();
    sizes[6] = (8, 8);
    let mut files = Vec::new();
    for (name, &(w, h)) in SHEET_FILES.iter().zip(&sizes) {
        if *name == "S7_indoor_bust.png" {
            continue;
        }
        files.push((name.to_string(), png_bytes(w, h, [1, 2, 3])));
    }
    let missing = dir.join("missing.zip");
    write_zip(&missing, &files);
    let err = preset::import_character_sheet(&conn, &dir, &board, &missing).unwrap_err();
    assert!(err.contains("S7_indoor_bust.png"), "{err}");

    let mut slipped = files.clone();
    slipped.push(("../escape.txt".into(), b"pwned".to_vec()));
    slipped.push(("S7_indoor_bust.png".into(), png_bytes(8, 8, [1, 2, 3])));
    let evil = dir.join("evil.zip");
    write_zip(&evil, &slipped);
    let err = preset::import_character_sheet(&conn, &dir, &board, &evil).unwrap_err();
    assert!(err.contains("非法路径"), "{err}");
    assert!(!dir.join("escape.txt").exists());
    assert!(!dir.parent().unwrap().join("escape.txt").exists());

    let mut garbage = Vec::new();
    for name in SHEET_FILES {
        let bytes = if *name == "S1_half.png" {
            b"not a png".to_vec()
        } else {
            png_bytes(8, 8, [4, 5, 6])
        };
        garbage.push(((*name).to_string(), bytes));
    }
    let garbage_zip = dir.join("garbage.zip");
    write_zip(&garbage_zip, &garbage);
    let err = preset::import_character_sheet(&conn, &dir, &board, &garbage_zip).unwrap_err();
    assert!(err.contains("S1_half.png"), "{err}");

    let mut jpeg_files = Vec::new();
    let jpeg = {
        let image = image::RgbImage::from_pixel(8, 8, image::Rgb([9, 9, 9]));
        let mut buf = Vec::new();
        image
            .write_to(
                &mut std::io::Cursor::new(&mut buf),
                image::ImageFormat::Jpeg,
            )
            .unwrap();
        buf
    };
    for name in SHEET_FILES {
        let bytes = if *name == "S1_half.png" {
            jpeg.clone()
        } else {
            png_bytes(8, 8, [4, 5, 6])
        };
        jpeg_files.push(((*name).to_string(), bytes));
    }
    let jpeg_zip = dir.join("jpeg.zip");
    write_zip(&jpeg_zip, &jpeg_files);
    let err = preset::import_character_sheet(&conn, &dir, &board, &jpeg_zip).unwrap_err();
    assert!(err.contains("必须是 PNG"), "{err}");

    let data = db::get_board_data(&conn, &board).unwrap();
    assert!(data.nodes.is_empty());
    assert!(data.edges.is_empty());
    assert!(data.groups.is_empty());
}

/// 同名文件同时出现在根目录、assets/ 和 __MACOSX 时，用 assets/ 里的那张。
/// 只有根目录时也能导入。文件名大小写不敏感。
#[test]
fn preset_import_prefers_assets_and_accepts_zip_root() {
    let (dir, database, board) = open_board("preset-rank");
    let zip_path = dir.join("ranked.zip");
    let mut files = Vec::new();
    for name in SHEET_FILES {
        let (root, assets, apple) = if *name == "S1_half.png" {
            ((10, 10), (80, 40), (4, 4))
        } else {
            ((16, 16), (16, 16), (16, 16))
        };
        files.push(((*name).to_string(), png_bytes(root.0, root.1, [1, 0, 0])));
        files.push((
            format!("assets/{name}"),
            png_bytes(assets.0, assets.1, [0, 1, 0]),
        ));
        files.push((
            format!("__MACOSX/assets/{name}"),
            png_bytes(apple.0, apple.1, [0, 0, 1]),
        ));
    }
    write_zip(&zip_path, &files);
    {
        let conn = database.lock();
        preset::import_character_sheet(&conn, &dir, &board, &zip_path).unwrap();
        let data = db::get_board_data(&conn, &board).unwrap();
        assert_eq!(node(&data, "preset-s1").natural_w, Some(80));
        assert_eq!(node(&data, "preset-s1").natural_h, Some(40));
        assert_eq!(data.nodes.len(), 14);
    }

    let root_zip = dir.join("root.zip");
    let mut root_files = Vec::new();
    for name in SHEET_FILES {
        let entry = if *name == "S1_half.png" {
            "S1_Half.PNG".to_string()
        } else {
            (*name).to_string()
        };
        root_files.push((entry, png_bytes(24, 24, [7, 7, 7])));
    }
    write_zip(&root_zip, &root_files);
    let conn = database.lock();
    preset::import_character_sheet(&conn, &dir, &board, &root_zip).unwrap();
    let data = db::get_board_data(&conn, &board).unwrap();
    assert_eq!(data.nodes.len(), 14, "根目录的 PNG 再导一次仍然是一套");
    assert_eq!(node(&data, "preset-s1").natural_w, Some(24));
    assert_eq!(
        node(&data, "preset-s1").orig_filename.as_deref(),
        Some("S1_half.png")
    );
}

/// 文件落位中途失败时，库行和媒体字节都与导入前一致。第一次导入和覆盖再导入都要退回去。
#[test]
fn preset_promote_failure_leaves_board_and_media_unchanged() {
    let (dir, database, board) = open_board("preset-rollback");
    let zip_path = dir.join("sheet.zip");
    build_sheet_zip(&zip_path, "assets/", &layout_sizes());

    {
        let conn = database.lock();
        let before_board = serde_json::to_value(db::get_board_data(&conn, &board).unwrap()).unwrap();
        let before_media = media_snapshot(&dir);
        let err = preset::import_character_sheet_fail_promote_after(
            &conn, &dir, &board, &zip_path, 3,
        )
        .unwrap_err();
        assert!(err.contains("文件落位失败"), "{err}");
        let after_board = serde_json::to_value(db::get_board_data(&conn, &board).unwrap()).unwrap();
        assert_eq!(before_board, after_board, "第一次导入失败不能写入节点");
        assert_eq!(media_snapshot(&dir), before_media, "第一次导入失败不能留下媒体");
        assert!(
            !dir_has_sidecar(&dir),
            "失败后不能留下 .importing 或 .preset-bak"
        );
    }

    {
        let conn = database.lock();
        preset::import_character_sheet(&conn, &dir, &board, &zip_path).unwrap();
        db::upsert_node(&conn, &sample_node(&board, "user-extra", "用户自己的图")).unwrap();
        let media = dir.join("media").join(&board);
        fs::create_dir_all(&media).unwrap();
        fs::write(media.join("user-extra.png"), b"keep-these-bytes").unwrap();
        db::upsert_message(
            &conn,
            &ChatMessage {
                id: "msg-keep".into(),
                board_id: board.clone(),
                role: "user".into(),
                body: "还在".into(),
                created_at: 7,
                ref_node_ids: vec![],
                result_node_ids: vec![],
                task_id: None,
            },
        )
        .unwrap();

        let before_board = serde_json::to_value(db::get_board_data(&conn, &board).unwrap()).unwrap();
        let before_talk = serde_json::to_value(db::get_conversation(&conn, &board).unwrap()).unwrap();
        let before_media = media_snapshot(&dir);
        assert!(before_media.iter().any(|(path, bytes)| {
            path.ends_with("user-extra.png") && bytes == b"keep-these-bytes"
        }));
        assert!(before_media.iter().any(|(path, _)| path.ends_with("preset-s1.png")));

        let err = preset::import_character_sheet_fail_promote_after(
            &conn, &dir, &board, &zip_path, 3,
        )
        .unwrap_err();
        assert!(err.contains("文件落位失败"), "{err}");
        let after_board = serde_json::to_value(db::get_board_data(&conn, &board).unwrap()).unwrap();
        let after_talk = serde_json::to_value(db::get_conversation(&conn, &board).unwrap()).unwrap();
        assert_eq!(before_board, after_board, "再导入失败要把节点原样留下");
        assert_eq!(before_talk, after_talk, "再导入失败不能动对话");
        assert_eq!(media_snapshot(&dir), before_media, "再导入失败要把原图字节原样留下");
        assert!(!dir_has_sidecar(&dir), "失败后不能留下 .importing 或 .preset-bak");
    }
}

fn media_snapshot(dir: &Path) -> Vec<(String, Vec<u8>)> {
    let mut files = walk_files(&dir.join("media"));
    files.extend(walk_files(&dir.join("trash")));
    files.sort();
    files
        .into_iter()
        .map(|path| {
            let rel = path
                .strip_prefix(dir)
                .unwrap()
                .to_string_lossy()
                .replace('\\', "/");
            (rel, fs::read(&path).unwrap())
        })
        .collect()
}

fn dir_has_sidecar(dir: &Path) -> bool {
    walk_files(dir).into_iter().any(|path| {
        let name = path.file_name().unwrap().to_string_lossy();
        name.ends_with(".importing") || name.ends_with(".preset-bak")
    })
}

fn task_row(board_id: &str, id: &str) -> GenTask {
    GenTask {
        id: id.into(),
        board_id: board_id.into(),
        task_node_id: None,
        status: "pending".into(),
        wake_state: "queued".into(),
        media_type: "image".into(),
        ratio: Some("1:1".into()),
        duration_tier: None,
        count: 1,
        ref_node_ids: vec![],
        result_node_ids: vec![],
        error: None,
        provider: Some("comfy".into()),
        created_at: 1,
        updated_at: 1,
    }
}

fn message_row(board_id: &str, id: &str, body: &str) -> ChatMessage {
    ChatMessage {
        id: id.into(),
        board_id: board_id.into(),
        role: "user".into(),
        body: body.into(),
        created_at: 1,
        ref_node_ids: vec![],
        result_node_ids: vec![],
        task_id: None,
    }
}

/// 两张板互不可见；删一张不碰到另一张；最后一张和空标题、不存在的板都被拦住。
#[test]
fn multi_board_isolation_delete_guards_and_empty_title() {
    let dir = tmp_dir("multi-board");
    let database = Db::open(&dir).unwrap();
    {
        let conn = database.lock();
        db::create_board(&conn, "b1", "第一张", 10).unwrap();
        db::create_board(&conn, "b2", "第二张", 20).unwrap();
        db::upsert_node(&conn, &sample_node("b1", "n1", "板上的图")).unwrap();
        db::upsert_node(&conn, &sample_node("b2", "n2", "另一张的图")).unwrap();
        db::upsert_message(&conn, &message_row("b1", "m1", "只在第一张")).unwrap();
        db::upsert_message(&conn, &message_row("b2", "m2", "只在第二张")).unwrap();
        db::upsert_task(&conn, &task_row("b1", "t1")).unwrap();
        db::upsert_task(&conn, &task_row("b2", "t2")).unwrap();

        let b1 = db::get_board_data(&conn, "b1").unwrap();
        let b2 = db::get_board_data(&conn, "b2").unwrap();
        assert_eq!(b1.nodes.iter().map(|n| n.id.as_str()).collect::<Vec<_>>(), vec!["n1"]);
        assert_eq!(b2.nodes.iter().map(|n| n.id.as_str()).collect::<Vec<_>>(), vec!["n2"]);
        let (m1, t1) = db::get_conversation(&conn, "b1").unwrap();
        let (m2, t2) = db::get_conversation(&conn, "b2").unwrap();
        assert_eq!(m1.len(), 1);
        assert_eq!(m1[0].body, "只在第一张");
        assert_eq!(t1.len(), 1);
        assert_eq!(t1[0].id, "t1");
        assert_eq!(m2[0].body, "只在第二张");
        assert_eq!(t2[0].id, "t2");

        let empty = db::create_board(&conn, "nope", "   ", 30).unwrap_err();
        assert!(empty.contains("不能为空"), "{empty}");
        let renamed = db::rename_board(&conn, "b2", " \n ", 40).unwrap_err();
        assert!(renamed.contains("不能为空"), "{renamed}");
        let boards = db::list_boards(&conn).unwrap();
        assert_eq!(boards.iter().find(|b| b.id == "b2").unwrap().title, "第二张");
    }

    let b1_media = dir.join("media").join("b1").join("n1.png");
    let b2_media = dir.join("media").join("b2").join("n2.png");
    let ghost_media = dir.join("media").join("ghost").join("x.png");
    fs::create_dir_all(b1_media.parent().unwrap()).unwrap();
    fs::create_dir_all(b2_media.parent().unwrap()).unwrap();
    fs::create_dir_all(ghost_media.parent().unwrap()).unwrap();
    fs::write(&b1_media, b"board-1").unwrap();
    fs::write(&b2_media, b"board-2").unwrap();
    fs::write(&ghost_media, b"leave-me").unwrap();

    ranmiki_canvas_lib::remove_board(&database, "b1").unwrap();
    assert!(!dir.join("media").join("b1").exists(), "删掉的板媒体目录应消失");
    assert_eq!(fs::read(&b2_media).unwrap(), b"board-2");
    {
        let conn = database.lock();
        assert!(db::get_board_data(&conn, "b1").is_err() || db::get_board_data(&conn, "b1").unwrap().nodes.is_empty());
        let b2 = db::get_board_data(&conn, "b2").unwrap();
        assert_eq!(b2.nodes.len(), 1);
        assert_eq!(b2.nodes[0].title, "另一张的图");
        let (messages, tasks) = db::get_conversation(&conn, "b2").unwrap();
        assert_eq!(messages.len(), 1);
        assert!(tasks.iter().any(|t| t.id == "t2"));
        let (gone_m, gone_t) = db::get_conversation(&conn, "b1").unwrap();
        assert!(gone_m.is_empty() && gone_t.is_empty());
        for table in ["nodes", "edges", "groups", "tasks", "messages"] {
            let n: i64 = conn
                .query_row(
                    &format!("SELECT COUNT(*) FROM {table} WHERE board_id='b1'"),
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(n, 0, "{table} 里不应残留 b1");
        }
    }

    let missing = ranmiki_canvas_lib::remove_board(&database, "ghost").unwrap_err();
    assert!(missing.contains("不存在"), "{missing}");
    assert_eq!(fs::read(&ghost_media).unwrap(), b"leave-me", "删不存在的板不能动媒体");

    let last = ranmiki_canvas_lib::remove_board(&database, "b2").unwrap_err();
    assert!(last.contains("至少保留一张画布"), "{last}");
    assert_eq!(fs::read(&b2_media).unwrap(), b"board-2", "拒绝删最后一张时媒体还在");
    let conn = database.lock();
    assert_eq!(db::list_boards(&conn).unwrap().len(), 1);
    assert_eq!(db::get_board_data(&conn, "b2").unwrap().nodes.len(), 1);
}

/// 同一套设定集先后导入两块板：每块都是 14/12/5，A 的行不动。
/// 再导入仍是 14。删掉 A 不带走 B 的媒体。
#[test]
fn preset_import_on_two_boards_keeps_each_copy() {
    let dir = tmp_dir("preset-two");
    let database = Db::open(&dir).unwrap();
    let zip_path = dir.join("sheet.zip");
    build_sheet_zip(&zip_path, "assets/", &layout_sizes());
    let b_png = {
        let conn = database.lock();
        db::create_board(&conn, "board-a", "A", 1).unwrap();
        db::create_board(&conn, "board-b", "B", 2).unwrap();
        preset::import_character_sheet(&conn, &dir, "board-a", &zip_path).unwrap();
        let a_before = serde_json::to_value(db::get_board_data(&conn, "board-a").unwrap()).unwrap();
        let a_data = db::get_board_data(&conn, "board-a").unwrap();
        assert_eq!(a_data.nodes.len(), 14);
        assert_eq!(a_data.edges.len(), 12);
        assert_eq!(a_data.groups.len(), 5);
        assert!(a_data.nodes.iter().any(|node| node.id == "preset-s1"));

        preset::import_character_sheet(&conn, &dir, "board-b", &zip_path).unwrap();
        let a_after = serde_json::to_value(db::get_board_data(&conn, "board-a").unwrap()).unwrap();
        assert_eq!(a_before, a_after, "导入 B 不能改 A 的节点、连线、分组");

        let b = db::get_board_data(&conn, "board-b").unwrap();
        assert_eq!(b.nodes.len(), 14);
        assert_eq!(b.edges.len(), 12);
        assert_eq!(b.groups.len(), 5);
        let a_s1 = a_data
            .nodes
            .iter()
            .find(|node| node.preset_key.as_deref() == Some("s1"))
            .unwrap();
        let b_s1 = b
            .nodes
            .iter()
            .find(|node| node.preset_key.as_deref() == Some("s1"))
            .unwrap();
        assert_eq!(a_s1.id, "preset-s1");
        assert_eq!(a_s1.board_id, "board-a");
        assert_ne!(b_s1.id, a_s1.id);
        assert_eq!(b_s1.board_id, "board-b");
        assert!(b_s1.image_blob_key.as_deref().unwrap().starts_with("board-b/"));

        preset::import_character_sheet(&conn, &dir, "board-a", &zip_path).unwrap();
        preset::import_character_sheet(&conn, &dir, "board-b", &zip_path).unwrap();
        let a_again = db::get_board_data(&conn, "board-a").unwrap();
        let b_again = db::get_board_data(&conn, "board-b").unwrap();
        assert_eq!(
            (a_again.nodes.len(), a_again.edges.len(), a_again.groups.len()),
            (14, 12, 5)
        );
        assert_eq!(
            (b_again.nodes.len(), b_again.edges.len(), b_again.groups.len()),
            (14, 12, 5)
        );
        assert!(a_again.nodes.iter().any(|node| node.id == "preset-s1"));
        assert!(b_again.nodes.iter().any(|node| node.id == b_s1.id));

        let key = b_s1.image_blob_key.clone().unwrap();
        let rel = key.trim_start_matches("board-b/");
        dir.join("media").join("board-b").join(rel)
    };
    let b_bytes = fs::read(&b_png).unwrap();
    assert!(!b_bytes.is_empty());
    ranmiki_canvas_lib::remove_board(&database, "board-a").unwrap();
    assert!(!dir.join("media").join("board-a").exists());
    assert_eq!(fs::read(&b_png).unwrap(), b_bytes, "删 A 不能动 B 的原图");
    let conn = database.lock();
    let b = db::get_board_data(&conn, "board-b").unwrap();
    assert_eq!(b.nodes.len(), 14);
    assert_eq!(b.edges.len(), 12);
    assert_eq!(b.groups.len(), 5);
}

fn walk_files(root: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let Ok(entries) = fs::read_dir(root) else {
        return out;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            out.extend(walk_files(&path));
        } else {
            out.push(path);
        }
    }
    out
}

fn read_http(sock: &mut std::net::TcpStream) -> String {
    use std::io::Read;
    sock.set_read_timeout(Some(std::time::Duration::from_secs(2)))
        .unwrap();
    let mut buf = Vec::new();
    let mut tmp = [0u8; 2048];
    loop {
        match sock.read(&mut tmp) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&tmp[..n]);
                if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    let header_end = buf.windows(4).position(|w| w == b"\r\n\r\n").unwrap() + 4;
                    let header = String::from_utf8_lossy(&buf[..header_end]);
                    let length = header
                        .lines()
                        .find_map(|line| {
                            let rest = line.strip_prefix("Content-Length:")?;
                            rest.trim().parse::<usize>().ok()
                        })
                        .unwrap_or(0);
                    if buf.len() >= header_end + length {
                        break;
                    }
                }
            }
            Err(_) => break,
        }
    }
    String::from_utf8_lossy(&buf).into_owned()
}

/// 本地假 DeepSeek。hold 用来测超时。返回 base URL 和收到的请求原文。
fn spawn_deepseek(status: u16, body: &str, hold: std::time::Duration) -> (String, std::sync::Arc<std::sync::Mutex<String>>) {
    use std::io::Write;
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let seen = Arc::new(Mutex::new(String::new()));
    let seen_bg = seen.clone();
    let body = body.to_string();
    std::thread::spawn(move || {
        let Ok((mut sock, _)) = listener.accept() else { return };
        let req = read_http(&mut sock);
        *seen_bg.lock().unwrap() = req;
        std::thread::sleep(hold);
        let resp = format!(
            "HTTP/1.1 {status} OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = sock.write_all(resp.as_bytes());
    });
    (format!("http://127.0.0.1:{port}"), seen)
}

fn chat_config(base: &str, timeout_ms: u64) -> ranmiki_canvas_lib::chat::ChatConfig {
    ranmiki_canvas_lib::chat::ChatConfig {
        base_url: base.into(),
        model: "deepseek-chat".into(),
        timeout: std::time::Duration::from_millis(timeout_ms),
    }
}

#[test]
fn deepseek_key_is_sealed_and_roundtrips() {
    let dir = tmp_dir("seal-key");
    let key = "sk-test-fixture-not-a-real-key";
    ranmiki_canvas_lib::secrets::seal(&dir, key).unwrap();
    let stored = fs::read(dir.join("secrets").join("deepseek.bin")).unwrap();
    assert!(
        !stored.windows(key.len()).any(|window| window == key.as_bytes()),
        "密文文件里不能出现明文密钥"
    );
    assert_eq!(ranmiki_canvas_lib::secrets::open(&dir).unwrap().as_deref(), Some(key));
}

#[test]
fn deepseek_chat_replies_on_the_requesting_board_only() {
    let dir = tmp_dir("deepseek-ok");
    let database = Db::open(&dir).unwrap();
    ranmiki_canvas_lib::secrets::seal(&database.data_dir, "sk-test-fixture").unwrap();
    {
        let conn = database.lock();
        db::create_board(&conn, "board-a", "A", 1).unwrap();
        db::create_board(&conn, "board-b", "B", 2).unwrap();
        let mut foreign = sample_node("board-b", "secret-node", "只属于B的标题");
        foreign.body = "B的正文不该进A的请求".into();
        db::upsert_node(&conn, &foreign).unwrap();
    }
    let reply = r#"{"choices":[{"message":{"role":"assistant","content":"下一张画雪地里的她"}}]}"#;
    let (base, seen) = spawn_deepseek(200, reply, std::time::Duration::from_millis(0));
    let result = ranmiki_canvas_lib::chat::send_chat(
        &database,
        "board-a",
        "下一张画什么",
        &["secret-node".into()],
        &chat_config(&base, 2000),
    )
    .unwrap();
    assert_eq!(result["replied"], true);
    assert_eq!(result["wakeState"], "queued");
    assert!(result["taskNodeId"].is_null());
    let conn = database.lock();
    let (a_messages, a_tasks) = db::get_conversation(&conn, "board-a").unwrap();
    let (b_messages, _) = db::get_conversation(&conn, "board-b").unwrap();
    assert!(a_tasks.is_empty(), "对话模式不建生图任务");
    assert_eq!(a_messages.len(), 2);
    assert_eq!(a_messages[0].role, "user");
    assert_eq!(a_messages[0].body, "下一张画什么");
    assert_eq!(a_messages[1].role, "assistant");
    assert_eq!(a_messages[1].body, "下一张画雪地里的她");
    assert!(b_messages.is_empty());
    let request = seen.lock().unwrap().clone();
    assert!(request.contains("Bearer sk-test-fixture"));
    assert!(request.contains("\"stream\":false"));
    assert!(!request.contains("只属于B的标题"), "别的板的节点不能进提示");
}

#[test]
fn deepseek_failure_writes_nothing_and_timeout_settles() {
    let dir = tmp_dir("deepseek-fail");
    let database = Db::open(&dir).unwrap();
    {
        let conn = database.lock();
        db::create_board(&conn, "board-a", "A", 1).unwrap();
    }
    let missing = ranmiki_canvas_lib::chat::send_chat(
        &database,
        "board-a",
        "你好",
        &[],
        &chat_config("http://127.0.0.1:9", 300),
    )
    .unwrap_err();
    assert!(missing.contains("还没有配置"), "{missing}");

    ranmiki_canvas_lib::secrets::seal(&database.data_dir, "sk-test-fixture").unwrap();
    let (base, _) = spawn_deepseek(500, "nope sk-test-fixture", std::time::Duration::from_millis(0));
    let err = ranmiki_canvas_lib::chat::send_chat(
        &database,
        "board-a",
        "你好",
        &[],
        &chat_config(&base, 2000),
    )
    .unwrap_err();
    assert!(err.contains("500"), "{err}");
    assert!(!err.contains("sk-test-fixture"), "错误里不能带密钥");
    let conn = database.lock();
    let (messages, _) = db::get_conversation(&conn, "board-a").unwrap();
    drop(conn);
    assert!(messages.is_empty(), "失败不落半截对话");

    let (slow, _) = spawn_deepseek(
        200,
        r#"{"choices":[{"message":{"content":"太慢"}}]}"#,
        std::time::Duration::from_secs(3),
    );
    let timed = ranmiki_canvas_lib::chat::send_chat(
        &database,
        "board-a",
        "还在吗",
        &[],
        &chat_config(&slow, 200),
    )
    .unwrap_err();
    assert!(timed.contains("超时") || timed.contains("失败"), "{timed}");
    let conn = database.lock();
    let (messages, _) = db::get_conversation(&conn, "board-a").unwrap();
    assert!(messages.is_empty());
}

#[test]
fn image_mode_does_not_call_deepseek() {
    let dir = tmp_dir("deepseek-image");
    let database = Db::open(&dir).unwrap();
    ranmiki_canvas_lib::secrets::seal(&database.data_dir, "sk-test-fixture").unwrap();
    {
        let conn = database.lock();
        db::create_board(&conn, "board-a", "A", 1).unwrap();
    }
    let (_base, seen) = spawn_deepseek(200, r#"{"choices":[{"message":{"content":"不该出现"}}]}"#, std::time::Duration::from_millis(0));
    let result = ranmiki_canvas_lib::enqueue_media_message(
        &database,
        "board-a",
        "画一张",
        &[],
        "image",
        "1:1",
        1,
        "medium",
        None,
        None,
    )
    .unwrap();
    assert_eq!(result["wakeState"], "queued");
    assert!(result["taskNodeId"].is_string());
    assert!(seen.lock().unwrap().is_empty(), "图片模式不能打到 DeepSeek");
    let conn = database.lock();
    let (_, tasks) = db::get_conversation(&conn, "board-a").unwrap();
    assert_eq!(tasks.len(), 1);
    assert_eq!(tasks[0].status, "pending");
    assert_eq!(tasks[0].wake_state, "queued");
    assert_eq!(tasks[0].provider.as_deref(), Some("comfy"), "不传通道时默认本机 ComfyUI");
}

// --- P012b：资产库 ---------------------------------------------------------

/// 造一张真 PNG（image crate 能解码），资产测试要用真字节生成缩略图。
fn sample_png_pixels(w: u32, h: u32) -> Vec<u8> {
    let img = image::RgbImage::from_fn(w, h, |x, y| {
        image::Rgb([(x % 256) as u8, (y % 256) as u8, 128])
    });
    let mut png = Vec::new();
    img.write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
        .unwrap();
    png
}

/// 资产 CRUD：导入落 _assets/、标题/标签改得动、删除进回收站。
#[test]
fn assets_migration_and_crud_roundtrip() {
    use ranmiki_canvas_lib::assets;

    let dir = tmp_dir("assets-crud");
    let database = Db::open(&dir).unwrap();
    let media_dir = database.data_dir.join("media");
    let png = sample_png_pixels(64, 48);

    let asset = {
        let conn = database.lock();
        assets::insert(
            &conn,
            &database.data_dir,
            "测试资产".into(),
            "test.png",
            "image/png".into(),
            &png,
            Some(64),
            Some(48),
        )
        .unwrap()
    };

    assert!(
        asset.blob_key.starts_with("_assets/"),
        "资产文件必须在 _assets/ 下: {}",
        asset.blob_key
    );
    assert!(media_dir.join(&asset.blob_key).exists(), "原图没落盘");
    let thumb_key = asset.thumb_key.clone().expect("缩略图应该生成");
    assert!(media_dir.join(&thumb_key).exists(), "缩略图没落盘");
    assert_eq!(asset.title, "测试资产");
    assert!(asset.tags.is_empty());
    assert_eq!(asset.natural_w, Some(64));

    // 列表读得回来
    {
        let conn = database.lock();
        let list = assets::list(&conn).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, asset.id);
        assert_eq!(list[0].blob_key, asset.blob_key);
    }

    // 改名 + 标签（空白标签要被过滤掉）
    {
        let conn = database.lock();
        assets::rename(&conn, &asset.id, "改名后").unwrap();
        assets::set_tags(
            &conn,
            &asset.id,
            &["白发".to_string(), "   ".to_string(), "礼服".to_string()],
        )
        .unwrap();
        let got = assets::get(&conn, &asset.id).unwrap().unwrap();
        assert_eq!(got.title, "改名后");
        assert_eq!(
            got.tags,
            vec!["白发".to_string(), "礼服".to_string()],
            "空白标签要过滤掉"
        );
    }

    // 空标题要拒绝，不能写进库
    {
        let conn = database.lock();
        assert!(assets::rename(&conn, &asset.id, "   ").is_err(), "空标题应报错");
    }

    // 删除：表行清掉，文件进回收站（不是直接销毁）
    {
        let conn = database.lock();
        assets::delete(&conn, &database.data_dir, &asset.id).unwrap();
        assert!(assets::list(&conn).unwrap().is_empty(), "表行应该删掉");
    }
    assert!(!media_dir.join(&asset.blob_key).exists(), "原图应已移出 media");
    assert!(
        database.data_dir.join("trash").join(&asset.blob_key).exists(),
        "原图应该在回收站里"
    );
}

/// 技术卡第十节第 3 条：画布回收的判据只看 nodes 表，资产的 blob 不能被误删。
#[test]
fn asset_blobs_are_never_collected_by_board_gc() {
    use ranmiki_canvas_lib::{assets, gc, media};

    let dir = tmp_dir("assets-gc");
    let database = Db::open(&dir).unwrap();
    let board_id = "board-assets";
    {
        let conn = database.lock();
        db::create_board(&conn, board_id, "资产板", 1).unwrap();
    }

    let png = sample_png_pixels(32, 32);
    let asset = {
        let conn = database.lock();
        assets::insert(
            &conn,
            &database.data_dir,
            "资产".into(),
            "a.png",
            "image/png".into(),
            &png,
            Some(32),
            Some(32),
        )
        .unwrap()
    };

    // 板上节点有自己的文件（sample_node 的 blob_key 规则是 <boardId>/<id>.png）
    {
        let conn = database.lock();
        db::upsert_node(&conn, &sample_node(board_id, "n1", "节点")).unwrap();
    }
    media::save_original(&database.data_dir, board_id, "n1", "png", &png).unwrap();

    // 候选 blob 里只有节点自己的，没有资产
    {
        let conn = database.lock();
        let keys = db::collect_blob_keys(&conn, board_id, &["n1".to_string()]).unwrap();
        assert!(
            keys.iter().all(|k| !k.starts_with("_assets/")),
            "资产的 blob 不能被当成画布节点的媒体: {keys:?}"
        );
        assert!(
            keys.contains(&format!("{board_id}/n1.png")),
            "节点自己的 blob 要收进来"
        );
    }

    // 删节点 + GC：只回收节点那份，资产文件原地不动
    {
        let conn = database.lock();
        gc::delete_nodes_with_gc(&conn, &database.data_dir, board_id, &["n1".to_string()])
            .unwrap();
    }
    let media_dir = database.data_dir.join("media");
    assert!(
        !media_dir.join(board_id).join("n1.png").exists(),
        "节点文件该进回收站"
    );
    assert!(
        media_dir.join(&asset.blob_key).exists(),
        "资产文件必须还在，不能被画布回收带走"
    );
}

/// 拖到画布是**复制**：节点拿到自己的一份，之后删资产不影响它。
#[test]
fn asset_copied_to_board_survives_asset_delete() {
    use ranmiki_canvas_lib::assets;

    let dir = tmp_dir("assets-copy");
    let database = Db::open(&dir).unwrap();
    let board_id = "board-copy";
    {
        let conn = database.lock();
        db::create_board(&conn, board_id, "复制板", 1).unwrap();
    }
    let png = sample_png_pixels(40, 60);
    let asset = {
        let conn = database.lock();
        assets::insert(
            &conn,
            &database.data_dir,
            "原资产".into(),
            "a.png",
            "image/png".into(),
            &png,
            Some(40),
            Some(60),
        )
        .unwrap()
    };

    let node_id = {
        let conn = database.lock();
        assets::add_to_board(
            &conn,
            &database.data_dir,
            board_id,
            &asset.id,
            100.0,
            200.0,
            300.0,
            334.0,
            &[],
        )
        .unwrap()
    };

    let (node_blob, node_thumb, node_title, node_w, node_natural, node_kind, node_x) = {
        let conn = database.lock();
        let data = db::get_board_data(&conn, board_id).unwrap();
        let n = data
            .nodes
            .iter()
            .find(|n| n.id == node_id)
            .expect("节点该建出来");
        (
            n.image_blob_key.clone().expect("节点要有原图"),
            n.thumb_blob_key.clone(),
            n.title.clone(),
            n.w,
            n.natural_w,
            n.kind.clone(),
            n.x,
        )
    };
    assert!(
        node_blob.starts_with(&format!("{board_id}/")),
        "复制到板目录，不是复用资产路径: {node_blob}"
    );
    assert_ne!(node_blob, asset.blob_key, "不能复用资产的 blob_key");
    assert_eq!(node_kind, "image");
    assert_eq!(node_title, "原资产");
    assert_eq!(node_w, 300.0);
    assert_eq!(node_x, 100.0);
    assert_eq!(node_natural, Some(40));
    assert!(node_thumb.is_some(), "缩略图该复制一份");

    let media_dir = database.data_dir.join("media");
    assert!(media_dir.join(&node_blob).exists(), "复制来的原图要落盘");

    // 删掉资产：节点这份必须还在
    {
        let conn = database.lock();
        assets::delete(&conn, &database.data_dir, &asset.id).unwrap();
    }
    assert!(
        media_dir.join(&node_blob).exists(),
        "删资产不该影响已复制到画布的节点"
    );
    assert!(
        !media_dir.join(&asset.blob_key).exists(),
        "资产自己的文件已移走"
    );
}

// --- P012c：卡片加号生成 ---------------------------------------------------

/// 卡片加号发起：任务节点落发起卡片右侧 +80，连线标签「生成自」。
#[test]
fn anchored_task_lands_right_of_card_with_generated_edge() {
    let dir = tmp_dir("anchored-task");
    let database = Db::open(&dir).unwrap();
    let board_id = "board-anchor";
    {
        let conn = database.lock();
        db::create_board(&conn, board_id, "锚点板", 1).unwrap();
        db::upsert_node(&conn, &sample_node(board_id, "src", "上游卡片")).unwrap();
    }

    let enqueued = ranmiki_canvas_lib::enqueue_media_message(
        &database,
        board_id,
        "用这张生成",
        &["src".to_string()],
        "image",
        "1:1",
        1,
        "medium",
        None,
        Some("src"),
    )
    .unwrap();
    let task_node_id = enqueued["taskNodeId"].as_str().unwrap().to_string();

    let conn = database.lock();
    let data = db::get_board_data(&conn, board_id).unwrap();
    let src = data.nodes.iter().find(|n| n.id == "src").unwrap();
    let task_node = data
        .nodes
        .iter()
        .find(|n| n.id == task_node_id)
        .expect("任务节点该建出来");
    assert_eq!(
        task_node.x,
        src.x + src.w + 80.0,
        "任务节点该落在发起卡片右侧 +80"
    );
    assert_eq!(task_node.y, src.y, "纵向对齐发起卡片");
    assert_eq!(task_node.kind, "task");

    let edge = data
        .edges
        .iter()
        .find(|e| e.to_id == task_node_id)
        .expect("上游到任务节点要有连线");
    assert_eq!(edge.label, "生成自", "卡片加号建的下游连线标签");
    assert_eq!(edge.from_id, "src");
}

/// 对照：对话抽屉发起（无锚点）保持老行为 —— 任务节点在原点、标签「参考」。
#[test]
fn chat_style_task_stays_at_origin_with_reference_edge() {
    let dir = tmp_dir("unanchored-task");
    let database = Db::open(&dir).unwrap();
    let board_id = "board-plain";
    {
        let conn = database.lock();
        db::create_board(&conn, board_id, "普通板", 1).unwrap();
        db::upsert_node(&conn, &sample_node(board_id, "ref", "参考图")).unwrap();
    }

    let enqueued = ranmiki_canvas_lib::enqueue_media_message(
        &database,
        board_id,
        "画一张",
        &["ref".to_string()],
        "image",
        "1:1",
        1,
        "medium",
        None,
        None,
    )
    .unwrap();
    let task_node_id = enqueued["taskNodeId"].as_str().unwrap().to_string();

    let conn = database.lock();
    let data = db::get_board_data(&conn, board_id).unwrap();
    let task_node = data
        .nodes
        .iter()
        .find(|n| n.id == task_node_id)
        .expect("任务节点该建出来");
    assert_eq!(
        (task_node.x, task_node.y),
        (0.0, 0.0),
        "无锚点时维持原行为（原点）"
    );
    let edge = data
        .edges
        .iter()
        .find(|e| e.to_id == task_node_id)
        .expect("参考连线要在");
    assert_eq!(edge.label, "参考");
}
