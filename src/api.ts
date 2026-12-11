// star-canvas 数据层 —— 接口形状与空间版 `@hatch/space-sdk` 完全对齐。
//
// 空间版这个文件是 `createActionClient<typeof Actions>()` 生成的 RPC 代理，
// 类型来自不在交接包内的 `server/src/actions`。Tauri 版在此手写等价的
// 类型与 `api` 对象，**方法名、入参、返回形状一字不变**，
// 因此 App.tsx / ChatDrawer.tsx 除 import 行与 FIELDS 常量外一行不用改。
//
// 形状依据：App.tsx 的 `snapshotOf()`（第 169-206 行）逐字段列出了快照的
// 30 个节点字段；各 mutation 的实参形状取自调用点。注释里标了出处行号。
//
// 数据层实现分阶段替换：
//   P000（当前）：createMockApi()  内存 + localStorage，只为把 UI 原样跑起来
//   P002        ：createTauriApi() invoke 到 Rust SQLite，本文件只换实现
// 数据层实现：
//   P000–P002：createMockApi()（内存 + localStorage，只为跑 UI）
//   P003 起  ：createTauriApi() —— 真实 invoke 到 Rust SQLite，杀进程重开数据都在
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { bytesToBase64 } from "./lib/compat";
import { setPresetAssetUrls } from "./presets";

export type NodeStatus = "baseline" | "candidate" | "final" | "discarded";
export type NodeKind = "image" | "text" | "video" | "task";
export type EdgeLabel =
  | "参考"
  | "变体"
  | "重绘"
  | "放大"
  | "差分"
  | "定稿自"
  | "锁定";
export type ChecklistMark = "pass" | "fail" | "na";
export type Checklist = Record<string, ChecklistMark>;
export type WakeState = "notified" | "queued";
export type TaskStatus =
  | "pending"
  | "generating"
  | "completed"
  | "failed"
  | "cancelled";
export type MediaType = "image" | "video";
export type DurationTier = "short" | "medium" | "long";
export type GenMode = "chat" | "image" | "video";

/**
 * 画布节点。30 个持久化字段（= Snapshot 形状）+ 3 个运行时派生的 URL。
 * URL 三兄弟不入快照、不入库，由数据层按媒体目录现算。
 */
export interface CanvasNode {
  id: string;
  kind: NodeKind;
  title: string;
  body: string;
  status: NodeStatus | null;
  x: number;
  y: number;
  w: number;
  h: number;
  z: number;
  presetKey: string | null;
  imageBlobKey: string | null;
  thumbBlobKey: string | null;
  origFilename: string | null;
  mime: string | null;
  naturalW: number | null;
  naturalH: number | null;
  groupId: string | null;
  stackId: string | null;
  stackOrder: number;
  locked: boolean;
  pinColor: string | null;
  taskId: string | null;
  prompt: string | null;
  ratio: string | null;
  refNodeIds: string[];
  checklist: Checklist | null;
  durationSec: number | null;
  posterBlobKey: string | null;
  generatedAt: number | null;
  // --- 运行时派生（不入库、不入快照）---
  thumbUrl: string | null;
  originalUrl: string | null;
  posterUrl: string | null;
}

export interface CanvasEdge {
  id: string;
  fromId: string;
  toId: string;
  label: EdgeLabel;
}

export interface CanvasGroup {
  id: string;
  title: string;
  color: string;
  x: number;
  y: number;
  w: number;
  h: number;
  items: string[];
}

export interface Board {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  groups: CanvasGroup[];
}

/** 快照节点：CanvasNode 去掉三个运行时 URL（见 App.tsx snapshotOf）。 */
export type SnapshotNode = Omit<
  CanvasNode,
  "thumbUrl" | "originalUrl" | "posterUrl"
>;

export interface Snapshot {
  nodes: SnapshotNode[];
  edges: CanvasEdge[];
  groups: CanvasGroup[];
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  body: string;
  createdAt: number;
  refNodeIds: string[];
  resultNodeIds: string[];
  taskId: string | null;
}

