# 交接 · 给画布 MCP 加图片节点能力

> 交接对象：接手实现的 AI（豆包 / 其他）
> 交接人：DeepSeek，2026-12-12
> 仓库：https://github.com/W3967/Ranmiki-canvas（公开，分支 `main`）
> 本地：`D:\star-canvas`

---

## 一、任务一句话

给星空画布的 MCP server **加一个 `add_image_node` 工具**，让任意本地图片文件能被写进画布成为一个图片节点。

做完之后这条链路就通了：

```
豆包客户端生图 → 存到硬盘 → AI 调 add_image_node → 图出现在画布上
```

---

## 二、现在有什么

### MCP server 位置

```
D:\star-canvas\mcp\star-canvas-mcp.mjs
```

Node 单文件，**零依赖**（用 Node 24 内置的 `node:sqlite`），stdio 传输（换行分隔 JSON-RPC）。

现有 7 个工具：

| 工具 | 作用 |
|---|---|
| `list_boards` | 列画布 |
| `get_board` | 读板（节点/连线/分组/任务） |
| `create_text_node` | 建文本节点 |
| `update_node` | 改节点 |
| `create_edge` | 连线 |
| `delete_node` | 删节点 |
| `get_usage` | 用量 |

### 数据库

路径：`%APPDATA%\com.w3967.star-canvas\star-canvas.sqlite3`
（可用环境变量 `STAR_CANVAS_DB` 覆盖）

`nodes` 表字段（顺序即建表顺序）：

```
id, board_id, kind, title, body, status, x, y, w, h, z,
preset_key, image_blob_key, thumb_blob_key, orig_filename, mime,
natural_w, natural_h, group_id, stack_id, stack_order, locked, pin_color,
task_id, prompt, ratio, ref_node_ids, checklist, duration_sec,
poster_blob_key, generated_at
```

### 媒体文件规则（**照抄，别自己发明**）

| 项 | 规则 |
|---|---|
| 媒体根目录 | `<dataDir>/media/` |
| 板目录 | `<dataDir>/media/<boardId>/` |
| 原图 | `<dataDir>/media/<boardId>/<nodeId>.<ext>` |
| 缩略图 | `<dataDir>/media/<boardId>/thumb/<nodeId>.webp` |
| `image_blob_key` 值 | `<boardId>/<nodeId>.<ext>`（**相对路径，不是绝对路径**） |
| `thumb_blob_key` 值 | `<boardId>/thumb/<nodeId>.webp` |
| 缩略图最大边 | **720 px** |

这套规则是 Rust 端 `src-tauri/src/media.rs` 定死的，`resolve_blob_path` 会拒绝绝对路径和 `..`。
**blob_key 写错格式，前端就是一片空白。**

---

## 三、要做什么

### 3.1 新工具规格

```jsonc
{
  "name": "add_image_node",
  "description": "把一张本地图片文件加进画布，成为图片节点。文件会被复制进画布的媒体目录。",
  "inputSchema": {
    "type": "object",
    "properties": {
      "boardId":   { "type": "string" },
      "filePath":  { "type": "string", "description": "本机图片的绝对路径" },
      "title":     { "type": "string", "description": "节点标题，省略则用文件名" },
      "x":         { "type": "number", "description": "省略则自动摆在板内最右侧" },
      "y":         { "type": "number" },
      "connectFromIds": {
        "type": "array", "items": { "type": "string" },
        "description": "可选：从这些节点连一条「参考」线到新节点"
      }
    },
    "required": ["boardId", "filePath"],
    "additionalProperties": false
  }
}
```

返回：`{ "nodeId": "...", "w": 420, "h": 454, "blobKey": "..." }`

### 3.2 实现步骤

