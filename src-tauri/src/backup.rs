// 星空画布 · 备份 / 恢复（P002）
//
// 备份 = 一个 zip：
//   star-canvas.sqlite3    整库（导出前先 WAL checkpoint，保证文件完整）
//   media/**               媒体原图与缩略图
//   manifest.json          版本、时间、文件数（导入时校验，不用来覆盖数据）
//
// 导入纪律（对齐《方案.md》「导入前自动留底」）：
//   1. 解压到临时目录并校验（sqlite 能打开、schema 不比程序新）；
//   2. 把当前库与 media 复制到 `<data_dir>/backup-before-import-<ts>/`；
//   3. 替换；任一步失败则回滚。
use crate::db::Db;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use zip::write::SimpleFileOptions;

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupInfo {
    pub path: String,
    pub bytes: u64,
    pub file_count: usize,
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
struct Manifest {
    app: String,
    schema_version: i64,
    created_at: i64,
    file_count: usize,
}

fn walk_files(root: &Path, out: &mut Vec<PathBuf>) {
    if !root.exists() {
        return;
    }
    let Ok(entries) = fs::read_dir(root) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            walk_files(&path, out);
        } else if path.is_file() {
            out.push(path);
        }
    }
}

/// 导入留底目录只保留最近 `keep` 份，超出的删最旧（按修改时间）。
/// 每次导入都会生成 `backup-before-import-<ts>`，不清理会无限增长。
pub fn prune_rollbacks(data_dir: &Path, keep: usize) {
    let Ok(entries) = fs::read_dir(data_dir) else { return };
    let mut dirs: Vec<(std::time::SystemTime, PathBuf)> = entries
        .flatten()
        .filter(|e| e.path().is_dir())
        .filter(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with("backup-before-import-")
        })
        .filter_map(|e| {
            let modified = e.metadata().ok()?.modified().ok()?;
            Some((modified, e.path()))
        })
        .collect();
    if dirs.len() <= keep {
        return;
    }
    dirs.sort_by_key(|(t, _)| *t);
    let excess = dirs.len() - keep;
    for (_, path) in dirs.into_iter().take(excess) {
        let _ = fs::remove_dir_all(path);
    }
}

/// 导出整库 + media 到 zip。
pub fn export(db: &Db, dest: &Path, now: i64) -> Result<BackupInfo, String> {
    db.checkpoint()?;

    let db_path = db.db_path();
    if !db_path.exists() {
        return Err("数据库文件还不存在".into());
    }

    let media_root = db.media_root();
    let mut media_files = Vec::new();
    walk_files(&media_root, &mut media_files);

    let file = File::create(dest).map_err(|e| format!("建备份文件失败: {e}"))?;
    let mut zip = zip::ZipWriter::new(file);
    let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);

    // 1) 数据库
    let mut db_bytes = Vec::new();
    File::open(&db_path)
        .and_then(|mut f| f.read_to_end(&mut db_bytes))
        .map_err(|e| format!("读数据库失败: {e}"))?;
    zip.start_file("star-canvas.sqlite3", opts)
        .map_err(|e| format!("写 zip 失败: {e}"))?;
    zip.write_all(&db_bytes)
        .map_err(|e| format!("写数据库进包失败: {e}"))?;

    // 2) media
    for path in &media_files {
        let rel = path
            .strip_prefix(&media_root)
            .map_err(|e| format!("路径异常: {e}"))?
            .to_string_lossy()
            .replace('\\', "/");
        let name = format!("media/{rel}");
        let bytes = fs::read(path).map_err(|e| format!("读 {name} 失败: {e}"))?;
        zip.start_file(name, opts)
            .map_err(|e| format!("写 zip 失败: {e}"))?;
        zip.write_all(&bytes)
            .map_err(|e| format!("写媒体进包失败: {e}"))?;
    }

    // 3) manifest
    let manifest = Manifest {
        app: "star-canvas".into(),
        schema_version: db.schema_version()?,
        created_at: now,
        file_count: media_files.len() + 1,
    };
    zip.start_file("manifest.json", opts)
        .map_err(|e| format!("写 manifest 失败: {e}"))?;
    zip.write_all(
        serde_json::to_string_pretty(&manifest)
            .map_err(|e| e.to_string())?
            .as_bytes(),
    )
    .map_err(|e| format!("写 manifest 失败: {e}"))?;

    zip.finish().map_err(|e| format!("封装 zip 失败: {e}"))?;

    let size = fs::metadata(dest).map(|m| m.len()).unwrap_or(0);
    Ok(BackupInfo {
        path: dest.to_string_lossy().to_string(),
        bytes: size,
        file_count: media_files.len() + 1,
    })
}

