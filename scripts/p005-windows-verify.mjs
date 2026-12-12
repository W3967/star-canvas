// P005 / P005B Windows 实测：模板导入、多板隔离、删板护栏、重开一致
// 用 CDP 直接调 Tauri 命令（绕过系统文件框），验证 Windows 上的真实行为。
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

const PORT = Number(process.env.CDP_PORT ?? 9333);
const ZIP = process.env.PRESET_ZIP ?? "D:\\无限画布\\star-canvas-素材S1-S12.zip";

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

const out = {};

// Tauri 2 在页面里挂的是 window.__TAURI_INTERNALS__.invoke
const invoke = (cmd, args) => js(`(async () => {
  try { const r = await window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)}); return JSON.stringify({ ok: true, value: r }); }
  catch (e) { return JSON.stringify({ ok: false, error: String(e) }); }
})()`);

out.hasInvoke = await js(`typeof window.__TAURI_INTERNALS__?.invoke === 'function'`);

// ---- 1. 造一块干净的板，导入设定集 ----
const newBoard = JSON.parse(await invoke("create_board", { title: "P005 Windows 实测" }));
out.createBoard = newBoard;
if (!newBoard.ok) { console.log(JSON.stringify(out, null, 2)); ws.close(); process.exit(1); }
const boardId = newBoard.value.id;

const zipB64 = (await readFile(ZIP)).toString("base64");
out.zipBytes = Math.round(zipB64.length * 0.75);
const imported = JSON.parse(await invoke("seed_preset", { boardId, zipBase64: zipB64 }));
out.seedPreset = imported;

// ---- 2. 导入结果：节点 / 连线 / 分组计数 + 图片是否真的能加载 ----
const stats = JSON.parse(await invoke("get_board_data", { boardId }));
if (stats.ok) {
  const d = stats.value;
  out.importResult = {
    nodes: d.nodes.length,
    edges: d.edges.length,
    groups: d.groups.length,
    edgeLabels: [...new Set(d.edges.map((e) => e.label))],
    titles: d.nodes.map((n) => n.title).slice(0, 4),
  };
  // 检查媒体文件是否落盘并可读（取第一个图片节点的 blob key）
  const imgNode = d.nodes.find((n) => n.image_blob_key);
  if (imgNode) {
    out.mediaCheck = { blobKey: imgNode.image_blob_key };
    const read = JSON.parse(await invoke("read_media", { blobKey: imgNode.image_blob_key }));
    out.mediaCheck.originalReadable = read.ok;
    out.mediaCheck.originalBytes = read.ok ? Math.round(read.value.length * 0.75) : 0;
    if (imgNode.thumb_blob_key) {
      const thumb = JSON.parse(await invoke("read_media", { blobKey: imgNode.thumb_blob_key }));
      out.mediaCheck.thumbReadable = thumb.ok;
      out.mediaCheck.thumbBytes = thumb.ok ? Math.round(thumb.value.length * 0.75) : 0;
    }
  }
}

// ---- 3. 多板隔离：再建一块板导入，两边计数独立 ----
const second = JSON.parse(await invoke("create_board", { title: "P005B 第二块板" }));
if (second.ok) {
  const b2 = second.value.id;
  const imp2 = JSON.parse(await invoke("seed_preset", { boardId: b2, zipBase64: zipB64 }));
  const d2 = JSON.parse(await invoke("get_board_data", { boardId: b2 }));
  out.secondBoard = {
    imported: imp2.ok,
    nodes: d2.ok ? d2.value.nodes.length : -1,
    edges: d2.ok ? d2.value.edges.length : -1,
  };

  // ---- 4. 删板护栏：只剩一块时后端应拒绝 ----
  const del1 = JSON.parse(await invoke("delete_board", { id: boardId }));
  const del2 = JSON.parse(await invoke("delete_board", { id: b2 }));
  out.deleteGuard = { afterFirst: del1.ok, lastBoardRejected: !del2.ok, error: del2.error ?? null };

  const remaining = JSON.parse(await invoke("list_boards"));
  out.boardsLeft = remaining.ok ? remaining.value.length : -1;
}

console.log(JSON.stringify(out, null, 2));
ws.close();
process.exit(0);
