// P009 验收：模拟一个 MCP 客户端，走 stdio 握手 + 调工具
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const SERVER = "D:\\star-canvas\\mcp\\star-canvas-mcp.mjs";
const proc = spawn(process.execPath, [SERVER], {
  stdio: ["pipe", "pipe", "pipe"],
  env: process.env,
});

let buffer = "";
const pending = new Map();
proc.stdout.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  let idx;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      p.resolve(msg);
    }
  }
});
proc.stderr.on("data", (d) => process.stderr.write(`[server] ${d}`));

let nextId = 1;
function request(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    setTimeout(() => {
      if (pending.has(id)) { pending.delete(id); reject(new Error(`timeout: ${method}`)); }
    }, 15000);
  });
}
function notify(method, params) {
  proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
}

const out = {};

// 1) 握手
const init = await request("initialize", {
  protocolVersion: "2024-11-05",
  capabilities: {},
  clientInfo: { name: "verify-client", version: "0" },
});
out.initialize = init.result;
notify("notifications/initialized", {});

// 2) 工具清单
const list = await request("tools/list", {});
out.tools = list.result.tools.map((t) => t.name);

async function call(name, args) {
  const r = await request("tools/call", { name, arguments: args });
  const text = r.result?.content?.[0]?.text ?? "";
  return { isError: r.result?.isError, raw: text, value: safe(text) };
}
function safe(t) {
  try { return JSON.parse(t); } catch { return null; }
}

// 3) 列板
const boards = await call("list_boards", {});
out.listBoards = boards.value;
const boardId = boards.value?.[0]?.id;
out.boardId = boardId;

// 4) 读板
const board = await call("get_board", { boardId });
out.getBoard = {
  isError: board.isError,
  nodes: board.value?.nodes?.length,
  edges: board.value?.edges?.length,
  groups: board.value?.groups?.length,
  tasks: board.value?.tasks?.length,
  sampleNode: board.value?.nodes?.[0]
    ? { id: board.value.nodes[0].id, title: board.value.nodes[0].title, status: board.value.nodes[0].status }
    : null,
};

// 5) 建节点 → 改节点 → 连线 → 删掉
const created = await call("create_text_node", {
  boardId,
  title: "MCP 测试节点",
  body: "由 MCP 客户端创建，稍后会删掉",
});
out.createNode = created;

if (created.value?.nodeId) {
  const nodeId = created.value.nodeId;
  const updated = await call("update_node", {
    boardId,
    nodeId,
    title: "MCP 测试节点（已改名）",
    status: "final",
  });
  out.updateNode = { isError: updated.isError, changed: updated.value?.changed, status: updated.value?.node?.status };

  const firstNode = board.value?.nodes?.[0]?.id;
  if (firstNode) {
    const edge = await call("create_edge", { boardId, fromId: nodeId, toId: firstNode, label: "参考" });
    out.createEdge = edge.value;
  }

  const del = await call("delete_node", { boardId, nodeId });
  out.deleteNode = del.value;
}

// 6) 用量
const usage = await call("get_usage", { days: 30 });
out.usage = usage.value;

console.log(JSON.stringify(out, null, 2));
proc.kill();
process.exit(0);
