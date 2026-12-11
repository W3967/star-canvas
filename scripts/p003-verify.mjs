// P003 验收脚本：500 节点性能 + 手势实测 + 撤销深度
//
// 用 CDP 连已运行的 star-canvas（WebView2 --remote-debugging-port=9333），
// 在真实渲染环境里做三件事：
//   1. 注入 rAF 采样，连续派发 wheel 事件模拟平移，统计帧率
//   2. 逐项验证手势：滚轮平移 / Ctrl+滚轮缩放 / 框选 / 右键菜单 / 快捷键
//   3. 连续 60 次可撤销操作后回退，验证撤销栈 ≥50 步
//
// 用法: node scripts/p003-verify.mjs
import { setTimeout as sleep } from "node:timers/promises";

const PORT = Number(process.env.CDP_PORT ?? 9333);

async function getTarget() {
  for (let i = 0; i < 120; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = await res.json();
      const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
      if (page) return page.webSocketDebuggerUrl;
    } catch {
      /* retry */
    }
    await sleep(250);
  }
  throw new Error("CDP 未就绪");
}

const ws = new WebSocket(await getTarget());
await new Promise((r, j) => {
  ws.onopen = r;
  ws.onerror = () => j(new Error("ws 连接失败"));
});

let seq = 0;
const pending = new Map();
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(JSON.stringify(msg.error)));
    else resolve(msg.result);
  }
};
const send = (method, params = {}) => {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
};
const evalJs = async (expression) => {
  const res = await send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.exception?.description ?? "JS 异常");
  }
  return res.result?.value;
};

await send("Page.enable");
await send("Runtime.enable");

const report = {};

// ---- 0. 基础状态 ----
report.canvasState = JSON.parse(
  await evalJs(`(() => {
    const t = document.body.innerText || "";
    const m = t.match(/(\\d+) 节点 · (\\d+) 连线/);
    const slider = document.querySelector('input.zoom-slider');
    return JSON.stringify({
      counts: m ? m[0] : "not-found",
      zoomPercent: Math.round(Math.exp(Number(slider?.value ?? 0)) * 100),
      nodesInDom: document.querySelectorAll('[data-node-id]').length,
    });
  })()`),
);

// ---- 1. 500 节点平移帧率 ----
await evalJs(`(() => {
  window.__f = [];
  let last = performance.now();
  const tick = (t) => { window.__f.push(t - last); last = t; requestAnimationFrame(tick); };
  window.__rafId = requestAnimationFrame(tick);
  window.__panTimer = setInterval(() => {
    const el = document.querySelector('.absolute.inset-0.overflow-hidden');
    if (el) el.dispatchEvent(new WheelEvent('wheel', { deltaY: 40, bubbles: true, cancelable: true }));
  }, 16);
  return "on";
})()`);
await sleep(4000);
report.panPerf = JSON.parse(
  await evalJs(`(() => {
    clearInterval(window.__panTimer);
    const f = window.__f.slice(5).sort((a,b)=>a-b);
    const avg = f.reduce((s,x)=>s+x,0) / (f.length || 1);
    return JSON.stringify({
      frames: f.length,
      avgMs: +avg.toFixed(2),
      p95Ms: +(f[Math.floor(f.length*0.95)] ?? 0).toFixed(2),
      fps: +(1000/avg).toFixed(1),
      maxMs: +(f[f.length-1] ?? 0).toFixed(2),
    });
  })()`),
);

// ---- 2. 手势逐项 ----
const readViewport = `(() => {
  const world = document.querySelector('[style*="translate"][style*="scale"]');
  const style = world ? getComputedStyle(world).transform : "none";
  const slider = document.querySelector('input.zoom-slider');
  return JSON.stringify({ transform: style, zoom: slider ? Math.exp(Number(slider.value)) : null });
})()`;

const beforePan = JSON.parse(await evalJs(readViewport));
await evalJs(`(() => {
  const el = document.querySelector('.absolute.inset-0.overflow-hidden');
  for (let i = 0; i < 5; i++) el.dispatchEvent(new WheelEvent('wheel', { deltaY: 80, bubbles: true, cancelable: true }));
  return "ok";
})()`);
await sleep(300);
const afterPan = JSON.parse(await evalJs(readViewport));

await evalJs(`(() => {
  const el = document.querySelector('.absolute.inset-0.overflow-hidden');
  for (let i = 0; i < 5; i++) el.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true }));
  return "ok";
})()`);
await sleep(300);
const afterZoom = JSON.parse(await evalJs(readViewport));