1. **校验文件**：存在、是文件、扩展名在白名单（png/jpg/jpeg/webp/gif/avif）。
2. **读文件两件事**：字节数、真实像素尺寸（**见 3.3 的难点**）。
3. **生成 nodeId**：沿用文件里现有的 `newId("mcp")`。
4. **复制原图**：写 `<dataDir>/media/<boardId>/<nodeId>.<ext>`，目录不存在就 `mkdir -p`。
5. **生成缩略图**：写 `<dataDir>/media/<boardId>/thumb/<nodeId>.webp`（**见 3.4**）。
6. **按 3.5 的规则算宽高**。
7. **INSERT 一条 nodes 记录**（字段见第四节，`kind='image'`、`status='candidate'`）。
8. **可选连线**：`connectFromIds` 里每个节点连一条 `label='参考'` 的边（用现有 `create_edge` 的逻辑，注意去重）。
9. **更新 `boards.updated_at`**。
10. 返回上文的 JSON。

**整个写操作要放在一个事务里**（`BEGIN IMMEDIATE` / `COMMIT`），中途失败要回滚 + 删掉已写的文件。

### 3.3 难点一：怎么拿到图片真实像素尺寸

Node 没有内置图片解码。三个选项，**从简到繁**：

| 方案 | 做法 | 代价 |
|---|---|---|
| **A（推荐先做）** | 只解析文件头拿宽高：PNG 读 IHDR（第 16–24 字节）、JPEG 扫 SOF 段、WebP 读 VP8X/VP8/VP8L 头 | 纯手写，无依赖；约 80 行 |
| B | 读不到尺寸就退回 `natural_w = natural_h = 1024` | 更简单但歪 |
| C | 加 `sharp` 依赖 | 最准，但破坏"零依赖" |

建议 **A**，读不到再退 B。PNG 和 JPEG 覆盖 90% 的情况，够用。

### 3.4 难点二：缩略图

Rust 端会自己生成 720px webp（`media::make_thumbnail`）。Node 侧没有这个能力，除非加 `sharp`。

三个选项：

| 方案 | 做法 | 后果 |
|---|---|---|
| **A（推荐）** | **不生成缩略图**，`thumb_blob_key` 留 `NULL` 或指向原图 | 前端会退化用原图显示，低缩放时略重，但**不会出错** |
| B | `thumb_blob_key` 直接等于 `image_blob_key` | 同上，但语义上骗了前端 |
| C | 加 `sharp` 真做缩略图 | 最正确，但 MCP server 从零依赖变成要 `npm install` |

**先做 A**。P009 的记录里已经写了"MCP 不生成缩略图"是已知限制。等真觉得慢再上 C。

> 有个细节要确认：前端 `NodeView` 在 `thumbBlobKey` 为 null 时会不会崩。**开工第一件事就是读 `src/App.tsx` 里图片节点的渲染逻辑确认**，别猜。

### 3.5 尺寸规则（照抄 Rust 端 `fit_size`）

```
最大边约束：宽 ≤ 420，高 ≤ 600（不含标题条）
scale = min(420 / natural_w, 600 / natural_h, 1)
w = round(natural_w * scale)
contentH = round(natural_h * scale)
若 w < 200 则 w = 200，contentH = 200 * natural_h / natural_w
节点 h = contentH + 34   // 34 是标题条高度
```

---

## 四、INSERT 时各字段怎么填

| 字段 | 值 |
|---|---|
| `id` | `newId("mcp")` |
| `board_id` | 参数 |
| `kind` | `'image'` |
| `title` | 参数或文件名 |
| `body` | `''` |
| `status` | `'candidate'` |
| `x` / `y` | 参数；省略则 `MAX(x+w) + 80` 与 `0` |
| `w` / `h` | 按 3.5 算 |
| `z` | `MAX(z) + 1` |
| `preset_key` | `NULL` |
| `image_blob_key` | `<boardId>/<nodeId>.<ext>` |
| `thumb_blob_key` | `NULL`（若做缩略图则 `<boardId>/thumb/<nodeId>.webp`） |
| `orig_filename` | 原文件名 |
| `mime` | 按扩展名映射：png→`image/png`、jpg/jpeg→`image/jpeg`、webp→`image/webp`、gif→`image/gif`、avif→`image/avif` |
| `natural_w` / `natural_h` | 真实像素 |
| `group_id` / `stack_id` | `NULL` |
| `stack_order` | `0` |
| `locked` | `0` |
| `pin_color` / `task_id` / `prompt` / `ratio` | `NULL` |
| `ref_node_ids` | `'[]'`（字符串） |
| `checklist` | `NULL` |
| `duration_sec` / `poster_blob_key` | `NULL` |
| `generated_at` | 若图片来自生成则填毫秒时间戳，手工导入填 `NULL` |

