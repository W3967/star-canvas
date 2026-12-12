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
import { existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

// --- 数据库 ------------------------------------------------------------------

const APP_DIR = join(
  process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"),
  "com.w3967.star-canvas",
);
const DB_PATH = process.env.STAR_CANVAS_DB ?? join(APP_DIR, "star-canvas.sqlite3");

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
    description: "删除一个节点（连同它的连线）。不可撤销。",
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
          .prepare("SELECT id FROM nodes WHERE board_id=? AND id=?")
          .get(args.boardId, args.nodeId);
        if (!row) throw new Error(`节点 ${args.nodeId} 不在画布 ${args.boardId}`);
        db.prepare("DELETE FROM edges WHERE from_id=? OR to_id=?").run(
          args.nodeId,
          args.nodeId,
        );
        db.prepare("DELETE FROM nodes WHERE id=?").run(args.nodeId);
        db.prepare("UPDATE boards SET updated_at=? WHERE id=?").run(
          nowMs(),
          args.boardId,
        );
        return { deleted: args.nodeId };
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
