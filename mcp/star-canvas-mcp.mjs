#!/usr/bin/env node
// 星空画布 MCP server（P009）
//
// 把画布暴露给任意 MCP 客户端：豆包、Google Antigravity、Claude、DSH……
// 传输是 stdio（换行分隔的 JSON-RPC），不占端口、不需要应用在运行，
// 直接读写同一个 SQLite（WAL 模式，多进程并发安全）。
//
// 用法：把本文件的绝对路径作为 MCP server 的 command 指向 node。
//   { "command": "node", "args": ["D:\\star-canvas\\mcp\\star-canvas-mcp.mjs"] }
//
// 只做画布操作。生图任务不在这里建——那条链路要 ComfyUI/云通道在场，
// 由应用自己的队列跑，MCP 建了也没人执行。
import { DatabaseSync } from "node:sqlite";
import { createInterface } from "node:readline";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  copyFileSync,
} from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { homedir } from "node:os";

// --- 数据库 ------------------------------------------------------------------

const APP_DIR = join(
  process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"),
  "com.w3967.star-canvas",
);
const DB_PATH = process.env.STAR_CANVAS_DB ?? join(APP_DIR, "star-canvas.sqlite3");
// 媒体目录跟库放在同一个 data_dir 里（Rust 端 Db::open 就是这么定的），
// STAR_CANVAS_DB 指到别处时媒体也跟着走，测试才敢随便指。
const DATA_DIR = dirname(DB_PATH);
const MEDIA_ROOT = join(DATA_DIR, "media");

function openDb({ readOnly = false } = {}) {
  if (!existsSync(DB_PATH)) {
    throw new Error(`画布数据库不存在：${DB_PATH}（先启动一次星空画布应用）`);
  }
  const db = new DatabaseSync(DB_PATH, { readOnly });
  db.exec("PRAGMA busy_timeout = 5000");
  if (!readOnly) {
    // 外键开着才删得干净
    db.exec("PRAGMA foreign_keys = ON");
  }
  return db;
}

function withDb(fn, { readOnly = true } = {}) {
  const db = openDb({ readOnly });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

// --- 小工具 ------------------------------------------------------------------

let seq = 0;
function newId(prefix) {
  seq += 1;
  return `${prefix}-${Date.now().toString(36)}-${seq.toString(36)}`;
}

function nowMs() {
  return Date.now();
}

function jsonArray(raw) {
  if (raw === null || raw === undefined) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/** 行 → 对外的驼峰形状，和 Rust 端 serde camelCase 保持一致。 */
function nodeRow(r) {
  return {
    id: r.id,
    boardId: r.board_id,
    kind: r.kind,
    title: r.title,
    body: r.body,
    status: r.status,
    x: r.x,
    y: r.y,
    w: r.w,
    h: r.h,
    z: r.z,
    groupId: r.group_id,
    locked: Boolean(r.locked),
    prompt: r.prompt,
    ratio: r.ratio,
    refNodeIds: jsonArray(r.ref_node_ids),
    checklist: r.checklist === null ? null : safeJson(r.checklist),
    imageBlobKey: r.image_blob_key,
    thumbBlobKey: r.thumb_blob_key,
    posterBlobKey: r.poster_blob_key,
    origFilename: r.orig_filename,
    mime: r.mime,
    // 图片真实像素：AI 需要知道原图多大才能决定要不要放大/裁切
    naturalW: r.natural_w,
    naturalH: r.natural_h,
    stackId: r.stack_id,
    stackOrder: r.stack_order,
    pinColor: r.pin_color,
    durationSec: r.duration_sec,
    taskId: r.task_id,
    generatedAt: r.generated_at,
  };
}

function safeJson(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// --- 图片文件：格式白名单 / 真实像素尺寸 / 尺寸规则 ---------------------------

const IMAGE_EXTS = new Map([
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["webp", "image/webp"],
  ["gif", "image/gif"],
  ["avif", "image/avif"],
]);

/** 1024² 是 Rust 端 image_size() 解码失败时的兜底值，这里保持一致。 */
const FALLBACK_DIM = 1024;

function sniffImage(buf) {
  if (buf.length >= 8 && buf.readUInt32BE(0) === 0x89504e47) return "png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg";
  if (
    buf.length >= 12 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "webp";
  }
  if (buf.length >= 6 && buf.toString("ascii", 0, 4) === "GIF8") return "gif";
  if (buf.length >= 12 && buf.toString("ascii", 4, 8) === "ftyp") {
    const brand = buf.toString("ascii", 8, 12);
    if (brand === "avif" || brand === "avis" || brand === "mif1") return "avif";
  }
  return null;
}

function pngSize(buf) {
  // 8 字节签名 + 4 字节长度 + "IHDR" + 宽高各 4 字节（大端）
  if (buf.length < 24 || buf.toString("ascii", 12, 16) !== "IHDR") return null;
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

function jpegSize(buf) {
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) {
      i += 1;
      continue;
    }
    const marker = buf[i + 1];
    if (marker === 0xff) {
      i += 1;
      continue;
    }
    // 无长度字段的独立标记
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      i += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) break; // 图像结束 / 扫描开始
    const len = buf.readUInt16BE(i + 2);
    if (len < 2) break;
    const isSof =
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc;
    if (isSof) {
      return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) };
    }
    i += 2 + len;
  }
  return null;
}

