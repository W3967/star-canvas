// 星空画布 · 媒体回收（P004）
//
// 核心矛盾：撤销栈是快照式的（`snapshotOf` 存 30 个字段，含 blob_key），
// 一次 Ctrl+Z 可以把很久以前删掉的节点连 blob_key 一起恢复回来。
// 如果删节点时立即删文件，撤销后就是一张空图。
//
// 所以策略是**回收站式延迟删除**：
//   删节点 → 未被引用的 blob 移进 `<data_dir>/trash/<blob_key>`
//   撤销恢复 → 快照里重新出现的 blob 从 trash 搬回 media
//   trash 里超过 7 天 → 启动时真正删除
//
// 两条要求（删了要清、撤销不丢图）靠这个顺序同时成立。
use crate::db;
use crate::media;
use rusqlite::Connection;
use std::path::Path;

/// 删节点 + 媒体回收。返回移入回收站的文件数。
///
/// 顺序很重要：先收集 blob → 再删库 → 再查引用。
/// 删库后还留在 `blob_keys_in_use` 里的说明被别的节点共用，不能动。
pub fn delete_nodes_with_gc(
    conn: &Connection,
    data_dir: &Path,
    board_id: &str,
    ids: &[String],
) -> Result<usize, String> {
    let candidates = db::collect_blob_keys(conn, board_id, ids)?;
    db::delete_nodes(conn, board_id, ids)?;
    let still_used = db::blob_keys_in_use(conn, board_id)?;

    let mut moved = 0;
    for key in candidates {
        if still_used.contains(&key) {
            continue; // 还有节点在用，别动
        }
        if media::trash_blob(data_dir, &key)? {
            moved += 1;
        }
    }
    Ok(moved)
}

/// 恢复快照后，把快照里重新出现、但文件还在回收站的媒体搬回来。返回搬回的文件数。
pub fn restore_board_with_gc(
    conn: &Connection,
    data_dir: &Path,
    board_id: &str,
    snapshot: &serde_json::Value,
) -> Result<usize, String> {
    db::restore_board(conn, board_id, snapshot)?;
    let in_use = db::blob_keys_in_use(conn, board_id)?;
    let mut restored = 0;
    for key in in_use {
        if media::restore_blob(data_dir, &key)? {
            restored += 1;
        }
    }
    Ok(restored)
}

/// 启动时清回收站里的老文件。
pub fn startup_prune(data_dir: &Path) -> usize {
    media::prune_trash(data_dir, media::TRASH_KEEP_DAYS)
}
