# P004 整理布局验收：造一块 presetKey 测试板（14 节点 + 分组语义）
# 用于验证 computeArrange 的预设分支：
#   左「基准与锁定」→ 中三组（核心设定/服装差分/局部拆解，组间纵向、组内横向换行）→ 右「生成结果」
import sqlite3, os, sys, json, time

data_dir = sys.argv[1]
db = os.path.join(data_dir, "star-canvas.sqlite3")
con = sqlite3.connect(db)
con.execute("PRAGMA foreign_keys=ON")
cur = con.cursor()
row = cur.execute("SELECT id FROM boards ORDER BY created_at LIMIT 1").fetchone()
board_id = row[0]

# 清掉 bench 节点和旧测试节点，留干净的板
cur.execute("DELETE FROM nodes WHERE board_id=? AND (title LIKE '性能节点 %' OR id LIKE 'p4-%')", (board_id,))
cur.execute("DELETE FROM edges WHERE board_id=?", (board_id,))
cur.execute("DELETE FROM groups WHERE board_id=?", (board_id,))

now = int(time.time() * 1000)
specs = [
    ("s1",  "S1 半身主图 · 基准", 1024, 1024, "baseline"),
    ("s2",  "S2 全身", 1151, 2049, "candidate"),
    ("s3",  "S3 三视图", 2049, 1151, "candidate"),
    ("s4",  "S4 表情", 1881, 1254, "candidate"),
    ("s5",  "S5 冬日", 1152, 1728, "candidate"),
    ("s6",  "S6 室内", 1152, 1728, "candidate"),
    ("s7",  "S7 室内半身", 1152, 1728, "candidate"),
    ("s8",  "S8 猫耳哥特", 1152, 1728, "candidate"),
    ("s9",  "S9 哥特跪姿", 1152, 1728, "candidate"),
    ("s10", "S10 服装拆解", 1773, 1330, "candidate"),
    ("s11", "S11 配饰拆解", 1773, 1330, "candidate"),
    ("s12", "S12 眼部拆解", 1910, 363, "candidate"),
]
NODE_W = 260
TITLE_STRIP = 34
z = 1
rows = []
for i, (key, title, nw, nh, status) in enumerate(specs):
    w = NODE_W
    h = round(w * nh / nw) + TITLE_STRIP
    rows.append((
        f"p5-{key}", board_id, "image", title, "", status,
        300 + (i % 4) * 320, (i // 4) * 400, w, h, z,
        key, None, None, f"{key.upper()}.png", "image/png", nw, nh,
        None, None, 0, 0, None, None, None, None, "[]", None, None, None, None,
    ))
    z += 1

# 锁定清单 + 设定集标签（computeArrange 靠 title 前缀找它们）
rows.append(("p5-checklist", board_id, "text", "锁定清单 · 兰未晞",
             "☐ 银白渐变紫发\n☐ 紫罗兰星芒瞳\n☐ M 只在四处\n☐ 腰封无字\n☐ 面部无痣\n☐ 八芒星胸针\n☐ 右腕星光手链\n☐ 约7.5头身",
             None, 0, 0, 340, 300, z, None, None, None, None, None, None, None,
             None, None, 0, 0, None, None, None, None, "[]", None, None, None, None))
z += 1
rows.append(("p5-label", board_id, "text", "S1–S12 设定集 · v1.3.1",
             "S1 半身主图是唯一外形基准。\nS2–S4 参考 S1，S5–S9 服装差分，S10–S12 局部拆解。",
             None, 0, 0, 340, 150, z, None, None, None, None, None, None, None,
             None, None, 0, 0, None, None, None, None, "[]", None, None, None, None))

cur.executemany("""
INSERT OR REPLACE INTO nodes (id, board_id, kind, title, body, status, x, y, w, h, z,
  preset_key, image_blob_key, thumb_blob_key, orig_filename, mime, natural_w, natural_h,
  group_id, stack_id, stack_order, locked, pin_color, task_id, prompt, ratio,
  ref_node_ids, checklist, duration_sec, poster_blob_key, generated_at)
VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
""", rows)

# S1 → 其余 11 张「参考」+ 锁定清单 → S1「锁定」= 12 条
for key, *_ in specs[1:]:
    cur.execute("""INSERT INTO edges (id, board_id, from_id, to_id, label)
                   VALUES (?,?,?,?, '参考')""", (f"e-{key}", board_id, "p5-s1", f"p5-{key}"))
cur.execute("""INSERT INTO edges (id, board_id, from_id, to_id, label)
               VALUES ('e-lock', ?, 'p5-checklist', 'p5-s1', '锁定')""", (board_id,))

# 一个分组，用来验证整理后分组会被重建
cur.execute("""INSERT INTO groups (id, board_id, title, color, x, y, w, h, items)
               VALUES ('g-old', ?, '旧分组', '#9b8cf2', 0, 0, 100, 100, '[]')""", (board_id,))

con.commit()
total = cur.execute("SELECT COUNT(*) FROM nodes WHERE board_id=?", (board_id,)).fetchone()[0]
edges = cur.execute("SELECT COUNT(*) FROM edges WHERE board_id=?", (board_id,)).fetchone()[0]
print(json.dumps({"boardId": board_id, "nodes": total, "edges": edges, "groups": 1}, ensure_ascii=False))
con.close()