export interface GenTask {
  id: string;
  taskNodeId: string | null;
  status: TaskStatus;
  wakeState: WakeState;
  mediaType: MediaType;
  ratio: string;
  durationTier: DurationTier | null;
  count: number;
  refNodeIds: string[];
  resultNodeIds: string[];
  error: string | null;
}

export interface Conversation {
  messages: ChatMessage[];
  tasks: GenTask[];
}

// --- 各方法入参（形状取自 App.tsx / ChatDrawer.tsx 调用点）------------------

export interface UpdateNodeArgs {
  id: string;
  title?: string;
  body?: string;
  status?: NodeStatus;
  locked?: boolean;
  pinColor?: string | null;
  checklist?: Checklist | null;
}

export interface GeometryItem {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  z?: number;
}

export interface CreateTextNodeArgs {
  title: string;
  body: string;
  x: number;
  y: number;
  w: number;
  h: number;
  connectFromIds: string[];
}

/** App.tsx:2222 —— 上传图片节点，字节经 base64 交给数据层落媒体。 */
export interface CreateImageNodeArgs {
  title: string;
  filename: string;
  mime: string;
  naturalW: number;
  naturalH: number;
  x: number;
  y: number;
  w: number;
  h: number;
  originalBase64: string;
  thumbBase64?: string;
  thumbMime?: string;
  connectFromIds: string[];
}

/** App.tsx:2185 —— 上传视频节点，附带海报帧。 */
export interface CreateVideoNodeArgs {
  title: string;
  filename: string;
  mime: string;
  naturalW: number;
  naturalH: number;
  durationSec?: number;
  x: number;
  y: number;
  w: number;
  h: number;
  originalBase64: string;
  posterBase64?: string;
  posterMime?: string;
  connectFromIds: string[];
}

/** App.tsx:3389 */
export interface CreateGroupArgs {
  title: string;
  nodeIds: string[];
  x: number;
  y: number;
  w: number;
  h: number;
  color: string;
}

/** App.tsx:3400 */
export interface UpdateGroupArgs {
  id: string;
  title?: string;
  color?: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
}

/** App.tsx:2102 / LayoutResult（第 879-881 行） */
export interface ApplyLayoutArgs {
  nodeUpdates: {
    id: string;
    x: number;
    y: number;
    w: number;
    h: number;
    groupId: string | null;
  }[];
  groupUpserts: {
    id: string;
    title: string;
    x: number;
    y: number;
    w: number;
    h: number;
    color: string;
  }[];
  groupDeletes: string[];
}

/** App.tsx:2050 / 2084 */
export interface UpdateStackArgs {
  assignments: {
    id: string;
    stackId: string | null;
    stackOrder: number;
    x: number;
    y: number;
  }[];
}

/** ChatDrawer.tsx:173 */
export interface SendMessageArgs {
  body: string;
  refNodeIds: string[];
  mode: GenMode;
  ratio: string;
  count: number;
  durationTier: DurationTier;
  wake: boolean;
}

export interface SendMessageResult {
  taskNodeId: string | null;
  wakeState: WakeState;
}