function webpSize(buf) {
  const chunk = buf.toString("ascii", 12, 16);
  if (chunk === "VP8X" && buf.length >= 30) {
    return { w: 1 + buf.readUIntLE(24, 3), h: 1 + buf.readUIntLE(27, 3) };
  }
  if (chunk === "VP8 " && buf.length >= 30) {
    // 关键帧起始码 9d 01 2a 之后：宽 16 位（低 14 位有效），高 16 位
    for (let i = 20; i + 9 < buf.length; i += 1) {
      if (buf[i] === 0x9d && buf[i + 1] === 0x01 && buf[i + 2] === 0x2a) {
        return {
          w: buf.readUInt16LE(i + 3) & 0x3fff,
          h: buf.readUInt16LE(i + 5) & 0x3fff,
        };
      }
    }
    return null;
  }
  if (chunk === "VP8L" && buf.length >= 25 && buf[20] === 0x2f) {
    const b1 = buf[21];
    const b2 = buf[22];
    const b3 = buf[23];
    const b4 = buf[24];
    return {
      w: 1 + (((b2 & 0x3f) << 8) | b1),
      h: 1 + (((b4 & 0x0f) << 10) | (b3 << 2) | ((b2 & 0xc0) >> 6)),
    };
  }
  return null;
}

function gifSize(buf) {
  if (buf.length < 10) return null;
  return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) };
}

function avifSize(buf) {
  // 看的是 ISOBMFF 里的 ispe box：size(4) type(4) version/flags(4) 宽(4) 高(4)
  const idx = buf.indexOf("ispe");
  if (idx < 0 || idx + 16 > buf.length) return null;
  return { w: buf.readUInt32BE(idx + 8), h: buf.readUInt32BE(idx + 12) };
}

/** 只解析文件头拿真实像素；读不出来返回 null，由调用方退回 1024²。 */
function readImageSize(buf) {
  const fmt = sniffImage(buf);
  let size = null;
  if (fmt === "png") size = pngSize(buf);
  else if (fmt === "jpeg") size = jpegSize(buf);
  else if (fmt === "webp") size = webpSize(buf);
  else if (fmt === "gif") size = gifSize(buf);
  else if (fmt === "avif") size = avifSize(buf);
  if (!size) return null;
  const w = Math.round(size.w);
  const h = Math.round(size.h);
  if (!(w > 0 && h > 0 && w <= 100000 && h <= 100000)) return null;
  return { w, h };
}

