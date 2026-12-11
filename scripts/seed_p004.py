# P004 验收用：造真实媒体节点（图片 + 视频），媒体文件落到 media 目录
# 用法: python seed_p004.py <data_dir> <图片源> [视频源]
import sqlite3, os, sys, json, shutil, time

data_dir = sys.argv[1]
img_src = sys.argv[2]
vid_src = sys.argv[3] if len(sys.argv) > 3 else None
db = os.path.join(data_dir, "star-canvas.sqlite3")
media_root = os.path.join(data_dir, "media")

if not os.path.exists(db):
    print("NO_DB", db); sys.exit(1)

con = sqlite3.connect(db)
con.execute("PRAGMA foreign_keys=ON")
cur = con.cursor()

row = cur.execute("SELECT id FROM boards ORDER BY created_at LIMIT 1").fetchone()
if not row:
    print("NO_BOARD"); sys.exit(1)
board_id = row[0]

# 清理上一轮测试节点
cur.execute("DELETE FROM nodes WHERE board_id=? AND id IN ('p4-img','p4-vid','p4-txt')", (board_id,))
cur.execute("DELETE FROM edges WHERE board_id=? AND (from_id IN ('p4-img','p4-vid','p4-txt') OR to_id IN ('p4-img','p4-vid','p4-txt'))", (board_id,))

bdir = os.path.join(media_root, board_id)
os.makedirs(os.path.join(bdir, "thumb"), exist_ok=True)
now = int(time.time() * 1000)
base_z = cur.execute("SELECT COALESCE(MAX(z),0) FROM nodes WHERE board_id=?", (board_id,)).fetchone()[0]

created = []
# --- 图片节点：原图 + 缩略图 ---
if os.path.exists(img_src):
    orig = os.path.join(bdir, "p4-img.png")
    thumb = os.path.join(bdir, "thumb", "p4-img.webp")
    shutil.copyfile(img_src, orig)
    # 缩略图用 ffmpeg 生成 720px webp（和 Rust 侧同一规则）
    os.system(f'ffmpeg -y -loglevel error -i "{orig}" -vf "scale=720:720:force_original_aspect_ratio=decrease" -c:v libwebp -quality 82 "{thumb}"')
    cur.execute("""
      INSERT OR REPLACE INTO nodes (id, board_id, kind, title, body, status, x, y, w, h, z,
        preset_key, image_blob_key, thumb_blob_key, orig_filename, mime, natural_w, natural_h,
        group_id, stack_id, stack_order, locked, pin_color, task_id, prompt, ratio,
        ref_node_ids, checklist, duration_sec, poster_blob_key, generated_at)
      VALUES ('p4-img', ?, 'image', 'P4 测试图片 · 双层裙', '', 'baseline', 100, 100, 320, 355, ?,
        NULL, ?, ?, 'S1_half.png', 'image/png', 1024, 1024,
        NULL, NULL, 0, 0, NULL, NULL, NULL, NULL, '[]', NULL, NULL, NULL, NULL)
    """, (board_id, base_z + 1, f"{board_id}/p4-img.png", f"{board_id}/thumb/p4-img.webp"))
    created.append("p4-img")

# --- 视频节点 ---
if vid_src and os.path.exists(vid_src):
    vorig = os.path.join(bdir, "p4-vid.mp4")
    poster = os.path.join(bdir, "thumb", "p4-vid.webp")
    shutil.copyfile(vid_src, vorig)
    os.system(f'ffmpeg -y -loglevel error -i "{vorig}" -frames:v 1 -vf "scale=720:720:force_original_aspect_ratio=decrease" "{poster}"')
    cur.execute("""
      INSERT OR REPLACE INTO nodes (id, board_id, kind, title, body, status, x, y, w, h, z,
        preset_key, image_blob_key, thumb_blob_key, orig_filename, mime, natural_w, natural_h,
        group_id, stack_id, stack_order, locked, pin_color, task_id, prompt, ratio,
        ref_node_ids, checklist, duration_sec, poster_blob_key, generated_at)
      VALUES ('p4-vid', ?, 'video', 'P4 测试视频', '', 'candidate', 470, 100, 340, 289, ?,
        NULL, ?, ?, 'test.mp4', 'video/mp4', 320, 240,
        NULL, NULL, 0, 0, NULL, NULL, NULL, NULL, '[]', NULL, 2.0, ?, NULL)
    """, (board_id, base_z + 2, f"{board_id}/p4-vid.mp4", f"{board_id}/thumb/p4-vid.webp", f"{board_id}/thumb/p4-vid.webp"))
    created.append("p4-vid")

# --- 文本节点 ---
cur.execute("""
  INSERT OR REPLACE INTO nodes (id, board_id, kind, title, body, status, x, y, w, h, z,
    preset_key, image_blob_key, thumb_blob_key, orig_filename, mime, natural_w, natural_h,
    group_id, stack_id, stack_order, locked, pin_color, task_id, prompt, ratio,
    ref_node_ids, checklist, duration_sec, poster_blob_key, generated_at)
  VALUES ('p4-txt', ?, 'text', 'P4 测试文本', '这是 P004 验收用的文本节点。', NULL, 860, 100, 340, 220, ?,
    NULL, NULL, NULL, NULL, NULL, NULL, NULL,
    NULL, NULL, 0, 0, NULL, NULL, NULL, NULL, '[]', '{"银白渐变紫发":"pass"}', NULL, NULL, NULL)
""", (board_id, base_z + 3))
created.append("p4-txt")

con.commit()
total = cur.execute("SELECT COUNT(*) FROM nodes WHERE board_id=?", (board_id,)).fetchone()[0]
print(json.dumps({"boardId": board_id, "created": created, "totalNodes": total,
                  "media": os.listdir(bdir)}, ensure_ascii=False))
con.close()