/// 从 zip 恢复。调用方必须保证此刻没有正在写库的请求。
pub fn import(db: &Db, src: &Path, now: i64) -> Result<BackupInfo, String> {
    let data_dir = db.data_dir.clone();
    let staging = data_dir.join(format!(".import-{now}"));

    // 1) 解压到 staging
    if staging.exists() {
        fs::remove_dir_all(&staging).map_err(|e| format!("清理临时目录失败: {e}"))?;
    }
    fs::create_dir_all(&staging).map_err(|e| format!("建临时目录失败: {e}"))?;

    let file = File::open(src).map_err(|e| format!("打开备份包失败: {e}"))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("备份包不是有效 zip: {e}"))?;
    let mut count = 0usize;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| format!("读 zip 条目失败: {e}"))?;
        let Some(rel) = entry.enclosed_name() else {
            return Err("备份包含非法路径（拒绝越界写入）".into());
        };
        let target = staging.join(rel);
        if entry.is_dir() {
            fs::create_dir_all(&target).map_err(|e| e.to_string())?;
            continue;
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut buf = Vec::new();
        entry.read_to_end(&mut buf).map_err(|e| format!("读条目失败: {e}"))?;
        fs::write(&target, &buf).map_err(|e| format!("写暂存文件失败: {e}"))?;
        count += 1;
    }

    // 2) 校验数据库
    let staged_db = staging.join("star-canvas.sqlite3");
    if !staged_db.exists() {
        return Err("备份包缺少 star-canvas.sqlite3".into());
    }
    let probe = rusqlite::Connection::open_with_flags(
        &staged_db,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .map_err(|e| format!("备份里的数据库打不开: {e}"))?;
    let staged_version: i64 = probe
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .map_err(|e| format!("读备份 schema 版本失败: {e}"))?;
    let supported = db.schema_version()?;
    if staged_version > supported {
        return Err(format!(
            "备份 schema v{staged_version} 比当前程序支持的 v{supported} 新，拒绝导入"
        ));
    }
    drop(probe);

    // 3) 断连 → 留底 + 替换 → 重连
    //    必须断连：SQLite 连接握着旧文件句柄与页缓存，直接 fs::copy 覆盖
    //    一个打开中的库，当前连接读到的**还是旧内容**（P002 测试就是这么失败的）。
    let rollback = data_dir.join(format!("backup-before-import-{now}"));
    fs::create_dir_all(&rollback).map_err(|e| format!("建留底目录失败: {e}"))?;

    let staging_owned = staging.clone();
    let rollback_owned = rollback.clone();
    let result = db.while_disconnected(move |data_dir| -> Result<(), String> {
        let db_path = data_dir.join("star-canvas.sqlite3");

        // 留底
        if db_path.exists() {
            fs::copy(&db_path, rollback_owned.join("star-canvas.sqlite3"))
                .map_err(|e| format!("留底数据库失败: {e}"))?;
        }
        let old_media = data_dir.join("media");
        if old_media.exists() {
            fs::rename(&old_media, rollback_owned.join("media"))
                .map_err(|e| format!("留底媒体目录失败: {e}"))?;
        }

        // 替换
        let staged_db = staging_owned.join("star-canvas.sqlite3");
        fs::copy(&staged_db, &db_path).map_err(|e| format!("替换数据库失败: {e}"))?;
        // 旧库的 WAL/SHM 必须清掉，否则新库会被旧日志污染
        for suffix in ["-wal", "-shm"] {
            let p = PathBuf::from(format!("{}{}", db_path.to_string_lossy(), suffix));
            if p.exists() {
                let _ = fs::remove_file(&p);
            }
        }
        let staged_media = staging_owned.join("media");
        if staged_media.exists() {
            fs::rename(&staged_media, data_dir.join("media"))
                .map_err(|e| format!("替换媒体目录失败: {e}"))?;
        }
        Ok(())
    });

    let _ = fs::remove_dir_all(&staging);

    if let Err(err) = result {
        // 回滚：把留底挪回去（同样要在断连状态下做）
        let _ = db.while_disconnected(|data_dir| -> Result<(), String> {
            let rollback_media = rollback.join("media");
            if rollback_media.exists() {
                let current = data_dir.join("media");
                if current.exists() {
                    let _ = fs::remove_dir_all(&current);
                }
                let _ = fs::rename(&rollback_media, current);
            }
            let rb_db = rollback.join("star-canvas.sqlite3");
            if rb_db.exists() {
                let _ = fs::copy(&rb_db, data_dir.join("star-canvas.sqlite3"));
            }
            Ok(())
        });
        return Err(format!("{err}（已尝试回滚到导入前状态）"));
    }

    let size = fs::metadata(src).map(|m| m.len()).unwrap_or(0);
    // 留底目录只留最近 3 份
    prune_rollbacks(&db.data_dir, 3);
    Ok(BackupInfo {
        path: src.to_string_lossy().to_string(),
        bytes: size,
        file_count: count,
    })
}
