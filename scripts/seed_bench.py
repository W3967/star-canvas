# P003 验收：往真实库里塞 500 个节点，用于平移缩放性能测试
# 用法: python seed_bench.py <sqlite 路径> [节点数]
import sqlite3, sys, os, time, json

db = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
    os.environ["APPDATA"], "star-canvas", "star-canvas.sqlite3")
count = int(sys.argv[2]) if len(sys.argv) > 2 else 500

if not os.path.exists(db):
    print("NO_DB:", db)
    sys.exit(1)

con = sqlite3.connect(db)
con.execute("PRAGMA foreign_keys=ON")
cur = con.cursor()

board_id = cur.execute("SELECT id FROM boards ORDER BY created_at LIMIT 1").fetchone()
if not board_id:
    print("NO_BOARD")
    sys.exit(1)
board_id = board_id[0]

# 幂等：先清掉上次的 bench 节点
cur.execute("DELETE FROM nodes WHERE board_id=? AND title LIKE '性能节点 %'", (board_id,))
base_z = cur.execute("SELECT COALESCE(MAX(z),0) FROM nodes WHERE board_id=?", (board_id,)).fetchone()[0]

now = int(time.time() * 1000)
rows = []
for i in range(count):
    col = i % 25
    row = i // 25
    rows.append((
        f"bench-{i}", board_id, "text", f"性能节点 {i}", f"bench node {i}",
        None, col * 320.0, row * 240.0, 280.0, 200.0, base_z + i + 1,
        None, None, None, None, None, None, None, None, None, 0, 0,
        None, None, None, None, "[]", None, None, None, None,
    ))

cur.executemany("""
INSERT INTO nodes (id, board_id, kind, title, body, status, x, y, w, h, z,
  preset_key, image_blob_key, thumb_blob_key, orig_filename, mime,
  natural_w, natural_h, group_id, stack_id, stack_order, locked,
  pin_color, task_id, prompt, ratio, ref_node_ids, checklist,
  duration_sec, poster_blob_key, generated_at)
VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
""", rows)
con.commit()

total = cur.execute("SELECT COUNT(*) FROM nodes WHERE board_id=?", (board_id,)).fetchone()[0]
print(json.dumps({"boardId": board_id, "inserted": len(rows), "totalNodes": total}, ensure_ascii=False))
con.close()