/** 照抄 Rust `queue::fit_size`：最大边 420×600，最小宽 200。 */
function fitSize(naturalW, naturalH) {
  if (!(naturalW > 0 && naturalH > 0)) return { w: 420, contentH: 420 };
  const scale = Math.min(420 / naturalW, 600 / naturalH, 1);
  let w = naturalW * scale;
  let contentH = naturalH * scale;
  if (w < 200) {
    w = 200;
    contentH = (200 * naturalH) / naturalW;
  }
  return { w: Math.round(w), contentH: Math.round(contentH) };
}

/**
 * blob_key → 绝对路径。规则与 Rust `media::resolve_blob_path` 一致：
 * 只允许相对 key，绝对路径 / `..` / 盘符一律拒绝。
 */
function resolveBlobPath(blobKey) {
  if (!blobKey || blobKey.includes(":") || /^[\\/]/.test(blobKey)) {
    throw new Error(`非法 blob_key: ${blobKey}`);
  }
  const parts = blobKey.split(/[\\/]/);
  if (parts.some((p) => p === "" || p === "." || p === "..")) {
    throw new Error(`非法 blob_key: ${blobKey}`);
  }
  return join(MEDIA_ROOT, ...parts);
}

/** 移进回收站（等价于 Rust `media::trash_blob`），撤销恢复时还能搬回来。 */
function trashBlob(blobKey) {
  const src = resolveBlobPath(blobKey);
  if (!existsSync(src)) return false;
  const dst = join(DATA_DIR, "trash", ...blobKey.split(/[\\/]/));
  mkdirSync(dirname(dst), { recursive: true });
  try {
    renameSync(src, dst);
  } catch {
    // 跨盘时 rename 会失败，退回复制 + 删除
    copyFileSync(src, dst);
    unlinkSync(src);
  }
  return true;
}

function edgeRow(r) {
  return {
    id: r.id,
    boardId: r.board_id,
    fromId: r.from_id,
    toId: r.to_id,
    label: r.label,
  };
}

function groupRow(r) {
  return {
    id: r.id,
    boardId: r.board_id,
    title: r.title,
    color: r.color,
    x: r.x,
    y: r.y,
    w: r.w,
    h: r.h,
    items: jsonArray(r.items),
  };
}

// --- 工具实现 ----------------------------------------------------------------