export interface StarCanvasApi {
  getBoard(args: Record<string, never>): Promise<Board>;
  getConversation(args: Record<string, never>): Promise<Conversation>;
  updateNode(args: UpdateNodeArgs): Promise<{ ok: true }>;
  updateGeometry(args: { items: GeometryItem[] }): Promise<{ ok: true }>;
  deleteNodes(args: { ids: string[] }): Promise<{ ok: true }>;
  duplicateNodes(args: {
    ids: string[];
    dx: number;
    dy: number;
  }): Promise<{ ids: string[] }>;
  createEdge(args: {
    fromId: string;
    toId: string;
    label: EdgeLabel;
  }): Promise<{ id: string; created: boolean }>;
  updateEdge(args: { id: string; label: EdgeLabel }): Promise<{ ok: true }>;
  deleteEdge(args: { id: string }): Promise<{ ok: true }>;
  createTextNode(args: CreateTextNodeArgs): Promise<{ id: string }>;
  createImageNode(args: CreateImageNodeArgs): Promise<{ id: string }>;
  createVideoNode(args: CreateVideoNodeArgs): Promise<{ id: string }>;
  createGroup(args: CreateGroupArgs): Promise<{ id: string }>;
  updateGroup(args: UpdateGroupArgs): Promise<{ ok: true }>;
  deleteGroup(args: { id: string }): Promise<{ ok: true }>;
  applyLayout(args: ApplyLayoutArgs): Promise<{ ok: true }>;
  updateStack(args: UpdateStackArgs): Promise<{ ok: true }>;
  restoreBoard(args: Snapshot): Promise<{ ok: true }>;
  seedPreset(args: Record<string, never>): Promise<{ ok: true }>;
  sendMessage(args: SendMessageArgs): Promise<SendMessageResult>;
  cancelTask(args: { taskId: string }): Promise<{ ok: true }>;
  retryTask(args: { taskId: string; wake: boolean }): Promise<{
    wakeState: WakeState;
  }>;
}

/**
 * 空间版由 SDK 的 createActionClient 推导；这里给等价定义，
 * 组件里的 `ApiResponse<typeof api, "getBoard">` 用法原样可用。
 */
export type ApiResponse<T, K extends keyof T> = T[K] extends (
  ...args: never[]
) => infer R
  ? Awaited<R>
  : never;

// --- Tauri invoke 实现 ------------------------------------------------------
//
// 保持方法名/入参/返回形状与空间版一致，App.tsx 一行不用改。
// 单板模式：前端不传 boardId，首次调用时 ensure_default_board 兜底。

let cachedBoardId: string | null = null;
let cachedDataDir: string | null = null;

async function boardId(): Promise<string> {
  if (cachedBoardId) return cachedBoardId;
  const board = await invoke<{ id: string }>("ensure_default_board");
  cachedBoardId = board.id;
  return cachedBoardId;
}

async function dataDir(): Promise<string> {
  if (cachedDataDir) return cachedDataDir;
  const stats = await invoke<{ dataDir: string }>("data_stats");
  cachedDataDir = stats.dataDir.replace(/\\/g, "/");
  return cachedDataDir;
}

/** blob_key → 可直接给 <img src> 的本地文件 URL（走 Tauri asset 协议）。 */
function blobUrl(dir: string, key: string | null | undefined): string | null {
  if (!key) return null;
  return convertFileSrc(`${dir}/media/${key}`);
}

/**
 * 空画布按钮不带文件参数。这里补一次系统文件框，不改 App.tsx 的 JSX。
 * 取消时返回 null，调用方必须当成失败，不能当成「已经摆好」。
 */
function pickCharacterSheetZip(): Promise<string | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".zip,application/zip";
    input.multiple = false;
    let settled = false;
    // click() 同一轮里的 focus 不算对话框关掉。下一拍之后的 focus 才是。
    let dialogArmed = false;
    const armTimer = window.setTimeout(() => {
      dialogArmed = true;
    }, 0);

    const finish = (file: File | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(armTimer);
      window.removeEventListener("focus", onFocus);
      input.remove();
      if (!file) {
        resolve(null);
        return;
      }
      void file.arrayBuffer().then(
        (buffer) => resolve(bytesToBase64(new Uint8Array(buffer))),
        () => resolve(null),
      );
    };

    // WebView2 取消文件框时不一定派发 cancel。对话框关掉后窗口会重新得到焦点，
    // 稍等一会儿让 change 先到；到了点还没有文件，就当作取消。
    const onFocus = () => {
      if (!dialogArmed) return;
      window.setTimeout(() => {
        if (settled) return;
        finish(input.files?.[0] ?? null);
      }, 400);
    };

    input.addEventListener("change", () => finish(input.files?.[0] ?? null));
    input.addEventListener("cancel", () => finish(null));
    window.addEventListener("focus", onFocus);
    document.body.appendChild(input);
    input.click();
  });
}

