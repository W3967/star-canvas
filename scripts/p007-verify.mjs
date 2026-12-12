// P007 验收：真实发一个带参考图的生图任务，验证全链路
// send_message(image) → pending → generating → 调 ComfyUI → 结果落节点 → completed
import { setTimeout as sleep } from "node:timers/promises";

const PORT = Number(process.env.CDP_PORT ?? 9333);
async function target() {
  for (let i = 0; i < 120; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
      if (page) return page.webSocketDebuggerUrl;
    } catch { /* retry */ }
    await sleep(250);
  }
  throw new Error("CDP 未就绪");
}
const ws = new WebSocket(await target());
await new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error("ws")); });
let seq = 0;
const pend = new Map();
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pend.has(m.id)) {
    const p = pend.get(m.id); pend.delete(m.id);
    m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result);
  }
};
const send = (method, params = {}) => {
  const id = ++seq;
  return new Promise((res, rej) => { pend.set(id, { resolve: res, reject: rej }); ws.send(JSON.stringify({ id, method, params })); });
};
const js = async (expr) => {
  const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "js");
  return r.result?.value;
};
await send("Runtime.enable");

const invoke = (cmd, args) => js(`(async () => {
  try { const r = await window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)}); return JSON.stringify({ok:true, value:r}); }
  catch(e) { return JSON.stringify({ok:false, error:String(e)}); }
})()`);

const out = {};

// 1) 找当前板与 S1（基准）节点
const boards = JSON.parse(await invoke("list_boards", {}));
if (!boards.ok || boards.value.length === 0) { console.log("没有板"); ws.close(); process.exit(1); }
const boardId = boards.value[0].id;
const boardData = JSON.parse(await invoke("get_board_data", { boardId }));
if (!boardData.ok) { console.log("读板失败:", boardData.error); ws.close(); process.exit(1); }
const nodes = boardData.value.nodes;
const s1 = nodes.find((n) => n.presetKey === "s1") ?? nodes.find((n) => n.imageBlobKey);
out.board = { id: boardId, nodes: nodes.length, s1: s1 ? { id: s1.id, title: s1.title, blob: s1.imageBlobKey } : null };
if (!s1) { console.log(JSON.stringify(out, null, 2)); console.log("没有可用参考图节点"); ws.close(); process.exit(1); }

// 2) 发任务（图片模式 + 引用 S1）
out.before = { nodes: nodes.length, edges: boardData.value.edges.length };
const sent = JSON.parse(await invoke("send_message", {
  boardId,
  body: "same character, wearing a black gothic dress, silver hair, violet eyes, starry night background, cinematic lighting",
  refNodeIds: [s1.id],
  mode: "image",
  ratio: "1:1",
  count: 1,
  durationTier: "medium",
  wake: true,
}));
out.sent = sent;
if (!sent.ok) { console.log(JSON.stringify(out, null, 2)); ws.close(); process.exit(1); }

const taskId = sent.value.taskId;
out.taskId = taskId;

// 3) 轮询任务状态（最多 300 秒）
const started = Date.now();
let last = null;
let finalTask = null;
while (Date.now() - started < 300_000) {
  await sleep(4000);
  const conv = JSON.parse(await invoke("get_conversation", { boardId }));
  if (!conv.ok) continue;
  const task = conv.value.tasks.find((t) => t.id === taskId);
  if (!task) continue;
  if (task.status !== last) {
    last = task.status;
    console.log(`[${Math.round((Date.now() - started) / 1000)}s] status = ${task.status}`);
  }
  if (["completed", "failed", "cancelled"].includes(task.status)) { finalTask = task; break; }
}
out.task = finalTask;
out.elapsedSec = Math.round((Date.now() - started) / 1000);

// 4) 结果节点与连线
const after = JSON.parse(await invoke("get_board_data", { boardId }));
if (after.ok) {
  out.after = {
    nodes: after.value.nodes.length,
    edges: after.value.edges.length,
    addedNodes: after.value.nodes.length - out.before.nodes,
    addedEdges: after.value.edges.length - out.before.edges,
  };
  const resultIds = new Set(finalTask?.resultNodeIds ?? []);
  out.resultNodes = after.value.nodes
    .filter((n) => resultIds.has(n.id))
    .map((n) => ({
      id: n.id, title: n.title, status: n.status,
      x: Math.round(n.x), y: Math.round(n.y), w: Math.round(n.w), h: Math.round(n.h),
      blob: n.imageBlobKey, thumb: n.thumbBlobKey,
      prompt: n.prompt ?? null,
      checklist: n.checklist,
    }));
  // 结果节点是否连到 S1
  out.lineage = after.value.edges
    .filter((e) => resultIds.has(e.toId) || resultIds.has(e.fromId))
    .map((e) => ({ from: e.fromId, to: e.toId, label: e.label }));
}

console.log(JSON.stringify(out, null, 2));
ws.close();
process.exit(0);
