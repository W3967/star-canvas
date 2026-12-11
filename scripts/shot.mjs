// star-canvas 截图脚本（P000 起每张功能卡验收都用它）
//
// 为什么不用 `msedge --screenshot`：空间版的图片带 `loading="lazy"`，
// headless 的虚拟时间不会触发懒加载，截出来永远是空卡。
// 这里走 CDP：导航 → 等 load → 轮询到所有 <img> 都 complete+naturaWidth>0 →
// 再截，保证截到的是"图都画完"的真实界面。
//
// 用法（在工程根目录）：
//   node scripts/shot.mjs [url] [输出路径] [宽] [高] [前置JS表达式]
// 默认 http://127.0.0.1:5273/ → shots/<时间戳>.png 1600x1000
// 第 6 个参数会在截图前在页面里执行，用来点开抽屉/选中节点等。
import { spawn } from "node:child_process";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import path from "node:path";

const EDGE_CANDIDATES = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
];

const url = process.argv[2] ?? "http://127.0.0.1:5273/";
const out =
  process.argv[3] ??
  path.join("shots", `shot-${new Date().toISOString().replace(/[:.]/g, "-")}.png`);
const width = Number(process.argv[4] ?? 1600);
const height = Number(process.argv[5] ?? 1000);
const port = 9300 + Math.floor(Math.random() * 400);
const profile = path.join(process.env.TEMP ?? ".", `edge-cdp-${port}`);

const exists = async (p) => {
  try {
    await (await import("node:fs/promises")).access(p);
    return true;
  } catch {
    return false;
  }
};

let edgePath = "";
for (const candidate of EDGE_CANDIDATES) {
  if (await exists(candidate)) {
    edgePath = candidate;
    break;
  }
}
if (!edgePath) {
  console.error("找不到 Edge/Chrome 可执行文件");
  process.exit(1);
}

const child = spawn(
  edgePath,
  [
    "--headless=new",
    "--disable-gpu",
    "--hide-scrollbars",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-sync",
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    `--window-size=${width},${height}`,
    "about:blank",
  ],
  { stdio: "ignore", windowsHide: true },
);

async function waitForCdp() {
  for (let i = 0; i < 120; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = await res.json();
      const page = list.find((t) => t.type === "page");
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch {
      /* 还没起 */
    }
    await sleep(150);
  }
  throw new Error("CDP 超时未就绪");
}

const wsUrl = await waitForCdp();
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

function send(method, params = {}) {
  const id = (seq += 1);
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

await send("Page.enable");
await send("Runtime.enable");
await send("Emulation.setDeviceMetricsOverride", {
  width,
  height,
  deviceScaleFactor: 1,
  mobile: false,
});

// load 事件
const loaded = new Promise((resolve) => {
  const timer = setTimeout(resolve, 20000);
  const handler = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.method === "Page.loadEventFired") {
      clearTimeout(timer);
      ws.removeEventListener("message", handler);
      resolve();
    }
  };
  ws.addEventListener("message", handler);
});

await send("Page.navigate", { url });
await loaded;

// 轮询：所有 img 都解码完成才算数（空间版 lazy 图靠这一步等）
let ready = false;
for (let i = 0; i < 120; i += 1) {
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
    ready = true;
    break;
  }
  if (i > 0 && i % 12 === 0) console.log(`等待图片 ${done}/${total} …`);
  await sleep(250);
}
if (!ready) console.warn("警告：图片未全部就绪，仍继续截图");

// 可选：截图前执行一段页面脚本（点开抽屉、选中节点…）
// 以 @ 开头表示从文件读，避免 shell 引号地狱。
let preScript = process.argv[6];
if (preScript?.startsWith("@")) {
  const { readFile } = await import("node:fs/promises");
  preScript = await readFile(preScript.slice(1), "utf8");
}
if (preScript) {
  const result = await send("Runtime.evaluate", {
    expression: preScript,
    returnByValue: true,
    awaitPromise: true,
  });
  if (result.exceptionDetails) {
    console.warn(`前置脚本报错: ${JSON.stringify(result.exceptionDetails)}`);
  } else {
    console.log(`前置脚本执行完成: ${JSON.stringify(result.result?.value ?? null)}`);
  }
  await sleep(900);
}

// 给字体与合成器一帧时间
await sleep(500);

const shot = await send("Page.captureScreenshot", {
  format: "png",
  captureBeyondViewport: false,
});
await mkdir(path.dirname(out), { recursive: true });
await writeFile(out, Buffer.from(shot.data, "base64"));
console.log(`截图写入 ${out}`);

ws.close();
try {
  child.kill();
} catch {
  /* ignore */
}
await sleep(300);
await rm(profile, { recursive: true, force: true }).catch(() => {});
process.exit(0);