/** 把已导入设定集的本地 URL 填回 PRESET_ASSETS，供 nodeThumbUrl / 看大图读取。 */
function hydratePresetAssets(nodes: CanvasNode[]): void {
  const urls: Record<string, { thumbUrl?: string; originalUrl?: string }> = {};
  for (const node of nodes) {
    if (!node.presetKey) continue;
    const thumbUrl = node.thumbUrl ?? undefined;
    const originalUrl = node.originalUrl ?? undefined;
    if (!thumbUrl && !originalUrl) continue;
    urls[node.presetKey] = { thumbUrl, originalUrl };
  }
  if (Object.keys(urls).length > 0) setPresetAssetUrls(urls);
}

/** Rust 返回的节点补上三个运行时 URL 字段（不入库、不入快照）。 */
function decorateNode(raw: Record<string, unknown>, dir: string): CanvasNode {
  const node = raw as unknown as CanvasNode;
  return {
    ...node,
    thumbUrl: blobUrl(dir, node.thumbBlobKey),
    originalUrl: blobUrl(dir, node.imageBlobKey),
    posterUrl: blobUrl(dir, node.posterBlobKey),
  };
}

function createTauriApi(): StarCanvasApi {
  return {
    async getBoard() {
      const id = await boardId();
      const dir = await dataDir();
      const data = await invoke<Board & { board?: unknown }>("get_board_data", {
        boardId: id,
      });
      const nodes = (data.nodes ?? []).map((n) =>
        decorateNode(n as unknown as Record<string, unknown>, dir),
      );
      // 带 presetKey 的节点，画面读的是 PRESET_ASSETS 而不是节点自己的 URL
      // （App.tsx nodeThumbUrl）。导入落盘之后、以及下次打开，都从媒体目录回填。
      hydratePresetAssets(nodes);
      return {
        nodes,
        edges: data.edges ?? [],
        groups: data.groups ?? [],
      };
    },

    async getConversation() {
      const id = await boardId();
      return invoke<Conversation>("get_conversation", { boardId: id });
    },

    async updateNode(args: UpdateNodeArgs) {
      const { id, ...patch } = args;
      await invoke("update_node", { boardId: await boardId(), id, patch });
      return { ok: true as const };
    },

    async updateGeometry(args: { items: GeometryItem[] }) {
      await invoke("update_geometry", { boardId: await boardId(), items: args.items });
      return { ok: true as const };
    },

    async deleteNodes(args: { ids: string[] }) {
      await invoke("delete_nodes", { boardId: await boardId(), ids: args.ids });
      return { ok: true as const };
    },

    async duplicateNodes(args: { ids: string[]; dx: number; dy: number }) {
      const ids = await invoke<string[]>("duplicate_nodes", {
        boardId: await boardId(),
        ids: args.ids,
        dx: args.dx,
        dy: args.dy,
      });
      return { ids };
    },

    async createEdge(args: { fromId: string; toId: string; label: EdgeLabel }) {
      return invoke<{ id: string; created: boolean }>("create_edge", {
        boardId: await boardId(),
        fromId: args.fromId,
        toId: args.toId,
        label: args.label,
      });
    },

    async updateEdge(args: { id: string; label: EdgeLabel }) {
      await invoke("update_edge", { id: args.id, label: args.label });
      return { ok: true as const };
    },

    async deleteEdge(args: { id: string }) {
      await invoke("delete_edge", { id: args.id });
      return { ok: true as const };
    },

    async createTextNode(args: CreateTextNodeArgs) {
      const id = await invoke<string>("create_text_node", {
        boardId: await boardId(),
        title: args.title,
        body: args.body,
        x: args.x,
        y: args.y,
        w: args.w,
        h: args.h,
        connectFromIds: args.connectFromIds,
      });
      return { id };
    },

    async createImageNode(args: CreateImageNodeArgs) {
      const id = await invoke<string>("create_image_node", {
        boardId: await boardId(),
        title: args.title,
        filename: args.filename,
        mime: args.mime,
        naturalW: args.naturalW,
        naturalH: args.naturalH,
        x: args.x,
        y: args.y,
        w: args.w,
        h: args.h,
        originalBase64: args.originalBase64,
        thumbBase64: args.thumbBase64,
        connectFromIds: args.connectFromIds,
      });
      return { id };
    },

    async createVideoNode(args: CreateVideoNodeArgs) {
      const id = await invoke<string>("create_video_node", {
        boardId: await boardId(),
        title: args.title,
        filename: args.filename,
        mime: args.mime,
        naturalW: args.naturalW,
        naturalH: args.naturalH,
        durationSec: args.durationSec,
        x: args.x,
        y: args.y,
        w: args.w,
        h: args.h,
        originalBase64: args.originalBase64,
        posterBase64: args.posterBase64,
        posterMime: args.posterMime,
        connectFromIds: args.connectFromIds,
      });
      return { id };
    },

    async createGroup(args: CreateGroupArgs) {
      const id = await invoke<string>("create_group", {
        boardId: await boardId(),
        title: args.title,
        color: args.color,
        x: args.x,
        y: args.y,
        w: args.w,
        h: args.h,
        nodeIds: args.nodeIds,
      });
      return { id };
    },

    async updateGroup(args: UpdateGroupArgs) {
      const { id, ...patch } = args;
      await invoke("update_group", { boardId: await boardId(), id, patch });
      return { ok: true as const };
    },

    async deleteGroup(args: { id: string }) {
      await invoke("delete_group", { boardId: await boardId(), id: args.id });
      return { ok: true as const };
    },

    async applyLayout(args: ApplyLayoutArgs) {
      await invoke("apply_layout", { boardId: await boardId(), args });
      return { ok: true as const };
    },

    async updateStack(args: UpdateStackArgs) {
      await invoke("update_stack", { boardId: await boardId(), args });
      return { ok: true as const };
    },

    async restoreBoard(snapshot: Snapshot) {
      await invoke("restore_board", { boardId: await boardId(), snapshot });
      return { ok: true as const };
    },

    async seedPreset() {
      // 空画布上的「恢复预置设定集」会进到这里。用系统文件框选 zip，
      // 不改 App.tsx 的按钮。取消或压缩包不合法都抛错，不假装已经摆好。
      const zipBase64 = await pickCharacterSheetZip();
      if (!zipBase64) {
        throw new Error("没有选择设定集压缩包");
      }
      try {
        await invoke("seed_preset", { boardId: await boardId(), zipBase64 });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(message);
      }
      return { ok: true as const };
    },

    async sendMessage(args: SendMessageArgs) {
      return invoke<SendMessageResult>("send_message", {
        boardId: await boardId(),
        body: args.body,
        refNodeIds: args.refNodeIds,
        mode: args.mode,
        ratio: args.ratio,
        count: args.count,
        durationTier: args.durationTier,
        wake: args.wake,
      });
    },

    async cancelTask(args: { taskId: string }) {
      await invoke("cancel_task", { taskId: args.taskId });
      return { ok: true as const };
    },

    async retryTask(args: { taskId: string; wake: boolean }) {
      return invoke<{ wakeState: WakeState }>("retry_task", { taskId: args.taskId });
    },
  };
}

export const api: StarCanvasApi = createTauriApi();

/** 调试用：清掉缓存的 boardId（换板/重置时调用）。 */
export function resetApiCache(): void {
  cachedBoardId = null;
  cachedDataDir = null;
}