const TOOLS = [
  {
    name: "list_boards",
    description: "列出所有画布（板）。返回 id、标题、节点数、更新时间。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_board",
    description:
      "读一块画布的完整内容：节点、连线、分组、最近的消息与任务。不传 boardId 时读最近更新的那块。",
    inputSchema: {
      type: "object",
      properties: {
        boardId: { type: "string", description: "画布 id，省略则用最近更新的板" },
        includeTasks: {
          type: "boolean",
          description: "是否带上任务记录（默认 true）",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "create_text_node",
    description:
      "在一块画布上新建文本节点。返回新节点 id。坐标省略时自动摆在板内最右侧。",
    inputSchema: {
      type: "object",
      properties: {
        boardId: { type: "string" },
        title: { type: "string", description: "节点标题，留空用正文前 20 字" },
        body: { type: "string", description: "正文" },
        x: { type: "number" },
        y: { type: "number" },
        w: { type: "number", description: "宽，默认 260" },
        h: { type: "number", description: "高，默认 180" },
      },
      required: ["boardId", "body"],
      additionalProperties: false,
    },
  },
  {
    name: "add_image_node",
    description:
      "把一张本地图片文件加进画布，成为图片节点。文件会被复制进画布的媒体目录。",
    inputSchema: {
      type: "object",
      properties: {
        boardId: { type: "string" },
        filePath: { type: "string", description: "本机图片的绝对路径" },
        title: { type: "string", description: "节点标题，省略则用文件名" },
        x: { type: "number", description: "省略则自动摆在板内最右侧" },
        y: { type: "number" },
        connectFromIds: {
          type: "array",
          items: { type: "string" },
          description: "可选：从这些节点连一条「参考」线到新节点",
        },
      },
      required: ["boardId", "filePath"],
      additionalProperties: false,
    },
  },
  {
    name: "update_node",
    description:
      "改节点。可改标题、正文、状态（baseline/candidate/final/discarded）、位置、尺寸、锁定。只传要改的字段。",
    inputSchema: {
      type: "object",
      properties: {
        boardId: { type: "string" },
        nodeId: { type: "string" },
        title: { type: "string" },
        body: { type: "string" },
        status: {
          type: "string",
          enum: ["baseline", "candidate", "final", "discarded"],
        },
        x: { type: "number" },
        y: { type: "number" },
        w: { type: "number" },
        h: { type: "number" },
        locked: { type: "boolean" },
      },
      required: ["boardId", "nodeId"],
      additionalProperties: false,
    },
  },
  {
    name: "create_edge",
    description: "在两个节点之间连线。label 默认「参考」。",
    inputSchema: {
      type: "object",
      properties: {
        boardId: { type: "string" },
        fromId: { type: "string" },
        toId: { type: "string" },
        label: {
          type: "string",
          description: "参考 / 变体 / 重绘 / 放大 / 差分 / 定稿自 / 锁定",
        },
      },
      required: ["boardId", "fromId", "toId"],
      additionalProperties: false,
    },
  },
  {
    name: "delete_node",
    description:
      "删除一个节点（连同它的连线）。媒体文件移进回收站（trash），7 天后由应用启动时清理，撤销恢复还能搬回来。不可撤销。",
    inputSchema: {
      type: "object",
      properties: {
        boardId: { type: "string" },
        nodeId: { type: "string" },
      },
      required: ["boardId", "nodeId"],
      additionalProperties: false,
    },
  },
  {
    name: "get_usage",
    description: "最近 N 天（默认 30）的生成用量：任务数、出图数、费用，按日和按通道。",
    inputSchema: {
      type: "object",
      properties: { days: { type: "number", minimum: 1, maximum: 365 } },
      additionalProperties: false,
    },
  },
];

function pickBoard(db, boardId) {
  if (boardId) {
    const row = db.prepare("SELECT * FROM boards WHERE id=?").get(boardId);
    if (!row) throw new Error(`画布 ${boardId} 不存在`);
    return row;
  }
  const row = db
    .prepare("SELECT * FROM boards ORDER BY updated_at DESC LIMIT 1")
    .get();
  if (!row) throw new Error("还没有任何画布");
  return row;
}

/**
 * add_image_node：把本地图片复制进媒体目录并建一个 image 节点。
 *
 * 缩略图方案选 A：不生成缩略图，thumb_blob_key 留 NULL。
 * 前端 nodeThumbUrl 在 thumbUrl 为空时会退回 originalUrl（已确认 App.tsx:124），
 * 所以不会白屏，只是低缩放时直接读原图。
 */
function addImageNode(args = {}) {
  const boardIdArg = String(args.boardId ?? "").trim();
  const filePath = String(args.filePath ?? "").trim();
  if (!boardIdArg) throw new Error("boardId 不能为空");
  if (!filePath) throw new Error("filePath 不能为空");

  // 1) 校验文件
  if (!existsSync(filePath)) throw new Error(`文件不存在：${filePath}`);
  const stat = statSync(filePath);
  if (!stat.isFile()) throw new Error(`不是文件：${filePath}`);
  const rawExt = extname(filePath).replace(/^\./, "").toLowerCase();
  const mime = IMAGE_EXTS.get(rawExt);
  if (!mime) {
    throw new Error(
      `不支持的图片格式 .${rawExt || "(无扩展名)"}（只收 ${[...IMAGE_EXTS.keys()].join("/")}）`,
    );
  }
  // 与 Rust `guess_ext` 对齐：image/jpeg 落成 .jpg
  const ext = rawExt === "jpeg" ? "jpg" : rawExt;

  // 2) 读数
  const bytes = readFileSync(filePath);
  if (bytes.length === 0) throw new Error(`文件是空的：${filePath}`);
  const size = readImageSize(bytes);
  const naturalW = size?.w ?? FALLBACK_DIM;
  const naturalH = size?.h ?? FALLBACK_DIM;

  // 3) 尺寸
  const { w, contentH } = fitSize(naturalW, naturalH);
  const h = contentH + 34;

  const nodeId = newId("mcp");
  const blobKey = `${boardIdArg}/${nodeId}.${ext}`;
  const originalPath = join(MEDIA_ROOT, boardIdArg, `${nodeId}.${ext}`);
  const written = [];

  const db = openDb({ readOnly: false });
  try {
    db.exec("BEGIN IMMEDIATE");
    const board = pickBoard(db, boardIdArg);

    const fromIds = Array.isArray(args.connectFromIds)
      ? args.connectFromIds.map((s) => String(s))
      : [];
    if (fromIds.length > 0) {
      const check = db.prepare(
        "SELECT COUNT(*) AS n FROM nodes WHERE board_id=? AND id=?",
      );
      for (const from of fromIds) {
        if (check.get(board.id, from).n !== 1) {
          throw new Error(`connectFromIds 里的 ${from} 不是这块板上的节点`);
        }
      }
    }

    let x = typeof args.x === "number" ? args.x : undefined;
    let y = typeof args.y === "number" ? args.y : undefined;
    if (x === undefined || y === undefined) {
      const row = db
        .prepare("SELECT COALESCE(MAX(x + w), 0) AS right FROM nodes WHERE board_id=?")
        .get(board.id);
      x = x ?? row.right + 80;
      y = y ?? 0;
    }
    const maxZ = db
      .prepare("SELECT COALESCE(MAX(z), 0) AS z FROM nodes WHERE board_id=?")
      .get(board.id).z;

    // 4) 复制原图
    mkdirSync(dirname(originalPath), { recursive: true });
    writeFileSync(originalPath, bytes);
    written.push(originalPath);

    // 5) 建节点（thumb_blob_key 留 NULL：方案 A）
    // 标题默认去扩展名：界面上节点标题写成「S1_half」而不是「S1_half.png」
    const title = String(args.title ?? basename(filePath, extname(filePath)));
    db.prepare(
      `INSERT INTO nodes (id, board_id, kind, title, body, status, x, y, w, h, z,
         preset_key, image_blob_key, thumb_blob_key, orig_filename, mime,
         natural_w, natural_h, group_id, stack_id, stack_order, locked, pin_color,
         task_id, prompt, ratio, ref_node_ids, checklist, duration_sec,
         poster_blob_key, generated_at)
       VALUES (?, ?, 'image', ?, '', 'candidate', ?, ?, ?, ?, ?,
         NULL, ?, NULL, ?, ?,
         ?, ?, NULL, NULL, 0, 0, NULL,
         NULL, NULL, NULL, '[]', NULL, NULL,
         NULL, NULL)`,
    ).run(
      nodeId,
      board.id,
      title,
      x,
      y,
      w,
      h,
      maxZ + 1,
      blobKey,
      basename(filePath),
      mime,
      naturalW,
      naturalH,
    );

    // 6) 可选连线（去重逻辑与 create_edge 一致）
    for (const from of fromIds) {
      const dup = db
        .prepare(
          "SELECT id FROM edges WHERE board_id=? AND from_id=? AND to_id=? AND label=?",
        )
        .get(board.id, from, nodeId, "参考");
      if (!dup) {
        db.prepare(
          "INSERT INTO edges (id, board_id, from_id, to_id, label) VALUES (?,?,?,?,?)",
        ).run(newId("edge"), board.id, from, nodeId, "参考");
      }
    }

    db.prepare("UPDATE boards SET updated_at=? WHERE id=?").run(nowMs(), board.id);
    db.exec("COMMIT");

    return { nodeId, w, h, blobKey };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // 事务可能已经自己结束了，忽略
    }
    // 不留半截文件
    for (const p of written) {
      try {
        if (existsSync(p)) unlinkSync(p);
      } catch {
        // 删不掉就算了，不能让清理把真正的错误盖掉
      }
    }
    throw err;
  } finally {
    db.close();
  }
}

function callTool(name, args = {}) {
  switch (name) {
    case "list_boards":
      return withDb((db) =>
        db
          .prepare(
            `SELECT b.id, b.title, b.updated_at,
                    (SELECT COUNT(*) FROM nodes n WHERE n.board_id=b.id) AS nodes,
                    (SELECT COUNT(*) FROM edges e WHERE e.board_id=b.id) AS edges
             FROM boards b ORDER BY b.updated_at DESC`,
          )
          .all()
          .map((r) => ({
            id: r.id,
            title: r.title,
            updatedAt: r.updated_at,
            nodes: r.nodes,
            edges: r.edges,
          })),
      );

    case "get_board":
      return withDb((db) => {
        const board = pickBoard(db, args.boardId);
        const nodes = db
          .prepare("SELECT * FROM nodes WHERE board_id=? ORDER BY z ASC, y ASC")
          .all(board.id)
          .map(nodeRow);
        const edges = db
          .prepare("SELECT * FROM edges WHERE board_id=?")
          .all(board.id)
          .map(edgeRow);
        const groups = db
          .prepare("SELECT * FROM groups WHERE board_id=?")
          .all(board.id)
          .map(groupRow);
        const tasks =
          args.includeTasks === false
            ? []
            : db
                .prepare(
                  `SELECT id, status, provider, media_type, ratio, result_node_ids, error,
                          created_at FROM tasks WHERE board_id=? ORDER BY created_at DESC LIMIT 20`,
                )
                .all(board.id)
                .map((r) => ({
                  id: r.id,
                  status: r.status,
                  provider: r.provider,
                  mediaType: r.media_type,
                  ratio: r.ratio,
                  resultNodeIds: jsonArray(r.result_node_ids),
                  error: r.error,
                  createdAt: r.created_at,
                }));
        return {
          board: { id: board.id, title: board.title, updatedAt: board.updated_at },
          nodes,
          edges,
          groups,
          tasks,
        };
      });

    case "create_text_node":
      return withDb((db) => {
        const board = pickBoard(db, args.boardId);
        const id = newId("mcp");
        const now = nowMs();
        const w = args.w ?? 260;
        const h = args.h ?? 180;
        let x = args.x;
        let y = args.y;
        if (x === undefined || y === undefined) {
          const row = db
            .prepare("SELECT COALESCE(MAX(x + w), 0) AS right FROM nodes WHERE board_id=?")
            .get(board.id);
          x = x ?? row.right + 80;
          y = y ?? 0;
        }
        const maxZ = db
          .prepare("SELECT COALESCE(MAX(z), 0) AS z FROM nodes WHERE board_id=?")
          .get(board.id).z;
        const body = String(args.body ?? "");
        const title = String(args.title ?? body.slice(0, 20) ?? "文本");
        db.prepare(
          `INSERT INTO nodes (id, board_id, kind, title, body, status, x, y, w, h, z,
             preset_key, image_blob_key, thumb_blob_key, orig_filename, mime,
             natural_w, natural_h, group_id, stack_id, stack_order, locked, pin_color,
             task_id, prompt, ratio, ref_node_ids, checklist, duration_sec,
             poster_blob_key, generated_at)
           VALUES (?, ?, 'text', ?, ?, 'candidate', ?, ?, ?, ?, ?,
             NULL, NULL, NULL, NULL, NULL,
             NULL, NULL, NULL, NULL, 0, 0, NULL,
             NULL, NULL, NULL, '[]', NULL, NULL,
             NULL, NULL)`,
        ).run(id, board.id, title, body, x, y, w, h, maxZ + 1);
        db.prepare("UPDATE boards SET updated_at=? WHERE id=?").run(now, board.id);
        return { nodeId: id, x, y, w, h };
      }, { readOnly: false });

    case "add_image_node":
      return addImageNode(args);

    case "update_node":
      return withDb((db) => {
        const row = db
          .prepare("SELECT * FROM nodes WHERE board_id=? AND id=?")
          .get(args.boardId, args.nodeId);
        if (!row) throw new Error(`节点 ${args.nodeId} 不在画布 ${args.boardId}`);
        const sets = [];
        const vals = [];
        const map = [
          ["title", "title"],
          ["body", "body"],
          ["status", "status"],
          ["x", "x"],
          ["y", "y"],
          ["w", "w"],
          ["h", "h"],
        ];
        for (const [key, col] of map) {
          if (args[key] !== undefined) {
            sets.push(`${col}=?`);
            vals.push(args[key]);
          }
        }
        if (args.locked !== undefined) {
          sets.push("locked=?");
          vals.push(args.locked ? 1 : 0);
        }
        if (sets.length === 0) return { changed: false };
        vals.push(args.nodeId);
        db.prepare(`UPDATE nodes SET ${sets.join(", ")} WHERE id=?`).run(...vals);
        db.prepare("UPDATE boards SET updated_at=? WHERE id=?").run(
          nowMs(),
          args.boardId,
        );
        const after = db.prepare("SELECT * FROM nodes WHERE id=?").get(args.nodeId);
        return { changed: true, node: nodeRow(after) };
      }, { readOnly: false });

    case "create_edge":
      return withDb((db) => {
        const board = pickBoard(db, args.boardId);
        const ok = db
          .prepare("SELECT COUNT(*) AS n FROM nodes WHERE board_id=? AND id IN (?,?)")
          .get(board.id, args.fromId, args.toId).n;
        if (ok !== 2) throw new Error("fromId / toId 必须都是这块板上的节点");
        const dup = db
          .prepare(
            "SELECT id FROM edges WHERE board_id=? AND from_id=? AND to_id=? AND label=?",
          )
          .get(board.id, args.fromId, args.toId, args.label ?? "参考");
        if (dup) return { edgeId: dup.id, existed: true };
        const id = newId("edge");
        db.prepare(
          "INSERT INTO edges (id, board_id, from_id, to_id, label) VALUES (?,?,?,?,?)",
        ).run(id, board.id, args.fromId, args.toId, args.label ?? "参考");
        db.prepare("UPDATE boards SET updated_at=? WHERE id=?").run(nowMs(), board.id);
        return { edgeId: id, existed: false };
      }, { readOnly: false });

    case "delete_node":
      return withDb((db) => {
        const row = db
          .prepare(
            "SELECT id, image_blob_key, thumb_blob_key, poster_blob_key FROM nodes WHERE board_id=? AND id=?",
          )
          .get(args.boardId, args.nodeId);
        if (!row) throw new Error(`节点 ${args.nodeId} 不在画布 ${args.boardId}`);

        const candidates = [row.image_blob_key, row.thumb_blob_key, row.poster_blob_key]
          .filter((k) => typeof k === "string" && k.length > 0);

        db.exec("BEGIN IMMEDIATE");
        try {
          db.prepare("DELETE FROM edges WHERE from_id=? OR to_id=?").run(
            args.nodeId,
            args.nodeId,
          );
          db.prepare("DELETE FROM nodes WHERE id=?").run(args.nodeId);
          db.prepare("UPDATE boards SET updated_at=? WHERE id=?").run(
            nowMs(),
            args.boardId,
          );
          db.exec("COMMIT");
        } catch (err) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // 事务已经结束
          }
          throw err;
        }

        // 与 Rust `gc::delete_nodes_with_gc` 一致：先删库，再查引用，
        // 没人用了才移进回收站（7 天后由应用启动时清理），撤销恢复还能搬回来。
        const stillUsed = new Set();
        for (const r of db
          .prepare(
            "SELECT image_blob_key, thumb_blob_key, poster_blob_key FROM nodes WHERE board_id=?",
          )
          .all(args.boardId)) {
          for (const k of [r.image_blob_key, r.thumb_blob_key, r.poster_blob_key]) {
            if (typeof k === "string" && k.length > 0) stillUsed.add(k);
          }
        }
        const trashed = [];
        for (const key of candidates) {
          if (stillUsed.has(key)) continue;
          if (trashBlob(key)) trashed.push(key);
        }
        return { deleted: args.nodeId, trashedBlobs: trashed };
      }, { readOnly: false });

    case "get_usage":
      return withDb((db) => {
        const days = Math.min(365, Math.max(1, args.days ?? 30));
        const since = nowMs() - days * 24 * 3600 * 1000;
        const rows = db
          .prepare(
            `SELECT date(created_at/1000,'unixepoch','localtime') AS d,
                    status, provider, result_node_ids,
                    COALESCE(actual_cost,0) AS actual, COALESCE(estimated_cost,0) AS est
             FROM tasks WHERE created_at >= ?`,
          )
          .all(since);
        const byDay = new Map();
        const byProvider = new Map();
        let images = 0;
        let cost = 0;
        for (const r of rows) {
          const n = jsonArray(r.result_node_ids).length;
          const c = r.actual > 0 ? r.actual : r.est;
          images += n;
          cost += c;
          const day = byDay.get(r.d) ?? { date: r.d, tasks: 0, images: 0, cost: 0 };
          day.tasks += 1;
          day.images += n;
          day.cost += c;
          byDay.set(r.d, day);
          const p = r.provider ?? "comfy";
          const prov = byProvider.get(p) ?? { provider: p, tasks: 0, images: 0, cost: 0 };
          prov.tasks += 1;
          prov.images += n;
          prov.cost += c;
          byProvider.set(p, prov);
        }
        return {
          days: [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date)),
          byProvider: [...byProvider.values()],
          totalTasks: rows.length,
          totalImages: images,
          totalCost: Math.round(cost * 100) / 100,
        };
      });

    default:
      throw new Error(`未知工具：${name}`);
  }
}

