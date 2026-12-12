// star-canvas · P000 阶段的本地 mock 数据层
//
// 目的只有一个：把空间版 UI 原样跑起来做同款对照。
// 它不是最终数据层 —— P002 会用 Rust SQLite（六表）替换 createMockApi()，
// 本文件届时整体删除。这里刻意不做任何"假装成功"的事：
// 生成任务没有接任何模型，sendMessage 只会把任务挂成 pending 并落任务节点，
// 不会自动变成 completed —— 状态必须真实，这是 HANDOFF 红线。
import type {
  ApplyLayoutArgs,
  Board,
  CanvasEdge,
  CanvasGroup,
  CanvasNode,
  Checklist,
  ChatMessage,
  Conversation,
  CreateGroupArgs,
  CreateImageNodeArgs,
  CreateTextNodeArgs,
  CreateVideoNodeArgs,
  EdgeLabel,
  GenTask,
  GeometryItem,
  SendMessageArgs,
  SendMessageResult,
  Snapshot,
  StarCanvasApi,
  UpdateGroupArgs,
  UpdateNodeArgs,
  UpdateStackArgs,
} from "../api";
import { PRESET_ASSETS } from "../presets";

// v3：补上「锁定清单 → S1」的锁定连线（12 条连线口径），旧缓存作废。
const DB_KEY = "star-canvas-mock-db-v3";

interface MockDb {
  version: 1;
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  groups: CanvasGroup[];
  messages: ChatMessage[];
  tasks: GenTask[];
}

// --- 工具 -------------------------------------------------------------------

