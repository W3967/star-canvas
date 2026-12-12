// 未晞的星空画布
// 一张无限画布:图片/视频/文本/任务节点、血缘连线、分组框、堆叠、状态标记,
// 全部持久保存。排布与操作借鉴主流 AI 画布的通用模式:左输入 → 右结果、
// 左侧工具栏、双击空白添加、选中节点右侧「+」续创、框选多选、左下小地图。
// V1 协作闭环:右侧对话抽屉里直接和兰未晞对话、发图片/视频生成任务,
// 任务节点先落右侧结果区,她生成后结果写回取代任务节点;空间内不接
// 任何外部模型 API,生成由 Muse 本人完成。
import {
createContext,
memo,
useCallback,
useContext,
useEffect,
useMemo,
useRef,
useState,
type CSSProperties,
type PointerEvent as ReactPointerEvent,
} from "react";
import {
useIsMutating,
useMutation,
useQuery,
useQueryClient,
} from "@tanstack/react-query";
// 空间版这三行来自 @hatch/space-sdk（OneScreen / bytesToBase64 /
// setFailureNoticeText）、actionFields 宏和 server/src/actions。
// Tauri 版换成下面的本地等价实现，导出名与形状保持一致。
import { OneScreen, bytesToBase64 } from "./lib/compat";
import { FIELDS } from "./lib/fields";
import { Icon } from "./lib/icon";
import {
  api,
  type ApiResponse,
  type AppSettings,
  type Asset,
  type BoardMeta,
  type Snapshot,
} from "./api";
import { PRESET_ASSETS } from "./presets";
import { SettingsPanel } from "./SettingsPanel";
import { Sidebar } from "./Sidebar";
import { QuickComposer, type QuickComposerChannel } from "./QuickComposer";
import { ASSET_DRAG_TYPE } from "./lib/assetDrag";
import { listen } from "@tauri-apps/api/event";
import { save } from "@tauri-apps/plugin-dialog";
import {
  ChatDrawer,
  TASK_STATUS_META,
  type GenTask,
} from "./ChatDrawer";

// 空间版这里调 setFailureNoticeText(...) 注册全局保存失败提示钩子。
// Tauri 版删掉这个钩子：失败提示走组件内 onMutationError → showNotice，
// 文案保持 `没保存上:${message}` 不变。

type Board = ApiResponse<typeof api, "getBoard">;
type CanvasNode = Board["nodes"][number];
type CanvasEdge = Board["edges"][number];
type CanvasGroup = Board["groups"][number];
type NodeStatus = NonNullable<CanvasNode["status"]>;
type Geom = { x: number; y: number; w: number; h: number; z: number };
type Rect = { x: number; y: number; w: number; h: number };
type Viewport = { x: number; y: number; scale: number };
type Tool = "select" | "hand";

const TITLE_STRIP = 34;
const MIN_SCALE = 0.08;
const MAX_SCALE = 4;
const LEGACY_VIEWPORT_KEY = "star-canvas-viewport-v1";
const ACTIVE_BOARD_KEY = "star-canvas-active-board-v1";
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAX_VIDEO_UPLOAD_BYTES = 40 * 1024 * 1024;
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
const GROUP_TITLE_H = 48;
const GROUP_PAD = 30;

const STATUS_META: Record<NodeStatus, { label: string; color: string }> = {
  baseline: { label: "基准", color: "#f2c572" },
  candidate: { label: "候选", color: "#7fb3e8" },
  final: { label: "定稿", color: "#8fd0a8" },
  discarded: { label: "废图", color: "#9aa0b4" },
};
const STATUS_ORDER: NodeStatus[] = ["baseline", "candidate", "final", "discarded"];
const EDGE_LABELS = ["参考", "变体", "重绘", "放大", "差分", "定稿自", "锁定", "生成自"] as const;
type EdgeLabel = (typeof EDGE_LABELS)[number];
const PIN_COLORS = ["#f2c572", "#e79ec4", "#7fb3e8", "#8fd0a8", "#b39df2", "#f08a6b"];
const GROUP_COLORS = ["#9b8cf2", "#7fb3e8", "#8fd0a8", "#e79ec4", "#f2c572", "#6bd0c9"];

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function viewportStorageKey(boardId: string): string {
  return `${LEGACY_VIEWPORT_KEY}:${boardId}`;
}

function readStoredViewport(boardId: string): Viewport | null {
  try {
    let raw = localStorage.getItem(viewportStorageKey(boardId));
    if (!raw) {
      const legacy = localStorage.getItem(LEGACY_VIEWPORT_KEY);
      if (legacy) {
        localStorage.setItem(viewportStorageKey(boardId), legacy);
        localStorage.removeItem(LEGACY_VIEWPORT_KEY);
        raw = legacy;
      }
    }
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Viewport;
    if (
      Number.isFinite(parsed.x) &&
      Number.isFinite(parsed.y) &&
      Number.isFinite(parsed.scale)
    ) {
      return { ...parsed, scale: clamp(parsed.scale, MIN_SCALE, MAX_SCALE) };
    }
  } catch {
    return null;
  }
  return null;
}

function nodeThumbUrl(node: CanvasNode): string | null {
  if (node.presetKey) return PRESET_ASSETS[node.presetKey]?.thumbUrl ?? null;
  // Generated results may arrive without a thumbnail; the original is the
  // honest fallback (video falls back to its poster frame).
  return node.thumbUrl ?? node.posterUrl ?? (node.kind === "image" ? node.originalUrl : null);
}

