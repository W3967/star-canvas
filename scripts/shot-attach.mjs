// 连接已运行应用的 WebView2 CDP 截图（P001 验收用）
//
// 为什么不用桌面截屏：Tauri 窗口会被其他 topmost 窗口（QQ/抖音）遮住，
// CopyFromScreen 截到的是遮挡物。走 CDP 直接拿 WebView 渲染结果，
// 不受遮挡影响，且能用 Emulation 把视口固定成与空间版一致的尺寸。
//
// 用法:
//   node scripts/shot-attach.mjs <端口> <输出路径> [宽] [高]
import { writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const port = Number(process.argv[2] ?? 9333);
const out = process.argv[3] ?? "shots/attach.png";
const width = Number(process.argv[4] ?? 1600);
const height = Number(process.argv[5] ?? 1000);

async function waitTarget() {
  for (let i = 0; i < 120; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = await res.json();
      const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
      if (page) return page.webSocketDebuggerUrl;
    } catch {
      /* 还没起来 */
    }
    await sleep(250);
  }
  throw new Error(`CDP 端口 ${port} 上没有可用 target`);
}

const wsUrl = await waitTarget();
const ws = new WebSocket(wsUrl);
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = () => reject(new Error("WebSocket 连接失败"));
});

let seq = 0;
const pending = new Map();
ws.onmessage = (event) => {
  const msg = JSON.parse(event.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(JSON.stringify(msg.error)));
    else resolve(msg.result);
  }
};
const send = (method, params = {}) => {
  const id = (seq += 1);
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
};

await send("Page.enable");
await send("Runtime.enable");
await send("Emulation.setDeviceMetricsOverride", {
  width,
  height,
  deviceScaleFactor: 1,
  mobile: false,
});

// 等所有图片解码完
for (let i = 0; i < 60; i += 1) {
  const res = await send("Runtime.evaluate", {
    expression: `(() => {
      const imgs = Array.from(document.images);
      const done = imgs.filter((el) => el.complete && el.naturalWidth > 0).length;
      return JSON.stringify({ total: imgs.length, done });
    })()`,
    returnByValue: true,
  });
  const { total, done } = JSON.parse(res.result.value);
  if (total > 0 && done === total) {
    console.log(`图片就绪 ${done}/${total}`);
    break;
  }
  await sleep(250);
}

await sleep(700);
const shot = await send("Page.captureScreenshot", {
  format: "png",
  captureBeyondViewport: false,
});
await mkdir(path.dirname(out), { recursive: true });
await writeFile(out, Buffer.from(shot.data, "base64"));
console.log(`截图写入 ${out}`);

ws.close();
process.exit(0);