// --- JSON-RPC / stdio --------------------------------------------------------

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function fail(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function handle(msg) {
  const { id, method, params } = msg;
  if (method === undefined) return; // 响应，不处理

  switch (method) {
    case "initialize":
      reply(id, {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "star-canvas", version: "0.1.0" },
      });
      return;

    case "notifications/initialized":
      return; // 通知，无 id

    case "tools/list":
      reply(id, { tools: TOOLS });
      return;

    case "tools/call": {
      const name = params?.name;
      const args = params?.arguments ?? {};
      try {
        const value = callTool(name, args);
        reply(id, {
          content: [{ type: "text", text: JSON.stringify(value, null, 1) }],
          isError: false,
        });
      } catch (err) {
        // 工具报错按 MCP 规范放在 result 里，不是 JSON-RPC error
        reply(id, {
          content: [{ type: "text", text: `错误：${err.message}` }],
          isError: true,
        });
      }
      return;
    }

    case "ping":
      reply(id, {});
      return;

    default:
      if (id !== undefined) fail(id, -32601, `未知方法：${method}`);
  }
}

const rl = createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return; // 坏行直接忽略，不要打断会话
  }
  try {
    handle(msg);
  } catch (err) {
    if (msg?.id !== undefined) fail(msg.id, -32603, String(err.message ?? err));
  }
});

rl.on("close", () => process.exit(0));
