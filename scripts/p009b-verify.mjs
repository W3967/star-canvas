// P009b 验收：MCP 的 add_image_node（图片入画布）
//
// 走真 stdio 握手，跟真实客户端一样调工具；
// 断言落在「媒体文件 + 数据库行 + 连线 + 删除后的回收站」上。
// 用真实库和真实板，节点在最后会被删掉，不留垃圾。
//
// 跑法：node scripts\p009b-verify.mjs
import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const SERVER = "D:\\star-canvas\\mcp\\star-canvas-mcp.mjs";
const IMAGE = "D:\\无限画布\\star-canvas-assets\\S1_half.png";
const DATA_DIR = join(process.env.APPDATA, "com.w3967.star-canvas");
const DB_PATH = join(DATA_DIR, "star-canvas.sqlite3");

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail === undefined ? "" : `  → ${detail}`}`);
}

if (!existsSync(IMAGE)) {
  console.error(`找不到测试图片：${IMAGE}`);
  process.exit(1);
}
if (!existsSync(DB_PATH)) {
  console.error(`找不到数据库：${DB_PATH}（先启动一次星空画布）`);
  process.exit(1);
}

const proc = spawn(process.execPath, [SERVER], { stdio: ["pipe", "pipe", "pipe"], env: process.env });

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
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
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
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`timeout: ${method}`));
      }
    }, 20000);
  });
}
function notify(method, params) {
  proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
}
async function call(name, args) {
  const r = await request("tools/call", { name, arguments: args });
  const text = r.result?.content?.[0]?.text ?? "";
  let value = null;
  try {
    value = JSON.parse(text);
  } catch {
    // 错误分支里是「错误：...」，不是 JSON
  }
  return { isError: Boolean(r.result?.isError), raw: text, value };
}
function readNode(nodeId) {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try {
    return db.prepare("SELECT * FROM nodes WHERE id=?").get(nodeId) ?? null;
  } finally {
    db.close();
  }
}

try {
  // 0) 握手 + 工具清单
  await request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "p009b-verify", version: "0" },
  });
  notify("notifications/initialized", {});

  const tools = (await request("tools/list", {})).result.tools;
  const tool = tools.find((t) => t.name === "add_image_node");
  check("工具清单里有 add_image_node", Boolean(tool));
  check(
    "inputSchema 必填项是 boardId / filePath",
    JSON.stringify(tool?.inputSchema?.required) === JSON.stringify(["boardId", "filePath"]),
    JSON.stringify(tool?.inputSchema?.required),
  );

  // 1) 选板（最近更新的那块）
  const boards = (await call("list_boards", {})).value ?? [];
  const boardId = boards[0]?.id;
  check("拿到一块画布", Boolean(boardId), boardId);

  const before = (await call("get_board", { boardId })).value;
  const beforeNodeCount = before?.nodes?.length ?? 0;
  const anchor = before?.nodes?.find((n) => n.kind === "image")?.id;

  // 2) 非法输入该被挡住
  const badExt = await call("add_image_node", {
    boardId,
    filePath: "D:\\star-canvas\\package.json",
  });
  check("非图片扩展名被拒绝", badExt.isError, badExt.raw.slice(0, 60));

  const missing = await call("add_image_node", {
    boardId,
    filePath: "D:\\nope\\not-here.png",
  });
  check("不存在的文件被拒绝", missing.isError, missing.raw.slice(0, 60));

  // 3) 真加一张图（顺带连线）
  const added = await call("add_image_node", {
    boardId,
    filePath: IMAGE,
    title: "P009b 验收图",
    connectFromIds: anchor ? [anchor] : [],
  });
  check("add_image_node 调用成功", !added.isError, added.raw.slice(0, 80));
  if (added.isError) throw new Error("加图失败，后面的断言没法做");

  const { nodeId, w, h, blobKey } = added.value;
  console.log(`       nodeId=${nodeId} w=${w} h=${h} blobKey=${blobKey}`);

  // 4) 媒体文件
  const mediaPath = join(DATA_DIR, "media", ...blobKey.split("/"));
  check("原图写进 media 目录", existsSync(mediaPath), mediaPath);
  check("原图字节数与原文件一致", existsSync(mediaPath) && statSync(mediaPath).size === statSync(IMAGE).size);
  check("blob_key 是相对路径（无盘符、无 ..）", !blobKey.includes(":") && !blobKey.includes(".."), blobKey);
  check("blob_key 形如 <boardId>/<nodeId>.png", blobKey === `${boardId}/${nodeId}.png`, blobKey);

  // 5) 数据库行
  const row = readNode(nodeId);
  check("nodes 表多了一行", Boolean(row));
  check("kind='image'", row?.kind === "image", row?.kind);
  check("status='candidate'", row?.status === "candidate", row?.status);
  check("image_blob_key 正确", row?.image_blob_key === blobKey, row?.image_blob_key);
  check("thumb_blob_key 为 NULL（方案 A）", row?.thumb_blob_key === null, row?.thumb_blob_key);
  check("mime=image/png", row?.mime === "image/png", row?.mime);
  check("orig_filename=S1_half.png", row?.orig_filename === "S1_half.png", row?.orig_filename);
  check("natural_w/natural_h = 1024×1024", row?.natural_w === 1024 && row?.natural_h === 1024, `${row?.natural_w}×${row?.natural_h}`);
  check("w/h = 420/454", row?.w === 420 && row?.h === 454, `${row?.w}/${row?.h}`);
  check("ref_node_ids 是 JSON 字符串 '[]'", row?.ref_node_ids === "[]", row?.ref_node_ids);
  check("generated_at 为 NULL（手工导入）", row?.generated_at === null, row?.generated_at);

  // 6) 连线
  const after = (await call("get_board", { boardId })).value;
  check("节点数 +1", (after?.nodes?.length ?? 0) === beforeNodeCount + 1, `${beforeNodeCount} → ${after?.nodes?.length}`);
  if (anchor) {
    const edge = after?.edges?.find((e) => e.fromId === anchor && e.toId === nodeId);
    check("参考线连上了", Boolean(edge), edge ? edge.label : "没找到");
  }

  // 7) 删除 → 媒体进回收站
  const del = await call("delete_node", { boardId, nodeId });
  check("delete_node 成功", !del.isError, del.raw.slice(0, 80));
  check("数据库行已删除", readNode(nodeId) === null);
  check("media 里的原图已移走", !existsSync(mediaPath), mediaPath);
  const trashPath = join(DATA_DIR, "trash", ...blobKey.split("/"));
  check("原图进了回收站（撤销可恢复）", existsSync(trashPath), trashPath);

  const finalBoard = (await call("get_board", { boardId })).value;
  check("节点数回到原值", (finalBoard?.nodes?.length ?? 0) === beforeNodeCount, `${finalBoard?.nodes?.length}`);
  check(
    "连线也清了",
    !(finalBoard?.edges ?? []).some((e) => e.toId === nodeId || e.fromId === nodeId),
  );
} catch (err) {
  check("验收流程跑完", false, String(err?.message ?? err));
} finally {
  proc.kill();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length === 0 ? 0 : 1);