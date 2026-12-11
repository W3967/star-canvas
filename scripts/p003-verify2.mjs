// P003 补充验收：框选 + 撤销深度
// 上一轮失败原因：① 平移测试把画布挪到 -10298px，框里没有节点；
// ② JS 手工 dispatch 的 PointerEvent 进不了 App 的 pointercapture 路径。
// 这里改用 CDP Input.dispatchMouseEvent（真实输入管线）重测。
import { setTimeout as sleep } from "node:timers/promises";

const PORT = Number(process.env.CDP_PORT ?? 9333);
async function getTarget() {
  for (let i = 0; i < 100; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
      if (page) return page.webSocketDebuggerUrl;
    } catch { /* retry */ }
    await sleep(250);
  }
  throw new Error("CDP 未就绪");
}
const ws = new WebSocket(await getTarget());
await new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error("ws fail")); });
let seq = 0;
const pending = new Map();
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
  }
};
const send = (method, params = {}) => {
  const id = ++seq;
  return new Promise((res, rej) => { pending.set(id, { resolve: res, reject: rej }); ws.send(JSON.stringify({ id, method, params })); });
};
const js = async (expr) => {
  const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "js error");
  return r.result?.value;
};
await send("Page.enable");
await send("Runtime.enable");

const out = {};

// 1) 先回到全景，保证画布里有节点可框
await js(`(() => {
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', bubbles: true, cancelable: true }));
  return 'fit';
})()`);
await sleep(600);
out.afterFit = JSON.parse(await js(`(() => {
  const slider = document.querySelector('input.zoom-slider');
  return JSON.stringify({ zoom: Math.exp(Number(slider.value)) });
})()`));

// 2) 框选：用 CDP 真实鼠标，从画布左上拖一个覆盖节点的框
const rect = JSON.parse(await js(`(() => {
  const el = document.querySelector('.absolute.inset-0.overflow-hidden');
  const r = el.getBoundingClientRect();
  return JSON.stringify({ left: r.left, top: r.top, w: r.width, h: r.height });
})()`));
const x0 = rect.left + 40, y0 = rect.top + 40;
const x1 = rect.left + rect.w * 0.55, y1 = rect.top + rect.h * 0.6;
const mouse = (type, x, y, buttons) =>
  send("Input.dispatchMouseEvent", { type, x, y, button: buttons ? "left" : "none", buttons, clickCount: 1, pointerType: "mouse" });

await send("Input.dispatchMouseEvent", { type: "mousePressed", x: x0, y: y0, button: "left", buttons: 1, clickCount: 1, pointerType: "mouse" });
for (let i = 1; i <= 8; i += 1) {
  await mouse("mouseMoved", x0 + ((x1 - x0) * i) / 8, y0 + ((y1 - y0) * i) / 8, 1);
  await sleep(30);
}
await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: x1, y: y1, button: "left", buttons: 0, clickCount: 1, pointerType: "mouse" });
await sleep(400);
out.boxSelect = JSON.parse(await js(`(() => {
  const t = document.body.innerText || '';
  const m = t.match(/已选 (\\d+)/);
  return JSON.stringify({ selectionText: m ? m[0] : 'none', matched: !!m });
})()`));
// 收起多选工具栏，避免干扰后续
await js(`(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); return 'esc'; })()`);
await sleep(200);

// 3) 撤销深度：每次拖一个**不同**的节点（同一节点连续拖会因位置漂移而点空）
const nodeRects = JSON.parse(await js(`(() => {
  const ns = [...document.querySelectorAll('[data-node-id]')].slice(0, 64);
  return JSON.stringify(ns.map(n => {
    const r = n.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }));
})()`));

let done = 0;
for (const pt of nodeRects) {
  if (done >= 60) break;
  if (pt.x < 0 || pt.y < 0 || pt.x > 1600 || pt.y > 1000) continue; // 视口外跳过
  const dx = 30, dy = 15;
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", buttons: 1, clickCount: 1, pointerType: "mouse" });
  for (let k = 1; k <= 4; k += 1) {
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x + (dx * k) / 4, y: pt.y + (dy * k) / 4, button: "left", buttons: 1, pointerType: "mouse" });
    await sleep(10);
  }
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x + dx, y: pt.y + dy, button: "left", buttons: 0, clickCount: 1, pointerType: "mouse" });
  done += 1;
  await sleep(90);
}
await sleep(900);
out.movesDone = done;

// 连续点撤销按钮，直到 disabled
let undone = 0;
for (let i = 0; i < 70; i += 1) {
  const clicked = await js(`(() => {
    const btn = [...document.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === '撤销');
    if (!btn || btn.disabled) return false;
    btn.click();
    return true;
  })()`);
  if (!clicked) break;
  undone += 1;
  await sleep(35);
}
out.undo = { undone, atLeast50: undone >= 50 };

// 撤销后位置是否回到起点（证明真的回滚了数据）
out.undoEffect = JSON.parse(await js(`(() => {
  const n = document.querySelectorAll('[data-node-id]')[3];
  const r = n.getBoundingClientRect();
  return JSON.stringify({ x: Math.round(r.left), y: Math.round(r.top) });
})()`));

console.log(JSON.stringify(out, null, 2));
ws.close();
process.exit(0);
