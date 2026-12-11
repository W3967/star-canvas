// P004 整理布局验证：点「整理画布」，检查 computeArrange 的三列语义
import { writeFile, mkdir } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

const PORT = Number(process.env.CDP_PORT ?? 9333);
const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error("ws")); });
let seq = 0; const pend = new Map();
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
await send("Page.enable");
await send("Runtime.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });

const out = {};

// 点击前状态
out.before = JSON.parse(await js(`(() => {
  const t = document.body.innerText || '';
  const m = t.match(/(\\d+) 节点 · (\\d+) 连线(?: · (\\d+) 分组)?/);
  return JSON.stringify({ counts: m ? m[0] : 'none', groups: [...document.querySelectorAll('[data-group-title]')].map(g => g.innerText.replace(/\\s+/g,' ').trim()) });
})()`));

// 点「整理画布」（顶部按钮 aria-label）
await js(`(() => {
  const b = [...document.querySelectorAll('button')].find(x => x.getAttribute('aria-label') === '整理画布' && x.offsetParent);
  if (!b) return 'NOT_FOUND';
  b.click();
  return 'clicked';
})()`);
await sleep(1600);

// 读整理后的分组与节点世界坐标
out.after = JSON.parse(await js(`(() => {
  const t = document.body.innerText || '';
  const m = t.match(/(\\d+) 节点 · (\\d+) 连线(?: · (\\d+) 分组)?/);
  // 分组框（world 层里的圆角框）：取带 data-group-title 的胶囊 + 组的几何
  const pills = [...document.querySelectorAll('[data-group-title]')].map(el => ({
    id: el.getAttribute('data-group-title'),
    text: el.innerText.replace(/\\s+/g, ' ').trim(),
    left: Math.round(parseFloat(getComputedStyle(el).left || '0')),
    top: Math.round(parseFloat(getComputedStyle(el).top || '0')),
  }));
  // 节点世界坐标：从 transform 读
  const nodes = [...document.querySelectorAll('[data-node-id]')].map(el => {
    const m2 = (el.style.transform || '').match(/translate\\(([-\\d.]+)px, ([-\\d.]+)px\\)/);
    return { id: el.getAttribute('data-node-id'), x: m2 ? Math.round(+m2[1]) : null, y: m2 ? Math.round(+m2[2]) : null };
  });
  return JSON.stringify({ counts: m ? m[0] : 'none', pills, nodes });
})()`));

// 截图
const shot = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
await mkdir("shots", { recursive: true });
await writeFile("shots/p004-after-arrange.png", Buffer.from(shot.data, "base64"));

// 撤销一次，验证整理可撤销
await js(`(() => {
  const b = [...document.querySelectorAll('button')].find(x => x.getAttribute('aria-label') === '撤销');
  if (!b || b.disabled) return 'no-undo';
  b.click(); return 'undo';
})()`);
await sleep(1200);
out.afterUndo = JSON.parse(await js(`(() => {
  const t = document.body.innerText || '';
  const m = t.match(/(\\d+) 节点 · (\\d+) 连线(?: · (\\d+) 分组)?/);
  const pills = [...document.querySelectorAll('[data-group-title]')].map(el => el.innerText.replace(/\\s+/g,' ').trim());
  return JSON.stringify({ counts: m ? m[0] : 'none', pills });
})()`));

// 再整理一次（还原成整理态，供截图与重开一致性验证）
await js(`(() => {
  const b = [...document.querySelectorAll('button')].find(x => x.getAttribute('aria-label') === '整理画布' && x.offsetParent);
  b?.click(); return 'rearrange';
})()`);
await sleep(1600);

console.log(JSON.stringify(out, null, 2));
ws.close();
process.exit(0);
