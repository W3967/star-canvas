# P009 · 画布 MCP server（让别的 AI 操作画布）

> 日期：2026-12-12
> 状态：**已实现并通过 stdio 端到端验收**。
> 服务端：`mcp/star-canvas-mcp.mjs`（Node 内置 SQLite，零依赖）

## 一、这是什么

把画布暴露成一个 **MCP server**，任何支持 MCP 的客户端（豆包、Google Antigravity、Claude、DSH……）
都能读你的节点、建节点、连线、看用量——**不需要经过界面**。

它直接读写同一个 SQLite 文件。因为库是 **WAL 模式 + 5 秒 busy_timeout**，
和应用同时开着也安全（读写不互相阻塞）。

## 二、怎么接

### 通用 MCP 配置（stdio）

```jsonc
{
  "mcpServers": {
    "star-canvas": {
      "command": "node",
      "args": ["D:\\star-canvas\\mcp\\star-canvas-mcp.mjs"]
    }
  }
}
```

> `node` 要能被 PATH 找到。找不到就写绝对路径：
> `"C:\\Users\\<你>\\.ai-manager\\runtimes\\node\\24.22.0\\node.exe"`

数据库路径默认读 `%APPDATA%\com.w3967.star-canvas\star-canvas.sqlite3`。
要指别处就设环境变量 `STAR_CANVAS_DB`。

### 各家怎么填

| 客户端 | 位置 |
|---|---|
| **DSH** | 插件/设置里的 MCP servers，键名 `star-canvas` |
| **Claude Code / Desktop** | `claude_desktop_config.json` 或 `~/.claude.json` 的 `mcpServers` |
| **Google Antigravity** | MCP 设置里添加 stdio server，命令同上面 JSON |
| **豆包** | 视它的 MCP 接入方式，本质相同：command=node，args=脚本路径 |

## 三、提供的工具

| 工具 | 作用 |
|---|---|
| `list_boards` | 列出所有画布（id、标题、节点数、连线数、更新时间） |
| `get_board` | 读一块板的完整内容：节点、连线、分组、最近 20 条任务 |
| `create_text_node` | 新建文本节点（坐标省略时自动落在板内最右侧） |
| `add_image_node` | 把本地图片文件复制进 `media/<boardId>/` 并建图片节点（P009b） |
| `update_node` | 改标题/正文/状态/位置/尺寸/锁定（只传要改的） |
| `create_edge` | 两个节点之间连线（label 默认「参考」，重复连线会返回已有的） |
| `delete_node` | 删节点并清掉它的连线；媒体移进 `trash/`（与界面删除一致，7 天后清） |
| `get_usage` | 最近 N 天的任务数、出图数、费用，按日与按通道 |

## 四、**没有**做的事（重要）

**没有 `send_message` / 生图工具**。

原因：生图要 ComfyUI 在场或云通道有钱，而任务执行器活在 Tauri 应用进程里。
MCP 单独建一个任务，没人在跑它——那会变成"看起来发出去了，其实永远 pending"。

界面上能发的任务还是从界面发。MCP 负责的是**画布内容本身**（读、建、改、连）。

> 如果以后要让 MCP 也能触发生图，得让应用在运行时定期扫 `tasks` 里的 pending（现在只在启动时扫一次）。
> 那是个小改动，但要先想清楚并发和费用护栏——等你需要了再说。

## 五、并发与安全

| 项 | 现状 |
|---|---|
| 并发 | WAL 模式，多进程读写安全；busy_timeout 5 秒 |
| 写冲突 | 应用和 MCP 同时写同一行时，后写的赢（没有版本号/乐观锁） |
| 权限 | **没有鉴权**——能读到数据库文件就能改。这是本地单机工具，靠文件系统权限兜底 |
| 删节点 | `delete_node` 删库走事务；媒体与界面删除一样**移进 `trash/`**（7 天后由应用启动时清理） |
| 审计 | 没有。MCP 改的东西不带来源标记 |

> 给别的 AI 开放写权限前，请想清楚：它们可以删你的定稿节点。
> 如果只想让它们读，把工具清单里的写操作删掉，或者用只读连接（`DatabaseSync` 的 `readOnly: true`）。

## 六、验收记录

用 `scripts/p009-verify.mjs`（模拟 MCP 客户端，走真实 stdio）跑通：

```
initialize        ✓ protocolVersion 2024-11-05
tools/list        ✓ 7 个工具
list_boards       ✓ 1 块板 / 17 节点 / 15 连线
get_board         ✓ 17 节点 / 15 连线 / 5 分组 / 2 任务
create_text_node  ✓ x 自动算到板内最右（2754）
update_node       ✓ 改名 + 状态改 final
create_edge       ✓ 连线成功
delete_node       ✓ 删除成功（测试节点已清理）
get_usage         ✓ 2 任务 / 1 图 / 0 元，按通道分组
```

P009b（图片节点）另用 `scripts/p009b-verify.mjs` 跑通 29 项断言：

```
tools/list        ✓ 8 个工具，add_image_node 在列
非法输入          ✓ .json 被拒 / 不存在的文件被拒
add_image_node    ✓ 1024² 的 S1_half.png → nodeId / w=420 / h=454
媒体文件          ✓ 写到 media/<boardId>/<nodeId>.png，字节数一致
数据库行          ✓ kind=image / image_blob_key 相对路径 / thumb NULL / mime / natural 1024×1024
连线              ✓ 从参考节点连上「参考」边
delete_node       ✓ 行删掉、原图从 media 移进 trash/<blobKey>
```

外加上机实测：重启应用后这张图在画布上真的显示出来（`shots/p009b-fitall.png`）。

## 七、已知限制

1. **看不到图片内容**：只给 `imageBlobKey`，客户端要自己想办法读文件（都在 `%APPDATA%\com.w3967.star-canvas\media\` 下）。
2. **图片节点没有缩略图**：`add_image_node` 不生成 720px webp（Node 侧不解码图片），`thumb_blob_key` 留 NULL，前端退回用原图显示（`App.tsx` 的 `nodeThumbUrl` 已确认有这个兜底），低缩放时略重但不会白屏。
3. **只能导入图片**：视频节点、预设设定集节点都没有 MCP 入口。
4. **不能改分组**：分组结构能读，但没提供增删改。
5. **界面不会自动刷新**：MCP 改完数据库，应用里的画布要刷新（切板或重启）才看得见。
   原因是前端没有监听外部改动——真要实时同步得加 Tauri 事件或文件监视。
