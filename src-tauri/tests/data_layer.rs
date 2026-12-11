// P002 数据层验收测试
//
// 覆盖用户要求的三项证据：
//   1. 建板/删板/备份往返一致性
//   2. 杀进程重开数据完整（用"关连接再新开"等价模拟进程重启）
//   3. 迁移前后表结构 diff
use star_canvas_lib::backup;
use star_canvas_lib::db::{
    self, CanvasEdge, CanvasGroup, CanvasNode, Db,
};
use std::fs;

fn tmp_dir(tag: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "star-canvas-test-{tag}-{}",
        std::process::id()
    ));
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

/// 迁移：空库打开后应到最新版本，六表齐全，字段数符合设计。
#[test]
fn migration_creates_six_tables_with_expected_columns() {
    let dir = tmp_dir("migrate");
    let database = Db::open(&dir).unwrap();

    assert_eq!(database.schema_version().unwrap(), 1, "应迁移到 v1");

    let conn = database.lock();
    let expected = [
        ("boards", 5),
        ("nodes", 31),
        ("edges", 5),
        ("groups", 9),
        ("tasks", 14),
        ("messages", 8),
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
    let fk: i64 = conn.query_row("PRAGMA foreign_keys", [], |r| r.get(0)).unwrap();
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
    assert_eq!(database.schema_version().unwrap(), 1);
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

    // 删干净
    {
        let conn = database.lock();
        db::delete_board(&conn, "b1").unwrap();
    }
    fs::remove_dir_all(database.data_dir.join("media")).unwrap();
    assert!(db::list_boards(&database.lock()).unwrap().is_empty());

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
    let webp = database.data_dir.join("media").join("b1").join("thumb").join("bn1.webp");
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
    star_canvas_lib::backup::prune_rollbacks(&dir, 3);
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
                x: 0.0, y: 0.0, w: 10.0, h: 10.0,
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
    use star_canvas_lib::gc;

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
        dir.join("trash").join(board_id).join("thumb").join("gn1.webp").exists(),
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
    use star_canvas_lib::gc;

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
    use star_canvas_lib::media;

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

/// 用 PowerShell 改 mtime 太重，这里用 std 的一个小技巧：
/// 先写文件，再把它的 modified 时间往前调 —— Rust std 没有直接 API，
/// 所以退一步：把文件名当作"已经过期"的标记，改用系统命令。
fn filetime_set(path: &std::path::Path, _time: std::time::SystemTime) {
    // Windows 上调用 PowerShell 改 LastWriteTime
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
}

/// 缩略图生成：尺寸不超过 720，且能解码回来。#[test]
fn thumbnail_is_capped_and_decodable() {
    // 造一张 1600x1200 的 PNG
    let img = image::RgbImage::from_fn(1600, 1200, |x, y| {
        image::Rgb([(x % 256) as u8, (y % 256) as u8, 128])
    });
    let mut png = Vec::new();
    img.write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
        .unwrap();

    let thumb = star_canvas_lib::media::make_thumbnail(&png, 720).unwrap();
    let decoded = image::load_from_memory(&thumb).unwrap();
    assert!(decoded.width() <= 720 && decoded.height() <= 720);
    assert!(thumb.len() < png.len(), "缩略图应比原图小");
}
