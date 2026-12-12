# Ranmiki-canvas · 星空画布

> 一张只属于彼此的创作画布：参考图、锁定项、提示词、生成结果、废图、定稿全部变成节点连成血缘链�?> 数据全在本机，零账号、零云同步�?
Windows 桌面 App（Tauri 2 + React + SQLite）。界面与「Muse 空间版�?*逐字节同�?*�?不是"风格相近"，是同一份源码换数据层�?
---

## 当前进度

| �?| 内容 | 状�?|
|---|---|---|
| P000 | UI 同款移植（逐字搬运 `App.tsx` / `ChatDrawer.tsx` / `theme.css`�?| �?已验�?|
| P001 | 工程骨架：Tauri 2 / 窗口 / 托盘 / 单实�?/ NSIS 打包 | �?已验�?|
| P002 | Rust 数据层：SQLite 六表 / 迁移框架 / 媒体目录 / 缩略�?/ 备份 zip | �?已验�?|
| P003 | 画布引擎 + 前端 `api.ts` 切真�?`invoke` | �?已验�?|
| P004 | 节点系统 + 媒体 GC（回收站式延迟删除） | �?已验收（拖放/粘贴/视频返工后复验） |
| P005 | 模板板导入：设定集压缩包 �?S1–S12 �?+ 锁定清单 + 血缘连线（[记录](docs/P005-模板板导入记�?md)�?| �?已验�?|
| P005B | 多画布：新建 / 切换 / 重命�?/ 删除（[记录](docs/P005B-多画布记�?md)�?| �?已验�?|
| P006 | 对话抽屉�?DeepSeek 文本通道（[记录](docs/P006-对话通道记录.md)�?| �?已验�?|
| P007 | 生图通道：本�?ComfyUI（Krea 2�? 任务队列/状态机 + 结果落节�?+ 系统通知 + 重试（[技术卡](docs/P007-生图通道技术卡.md) / [探针](docs/P007-探针记录.md) / [记录](docs/P007-实施记录-1.md)�?| �?已验�?|
| P007B | 豆包（火山方舟）生图通道（[记录](docs/P007B-豆包通道记录.md)�?| �?代码与密钥就绪；生图受方舟体验额度限制，额度恢复即可�?|
| P008 | 一致性清单定稿纪�?+ 设置�?+ 用量统计 | �?已验�?|
| P009 | 画布 MCP server：让豆包/Antigravity/Claude 直接读写画布（[记录](docs/P009-画布MCP记录.md)�?| �?已验�?|
| P009b | MCP 加图片节�?`add_image_node`（[交接](docs/交接-豆包-MCP图片节点.md) / [实现说明](docs/P009b-交接-豆包实现说明.md)�?| �?已验�?|
| P009c | 下载原图改用系统保存�?| �?已验�?|
| P012a | 左侧边栏�?40px，默认展开、可收起、状态存 `settings.json`�? 删掉顶部栏，元素全部搬进侧边栏（[记录](docs/P012a-侧边栏记�?md) / [技术卡](docs/P012-侧边栏与资产库技术卡.md)�?| �?已验�?|
| P012b | 资产库：迁移 v3 `assets` �?+ 侧边栏网�?+ 导入/改名/标签/删除/搜索 + 拖到画布**复制**成图片节点（[记录](docs/P012b-资产库记�?md)�?| �?已验�?|
| P012c | 卡片加号生成：卡片右�?*点一�?*＝引用它生成（拖＝连线），新卡片长在右边 + 「生成自」连�?+ 结果落原位（[记录](docs/P012c-卡片加号生成记录.md)�?| �?已验�?|
| P012d | 按住空格松手快捷输入：画布底部弹输入条，选中节点自动当参考；空格+拖动仍是平移（[记录](docs/P012d-空格快捷输入记录.md)�?| �?已验�?|
| P013 | 界面自刷新：MCP / 后台任务写完数据库，画布自己刷新（不用切板）（[记录](docs/P013-界面自刷新记�?md)�?| �?已验�?|
| P014 | 豆包客户端通道：CDP 驱动本机豆包电脑版出图，用会员权�?免费额度，支持参考图（[记录](docs/P014-豆包客户端通道记录.md)�?| �?待验�?|
| P015 | 对照 TapNow 改交互：①从资产库选参考图（`asset:` 参考、蓝�?chip、不建悬空边）（[记录](docs/P015-对照TapNow改交互记�?md)�?| 🚧 ①完�?/ ③④待做 |

> 全部技术卡的验收明细见 [P005-P009-验收清单.md](docs/P005-P009-验收清单.md)
> �?026-12-12 逐卡人工验收，全部通过）。Windows 实测数据�?[Windows实测-2026-12-12.md](docs/Windows实测-2026-12-12.md)�?
详细记录�?[`docs/`](docs/)�?
---