> **注意**：`ref_node_ids`、`checklist` 这些是 **JSON 字符串**存在 TEXT 列里，不是 JSON 类型。写 `'[]'` 不是 `[]`。

---

## 五、验收标准（必须自己跑通再交）

写一个 `scripts/p009b-verify.mjs`（参考现有的 `scripts/p009-verify.mjs` 改），验证：

1. 拿一张真实图片（`D:\无限画布\star-canvas-assets\S1_half.png` 就有）
2. 调 `add_image_node` → 拿到 `nodeId`
3. 断言：
   - 媒体文件真的写到 `%APPDATA%\com.w3967.star-canvas\media\<boardId>\<nodeId>.png`
   - `nodes` 表里多了一行，`kind='image'`、`image_blob_key` 正确
   - `natural_w/natural_h` 是 1024×1024（这张图就是 1024 方图）
   - `w/h` 按规则算出来是 `420 / 454`
4. **打开应用看这张图真的显示出来**（最硬的验收，光看数据库不算）
5. 调 `delete_node` 删掉，确认媒体文件也清了（**注意**：现在 `delete_node` 不删媒体文件，要么补上，要么在文档里写明遗留）

---

## 六、红线（碰了算没做完）

1. **不许改前端**（`src/` 下任何文件都不动）。这个任务只碰 `mcp/star-canvas-mcp.mjs` 和新增测试脚本。
2. **不许引入 npm 依赖**，除非先说明理由并确认（当前是零依赖，这是卖点）。
3. **blob_key 必须是相对路径**，写成 `D:\...` 会直接白屏。
4. **写库要开事务**，失败要回滚 + 清掉半截文件，不留孤儿。
5. **不许动 `%APPDATA%` 里的数据库结构**（不加列、不改表）。
6. **不许在 `delete_node` 之外新增删除媒体的行为**。
7. 提交前跑通现有 22 个 Rust 测试（`cd src-tauri && cargo test --test data_layer`），确保没碰坏别的。

---

## 七、环境和工具

```powershell
# Node（MCP server 跑在这个上）
C:\Users\25719\.ai-manager\runtimes\node\24.22.0\node.exe

# 仓库
cd D:\star-canvas

# 现有验收脚本（照它写新的）
node scripts\p009-verify.mjs

# 应用（看效果用）
D:\star-canvas\src-tauri\target\release\star-canvas.exe
```

数据库是 **WAL 模式 + 5 秒 busy_timeout**，应用开着也能读写，不用关应用。

---

## 八、交付物

1. `mcp/star-canvas-mcp.mjs`（加了 `add_image_node`）
2. `scripts/p009b-verify.mjs`（验收脚本）
3. 一段提交说明，写清楚：
   - 缩略图方案选的哪个（A/B/C）
   - 像素尺寸怎么读的
   - 有没有遗留问题（例如 `delete_node` 不删媒体）

---

## 九、如果卡住了

- **前端渲染逻辑**：读 `src/App.tsx` 搜 `thumbBlobKey` / `imageBlobKey`
- **blob_key 规则**：读 `src-tauri/src/media.rs` 的 `save_original` / `resolve_blob_path`
- **节点字段语义**：读 `src-tauri/src/lib.rs` 的 `media_node` 函数（约 470–580 行）
- **尺寸规则**：读 `src-tauri/src/queue.rs` 的 `fit_size`（约 300 行）

有问题就问，别猜着改。