report.gestures = {
  wheelPan: {
    before: beforePan.transform,
    after: afterPan.transform,
    changed: beforePan.transform !== afterPan.transform,
    zoomUnchanged: Math.abs((afterPan.zoom ?? 0) - (beforePan.zoom ?? 0)) < 0.001,
  },
  ctrlWheelZoom: {
    before: beforePan.zoom,
    after: afterZoom.zoom,
    changed: Math.abs((afterZoom.zoom ?? 0) - (beforePan.zoom ?? 0)) > 0.01,
  },
};

// 框选
report.gestures.boxSelect = JSON.parse(
  await evalJs(`(async () => {
    const el = document.querySelector('.absolute.inset-0.overflow-hidden');
    const r = el.getBoundingClientRect();
    // 先切到选择工具
    const vBtn = [...document.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === '选择工具');
    vBtn?.click();
    await new Promise(r => setTimeout(r, 120));
    const mk = (type, x, y) => new PointerEvent(type, {
      bubbles: true, cancelable: true, clientX: x, clientY: y,
      pointerId: 1, isPrimary: true, pointerType: 'mouse', button: 0, buttons: type === 'pointerup' ? 0 : 1,
    });
    const x0 = r.left + 80, y0 = r.top + 80;
    el.dispatchEvent(mk('pointerdown', x0, y0));
    for (let i = 1; i <= 6; i++) el.dispatchEvent(mk('pointermove', x0 + i * 60, y0 + i * 50));
    el.dispatchEvent(mk('pointerup', x0 + 360, y0 + 300));
    await new Promise(r => setTimeout(r, 250));
    const txt = document.body.innerText || '';
    const m = txt.match(/已选 (\\d+)/);
    const sel = document.querySelectorAll('[data-node-id]').length;
    return JSON.stringify({ selectionText: m ? m[0] : 'none', domNodes: sel });
  })()`),
);

// 右键菜单
report.gestures.contextMenu = JSON.parse(
  await evalJs(`(async () => {
    const el = document.querySelector('.absolute.inset-0.overflow-hidden');
    const r = el.getBoundingClientRect();
    const node = document.querySelector('[data-node-id]');
    const target = node || el;
    const rect = node ? node.getBoundingClientRect() : r;
    target.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true,
      clientX: rect.left + 20, clientY: rect.top + 20,
    }));
    await new Promise(r2 => setTimeout(r2, 250));
    const menu = document.querySelector('[role="menu"]');
    return JSON.stringify({ opened: !!menu, label: menu?.getAttribute('aria-label') ?? null });
  })()`),
);

// 快捷键：Esc 关菜单、Ctrl+F 搜索
report.gestures.shortcuts = JSON.parse(
  await evalJs(`(async () => {
    const fire = (key, opts = {}) => window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...opts }));
    fire('Escape');
    await new Promise(r => setTimeout(r, 150));
    const menuClosed = !document.querySelector('[role="menu"]');
    fire('f', { ctrlKey: true });
    await new Promise(r => setTimeout(r, 200));
    const searchOpen = !!document.querySelector('input[aria-label="搜索节点名称或内容"]');
    fire('Escape');
    return JSON.stringify({ escClosesMenu: menuClosed, ctrlFOpensSearch: searchOpen });
  })()`),
);

// ---- 3. 撤销深度 ----
report.undo = JSON.parse(
  await evalJs(`(async () => {
    // 双击空白 → 新建文本节点；用 T 快捷键更稳
    const fire = (key, opts = {}) => window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...opts }));
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const before = document.querySelectorAll('[data-node-id]').length;
    // 连续用 N 键打开添加菜单再 Esc —— 制造可撤销历史（移动节点更直接）
    const nodes = [...document.querySelectorAll('[data-node-id]')];
    if (nodes.length < 60) return JSON.stringify({ skipped: true, reason: '节点不足 60，无法测撤销深度', domNodes: nodes.length });
    let moved = 0;
    for (let i = 0; i < 60; i++) {
      const n = nodes[i];
      const r = n.getBoundingClientRect();
      const mk = (type, x, y, buttons) => new PointerEvent(type, {
        bubbles: true, cancelable: true, clientX: x, clientY: y,
        pointerId: 7, isPrimary: true, pointerType: 'mouse', button: 0, buttons,
      });
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      n.dispatchEvent(mk('pointerdown', cx, cy, 1));
      n.dispatchEvent(mk('pointermove', cx + 30, cy + 30, 1));
      n.dispatchEvent(mk('pointerup', cx + 30, cy + 30, 0));
      moved++;
      await sleep(25);
    }
    await sleep(400);
    let undone = 0;
    for (let i = 0; i < 60; i++) {
      const btn = [...document.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === '撤销');
      if (!btn || btn.disabled) break;
      btn.click();
      undone++;
      await sleep(20);
    }
    return JSON.stringify({ moves: moved, undone, undoPanelVisible: undone >= 50 });
  })()`),
);

console.log(JSON.stringify(report, null, 2));
ws.close();
process.exit(0);