## 技术栈（已锁定，勿更换�?
- **�?*：Tauri 2.13（Rust 1.100 / MSVC�? WebView2
- **前端**：React 19.2.5 + TypeScript 5.6.3 + Vite 7 + Tailwind CSS 4.1.13 + TanStack Query 5.100.10
- **画布**：自研（DOM 节点 + SVG 连线）—�?**禁止引入 tldraw**（许可证问题�?- **数据**：SQLite（rusqlite `bundled`，六表）+ 文件目录存媒体，原图不进�?- **备份**：zip（库 + media + manifest�?
---

## 快速开�?
```bash
npm install                 # 依赖（esbuild / tailwind oxide 需�?approve install scripts�?npm run dev                 # 纯前�?Vite（无 Tauri，数据层会失败）
npm run desktop             # Tauri dev（真正能跑数据层�?npm run typecheck           # tsc --noEmit
npm run package             # 打包 NSIS 安装�?�?src-tauri/target/release/bundle/nsis/
```

Rust 侧测试：

```bash
cd src-tauri
cargo test --test data_layer        # 22 个：数据�?/ GC / 模板�?/ 多画�?/ DeepSeek 文本
```

> **环境�?*：`cargo` 不在当前 shell �?PATH 里时，先
> `$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"`（rustup 只写了用户级 PATH，老终端看不到）�?
> **测试二进制位置奇�?*：`cargo test` 的产物在
> `src-tauri/target/debug/build/star-canvas/<hash>/out/data_layer-*.exe`（build script �?out 目录），
> 不在常规�?`debug/deps/`�?
---

## 目录结构

```
src/
  App.tsx           画布本体�?636 行，空间版源码逐字移植，除 import �?FIELDS 外未改）
  ChatDrawer.tsx    对话抽屉（空间版源码移植�?  theme.css         设计令牌（逐字�?  api.ts            数据层接�?+ Tauri invoke 实现�?2 个方法，形状与空间版一致）
  presets.ts        S1–S12 素材映射（素材不随包，运行时回填�?  lib/compat.tsx    OneScreen / bytesToBase64 的本地等价实�?  lib/fields.ts     actionFields 宏的等价常量
  lib/mockBackend.ts P000 期的内存 mock（已不启用，留作参考）
src-tauri/
  src/db.rs         六表 schema + 迁移 + CRUD + 语义操作
  src/media.rs      媒体目录 / 缩略�?/ 回收�?  src/gc.rs         删节点与撤销时的媒体回收
  src/backup.rs     备份 zip 导入导出 + 留底
  src/preset.rs     设定�?zip �?S1–S12 模板板（P005�?  src/secrets.rs    DeepSeek 密钥落盘加密（P006，明文不进前端）
  src/chat.rs       对话模式�?DeepSeek 文本请求（P006�?  src/lib.rs        窗口/托盘/单实�?+ invoke 命令
  tests/data_layer.rs
docs/               每张卡的记录 + 源码通读笔记
scripts/            截图 / 验收 / 造数据脚�?shots/              历次验收截图
```

---

## 铁律（改动前必须看）

1. **UI 同款**：`App.tsx` / `ChatDrawer.tsx` / `theme.css` �?JSX、className、内联样式、图标路径、设计令�?   **逐字保留**。允许的差异只有三处：原生窗口框、Windows 字体落点、桌面专属交互只增不改位�?   任何视觉改动先报批�?2. **素材不随�?*：S1–S12 不在仓库、不进安装包。`vite.config.ts` �?`publicDir: command === "serve" ? "public" : false`
   就是干这个的 —�?别改回去，否则安装包会从 2MB 涨到 26MB�?3. **不用假进�?*：没有真实通道就不许显示「生成中 / 已通知未晞」。任务状态必须是真实的�?   `send_message` �?`wakeState` 恒为 `queued`�?4. **密钥不进前端**：API Key �?DPAPI 加密�?Rust 侧，永不�?JS 明文、永不进日志、永不提交�?5. **每张卡验收通过才进下一�?*，范围外的新想法记进 ROADMAP，不插队�?
---

## 已知问题 / 待办

- 空画布上的「恢复预置设定集」会打开系统文件框，导入�?*当前这块画布**。这块板如果已经有节点、连线或分组，导入会把它们换掉；对话消息和任务记录保留。新建画布选「摆�?S1–S12」用同一文件框，写入的是新板�?- 备份留底目录留最�?3 份；媒体 GC 用回收站延迟 7 天�?
---

## 给接手开发的 AI

1. **先读** [`docs/源码通读笔记.md`](docs/源码通读笔记.md) —�?里面�?`App.tsx` 的完整结构地图�?   16 个写死数值�? 种手势、快捷键全表，以及两条方法论教训（别�?grep 代替通读、别用单点观察判断阻塞）�?2. **再看**最近一张卡�?`docs/P00X-*记录.md`，了解当前状态与遗留�?3. �?UI 前先确认不违反「铁�?1」；改数据层前先�?`cargo test --test data_layer`�?4. 验收统一�?`scripts/shot-attach.mjs`（WebView2 CDP 截图，不受窗口遮挡影响）�?
## License

MIT