const uid = (): string =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `id-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;

/** base64 → data URL。P000 没有媒体目录，只能这样让上传的图看得见。 */
function dataUrl(base64: string | null | undefined, mime: string | null | undefined): string | null {
  if (!base64) return null;
  return `data:${mime || "application/octet-stream"};base64,${base64}`;
}

/** 新节点：把 30 个持久化字段一次给全，缺省值集中在这里。 */
function newNode(patch: Partial<CanvasNode> & Pick<CanvasNode, "id" | "kind" | "title">): CanvasNode {
  return {
    body: "",
    status: null,
    x: 0,
    y: 0,
    w: 320,
    h: 260,
    z: 0,
    presetKey: null,
    imageBlobKey: null,
    thumbBlobKey: null,
    origFilename: null,
    mime: null,
    naturalW: null,
    naturalH: null,
    groupId: null,
    stackId: null,
    stackOrder: 0,
    locked: false,
    pinColor: null,
    taskId: null,
    prompt: null,
    ratio: null,
    refNodeIds: [],
    checklist: null,
    durationSec: null,
    posterBlobKey: null,
    generatedAt: null,
    thumbUrl: null,
    originalUrl: null,
    posterUrl: null,
    ...patch,
  };
}

/** 快照节点 → 新节点（duplicate / restore 共用）。 */
function cloneNode(n: CanvasNode): CanvasNode {
  return { ...n, checklist: n.checklist ? { ...n.checklist } : null, refNodeIds: [...n.refNodeIds] };
}

// --- 预设模板板 -------------------------------------------------------------
//
// 14 节点 = S1–S12（12 张图）+ 锁定清单 + 提示词骨架。
// 布局按《方案.md》预置内容：S1 半身主图为唯一外形基准，在左；
// S2–S12 打组摆放在右；S1 → 各图连血缘（标签「参考」）。
// 节点宽度统一 260，高度按素材原始比例算（标题条 TITLE_STRIP=34），
// 这样不同的素材比例（S12 是 1910×363 的眼睛条）在画布上是真实比例。
// 注意：坐标是 P000 的合理值，P005 按《空间版原型规格》精修。
const TITLE_STRIP = 34;
const NODE_W = 260;

interface PresetNodeSpec {
  key: string;
  presetKey: string;
  title: string;
  naturalW: number;
  naturalH: number;
  status: CanvasNode["status"];
  col: number;
}

const PRESET_SPECS: PresetNodeSpec[] = [
  { key: "s1", presetKey: "s1", title: "S1 半身主图 · 基准", naturalW: 1024, naturalH: 1024, status: "baseline", col: 0 },
  { key: "s2", presetKey: "s2", title: "S2 全身", naturalW: 1151, naturalH: 2049, status: "candidate", col: 1 },
  { key: "s3", presetKey: "s3", title: "S3 三视图", naturalW: 2049, naturalH: 1151, status: "candidate", col: 1 },
  { key: "s4", presetKey: "s4", title: "S4 表情", naturalW: 1881, naturalH: 1254, status: "candidate", col: 1 },
  { key: "s5", presetKey: "s5", title: "S5 冬日", naturalW: 1152, naturalH: 1728, status: "candidate", col: 2 },
  { key: "s6", presetKey: "s6", title: "S6 室内", naturalW: 1152, naturalH: 1728, status: "candidate", col: 2 },
  { key: "s7", presetKey: "s7", title: "S7 室内半身", naturalW: 1152, naturalH: 1728, status: "candidate", col: 3 },
  { key: "s8", presetKey: "s8", title: "S8 猫耳哥特", naturalW: 1152, naturalH: 1728, status: "candidate", col: 3 },
  { key: "s9", presetKey: "s9", title: "S9 哥特跪姿", naturalW: 1152, naturalH: 1728, status: "candidate", col: 4 },
  { key: "s10", presetKey: "s10", title: "S10 服装拆解", naturalW: 1773, naturalH: 1330, status: "candidate", col: 4 },
  { key: "s11", presetKey: "s11", title: "S11 配饰拆解", naturalW: 1773, naturalH: 1330, status: "candidate", col: 4 },
  { key: "s12", presetKey: "s12", title: "S12 眼部拆解", naturalW: 1910, naturalH: 363, status: "candidate", col: 4 },
];

const CHECKLIST_ITEMS = [
  "银白渐变紫发",
  "紫罗兰星芒瞳",
  "M 只在四处",
  "腰封无字",
  "面部无痣",
  "八芒星胸针",
  "右腕星光手链",
  "约7.5头身",
] as const;

const CHECKLIST_BODY = CHECKLIST_ITEMS.map((item) => `☐ ${item}`).join("\n");
// 「S1–S12 设定集 · v1.3.1」文本节点的正文：参考关系说明。
// 用户定版口径（2026-12-11）：14 节点里的第二个文本节点是它，**不是提示词骨架**；
// 且 labelItem 在实际画布里真实存在，P005 模板导入必须生成，不能当可选省略。
const PRESET_LABEL_BODY = [
  "S1 半身主图是唯一外形基准。",
  "S2 全身 · S3 三视图 · S4 表情 —— 参考 S1。",
  "S5–S9 服装差分 —— 参考 S1 的脸与 S2 的比例。",
  "S10–S12 局部拆解 —— 参考 S1 的发饰、服饰与眼部。",
].join("\n");

// 与 App.tsx 的 PRESET_GROUPS **逐字对齐**（源码 885-889 行）。
// 空间版「整理画布」经由 computeArrange（1035 行）把 S2–S12 收进这三个组，
// 中间这一列的分组名与配色是写死的。我第一版凭印象打了一个「S1–S12 设定集」
// 大组，属于没通读源码的自作主张 —— P005 会因此排错。
const PRESET_GROUPS: { title: string; color: string; keys: string[] }[] = [
  { title: "核心设定 S2–S4", color: "#9b8cf2", keys: ["s2", "s3", "s4"] },
  { title: "服装差分 S5–S9", color: "#7fb3e8", keys: ["s5", "s6", "s7", "s8", "s9"] },
  { title: "局部拆解 S10–S12", color: "#8fd0a8", keys: ["s10", "s11", "s12"] },
];

// 与 App.tsx 同名常量一致：packGroup 的内边距、组标题条高、项间距。
const GROUP_PAD = 30;
const GROUP_TITLE_H = 48;
const GROUP_GAP = 36;

function buildPresetBoard(): MockDb {
  const nodes: CanvasNode[] = [];
  const edges: CanvasEdge[] = [];
  const groups: CanvasGroup[] = [];
  let z = 1;

  const byKey = new Map<string, CanvasNode>();
  for (const spec of PRESET_SPECS) {
    const w = NODE_W;
    const mediaH = Math.round((w * spec.naturalH) / spec.naturalW);
    const h = mediaH + TITLE_STRIP;
    const asset = PRESET_ASSETS[spec.presetKey];
    const node = newNode({
      id: uid(),
      kind: "image",
      title: spec.title,
      status: spec.status,
      x: 0,
      y: 0,
      w,
      h,
      z: z++,
      presetKey: spec.presetKey,
      origFilename: asset?.filename ?? null,
      mime: "image/png",
      naturalW: spec.naturalW,
      naturalH: spec.naturalH,
      // 素材未导入时是空字符串，节点走无图状态，不塞占位图。
      thumbUrl: asset?.thumbUrl ? asset.thumbUrl : null,
      originalUrl: asset?.originalUrl ? asset.originalUrl : null,
    });
    byKey.set(spec.presetKey, node);
    nodes.push(node);
  }

  // ---- 左列「基准与锁定」组 ----
  // 对齐 computeArrange(1026-1066)：baseItems = [设定集标签, 锁定清单, S1]，
  // 组名「基准与锁定」、色 #f2c572，组内纵向堆叠（每张 340 宽，一行放不下第二张）。
  // 用户定版：labelItem 在实际画布中真实存在，不是可选省略。
  const s1 = byKey.get("s1") as CanvasNode;
  const labelNode = newNode({
    id: uid(),
    kind: "text",
    title: "S1–S12 设定集 · v1.3.1",
    body: PRESET_LABEL_BODY,
    x: 0,
    y: 0,
    w: 340,
    h: 150,
    z: z++,
  });
  const checklistNode = newNode({
    id: uid(),
    kind: "text",
    title: "锁定清单 · 兰未晞",
    body: CHECKLIST_BODY,
    x: 0,
    y: 0,
    w: 340,
    h: 300,
    z: z++,
  });
  nodes.push(labelNode, checklistNode);

  const baseItems = [labelNode, checklistNode, s1];
  let baseY = GROUP_TITLE_H;
  let baseWidest = 0;
  for (const item of baseItems) {
    item.x = GROUP_PAD;
    item.y = baseY;
    baseY += item.h + GROUP_GAP;
    baseWidest = Math.max(baseWidest, item.w);
  }
  const baseFrameW = baseWidest + GROUP_PAD * 2;
  const baseFrameH = baseY - GROUP_GAP + GROUP_PAD;
  const baseGroup: CanvasGroup = {
    id: uid(),
    title: "基准与锁定",
    color: "#f2c572",
    x: 0,
    y: 0,
    w: baseFrameW,
    h: baseFrameH,
    items: baseItems.map((n) => n.id),
  };
  for (const item of baseItems) item.groupId = baseGroup.id;
  groups.push(baseGroup);

  // ---- 中列：三个预设组纵向堆叠，组内横向换行 ----
  // 规则逐条对齐 App.tsx computeArrange（1069-1086 行）：
  //   middleX = basePack.w + 300；middleY += pack.h + 90；组内 packGroup(items, 1720)。
  const MIDDLE_MAX_ROW = 1720;
  const MIDDLE_GAP = 90;
  const middleX = baseFrameW + 300;
  let middleY = 0;
  let middleW = 0;
  for (const def of PRESET_GROUPS) {
    const members = def.keys
      .map((key) => byKey.get(key))
      .filter((n): n is CanvasNode => n !== undefined);
    // packGroup 的等价实现（源码 893-921 行）：rowX 累加，超过 maxRowW 换行。
    const pos = new Map<string, { x: number; y: number }>();
    let rowX = 0;
    let rowY = 0;
    let rowH = 0;
    let contentW = 0;
    for (const member of members) {
      if (rowX > 0 && rowX + member.w > MIDDLE_MAX_ROW) {
        rowY += rowH + GROUP_GAP;
        rowX = 0;
        rowH = 0;
      }
      pos.set(member.id, { x: GROUP_PAD + rowX, y: GROUP_TITLE_H + rowY });
      rowX += member.w + GROUP_GAP;
      rowH = Math.max(rowH, member.h);
      contentW = Math.max(contentW, rowX - GROUP_GAP);
    }
    const frameW = contentW + GROUP_PAD * 2;
    const frameH = GROUP_TITLE_H + rowY + rowH + GROUP_PAD;
    for (const member of members) {
      const p = pos.get(member.id);
      if (!p) continue;
      member.x = middleX + p.x;
      member.y = middleY + p.y;
    }
    const group: CanvasGroup = {
      id: uid(),
      title: def.title,
      color: def.color,
      x: middleX,
      y: middleY,
      w: frameW,
      h: frameH,
      items: members.map((m) => m.id),
    };
    for (const member of members) member.groupId = group.id;
    groups.push(group);
    middleY += frameH + MIDDLE_GAP;
    middleW = Math.max(middleW, frameW);
  }

  // ---- 右列「生成结果」空组 ----
  // computeArrange(1089-1101)：restItems 为空时 packGroup 返回 780×540（源码 899）。
  // 空组框会在画布上显示「新图从基准节点往右长,落在这里」的引导文案（NodeView 外，3579-3604）。
  const resultsX = middleX + middleW + 300;
  groups.push({
    id: uid(),
    title: "生成结果",
    color: "#e79ec4",
    x: resultsX,
    y: 0,
    w: 780,
    h: 540,
    items: [],
  });

  // S1（基准）→ 其余 11 张，血缘「参考」；再加锁定清单 → S1 一条「锁定」。
  // 合计 12 条连线（用户定版口径）。
  for (const spec of PRESET_SPECS) {
    if (spec.presetKey === "s1") continue;
    const target = byKey.get(spec.presetKey);
    if (target) edges.push({ id: uid(), fromId: s1.id, toId: target.id, label: "参考" });
  }
  edges.push({ id: uid(), fromId: checklistNode.id, toId: s1.id, label: "锁定" });

  return { version: 1, nodes, edges, groups, messages: [], tasks: [] };
}

// --- 持久化 -----------------------------------------------------------------
//
// localStorage 有 5MB 天花板，上传大图会超。超了就不持久化（保留内存状态），
// 不静默丢数据也不假装成功 —— 刷新后回到上次成功保存的内容。

function load(): MockDb | null {
  try {
    const raw = localStorage.getItem(DB_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as MockDb;
    if (parsed?.version !== 1 || !Array.isArray(parsed.nodes)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function save(db: MockDb): void {
  try {
    localStorage.setItem(DB_KEY, JSON.stringify(db));
  } catch {
    // 配额超了：内存里还在，只是这次不落盘。
  }
}

let db: MockDb = load() ?? buildPresetBoard();
save(db);

/** 数据层内部统一入口：读一次快照，改完保存并返回。 */
function mutate<T>(fn: (d: MockDb) => T): T {
  const result = fn(db);
  save(db);
  return result;
}

const nextZ = (): number => Math.max(0, ...db.nodes.map((n) => n.z)) + 1;

// --- mock API 实现 ----------------------------------------------------------

export function createMockApi(): StarCanvasApi {
  return {
    // P015-③：mock 环境没有 DeepSeek，直接返回原文
    async enhancePrompt(brief: string) {
      return brief;
    },
    async listBoards() {
      return [];
    },
    async ensureDefaultBoard() {
      return {
        id: "mock-board",
        title: "兰未晞 · 设定与星空裙",
        createdAt: 0,
        updatedAt: 0,
        archived: false,
      };
    },
    async createBoard(args) {
      return {
        id: uid(),
        title: args.title.trim(),
        createdAt: Date.now(),
        updatedAt: Date.now(),
        archived: false,
      };
    },
    async renameBoard() {
      return { ok: true as const };
    },
    async deleteBoard() {
      return { ok: true as const };
    },
    async pickPresetZip() {
      return null;
    },
    async getBoard(): Promise<Board> {
      return {
        nodes: db.nodes.map(cloneNode),
        edges: db.edges.map((e) => ({ ...e })),
        groups: db.groups.map((g) => ({ ...g, items: [...g.items] })),
      };
    },

    async getConversation(): Promise<Conversation> {
      return {
        messages: db.messages.map((m) => ({
          ...m,
          refNodeIds: [...m.refNodeIds],
          resultNodeIds: [...m.resultNodeIds],
        })),
        tasks: db.tasks.map((t) => ({
          ...t,
          refNodeIds: [...t.refNodeIds],
          resultNodeIds: [...t.resultNodeIds],
        })),
      };
    },

    async updateNode(args: UpdateNodeArgs) {
      mutate((d) => {
        const node = d.nodes.find((n) => n.id === args.id);
        if (!node) throw new Error("节点不存在（可能已被删除）");
        if (args.title !== undefined) node.title = args.title;
        if (args.body !== undefined) node.body = args.body;
        if (args.status !== undefined) node.status = args.status;
        if (args.locked !== undefined) node.locked = args.locked;
        if (args.pinColor !== undefined) node.pinColor = args.pinColor;
        if (args.checklist !== undefined) node.checklist = args.checklist;
      });
      return { ok: true as const };
    },

    async updateGeometry(args: { items: GeometryItem[] }) {
      mutate((d) => {
        for (const item of args.items) {
          const node = d.nodes.find((n) => n.id === item.id);
          if (!node) continue;
          node.x = item.x;
          node.y = item.y;
          node.w = item.w;
          node.h = item.h;
          if (item.z !== undefined) node.z = item.z;
        }
      });
      return { ok: true as const };
    },

    async deleteNodes(args: { ids: string[] }) {
      const ids = new Set(args.ids);
      mutate((d) => {
        d.nodes = d.nodes.filter((n) => !ids.has(n.id));
        // 连线、归属一并清掉，不留悬空引用。
        d.edges = d.edges.filter((e) => !ids.has(e.fromId) && !ids.has(e.toId));
        for (const g of d.groups) g.items = g.items.filter((id) => !ids.has(id));
        d.groups = d.groups.filter((g) => g.items.length > 0);
      });
      return { ok: true as const };
    },

    async duplicateNodes(args: { ids: string[]; dx: number; dy: number }) {
      const newIds: string[] = [];
      mutate((d) => {
        const idMap = new Map<string, string>();
        for (const id of args.ids) {
          const src = d.nodes.find((n) => n.id === id);
          if (!src) continue;
          const copy = cloneNode(src);
          copy.id = uid();
          copy.x = src.x + args.dx;
          copy.y = src.y + args.dy;
          copy.z = nextZ();
          copy.title = src.title;
          idMap.set(id, copy.id);
          d.nodes.push(copy);
          newIds.push(copy.id);
        }
        // 复制出来的节点之间保留原连线关系。
        const extraEdges: CanvasEdge[] = [];
        for (const e of d.edges) {
          const from = idMap.get(e.fromId);
          const to = idMap.get(e.toId);
          if (from && to) extraEdges.push({ id: uid(), fromId: from, toId: to, label: e.label });
        }
        d.edges.push(...extraEdges);
      });
      return { ids: newIds };
    },

    async createEdge(args: { fromId: string; toId: string; label: EdgeLabel }) {
      const exists = db.edges.find(
        (e) => e.fromId === args.fromId && e.toId === args.toId,
      );
      if (exists) return { id: exists.id, created: false };
      const edge: CanvasEdge = { id: uid(), fromId: args.fromId, toId: args.toId, label: args.label };
      mutate((d) => {
        d.edges.push(edge);
      });
      return { id: edge.id, created: true };
    },

    async updateEdge(args: { id: string; label: EdgeLabel }) {
      mutate((d) => {
        const edge = d.edges.find((e) => e.id === args.id);
        if (!edge) throw new Error("连线不存在");
        edge.label = args.label;
      });
      return { ok: true as const };
    },

    async deleteEdge(args: { id: string }) {
      mutate((d) => {
        d.edges = d.edges.filter((e) => e.id !== args.id);
      });
      return { ok: true as const };
    },

    async createTextNode(args: CreateTextNodeArgs) {
      const node = newNode({
        id: uid(),
        kind: "text",
        title: args.title,
        body: args.body,
        x: args.x,
        y: args.y,
        w: args.w,
        h: args.h,
        z: nextZ(),
      });
      mutate((d) => {
        d.nodes.push(node);
        for (const fromId of args.connectFromIds) {
          d.edges.push({ id: uid(), fromId, toId: node.id, label: "参考" });
        }
      });
      return { id: node.id };
    },

    async createImageNode(args: CreateImageNodeArgs) {
      const node = newNode({
        id: uid(),
        kind: "image",
        title: args.title,
        x: args.x,
        y: args.y,
        w: args.w,
        h: args.h,
        z: nextZ(),
        origFilename: args.filename,
        mime: args.mime,
        naturalW: args.naturalW,
        naturalH: args.naturalH,
        thumbUrl: dataUrl(args.thumbBase64, args.thumbMime ?? args.mime),
        originalUrl: dataUrl(args.originalBase64, args.mime),
      });
      mutate((d) => {
        d.nodes.push(node);
        for (const fromId of args.connectFromIds) {
          d.edges.push({ id: uid(), fromId, toId: node.id, label: "参考" });
        }
      });
      return { id: node.id };
    },

    async createVideoNode(args: CreateVideoNodeArgs) {
      const node = newNode({
        id: uid(),
        kind: "video",
        title: args.title,
        x: args.x,
        y: args.y,
        w: args.w,
        h: args.h,
        z: nextZ(),
        origFilename: args.filename,
        mime: args.mime,
        naturalW: args.naturalW,
        naturalH: args.naturalH,
        durationSec: args.durationSec ?? null,
        originalUrl: dataUrl(args.originalBase64, args.mime),
        posterUrl: dataUrl(args.posterBase64, args.posterMime),
        thumbUrl: dataUrl(args.posterBase64, args.posterMime),
      });
      mutate((d) => {
        d.nodes.push(node);
        for (const fromId of args.connectFromIds) {
          d.edges.push({ id: uid(), fromId, toId: node.id, label: "参考" });
        }
      });
      return { id: node.id };
    },

    async createGroup(args: CreateGroupArgs) {
      const group: CanvasGroup = {
        id: uid(),
        title: args.title,
        color: args.color,
        x: args.x,
        y: args.y,
        w: args.w,
        h: args.h,
        items: [...args.nodeIds],
      };
      mutate((d) => {
        d.groups.push(group);
        for (const n of d.nodes) {
          if (args.nodeIds.includes(n.id)) n.groupId = group.id;
        }
      });
      return { id: group.id };
    },

    async updateGroup(args: UpdateGroupArgs) {
      mutate((d) => {
        const group = d.groups.find((g) => g.id === args.id);
        if (!group) throw new Error("分组不存在");
        if (args.title !== undefined) group.title = args.title;
        if (args.color !== undefined) group.color = args.color;
        if (args.x !== undefined) group.x = args.x;
        if (args.y !== undefined) group.y = args.y;
        if (args.w !== undefined) group.w = args.w;
        if (args.h !== undefined) group.h = args.h;
      });
      return { ok: true as const };
    },

    async deleteGroup(args: { id: string }) {
      mutate((d) => {
        d.groups = d.groups.filter((g) => g.id !== args.id);
        // 解散分组不删节点，只解除归属（规格：节点都在）。
        for (const n of d.nodes) {
          if (n.groupId === args.id) n.groupId = null;
        }
      });
      return { ok: true as const };
    },

    async applyLayout(args: ApplyLayoutArgs) {
      mutate((d) => {
        for (const u of args.nodeUpdates) {
          const node = d.nodes.find((n) => n.id === u.id);
          if (!node) continue;
          node.x = u.x;
          node.y = u.y;
          node.w = u.w;
          node.h = u.h;
          node.groupId = u.groupId;
        }
        for (const g of args.groupUpserts) {
          const existing = d.groups.find((x) => x.id === g.id);
          if (existing) {
            existing.title = g.title;
            existing.x = g.x;
            existing.y = g.y;
            existing.w = g.w;
            existing.h = g.h;
            existing.color = g.color;
          } else {
            d.groups.push({ ...g, items: [] });
          }
        }
        const del = new Set(args.groupDeletes);
        d.groups = d.groups.filter((g) => !del.has(g.id));
        for (const n of d.nodes) {
          if (n.groupId && del.has(n.groupId)) n.groupId = null;
        }
      });
      return { ok: true as const };
    },

    async updateStack(args: UpdateStackArgs) {
      mutate((d) => {
        for (const a of args.assignments) {
          const node = d.nodes.find((n) => n.id === a.id);
          if (!node) continue;
          node.stackId = a.stackId;
          node.stackOrder = a.stackOrder;
          node.x = a.x;
          node.y = a.y;
        }
      });
      return { ok: true as const };
    },

    async restoreBoard(args: { boardId: string; snapshot: Snapshot }) {
      const snap = args.snapshot;
      mutate((d) => {
        // 快照只有 30 个持久化字段，三个 URL 得从当前节点捞回来。
        const urlById = new Map(db.nodes.map((n) => [n.id, n]));
        d.nodes = snap.nodes.map((n) => {
          const prev = urlById.get(n.id);
          return {
            ...n,
            checklist: n.checklist ? { ...n.checklist } : null,
            refNodeIds: [...n.refNodeIds],
            thumbUrl: prev?.thumbUrl ?? null,
            originalUrl: prev?.originalUrl ?? null,
            posterUrl: prev?.posterUrl ?? null,
          };
        });
        d.edges = snap.edges.map((e) => ({ ...e }));
        d.groups = snap.groups.map((g) => ({ ...g, items: [...g.items] }));
      });
      return { ok: true as const };
    },

    async seedPreset() {
      const fresh = buildPresetBoard();
      db = { ...db, ...fresh, messages: db.messages, tasks: db.tasks };
      save(db);
      return { ok: true as const };
    },

    async sendMessage(args: SendMessageArgs): Promise<SendMessageResult> {
      // 只落消息 + 任务节点，状态停在 pending。
      // 不接任何模型，绝不自己变 generating/completed（HANDOFF 红线）。
      const message: ChatMessage = {
        id: uid(),
        role: "user",
        body: args.body,
        createdAt: Date.now(),
        refNodeIds: [...args.refNodeIds],
        resultNodeIds: [],
        taskId: null,
      };

      let taskNodeId: string | null = null;
      if (args.mode !== "chat") {
        const taskNode = newNode({
          id: uid(),
          kind: "task",
          title: args.body.slice(0, 40) || (args.mode === "image" ? "生成图片" : "生成视频"),
          body: args.body,
          x: 0,
          y: 0,
          w: args.mode === "video" ? 300 : 280,
          h: args.mode === "video" ? 220 : 200,
          z: nextZ(),
          prompt: args.body,
          ratio: args.ratio,
          refNodeIds: [...args.refNodeIds],
          durationSec: args.mode === "video" ? (args.durationTier === "short" ? 5 : args.durationTier === "long" ? 15 : 10) : null,
        });
        taskNodeId = taskNode.id;

        const task: GenTask = {
          id: uid(),
          taskNodeId,
          status: "pending",
          wakeState: "queued",
          mediaType: args.mode === "video" ? "video" : "image",
          ratio: args.ratio,
          durationTier: args.mode === "video" ? args.durationTier : null,
          count: args.count,
          refNodeIds: [...args.refNodeIds],
          resultNodeIds: [],
          error: null,
        };
        message.taskId = task.id;

        mutate((d) => {
          d.nodes.push(taskNode);
          d.tasks.push(task);
          for (const fromId of args.refNodeIds) {
            d.edges.push({ id: uid(), fromId, toId: taskNode.id, label: "参考" });
          }
        });
      }

      mutate((d) => {
        d.messages.push(message);
      });

      return {
        taskNodeId,
        wakeState: "queued",
      };
    },

    async cancelTask(args: { taskId: string }) {
      mutate((d) => {
        const task = d.tasks.find((t) => t.id === args.taskId);
        if (!task) throw new Error("任务不存在");
        if (task.status === "completed") throw new Error("任务已完成,不能取消");
        task.status = "cancelled";
        task.wakeState = "queued";
      });
      return { ok: true as const };
    },

    async retryTask(args: { taskId: string; wake: boolean }) {
      mutate((d) => {
        const task = d.tasks.find((t) => t.id === args.taskId);
        if (!task) throw new Error("任务不存在");
        task.status = "pending";
        task.error = null;
        task.wakeState = args.wake ? "notified" : "queued";
      });
      // 永远 queued：P000 没有任何生成通道，不能说「已通知未晞」。
      // 界面上就是「任务已排队。回聊天说「按画布来」…」——
      // 那句同样不该兑现承诺，所以 P000 的 mock 不会让任务自己往前走。
      return { wakeState: "queued" as const };
    },

    // --- P008：mock 只保证接口形状，不做真实统计 ---------------------------
    async getSettings() {
      return { defaultChannel: "comfy", dailyBudget: 5, sidebarCollapsed: false };
    },
    async saveSettings() {
      return { ok: true as const };
    },
    async usageStats() {
      return {
        days: [],
        byProvider: [],
        totalTasks: 0,
        totalImages: 0,
        totalCost: 0,
        todayCost: 0,
        todayImages: 0,
        dailyBudget: 5,
      };
    },
    async setDeepseekKey() {
      return { ok: true as const };
    },
    async deepseekKeyConfigured() {
      return false;
    },
    async setArkKey() {
      return { ok: true as const };
    },
    async arkKeyConfigured() {
      return false;
    },
    async saveOriginalTo() {
      return { ok: true as const };
    },

    // --- P012b：mock 数据层没有资产存储，只保证接口形状 ---------------------
    // 导入直接报错而不是假装成功：资产库在浏览器 mock 里本来就不存在。
    async listAssets() {
      return [];
    },
    async importAsset() {
      throw new Error("浏览器 mock 数据层没有资产库，请用桌面版");
    },
    async renameAsset() {
      throw new Error("浏览器 mock 数据层没有资产库，请用桌面版");
    },
    async setAssetTags() {
      throw new Error("浏览器 mock 数据层没有资产库，请用桌面版");
    },
    async deleteAsset() {
      throw new Error("浏览器 mock 数据层没有资产库，请用桌面版");
    },
    async addAssetToBoard() {
      throw new Error("浏览器 mock 数据层没有资产库，请用桌面版");
    },
  };
}

/** 开发/调试用：清掉本地 mock 库，回到干净模板板。 */
export function resetMockDb(): void {
  localStorage.removeItem(DB_KEY);
  db = buildPresetBoard();
  save(db);
}