function formatDuration(sec: number | null): string | null {
  if (!sec || !Number.isFinite(sec)) return null;
  const total = Math.round(sec);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

function nodeOriginalUrl(node: CanvasNode): string | null {
  if (node.presetKey) return PRESET_ASSETS[node.presetKey]?.originalUrl ?? null;
  return node.originalUrl;
}

function nodeDownloadName(node: CanvasNode): string {
  if (node.presetKey) {
    return PRESET_ASSETS[node.presetKey]?.filename ?? `${node.title}.png`;
  }
  return node.origFilename ?? `${node.title}.png`;
}

function boundsOf(rects: Rect[]): Rect | null {
  if (rects.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const r of rects) {
    minX = Math.min(minX, r.x);
    minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + r.w);
    maxY = Math.max(maxY, r.y + r.h);
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

function fitViewport(rects: Rect[], width: number, height: number): Viewport {
  const bounds = boundsOf(rects);
  if (!bounds || width === 0 || height === 0) {
    return { x: width / 2, y: height / 2, scale: 1 };
  }
  const pad = 48;
  const scale = clamp(
    Math.min((width - pad * 2) / bounds.w, (height - pad * 2) / bounds.h),
    MIN_SCALE,
    1.2,
  );
  return {
    scale,
    x: width / 2 - (bounds.x + bounds.w / 2) * scale,
    y: height / 2 - (bounds.y + bounds.h / 2) * scale,
  };
}

// First open on a narrow screen: fitting the whole board would shrink it to
// ~11%, so start closer, centered on the baseline area (left/top of the
// board). 回到全景 still shows everything.
function initialViewport(rects: Rect[], width: number, height: number): Viewport {
  const fit = fitViewport(rects, width, height);
  const bounds = boundsOf(rects);
  if (fit.scale >= 0.2 || !bounds) return fit;
  const scale = 0.34;
  const cx = bounds.x + bounds.w * 0.24;
  const cy = bounds.y + bounds.h * 0.3;
  return { scale, x: width / 2 - cx * scale, y: height / 2 - cy * scale };
}

function zoomAt(vp: Viewport, cx: number, cy: number, nextScale: number): Viewport {
  const scale = clamp(nextScale, MIN_SCALE, MAX_SCALE);
  const wx = (cx - vp.x) / vp.scale;
  const wy = (cy - vp.y) / vp.scale;
  return { scale, x: cx - wx * scale, y: cy - wy * scale };
}

function snapshotOf(data: Board): Snapshot {
  return {
    nodes: data.nodes.map((n) => ({
      id: n.id,
      kind: n.kind,
      title: n.title,
      body: n.body,
      status: n.status,
      x: n.x,
      y: n.y,
      w: n.w,
      h: n.h,
      z: n.z,
      presetKey: n.presetKey,
      imageBlobKey: n.imageBlobKey,
      thumbBlobKey: n.thumbBlobKey,
      origFilename: n.origFilename,
      mime: n.mime,
      naturalW: n.naturalW,
      naturalH: n.naturalH,
      groupId: n.groupId,
      stackId: n.stackId,
      stackOrder: n.stackOrder,
      locked: n.locked,
      pinColor: n.pinColor,
      taskId: n.taskId,
      prompt: n.prompt,
      ratio: n.ratio,
      refNodeIds: n.refNodeIds,
      checklist: n.checklist,
      durationSec: n.durationSec,
      posterBlobKey: n.posterBlobKey,
      generatedAt: n.generatedAt,
    })),
    edges: data.edges.map((e) => ({ ...e })),
    groups: data.groups.map((g) => ({ ...g })),
  };
}

// --- node rendering ---------------------------------------------------------

interface NodeActions {
  open: (node: CanvasNode) => void;
  download: (node: CanvasNode) => void;
  duplicate: (node: CanvasNode) => void;
  requestDelete: (node: CanvasNode) => void;
  openGallery: (stackId: string) => void;
}
const NodeActionsContext = createContext<NodeActions | null>(null);

const NodeView = memo(function NodeView({
  node,
  selected,
  connectTarget,
  inViewport,
  stackCount,
  showResize,
  taskStatus,
}: {
  node: CanvasNode;
  selected: boolean;
  connectTarget: boolean;
  inViewport: boolean;
  stackCount: number;
  showResize: boolean;
  taskStatus: GenTask["status"] | null;
}) {
  const actions = useContext(NodeActionsContext);
  const [hovered, setHovered] = useState(false);
  const [playing, setPlaying] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const isImage = node.kind === "image";
  const isVideo = node.kind === "video";
  const isTask = node.kind === "task";
  const isMedia = isImage || isVideo;
  const discarded = node.status === "discarded";
  const thumb = isMedia ? nodeThumbUrl(node) : null;
  const duration = isVideo ? formatDuration(node.durationSec) : null;
  const checklistDone = node.checklist
    ? CHECKLIST_ITEMS.filter((item) => node.checklist?.[item]).length
    : 0;
  const taskMeta = taskStatus ? TASK_STATUS_META[taskStatus] : null;
  const status = node.status ? STATUS_META[node.status] : null;
  const borderColor = connectTarget
    ? "#f2c572"
    : selected
      ? "#f2c572"
      : node.status === "baseline"
        ? "rgba(242,197,114,0.65)"
        : "var(--border)";
  const showChrome = inViewport && (hovered || selected);

  const hoverButton =
    "inline-flex h-8 w-8 items-center justify-center rounded-full text-[var(--text)] transition-colors hover:bg-white/12 active:bg-white/20";

  return (
    <div
      data-node-id={node.id}
      className="group absolute left-0 top-0 select-none"
      style={{
        width: node.w,
        height: node.h,
        zIndex: 10 + node.z,
        transform: `translate(${node.x}px, ${node.y}px)`,
        touchAction: "none",
        cursor: node.locked ? "default" : "grab",
      }}
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse") setHovered(true);
      }}
      onPointerLeave={() => setHovered(false)}
    >
      {/* stacked-card layers behind the representative */}
      {stackCount > 1 && (
        <>
          <div
            aria-hidden="true"
            className="absolute inset-0"
            style={{
              borderRadius: 14,
              border: "1.5px solid var(--border)",
              background: "var(--surface)",
              transform: "translate(10px, 10px)",
              opacity: 0.55,
            }}
          />
          <div
            aria-hidden="true"
            className="absolute inset-0"
            style={{
              borderRadius: 14,
              border: "1.5px solid var(--border)",
              background: "var(--surface)",
              transform: "translate(5px, 5px)",
              opacity: 0.8,
            }}
          />
        </>
      )}
      <div
        className="relative h-full w-full overflow-hidden"
        style={{
          borderRadius: 14,
          border: isTask
            ? `1.5px dashed ${taskMeta?.color ?? "#b39df2"}`
            : `1.5px solid ${borderColor}`,
          background: isTask
            ? "linear-gradient(160deg, rgba(155,140,242,0.16), rgba(16,26,52,0.96) 55%)"
            : "var(--surface)",
          boxShadow: selected
            ? "0 0 0 3px rgba(242,197,114,0.25), 0 18px 44px rgba(0,0,0,0.5)"
            : "0 10px 30px rgba(0,0,0,0.42)",
          opacity: discarded ? 0.82 : 1,
        }}
      >
        {isMedia ? (
          <>
            {isVideo && node.originalUrl ? (
              <video
                ref={videoRef}
                src={node.originalUrl}
                poster={thumb ?? undefined}
                muted
                loop
                playsInline
                preload="metadata"
                aria-label={`视频:${node.title}`}
                className="block w-full object-cover"
                style={{
                  height: node.h - TITLE_STRIP,
                  filter: discarded ? "grayscale(1)" : undefined,
                  opacity: discarded ? 0.55 : 1,
                  pointerEvents: "none",
                  background: "#060c1d",
                }}
                onPlay={() => setPlaying(true)}
                onPause={() => setPlaying(false)}
              />
            ) : thumb ? (
              <img
                src={thumb}
                alt={node.title}
                draggable={false}
                loading="lazy"
                decoding="async"
                className="block w-full object-cover"
                style={{
                  height: node.h - TITLE_STRIP,
                  filter: discarded ? "grayscale(1)" : undefined,
                  opacity: discarded ? 0.55 : 1,
                  pointerEvents: "none",
                }}
              />
            ) : (
              <div
                className="flex w-full items-center justify-center text-[var(--dim)]"
                style={{ height: node.h - TITLE_STRIP }}
              >
                <Icon name={isVideo ? "film" : "image"} size={36} />
              </div>
            )}
            {isVideo && inViewport && (
              <button
                type="button"
                data-canvas-ui
                aria-label={playing ? `暂停视频「${node.title}」` : `播放视频「${node.title}」`}
                className="absolute left-1/2 top-[42%] z-10 flex -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full text-white shadow-2xl transition-transform hover:scale-110"
                style={{
                  width: "clamp(30px, calc(44px * var(--inv-scale, 1)), 76px)",
                  height: "clamp(30px, calc(44px * var(--inv-scale, 1)), 76px)",
                  background: "rgba(6,12,29,0.62)",
                  border: "1.5px solid rgba(238,241,255,0.75)",
                  backdropFilter: "blur(3px)",
                  minHeight: 0,
                  opacity: playing && !hovered && !selected ? 0 : 1,
                }}
                onClick={() => {
                  const video = videoRef.current;
                  if (!video) return;
                  if (video.paused) void video.play();
                  else video.pause();
                }}
              >
                <Icon name={playing ? "pause" : "play"} size={18} />
              </button>
            )}
            {duration && (
              <span
                className="absolute bottom-[42px] right-2.5 rounded-full px-2 py-0.5 text-[11px] font-medium leading-none text-white"
                style={{ background: "rgba(6,12,29,0.78)" }}
              >
                {duration}
              </span>
            )}
            {status && (
              <span
                className="absolute left-2.5 top-2.5 inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[12px] font-medium leading-none"
                style={{
                  background: "rgba(6,12,29,0.78)",
                  color: status.color,
                  border: `1px solid ${status.color}66`,
                  backdropFilter: "blur(4px)",
                }}
              >
                <span
                  className="inline-block h-1.5 w-1.5 rounded-full"
                  style={{ background: status.color }}
                />
                {status.label}
              </span>
            )}
            <div
              className="flex items-center gap-2 px-3"
              style={{ height: TITLE_STRIP, background: "var(--surface)" }}
            >
              <span
                className="min-w-0 flex-1 truncate text-[13px] text-[var(--text)]"
                style={{ fontFamily: "var(--font-display)", letterSpacing: "0.02em" }}
              >
                {node.title}
              </span>
              {node.checklist && (
                <span
                  className="inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10.5px] leading-none"
                  style={{
                    color:
                      checklistDone === CHECKLIST_ITEMS.length
                        ? "#8fd0a8"
                        : "var(--dim)",
                    border: `1px solid ${
                      checklistDone === CHECKLIST_ITEMS.length
                        ? "rgba(143,208,168,0.55)"
                        : "var(--border)"
                    }`,
                  }}
                  title="一致性清单进度,选中节点后在底部工具栏打开"
                >
                  <Icon name="check2" size={10} />
                  {checklistDone}/{CHECKLIST_ITEMS.length}
                </span>
              )}
            </div>
          </>
        ) : isTask ? (
          <div
            className="flex h-full flex-col px-4 py-3.5"
            style={{ pointerEvents: "none" }}
          >
            <div className="flex items-center gap-2">
              <span className="text-[var(--accent)]">
                <Icon name="star" size={17} />
              </span>
              <span
                className="min-w-0 flex-1 truncate text-[15.5px] font-semibold text-[var(--text)]"
                style={{ fontFamily: "var(--font-display)", letterSpacing: "0.03em" }}
              >
                {node.title}
              </span>
              {taskMeta && (
                <span
                  className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium leading-none ${
                    taskStatus === "pending" || taskStatus === "generating"
                      ? "animate-pulse"
                      : ""
                  }`}
                  style={{
                    color: taskMeta.color,
                    border: `1px solid ${taskMeta.color}66`,
                    background: "rgba(6,12,29,0.6)",
                  }}
                >
                  <span
                    className="inline-block h-1.5 w-1.5 rounded-full"
                    style={{ background: taskMeta.color }}
                  />
                  {taskMeta.label}
                </span>
              )}
            </div>
            <div
              className="my-2.5 h-px w-full shrink-0"
              style={{
                background:
                  "linear-gradient(90deg, rgba(242,197,114,0.55), rgba(155,140,242,0.25), transparent)",
              }}
            />
            <div className="min-h-0 flex-1 overflow-hidden whitespace-pre-wrap text-[13.5px] leading-[1.75] text-[#c9d4f5]">
              {node.body}
            </div>
            <div className="mt-2 shrink-0 text-[11.5px] leading-relaxed text-[var(--dim)]">
              {taskStatus === "pending"
                ? "待处理:未晞领取后开始生成,结果会取代这个占位节点"
                : taskStatus === "generating"
                  ? "未晞正在生成,好了直接落在这里"
                  : taskStatus === "failed"
                    ? "生成失败了,打开对话可以重试"
                    : taskStatus === "cancelled"
                      ? "已取消,打开对话可以重试"
                      : "任务占位节点"}
            </div>
          </div>
        ) : (
          <div className="flex h-full flex-col px-4 py-3.5" style={{ pointerEvents: "none" }}>
            <div
              className="text-[17px] font-semibold leading-snug text-[var(--text)]"
              style={{ fontFamily: "var(--font-display)", letterSpacing: "0.03em" }}
            >
              {node.title}
            </div>
            <div
              className="my-2.5 h-px w-full shrink-0"
              style={{
                background:
                  "linear-gradient(90deg, rgba(242,197,114,0.55), rgba(155,140,242,0.25), transparent)",
              }}
            />
            <div className="min-h-0 flex-1 overflow-hidden whitespace-pre-wrap text-[13.5px] leading-[1.75] text-[#c9d4f5]">
              {node.body}
            </div>
          </div>
        )}
      </div>

      {/* pin + lock badges */}
      {node.pinColor && (
        <span
          aria-label="颜色标记"
          className="absolute -right-1.5 -top-1.5 z-10 block rounded-full"
          style={{
            width: "clamp(12px, calc(16px * var(--inv-scale, 1)), 34px)",
            height: "clamp(12px, calc(16px * var(--inv-scale, 1)), 34px)",
            background: node.pinColor,
            border: "2px solid #0a1226",
            boxShadow: "0 2px 8px rgba(0,0,0,0.5)",
          }}
        />
      )}
      {node.locked && (
        <span
          aria-label="已锁定"
          className="absolute -left-1.5 -top-1.5 z-10 flex items-center justify-center rounded-full text-[var(--accent)]"
          style={{
            width: "clamp(16px, calc(22px * var(--inv-scale, 1)), 44px)",
            height: "clamp(16px, calc(22px * var(--inv-scale, 1)), 44px)",
            background: "rgba(10,18,38,0.92)",
            border: "1.5px solid rgba(242,197,114,0.7)",
          }}
        >
          <Icon name="lock" size={12} />
        </span>
      )}

      {/* stack count badge: tap to open the gallery */}
      {stackCount > 1 && inViewport && (
        <button
          type="button"
          data-canvas-ui
          aria-label={`堆叠共 ${stackCount} 个节点,展开查看`}
          className="absolute z-20 inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-semibold leading-none shadow-lg"
          style={{
            right: 8,
            bottom: TITLE_STRIP + 8,
            transform: "scale(var(--inv-scale, 1))",
            transformOrigin: "bottom right",
            background: "var(--accent)",
            color: "var(--on-accent)",
            minHeight: 0,
          }}
          onClick={() => node.stackId && actions?.openGallery(node.stackId)}
        >
          <Icon name="layers" size={13} />
          {stackCount}
        </button>
      )}

      {/* hover / selected quick toolbar (constant screen size) */}
      {showChrome && actions && (
        <div
          data-canvas-ui
          className="canvas-fade-in absolute z-30 flex items-center gap-0.5 rounded-full border border-[var(--border)] px-1 py-0.5 shadow-2xl backdrop-blur"
          style={{
            left: "50%",
            top: -10,
            transform: "translate(-50%, -100%) scale(var(--inv-scale, 1))",
            transformOrigin: "bottom center",
            background: "rgba(16,26,52,0.94)",
          }}
        >
          {stackCount > 1 && node.stackId ? (
            <button
              type="button"
              aria-label={`展开堆叠查看「${node.title}」等 ${stackCount} 个`}
              title="展开堆叠"
              className={hoverButton}
              onClick={() => node.stackId && actions.openGallery(node.stackId)}
            >
              <Icon name="layers" size={16} />
            </button>
          ) : (
            <button
              type="button"
              aria-label={
                isMedia
                  ? `全屏${isVideo ? "播放" : "查看"}「${node.title}」`
                  : isTask
                    ? `打开对话查看任务「${node.title}」`
                    : `编辑「${node.title}」`
              }
              title={isMedia ? (isVideo ? "全屏播放" : "全屏查看") : isTask ? "打开对话" : "编辑文字"}
              className={hoverButton}
              onClick={() => actions.open(node)}
            >
              <Icon name={isMedia ? "maximize" : isTask ? "chat" : "pencil"} size={16} />
            </button>
          )}
          {isMedia && (
            <button
              type="button"
              aria-label={`下载「${node.title}」${isVideo ? "原视频" : "原图"}`}
              title={isVideo ? "下载原视频" : "下载原图"}
              className={hoverButton}
              onClick={() => actions.download(node)}
            >
              <Icon name="download" size={16} />
            </button>
          )}
          <button
            type="button"
            aria-label={`复制「${node.title}」副本`}
            title="复制副本"
            className={hoverButton}
            onClick={() => actions.duplicate(node)}
          >
            <Icon name="copy" size={16} />
          </button>
          <button
            type="button"
            aria-label={`删除「${node.title}」`}
            title={node.locked ? "已锁定,先解锁再删除" : "删除"}
            className={hoverButton}
            style={{ color: node.locked ? "var(--dim)" : "#f0a294" }}
            onClick={() => actions.requestDelete(node)}
          >
            <Icon name="trash" size={16} />
          </button>
        </div>
      )}

      {/* connection port：拖动=连线；点一下=引用该节点生成（P012c）。
          外层是透明热区（点得中），内层才是看到的那个圆点。 */}
      {showChrome && (
        <div
          data-port-for={node.id}
          role="button"
          aria-label={`从「${node.title}」拖出连线，或点一下引用它生成`}
          title="拖动 = 连线；点一下 = 引用它生成"
          className="absolute top-1/2 z-10 flex -translate-y-1/2 items-center justify-center"
          style={{
            right: "calc(-1 * clamp(9px, calc(13px * var(--inv-scale, 1)), 30px))",
            width: "clamp(26px, calc(36px * var(--inv-scale, 1)), 80px)",
            height: "clamp(26px, calc(36px * var(--inv-scale, 1)), 80px)",
            cursor: "crosshair",
            touchAction: "none",
          }}
        >
          <span
            className="flex items-center justify-center rounded-full"
            style={{
              width: "clamp(18px, calc(26px * var(--inv-scale, 1)), 60px)",
              height: "clamp(18px, calc(26px * var(--inv-scale, 1)), 60px)",
              background: "var(--accent)",
              border: "2px solid #0a1226",
              boxShadow: "0 2px 10px rgba(0,0,0,0.5)",
            }}
          >
            <span
              aria-hidden="true"
              className="select-none font-semibold leading-none"
              style={{
                fontSize: "clamp(12px, calc(18px * var(--inv-scale, 1)), 40px)",
                color: "#0a1226",
              }}
            >
              +
            </span>
          </span>
        </div>
      )}

      {selected &&
        showResize &&
        !node.locked &&
        (["nw", "ne", "sw", "se"] as const).map((corner) => (
          <div
            key={corner}
            data-resize-corner={corner}
            data-node-id={node.id}
            aria-label={`缩放「${node.title}」`}
            className="absolute z-10 rounded-[4px]"
            style={{
              width: "clamp(14px, calc(18px * var(--inv-scale, 1)), 44px)",
              height: "clamp(14px, calc(18px * var(--inv-scale, 1)), 44px)",
              background: "#0a1226",
              border: "2px solid var(--accent)",
              touchAction: "none",
              cursor: corner === "nw" || corner === "se" ? "nwse-resize" : "nesw-resize",
              ...(corner.includes("n")
                ? { top: "calc(-1 * clamp(7px, calc(9px * var(--inv-scale, 1)), 22px))" }
                : { bottom: "calc(-1 * clamp(7px, calc(9px * var(--inv-scale, 1)), 22px))" }),
              ...(corner.includes("w")
                ? { left: "calc(-1 * clamp(7px, calc(9px * var(--inv-scale, 1)), 22px))" }
                : { right: "calc(-1 * clamp(7px, calc(9px * var(--inv-scale, 1)), 22px))" }),
            }}
          />
        ))}
    </div>
  );
});

// --- edge geometry ----------------------------------------------------------

interface EdgeGeom {
  path: string;
  midX: number;
  midY: number;
  arrow: string;
  sourceX: number;
  sourceY: number;
}

function edgeGeometry(
  a: Rect,
  b: Rect,
  scale: number,
  sourceAnchorY?: number,
  targetAnchorY?: number,
): EdgeGeom {
  const overlapX = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const vertical =
    overlapX > Math.min(a.w, b.w) * 0.4 &&
    (b.y >= a.y + a.h - 24 || a.y >= b.y + b.h - 24) &&
    Math.abs(b.x + b.w / 2 - (a.x + a.w / 2)) < Math.abs(b.y + b.h / 2 - (a.y + a.h / 2));
  const arrowLen = clamp(13 / scale, 9, 42);
  const arrowHalf = arrowLen * 0.42;
  if (vertical) {
    const down = b.y + b.h / 2 >= a.y + a.h / 2;
    const sx = a.x + a.w / 2;
    const sy = down ? a.y + a.h : a.y;
    const tx = b.x + b.w / 2;
    const ty = down ? b.y : b.y + b.h;
    const bend = clamp(Math.abs(ty - sy) * 0.4, 36, 160);
    const c1y = sy + (down ? bend : -bend);
    const c2y = ty - (down ? bend : -bend);
    const midX = (sx + 3 * sx + 3 * tx + tx) / 8;
    const midY = (sy + 3 * c1y + 3 * c2y + ty) / 8;
    const dirY = down ? 1 : -1;
    return {
      path: `M ${sx} ${sy} C ${sx} ${c1y}, ${tx} ${c2y}, ${tx} ${ty}`,
      midX,
      midY,
      arrow: `${tx},${ty} ${tx - arrowHalf},${ty - dirY * arrowLen} ${tx + arrowHalf},${ty - dirY * arrowLen}`,
      sourceX: sx,
      sourceY: sy,
    };
  }
  const dir = b.x + b.w / 2 >= a.x + a.w / 2 ? 1 : -1;
  const sx = dir > 0 ? a.x + a.w : a.x;
  const sy = sourceAnchorY ?? a.y + a.h / 2;
  const tx = dir > 0 ? b.x : b.x + b.w;
  const ty = targetAnchorY ?? b.y + b.h / 2;
  const bend = clamp(Math.abs(tx - sx) * 0.28, 44, 190);
  const c1x = sx + dir * bend;
  const c2x = tx - dir * bend;
  const midX = (sx + 3 * c1x + 3 * c2x + tx) / 8;
  const midY = (sy + 3 * sy + 3 * ty + ty) / 8;
  return {
    path: `M ${sx} ${sy} C ${c1x} ${sy}, ${c2x} ${ty}, ${tx} ${ty}`,
    midX,
    midY,
    arrow: `${tx},${ty} ${tx - dir * arrowLen},${ty - arrowHalf} ${tx - dir * arrowLen},${ty + arrowHalf}`,
    sourceX: sx,
    sourceY: sy,
  };
}

function connectLineGeometry(from: Rect, wx: number, wy: number): string {
  const sx = from.x + from.w;
  const sy = from.y + from.h / 2;
  const bend = Math.max(60, Math.abs(wx - sx) / 2);
  return `M ${sx} ${sy} C ${sx + bend} ${sy}, ${wx - bend} ${wy}, ${wx} ${wy}`;
}

// --- arrange （整理画布：左输入 → 右结果） -------------------------------------

interface ArrangeItem {
  rep: CanvasNode;
  members: CanvasNode[];
}

interface LayoutResult {
  nodeUpdates: { id: string; x: number; y: number; w: number; h: number; groupId: string | null }[];
  groupUpserts: { id: string; title: string; x: number; y: number; w: number; h: number; color: string }[];
  groupDeletes: string[];
  bounds: Rect;
}

const PRESET_GROUPS: { title: string; color: string; keys: string[] }[] = [
  { title: "核心设定 S2–S4", color: "#9b8cf2", keys: ["s2", "s3", "s4"] },
  { title: "服装差分 S5–S9", color: "#7fb3e8", keys: ["s5", "s6", "s7", "s8", "s9"] },
  { title: "局部拆解 S10–S12", color: "#8fd0a8", keys: ["s10", "s11", "s12"] },
];

// Pack items into rows inside a group frame; returns frame size and the
// position of each item relative to the frame origin.
function packGroup(
  items: ArrangeItem[],
  maxRowW: number,
): { w: number; h: number; pos: Map<string, { x: number; y: number }> } {
  const gap = 36;
  const pos = new Map<string, { x: number; y: number }>();
  if (items.length === 0) return { w: 780, h: 540, pos };
  let rowX = 0;
  let rowY = 0;
  let rowH = 0;
  let contentW = 0;
  for (const item of items) {
    const { w, h } = item.rep;
    if (rowX > 0 && rowX + w > maxRowW) {
      rowY += rowH + gap;
      rowX = 0;
      rowH = 0;
    }
    pos.set(item.rep.id, { x: GROUP_PAD + rowX, y: GROUP_TITLE_H + rowY });
    rowX += w + gap;
    rowH = Math.max(rowH, h);
    contentW = Math.max(contentW, rowX - gap);
  }
  return {
    w: contentW + GROUP_PAD * 2,
    h: GROUP_TITLE_H + rowY + rowH + GROUP_PAD,
    pos,
  };
}

function computeArrange(
  items: ArrangeItem[],
  edges: CanvasEdge[],
  groups: CanvasGroup[],
  repIdOf: (nodeId: string) => string | null,
): LayoutResult {
  const nodeUpdates: LayoutResult["nodeUpdates"] = [];
  const groupUpserts: LayoutResult["groupUpserts"] = [];
  const place = (item: ArrangeItem, x: number, y: number, groupId: string | null) => {
    for (const member of item.members) {
      nodeUpdates.push({
        id: member.id,
        x: Math.round(x),
        y: Math.round(y),
        w: Math.round(member.w),
        h: Math.round(member.h),
        groupId,
      });
    }
  };

  const byPreset = new Map<string, ArrangeItem>();
  for (const item of items) {
    if (item.rep.presetKey) byPreset.set(item.rep.presetKey, item);
  }
  const hasPreset = byPreset.size > 0;

  if (!hasPreset) {
    // Generic lineage layers: depth = longest path from a root, columns
    // left → right, nodes stacked inside each column.
    const ids = new Set(items.map((i) => i.rep.id));
    const depth = new Map<string, number>(items.map((i) => [i.rep.id, 0]));
    for (let iter = 0; iter < items.length + 2; iter++) {
      let changed = false;
      for (const edge of edges) {
        const from = repIdOf(edge.fromId);
        const to = repIdOf(edge.toId);
        if (!from || !to || from === to || !ids.has(from) || !ids.has(to)) continue;
        const next = (depth.get(from) ?? 0) + 1;
        if (next > (depth.get(to) ?? 0)) {
          depth.set(to, next);
          changed = true;
        }
      }
      if (!changed) break;
    }
    const columns = new Map<number, ArrangeItem[]>();
    for (const item of items) {
      const d = depth.get(item.rep.id) ?? 0;
      const list = columns.get(d) ?? [];
      list.push(item);
      columns.set(d, list);
    }
    let colX = 0;
    let maxY = 0;
    const placed = new Map<string, { x: number; y: number }>();
    for (const d of [...columns.keys()].sort((a, b) => a - b)) {
      const list = (columns.get(d) ?? []).sort((a, b) => a.rep.y - b.rep.y);
      const colW = Math.max(...list.map((i) => i.rep.w), 200);
      let y = 0;
      for (const item of list) {
        placed.set(item.rep.id, { x: colX, y });
        y += item.rep.h + 44;
      }
      maxY = Math.max(maxY, y);
      colX += colW + 300;
    }
    for (const item of items) {
      const p = placed.get(item.rep.id);
      if (p) place(item, p.x, p.y, item.rep.groupId);
    }
    // Refit existing group frames around their (visible) members.
    for (const group of groups) {
      const memberRects = items
        .filter((i) => i.rep.groupId === group.id)
        .map((i) => {
          const p = placed.get(i.rep.id) ?? { x: i.rep.x, y: i.rep.y };
          return { x: p.x, y: p.y, w: i.rep.w, h: i.rep.h };
        });
      const b = boundsOf(memberRects);
      if (b) {
        groupUpserts.push({
          id: group.id,
          title: group.title,
          x: Math.round(b.x - GROUP_PAD),
          y: Math.round(b.y - GROUP_TITLE_H),
          w: Math.round(b.w + GROUP_PAD * 2),
          h: Math.round(b.h + GROUP_TITLE_H + GROUP_PAD),
          color: group.color,
        });
      }
    }
    return {
      nodeUpdates,
      groupUpserts,
      groupDeletes: [],
      bounds: { x: 0, y: 0, w: Math.max(colX - 300, 400), h: Math.max(maxY, 400) },
    };
  }

  // Preset character-sheet layout:
  //   [基准与锁定] → [核心设定 / 服装差分 / 局部拆解] → [生成结果]
  const used = new Set<string>();
  const labelItem = items.find((i) => i.rep.title.startsWith("S1–S12 设定集"));
  const checklistItem = items.find((i) => i.rep.title.startsWith("锁定清单"));
  const baseItems: ArrangeItem[] = [];
  if (labelItem) baseItems.push(labelItem);
  if (checklistItem) baseItems.push(checklistItem);
  const s1 = byPreset.get("s1");
  if (s1) baseItems.push(s1);
  for (const item of baseItems) used.add(item.rep.id);

  const middle: { title: string; color: string; items: ArrangeItem[] }[] = PRESET_GROUPS.map(
    (def) => {
      const list = def.keys
        .map((key) => byPreset.get(key))
        .filter((i): i is ArrangeItem => i !== undefined);
      for (const item of list) used.add(item.rep.id);
      return { title: def.title, color: def.color, items: list };
    },
  ).filter((g) => g.items.length > 0);

  const restItems = items
    .filter((i) => !used.has(i.rep.id))
    .sort((a, b) => a.rep.z - b.rep.z);

  const groupIdFor = (title: string) =>
    groups.find((g) => g.title === title)?.id ?? crypto.randomUUID();

  const frames: { title: string; color: string; items: ArrangeItem[]; x: number; y: number; w: number; h: number; pos: Map<string, { x: number; y: number }> }[] = [];

  // Left column: 基准与锁定, stacked vertically.
  const baseMaxW = Math.max(...baseItems.map((i) => i.rep.w), 320);
  const basePack = packGroup(baseItems, baseMaxW);
  frames.push({
    title: "基准与锁定",
    color: "#f2c572",
    items: baseItems,
    x: 0,
    y: 0,
    w: basePack.w,
    h: basePack.h,
    pos: basePack.pos,
  });

  // Middle column: the three preset groups stacked vertically.
  const middleX = basePack.w + 300;
  let middleY = 0;
  let middleW = 0;
  for (const group of middle) {
    const pack = packGroup(group.items, 1720);
    frames.push({
      title: group.title,
      color: group.color,
      items: group.items,
      x: middleX,
      y: middleY,
      w: pack.w,
      h: pack.h,
      pos: pack.pos,
    });
    middleY += pack.h + 90;
    middleW = Math.max(middleW, pack.w);
  }
  const middleH = Math.max(middleY - 90, 0);

  // Right column: 生成结果 (everything else, room to grow).
  const resultsX = middleX + middleW + 300;
  const resultsPack = packGroup(restItems, 1150);
  frames.push({
    title: "生成结果",
    color: "#e79ec4",
    items: restItems,
    x: resultsX,
    y: 0,
    w: resultsPack.w,
    h: resultsPack.h,
    pos: resultsPack.pos,
  });

  for (const frame of frames) {
    const groupId = groupIdFor(frame.title);
    groupUpserts.push({
      id: groupId,
      title: frame.title,
      x: Math.round(frame.x),
      y: Math.round(frame.y),
      w: Math.round(frame.w),
      h: Math.round(frame.h),
      color: frame.color,
    });
    for (const item of frame.items) {
      const p = frame.pos.get(item.rep.id);
      if (!p) continue;
      // Stack members share the representative position, keep their own size.
      place(item, frame.x + p.x, frame.y + p.y, groupId);
    }
  }

  const upsertIds = new Set(groupUpserts.map((g) => g.id));
  const groupDeletes = groups.filter((g) => !upsertIds.has(g.id)).map((g) => g.id);
  const totalW = resultsX + resultsPack.w;
  const totalH = Math.max(basePack.h, middleH, resultsPack.h);
  return {
    nodeUpdates,
    groupUpserts,
    groupDeletes,
    bounds: { x: 0, y: 0, w: totalW, h: totalH },
  };
}

// --- upload helpers -----------------------------------------------------------

async function blobToBase64(blob: Blob): Promise<string> {
  return bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
}

async function makeThumbnail(bitmap: ImageBitmap): Promise<Blob> {
  const maxDim = 720;
  const ratio = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * ratio));
  const h = Math.max(1, Math.round(bitmap.height * ratio));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx2d = canvas.getContext("2d");
  if (!ctx2d) throw new Error("浏览器不支持生成缩略图");
  ctx2d.drawImage(bitmap, 0, 0, w, h);
  const webp = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/webp", 0.82),
  );
  if (webp && webp.type === "image/webp") return webp;
  const jpeg = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/jpeg", 0.85),
  );
  if (!jpeg) throw new Error("缩略图生成失败");
  return jpeg;
}

async function probeVideo(
  file: File,
): Promise<{ width: number; height: number; duration: number; poster: Blob | null }> {
  const url = URL.createObjectURL(file);
  try {
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    video.src = url;
    await new Promise<void>((resolve, reject) => {
      video.onloadedmetadata = () => resolve();
      video.onerror = () => reject(new Error("视频读不出来,换个格式试试"));
    });
    const width = video.videoWidth || 1280;
    const height = video.videoHeight || 720;
    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    let poster: Blob | null = null;
    try {
      const seekTo = Math.min(0.4, Math.max(0, duration / 4));
      await new Promise<void>((resolve) => {
        const timer = window.setTimeout(resolve, 2500);
        video.onseeked = () => {
          window.clearTimeout(timer);
          resolve();
        };
        video.currentTime = seekTo;
      });
      const maxDim = 720;
      const ratio = Math.min(1, maxDim / Math.max(width, height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(width * ratio));
      canvas.height = Math.max(1, Math.round(height * ratio));
      const ctx2d = canvas.getContext("2d");
      if (ctx2d) {
        ctx2d.drawImage(video, 0, 0, canvas.width, canvas.height);
        poster =
          (await new Promise<Blob | null>((resolve) =>
            canvas.toBlob(resolve, "image/webp", 0.82),
          )) ??
          (await new Promise<Blob | null>((resolve) =>
            canvas.toBlob(resolve, "image/jpeg", 0.85),
          ));
      }
    } catch {
      poster = null;
    }
    return { width, height, duration, poster };
  } finally {
    URL.revokeObjectURL(url);
  }
}

// --- main canvas --------------------------------------------------------------

type Gesture =
  | { mode: "pan"; pointerId: number; startX: number; startY: number; vpStart: Viewport; moved: boolean; downEdgeId: string | null; downEmpty: boolean }
  | { mode: "box"; pointerId: number; startX: number; startY: number; moved: boolean; downEdgeId: string | null; additive: boolean }
  | { mode: "drag"; pointerId: number; nodeId: string; startSX: number; startSY: number; orig: Map<string, Geom>; bbox: Rect; moved: boolean; downTime: number; wasSelected: boolean }
  | { mode: "groupDrag"; pointerId: number; groupId: string; startSX: number; startSY: number; origGroup: Rect; orig: Map<string, Geom>; moved: boolean }
  | { mode: "resize"; pointerId: number; nodeId: string; corner: string; startWX: number; startWY: number; orig: Geom; isImage: boolean; moved: boolean }
  | { mode: "connect"; pointerId: number; fromId: string; startX: number; startY: number; moved: boolean }
  | { mode: "pinch"; ids: [number, number]; startDist: number; worldMid: { x: number; y: number }; vpStart: Viewport };

type EditorState =
  | { mode: "create-text"; title: string; body: string; atWorld: { x: number; y: number } | null; connectFromIds: string[] }
  | { mode: "edit"; nodeId: string; kind: CanvasNode["kind"]; title: string; body: string };

interface MenuPos {
  sx: number;
  sy: number;
  wx: number;
  wy: number;
}

export function App() {
  const queryClient = useQueryClient();
  const [activeBoardId, setActiveBoardId] = useState<string | null>(null);
  const boardIdRef = useRef<string | null>(null);
  boardIdRef.current = activeBoardId;
  const boardsQuery = useQuery({
    queryKey: ["boards"],
    queryFn: () => api.listBoards({}),
  });
  const bootedRef = useRef(false);
  useEffect(() => {
    if (!boardsQuery.isSuccess || bootedRef.current) return;
    const list = boardsQuery.data ?? [];
    const saved = localStorage.getItem(ACTIVE_BOARD_KEY);
    const pick = list.find((item) => item.id === saved) ?? list[0];
    if (pick) {
      bootedRef.current = true;
      setActiveBoardId(pick.id);
      return;
    }
    bootedRef.current = true;
    void api.ensureDefaultBoard({}).then((created) => {
      setActiveBoardId(created.id);
      void queryClient.invalidateQueries({ queryKey: ["boards"] });
    });
  }, [boardsQuery.isSuccess, boardsQuery.data, queryClient]);
  const captureBoard = useCallback(() => {
    const boardId = boardIdRef.current;
    if (!boardId) throw new Error("还没有打开画布");
    return boardId;
  }, []);
  const conversation = useQuery({
    queryKey: ["conversation", activeBoardId],
    queryFn: () => api.getConversation({ boardId: activeBoardId as string }),
    enabled: Boolean(activeBoardId),
    refetchInterval: (query) =>
      (query.state.data?.tasks ?? []).some(
        (t) => t.status === "pending" || t.status === "generating",
      )
        ? 4000
        : false,
  });
  const liveTaskCount = (conversation.data?.tasks ?? []).filter(
    (t) => t.status === "pending" || t.status === "generating",
  ).length;
  const taskByNodeId = useMemo(() => {
    const map = new Map<string, GenTask>();
    for (const task of conversation.data?.tasks ?? []) {
      if (task.taskNodeId) map.set(task.taskNodeId, task);
    }
    return map;
  }, [conversation.data]);
  const board = useQuery({
    queryKey: ["board", activeBoardId],
    queryFn: () => api.getBoard({ boardId: activeBoardId as string }),
    enabled: Boolean(activeBoardId),
    // While a generation task is live, poll so the result node lands on
    // the canvas by itself when Muse writes it back.
    refetchInterval: liveTaskCount > 0 ? 4000 : false,
  });
  // P007：任务从「有进行中」变成「0 个进行中」时，结果图已经落库了。
  // 轮询恰好可能停在 generating 那一刻，这里主动补刷一次，否则要手动刷新才看得见。
  const prevLiveTaskCount = useRef(0);
  useEffect(() => {
    if (prevLiveTaskCount.current > 0 && liveTaskCount === 0) {
      void queryClient.invalidateQueries({ queryKey: ["board"] });
    }
    prevLiveTaskCount.current = liveTaskCount;
  }, [liveTaskCount, queryClient]);
  const mutating = useIsMutating() > 0;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [vp, setVp] = useState<Viewport>({ x: 0, y: 0, scale: 1 });
  const vpRef = useRef(vp);
  vpRef.current = vp;
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const [tool, setTool] = useState<Tool>(() =>
    typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches
      ? "hand"
      : "select",
  );
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const selectedIdsRef = useRef<string[]>([]);
  selectedIdsRef.current = selectedIds;
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [overrides, setOverrides] = useState<Map<string, Geom>>(new Map());
  const [groupOverrides, setGroupOverrides] = useState<Map<string, Rect>>(new Map());
  const [connectDrag, setConnectDrag] = useState<{
    fromId: string;
    wx: number;
    wy: number;
    hoverId: string | null;
  } | null>(null);
  const [boxRect, setBoxRect] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [guides, setGuides] = useState<{ x: number | null; y: number | null }>({ x: null, y: null });
  const [lightbox, setLightbox] = useState<{ id: string; listIds: string[] } | null>(null);
  const [lightboxLoaded, setLightboxLoaded] = useState(false);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [editorError, setEditorError] = useState("");
  const [helpOpen, setHelpOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [minimapOn, setMinimapOn] = useState(
    () => typeof window === "undefined" || window.innerWidth >= 640,
  );
  const [snapOn, setSnapOn] = useState(true);
  const [addMenu, setAddMenu] = useState<MenuPos | null>(null);
  const [contextMenu, setContextMenu] = useState<
    (MenuPos & { nodeId: string | null; groupId: string | null }) | null
  >(null);
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const [galleryStackId, setGalleryStackId] = useState<string | null>(null);
  const [groupDialog, setGroupDialog] = useState<
    | { mode: "create"; nodeIds: string[] }
    | { mode: "rename"; groupId: string; title: string }
    | null
  >(null);
  const [notice, setNotice] = useState<{ text: string; tone: "info" | "error" } | null>(null);
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  const [uploading, setUploading] = useState(0);
  const [dragOver, setDragOver] = useState(false);
  const [hintVisible, setHintVisible] = useState(true);
  const [fileMultiple, setFileMultiple] = useState(true);
  const [histVersion, setHistVersion] = useState(0);
  const [chatOpen, setChatOpen] = useState(false);
  const [checklistOpen, setChecklistOpen] = useState(false);
  // P008：设置/用量弹层
  const [settingsOpen, setSettingsOpen] = useState(false);
  // P012c：卡片加号 → 「引用该节点生成」浮层（位置是画布容器内的屏幕坐标）
  const [quickGen, setQuickGen] = useState<{ nodeId: string; sx: number; sy: number } | null>(null);
  const [quickGenBusy, setQuickGenBusy] = useState(false);
  // P012d：按住空格松手弹出的快捷输入（空格+拖动仍然是平移）
  // 只存「开没开」，参考图不存快照 —— 跟着当前选中实时变，换选中的卡片时缩略图跟着换。
  const [composerOpen, setComposerOpen] = useState(false);
  const [composerBusy, setComposerBusy] = useState(false);
  // 输入条里的通道：默认跟设置走，用户在输入条里点过就以手动为准
  const [quickChannel, setQuickChannel] = useState<QuickComposerChannel>("comfy");
  const [quickChannelTouched, setQuickChannelTouched] = useState(false);
  // P015-②：输入条里的风格标签（提交时作为后缀并进提示词）
  const [quickStyle, setQuickStyle] = useState("none");
  // P012a：左侧边栏展开/收起。状态存 settings.json（老配置没有这个键时读到「展开」）。
  const [boardDialog, setBoardDialog] = useState<
    | { mode: "create" }
    | { mode: "rename"; boardId: string; title: string }
    | { mode: "delete"; boardId: string; title: string }
    | null
  >(null);
  const [boardName, setBoardName] = useState("");

  const noticeTimer = useRef<number | undefined>(undefined);
  const showNotice = useCallback((text: string, tone: "info" | "error" = "info") => {
    setNotice({ text, tone });
    window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(null), 3800);
  }, []);

  // P012a：侧边栏展开/收起。以 settings.json 为准；用户在这一程手动切过之后以本地为准。
  // 不用「恢复一次」的 effect：那是副作用时序问题（StrictMode 下更难对），
  // 直接派生更稳 —— 设置还没到就先按默认展开渲染，到了自动跟上。
  const settingsQuery = useQuery({
    queryKey: ["settings"],
    queryFn: () => api.getSettings(),
  });
  const [sidebarOverride, setSidebarOverride] = useState<boolean | null>(null);
  const sidebarCollapsed = sidebarOverride ?? settingsQuery.data?.sidebarCollapsed ?? false;

  // 快捷输入条的默认通道也从设置来（设置里选了豆包客户端就默认走它）
  useEffect(() => {
    if (quickChannelTouched) return;
    const saved = settingsQuery.data?.defaultChannel;
    if (saved === "comfy" || saved === "doubao" || saved === "doubao-app") {
      setQuickChannel(saved);
    }
  }, [settingsQuery.data, quickChannelTouched]);

  // 界面自刷新：MCP server / 后台任务写完数据库 → 后端发 data-changed → 这里 invalidate。
  // 以前要切板或重启才看得见，因为前端不知道"另一个进程写了 SQLite"。
  //
  // 自己写库也会改文件，所以先记一笔本地写入时间：刚有 mutation 在跑/刚跑完就跳过，
  // 否则拖动节点、改标题这些操作会被自己的刷新打断。
  const lastLocalWriteRef = useRef(0);
  useEffect(() => {
    const cache = queryClient.getMutationCache();
    return cache.subscribe(() => {
      lastLocalWriteRef.current = Date.now();
    });
  }, [queryClient]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    let lastRefresh = 0;
    const onExternalChange = () => {
      if (disposed) return;
      const now = Date.now();
      // 本地刚写过（2.5s 内）→ 当成自己引起的抖动
      if (now - lastLocalWriteRef.current < 2500) return;
      // 外部连续写的时候别打成一串请求
      if (now - lastRefresh < 900) return;
      lastRefresh = now;
      void queryClient.invalidateQueries({ queryKey: ["boards"] });
      const currentBoardId = boardIdRef.current;
      if (currentBoardId) {
        void queryClient.invalidateQueries({ queryKey: ["board", currentBoardId] });
        void queryClient.invalidateQueries({ queryKey: ["conversation", currentBoardId] });
      }
    };
    // 注册失败不是致命问题：界面只是回到「要切板才刷新」的老行为
    void listen("data-changed", onExternalChange)
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch((error: unknown) => {
        console.error("[data-changed] 监听注册失败", error);
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [queryClient]);

  const toggleSidebar = useCallback(() => {
    const next = !(sidebarOverride ?? settingsQuery.data?.sidebarCollapsed ?? false);
    setSidebarOverride(next);
    void (async () => {
      try {
        const base =
          queryClient.getQueryData<AppSettings>(["settings"]) ?? (await api.getSettings());
        const saved: AppSettings = { ...base, sidebarCollapsed: next };
        await api.saveSettings(saved);
        queryClient.setQueryData<AppSettings>(["settings"], saved);
      } catch (error) {
        // 存不上不影响用：这一程仍然按新状态显示，只是下次启动回到旧值。
        showNotice(
          `侧边栏状态没存上:${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
      }
    })();
  }, [sidebarOverride, settingsQuery.data, queryClient, showNotice]);

  // --- derived board state ---------------------------------------------------
  const nodes = useMemo<CanvasNode[]>(() => {
    const raw = board.data?.nodes ?? [];
    if (overrides.size === 0) return raw;
    return raw.map((n) => {
      const o = overrides.get(n.id);
      return o ? { ...n, ...o } : n;
    });
  }, [board.data, overrides]);
  const edges = useMemo(() => board.data?.edges ?? [], [board.data]);
  const groups = useMemo<CanvasGroup[]>(() => {
    const raw = board.data?.groups ?? [];
    if (groupOverrides.size === 0) return raw;
    return raw.map((g) => {
      const o = groupOverrides.get(g.id);
      return o ? { ...g, ...o } : g;
    });
  }, [board.data, groupOverrides]);
  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const groupsRef = useRef(groups);
  groupsRef.current = groups;

  // Stacks: representative = highest stackOrder (then highest z).
  const stackMembers = useMemo(() => {
    const map = new Map<string, CanvasNode[]>();
    for (const node of nodes) {
      if (!node.stackId) continue;
      const list = map.get(node.stackId) ?? [];
      list.push(node);
      map.set(node.stackId, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.stackOrder - b.stackOrder || a.z - b.z);
    }
    return map;
  }, [nodes]);
  const repIdByNodeId = useMemo(() => {
    const map = new Map<string, string>();
    for (const node of nodes) map.set(node.id, node.id);
    for (const members of stackMembers.values()) {
      const rep = members[members.length - 1];
      if (!rep) continue;
      for (const member of members) map.set(member.id, rep.id);
    }
    return map;
  }, [nodes, stackMembers]);
  const visibleNodes = useMemo(
    () => nodes.filter((n) => repIdByNodeId.get(n.id) === n.id),
    [nodes, repIdByNodeId],
  );
  const stackCountByRep = useMemo(() => {
    const map = new Map<string, number>();
    for (const members of stackMembers.values()) {
      const rep = members[members.length - 1];
      if (rep) map.set(rep.id, members.length);
    }
    return map;
  }, [stackMembers]);

  const selectedNodes = useMemo(
    () =>
      selectedIds
        .map((id) => nodeById.get(id))
        .filter((n): n is CanvasNode => n !== undefined),
    [selectedIds, nodeById],
  );
  const selectedEdge = selectedEdgeId
    ? (edges.find((e) => e.id === selectedEdgeId) ?? null)
    : null;
  const selectionBBox = useMemo(
    () => boundsOf(selectedNodes),
    [selectedNodes],
  );
  const lightboxNode = lightbox ? (nodeById.get(lightbox.id) ?? null) : null;

  const expandIds = useCallback(
    (ids: string[]): string[] => {
      const out: string[] = [];
      for (const id of ids) {
        const node = nodeById.get(id);
        if (node?.stackId) {
          for (const member of stackMembers.get(node.stackId) ?? []) out.push(member.id);
        } else if (node) {
          out.push(id);
        }
      }
      return [...new Set(out)];
    },
    [nodeById, stackMembers],
  );

  // Prune selection entries that no longer exist or became hidden stack members.
  useEffect(() => {
    if (!board.data) return;
    setSelectedIds((prev) => {
      const next = prev.filter(
        (id) => nodeById.has(id) && repIdByNodeId.get(id) === id,
      );
      return next.length === prev.length ? prev : next;
    });
    if (selectedEdgeId && !edges.some((e) => e.id === selectedEdgeId)) {
      setSelectedEdgeId(null);
    }
  }, [board.data, nodeById, repIdByNodeId, edges, selectedEdgeId]);

  // --- undo / redo -------------------------------------------------------------
  const historyMapRef = useRef<Map<string, { undo: Snapshot[]; redo: Snapshot[] }>>(new Map());
  const pendingHistoryRef = useRef<Snapshot | null>(null);
  const boardRef = useRef(board.data);
  boardRef.current = board.data;
  const overridesRef = useRef(overrides);
  overridesRef.current = overrides;
  const groupOverridesRef = useRef(groupOverrides);
  groupOverridesRef.current = groupOverrides;

  const historyFor = (boardId: string) => {
    let history = historyMapRef.current.get(boardId);
    if (!history) {
      history = { undo: [], redo: [] };
      historyMapRef.current.set(boardId, history);
    }
    return history;
  };

  const pushHistory = useCallback(() => {
    const data = boardRef.current;
    const boardId = boardIdRef.current;
    if (!data || !boardId) return;
    const snap = snapshotOf(data);
    const history = historyFor(boardId);
    const stack = history.undo;
    const last = stack[stack.length - 1];
    if (last && JSON.stringify(last) === JSON.stringify(snap)) return;
    stack.push(snap);
    if (stack.length > 60) stack.shift();
    history.redo = [];
    setHistVersion((v) => v + 1);
  }, []);

  const commitPendingHistory = useCallback(() => {
    const pending = pendingHistoryRef.current;
    const boardId = boardIdRef.current;
    if (!pending || !boardId) return;
    pendingHistoryRef.current = null;
    const history = historyFor(boardId);
    const stack = history.undo;
    const last = stack[stack.length - 1];
    if (last && JSON.stringify(last) === JSON.stringify(pending)) return;
    stack.push(pending);
    if (stack.length > 60) stack.shift();
    history.redo = [];
    setHistVersion((v) => v + 1);
  }, []);

  // --- mutations ---------------------------------------------------------------
  const invalidateBoard = useCallback(
    (boardId: string) => queryClient.invalidateQueries({ queryKey: ["board", boardId] }),
    [queryClient],
  );
  const invalidateConversation = useCallback(
    (boardId: string) =>
      queryClient.invalidateQueries({ queryKey: ["conversation", boardId] }),
    [queryClient],
  );
  const onMutationError = useCallback(
    (error: Error) => {
      showNotice(`没保存上:${error.message}`, "error");
      const boardId = boardIdRef.current;
      if (boardId) void invalidateBoard(boardId);
    },
    [showNotice, invalidateBoard],
  );

  const updateNodeMutation = useMutation({
    mutationFn: (args: {
      id: string;
      title?: string;
      body?: string;
      status?: NodeStatus;
      locked?: boolean;
      pinColor?: string | null;
      checklist?: Record<string, "pass" | "fail" | "na"> | null;
    }) => {
      const boardId = captureBoard();
      return api.updateNode({ ...args, boardId }).then(() => boardId);
    },
    onError: onMutationError,
    onSuccess: (boardId) => void invalidateBoard(boardId),
  });
  const geometryMutation = useMutation({
    mutationFn: (items: { id: string; x: number; y: number; w: number; h: number; z?: number }[]) =>
      api.updateGeometry({ boardId: captureBoard(), items }),
    onError: onMutationError,
  });
  const deleteNodesMutation = useMutation({
    mutationFn: (ids: string[]) => {
      const boardId = captureBoard();
      return api.deleteNodes({ boardId, ids }).then(() => boardId);
    },
    onError: onMutationError,
    onSuccess: (boardId) => void invalidateBoard(boardId),
  });
  const duplicateMutation = useMutation({
    mutationFn: (args: { ids: string[]; dx: number; dy: number }) => {
      const boardId = captureBoard();
      return api.duplicateNodes({ ...args, boardId }).then((result) => ({ ...result, boardId }));
    },
    onError: onMutationError,
    onSuccess: (result) => {
      void invalidateBoard(result.boardId);
      if (boardIdRef.current === result.boardId) {
        setSelectedIds(result.ids);
        setSelectedEdgeId(null);
      }
    },
  });
  const createEdgeMutation = useMutation({
    mutationFn: (args: { fromId: string; toId: string; label: EdgeLabel }) => {
      const boardId = captureBoard();
      return api.createEdge({ ...args, boardId }).then((result) => ({ ...result, boardId }));
    },
    onError: onMutationError,
    onSuccess: (result) => {
      void invalidateBoard(result.boardId);
      if (boardIdRef.current === result.boardId) {
        setSelectedEdgeId(result.id);
        setSelectedIds([]);
      }
      showNotice(result.created ? "连线已建好,点连线可改关系标注" : "这两个节点已经连过了");
    },
  });
  const updateEdgeMutation = useMutation({
    mutationFn: (args: { id: string; label: EdgeLabel }) => {
      const boardId = captureBoard();
      return api.updateEdge({ ...args, boardId }).then(() => boardId);
    },
    onError: onMutationError,
    onSuccess: (boardId) => void invalidateBoard(boardId),
  });
  const deleteEdgeMutation = useMutation({
    mutationFn: (id: string) => {
      const boardId = captureBoard();
      return api.deleteEdge({ boardId, id }).then(() => boardId);
    },
    onError: onMutationError,
    onSuccess: (boardId) => void invalidateBoard(boardId),
  });
  const createTextMutation = useMutation({
    mutationFn: (args: {
      title: string;
      body: string;
      x: number;
      y: number;
      w: number;
      h: number;
      connectFromIds: string[];
    }) => {
      const boardId = captureBoard();
      return api.createTextNode({ ...args, boardId }).then((result) => ({ ...result, boardId }));
    },
    onError: onMutationError,
    onSuccess: (result) => {
      void invalidateBoard(result.boardId);
      if (boardIdRef.current === result.boardId) {
        setSelectedIds([result.id]);
        setSelectedEdgeId(null);
      }
    },
  });
  const createImageMutation = useMutation({
    mutationFn: (args: Omit<Parameters<typeof api.createImageNode>[0], "boardId">) => {
      const boardId = captureBoard();
      return api.createImageNode({ ...args, boardId }).then((result) => ({ ...result, boardId }));
    },
    onError: onMutationError,
    onSuccess: (result) => void invalidateBoard(result.boardId),
  });
  const createVideoMutation = useMutation({
    mutationFn: (args: Omit<Parameters<typeof api.createVideoNode>[0], "boardId">) => {
      const boardId = captureBoard();
      return api.createVideoNode({ ...args, boardId }).then((result) => ({ ...result, boardId }));
    },
    onError: onMutationError,
    onSuccess: (result) => void invalidateBoard(result.boardId),
  });
  const cancelTaskMutation = useMutation({
    mutationFn: (taskId: string) => {
      const boardId = captureBoard();
      return api.cancelTask({ boardId, taskId }).then(() => boardId);
    },
    onError: onMutationError,
    onSuccess: (boardId) => {
      void invalidateBoard(boardId);
      void invalidateConversation(boardId);
      showNotice("任务已取消");
    },
  });
  const retryTaskMutation = useMutation({
    mutationFn: (taskId: string) => {
      const boardId = captureBoard();
      return api.retryTask({ boardId, taskId, wake: true }).then((result) => ({ ...result, boardId }));
    },
    onError: onMutationError,
    onSuccess: (result) => {
      void invalidateBoard(result.boardId);
      void invalidateConversation(result.boardId);
      showNotice(
        result.wakeState === "notified"
          ? "已重新排队并通知未晞"
          : "已重新排队,回聊天说「按画布来」即可触发",
      );
    },
  });
  const createGroupMutation = useMutation({
    mutationFn: (args: Omit<Parameters<typeof api.createGroup>[0], "boardId">) => {
      const boardId = captureBoard();
      return api.createGroup({ ...args, boardId }).then(() => boardId);
    },
    onError: onMutationError,
    onSuccess: (boardId) => void invalidateBoard(boardId),
  });
  const updateGroupMutation = useMutation({
    mutationFn: (args: Omit<Parameters<typeof api.updateGroup>[0], "boardId">) => {
      const boardId = captureBoard();
      return api.updateGroup({ ...args, boardId }).then(() => boardId);
    },
    onError: onMutationError,
    onSuccess: (boardId) => void invalidateBoard(boardId),
  });
  const deleteGroupMutation = useMutation({
    mutationFn: (id: string) => {
      const boardId = captureBoard();
      return api.deleteGroup({ boardId, id }).then(() => boardId);
    },
    onError: onMutationError,
    onSuccess: (boardId) => void invalidateBoard(boardId),
  });
  const applyLayoutMutation = useMutation({
    mutationFn: (args: Omit<Parameters<typeof api.applyLayout>[0], "boardId">) => {
      const boardId = captureBoard();
      return api.applyLayout({ ...args, boardId }).then(() => boardId);
    },
    onError: onMutationError,
    onSuccess: (boardId) => void invalidateBoard(boardId),
  });
  const updateStackMutation = useMutation({
    mutationFn: (args: Omit<Parameters<typeof api.updateStack>[0], "boardId">) => {
      const boardId = captureBoard();
      return api.updateStack({ ...args, boardId }).then(() => boardId);
    },
    onError: onMutationError,
    onSuccess: (boardId) => void invalidateBoard(boardId),
  });
  const restoreMutation = useMutation({
    mutationFn: (snap: Snapshot) => {
      const boardId = captureBoard();
      return api.restoreBoard({ boardId, snapshot: snap }).then(() => boardId);
    },
    onError: onMutationError,
    onSuccess: (boardId) => void invalidateBoard(boardId),
  });
  const seedMutation = useMutation({
    mutationFn: () => {
      const boardId = captureBoard();
      return api.seedPreset({ boardId }).then(() => boardId);
    },
    onError: onMutationError,
    onSuccess: async (boardId) => {
      await invalidateBoard(boardId);
      if (boardIdRef.current !== boardId) return;
      const data = queryClient.getQueryData<Board>(["board", boardId]);
      if (data) {
        setVp(
          fitViewport(
            [...data.nodes, ...data.groups],
            sizeRef.current.width,
            sizeRef.current.height,
          ),
        );
      }
      showNotice("设定集已摆好,点「整理画布」可按左输入右结果排布");
    },
  });

  const applySnapshotOptimistic = useCallback(
    (snap: Snapshot) => {
      const boardId = boardIdRef.current;
      if (!boardId) return;
      queryClient.setQueryData<Board>(["board", boardId], (prev) => {
        const prevById = new Map((prev?.nodes ?? []).map((n) => [n.id, n]));
        return {
          nodes: snap.nodes.map((n) => ({
            ...n,
            taskId: n.taskId ?? null,
            prompt: n.prompt ?? null,
            ratio: n.ratio ?? null,
            refNodeIds: n.refNodeIds ?? [],
            checklist: n.checklist ?? null,
            durationSec: n.durationSec ?? null,
            posterBlobKey: n.posterBlobKey ?? null,
            generatedAt: n.generatedAt ?? null,
            thumbUrl: prevById.get(n.id)?.thumbUrl ?? null,
            originalUrl: prevById.get(n.id)?.originalUrl ?? null,
            posterUrl: prevById.get(n.id)?.posterUrl ?? null,
          })),
          edges: snap.edges,
          groups: snap.groups,
        };
      });
    },
    [queryClient],
  );

  const undo = useCallback(() => {
    const data = boardRef.current;
    const boardId = boardIdRef.current;
    if (!data || !boardId) return;
    const history = historyFor(boardId);
    const snap = history.undo.pop();
    if (!snap) return;
    history.redo.push(snapshotOf(data));
    setHistVersion((v) => v + 1);
    setSelectedIds([]);
    setSelectedEdgeId(null);
    setContextMenu(null);
    applySnapshotOptimistic(snap);
    restoreMutation.mutate(snap);
    showNotice("已撤销");
  }, [applySnapshotOptimistic, restoreMutation, showNotice]);

  const redo = useCallback(() => {
    const data = boardRef.current;
    const boardId = boardIdRef.current;
    if (!data || !boardId) return;
    const history = historyFor(boardId);
    const snap = history.redo.pop();
    if (!snap) return;
    history.undo.push(snapshotOf(data));
    setHistVersion((v) => v + 1);
    setSelectedIds([]);
    setSelectedEdgeId(null);
    applySnapshotOptimistic(snap);
    restoreMutation.mutate(snap);
    showNotice("已重做");
  }, [applySnapshotOptimistic, restoreMutation, showNotice]);

  const currentHistory = activeBoardId ? historyMapRef.current.get(activeBoardId) : undefined;
  const canUndo = histVersion >= 0 && (currentHistory?.undo.length ?? 0) > 0;
  const canRedo = histVersion >= 0 && (currentHistory?.redo.length ?? 0) > 0;

  const persistGeometry = useCallback(
    async (
      items: { id: string; x: number; y: number; w: number; h: number; z?: number }[],
      groupItem?: { id: string; x: number; y: number },
    ) => {
      const boardId = captureBoard();
      try {
        if (items.length > 0) await geometryMutation.mutateAsync(items);
        if (groupItem) await updateGroupMutation.mutateAsync(groupItem);
      } catch {
        // onError already surfaced the failure; overrides clear below and the
        // refetch restores the last saved geometry.
      }
      await invalidateBoard(boardId);
      setOverrides((prev) => {
        const next = new Map(prev);
        for (const item of items) next.delete(item.id);
        return next;
      });
      if (groupItem) {
        setGroupOverrides((prev) => {
          const next = new Map(prev);
          next.delete(groupItem.id);
          return next;
        });
      }
    },
    [geometryMutation, updateGroupMutation, invalidateBoard],
  );

  // --- viewport lifecycle ------------------------------------------------------
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      setSize({ width: el.clientWidth, height: el.clientHeight });
    });
    observer.observe(el);
    setSize({ width: el.clientWidth, height: el.clientHeight });
    return () => observer.disconnect();
  }, []);

  const vpBoardRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeBoardId || !board.data || size.width === 0) return;
    if (vpBoardRef.current === activeBoardId) return;
    vpBoardRef.current = activeBoardId;
    setVp(
      readStoredViewport(activeBoardId) ??
        initialViewport(
          [...board.data.nodes, ...board.data.groups],
          size.width,
          size.height,
        ),
    );
  }, [activeBoardId, board.data, size]);

  useEffect(() => {
    if (!activeBoardId || vpBoardRef.current !== activeBoardId) return;
    const timer = window.setTimeout(() => {
      try {
        localStorage.setItem(viewportStorageKey(activeBoardId), JSON.stringify(vp));
      } catch {
        // storage unavailable; viewport simply won't restore next time
      }
    }, 300);
    return () => window.clearTimeout(timer);
  }, [vp, activeBoardId]);

  useEffect(() => {
    const timer = window.setTimeout(() => setHintVisible(false), 10000);
    return () => window.clearTimeout(timer);
  }, []);

  const fitAll = useCallback(() => {
    setVp(
      fitViewport(
        [...nodesRef.current, ...groupsRef.current],
        sizeRef.current.width,
        sizeRef.current.height,
      ),
    );
  }, []);

  const zoomBy = useCallback((factor: number) => {
    const { width, height } = sizeRef.current;
    setVp((prev) => zoomAt(prev, width / 2, height / 2, prev.scale * factor));
  }, []);

  const centerOn = useCallback((rect: Rect, minScale = 0.55) => {
    const { width, height } = sizeRef.current;
    setVp((prev) => {
      const scale = clamp(Math.max(prev.scale, minScale), MIN_SCALE, 1.1);
      return {
        scale,
        x: width / 2 - (rect.x + rect.w / 2) * scale,
        y: height / 2 - (rect.y + rect.h / 2) * scale,
      };
    });
  }, []);

  // Wheel: plain scroll pans, Ctrl/Cmd + scroll (and trackpad pinch) zooms
  // at the cursor — the TapNow-style split. Non-passive so the page itself
  // never scrolls.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = el.getBoundingClientRect();
      const cx = event.clientX - rect.left;
      const cy = event.clientY - rect.top;
      const unit = event.deltaMode === 1 ? 33 : 1;
      // P011：滚轮直接缩放（原来滚轮是平移）。
      // 按住 Shift 保留横向平移，照顾触控板/横向滚轮的习惯。
      if (event.shiftKey && !event.ctrlKey && !event.metaKey) {
        setVp((prev) => ({
          ...prev,
          x: prev.x - event.deltaY * unit,
        }));
      } else {
        const factor = Math.exp(-event.deltaY * unit * 0.0016);
        setVp((prev) => zoomAt(prev, cx, cy, prev.scale * factor));
      }
      setHintVisible(false);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const viewportCenterWorld = useCallback(() => {
    const { width, height } = sizeRef.current;
    const current = vpRef.current;
    return {
      x: (width / 2 - current.x) / current.scale,
      y: (height / 2 - current.y) / current.scale,
    };
  }, []);

  // --- node operations -----------------------------------------------------------
  const openNode = useCallback((node: CanvasNode) => {
    if (node.kind === "image" || node.kind === "video") {
      setLightboxLoaded(false);
      setLightbox({ id: node.id, listIds: [node.id] });
    } else if (node.kind === "task") {
      setChatOpen(true);
    } else {
      setEditorError("");
      setEditor({
        mode: "edit",
        nodeId: node.id,
        kind: "text",
        title: node.title,
        body: node.body,
      });
    }
  }, []);

  const patchNodeOptimistic = useCallback(
    (id: string, patch: Partial<CanvasNode>) => {
      queryClient.setQueryData<Board>(["board"], (prev) =>
        prev
          ? { ...prev, nodes: prev.nodes.map((n) => (n.id === id ? { ...n, ...patch } : n)) }
          : prev,
      );
    },
    [queryClient],
  );

  const setNodeStatus = useCallback(
    (node: CanvasNode, status: NodeStatus) => {
      if (node.status === status) return;
      // P008 定稿纪律：一致性清单 8 项必须全部「通过」才允许标定稿。
      // 「不适用」也算没通过——锁定项要么确认符合，要么明确不适用于这张图。
      if (status === "final") {
        const total = CHECKLIST_ITEMS.length;
        const passed = CHECKLIST_ITEMS.filter(
          (item) => node.checklist?.[item] === "pass",
        ).length;
        if (passed < total) {
          const failed = CHECKLIST_ITEMS.filter(
            (item) => node.checklist?.[item] === "fail",
          ).length;
          const detail =
            failed > 0
              ? `有 ${failed} 项不通过，先改图`
              : `还有 ${total - passed} 项没核`;
          showNotice(`不能标定稿：清单 ${passed}/${total}，${detail}`, "error");
          setChecklistOpen(true);
          return;
        }
      }
      pushHistory();
      patchNodeOptimistic(node.id, { status });
      updateNodeMutation.mutate({ id: node.id, status });
      if (status === "final") {
        showNotice(`已定稿「${node.title}」：8 项锁定全过`);
      }
    },
    [
      pushHistory,
      patchNodeOptimistic,
      updateNodeMutation,
      showNotice,
    ],
  );

  const setNodeLocked = useCallback(
    (node: CanvasNode, locked: boolean) => {
      pushHistory();
      patchNodeOptimistic(node.id, { locked });
      updateNodeMutation.mutate({ id: node.id, locked });
      showNotice(locked ? `已锁定「${node.title}」,不会被误拖误删` : `已解锁「${node.title}」`);
    },
    [pushHistory, patchNodeOptimistic, updateNodeMutation, showNotice],
  );

  const setNodePin = useCallback(
    (node: CanvasNode, pinColor: string | null) => {
      pushHistory();
      patchNodeOptimistic(node.id, { pinColor });
      updateNodeMutation.mutate({ id: node.id, pinColor });
    },
    [pushHistory, patchNodeOptimistic, updateNodeMutation],
  );

  const deleteNodesByIds = useCallback(
    (repIds: string[]) => {
      const expanded = expandIds(repIds);
      const targets = expanded
        .map((id) => nodeById.get(id))
        .filter((n): n is CanvasNode => n !== undefined);
      const deletable = targets.filter((n) => !n.locked);
      const lockedCount = targets.length - deletable.length;
      if (deletable.length === 0) {
        showNotice("选中的节点已锁定,先解锁再删除", "error");
        return;
      }
      pushHistory();
      const ids = deletable.map((n) => n.id);
      queryClient.setQueryData<Board>(["board"], (prev) =>
        prev
          ? {
              ...prev,
              nodes: prev.nodes.filter((n) => !ids.includes(n.id)),
              edges: prev.edges.filter(
                (e) => !ids.includes(e.fromId) && !ids.includes(e.toId),
              ),
            }
          : prev,
      );
      setSelectedIds((prev) => prev.filter((id) => !repIds.includes(id)));
      setConfirmDeleteKey(null);
      setContextMenu(null);
      if (lightbox && ids.includes(lightbox.id)) setLightbox(null);
      if (galleryStackId && deletable.some((n) => n.stackId === galleryStackId)) {
        setGalleryStackId(null);
      }
      deleteNodesMutation.mutate(ids);
      showNotice(
        lockedCount > 0
          ? `已删除 ${deletable.length} 个节点,${lockedCount} 个已锁定的保留(Ctrl+Z 可撤销)`
          : `已删除 ${deletable.length} 个节点(Ctrl+Z 可撤销)`,
      );
    },
    [
      expandIds,
      nodeById,
      pushHistory,
      queryClient,
      lightbox,
      galleryStackId,
      deleteNodesMutation,
      showNotice,
    ],
  );

  const requestDeleteNode = useCallback(
    (node: CanvasNode) => {
      if (node.locked) {
        showNotice(`「${node.title}」已锁定,右键或长按解锁后再删除`, "error");
        return;
      }
      const key = `node:${node.id}`;
      if (confirmDeleteKey === key) {
        deleteNodesByIds([node.id]);
      } else {
        setConfirmDeleteKey(key);
        showNotice(
          node.stackId
            ? `再点一次删除,整叠 ${stackMembers.get(node.stackId)?.length ?? 1} 个节点一起删`
            : `再点一次删除「${node.title}」`,
        );
        window.setTimeout(() => setConfirmDeleteKey(null), 3200);
      }
    },
    [confirmDeleteKey, deleteNodesByIds, showNotice, stackMembers],
  );

  const downloadOriginal = useCallback(
    async (node: CanvasNode) => {
      // P009c：WebView2 里 <a download> 不会弹保存框，改用系统对话框 + Rust 拷贝。
      const blobKey = node.imageBlobKey ?? node.posterBlobKey;
      if (!blobKey) {
        showNotice("这张图的原图还没准备好", "error");
        return;
      }
      try {
        const dest = await save({
          defaultPath: nodeDownloadName(node),
          title: node.kind === "video" ? "保存原视频" : "保存原图",
        });
        if (!dest) return; // 用户取消
        await api.saveOriginalTo({
          boardId: activeBoardId as string,
          nodeId: node.id,
          dest,
        });
        showNotice(`原图已保存:${dest}`);
      } catch (err) {
        showNotice(
          `保存失败:${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
      }
    },
    [showNotice, activeBoardId],
  );

  const downloadMany = useCallback(
    async (repIds: string[]) => {
      const images = expandIds(repIds)
        .map((id) => nodeById.get(id))
        .filter(
          (n): n is CanvasNode =>
            n !== undefined && (n.kind === "image" || n.kind === "video"),
        );
      if (images.length === 0) {
        showNotice("选中里没有图片/视频节点", "error");
        return;
      }
      showNotice(`正在下载 ${images.length} 个原文件…`);
      for (const [index, node] of images.entries()) {
        if (index > 0) await new Promise((r) => window.setTimeout(r, 380));
        await downloadOriginal(node);
      }
    },
    [expandIds, nodeById, downloadOriginal, showNotice],
  );

  const duplicateByIds = useCallback(
    (repIds: string[], dx = 48, dy = 48) => {
      const expanded = expandIds(repIds);
      if (expanded.length === 0) return;
      pushHistory();
      duplicateMutation.mutate({ ids: expanded, dx, dy });
      showNotice(`已复制 ${expanded.length} 个节点`);
    },
    [expandIds, pushHistory, duplicateMutation, showNotice],
  );

  const stackSelection = useCallback(() => {
    if (selectedIds.length < 2) return;
    const expanded = expandIds(selectedIds);
    const members = expanded
      .map((id) => nodeById.get(id))
      .filter((n): n is CanvasNode => n !== undefined)
      .sort((a, b) => a.z - b.z);
    const anchor = selectedNodes.reduce((best, n) => (n.z > best.z ? n : best), selectedNodes[0] as CanvasNode);
    const stackId = crypto.randomUUID();
    pushHistory();
    updateStackMutation.mutate({
      assignments: members.map((member, index) => ({
        id: member.id,
        stackId,
        stackOrder: index,
        x: Math.round(anchor.x),
        y: Math.round(anchor.y),
      })),
    });
    setSelectedIds([anchor.id]);
    showNotice(`已堆叠 ${members.length} 个节点,点角标展开查看`);
  }, [selectedIds, expandIds, nodeById, selectedNodes, pushHistory, updateStackMutation, showNotice]);

  const unstack = useCallback(
    (stackId: string) => {
      const members = stackMembers.get(stackId) ?? [];
      if (members.length === 0) return;
      const anchor = members[members.length - 1] as CanvasNode;
      const cols = Math.ceil(Math.sqrt(members.length));
      let cursorX = anchor.x;
      let cursorY = anchor.y;
      let rowH = 0;
      const assignments = members.map((member, index) => {
        if (index > 0 && index % cols === 0) {
          cursorX = anchor.x;
          cursorY += rowH + 40;
          rowH = 0;
        }
        const pos = { x: Math.round(cursorX), y: Math.round(cursorY) };
        cursorX += member.w + 40;
        rowH = Math.max(rowH, member.h);
        return { id: member.id, stackId: null, stackOrder: 0, ...pos };
      });
      pushHistory();
      updateStackMutation.mutate({ assignments });
      setGalleryStackId(null);
      setSelectedIds(members.map((m) => m.id));
      showNotice(`已取消堆叠,${members.length} 个节点重新铺开`);
    },
    [stackMembers, pushHistory, updateStackMutation, showNotice],
  );

  const arrangeBoard = useCallback(() => {
    if (visibleNodes.length === 0) return;
    const items: ArrangeItem[] = visibleNodes.map((rep) => ({
      rep,
      members: rep.stackId ? (stackMembers.get(rep.stackId) ?? [rep]) : [rep],
    }));
    const layout = computeArrange(items, edges, groups, (nodeId) =>
      repIdByNodeId.get(nodeId) ?? null,
    );
    pushHistory();
    applyLayoutMutation.mutate({
      nodeUpdates: layout.nodeUpdates,
      groupUpserts: layout.groupUpserts,
      groupDeletes: layout.groupDeletes,
    });
    setSelectedIds([]);
    setSelectedEdgeId(null);
    setVp(fitViewport([layout.bounds], sizeRef.current.width, sizeRef.current.height));
    showNotice("已整理:左基准 → 中设定 → 右结果(Ctrl+Z 可撤销)");
  }, [
    visibleNodes,
    stackMembers,
    edges,
    groups,
    repIdByNodeId,
    pushHistory,
    applyLayoutMutation,
    showNotice,
  ]);

  const nodeActions = useMemo<NodeActions>(
    () => ({
      open: openNode,
      download: (node) => void downloadOriginal(node),
      duplicate: (node) => duplicateByIds([node.id]),
      requestDelete: requestDeleteNode,
      openGallery: (stackId) => setGalleryStackId(stackId),
    }),
    [openNode, downloadOriginal, duplicateByIds, requestDeleteNode],
  );

  // --- upload / create -----------------------------------------------------------
  const pendingUploadRef = useRef<{ atWorld: { x: number; y: number } | null; connectFromIds: string[] }>({
    atWorld: null,
    connectFromIds: [],
  });

  const processFiles = useCallback(
    async (
      files: File[],
      atWorld?: { x: number; y: number } | null,
      connectFromIds: string[] = [],
    ) => {
      const media = files.filter(
        (f) => f.type.startsWith("image/") || f.type.startsWith("video/"),
      );
      if (media.length === 0) {
        showNotice("只支持图片或视频文件", "error");
        return;
      }
      pushHistory();
      setUploading(media.length);
      let added = 0;
      let lastId: string | null = null;
      for (const [index, file] of media.entries()) {
        try {
          const isVideo = file.type.startsWith("video/");
          const limit = isVideo ? MAX_VIDEO_UPLOAD_BYTES : MAX_UPLOAD_BYTES;
          if (file.size > limit) {
            showNotice(
              `「${file.name}」超过 ${isVideo ? 40 : 25}MB,先压缩一下再传`,
              "error",
            );
            continue;
          }
          const center = atWorld ?? viewportCenterWorld();
          if (isVideo) {
            const probe = await probeVideo(file);
            const [originalBase64, posterBase64] = await Promise.all([
              blobToBase64(file),
              probe.poster ? blobToBase64(probe.poster) : Promise.resolve(undefined),
            ]);
            let w = 500;
            let mediaH = (w * probe.height) / probe.width;
            if (mediaH > 620) {
              mediaH = 620;
              w = (mediaH * probe.width) / probe.height;
            }
            if (w < 240) {
              w = 240;
              mediaH = (w * probe.height) / probe.width;
            }
            const h = Math.round(mediaH) + TITLE_STRIP;
            const result = await createVideoMutation.mutateAsync({
              title: file.name.replace(/\.[^.]+$/, "") || "未命名视频",
              filename: file.name,
              mime: file.type || "video/mp4",
              naturalW: probe.width,
              naturalH: probe.height,
              durationSec: probe.duration > 0 ? probe.duration : undefined,
              x: Math.round(center.x - w / 2 + index * 36),
              y: Math.round(center.y - h / 2 + index * 36),
              w: Math.round(w),
              h,
              originalBase64,
              posterBase64,
              posterMime: probe.poster?.type,
              connectFromIds,
            });
            added += 1;
            lastId = result.id;
            continue;
          }
          const bitmap = await createImageBitmap(file);
          const thumb = await makeThumbnail(bitmap);
          const [originalBase64, thumbBase64] = await Promise.all([
            blobToBase64(file),
            blobToBase64(thumb),
          ]);
          let w = 420;
          let imgH = (w * bitmap.height) / bitmap.width;
          if (imgH > 600) {
            imgH = 600;
            w = (imgH * bitmap.width) / bitmap.height;
          }
          if (w < 200) {
            w = 200;
            imgH = (w * bitmap.height) / bitmap.width;
          }
          const h = Math.round(imgH) + TITLE_STRIP;
          const result = await createImageMutation.mutateAsync({
            title: file.name.replace(/\.[^.]+$/, "") || "未命名图片",
            filename: file.name,
            mime: file.type || "image/png",
            naturalW: bitmap.width,
            naturalH: bitmap.height,
            x: Math.round(center.x - w / 2 + index * 36),
            y: Math.round(center.y - h / 2 + index * 36),
            w: Math.round(w),
            h,
            originalBase64,
            thumbBase64,
            thumbMime: thumb.type,
            connectFromIds,
          });
          bitmap.close();
          added += 1;
          lastId = result.id;
        } catch (error) {
          showNotice(
            `「${file.name}」没传上:${error instanceof Error ? error.message : "未知错误"}`,
            "error",
          );
        } finally {
          setUploading((count) => Math.max(0, count - 1));
        }
      }
      if (added > 0) {
        if (lastId) {
          setSelectedIds([lastId]);
          setSelectedEdgeId(null);
        }
        showNotice(
          connectFromIds.length > 0
            ? "新节点已接在选中节点右侧,连线建好"
            : added === 1
              ? "已放上画布,拖右侧圆点连到参考图上"
              : `已放上 ${added} 个节点`,
        );
      }
    },
    [
      pushHistory,
      createImageMutation,
      createVideoMutation,
      showNotice,
      viewportCenterWorld,
    ],
  );

  const openFilePicker = useCallback(
    (multiple: boolean, atWorld: { x: number; y: number } | null, connectFromIds: string[] = []) => {
      pendingUploadRef.current = { atWorld, connectFromIds };
      setFileMultiple(multiple);
      // Wait a tick so the multiple attribute updates before the picker opens.
      window.setTimeout(() => fileInputRef.current?.click(), 30);
    },
    [],
  );

  // P012b：从资产库拖到画布 —— **复制**一份，不是引用。
  // 新节点拿到自己的 <boardId>/<nodeId>.<ext>，所以改/删资产都不影响它。
  const dropAssetOnCanvas = useCallback(
    async (assetId: string, at: { x: number; y: number }) => {
      const boardId = boardIdRef.current;
      if (!boardId) return;
      const asset = queryClient
        .getQueryData<Asset[]>(["assets"])
        ?.find((item) => item.id === assetId);
      // 尺寸算法和 processFiles 一致：宽 420 起,高不超过 600,宽不小于 200,再加标题条
      const nw = asset?.naturalW && asset.naturalW > 0 ? asset.naturalW : 1024;
      const nh = asset?.naturalH && asset.naturalH > 0 ? asset.naturalH : 1024;
      let w = 420;
      let imgH = (w * nh) / nw;
      if (imgH > 600) {
        imgH = 600;
        w = (imgH * nw) / nh;
      }
      if (w < 200) {
        w = 200;
        imgH = (w * nh) / nw;
      }
      const h = Math.round(imgH) + TITLE_STRIP;
      pushHistory();
      try {
        const { id: nodeId } = await api.addAssetToBoard({
          boardId,
          assetId,
          x: Math.round(at.x - w / 2),
          y: Math.round(at.y - h / 2),
          w: Math.round(w),
          h,
          connectFromIds: [],
        });
        await invalidateBoard(boardId);
        setSelectedIds([nodeId]);
        setSelectedEdgeId(null);
        showNotice("资产已复制到画布:改资产不影响这个节点");
      } catch (error) {
        showNotice(
          `没放上:${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
      }
    },
    [queryClient, pushHistory, invalidateBoard, showNotice],
  );

  const openTextEditor = useCallback(
    (atWorld: { x: number; y: number } | null, connectFromIds: string[] = [], title = "") => {
      setEditorError("");
      setEditor({ mode: "create-text", title, body: "", atWorld, connectFromIds });
    },
    [],
  );

  // P012c：卡片右侧的加号 —— 点一下弹出「引用该节点生成」。
  // 浮层位置按卡片右侧边缘换算成屏幕坐标（和选中节点的 + 菜单同一套做法）。
  // 不用 useCallback：它读 toScreen（依赖 vp），普通函数每次渲染重建最不容易出现旧闭包。
  const openQuickGen = (nodeId: string) => {
    const node = nodeById.get(nodeId);
    if (!node) return;
    const anchor = toScreen(node.x + node.w, node.y + node.h / 2);
    setQuickGen({ nodeId, sx: Math.round(anchor.x + 14), sy: Math.round(anchor.y) });
  };

  const runQuickGen = async (node: CanvasNode) => {
    const boardId = boardIdRef.current;
    setQuickGen(null);
    if (!boardId) return;
    // 提示词沿用这张卡片自带的：生成结果节点带着当时的 prompt，图文节点带着正文；
    // 都没有就退回标题（至少比空着强，用户可以在对话里改）。
    const prompt = node.prompt?.trim() || node.body.trim() || node.title;
    setQuickGenBusy(true);
    try {
      pushHistory();
      await api.sendMessage({
        boardId,
        body: prompt,
        refNodeIds: [node.id],
        mode: "image",
        ratio: "1:1",
        count: 1,
        durationTier: "medium",
        wake: true,
        // 关键：告诉后端从哪张卡片发起的，任务节点才会长在它右边
        anchorNodeId: node.id,
      });
      await invalidateBoard(boardId);
      await invalidateConversation(boardId);
      showNotice("已从这张卡片发起图片生成，新卡片长在它右边");
    } catch (error) {
      showNotice(
        `没发起生成:${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
    } finally {
      setQuickGenBusy(false);
    }
  };

  // P012d：快捷输入条提交。走和对话抽屉同一条链路（api.sendMessage），
  // 所以对话记录、任务状态、结果落位全都复用，不另起一套。
  const submitComposer = async (text: string) => {
    const boardId = boardIdRef.current;
    // 用提交这一刻的选中，而不是弹出时的快照（中间可能换过卡片）
    const refIds = [...selectedIdsRef.current];
    const body = text.trim();
    if (!boardId || !body) return;
    // 恰好选中一张卡片 → 新卡片长在它右边（和卡片加号一致）；
    // 选了好几张或没选 → 按对话式落位，不猜。
    const anchorId = refIds.length === 1 ? refIds[0] : undefined;
    setComposerOpen(false);
    setComposerBusy(true);
    try {
      pushHistory();
      await api.sendMessage({
        boardId,
        body,
        refNodeIds: refIds,
        mode: "image",
        ratio: "1:1",
        count: 1,
        durationTier: "medium",
        wake: true,
        channel: quickChannel,
        anchorNodeId: anchorId,
      });
      await invalidateBoard(boardId);
      await invalidateConversation(boardId);
      showNotice(anchorId ? "已发起生成，新卡片长在选中卡片右边" : "已发起生成");
    } catch (error) {
      showNotice(
        `没发起生成:${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
    } finally {
      setComposerBusy(false);
    }
  };

  // Internal clipboard for Ctrl/Cmd+C/V node copy-paste.
  const clipboardRef = useRef<string[]>([]);
  const pasteCountRef = useRef(0);

  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      if (editor || lightbox || helpOpen || searchOpen) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
      const clipboard = event.clipboardData;
      const files = Array.from(clipboard?.files ?? []);
      // 截图工具复制的是**位图**，在 WebView2 里常常只出现在 items 里、files 为空。
      // 空间版只读 files，桌面端补一条兜底（只增不改位，不影响原有行为）。
      if (files.length === 0 && clipboard) {
        for (const item of Array.from(clipboard.items ?? [])) {
          if (item.kind === "file" && item.type.startsWith("image/")) {
            const file = item.getAsFile();
            if (file) files.push(file);
          }
        }
      }
      if (files.length > 0) {
        event.preventDefault();
        void processFiles(files);
        return;
      }
      if (clipboardRef.current.length > 0) {
        event.preventDefault();
        pasteCountRef.current += 1;
        duplicateByIds(
          clipboardRef.current,
          56 * pasteCountRef.current,
          56 * pasteCountRef.current,
        );
      }
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [editor, lightbox, helpOpen, searchOpen, processFiles, duplicateByIds]);

  // --- keyboard ------------------------------------------------------------------
  const spaceHeldRef = useRef(false);
  // P012d：按下空格的那一刻记一笔，鼠标移动超过 3px 就判定为平移（老手感），
  // 松开空格时还没动过才算「想打字」。
  const spacePressRef = useRef<{ moved: boolean; x: number; y: number } | null>(null);
  const lastPointerRef = useRef({ x: 0, y: 0 });
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const inField =
        target !== null && (target.tagName === "INPUT" || target.tagName === "TEXTAREA");
      const mod = event.ctrlKey || event.metaKey;

      if (event.key === "Escape") {
        // P012d：快捷输入条开着时，Esc 先关它
        if (composerOpen) setComposerOpen(false);
        else if (chatOpen && !contextMenu && !addMenu) setChatOpen(false);
        else if (contextMenu) setContextMenu(null);
        else if (addMenu) setAddMenu(null);
        else if (plusMenuOpen) setPlusMenuOpen(false);
        else if (quickGen) setQuickGen(null);
        else if (searchOpen) setSearchOpen(false);
        else if (galleryStackId) setGalleryStackId(null);
        else if (lightbox) setLightbox(null);
        else if (editor) setEditor(null);
        else if (groupDialog) setGroupDialog(null);
        else if (helpOpen) setHelpOpen(false);
        else {
          setSelectedIds([]);
          setSelectedEdgeId(null);
        }
        return;
      }
      if (inField) return;
      if (editor || lightbox || helpOpen || groupDialog || galleryStackId) return;

      if (mod && event.key.toLowerCase() === "f") {
        event.preventDefault();
        setSearchOpen(true);
        return;
      }
      if (searchOpen) return;
      if (mod && event.key.toLowerCase() === "z") {
        event.preventDefault();
        if (event.shiftKey) redo();
        else undo();
        return;
      }
      if (mod && event.key.toLowerCase() === "y") {
        event.preventDefault();
        redo();
        return;
      }
      if (mod && event.key.toLowerCase() === "c") {
        if (selectedIds.length > 0) {
          clipboardRef.current = [...selectedIds];
          pasteCountRef.current = 0;
          showNotice(`已复制 ${selectedIds.length} 个节点,Ctrl+V 粘贴`);
        }
        return;
      }
      if (mod) return;

      if (event.key === " " && !event.repeat) {
        spaceHeldRef.current = true;
        // P012d：记下按下的位置，松手时据此判断「平移」还是「想打字」
        spacePressRef.current = {
          moved: false,
          x: lastPointerRef.current.x,
          y: lastPointerRef.current.y,
        };
        return;
      }
      if ((event.key === "Delete" || event.key === "Backspace") && (selectedIds.length > 0 || selectedEdgeId)) {
        event.preventDefault();
        if (selectedIds.length > 0) {
          deleteNodesByIds(selectedIds);
        } else if (selectedEdgeId) {
          pushHistory();
          deleteEdgeMutation.mutate(selectedEdgeId);
          setSelectedEdgeId(null);
          showNotice("连线已删除(Ctrl+Z 可撤销)");
        }
      } else if (event.key === "+" || event.key === "=") {
        zoomBy(1.25);
      } else if (event.key === "-") {
        zoomBy(0.8);
      } else if (event.key.toLowerCase() === "f") {
        fitAll();
      } else if (event.key.toLowerCase() === "m") {
        setMinimapOn((v) => !v);
      } else if (event.key.toLowerCase() === "n") {
        const center = viewportCenterWorld();
        const { width, height } = sizeRef.current;
        setAddMenu({ sx: width / 2 - 110, sy: height / 2 - 90, wx: center.x, wy: center.y });
      } else if (event.key.toLowerCase() === "t") {
        openTextEditor(viewportCenterWorld());
      } else if (event.key.toLowerCase() === "i") {
        openFilePicker(false, viewportCenterWorld());
      } else if (event.key === "?") {
        setHelpOpen(true);
      } else if (event.key.toLowerCase() === "c") {
        setChatOpen((v) => !v);
      } else if (event.key.toLowerCase() === "v") {
        setTool("select");
      } else if (event.key.toLowerCase() === "h") {
        setTool("hand");
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key !== " ") return;
      spaceHeldRef.current = false;
      const press = spacePressRef.current;
      spacePressRef.current = null;
      // P012d：松手时没拖动过，才算「按住空格想输入」，弹快捷输入条。
      // 拖过了说明是在平移画布（老手感），什么都不做。
      if (!press || press.moved) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
      // 有浮层开着就别弹（对话抽屉、设置、新建/改名对话框、已经在输入的输入条）
      if (
        editor ||
        lightbox ||
        helpOpen ||
        groupDialog ||
        galleryStackId ||
        chatOpen ||
        settingsOpen ||
        boardDialog ||
        composerOpen
      ) {
        return;
      }
      const active = document.activeElement as HTMLElement | null;
      if (
        active &&
        active !== document.body &&
        (active.tagName === "INPUT" ||
          active.tagName === "TEXTAREA" ||
          active.isContentEditable)
      ) {
        return;
      }
      // 只标记「打开」；参考图由当前选中实时派生，换选卡片时缩略图会跟着换
      setComposerOpen(true);
      setHintVisible(false);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [
    chatOpen,
    settingsOpen,
    boardDialog,
    contextMenu,
    addMenu,
    plusMenuOpen,
    quickGen,
    composerOpen,
    searchOpen,
    galleryStackId,
    lightbox,
    editor,
    groupDialog,
    helpOpen,
    selectedIds,
    selectedEdgeId,
    undo,
    redo,
    showNotice,
    deleteNodesByIds,
    pushHistory,
    deleteEdgeMutation,
    zoomBy,
    fitAll,
    viewportCenterWorld,
    openTextEditor,
    openFilePicker,
  ]);

  // --- pointer gestures ------------------------------------------------------------
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  const gestureRef = useRef<Gesture | null>(null);
  const lastTapRef = useRef<{ nodeId: string; time: number } | null>(null);
  const lastEmptyTapRef = useRef<{ time: number; x: number; y: number } | null>(null);
  const longPressTimer = useRef<number | undefined>(undefined);
  const rightDragMovedAt = useRef(0);

  const eventPos = (event: ReactPointerEvent) => {
    const rect = containerRef.current?.getBoundingClientRect();
    return {
      x: event.clientX - (rect?.left ?? 0),
      y: event.clientY - (rect?.top ?? 0),
    };
  };

  const toWorld = useCallback((sx: number, sy: number) => {
    const current = vpRef.current;
    return {
      x: (sx - current.x) / current.scale,
      y: (sy - current.y) / current.scale,
    };
  }, []);

  const visibleAtWorld = useCallback(
    (wx: number, wy: number, excludeId?: string) => {
      const sorted = [...visibleNodes].sort((a, b) => b.z - a.z);
      return (
        sorted.find(
          (n) =>
            n.id !== excludeId &&
            wx >= n.x &&
            wx <= n.x + n.w &&
            wy >= n.y &&
            wy <= n.y + n.h,
        ) ?? null
      );
    },
    [visibleNodes],
  );

  const clearLongPress = () => window.clearTimeout(longPressTimer.current);

  const armLongPress = (pos: { x: number; y: number }, nodeId: string | null) => {
    clearLongPress();
    longPressTimer.current = window.setTimeout(() => {
      const gesture = gestureRef.current;
      if (!gesture || (gesture.mode !== "drag" && gesture.mode !== "pan" && gesture.mode !== "box")) return;
      if (gesture.moved) return;
      gestureRef.current = null;
      const world = toWorld(pos.x, pos.y);
      navigator.vibrate?.(12);
      if (nodeId) {
        setSelectedIds([nodeId]);
        setSelectedEdgeId(null);
        setContextMenu({ sx: pos.x, sy: pos.y, wx: world.x, wy: world.y, nodeId, groupId: null });
      } else {
        setAddMenu({ sx: pos.x, sy: pos.y, wx: world.x, wy: world.y });
      }
    }, 520);
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest("[data-canvas-ui]")) return;
    const pos = eventPos(event);
    pointersRef.current.set(event.pointerId, pos);
    try {
      containerRef.current?.setPointerCapture(event.pointerId);
    } catch {
      // capture is best-effort; move/up still land on the container
    }
    setHintVisible(false);
    setAddMenu(null);
    setContextMenu(null);
    setPlusMenuOpen(false);
    setQuickGen(null);

    if (pointersRef.current.size === 2) {
      clearLongPress();
      const gesture = gestureRef.current;
      if (gesture?.mode === "drag" || gesture?.mode === "resize" || gesture?.mode === "groupDrag") {
        setOverrides(new Map());
        setGroupOverrides(new Map());
        pendingHistoryRef.current = null;
      }
      setConnectDrag(null);
      setBoxRect(null);
      setGuides({ x: null, y: null });
      const [p1, p2] = [...pointersRef.current.entries()];
      if (p1 && p2) {
        const mid = { x: (p1[1].x + p2[1].x) / 2, y: (p1[1].y + p2[1].y) / 2 };
        gestureRef.current = {
          mode: "pinch",
          ids: [p1[0], p2[0]],
          startDist: Math.max(1, Math.hypot(p1[1].x - p2[1].x, p1[1].y - p2[1].y)),
          worldMid: toWorld(mid.x, mid.y),
          vpStart: vpRef.current,
        };
      }
      return;
    }
    if (pointersRef.current.size > 2) return;

    const target = event.target as HTMLElement;
    const portEl = target.closest<HTMLElement>("[data-port-for]");
    const resizeEl = target.closest<HTMLElement>("[data-resize-corner]");
    const groupTitleEl = target.closest<HTMLElement>("[data-group-title]");
    const nodeEl = target.closest<HTMLElement>("[data-node-id]");
    const edgeEl = target.closest<HTMLElement>("[data-edge-id]");
    const world = toWorld(pos.x, pos.y);
    const panButton = event.button === 1 || event.button === 2 || spaceHeldRef.current;

    if (portEl?.dataset.portFor && !panButton) {
      const fromId = portEl.dataset.portFor;
      if (!selectedIds.includes(fromId)) {
        setSelectedIds([fromId]);
        setSelectedEdgeId(null);
      }
      // P012c：端口点一下 = 引用该节点生成（弹菜单）；按住拖 = 照旧连线。
      // 两者的区分放在 pointerup：移动不超过 4px 算点击。
      gestureRef.current = {
        mode: "connect",
        pointerId: event.pointerId,
        fromId,
        startX: pos.x,
        startY: pos.y,
        moved: false,
      };
      setConnectDrag({ fromId, wx: world.x, wy: world.y, hoverId: null });
      return;
    }

    if (resizeEl?.dataset.nodeId && resizeEl.dataset.resizeCorner && !panButton) {
      const node = nodeById.get(resizeEl.dataset.nodeId);
      if (node && !node.locked) {
        pendingHistoryRef.current = boardRef.current ? snapshotOf(boardRef.current) : null;
        gestureRef.current = {
          mode: "resize",
          pointerId: event.pointerId,
          nodeId: node.id,
          corner: resizeEl.dataset.resizeCorner,
          startWX: world.x,
          startWY: world.y,
          orig: { x: node.x, y: node.y, w: node.w, h: node.h, z: node.z },
          isImage: node.kind !== "text",
          moved: false,
        };
        return;
      }
    }

    if (groupTitleEl?.dataset.groupTitle && !panButton) {
      const group = groupsRef.current.find((g) => g.id === groupTitleEl.dataset.groupTitle);
      if (group) {
        pendingHistoryRef.current = boardRef.current ? snapshotOf(boardRef.current) : null;
        const orig = new Map<string, Geom>();
        for (const node of nodesRef.current) {
          if (node.groupId === group.id) {
            orig.set(node.id, { x: node.x, y: node.y, w: node.w, h: node.h, z: node.z });
          }
        }
        gestureRef.current = {
          mode: "groupDrag",
          pointerId: event.pointerId,
          groupId: group.id,
          startSX: pos.x,
          startSY: pos.y,
          origGroup: { x: group.x, y: group.y, w: group.w, h: group.h },
          orig,
          moved: false,
        };
        return;
      }
    }

    if (nodeEl?.dataset.nodeId && !panButton) {
      const node = nodeById.get(nodeEl.dataset.nodeId);
      if (node) {
        if (event.shiftKey && event.pointerType === "mouse") {
          setSelectedIds((prev) =>
            prev.includes(node.id) ? prev.filter((id) => id !== node.id) : [...prev, node.id],
          );
          setSelectedEdgeId(null);
          gestureRef.current = null;
          return;
        }
        const wasSelected = selectedIds.includes(node.id);
        const nextSelection = wasSelected ? selectedIds : [node.id];
        if (!wasSelected) {
          setSelectedIds(nextSelection);
          setSelectedEdgeId(null);
        }
        setConfirmDeleteKey(null);
        pendingHistoryRef.current = boardRef.current ? snapshotOf(boardRef.current) : null;
        const expanded = expandIds(nextSelection);
        const maxZ = Math.max(0, ...nodesRef.current.map((n) => n.z));
        const orig = new Map<string, Geom>();
        let zBump = 1;
        for (const id of expanded) {
          const member = nodeById.get(id);
          if (!member || member.locked) continue;
          orig.set(id, {
            x: member.x,
            y: member.y,
            w: member.w,
            h: member.h,
            z: member.z >= maxZ ? member.z : maxZ + zBump++,
          });
        }
        const bbox = boundsOf(
          nextSelection
            .map((id) => nodeById.get(id))
            .filter((n): n is CanvasNode => n !== undefined),
        ) ?? { x: node.x, y: node.y, w: node.w, h: node.h };
        gestureRef.current = {
          mode: "drag",
          pointerId: event.pointerId,
          nodeId: node.id,
          startSX: pos.x,
          startSY: pos.y,
          orig,
          bbox,
          moved: false,
          downTime: Date.now(),
          wasSelected,
        };
        if (event.pointerType === "touch") armLongPress(pos, node.id);
        return;
      }
    }

    // Empty canvas (or an edge): box-select in select tool with a mouse,
    // otherwise pan. Touch pans in hand tool, box-selects in select tool.
    const wantBox =
      !panButton &&
      tool === "select" &&
      (event.pointerType === "mouse" || event.pointerType === "pen" || event.pointerType === "touch");
    if (wantBox && !edgeEl) {
      gestureRef.current = {
        mode: "box",
        pointerId: event.pointerId,
        startX: pos.x,
        startY: pos.y,
        moved: false,
        downEdgeId: null,
        additive: event.shiftKey,
      };
      if (event.pointerType === "touch") armLongPress(pos, null);
      return;
    }
    gestureRef.current = {
      mode: "pan",
      pointerId: event.pointerId,
      startX: pos.x,
      startY: pos.y,
      vpStart: vpRef.current,
      moved: false,
      downEdgeId: edgeEl?.dataset.edgeId ?? null,
      downEmpty: !edgeEl && !nodeEl,
    };
    if (event.pointerType === "touch" && !edgeEl && !nodeEl) armLongPress(pos, null);
  };

  const snapDelta = useCallback(
    (bbox: Rect, dx: number, dy: number, movingIds: Set<string>) => {
      if (!snapOn) return { dx, dy, guideX: null as number | null, guideY: null as number | null };
      const scale = vpRef.current.scale;
      const threshold = 9 / scale;
      const moved = { x: bbox.x + dx, y: bbox.y + dy, w: bbox.w, h: bbox.h };
      const xAnchors = [moved.x, moved.x + moved.w / 2, moved.x + moved.w];
      const yAnchors = [moved.y, moved.y + moved.h / 2, moved.y + moved.h];
      let bestX: { adjust: number; line: number } | null = null;
      let bestY: { adjust: number; line: number } | null = null;
      for (const other of visibleNodes) {
        if (movingIds.has(other.id)) continue;
        for (const line of [other.x, other.x + other.w / 2, other.x + other.w]) {
          for (const anchor of xAnchors) {
            const adjust = line - anchor;
            if (Math.abs(adjust) <= threshold && (!bestX || Math.abs(adjust) < Math.abs(bestX.adjust))) {
              bestX = { adjust, line };
            }
          }
        }
        for (const line of [other.y, other.y + other.h / 2, other.y + other.h]) {
          for (const anchor of yAnchors) {
            const adjust = line - anchor;
            if (Math.abs(adjust) <= threshold && (!bestY || Math.abs(adjust) < Math.abs(bestY.adjust))) {
              bestY = { adjust, line };
            }
          }
        }
      }
      let nextDx = dx;
      let nextDy = dy;
      if (bestX) nextDx += bestX.adjust;
      else nextDx = Math.round((bbox.x + dx) / 20) * 20 - bbox.x;
      if (bestY) nextDy += bestY.adjust;
      else nextDy = Math.round((bbox.y + dy) / 20) * 20 - bbox.y;
      return {
        dx: nextDx,
        dy: nextDy,
        guideX: bestX ? bestX.line : null,
        guideY: bestY ? bestY.line : null,
      };
    },
    [snapOn, visibleNodes],
  );

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const pos = eventPos(event);
    lastPointerRef.current = pos;
    // P012d：按住空格期间动过 3px 以上 = 在平移，不再是「想打字」
    const spacePress = spacePressRef.current;
    if (
      spacePress &&
      !spacePress.moved &&
      Math.hypot(pos.x - spacePress.x, pos.y - spacePress.y) > 3
    ) {
      spacePress.moved = true;
    }
    if (pointersRef.current.has(event.pointerId)) {
      pointersRef.current.set(event.pointerId, pos);
    }
    const gesture = gestureRef.current;
    if (!gesture) return;
    const current = vpRef.current;

    if (gesture.mode === "pinch") {
      const p1 = pointersRef.current.get(gesture.ids[0]);
      const p2 = pointersRef.current.get(gesture.ids[1]);
      if (!p1 || !p2) return;
      const dist = Math.max(1, Math.hypot(p1.x - p2.x, p1.y - p2.y));
      const mid = { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };
      const scale = clamp(
        gesture.vpStart.scale * (dist / gesture.startDist),
        MIN_SCALE,
        MAX_SCALE,
      );
      setVp({
        scale,
        x: mid.x - gesture.worldMid.x * scale,
        y: mid.y - gesture.worldMid.y * scale,
      });
      return;
    }

    if (gesture.pointerId !== event.pointerId) return;
    const world = toWorld(pos.x, pos.y);

    if (gesture.mode === "pan") {
      const dx = pos.x - gesture.startX;
      const dy = pos.y - gesture.startY;
      if (Math.hypot(dx, dy) > 4) {
        gesture.moved = true;
        clearLongPress();
        if (event.buttons === 2) rightDragMovedAt.current = Date.now();
      }
      if (gesture.moved) {
        setVp({ ...gesture.vpStart, x: gesture.vpStart.x + dx, y: gesture.vpStart.y + dy });
      }
    } else if (gesture.mode === "box") {
      const dx = pos.x - gesture.startX;
      const dy = pos.y - gesture.startY;
      if (Math.hypot(dx, dy) > 5) {
        gesture.moved = true;
        clearLongPress();
      }
      if (gesture.moved) {
        setBoxRect({
          x: Math.min(gesture.startX, pos.x),
          y: Math.min(gesture.startY, pos.y),
          w: Math.abs(dx),
          h: Math.abs(dy),
        });
      }
    } else if (gesture.mode === "drag") {
      const rawDx = (pos.x - gesture.startSX) / current.scale;
      const rawDy = (pos.y - gesture.startSY) / current.scale;
      if (Math.hypot(pos.x - gesture.startSX, pos.y - gesture.startSY) > 5) {
        if (!gesture.moved) commitPendingHistory();
        gesture.moved = true;
        clearLongPress();
      }
      if (gesture.moved && gesture.orig.size > 0) {
        const snapped = snapDelta(gesture.bbox, rawDx, rawDy, new Set(gesture.orig.keys()));
        setGuides({ x: snapped.guideX, y: snapped.guideY });
        setOverrides((prev) => {
          const next = new Map(prev);
          for (const [id, orig] of gesture.orig) {
            next.set(id, { ...orig, x: orig.x + snapped.dx, y: orig.y + snapped.dy });
          }
          return next;
        });
      }
    } else if (gesture.mode === "groupDrag") {
      const rawDx = (pos.x - gesture.startSX) / current.scale;
      const rawDy = (pos.y - gesture.startSY) / current.scale;
      if (Math.hypot(pos.x - gesture.startSX, pos.y - gesture.startSY) > 5) {
        if (!gesture.moved) commitPendingHistory();
        gesture.moved = true;
      }
      if (gesture.moved) {
        const snapped = snapDelta(gesture.origGroup, rawDx, rawDy, new Set(gesture.orig.keys()));
        setGuides({ x: snapped.guideX, y: snapped.guideY });
        setGroupOverrides((prev) => {
          const next = new Map(prev);
          next.set(gesture.groupId, {
            ...gesture.origGroup,
            x: gesture.origGroup.x + snapped.dx,
            y: gesture.origGroup.y + snapped.dy,
          });
          return next;
        });
        setOverrides((prev) => {
          const next = new Map(prev);
          for (const [id, orig] of gesture.orig) {
            next.set(id, { ...orig, x: orig.x + snapped.dx, y: orig.y + snapped.dy });
          }
          return next;
        });
      }
    } else if (gesture.mode === "resize") {
      const dx = world.x - gesture.startWX;
      const dy = world.y - gesture.startWY;
      const { orig, corner } = gesture;
      if (Math.abs(dx) + Math.abs(dy) > 2 && !gesture.moved) {
        gesture.moved = true;
        commitPendingHistory();
      }
      let geom: Geom;
      if (gesture.isImage) {
        const aspect = (orig.h - TITLE_STRIP) / orig.w;
        let newW = corner.includes("e") ? orig.w + dx : orig.w - dx;
        const newImgH = corner.includes("s")
          ? orig.h - TITLE_STRIP + dy
          : orig.h - TITLE_STRIP - dy;
        if (
          Math.abs(newImgH / (orig.h - TITLE_STRIP) - 1) >
          Math.abs(newW / orig.w - 1)
        ) {
          newW = newImgH / aspect;
        }
        newW = clamp(newW, 110, 2400);
        const newH = newW * aspect + TITLE_STRIP;
        geom = {
          x: corner.includes("w") ? orig.x + orig.w - newW : orig.x,
          y: corner.includes("n") ? orig.y + orig.h - newH : orig.y,
          w: newW,
          h: newH,
          z: orig.z,
        };
      } else {
        const w = clamp(corner.includes("e") ? orig.w + dx : orig.w - dx, 160, 2400);
        const h = clamp(corner.includes("s") ? orig.h + dy : orig.h - dy, 90, 2400);
        geom = {
          x: corner.includes("w") ? orig.x + orig.w - w : orig.x,
          y: corner.includes("n") ? orig.y + orig.h - h : orig.y,
          w,
          h,
          z: orig.z,
        };
      }
      setOverrides((prev) => {
        const next = new Map(prev);
        next.set(gesture.nodeId, geom);
        return next;
      });
    } else if (gesture.mode === "connect") {
      if (!gesture.moved && Math.hypot(pos.x - gesture.startX, pos.y - gesture.startY) > 4) {
        gesture.moved = true;
      }
      const hover = visibleAtWorld(world.x, world.y, gesture.fromId);
      setConnectDrag({
        fromId: gesture.fromId,
        wx: world.x,
        wy: world.y,
        hoverId: hover?.id ?? null,
      });
    }
  };

  const handleEmptyClick = (pos: { x: number; y: number }) => {
    const now = Date.now();
    const last = lastEmptyTapRef.current;
    if (last && now - last.time < 380 && Math.hypot(pos.x - last.x, pos.y - last.y) < 28) {
      lastEmptyTapRef.current = null;
      const world = toWorld(pos.x, pos.y);
      setAddMenu({ sx: pos.x, sy: pos.y, wx: world.x, wy: world.y });
      return;
    }
    lastEmptyTapRef.current = { time: now, x: pos.x, y: pos.y };
    setSelectedIds([]);
    setSelectedEdgeId(null);
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const pos = eventPos(event);
    pointersRef.current.delete(event.pointerId);
    clearLongPress();
    const gesture = gestureRef.current;
    if (!gesture) return;

    if (gesture.mode === "pinch") {
      if (pointersRef.current.size === 1) {
        const remaining = [...pointersRef.current.entries()][0];
        if (remaining) {
          gestureRef.current = {
            mode: "pan",
            pointerId: remaining[0],
            startX: remaining[1].x,
            startY: remaining[1].y,
            vpStart: vpRef.current,
            moved: true,
            downEdgeId: null,
            downEmpty: false,
          };
          return;
        }
      }
      gestureRef.current = null;
      return;
    }

    if (gesture.pointerId !== event.pointerId) return;
    gestureRef.current = null;
    setGuides({ x: null, y: null });

    if (gesture.mode === "pan") {
      if (!gesture.moved) {
        if (gesture.downEdgeId) {
          setSelectedEdgeId(gesture.downEdgeId);
          setSelectedIds([]);
          setConfirmDeleteKey(null);
        } else if (gesture.downEmpty) {
          handleEmptyClick(pos);
        }
      }
    } else if (gesture.mode === "box") {
      setBoxRect(null);
      if (gesture.moved) {
        const a = toWorld(Math.min(gesture.startX, pos.x), Math.min(gesture.startY, pos.y));
        const b = toWorld(Math.max(gesture.startX, pos.x), Math.max(gesture.startY, pos.y));
        const hits = visibleNodes
          .filter(
            (n) => n.x < b.x && n.x + n.w > a.x && n.y < b.y && n.y + n.h > a.y,
          )
          .map((n) => n.id);
        setSelectedIds((prev) =>
          gesture.additive ? [...new Set([...prev, ...hits])] : hits,
        );
        setSelectedEdgeId(null);
        if (hits.length > 1) showNotice(`已框选 ${hits.length} 个节点`);
      } else {
        handleEmptyClick(pos);
      }
    } else if (gesture.mode === "drag") {
      if (gesture.moved && gesture.orig.size > 0) {
        const items = [...gesture.orig.keys()]
          .map((id) => {
            const override = overrides.get(id);
            return override
              ? {
                  id,
                  x: Math.round(override.x),
                  y: Math.round(override.y),
                  w: Math.round(override.w),
                  h: Math.round(override.h),
                  z: override.z,
                }
              : null;
          })
          .filter((item): item is NonNullable<typeof item> => item !== null);
        if (items.length > 0) void persistGeometry(items);
      } else {
        pendingHistoryRef.current = null;
        const node = nodeById.get(gesture.nodeId);
        const now = Date.now();
        if (node && now - gesture.downTime < 600) {
          const last = lastTapRef.current;
          if (last && last.nodeId === node.id && now - last.time < 380) {
            lastTapRef.current = null;
            if (node.stackId) setGalleryStackId(node.stackId);
            else openNode(node);
          } else {
            lastTapRef.current = { nodeId: node.id, time: now };
            // Single tap on an already-selected stack opens its gallery.
            if (node.stackId && gesture.wasSelected && selectedIds.length === 1) {
              setGalleryStackId(node.stackId);
            }
          }
        }
      }
    } else if (gesture.mode === "groupDrag") {
      if (gesture.moved) {
        const groupOverride = groupOverrides.get(gesture.groupId);
        const items = [...gesture.orig.keys()]
          .map((id) => {
            const override = overrides.get(id);
            return override
              ? {
                  id,
                  x: Math.round(override.x),
                  y: Math.round(override.y),
                  w: Math.round(override.w),
                  h: Math.round(override.h),
                  z: override.z,
                }
              : null;
          })
          .filter((item): item is NonNullable<typeof item> => item !== null);
        void persistGeometry(
          items,
          groupOverride
            ? {
                id: gesture.groupId,
                x: Math.round(groupOverride.x),
                y: Math.round(groupOverride.y),
              }
            : undefined,
        );
      } else {
        pendingHistoryRef.current = null;
      }
    } else if (gesture.mode === "resize") {
      const override = overrides.get(gesture.nodeId);
      if (override && gesture.moved) {
        void persistGeometry([
          {
            id: gesture.nodeId,
            x: Math.round(override.x),
            y: Math.round(override.y),
            w: Math.round(override.w),
            h: Math.round(override.h),
            z: override.z,
          },
        ]);
      } else {
        pendingHistoryRef.current = null;
        setOverrides((prev) => {
          const next = new Map(prev);
          next.delete(gesture.nodeId);
          return next;
        });
      }
    } else if (gesture.mode === "connect") {
      const world = toWorld(pos.x, pos.y);
      const target = visibleAtWorld(world.x, world.y, gesture.fromId);
      setConnectDrag(null);
      // P012c：没拖动 = 点了加号 → 弹「引用该节点生成」；拖了 = 照旧连线。
      if (!gesture.moved) {
        openQuickGen(gesture.fromId);
        return;
      }
      if (target) {
        pushHistory();
        createEdgeMutation.mutate({
          fromId: gesture.fromId,
          toId: target.id,
          label: "参考",
        });
      }
    }
  };

  const onContextMenu = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (Date.now() - rightDragMovedAt.current < 350) return;
    if ((event.target as HTMLElement).closest("[data-canvas-ui]")) return;
    const pos = eventPos(event);
    const world = toWorld(pos.x, pos.y);
    const target = event.target as HTMLElement;
    const nodeEl = target.closest<HTMLElement>("[data-node-id]");
    const groupTitleEl = target.closest<HTMLElement>("[data-group-title]");
    if (nodeEl?.dataset.nodeId) {
      const nodeId = nodeEl.dataset.nodeId;
      if (!selectedIds.includes(nodeId)) {
        setSelectedIds([nodeId]);
        setSelectedEdgeId(null);
      }
      setContextMenu({ sx: pos.x, sy: pos.y, wx: world.x, wy: world.y, nodeId, groupId: null });
    } else if (groupTitleEl?.dataset.groupTitle) {
      setContextMenu({
        sx: pos.x,
        sy: pos.y,
        wx: world.x,
        wy: world.y,
        nodeId: null,
        groupId: groupTitleEl.dataset.groupTitle,
      });
    } else {
      setAddMenu({ sx: pos.x, sy: pos.y, wx: world.x, wy: world.y });
    }
  };

  // --- editor ----------------------------------------------------------------------
  const editorUpstreamImages = useMemo<CanvasNode[]>(() => {
    if (!editor) return [];
    const ids =
      editor.mode === "edit"
        ? edges.filter((e) => e.toId === editor.nodeId).map((e) => e.fromId)
        : editor.connectFromIds;
    return ids
      .map((id) => nodeById.get(id))
      .filter(
        (n): n is CanvasNode =>
          n !== undefined && (n.kind === "image" || n.kind === "video"),
      );
  }, [editor, edges, nodeById]);

  const [mention, setMention] = useState<{ query: string; start: number } | null>(null);
  const bodyRef = useRef<HTMLTextAreaElement | null>(null);

  const updateMention = (value: string, cursor: number) => {
    const before = value.slice(0, cursor);
    const match = /@([^\s@]*)$/.exec(before);
    if (match) {
      setMention({ query: match[1] ?? "", start: cursor - (match[0]?.length ?? 1) });
    } else {
      setMention(null);
    }
  };

  const insertMention = (node: CanvasNode) => {
    if (!editor || editor.mode === "edit" && editor.kind !== "text") return;
    if (!mention) return;
    const label = node.origFilename ?? node.title;
    const cursor = bodyRef.current?.selectionStart ?? editor.body.length;
    const nextBody =
      editor.body.slice(0, mention.start) + `@${label} ` + editor.body.slice(cursor);
    setEditor({ ...editor, body: nextBody });
    setMention(null);
    const nextCursor = mention.start + label.length + 2;
    window.requestAnimationFrame(() => {
      bodyRef.current?.focus();
      bodyRef.current?.setSelectionRange(nextCursor, nextCursor);
    });
  };

  const saveEditor = () => {
    if (!editor) return;
    const title = editor.title.trim();
    if (!title) {
      setEditorError("标题不能为空,写个名字再保存");
      return;
    }
    pushHistory();
    if (editor.mode === "create-text") {
      const center = editor.atWorld ?? viewportCenterWorld();
      createTextMutation.mutate({
        title,
        body: editor.body,
        x: Math.round(center.x - 170),
        y: Math.round(center.y - 110),
        w: 340,
        h: 220,
        connectFromIds: editor.connectFromIds,
      });
      if (editor.connectFromIds.length > 0) {
        showNotice("文本节点已接在选中节点右侧,连线建好");
      }
    } else {
      updateNodeMutation.mutate({
        id: editor.nodeId,
        title,
        ...(editor.kind === "text" ? { body: editor.body } : {}),
      });
    }
    setEditor(null);
    setMention(null);
    setEditorError("");
  };

  // --- render helpers ----------------------------------------------------------------
  const scale = vp.scale;
  const gridSize = 40 * scale;
  const boardReady = board.data !== undefined;
  const boardEmpty = boardReady && nodes.length === 0;

  const connectedEdgeIds = useMemo(() => {
    if (selectedIds.length === 0) return null;
    const expanded = new Set(expandIds(selectedIds));
    const set = new Set<string>();
    for (const edge of edges) {
      if (expanded.has(edge.fromId) || expanded.has(edge.toId)) set.add(edge.id);
    }
    return set;
  }, [selectedIds, edges, expandIds]);

  // Fan-out anchors: edges leaving/entering the same node spread along its
  // side (ordered by the other end's height) instead of bursting from one
  // point, so a baseline with many 参考 children reads as a fan, not a chain.
  const edgeAnchors = useMemo(() => {
    const bySource = new Map<string, CanvasEdge[]>();
    const byTarget = new Map<string, CanvasEdge[]>();
    for (const edge of edges) {
      const fromRep = repIdByNodeId.get(edge.fromId);
      const toRep = repIdByNodeId.get(edge.toId);
      if (!fromRep || !toRep || fromRep === toRep) continue;
      const out = bySource.get(fromRep) ?? [];
      out.push(edge);
      bySource.set(fromRep, out);
      const into = byTarget.get(toRep) ?? [];
      into.push(edge);
      byTarget.set(toRep, into);
    }
    const sourceY = new Map<string, number>();
    const targetY = new Map<string, number>();
    for (const [fromRep, list] of bySource) {
      if (list.length < 2) continue;
      const from = nodeById.get(fromRep);
      if (!from) continue;
      const sorted = [...list].sort((e1, e2) => {
        const t1 = nodeById.get(repIdByNodeId.get(e1.toId) ?? "");
        const t2 = nodeById.get(repIdByNodeId.get(e2.toId) ?? "");
        return (t1 ? t1.y + t1.h / 2 : 0) - (t2 ? t2.y + t2.h / 2 : 0);
      });
      sorted.forEach((edge, index) => {
        sourceY.set(edge.id, from.y + (from.h * (index + 1)) / (sorted.length + 1));
      });
    }
    for (const [toRep, list] of byTarget) {
      if (list.length < 2) continue;
      const to = nodeById.get(toRep);
      if (!to) continue;
      const sorted = [...list].sort((e1, e2) => {
        const f1 = nodeById.get(repIdByNodeId.get(e1.fromId) ?? "");
        const f2 = nodeById.get(repIdByNodeId.get(e2.fromId) ?? "");
        return (f1 ? f1.y + f1.h / 2 : 0) - (f2 ? f2.y + f2.h / 2 : 0);
      });
      sorted.forEach((edge, index) => {
        targetY.set(edge.id, to.y + (to.h * (index + 1)) / (sorted.length + 1));
      });
    }
    return { sourceY, targetY };
  }, [edges, repIdByNodeId, nodeById]);

  const nodeInViewport = (node: CanvasNode) => {
    if (size.width === 0) return true;
    const left = node.x * scale + vp.x;
    const top = node.y * scale + vp.y;
    const right = (node.x + node.w) * scale + vp.x;
    const bottom = (node.y + node.h) * scale + vp.y;
    return right >= -40 && left <= size.width + 40 && bottom >= -40 && top <= size.height + 40;
  };
  const pointVisible = (wx: number, wy: number, marginX: number, marginY: number) => {
    if (size.width === 0) return true;
    const px = wx * scale + vp.x;
    const py = wy * scale + vp.y;
    return (
      px >= marginX && px <= size.width - marginX && py >= marginY && py <= size.height - marginY
    );
  };
  const toScreen = (wx: number, wy: number) => ({
    x: wx * scale + vp.x,
    y: wy * scale + vp.y,
  });
  const clampMenu = (sx: number, sy: number, w = 232, h = 320) => ({
    left: clamp(sx, 8, Math.max(8, size.width - w - 8)),
    top: clamp(sy, 8, Math.max(8, size.height - h - 8)),
  });

  const searchResults = useMemo(() => {
    const tokens = searchQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const pool = visibleNodes;
    const matched =
      tokens.length > 0
        ? pool.filter((n) => {
            const haystack =
              `${n.title} ${n.body} ${n.origFilename ?? ""}`.toLowerCase();
            return tokens.every((token) => haystack.includes(token));
          })
        : pool;
    return matched.slice(0, 14);
  }, [searchQuery, visibleNodes]);

  const locateNode = (node: CanvasNode) => {
    setSelectedIds([node.id]);
    setSelectedEdgeId(null);
    setSearchOpen(false);
    centerOn(node);
  };

  const locateFromChat = (nodeId: string) => {
    const node = nodeById.get(nodeId);
    if (!node) {
      showNotice("这个节点已经不在画布上了", "error");
      return;
    }
    const repId = repIdByNodeId.get(node.id) ?? node.id;
    const rep = nodeById.get(repId) ?? node;
    setSelectedIds([rep.id]);
    setSelectedEdgeId(null);
    if (sizeRef.current.width < 640) {
      setChatOpen(false);
      centerOn(rep);
    } else {
      // Keep the node in the canvas area left of the open drawer.
      const { width, height } = sizeRef.current;
      setVp((prev) => {
        const scale = clamp(Math.max(prev.scale, 0.55), MIN_SCALE, 1.1);
        return {
          scale,
          x: (width - 420) / 2 - (rep.x + rep.w / 2) * scale,
          y: height / 2 - (rep.y + rep.h / 2) * scale,
        };
      });
    }
  };

  const toolbarButton =
    "inline-flex min-h-9 items-center gap-1.5 rounded-full px-3 py-1.5 text-sm text-[var(--text)] transition-colors hover:bg-white/10 active:bg-white/15";
  const menuItem =
    "flex w-full items-center gap-2.5 rounded-xl px-3 py-2.5 text-left text-sm text-[var(--text)] transition-colors hover:bg-white/10 active:bg-white/15";
  const railButton = (active: boolean) =>
    `inline-flex h-10 w-10 items-center justify-center rounded-full transition-colors ${
      active
        ? "bg-[var(--accent)] text-[var(--on-accent)]"
        : "text-[var(--text)] hover:bg-white/10 active:bg-white/15"
    }`;

  const singleSelected = selectedNodes.length === 1 ? selectedNodes[0] : undefined;
  const bboxScreen = selectionBBox
    ? {
        left: toScreen(selectionBBox.x, selectionBBox.y).x,
        top: toScreen(selectionBBox.x, selectionBBox.y).y,
        right: toScreen(selectionBBox.x + selectionBBox.w, selectionBBox.y).x,
        bottom: toScreen(selectionBBox.x, selectionBBox.y + selectionBBox.h).y,
        midY: toScreen(selectionBBox.x, selectionBBox.y + selectionBBox.h / 2).y,
      }
    : null;

  const openAddMenuAt = (sx: number, sy: number, wx: number, wy: number) =>
    setAddMenu({ sx, sy, wx, wy });

  const continueFromSelection = (kind: "text" | "image") => {
    if (!selectionBBox) return;
    const atWorld = {
      x: selectionBBox.x + selectionBBox.w + 260,
      y: selectionBBox.y + selectionBBox.h / 2,
    };
    setPlusMenuOpen(false);
    if (kind === "text") {
      openTextEditor(atWorld, [...selectedIds], "提示词");
    } else {
      openFilePicker(false, atWorld, [...selectedIds]);
    }
  };

  const groupSelection = () => {
    if (selectedIds.length < 2) return;
    setGroupDialog({ mode: "create", nodeIds: expandIds(selectedIds) });
  };

  const confirmGroupDialog = (title: string) => {
    if (!groupDialog) return;
    const trimmed = title.trim();
    if (!trimmed) return;
    pushHistory();
    if (groupDialog.mode === "create") {
      const members = groupDialog.nodeIds
        .map((id) => nodeById.get(id))
        .filter((n): n is CanvasNode => n !== undefined);
      const visibleMembers = members.filter((n) => repIdByNodeId.get(n.id) === n.id);
      const b = boundsOf(visibleMembers.length > 0 ? visibleMembers : members);
      if (!b) return;
      createGroupMutation.mutate({
        title: trimmed,
        nodeIds: groupDialog.nodeIds,
        x: Math.round(b.x - GROUP_PAD),
        y: Math.round(b.y - GROUP_TITLE_H),
        w: Math.round(b.w + GROUP_PAD * 2),
        h: Math.round(b.h + GROUP_TITLE_H + GROUP_PAD),
        color: GROUP_COLORS[groups.length % GROUP_COLORS.length] ?? "#9b8cf2",
      });
      showNotice(`已分组「${trimmed}」,拖标题栏整组移动`);
    } else {
      updateGroupMutation.mutate({ id: groupDialog.groupId, title: trimmed });
      showNotice(`分组已改名「${trimmed}」`);
    }
    setGroupDialog(null);
  };

  const dissolveGroup = (group: CanvasGroup) => {
    pushHistory();
    deleteGroupMutation.mutate(group.id);
    setContextMenu(null);
    showNotice(`已解散分组「${group.title}」,节点都在`);
  };

  const flushGestureToCurrentBoard = () => {
    const gesture = gestureRef.current;
    if (!gesture) return;
    gestureRef.current = null;
    setGuides({ x: null, y: null });
    setConnectDrag(null);
    setBoxRect(null);
    if (gesture.mode === "drag" && gesture.moved && gesture.orig.size > 0) {
      const items = [...gesture.orig.keys()]
        .map((id) => {
          const override = overridesRef.current.get(id);
          return override
            ? {
                id,
                x: Math.round(override.x),
                y: Math.round(override.y),
                w: Math.round(override.w),
                h: Math.round(override.h),
                z: override.z,
              }
            : null;
        })
        .filter((item): item is NonNullable<typeof item> => item !== null);
      if (items.length > 0) void persistGeometry(items);
    } else if (gesture.mode === "groupDrag" && gesture.moved) {
      const groupOverride = groupOverridesRef.current.get(gesture.groupId);
      const items = [...gesture.orig.keys()]
        .map((id) => {
          const override = overridesRef.current.get(id);
          return override
            ? {
                id,
                x: Math.round(override.x),
                y: Math.round(override.y),
                w: Math.round(override.w),
                h: Math.round(override.h),
                z: override.z,
              }
            : null;
        })
        .filter((item): item is NonNullable<typeof item> => item !== null);
      void persistGeometry(
        items,
        groupOverride
          ? { id: gesture.groupId, x: Math.round(groupOverride.x), y: Math.round(groupOverride.y) }
          : undefined,
      );
    } else if (gesture.mode === "resize" && gesture.moved) {
      const override = overridesRef.current.get(gesture.nodeId);
      if (override) {
        void persistGeometry([
          {
            id: gesture.nodeId,
            x: Math.round(override.x),
            y: Math.round(override.y),
            w: Math.round(override.w),
            h: Math.round(override.h),
            z: override.z,
          },
        ]);
      }
    }
  };

  const resetTransientBoardUi = () => {
    setSelectedIds([]);
    setSelectedEdgeId(null);
    setOverrides(new Map());
    setGroupOverrides(new Map());
    setContextMenu(null);
    setLightbox(null);
    setLightboxLoaded(false);
    setGalleryStackId(null);
    setGroupDialog(null);
    setSearchOpen(false);
    setSearchQuery("");
    setAddMenu(null);
    setPlusMenuOpen(false);
    setChecklistOpen(false);
    setConfirmDeleteKey(null);
    setEditor(null);
    setEditorError("");
    setMention(null);
  };

  const switchBoard = (nextId: string) => {
    const current = boardIdRef.current;
    if (!nextId || nextId === current) {
      return;
    }
    if (editor && !editor.title.trim()) {
      setEditorError("标题不能为空,写个名字再保存");
      return;
    }
    if (editor) saveEditor();
    commitPendingHistory();
    flushGestureToCurrentBoard();
    resetTransientBoardUi();
    localStorage.setItem(ACTIVE_BOARD_KEY, nextId);
    setActiveBoardId(nextId);
    setHistVersion((v) => v + 1);
  };

  const activeBoard = (boardsQuery.data ?? []).find((item) => item.id === activeBoardId);
  const activeTitle = activeBoard?.title ?? "星空画布";
  const boardList = boardsQuery.data ?? [];

  const submitNewBoard = (preset: boolean) => {
    const title = boardName.trim();
    if (!title) return;
    void (async () => {
      let zipBase64: string | null = null;
      if (preset) {
        zipBase64 = await api.pickPresetZip({});
        if (!zipBase64) {
          showNotice("没有选择设定集压缩包", "error");
          return;
        }
      }
      let created: BoardMeta;
      try {
        created = await api.createBoard({ title });
      } catch (error) {
        showNotice(
          `没建好:${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
        return;
      }
      setBoardDialog(null);
      setBoardName("");
      void queryClient.invalidateQueries({ queryKey: ["boards"] });
      if (preset && zipBase64) {
        try {
          await api.seedPreset({ boardId: created.id, zipBase64 });
        } catch (error) {
          switchBoard(created.id);
          showNotice(
            `设定集没摆上,新画布是空的:${error instanceof Error ? error.message : String(error)}`,
            "error",
          );
          return;
        }
      }
      switchBoard(created.id);
      if (preset) showNotice("设定集已摆上新画布");
    })();
  };

  const submitRenameBoard = () => {
    if (!boardDialog || boardDialog.mode !== "rename") return;
    const title = boardName.trim();
    if (!title) return;
    const targetId = boardDialog.boardId;
    void api
      .renameBoard({ boardId: targetId, title })
      .then(() => {
        setBoardDialog(null);
        void queryClient.invalidateQueries({ queryKey: ["boards"] });
      })
      .catch((error: unknown) => {
        showNotice(
          `没改成:${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
      });
  };

  const confirmDeleteBoard = () => {
    if (!boardDialog || boardDialog.mode !== "delete") return;
    const targetId = boardDialog.boardId;
    void api
      .deleteBoard({ boardId: targetId })
      .then(async () => {
        setBoardDialog(null);
        const list = await api.listBoards({});
        queryClient.setQueryData(["boards"], list);
        if (boardIdRef.current === targetId) {
          const next = list[0];
          if (next) {
            resetTransientBoardUi();
            gestureRef.current = null;
            localStorage.setItem(ACTIVE_BOARD_KEY, next.id);
            setActiveBoardId(next.id);
            setHistVersion((v) => v + 1);
          }
        }
      })
      .catch((error: unknown) => {
        showNotice(
          `没删掉:${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
      });
  };

  return (
    <OneScreen
      maxWidth="100%"
      className="text-[var(--text)]"
      style={{
        background:
          "radial-gradient(120% 90% at 50% 0%, #101c3d 0%, #0a1226 55%, #060c1d 100%)",
      }}
    >
      {/* P012a：顶部栏已删除，元素按技术卡 3.3 搬迁表全部搬进左侧边栏 */}
      <div className="flex min-h-0 flex-1">
        <Sidebar
          collapsed={sidebarCollapsed}
          onToggle={toggleSidebar}
          boards={boardList}
          activeBoardId={activeBoardId}
          activeTitle={activeTitle}
          stats={{
            nodes: nodes.length,
            edges: edges.length,
            groups: groups.length,
            boardReady,
            saving: mutating || uploading > 0,
          }}
          onSwitchBoard={switchBoard}
          onCreateBoard={() => {
            setBoardName("");
            setBoardDialog({ mode: "create" });
          }}
          onRenameBoard={(item) => {
            setBoardName(item.title);
            setBoardDialog({ mode: "rename", boardId: item.id, title: item.title });
          }}
          onDeleteBoard={(item) => {
            setBoardDialog({ mode: "delete", boardId: item.id, title: item.title });
          }}
          canUndo={canUndo}
          canRedo={canRedo}
          onUndo={undo}
          onRedo={redo}
          chatOpen={chatOpen}
          liveTaskCount={liveTaskCount}
          onToggleChat={() => setChatOpen((v) => !v)}
          onArrange={arrangeBoard}
          onOpenSettings={() => setSettingsOpen(true)}
          onNotice={showNotice}
        />

        {/* canvas */}
        <OneScreen.Fill className="relative min-w-0">
        <div
          ref={containerRef}
          className="absolute inset-0 overflow-hidden"
          style={{
            touchAction: "none",
            cursor: connectDrag ? "crosshair" : tool === "hand" ? "grab" : "default",
          }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onContextMenu={onContextMenu}
          onDragOver={(event) => {
            event.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(event) => {
            event.preventDefault();
            setDragOver(false);
            const pos = eventPos(event as unknown as ReactPointerEvent);
            const assetId = event.dataTransfer.getData(ASSET_DRAG_TYPE);
            if (assetId) {
              void dropAssetOnCanvas(assetId, toWorld(pos.x, pos.y));
              return;
            }
            void processFiles(Array.from(event.dataTransfer.files), toWorld(pos.x, pos.y));
          }}
        >
          {/* starfield + dot grid (screen-space, parallax stars) */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0"
            style={{
              backgroundImage: [
                "radial-gradient(1.5px 1.5px at 12% 22%, rgba(238,241,255,0.85), transparent 100%)",
                "radial-gradient(1px 1px at 68% 12%, rgba(242,197,114,0.8), transparent 100%)",
                "radial-gradient(1.2px 1.2px at 84% 46%, rgba(238,241,255,0.6), transparent 100%)",
                "radial-gradient(1px 1px at 34% 68%, rgba(155,140,242,0.75), transparent 100%)",
                "radial-gradient(1.4px 1.4px at 52% 84%, rgba(238,241,255,0.55), transparent 100%)",
                "radial-gradient(1px 1px at 92% 78%, rgba(242,197,114,0.55), transparent 100%)",
                "radial-gradient(1px 1px at 6% 88%, rgba(238,241,255,0.5), transparent 100%)",
                "radial-gradient(1.2px 1.2px at 44% 36%, rgba(238,241,255,0.45), transparent 100%)",
              ].join(","),
              backgroundSize: "560px 560px",
              backgroundPosition: `${vp.x * 0.22}px ${vp.y * 0.22}px`,
            }}
          />
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0"
            style={{
              backgroundImage:
                "radial-gradient(circle, rgba(147,163,204,0.30) 1px, transparent 1.6px)",
              backgroundSize: `${gridSize}px ${gridSize}px`,
              backgroundPosition: `${vp.x}px ${vp.y}px`,
              opacity: scale < 0.18 ? 0.35 : 1,
            }}
          />

          {/* world */}
          <div
            className="absolute left-0 top-0"
            style={
              {
                transform: `translate(${vp.x}px, ${vp.y}px) scale(${scale})`,
                transformOrigin: "0 0",
                "--inv-scale": String(1 / scale),
              } as CSSProperties
            }
          >
            {/* group frames */}
            {groups.map((group) => {
              const memberCount = nodes.filter((n) => n.groupId === group.id).length;
              return (
                <div
                  key={group.id}
                  className="absolute left-0 top-0"
                  style={{
                    width: group.w,
                    height: group.h,
                    transform: `translate(${group.x}px, ${group.y}px)`,
                    borderRadius: 20,
                    border: `1.5px solid ${group.color}59`,
                    background: `${group.color}14`,
                    pointerEvents: "none",
                    zIndex: 0,
                  }}
                >
                  {memberCount === 0 && (
                    <div
                      className="absolute inset-x-6 top-1/2 -translate-y-1/2 text-center text-[15px] leading-relaxed text-[var(--dim)]"
                      style={{ fontFamily: "var(--font-display)" }}
                    >
                      新图从基准节点往右长,落在这里
                      <div className="mt-1 text-[13px]">选中节点点右侧 +,或把图片拖进来</div>
                    </div>
                  )}
                </div>
              );
            })}

            <svg
              className="absolute left-0 top-0 overflow-visible"
              width={1}
              height={1}
              aria-hidden="true"
              style={{ zIndex: 1 }}
            >
              {edges.map((edge) => {
                const from = nodeById.get(repIdByNodeId.get(edge.fromId) ?? "");
                const to = nodeById.get(repIdByNodeId.get(edge.toId) ?? "");
                if (!from || !to || from.id === to.id) return null;
                const geom = edgeGeometry(
                  from,
                  to,
                  scale,
                  edgeAnchors.sourceY.get(edge.id),
                  edgeAnchors.targetY.get(edge.id),
                );
                const isSelected = selectedEdgeId === edge.id;
                const connected = connectedEdgeIds?.has(edge.id) ?? false;
                const dimmed =
                  (connectedEdgeIds !== null && !connected) ||
                  from.status === "discarded" ||
                  to.status === "discarded";
                const color = isSelected || connected ? "#f2c572" : "#9b8cf2";
                const opacity = isSelected ? 1 : dimmed ? 0.16 : connected ? 0.95 : 0.6;
                return (
                  <g key={edge.id} opacity={opacity}>
                    <path
                      d={geom.path}
                      fill="none"
                      stroke="transparent"
                      strokeWidth={clamp(18 / scale, 12, 64)}
                      data-edge-id={edge.id}
                      style={{ pointerEvents: "stroke", cursor: "pointer" }}
                    />
                    <path
                      d={geom.path}
                      fill="none"
                      stroke={color}
                      strokeWidth={clamp((isSelected ? 3 : 2.2) / scale, 1.4, 7)}
                      style={{ pointerEvents: "none" }}
                    />
                    <polygon points={geom.arrow} fill={color} style={{ pointerEvents: "none" }} />
                    <circle
                      cx={geom.sourceX}
                      cy={geom.sourceY}
                      r={clamp(3.4 / scale, 2.2, 10)}
                      fill={color}
                      style={{ pointerEvents: "none" }}
                    />
                  </g>
                );
              })}
              {connectDrag &&
                (() => {
                  const from = nodeById.get(connectDrag.fromId);
                  if (!from) return null;
                  return (
                    <path
                      d={connectLineGeometry(from, connectDrag.wx, connectDrag.wy)}
                      fill="none"
                      stroke="#f2c572"
                      strokeWidth={clamp(2.4 / scale, 1.4, 7)}
                      strokeDasharray={`${clamp(7 / scale, 4, 22)} ${clamp(6 / scale, 4, 18)}`}
                      style={{ pointerEvents: "none" }}
                    />
                  );
                })()}
            </svg>

            {/* multi-selection outline */}
            {selectionBBox && selectedNodes.length > 1 && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute left-0 top-0"
                style={{
                  width: selectionBBox.w + 24,
                  height: selectionBBox.h + 24,
                  transform: `translate(${selectionBBox.x - 12}px, ${selectionBBox.y - 12}px)`,
                  border: `${clamp(1.6 / scale, 1, 6)}px dashed rgba(242,197,114,0.75)`,
                  borderRadius: 18,
                  zIndex: 900,
                }}
              />
            )}

            <NodeActionsContext.Provider value={nodeActions}>
              {visibleNodes.map((node) => (
                <NodeView
                  key={node.id}
                  node={node}
                  selected={selectedIds.includes(node.id)}
                  connectTarget={connectDrag?.hoverId === node.id}
                  inViewport={nodeInViewport(node)}
                  stackCount={stackCountByRep.get(node.id) ?? 1}
                  showResize={selectedIds.length === 1}
                  taskStatus={
                    node.kind === "task"
                      ? (taskByNodeId.get(node.id)?.status ?? null)
                      : null
                  }
                />
              ))}
            </NodeActionsContext.Provider>


            {/* group title pills above nodes (constant screen size, gated to
                the viewport so off-screen groups carry no dead controls) */}
            {groups.map((group) => {
              const memberCount = nodes.filter((n) => n.groupId === group.id).length;
              const titleScreen = toScreen(group.x + 12, group.y + 10);
              const titleVisible =
                size.width === 0 ||
                (titleScreen.x >= 4 &&
                  titleScreen.x + 244 <= size.width &&
                  titleScreen.y >= 4 &&
                  titleScreen.y + 42 <= size.height);
              if (!titleVisible) return null;
              return (
                  <div
                    key={group.id}
                    data-group-title={group.id}
                    role="button"
                    aria-label={`分组「${group.title}」,拖动整组移动`}
                    className="absolute left-0 top-0 flex items-center gap-2 whitespace-nowrap rounded-full py-1 pl-3 pr-1.5 shadow-lg"
                    style={{
                      background: "rgba(10,18,38,0.82)",
                      border: `1px solid ${group.color}66`,
                      pointerEvents: "auto",
                      cursor: "grab",
                      touchAction: "none",
                      transform: `translate(${group.x + 12}px, ${group.y + 10}px) scale(var(--inv-scale, 1))`,
                      transformOrigin: "top left",
                      zIndex: 940,
                    }}
                    onDoubleClick={() =>
                      setGroupDialog({ mode: "rename", groupId: group.id, title: group.title })
                    }
                  >
                    <span
                      className="inline-block h-2 w-2 shrink-0 rounded-full"
                      style={{ background: group.color }}
                    />
                    <span
                      className="truncate text-[13px] font-medium"
                      style={{ fontFamily: "var(--font-display)", letterSpacing: "0.03em" }}
                    >
                      {group.title}
                    </span>
                    <span className="shrink-0 text-[11px] text-[var(--dim)]">{memberCount}</span>
                    <span data-canvas-ui className="flex shrink-0 items-center">
                      <button
                        type="button"
                        aria-label={`给分组「${group.title}」改名`}
                        title="改名"
                        className="inline-flex h-7 w-7 items-center justify-center rounded-full text-[var(--dim)] hover:bg-white/10 hover:text-[var(--text)]"
                        onClick={() =>
                          setGroupDialog({ mode: "rename", groupId: group.id, title: group.title })
                        }
                      >
                        <Icon name="pencil" size={13} />
                      </button>
                      <button
                        type="button"
                        aria-label={`解散分组「${group.title}」`}
                        title="解散分组(节点保留)"
                        className="inline-flex h-7 w-7 items-center justify-center rounded-full text-[var(--dim)] hover:bg-white/10 hover:text-[var(--text)]"
                        onClick={() => dissolveGroup(group)}
                      >
                        <Icon name="ungroup" size={14} />
                      </button>
                    </span>
                  </div>
              );
            })}

            {/* edge labels (constant screen size) */}
            {edges.map((edge) => {
              const from = nodeById.get(repIdByNodeId.get(edge.fromId) ?? "");
              const to = nodeById.get(repIdByNodeId.get(edge.toId) ?? "");
              if (!from || !to || from.id === to.id) return null;
              const isSelected = selectedEdgeId === edge.id;
              const connected = connectedEdgeIds?.has(edge.id) ?? false;
              if (scale < 0.3 && !isSelected && !connected) return null;
              const geom = edgeGeometry(
                from,
                to,
                scale,
                edgeAnchors.sourceY.get(edge.id),
                edgeAnchors.targetY.get(edge.id),
              );
              if (!pointVisible(geom.midX, geom.midY, 30, 18)) return null;
              const fromNode = nodeById.get(edge.fromId);
              const toNode = nodeById.get(edge.toId);
              return (
                <button
                  key={`label-${edge.id}`}
                  type="button"
                  data-edge-id={edge.id}
                  aria-label={`连线:${fromNode?.title ?? ""} 到 ${toNode?.title ?? ""},关系 ${edge.label}`}
                  className="absolute whitespace-nowrap rounded-full px-2.5 py-1 text-xs leading-none"
                  style={{
                    left: geom.midX,
                    top: geom.midY,
                    transform: "translate(-50%, -50%) scale(var(--inv-scale, 1))",
                    background: "rgba(10,18,38,0.88)",
                    color: isSelected || connected ? "#f2c572" : "#c9bdf7",
                    border: `1px solid ${isSelected || connected ? "rgba(242,197,114,0.7)" : "rgba(155,140,242,0.45)"}`,
                    minHeight: 0,
                    cursor: "pointer",
                    zIndex: 950,
                  }}
                >
                  {edge.label}
                </button>
              );
            })}
          </div>

          {/* alignment guides */}
          {guides.x !== null && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute bottom-0 top-0 z-20 w-px"
              style={{ left: toScreen(guides.x, 0).x, background: "rgba(242,197,114,0.85)" }}
            />
          )}
          {guides.y !== null && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute left-0 right-0 z-20 h-px"
              style={{ top: toScreen(0, guides.y).y, background: "rgba(242,197,114,0.85)" }}
            />
          )}

          {/* box-select rectangle */}
          {boxRect && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute z-20 rounded-md"
              style={{
                left: boxRect.x,
                top: boxRect.y,
                width: boxRect.w,
                height: boxRect.h,
                border: "1.5px solid rgba(242,197,114,0.9)",
                background: "rgba(242,197,114,0.10)",
              }}
            />
          )}

          {/* P012a：侧边栏收起后的恢复入口。展开状态由侧边栏自己的 « 负责。 */}
          {sidebarCollapsed && (
            <button
              type="button"
              data-canvas-ui
              aria-label="展开侧边栏"
              title="展开侧边栏"
              className="canvas-fade-in absolute left-2 top-2 z-40 flex h-8 w-8 items-center justify-center rounded-full border border-[var(--border)] shadow-2xl backdrop-blur sm:left-3"
              style={{ background: "rgba(16,26,52,0.92)", color: "var(--text)", minHeight: 0 }}
              onClick={toggleSidebar}
            >
              <Icon name="chevron-right" size={16} />
            </button>
          )}

          {/* left tool rail */}
          <div
            data-canvas-ui
            className="absolute left-2.5 top-1/2 z-30 flex -translate-y-1/2 flex-col items-center gap-1 rounded-full border border-[var(--border)] px-1 py-1.5 shadow-2xl backdrop-blur sm:left-3.5"
            style={{ background: "rgba(16,26,52,0.92)" }}
            role="toolbar"
            aria-label="画布工具栏"
          >
            <button
              type="button"
              aria-label="添加节点"
              title="添加节点 (N)"
              className="inline-flex h-10 w-10 items-center justify-center rounded-full font-medium transition-transform hover:scale-105"
              style={{ background: "var(--accent)", color: "var(--on-accent)" }}
              onClick={(event) => {
                const rect = containerRef.current?.getBoundingClientRect();
                const center = viewportCenterWorld();
                openAddMenuAt(
                  event.clientX - (rect?.left ?? 0) + 18,
                  event.clientY - (rect?.top ?? 0) - 20,
                  center.x,
                  center.y,
                );
              }}
            >
              <Icon name="plus" size={20} />
            </button>
            <div className="my-0.5 h-px w-6 bg-[var(--border)]" aria-hidden="true" />
            <button
              type="button"
              aria-label="选择工具"
              aria-pressed={tool === "select"}
              title="选择:拖空白框选 (V)"
              className={railButton(tool === "select")}
              onClick={() => setTool("select")}
            >
              <Icon name="cursor" size={18} />
            </button>
            <button
              type="button"
              aria-label="抓手工具"
              aria-pressed={tool === "hand"}
              title="抓手:拖动平移画布 (H)"
              className={railButton(tool === "hand")}
              onClick={() => setTool("hand")}
            >
              <Icon name="hand" size={18} />
            </button>
            <button
              type="button"
              aria-label="整理画布"
              title="整理画布:左输入右结果"
              className={railButton(false)}
              onClick={arrangeBoard}
            >
              <Icon name="layout" size={18} />
            </button>
            <button
              type="button"
              aria-label="回到全景"
              title="回到全景 (F)"
              className={railButton(false)}
              onClick={fitAll}
            >
              <Icon name="maximize" size={17} />
            </button>
            <button
              type="button"
              aria-label="小地图开关"
              aria-pressed={minimapOn}
              title="小地图 (M)"
              className={railButton(minimapOn)}
              onClick={() => setMinimapOn((v) => !v)}
            >
              <Icon name="map" size={18} />
            </button>
            <button
              type="button"
              aria-label="搜索节点"
              title="搜索节点 (Ctrl+F)"
              className={railButton(searchOpen)}
              onClick={() => setSearchOpen(true)}
            >
              <Icon name="search" size={18} />
            </button>
            <button
              type="button"
              aria-label="对齐吸附开关"
              aria-pressed={snapOn}
              title="对齐辅助线与网格吸附"
              className={railButton(snapOn)}
              onClick={() => {
                setSnapOn((v) => !v);
                showNotice(snapOn ? "已关闭对齐吸附" : "已开启对齐辅助线与网格吸附");
              }}
            >
              <Icon name="magnet" size={18} />
            </button>
            <button
              type="button"
              aria-label="快捷键说明"
              title="操作与快捷键说明 (?)"
              className={railButton(false)}
              onClick={() => setHelpOpen(true)}
            >
              <Icon name="keyboard" size={19} />
            </button>
          </div>

          {/* minimap + zoom (bottom-left) */}
          <div data-canvas-ui className="absolute bottom-3 left-2.5 z-30 flex flex-col gap-2 sm:left-3.5">
            {minimapOn && boardReady && nodes.length > 0 && (
              <Minimap
                nodes={visibleNodes}
                groups={groups}
                vp={vp}
                size={size}
                onJump={(wx, wy) =>
                  setVp((prev) => ({
                    ...prev,
                    x: sizeRef.current.width / 2 - wx * prev.scale,
                    y: sizeRef.current.height / 2 - wy * prev.scale,
                  }))
                }
              />
            )}
            <div
              className={`items-center gap-1 rounded-full border border-[var(--border)] px-1.5 py-1 shadow-2xl backdrop-blur ${
                singleSelected || selectedEdge ? "hidden sm:flex" : "flex"
              }`}
              style={{ background: "rgba(16,26,52,0.92)" }}
            >
              <button
                type="button"
                aria-label="缩小"
                className="inline-flex h-8 w-8 items-center justify-center rounded-full hover:bg-white/10"
                onClick={() => zoomBy(0.8)}
              >
                <Icon name="minus" size={15} />
              </button>
              <input
                type="range"
                aria-label="缩放比例"
                className="zoom-slider w-14 sm:w-24"
                min={Math.log(MIN_SCALE)}
                max={Math.log(MAX_SCALE)}
                step={0.01}
                value={Math.log(scale)}
                onChange={(event) => {
                  const next = Math.exp(Number(event.target.value));
                  setVp((prev) =>
                    zoomAt(prev, sizeRef.current.width / 2, sizeRef.current.height / 2, next),
                  );
                }}
              />
              <button
                type="button"
                aria-label="放大"
                className="inline-flex h-8 w-8 items-center justify-center rounded-full hover:bg-white/10"
                onClick={() => zoomBy(1.25)}
              >
                <Icon name="plus" size={15} />
              </button>
              <button
                type="button"
                aria-label="缩放至 100%"
                className="min-w-11 shrink-0 whitespace-nowrap rounded-full px-1 py-1 text-[13px] tabular-nums text-[var(--dim)] hover:bg-white/5"
                onClick={() =>
                  setVp((prev) =>
                    zoomAt(prev, sizeRef.current.width / 2, sizeRef.current.height / 2, 1),
                  )
                }
              >
                {Math.round(scale * 100)}%
              </button>
              <button
                type="button"
                aria-label="回到全景"
                title="回到全景 (F)"
                className="inline-flex h-8 w-8 items-center justify-center rounded-full hover:bg-white/10"
                onClick={fitAll}
              >
                <Icon name="maximize" size={14} />
              </button>
            </div>
          </div>

          {/* loading / error / empty states */}
          {!boardReady && !board.isError && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 text-[var(--dim)]">
              <span className="animate-pulse text-[var(--accent)]">
                <Icon name="star" size={30} />
              </span>
              <p className="text-sm">正在展开星空画布…</p>
            </div>
          )}
          {board.isError && !boardReady && (
            <div data-canvas-ui className="absolute inset-0 flex items-center justify-center px-6">
              <div className="max-w-sm rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5 text-center">
                <p className="text-[15px] font-medium">画布没打开</p>
                <p className="mt-1.5 text-sm leading-relaxed text-[var(--dim)]">
                  {board.error instanceof Error ? board.error.message : "读取失败,再试一次"}
                </p>
                <button
                  type="button"
                  className="mt-4 rounded-full px-4 py-2 text-sm font-medium"
                  style={{ background: "var(--accent)", color: "var(--on-accent)" }}
                  onClick={() => void board.refetch()}
                >
                  重新打开
                </button>
              </div>
            </div>
          )}
          {boardEmpty && (
            <div data-canvas-ui className="absolute inset-0 flex items-center justify-center px-6">
              <div className="canvas-fade-in max-w-sm rounded-2xl border border-[var(--border)] bg-[var(--surface)]/95 p-6 text-center shadow-2xl">
                <span className="inline-block text-[var(--accent)]">
                  <Icon name="star" size={30} />
                </span>
                <p
                  className="mt-2 text-lg font-semibold"
                  style={{ fontFamily: "var(--font-display)" }}
                >
                  星空画布还是空的
                </p>
                <p className="mt-1.5 text-sm leading-relaxed text-[var(--dim)]">
                  把兰未晞的设定集摆回来:S1 基准、锁定清单、S2–S12 打组排布,参考关系一并连好。
                </p>
                {/* P015-④：空画布上的操作提示（对照 TapNow 的空状态引导） */}
                <p className="mt-2 text-[12.5px] leading-relaxed text-[var(--muted)]">
                  按住{" "}
                  <kbd className="rounded border border-white/25 px-1.5 py-0.5 text-[11px] text-[var(--text)]">
                    空格
                  </kbd>{" "}
                  说一句要画的，选中的卡片会当参考
                  <br />
                  双击空白新建卡片 · 或者直接把图片拖进来
                </p>
                <button
                  type="button"
                  disabled={seedMutation.isPending}
                  className="mt-4 w-full rounded-full px-4 py-2.5 text-sm font-medium disabled:opacity-60"
                  style={{ background: "var(--accent)", color: "var(--on-accent)" }}
                  onClick={() => seedMutation.mutate()}
                >
                  {seedMutation.isPending ? "正在布置…" : "恢复预置设定集"}
                </button>
                <div className="mt-2.5 flex gap-2.5">
                  <button
                    type="button"
                    className="flex-1 rounded-full border border-[var(--border)] px-4 py-2.5 text-sm"
                    onClick={() => openTextEditor(viewportCenterWorld())}
                  >
                    新建文本
                  </button>
                  <button
                    type="button"
                    className="flex-1 rounded-full border border-[var(--border)] px-4 py-2.5 text-sm"
                    onClick={() => openFilePicker(true, viewportCenterWorld())}
                  >
                    上传图片/视频
                  </button>
                </div>
              </div>
            </div>
          )}

          {dragOver && (
            <div className="pointer-events-none absolute inset-3 z-30 flex items-center justify-center rounded-3xl border-2 border-dashed border-[var(--accent)] bg-[rgba(10,18,38,0.55)]">
              <p className="text-[15px] font-medium text-[var(--accent)]">
                松手,把图片/视频放上画布
              </p>
            </div>
          )}

          {/* P012d：按住空格松手弹出的快捷输入条。参考图跟着当前选中实时变。 */}
          <QuickComposer
            open={composerOpen}
            refs={selectedIds
              .map((id) => nodeById.get(id))
              .filter((n): n is CanvasNode => n !== undefined)
              .map((n) => ({ id: n.id, title: n.title, thumbUrl: n.thumbUrl ?? null }))}
            busy={composerBusy}
            channel={quickChannel}
            onChannelChange={(next) => {
              setQuickChannel(next);
              setQuickChannelTouched(true);
            }}
            style={quickStyle}
            onStyleChange={setQuickStyle}
            onEnhance={(brief) => api.enhancePrompt(brief)}
            onCancel={() => setComposerOpen(false)}
            onSubmit={(text) => void submitComposer(text)}
          />

          {hintVisible && boardReady && !boardEmpty && selectedIds.length === 0 && (
            <div className="pointer-events-none absolute bottom-[68px] left-1/2 z-20 w-max max-w-[88%] -translate-x-1/2 rounded-2xl border border-[var(--border)] bg-[rgba(10,18,38,0.85)] px-4 py-2 text-center text-xs leading-relaxed text-[var(--dim)] backdrop-blur sm:bottom-3 sm:rounded-full">
              左侧 + 添加 · 双击空白新建 · 卡片右侧 + 引用它生成 · 左边栏和未晞对话
            </div>
          )}

          {/* selection + button (continue from selection) */}
          {bboxScreen && selectedIds.length > 0 && !connectDrag && !composerOpen && (
            <div data-canvas-ui className="absolute z-30" style={{ left: bboxScreen.right + 26, top: bboxScreen.midY }}>
              <button
                type="button"
                aria-label="从选中节点继续创建下游节点"
                title="从这里继续:新建下游节点并自动连线"
                className="flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full shadow-2xl transition-transform hover:scale-110"
                style={{
                  background: "var(--accent)",
                  color: "var(--on-accent)",
                  border: "2px solid #0a1226",
                }}
                onClick={() => setPlusMenuOpen((v) => !v)}
              >
                <Icon name="plus" size={19} />
              </button>
              {plusMenuOpen && (
                <div
                  className="canvas-fade-in absolute left-11 top-0 w-52 -translate-y-1/2 rounded-2xl border border-[var(--border)] p-1.5 shadow-2xl backdrop-blur"
                  style={{ background: "rgba(16,26,52,0.96)" }}
                  role="menu"
                  aria-label="选择下一步节点类型"
                >
                  <p className="px-3 pb-1 pt-2 text-[11px] text-[var(--dim)]">
                    下一步节点(自动连线{selectedIds.length > 1 ? `,连接全部 ${selectedIds.length} 个` : ""})
                  </p>
                  <button type="button" className={menuItem} onClick={() => continueFromSelection("text")}>
                    <Icon name="type" size={16} />
                    文本节点
                    <span className="ml-auto text-[11px] text-[var(--dim)]">提示词 / 备注</span>
                  </button>
                  <button type="button" className={menuItem} onClick={() => continueFromSelection("image")}>
                    <Icon name="image" size={16} />
                    图片/视频节点
                    <span className="ml-auto text-[11px] text-[var(--dim)]">上传文件</span>
                  </button>
                  <button
                    type="button"
                    className={menuItem}
                    onClick={() => {
                      setPlusMenuOpen(false);
                      setChatOpen(true);
                    }}
                  >
                    <Icon name="chat" size={16} />
                    让未晞生成
                    <span className="ml-auto text-[11px] text-[var(--dim)]">对话发任务</span>
                  </button>
                </div>
              )}
            </div>
          )}

          {/* multi-selection toolbar above the selection */}
          {bboxScreen && selectedNodes.length > 1 && (
            <div
              data-canvas-ui
              className="absolute z-30 -translate-x-1/2"
              style={{
                left: clamp((bboxScreen.left + bboxScreen.right) / 2, 170, Math.max(170, size.width - 170)),
                top: Math.max(8, bboxScreen.top - 58),
              }}
            >
              <div className="canvas-fade-in flex items-center gap-0.5 whitespace-nowrap rounded-full border border-[var(--border)] px-1.5 py-1 shadow-2xl backdrop-blur" style={{ background: "rgba(16,26,52,0.94)" }}>
                <span className="px-2 text-xs text-[var(--dim)]">已选 {selectedNodes.length}</span>
                <button type="button" className={toolbarButton} onClick={groupSelection}>
                  <Icon name="group" size={15} />
                  分组
                </button>
                <button type="button" className={toolbarButton} onClick={stackSelection}>
                  <Icon name="layers" size={15} />
                  堆叠
                </button>
                <button type="button" className={toolbarButton} onClick={() => duplicateByIds(selectedIds)}>
                  <Icon name="copy" size={15} />
                  复制
                </button>
                <button type="button" className={toolbarButton} onClick={() => void downloadMany(selectedIds)}>
                  <Icon name="download" size={15} />
                  原文件
                </button>
                <button
                  type="button"
                  className={toolbarButton}
                  style={
                    confirmDeleteKey === "multi"
                      ? { background: "#b3402e", color: "#fff", fontWeight: 600 }
                      : { color: "#f0a294" }
                  }
                  onClick={() => {
                    if (confirmDeleteKey === "multi") {
                      deleteNodesByIds(selectedIds);
                    } else {
                      setConfirmDeleteKey("multi");
                      window.setTimeout(() => setConfirmDeleteKey(null), 3200);
                    }
                  }}
                >
                  <Icon name="trash" size={15} />
                  {confirmDeleteKey === "multi" ? "确认删除" : "删除"}
                </button>
              </div>
            </div>
          )}

          {/* single node / edge bottom toolbar */}
          {checklistOpen &&
            singleSelected &&
            (singleSelected.kind === "image" || singleSelected.kind === "video") &&
            (singleSelected.checklist !== null || singleSelected.prompt) && (
              <div
                data-canvas-ui
                className="canvas-fade-in absolute bottom-[76px] left-1/2 z-30 w-[min(460px,94%)] -translate-x-1/2 rounded-3xl border border-[var(--border)] p-4 shadow-2xl backdrop-blur"
                style={{ background: "rgba(16,26,52,0.97)" }}
                role="dialog"
                aria-label="一致性清单与生成信息"
              >
                <div className="flex items-center gap-2">
                  <span className="text-[var(--accent)]">
                    <Icon name="check2" size={17} />
                  </span>
                  <div
                    className="min-w-0 flex-1 truncate text-[15px] font-semibold"
                    style={{ fontFamily: "var(--font-display)" }}
                  >
                    一致性清单 · {singleSelected.title}
                  </div>
                  <button
                    type="button"
                    aria-label="关闭一致性清单"
                    className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full hover:bg-white/10"
                    onClick={() => setChecklistOpen(false)}
                  >
                    <Icon name="x" size={15} />
                  </button>
                </div>
                <p className="mt-1 text-[11.5px] leading-relaxed text-[var(--dim)]">
                  对着 S1 基准逐项核:点一下在 通过 / 不通过 / 不适用 间切换,全过再标定稿。
                </p>
                <div className="mt-3 grid grid-cols-1 gap-1.5 min-[420px]:grid-cols-2">
                  {CHECKLIST_ITEMS.map((item) => {
                    const value = singleSelected.checklist?.[item];
                    const meta =
                      value === "pass"
                        ? { label: "通过", color: "#8fd0a8" }
                        : value === "fail"
                          ? { label: "不通过", color: "#f0a294" }
                          : value === "na"
                            ? { label: "不适用", color: "#9aa0b4" }
                            : { label: "未核", color: "var(--dim)" };
                    return (
                      <button
                        key={item}
                        type="button"
                        aria-label={`清单项「${item}」当前${meta.label},点击切换`}
                        className="flex min-h-10 items-center gap-2 rounded-xl border border-[var(--border)] bg-white/[0.04] px-3 py-2 text-left text-[13px] transition-colors hover:bg-white/[0.08]"
                        onClick={() => {
                          const nextValue =
                            value === undefined
                              ? "pass"
                              : value === "pass"
                                ? "fail"
                                : value === "fail"
                                  ? "na"
                                  : undefined;
                          const nextChecklist = {
                            ...(singleSelected.checklist ?? {}),
                          };
                          if (nextValue === undefined) delete nextChecklist[item];
                          else nextChecklist[item] = nextValue;
                          patchNodeOptimistic(singleSelected.id, {
                            checklist: nextChecklist,
                          });
                          updateNodeMutation.mutate({
                            id: singleSelected.id,
                            checklist: nextChecklist,
                          });
                        }}
                      >
                        <span className="min-w-0 flex-1 truncate">{item}</span>
                        <span
                          className="shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium leading-none"
                          style={{
                            color: meta.color,
                            border: `1px solid ${meta.color}66`,
                          }}
                        >
                          {meta.label}
                        </span>
                      </button>
                    );
                  })}
                </div>
                {(singleSelected.prompt || singleSelected.ratio || singleSelected.generatedAt) && (
                  <div className="mt-3 rounded-xl bg-white/[0.04] px-3 py-2.5 text-[12px] leading-relaxed text-[var(--dim)]">
                    <div>
                      {singleSelected.kind === "video" ? "视频" : "图片"}
                      {singleSelected.ratio ? ` · ${singleSelected.ratio}` : ""}
                      {singleSelected.generatedAt
                        ? ` · 生成于 ${new Date(singleSelected.generatedAt).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false })}`
                        : ""}
                      {singleSelected.refNodeIds.length > 0
                        ? ` · 引用 ${singleSelected.refNodeIds
                            .map((id) => nodeById.get(id)?.title ?? "已删除节点")
                            .join("、")}`
                        : ""}
                    </div>
                    {singleSelected.prompt && (
                      <div className="mt-1 max-h-24 overflow-y-auto whitespace-pre-wrap text-[#c9d4f5]">
                        提示词:{singleSelected.prompt}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          {(singleSelected || selectedEdge) && (
            <div data-canvas-ui className="absolute bottom-3 left-1/2 z-30 w-max max-w-[96%] -translate-x-1/2">
              <div className="canvas-fade-in flex max-w-full flex-wrap items-center justify-center gap-1 rounded-2xl border border-[var(--border)] bg-[rgba(16,26,52,0.94)] px-2 py-1.5 shadow-2xl backdrop-blur">
                {(singleSelected?.kind === "image" ||
                  singleSelected?.kind === "video") && (
                  <>
                    <div
                      className="flex items-center gap-0.5 rounded-full bg-white/5 p-0.5"
                      role="group"
                      aria-label="节点状态"
                    >
                      {STATUS_ORDER.map((status) => {
                        const active = singleSelected.status === status;
                        return (
                          <button
                            key={status}
                            type="button"
                            aria-pressed={active}
                            className="min-h-8 rounded-full px-2.5 py-1 text-[13px] transition-colors"
                            style={
                              active
                                ? {
                                    background: STATUS_META[status].color,
                                    color: "#0a1226",
                                    fontWeight: 600,
                                  }
                                : { color: STATUS_META[status].color }
                            }
                            onClick={() => setNodeStatus(singleSelected, status)}
                          >
                            {STATUS_META[status].label}
                          </button>
                        );
                      })}
                    </div>
                    <button
                      type="button"
                      className={toolbarButton}
                      onClick={() => openNode(singleSelected)}
                    >
                      <Icon name={singleSelected.kind === "video" ? "play" : "eye"} size={16} />
                      {singleSelected.kind === "video" ? "全屏播放" : "看大图"}
                    </button>
                    <button
                      type="button"
                      className={toolbarButton}
                      onClick={() => void downloadOriginal(singleSelected)}
                    >
                      <Icon name="download" size={16} />
                      {singleSelected.kind === "video" ? "原视频" : "原图"}
                    </button>
                    {(singleSelected.checklist !== null ||
                      singleSelected.prompt) && (
                      <button
                        type="button"
                        className={toolbarButton}
                        aria-pressed={checklistOpen}
                        onClick={() => setChecklistOpen((v) => !v)}
                      >
                        <Icon name="check2" size={15} />
                        一致性清单
                      </button>
                    )}
                    <button
                      type="button"
                      className={toolbarButton}
                      onClick={() => {
                        setEditorError("");
                        setEditor({
                          mode: "edit",
                          nodeId: singleSelected.id,
                          kind: singleSelected.kind,
                          title: singleSelected.title,
                          body: "",
                        });
                      }}
                    >
                      <Icon name="pencil" size={15} />
                      改名
                    </button>
                  </>
                )}
                {singleSelected?.kind === "text" && (
                  <button
                    type="button"
                    className={toolbarButton}
                    onClick={() => openNode(singleSelected)}
                  >
                    <Icon name="pencil" size={15} />
                    编辑文字
                  </button>
                )}
                {singleSelected?.kind === "task" &&
                  (() => {
                    const task = taskByNodeId.get(singleSelected.id);
                    return (
                      <>
                        <span
                          className="px-1.5 text-[12.5px]"
                          style={{
                            color: task
                              ? TASK_STATUS_META[task.status].color
                              : "var(--dim)",
                          }}
                        >
                          {task ? TASK_STATUS_META[task.status].label : "任务占位"}
                        </span>
                        <button
                          type="button"
                          className={toolbarButton}
                          onClick={() => setChatOpen(true)}
                        >
                          <Icon name="chat" size={15} />
                          打开对话
                        </button>
                        {task &&
                          (task.status === "pending" ||
                            task.status === "generating") && (
                            <button
                              type="button"
                              className={toolbarButton}
                              style={{ color: "#f0a294" }}
                              onClick={() => cancelTaskMutation.mutate(task.id)}
                            >
                              取消任务
                            </button>
                          )}
                        {task &&
                          (task.status === "failed" ||
                            task.status === "cancelled") && (
                            <button
                              type="button"
                              className={toolbarButton}
                              onClick={() => retryTaskMutation.mutate(task.id)}
                            >
                              重试
                            </button>
                          )}
                      </>
                    );
                  })()}
                {singleSelected && (
                  <>
                    <button
                      type="button"
                      className={toolbarButton}
                      aria-label={singleSelected.locked ? "解锁节点" : "锁定节点"}
                      onClick={() => setNodeLocked(singleSelected, !singleSelected.locked)}
                    >
                      <Icon name={singleSelected.locked ? "unlock" : "lock"} size={15} />
                      {singleSelected.locked ? "解锁" : "锁定"}
                    </button>
                    <button
                      type="button"
                      className={toolbarButton}
                      style={
                        confirmDeleteKey === `node:${singleSelected.id}`
                          ? { background: "#b3402e", color: "#fff", fontWeight: 600 }
                          : { color: "#f0a294" }
                      }
                      onClick={() => requestDeleteNode(singleSelected)}
                    >
                      <Icon name="trash" size={15} />
                      {confirmDeleteKey === `node:${singleSelected.id}` ? "确认删除" : "删除"}
                    </button>
                  </>
                )}
                {selectedEdge && (
                  <>
                    <span className="px-1.5 text-xs text-[var(--dim)]">关系</span>
                    <div className="flex flex-wrap items-center gap-0.5" role="group" aria-label="连线关系">
                      {EDGE_LABELS.map((label) => {
                        const active = selectedEdge.label === label;
                        return (
                          <button
                            key={label}
                            type="button"
                            aria-pressed={active}
                            className="min-h-8 rounded-full px-2.5 py-1 text-[13px] transition-colors"
                            style={
                              active
                                ? { background: "var(--accent)", color: "var(--on-accent)", fontWeight: 600 }
                                : { color: "#c9bdf7" }
                            }
                            onClick={() => {
                              if (selectedEdge.label !== label) {
                                pushHistory();
                                updateEdgeMutation.mutate({ id: selectedEdge.id, label });
                              }
                            }}
                          >
                            {label}
                          </button>
                        );
                      })}
                    </div>
                    <button
                      type="button"
                      className={toolbarButton}
                      style={{ color: "#f0a294" }}
                      onClick={() => {
                        pushHistory();
                        deleteEdgeMutation.mutate(selectedEdge.id);
                        setSelectedEdgeId(null);
                        showNotice("连线已删除(Ctrl+Z 可撤销)");
                      }}
                    >
                      <Icon name="trash" size={15} />
                      删连线
                    </button>
                  </>
                )}
              </div>
            </div>
          )}

          {/* P012c：卡片右侧加号 → 引用该节点生成（浮层锚在卡片右边，不建中间节点） */}
          {quickGen &&
            (() => {
              const srcNode = nodeById.get(quickGen.nodeId);
              if (!srcNode) return null;
              return (
                <div
                  data-canvas-ui
                  className="canvas-fade-in absolute z-40 w-56 rounded-2xl border border-[var(--border)] p-1.5 shadow-2xl backdrop-blur"
                  style={{
                    ...clampMenu(quickGen.sx, quickGen.sy, 224, 160),
                    background: "rgba(16,26,52,0.96)",
                  }}
                  role="menu"
                  aria-label="引用该节点生成"
                >
                  <p className="px-3 pb-1 pt-2 text-[11px] text-[var(--dim)]">引用该节点生成</p>
                  <button
                    type="button"
                    className={menuItem}
                    disabled={quickGenBusy}
                    onClick={() => void runQuickGen(srcNode)}
                  >
                    <Icon name="image" size={16} />
                    图片生成
                    <span className="ml-auto text-[11px] text-[var(--dim)]">ComfyUI</span>
                  </button>
                  <p className="px-3 pb-1.5 pt-1 text-[10px] leading-relaxed text-[var(--dim)]">
                    只接图片通道 · 视频/音频还没有
                  </p>
                </div>
              );
            })()}

          {/* add menu */}
          {addMenu && (
            <div
              data-canvas-ui
              className="canvas-fade-in absolute z-40 w-60 rounded-2xl border border-[var(--border)] p-1.5 shadow-2xl backdrop-blur"
              style={{ ...clampMenu(addMenu.sx, addMenu.sy, 240, 220), background: "rgba(16,26,52,0.96)" }}
              role="menu"
              aria-label="添加节点菜单"
            >
              <p className="px-3 pb-1 pt-2 text-[11px] text-[var(--dim)]">添加节点</p>
              <button
                type="button"
                className={menuItem}
                onClick={() => {
                  const at = { x: addMenu.wx, y: addMenu.wy };
                  setAddMenu(null);
                  openTextEditor(at);
                }}
              >
                <Icon name="type" size={16} />
                文本节点
                <span className="ml-auto text-[11px] text-[var(--dim)]">T</span>
              </button>
              <button
                type="button"
                className={menuItem}
                onClick={() => {
                  const at = { x: addMenu.wx, y: addMenu.wy };
                  setAddMenu(null);
                  openFilePicker(false, at);
                }}
              >
                <Icon name="image" size={16} />
                图片/视频节点
                <span className="ml-auto text-[11px] text-[var(--dim)]">I</span>
              </button>
              <button
                type="button"
                className={menuItem}
                onClick={() => {
                  const at = { x: addMenu.wx, y: addMenu.wy };
                  setAddMenu(null);
                  openFilePicker(true, at);
                }}
              >
                <Icon name="upload" size={16} />
                上传图片/视频
                <span className="ml-auto text-[11px] text-[var(--dim)]">可多选</span>
              </button>
              <button
                type="button"
                className={menuItem}
                onClick={() => {
                  setAddMenu(null);
                  setChatOpen(true);
                }}
              >
                <Icon name="chat" size={16} />
                让未晞生成
                <span className="ml-auto text-[11px] text-[var(--dim)]">C</span>
              </button>
              <p className="px-3 pb-2 pt-1.5 text-[11px] leading-relaxed text-[var(--dim)]">
                也可以把图片/视频直接拖进画布,或复制后粘贴。
              </p>
            </div>
          )}

          {/* context menu */}
          {contextMenu && (
            <ContextMenu
              pos={clampMenu(contextMenu.sx, contextMenu.sy, 248, 460)}
              node={contextMenu.nodeId ? (nodeById.get(contextMenu.nodeId) ?? null) : null}
              group={contextMenu.groupId ? (groups.find((g) => g.id === contextMenu.groupId) ?? null) : null}
              stackCount={
                contextMenu.nodeId ? (stackCountByRep.get(contextMenu.nodeId) ?? 1) : 1
              }
              onClose={() => setContextMenu(null)}
              onOpen={(node) => {
                setContextMenu(null);
                openNode(node);
              }}
              onDownload={(node) => {
                setContextMenu(null);
                void downloadOriginal(node);
              }}
              onDuplicate={(node) => {
                setContextMenu(null);
                duplicateByIds([node.id]);
              }}
              onDelete={(node) => {
                setContextMenu(null);
                requestDeleteNode(node);
              }}
              onStatus={(node, status) => setNodeStatus(node, status)}
              onPin={(node, color) => setNodePin(node, color)}
              onLock={(node) => {
                setContextMenu(null);
                setNodeLocked(node, !node.locked);
              }}
              onGallery={(stackId) => {
                setContextMenu(null);
                setGalleryStackId(stackId);
              }}
              onUnstack={(stackId) => {
                setContextMenu(null);
                unstack(stackId);
              }}
              onRenameGroup={(group) => {
                setContextMenu(null);
                setGroupDialog({ mode: "rename", groupId: group.id, title: group.title });
              }}
              onDissolveGroup={dissolveGroup}
            />
          )}

          {/* search */}
          {searchOpen && (
            <div data-canvas-ui className="absolute left-1/2 top-3 z-40 w-[min(440px,92%)] -translate-x-1/2">
              <div className="canvas-fade-in overflow-hidden rounded-2xl border border-[var(--border)] shadow-2xl backdrop-blur" style={{ background: "rgba(16,26,52,0.96)" }}>
                <div className="flex items-center gap-2 px-3.5 py-2.5">
                  <span className="text-[var(--dim)]">
                    <Icon name="search" size={17} />
                  </span>
                  <input
                    aria-label="搜索节点名称或内容"
                    className="min-w-0 flex-1 bg-transparent text-[15px] text-[var(--text)] outline-none placeholder:text-[var(--dim)]"
                    placeholder="按名称或内容搜索节点…"
                    value={searchQuery}
                    autoFocus
                    onChange={(event) => setSearchQuery(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && searchResults[0]) {
                        locateNode(searchResults[0]);
                      }
                    }}
                  />
                  <button
                    type="button"
                    aria-label="关闭搜索"
                    className="inline-flex h-8 w-8 items-center justify-center rounded-full hover:bg-white/10"
                    onClick={() => setSearchOpen(false)}
                  >
                    <Icon name="x" size={15} />
                  </button>
                </div>
                <div className="max-h-[46dvh] overflow-y-auto border-t border-[var(--border)] p-1.5">
                  {searchResults.length === 0 ? (
                    <p className="px-3 py-3 text-sm text-[var(--dim)]">没有匹配的节点</p>
                  ) : (
                    searchResults.map((node) => (
                      <button
                        key={node.id}
                        type="button"
                        className={menuItem}
                        onClick={() => locateNode(node)}
                      >
                        <Icon name={node.kind === "image" ? "image" : node.kind === "video" ? "film" : node.kind === "task" ? "layers" : "type"} size={15} />
                        <span className="min-w-0 flex-1 truncate">{node.title}</span>
                        {node.status && (
                          <span
                            className="shrink-0 rounded-full px-2 py-0.5 text-[11px]"
                            style={{
                              color: STATUS_META[node.status].color,
                              border: `1px solid ${STATUS_META[node.status].color}66`,
                            }}
                          >
                            {STATUS_META[node.status].label}
                          </span>
                        )}
                        {(stackCountByRep.get(node.id) ?? 1) > 1 && (
                          <span className="shrink-0 text-[11px] text-[var(--dim)]">
                            堆叠 {stackCountByRep.get(node.id)}
                          </span>
                        )}
                      </button>
                    ))
                  )}
                </div>
              </div>
            </div>
          )}

          {/* toast */}
          {(notice || uploading > 0) && (
            <div
              data-canvas-ui
              role="status"
              className="absolute left-1/2 top-3 z-40 w-max max-w-[92%] -translate-x-1/2 rounded-full px-4 py-2 text-center text-[13px] shadow-xl backdrop-blur"
              style={{
                background:
                  notice?.tone === "error"
                    ? "rgba(84,26,18,0.92)"
                    : "rgba(16,26,52,0.92)",
                border: `1px solid ${notice?.tone === "error" ? "#b3402e" : "var(--border)"}`,
                color: "var(--text)",
              }}
            >
              {uploading > 0 ? `正在上传…还剩 ${uploading} 个文件` : notice?.text}
            </div>
          )}
        </div>
        </OneScreen.Fill>
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept="image/*,video/*"
        multiple={fileMultiple}
        className="hidden"
        aria-label="选择要上传的图片或视频"
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = "";
          if (files.length > 0) {
            const pending = pendingUploadRef.current;
            void processFiles(files, pending.atWorld, pending.connectFromIds);
            pendingUploadRef.current = { atWorld: null, connectFromIds: [] };
          }
        }}
      />

      {/* lightbox */}
      {lightbox && lightboxNode && (
        <div
          className="canvas-fade-in fixed inset-0 z-50 flex flex-col bg-[rgba(4,8,20,0.94)] backdrop-blur-sm"
          role="dialog"
          aria-label={`${lightboxNode.kind === "video" ? "视频" : "大图"}:${lightboxNode.title}`}
          onClick={() => setLightbox(null)}
        >
          <div
            className="flex items-center gap-2 px-4 pb-2 pt-4"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="min-w-0 flex-1">
              <div
                className="truncate text-[16px] font-semibold"
                style={{ fontFamily: "var(--font-display)" }}
              >
                {lightboxNode.title}
              </div>
              <div className="text-xs text-[var(--dim)]">
                {lightboxNode.status ? STATUS_META[lightboxNode.status].label : ""}
                {lightboxNode.naturalW && lightboxNode.naturalH
                  ? ` · ${lightboxNode.naturalW} × ${lightboxNode.naturalH}`
                  : ""}
                {lightboxNode.kind === "video"
                  ? ` · 原视频${formatDuration(lightboxNode.durationSec) ? ` · ${formatDuration(lightboxNode.durationSec)}` : ""}`
                  : " · 无损原图"}
                {lightbox.listIds.length > 1
                  ? ` · ${lightbox.listIds.indexOf(lightbox.id) + 1} / ${lightbox.listIds.length}`
                  : ""}
              </div>
            </div>
            <button
              type="button"
              className="inline-flex items-center gap-1.5 rounded-full px-3.5 py-2 text-sm font-medium"
              style={{ background: "var(--accent)", color: "var(--on-accent)" }}
              onClick={() => void downloadOriginal(lightboxNode)}
            >
              <Icon name="download" size={16} />
              {lightboxNode.kind === "video" ? "下载原视频" : "下载原图"}
            </button>
            <button
              type="button"
              aria-label="关闭大图"
              className="inline-flex h-9 w-9 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)]"
              onClick={() => setLightbox(null)}
            >
              <Icon name="x" size={17} />
            </button>
          </div>
          <div className="relative flex min-h-0 flex-1 items-center justify-center px-3 pb-5">
            {!lightboxLoaded && lightboxNode.kind !== "video" && (
              <p className="absolute text-sm text-[var(--dim)]">正在取无损原图…</p>
            )}
            {lightboxNode.kind === "video" ? (
              <video
                key={lightboxNode.id}
                src={nodeOriginalUrl(lightboxNode) ?? ""}
                poster={nodeThumbUrl(lightboxNode) ?? undefined}
                controls
                autoPlay
                playsInline
                aria-label={`播放视频:${lightboxNode.title}`}
                className="max-h-full max-w-full rounded-xl shadow-2xl"
                style={{ background: "#000" }}
                onClick={(event) => event.stopPropagation()}
              />
            ) : (
              <img
                src={nodeOriginalUrl(lightboxNode) ?? nodeThumbUrl(lightboxNode) ?? ""}
                alt={lightboxNode.title}
                className="max-h-full max-w-full rounded-xl object-contain shadow-2xl"
                style={{ opacity: lightboxLoaded ? 1 : 0, transition: "opacity 200ms" }}
                onLoad={() => setLightboxLoaded(true)}
                onClick={(event) => event.stopPropagation()}
              />
            )}
            {lightbox.listIds.length > 1 && (
              <>
                <button
                  type="button"
                  aria-label="上一张"
                  className="absolute left-3 top-1/2 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full border border-[var(--border)] bg-[rgba(16,26,52,0.9)] text-lg"
                  onClick={(event) => {
                    event.stopPropagation();
                    const index = lightbox.listIds.indexOf(lightbox.id);
                    const next =
                      lightbox.listIds[
                        (index - 1 + lightbox.listIds.length) % lightbox.listIds.length
                      ];
                    if (next) {
                      setLightboxLoaded(false);
                      setLightbox({ id: next, listIds: lightbox.listIds });
                    }
                  }}
                >
                  ‹
                </button>
                <button
                  type="button"
                  aria-label="下一张"
                  className="absolute right-3 top-1/2 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full border border-[var(--border)] bg-[rgba(16,26,52,0.9)] text-lg"
                  onClick={(event) => {
                    event.stopPropagation();
                    const index = lightbox.listIds.indexOf(lightbox.id);
                    const next = lightbox.listIds[(index + 1) % lightbox.listIds.length];
                    if (next) {
                      setLightboxLoaded(false);
                      setLightbox({ id: next, listIds: lightbox.listIds });
                    }
                  }}
                >
                  ›
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {/* stack gallery */}
      {galleryStackId && (
        <div
          className="canvas-fade-in fixed inset-0 z-50 flex items-end justify-center bg-[rgba(4,8,20,0.78)] backdrop-blur-sm sm:items-center sm:px-4"
          role="dialog"
          aria-label="堆叠画廊"
          onClick={() => setGalleryStackId(null)}
        >
          <div
            className="max-h-[88dvh] w-full max-w-2xl overflow-y-auto rounded-t-3xl border border-[var(--border)] bg-[var(--surface)] p-5 pb-safe sm:rounded-3xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-center gap-2">
              <span className="text-[var(--accent)]">
                <Icon name="layers" size={19} />
              </span>
              <div
                className="min-w-0 flex-1 truncate text-[17px] font-semibold"
                style={{ fontFamily: "var(--font-display)" }}
              >
                堆叠 · {(stackMembers.get(galleryStackId) ?? []).length} 个节点
              </div>
              <button
                type="button"
                className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border)] px-3 py-1.5 text-sm hover:bg-white/5"
                onClick={() => unstack(galleryStackId)}
              >
                <Icon name="ungroup" size={15} />
                取消堆叠
              </button>
              <button
                type="button"
                aria-label="关闭堆叠画廊"
                className="inline-flex h-9 w-9 items-center justify-center rounded-full border border-[var(--border)]"
                onClick={() => setGalleryStackId(null)}
              >
                <Icon name="x" size={16} />
              </button>
            </div>
            <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3">
              {(stackMembers.get(galleryStackId) ?? []).map((member) => (
                <button
                  key={member.id}
                  type="button"
                  className="overflow-hidden rounded-2xl border border-[var(--border)] bg-[rgba(6,12,29,0.5)] text-left transition-colors hover:border-[var(--accent)]"
                  aria-label={`查看「${member.title}」`}
                  onClick={() => {
                    if (member.kind === "image" || member.kind === "video") {
                      const mediaIds = (stackMembers.get(galleryStackId) ?? [])
                        .filter((m) => m.kind === "image" || m.kind === "video")
                        .map((m) => m.id);
                      setLightboxLoaded(false);
                      setLightbox({ id: member.id, listIds: mediaIds });
                    } else {
                      setGalleryStackId(null);
                      openNode(member);
                    }
                  }}
                >
                  {(member.kind === "image" || member.kind === "video") &&
                  nodeThumbUrl(member) ? (
                    <span className="relative block">
                      <img
                        src={nodeThumbUrl(member) ?? ""}
                        alt={member.title}
                        className="h-36 w-full object-cover"
                        loading="lazy"
                      />
                      {member.kind === "video" && (
                        <span className="absolute inset-0 flex items-center justify-center text-white drop-shadow">
                          <Icon name="play" size={26} />
                        </span>
                      )}
                    </span>
                  ) : (
                    <div className="flex h-36 flex-col px-3 py-2.5">
                      <span className="text-[13px] font-medium">{member.title}</span>
                      <span className="mt-1 line-clamp-4 whitespace-pre-wrap text-xs leading-relaxed text-[var(--dim)]">
                        {member.body}
                      </span>
                    </div>
                  )}
                  <div className="flex items-center gap-1.5 px-2.5 py-2">
                    <span className="min-w-0 flex-1 truncate text-xs">{member.title}</span>
                    {member.status && (
                      <span
                        className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] leading-none"
                        style={{
                          color: STATUS_META[member.status].color,
                          border: `1px solid ${STATUS_META[member.status].color}66`,
                        }}
                      >
                        {STATUS_META[member.status].label}
                      </span>
                    )}
                  </div>
                </button>
              ))}
            </div>
            <p className="mt-3 text-xs leading-relaxed text-[var(--dim)]">
              点任意一项看大图/播视频,左右切换同叠内容;取消堆叠会把节点重新铺回画布,连线不变。
            </p>
          </div>
        </div>
      )}

      {/* editor */}
      {editor && (
        <div
          className="canvas-fade-in fixed inset-0 z-50 flex items-end justify-center bg-[rgba(4,8,20,0.72)] backdrop-blur-sm sm:items-center sm:px-4"
          role="dialog"
          aria-label={editor.mode === "create-text" ? "新建文本节点" : "编辑节点"}
          onClick={() => {
            setEditor(null);
            setMention(null);
          }}
        >
          <form
            className="w-full max-w-lg rounded-t-3xl border border-[var(--border)] bg-[var(--surface)] p-5 pb-safe sm:rounded-3xl"
            onClick={(event) => event.stopPropagation()}
            onSubmit={(event) => {
              event.preventDefault();
              saveEditor();
            }}
          >
            <div
              className="text-[17px] font-semibold"
              style={{ fontFamily: "var(--font-display)" }}
            >
              {editor.mode === "create-text"
                ? editor.connectFromIds.length > 0
                  ? "新建下游文本节点"
                  : "新建文本节点"
                : editor.kind === "text"
                  ? "编辑文本节点"
                  : editor.kind === "video"
                    ? "给视频改个名字"
                    : editor.kind === "task"
                      ? "给任务改个名字"
                      : "给图片改个名字"}
            </div>
            {editor.mode === "create-text" && editor.connectFromIds.length > 0 && (
              <p className="mt-1 text-xs text-[var(--dim)]">
                保存后自动连线到选中的 {editor.connectFromIds.length} 个上游节点。
              </p>
            )}
            <label className="mt-4 block text-xs text-[var(--dim)]" htmlFor="editor-title">
              标题
            </label>
            <input
              id="editor-title"
              {...FIELDS.createTextNode.title}
              aria-label="节点标题"
              className="mt-1.5 w-full rounded-xl border border-[var(--border)] bg-[rgba(6,12,29,0.6)] px-3.5 py-2.5 text-[15px] text-[var(--text)] outline-none focus:border-[var(--accent)]"
              placeholder="比如:冬日装提示词"
              value={editor.title}
              autoFocus
              onChange={(event) => setEditor({ ...editor, title: event.target.value })}
            />
            {(editor.mode === "create-text" || editor.kind === "text") && (
              <>
                <label className="mt-4 block text-xs text-[var(--dim)]" htmlFor="editor-body">
                  正文
                  {editorUpstreamImages.length > 0 && (
                    <span className="ml-2 text-[var(--accent)]">
                      输入 @ 可引用上游图片({editorUpstreamImages.length} 张已连接)
                    </span>
                  )}
                </label>
                <div className="relative">
                  <textarea
                    id="editor-body"
                    ref={bodyRef}
                    {...FIELDS.createTextNode.body}
                    aria-label="节点正文"
                    className="mt-1.5 w-full resize-y rounded-xl border border-[var(--border)] bg-[rgba(6,12,29,0.6)] px-3.5 py-2.5 text-[14px] leading-relaxed text-[var(--text)] outline-none focus:border-[var(--accent)]"
                    placeholder={
                      editorUpstreamImages.length > 0
                        ? "比如:@S1_half.png 保持脸和服装不变,换冬日场景…"
                        : "提示词、备注、选题,写在这里…"
                    }
                    rows={9}
                    value={editor.body}
                    onChange={(event) => {
                      setEditor({ ...editor, body: event.target.value });
                      updateMention(event.target.value, event.target.selectionStart ?? 0);
                    }}
                    onClick={(event) =>
                      updateMention(editor.body, event.currentTarget.selectionStart ?? 0)
                    }
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && mention) {
                        const first = editorUpstreamImages.find((n) =>
                          (n.origFilename ?? n.title)
                            .toLowerCase()
                            .includes(mention.query.toLowerCase()),
                        );
                        if (first) {
                          event.preventDefault();
                          insertMention(first);
                        }
                      }
                    }}
                  />
                  {mention && (
                    <div
                      className="absolute bottom-full left-0 z-10 mb-1.5 max-h-56 w-72 overflow-y-auto rounded-2xl border border-[var(--border)] p-1.5 shadow-2xl"
                      style={{ background: "rgba(16,26,52,0.97)" }}
                      role="listbox"
                      aria-label="引用上游图片"
                    >
                      {editorUpstreamImages.length === 0 ? (
                        <p className="px-3 py-2.5 text-[13px] leading-relaxed text-[var(--dim)]">
                          还没有连上游图片。先在画布上把参考图连到这个节点,再用 @ 引用它。
                        </p>
                      ) : (
                        editorUpstreamImages
                          .filter((n) =>
                            (n.origFilename ?? n.title)
                              .toLowerCase()
                              .includes(mention.query.toLowerCase()),
                          )
                          .map((node) => (
                            <button
                              key={node.id}
                              type="button"
                              role="option"
                              aria-selected="false"
                              className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-sm hover:bg-white/10"
                              onClick={() => insertMention(node)}
                            >
                              {nodeThumbUrl(node) ? (
                                <img
                                  src={nodeThumbUrl(node) ?? ""}
                                  alt=""
                                  className="h-9 w-9 shrink-0 rounded-lg object-cover"
                                />
                              ) : (
                                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-white/5 text-[var(--dim)]">
                                  <Icon name="image" size={16} />
                                </span>
                              )}
                              <span className="min-w-0">
                                <span className="block truncate">
                                  @{node.origFilename ?? node.title}
                                </span>
                                <span className="block truncate text-[11px] text-[var(--dim)]">
                                  {node.title}
                                </span>
                              </span>
                            </button>
                          ))
                      )}
                    </div>
                  )}
                </div>
              </>
            )}
            {editorError && (
              <p role="alert" className="mt-3 text-sm text-[#f0a294]">
                {editorError}
              </p>
            )}
            <div className="mt-5 flex gap-2.5">
              <button
                type="button"
                className="flex-1 rounded-full border border-[var(--border)] px-4 py-2.5 text-sm"
                onClick={() => {
                  setEditor(null);
                  setMention(null);
                }}
              >
                取消
              </button>
              <button
                type="submit"
                className="flex-1 rounded-full px-4 py-2.5 text-sm font-medium"
                style={{ background: "var(--accent)", color: "var(--on-accent)" }}
              >
                保存到画布
              </button>
            </div>
          </form>
        </div>
      )}

      {/* group name dialog */}
      {groupDialog && (
        <GroupDialog
          key={groupDialog.mode === "rename" ? groupDialog.groupId : "create"}
          title={groupDialog.mode === "rename" ? "给分组改名" : "新建分组"}
          initial={groupDialog.mode === "rename" ? groupDialog.title : ""}
          confirmLabel={groupDialog.mode === "rename" ? "保存名字" : "建分组"}
          onCancel={() => setGroupDialog(null)}
          onConfirm={confirmGroupDialog}
        />
      )}

      {/* help / shortcuts */}
      {helpOpen && (
        <div
          className="canvas-fade-in fixed inset-0 z-50 flex items-end justify-center bg-[rgba(4,8,20,0.72)] backdrop-blur-sm sm:items-center sm:px-4"
          role="dialog"
          aria-label="操作与快捷键说明"
          onClick={() => setHelpOpen(false)}
        >
          <div
            className="max-h-[88dvh] w-full max-w-lg overflow-y-auto rounded-t-3xl border border-[var(--border)] bg-[var(--surface)] p-5 pb-safe sm:rounded-3xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <div
                className="text-[17px] font-semibold"
                style={{ fontFamily: "var(--font-display)" }}
              >
                这张画布怎么用
              </div>
              <button
                type="button"
                aria-label="关闭操作说明"
                className="inline-flex h-9 w-9 items-center justify-center rounded-full border border-[var(--border)]"
                onClick={() => setHelpOpen(false)}
              >
                <Icon name="x" size={16} />
              </button>
            </div>
            <ul className="mt-4 space-y-2.5 text-sm leading-relaxed text-[#c9d4f5]">
              <li><b className="text-[var(--text)]">排布</b>:左边放基准与锁定,中间是设定差分,右边留生成结果,连线从左向右走。点顶部「整理画布」一键按这个分层排好(可撤销),不点不会动你摆好的位置。</li>
              <li><b className="text-[var(--text)]">添加节点</b>:左侧工具栏顶部 +,或双击画布空白处在鼠标位置添加;图片也能直接拖进画布、复制后粘贴。</li>
              <li><b className="text-[var(--text)]">从一个节点继续</b>:选中节点后点它右侧的 + 按钮,选文本或图片,新节点出现在右侧并自动连线;多选后点 +,新节点同时连接全部选中节点。</li>
              <li><b className="text-[var(--text)]">多选</b>:选择工具下在空白处拖出选框,或 Shift 点选;选区上方工具栏可分组、堆叠、复制、批量下载原图、删除。手机上切到选择工具框选,长按代替右键。</li>
              <li><b className="text-[var(--text)]">分组与堆叠</b>:分组框拖标题栏整组移动,双击标题改名,框上按钮解散;堆叠把多张收成一叠,点角标展开画廊,可取消堆叠重新铺开。</li>
              <li><b className="text-[var(--text)]">节点操作</b>:悬停或选中节点有快捷工具栏(下载原图、全屏、复制、删除);右键/长按菜单还能标状态、锁定防误删、打颜色 Pin。拖节点右侧金色圆点到另一个节点手动连线。</li>
              <li><b className="text-[var(--text)]">移动与缩放</b>:滚轮缩放(以指针为中心),Shift+滚轮横向平移,Ctrl+滚轮或双指捏合也是缩放;抓手工具拖动画布,空格+拖动也可以。左下角小地图点按跳转、拖视口框移动;磁吸开关控制对齐辅助线与网格吸附。</li>
              <li><b className="text-[var(--text)]">文本 @ 引用</b>:双击文本节点编辑,正文里输入 @ 会弹出已连接的上游图片,选中插入 @文件名 引用标记,写清怎么用这张参考图。</li>
              <li><b className="text-[var(--text)]">状态标记</b>:
                <span style={{ color: STATUS_META.baseline.color }}> 基准</span>、
                <span style={{ color: STATUS_META.candidate.color }}>候选</span>、
                <span style={{ color: STATUS_META.final.color }}>定稿</span>、
                <span style={{ color: STATUS_META.discarded.color }}>废图</span>
                ;废图只灰掉,不删除,免得重蹈覆辙。</li>
              <li><b className="text-[var(--text)]">和未晞对话生成</b>:点左边栏「和未晞对话」(或按 C)打开抽屉,直接聊天,或选图片/视频、比例、数量/时长发任务;输入 @ 引用画布节点当参考,也可一键引用当前选中节点。发送后任务节点先落在画布右侧并连好血缘线,未晞生成完结果自动取代它落位,回复附缩略图点按定位。任务可取消,失败可重试,重试另落新节点不覆盖旧结果。</li>
              <li><b className="text-[var(--text)]">视频节点</b>:上传/拖放视频文件即可成节点,画布上点播放键预览,双击全屏播放,可下载原文件;与图片一样连线、分组、堆叠、标状态。</li>
              <li><b className="text-[var(--text)]">一致性清单</b>:生成结果节点选中后点底部「一致性清单」,对着 S1 逐项核银白渐变紫发、星芒瞳、M 四处、腰封无字等八项,通过/不通过/不适用,全过再标定稿;面板里也能看到完整提示词、引用节点与生成时间。</li>
              <li><b className="text-[var(--text)]">按画布来</b>:任务若一直待处理,回聊天跟我说「按画布来」,我会读取队列生成写回,和画布内发送走同一条路。</li>
            </ul>
            <div className="mt-5">
              <div className="text-sm font-semibold">快捷键</div>
              <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-[13px] text-[#c9d4f5]">
                <dt className="text-[var(--dim)]">Ctrl/⌘ + C / V</dt><dd>复制 / 粘贴节点(也可粘贴图片)</dd>
                <dt className="text-[var(--dim)]">Delete</dt><dd>删除选中节点或连线</dd>
                <dt className="text-[var(--dim)]">Ctrl/⌘ + Z</dt><dd>撤销</dd>
                <dt className="text-[var(--dim)]">Ctrl/⌘ + Shift + Z</dt><dd>重做</dd>
                <dt className="text-[var(--dim)]">Ctrl/⌘ + F</dt><dd>按名称/内容搜索并定位</dd>
                <dt className="text-[var(--dim)]">F</dt><dd>回到全景</dd>
                <dt className="text-[var(--dim)]">M</dt><dd>小地图开关</dd>
                <dt className="text-[var(--dim)]">N / T / I</dt><dd>添加菜单 / 文本节点 / 图片视频节点</dd>
                <dt className="text-[var(--dim)]">C</dt><dd>打开/关闭和未晞对话</dd>
                <dt className="text-[var(--dim)]">V / H</dt><dd>选择工具 / 抓手工具</dd>
                <dt className="text-[var(--dim)]">+ / −</dt><dd>放大 / 缩小</dd>
                <dt className="text-[var(--dim)]">?</dt><dd>本说明</dd>
                <dt className="text-[var(--dim)]">Esc</dt><dd>关闭菜单或取消选择</dd>
              </dl>
            </div>
            <p className="mt-4 rounded-xl bg-white/5 px-3.5 py-2.5 text-[13px] leading-relaxed text-[var(--dim)]">
              S1 半身主图是唯一外形基准。位置、分组、堆叠、连线、状态、对话与任务都会自动保存,关掉重开都在;下载永远给原文件。
            </p>
          </div>
        </div>
      )}

      {boardDialog && (
        <div className="absolute inset-0 z-50 flex items-center justify-center bg-[rgba(6,12,29,0.55)] px-6">
          <div className="w-full max-w-sm rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-2xl">
            {boardDialog.mode === "delete" ? (
              <>
                <p className="text-[15px] font-medium">删除「{boardDialog.title}」？</p>
                <p className="mt-1.5 text-sm leading-relaxed text-[var(--dim)]">
                  节点、对话、任务和媒体将一并删除。
                </p>
                <div className="mt-4 flex gap-2">
                  <button
                    type="button"
                    className="flex-1 rounded-full border border-[var(--border)] px-4 py-2 text-sm"
                    onClick={() => setBoardDialog(null)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="flex-1 rounded-full px-4 py-2 text-sm font-medium"
                    style={{ background: "var(--accent)", color: "var(--on-accent)" }}
                    onClick={confirmDeleteBoard}
                  >
                    删除
                  </button>
                </div>
              </>
            ) : (
              <>
                <p className="text-[15px] font-medium">
                  {boardDialog.mode === "create" ? "新建画布" : "给画布改名"}
                </p>
                <input
                  autoFocus
                  value={boardName}
                  onChange={(event) => setBoardName(event.target.value)}
                  placeholder="画布名称"
                  className="mt-3 w-full rounded-xl border border-[var(--border)] bg-[var(--bg-deep)] px-3 py-2 text-sm text-[var(--text)] outline-none"
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && boardDialog.mode === "rename") submitRenameBoard();
                  }}
                />
                <div className="mt-4 flex flex-col gap-2">
                  {boardDialog.mode === "create" ? (
                    <>
                      <button
                        type="button"
                        disabled={!boardName.trim()}
                        className="rounded-full px-4 py-2 text-sm font-medium disabled:opacity-40"
                        style={{ background: "var(--accent)", color: "var(--on-accent)" }}
                        onClick={() => submitNewBoard(false)}
                      >
                        空白开始
                      </button>
                      <button
                        type="button"
                        disabled={!boardName.trim()}
                        className="rounded-full border border-[var(--border)] px-4 py-2 text-sm disabled:opacity-40"
                        onClick={() => submitNewBoard(true)}
                      >
                        摆上 S1–S12 设定集
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      disabled={!boardName.trim()}
                      className="rounded-full px-4 py-2 text-sm font-medium disabled:opacity-40"
                      style={{ background: "var(--accent)", color: "var(--on-accent)" }}
                      onClick={submitRenameBoard}
                    >
                      保存名称
                    </button>
                  )}
                  <button
                    type="button"
                    className="rounded-full px-4 py-2 text-sm text-[var(--dim)]"
                    onClick={() => setBoardDialog(null)}
                  >
                    取消
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      <ChatDrawer
        open={chatOpen}
        boardId={activeBoardId}
        onClose={() => setChatOpen(false)}
        nodes={nodes}
        selectedNodes={selectedNodes}
        onLocate={locateFromChat}
        onNotice={showNotice}
      />

      <SettingsPanel
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
      />
    </OneScreen>
  );
}

// --- minimap --------------------------------------------------------------------

function Minimap({
  nodes,
  groups,
  vp,
  size,
  onJump,
}: {
  nodes: CanvasNode[];
  groups: CanvasGroup[];
  vp: Viewport;
  size: { width: number; height: number };
  onJump: (wx: number, wy: number) => void;
}) {
  const viewRect: Rect = {
    x: -vp.x / vp.scale,
    y: -vp.y / vp.scale,
    w: size.width / vp.scale,
    h: size.height / vp.scale,
  };
  const bounds = boundsOf([...nodes, ...groups, viewRect]) ?? viewRect;
  const pad = Math.max(bounds.w, bounds.h) * 0.04;
  const vb = {
    x: bounds.x - pad,
    y: bounds.y - pad,
    w: bounds.w + pad * 2,
    h: bounds.h + pad * 2,
  };
  const draggingRef = useRef(false);

  const jumpFromEvent = (event: ReactPointerEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const wx = vb.x + ((event.clientX - rect.left) / rect.width) * vb.w;
    const wy = vb.y + ((event.clientY - rect.top) / rect.height) * vb.h;
    onJump(wx, wy);
  };

  return (
    <div
      className="overflow-hidden rounded-2xl border border-[var(--border)] shadow-2xl backdrop-blur"
      style={{ background: "rgba(10,18,38,0.88)" }}
    >
      <svg
        role="button"
        aria-label="小地图:点击跳转,拖动移动视口"
        className="block h-[76px] w-[124px] cursor-pointer sm:h-[104px] sm:w-[168px]"
        viewBox={`${vb.x} ${vb.y} ${vb.w} ${vb.h}`}
        preserveAspectRatio="none"
        style={{ touchAction: "none" }}
        onPointerDown={(event) => {
          draggingRef.current = true;
          event.currentTarget.setPointerCapture(event.pointerId);
          jumpFromEvent(event);
        }}
        onPointerMove={(event) => {
          if (draggingRef.current) jumpFromEvent(event);
        }}
        onPointerUp={() => {
          draggingRef.current = false;
        }}
        onPointerCancel={() => {
          draggingRef.current = false;
        }}
      >
        {groups.map((group) => (
          <rect
            key={group.id}
            x={group.x}
            y={group.y}
            width={group.w}
            height={group.h}
            rx={Math.max(group.w, group.h) * 0.02}
            fill={`${group.color}22`}
            stroke={`${group.color}88`}
            strokeWidth={vb.w / 220}
          />
        ))}
        {nodes.map((node) => (
          <rect
            key={node.id}
            x={node.x}
            y={node.y}
            width={node.w}
            height={node.h}
            rx={Math.max(node.w, node.h) * 0.04}
            fill={
              node.kind === "text"
                ? "rgba(201,212,245,0.75)"
                : node.kind === "task"
                  ? "#b39df2"
                  : node.status
                    ? STATUS_META[node.status].color
                    : "#7fb3e8"
            }
            opacity={node.status === "discarded" ? 0.35 : 0.9}
          />
        ))}
        <rect
          x={viewRect.x}
          y={viewRect.y}
          width={viewRect.w}
          height={viewRect.h}
          fill="rgba(238,241,255,0.06)"
          stroke="rgba(238,241,255,0.9)"
          strokeWidth={vb.w / 140}
        />
      </svg>
    </div>
  );
}

// --- context menu -----------------------------------------------------------------

function ContextMenu({
  pos,
  node,
  group,
  stackCount,
  onClose,
  onOpen,
  onDownload,
  onDuplicate,
  onDelete,
  onStatus,
  onPin,
  onLock,
  onGallery,
  onUnstack,
  onRenameGroup,
  onDissolveGroup,
}: {
  pos: { left: number; top: number };
  node: CanvasNode | null;
  group: CanvasGroup | null;
  stackCount: number;
  onClose: () => void;
  onOpen: (node: CanvasNode) => void;
  onDownload: (node: CanvasNode) => void;
  onDuplicate: (node: CanvasNode) => void;
  onDelete: (node: CanvasNode) => void;
  onStatus: (node: CanvasNode, status: NodeStatus) => void;
  onPin: (node: CanvasNode, color: string | null) => void;
  onLock: (node: CanvasNode) => void;
  onGallery: (stackId: string) => void;
  onUnstack: (stackId: string) => void;
  onRenameGroup: (group: CanvasGroup) => void;
  onDissolveGroup: (group: CanvasGroup) => void;
}) {
  const item =
    "flex w-full items-center gap-2.5 rounded-xl px-3 py-2.5 text-left text-sm text-[var(--text)] transition-colors hover:bg-white/10 active:bg-white/15";
  return (
    <div
      data-canvas-ui
      className="canvas-fade-in absolute z-40 w-60 rounded-2xl border border-[var(--border)] p-1.5 shadow-2xl backdrop-blur"
      style={{ ...pos, background: "rgba(16,26,52,0.97)" }}
      role="menu"
      aria-label={node ? `节点菜单:${node.title}` : group ? `分组菜单:${group.title}` : "菜单"}
    >
      {node && (
        <>
          <p className="truncate px-3 pb-1 pt-2 text-[11px] text-[var(--dim)]">{node.title}</p>
          {node.stackId && stackCount > 1 && (
            <>
              <button type="button" className={item} onClick={() => node.stackId && onGallery(node.stackId)}>
                <Icon name="layers" size={16} />
                展开堆叠({stackCount})
              </button>
              <button type="button" className={item} onClick={() => node.stackId && onUnstack(node.stackId)}>
                <Icon name="ungroup" size={16} />
                取消堆叠
              </button>
            </>
          )}
          <button type="button" className={item} onClick={() => onOpen(node)}>
            <Icon
              name={
                node.kind === "image" || node.kind === "video"
                  ? "maximize"
                  : node.kind === "task"
                    ? "chat"
                    : "pencil"
              }
              size={16}
            />
            {node.kind === "image"
              ? "全屏查看"
              : node.kind === "video"
                ? "全屏播放"
                : node.kind === "task"
                  ? "打开对话看任务"
                  : "编辑文字"}
          </button>
          {(node.kind === "image" || node.kind === "video") && (
            <button type="button" className={item} onClick={() => onDownload(node)}>
              <Icon name="download" size={16} />
              {node.kind === "video" ? "下载原视频" : "下载原图"}
            </button>
          )}
          <button type="button" className={item} onClick={() => onDuplicate(node)}>
            <Icon name="copy" size={16} />
            复制副本
          </button>
          {(node.kind === "image" || node.kind === "video") && (
            <div className="px-3 py-2">
              <p className="mb-1.5 text-[11px] text-[var(--dim)]">状态标记</p>
              <div className="flex flex-wrap gap-1" role="group" aria-label="状态标记">
                {STATUS_ORDER.map((status) => {
                  const active = node.status === status;
                  return (
                    <button
                      key={status}
                      type="button"
                      aria-pressed={active}
                      className="min-h-8 rounded-full px-2.5 py-1 text-[13px]"
                      style={
                        active
                          ? { background: STATUS_META[status].color, color: "#0a1226", fontWeight: 600 }
                          : { color: STATUS_META[status].color, border: `1px solid ${STATUS_META[status].color}55` }
                      }
                      onClick={() => onStatus(node, status)}
                    >
                      {STATUS_META[status].label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          <div className="px-3 py-2">
            <p className="mb-1.5 text-[11px] text-[var(--dim)]">颜色 Pin</p>
            <div className="flex items-center gap-1.5" role="group" aria-label="颜色 Pin">
              {PIN_COLORS.map((color) => (
                <button
                  key={color}
                  type="button"
                  aria-label={`Pin 标记 ${color}`}
                  aria-pressed={node.pinColor === color}
                  className="h-7 w-7 rounded-full"
                  style={{
                    background: color,
                    border:
                      node.pinColor === color
                        ? "2.5px solid #eef1ff"
                        : "2px solid rgba(10,18,38,0.8)",
                    minHeight: 0,
                  }}
                  onClick={() => onPin(node, node.pinColor === color ? null : color)}
                />
              ))}
              <button
                type="button"
                aria-label="清除 Pin"
                className="ml-1 inline-flex h-7 items-center rounded-full px-2 text-xs text-[var(--dim)] hover:bg-white/10"
                style={{ minHeight: 0 }}
                onClick={() => onPin(node, null)}
              >
                无
              </button>
            </div>
          </div>
          <button type="button" className={item} onClick={() => onLock(node)}>
            <Icon name={node.locked ? "unlock" : "lock"} size={16} />
            {node.locked ? "解锁节点" : "锁定节点(防误删)"}
          </button>
          <button
            type="button"
            className={item}
            style={{ color: node.locked ? "var(--dim)" : "#f0a294" }}
            onClick={() => onDelete(node)}
          >
            <Icon name="trash" size={16} />
            删除{node.stackId && stackCount > 1 ? `整叠(${stackCount})` : ""}
          </button>
        </>
      )}
      {group && !node && (
        <>
          <p className="truncate px-3 pb-1 pt-2 text-[11px] text-[var(--dim)]">分组 · {group.title}</p>
          <button type="button" className={item} onClick={() => onRenameGroup(group)}>
            <Icon name="pencil" size={16} />
            改名
          </button>
          <button type="button" className={item} onClick={() => onDissolveGroup(group)}>
            <Icon name="ungroup" size={16} />
            解散分组(节点保留)
          </button>
        </>
      )}
      <button type="button" className={`${item} text-[var(--dim)]`} onClick={onClose}>
        <Icon name="x" size={15} />
        关闭菜单
      </button>
    </div>
  );
}

// --- group name dialog --------------------------------------------------------------

function GroupDialog({
  title,
  initial,
  confirmLabel,
  onCancel,
  onConfirm,
}: {
  title: string;
  initial: string;
  confirmLabel: string;
  onCancel: () => void;
  onConfirm: (title: string) => void;
}) {
  const [value, setValue] = useState(initial);
  const [error, setError] = useState("");
  return (
    <div
      className="canvas-fade-in fixed inset-0 z-50 flex items-end justify-center bg-[rgba(4,8,20,0.72)] backdrop-blur-sm sm:items-center sm:px-4"
      role="dialog"
      aria-label={title}
      onClick={onCancel}
    >
      <form
        className="w-full max-w-sm rounded-t-3xl border border-[var(--border)] bg-[var(--surface)] p-5 pb-safe sm:rounded-3xl"
        onClick={(event) => event.stopPropagation()}
        onSubmit={(event) => {
          event.preventDefault();
          if (!value.trim()) {
            setError("分组名不能为空");
            return;
          }
          onConfirm(value);
        }}
      >
        <div className="text-[17px] font-semibold" style={{ fontFamily: "var(--font-display)" }}>
          {title}
        </div>
        <label className="mt-4 block text-xs text-[var(--dim)]" htmlFor="group-title">
          分组名
        </label>
        <input
          id="group-title"
          {...FIELDS.createGroup.title}
          aria-label="分组名"
          className="mt-1.5 w-full rounded-xl border border-[var(--border)] bg-[rgba(6,12,29,0.6)] px-3.5 py-2.5 text-[15px] text-[var(--text)] outline-none focus:border-[var(--accent)]"
          placeholder="比如:冬日装差分"
          value={value}
          autoFocus
          onChange={(event) => setValue(event.target.value)}
        />
        {error && (
          <p role="alert" className="mt-3 text-sm text-[#f0a294]">
            {error}
          </p>
        )}
        <div className="mt-5 flex gap-2.5">
          <button
            type="button"
            className="flex-1 rounded-full border border-[var(--border)] px-4 py-2.5 text-sm"
            onClick={onCancel}
          >
            取消
          </button>
          <button
            type="submit"
            className="flex-1 rounded-full px-4 py-2.5 text-sm font-medium"
            style={{ background: "var(--accent)", color: "var(--on-accent)" }}
          >
            {confirmLabel}
          </button>
        </div>
      </form>
    </div>
  );
}
