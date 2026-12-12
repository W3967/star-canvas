// 和未晞对话:右侧对话抽屉。
// 消息与生成任务都持久保存;发送生成任务会在画布右侧落一个任务节点,
// 兰未晞被唤起后生成并把结果写回画布,回复出现在这里。状态只按真实
// 进度显示:待处理就是待处理,不假装正在生成。
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FIELDS } from "./lib/fields";
import { api, type ApiResponse } from "./api";
import { STYLE_PRESETS, applyStyle } from "./lib/styles";
import { shouldClearComposer } from "./keepDraft";
import { PRESET_ASSETS } from "./presets";

type Board = ApiResponse<typeof api, "getBoard">;
export type CanvasNode = Board["nodes"][number];
type Conversation = ApiResponse<typeof api, "getConversation">;
export type ChatMessage = Conversation["messages"][number];
export type GenTask = Conversation["tasks"][number];
type Mode = "chat" | "image" | "video";
type Ratio = "1:1" | "3:4" | "4:3" | "9:16" | "16:9" | "21:9";
type DurationTier = "short" | "medium" | "long";

const RATIOS: Ratio[] = ["1:1", "3:4", "4:3", "9:16", "16:9", "21:9"];
const DURATIONS: { value: DurationTier; label: string }[] = [
  { value: "short", label: "短 · 约5秒" },
  { value: "medium", label: "中 · 约10秒" },
  { value: "long", label: "长 · 约15秒" },
];

export const TASK_STATUS_META: Record<
  GenTask["status"],
  { label: string; color: string }
> = {
  pending: { label: "待处理", color: "#f2c572" },
  generating: { label: "生成中", color: "#b39df2" },
  completed: { label: "已完成", color: "#8fd0a8" },
  failed: { label: "失败", color: "#f0a294" },
  cancelled: { label: "已取消", color: "#9aa0b4" },
};

function nodeThumb(node: CanvasNode | undefined): string | null {
  if (!node) return null;
  if (node.presetKey) return PRESET_ASSETS[node.presetKey]?.thumbUrl ?? null;
  return node.thumbUrl ?? node.posterUrl;
}

function formatTime(ts: number): string {
  const date = new Date(ts);
  const now = new Date();
  const hm = date.toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) return hm;
  return `${date.getMonth() + 1}月${date.getDate()}日 ${hm}`;
}

const ICONS: Record<string, string[]> = {
  x: ["M18 6 6 18", "M6 6l12 12"],
  send: ["M22 2 11 13", "M22 2l-7 20-4-9-9-4z"],
  chat: ["M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"],
  image: ["M21 15l-5-5L5 21"],
  film: ["M4 4h16v16H4z", "M4 9h16", "M4 15h16", "M9 4v16", "M15 4v16"],
  at: ["M12 12m-4 0a4 4 0 1 0 8 0a4 4 0 1 0-8 0", "M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-3.9 7.9"],
  plus: ["M12 5v14", "M5 12h14"],
  star: ["M12 3l1.9 5.7 5.6 1.3-5.6 1.9L12 17.5l-1.9-5.6L4.5 10l5.6-1.3Z"],
  refresh: ["M21 12a9 9 0 1 1-2.6-6.4", "M21 3v6h-6"],
  ban: ["M5.6 5.6a9 9 0 1 0 12.8 12.8a9 9 0 0 0-12.8-12.8z", "M5.6 5.6l12.8 12.8"],
  check: ["M20 6 9 17l-5-5"],
  play: ["M6 4l14 8-14 8z"],
  type: ["M4 7V4h16v3", "M9 20h6", "M12 4v16"],
  layers: ["M12 3l9 5-9 5-9-5z", "M3 13l9 5 9-5"],
};

function CIcon({ name, size = 16 }: { name: string; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="shrink-0"
    >
      {name === "image" && (
        <>
          <rect x="3" y="3" width="18" height="18" rx="2" />
          <circle cx="9" cy="9" r="2" />
        </>
      )}
      {(ICONS[name] ?? []).map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}

function kindIcon(kind: CanvasNode["kind"]): string {
  if (kind === "image") return "image";
  if (kind === "video") return "film";
  if (kind === "task") return "layers";
  return "type";
}

export function ChatDrawer({
  open,
  boardId,
  onClose,
  nodes,
  selectedNodes,
  onLocate,
  onNotice,
}: {
  open: boolean;
  boardId: string | null;
  onClose: () => void;
  nodes: CanvasNode[];
  selectedNodes: CanvasNode[];
  onLocate: (nodeId: string) => void;
  onNotice: (text: string, tone?: "info" | "error") => void;
}) {
  const queryClient = useQueryClient();
  const boardIdRef = useRef(boardId);
  boardIdRef.current = boardId;
  const conversation = useQuery({
    queryKey: ["conversation", boardId],
    queryFn: () => api.getConversation({ boardId: boardId as string }),
    enabled: Boolean(boardId),
    refetchInterval: open ? 3500 : false,
  });
  const messages = useMemo(
    () => conversation.data?.messages ?? [],
    [conversation.data],
  );
  const tasks = useMemo(() => conversation.data?.tasks ?? [], [conversation.data]);
  const taskById = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  // P015：资产库里的图也能直接当参考（不用先拖到画布上再 @）。
  // refs 里用 `asset:<id>` 表示资产，后端 collect_ref_images 认这个前缀。
  const assetsQuery = useQuery({ queryKey: ["assets"], queryFn: () => api.listAssets({}) });
  const assetsById = useMemo(
    () => new Map((assetsQuery.data ?? []).map((a) => [a.id, a])),
    [assetsQuery.data],
  );
  const [assetPickerOpen, setAssetPickerOpen] = useState(false);
  const pendingCount = tasks.filter(
    (t) => t.status === "pending" || t.status === "generating",
  ).length;

  const [mode, setMode] = useState<Mode>("image");
  const [ratio, setRatio] = useState<Ratio>("3:4");
  const [count, setCount] = useState(1);
  const [durationTier, setDurationTier] = useState<DurationTier>("medium");
  // P007B：生图通道。本机 ComfyUI 零费用；豆包走火山方舟（按张计费）。
  // P014：豆包客户端走本机客户端权益/免费额度。
  const [channel, setChannel] = useState<"comfy" | "doubao" | "doubao-app">("comfy");
  // 默认通道以「设置」里的为准 —— 早先这里写死 "comfy"，导致设置里选了豆包也不生效。
  // 用户在抽屉里手动点过之后就以手动选择为准，不再被设置覆盖。
  const [channelTouched, setChannelTouched] = useState(false);
  const settingsQuery = useQuery({
    queryKey: ["settings"],
    queryFn: () => api.getSettings(),
  });
  useEffect(() => {
    if (channelTouched) return;
    const saved = settingsQuery.data?.defaultChannel;
    if (saved === "comfy" || saved === "doubao" || saved === "doubao-app") {
      setChannel(saved);
    }
  }, [settingsQuery.data, channelTouched]);
  const [text, setText] = useState("");
  const [refs, setRefs] = useState<string[]>([]);
  // P015-②：风格标签（提交时作为后缀并进提示词）
  const [style, setStyle] = useState("none");
  const styleRef = useRef(style);
  styleRef.current = style;
  // P015-③：AI 帮写提示词
  const [enhanceError, setEnhanceError] = useState("");
  const enhanceMutation = useMutation({
    mutationFn: (brief: string) => api.enhancePrompt(brief),
    onSuccess: (better) => {
      if (better) setText(better);
    },
    onError: (err) => setEnhanceError(String((err as Error)?.message ?? err)),
  });
  const [mention, setMention] = useState<{ query: string; start: number } | null>(
    null,
  );
  const [sendError, setSendError] = useState("");
  const textRef = useRef(text);
  const refsRef = useRef(refs);
  textRef.current = text;
  refsRef.current = refs;
  useEffect(() => {
    setText("");
    setRefs([]);
    setMention(null);
    setSendError("");
  }, [boardId]);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const nearBottomRef = useRef(true);

  const invalidateAll = (targetBoardId: string) => {
    void queryClient.invalidateQueries({ queryKey: ["conversation", targetBoardId] });
    void queryClient.invalidateQueries({ queryKey: ["board", targetBoardId] });
  };

  const sendMutation = useMutation({
    mutationFn: () => {
      const targetBoardId = boardIdRef.current;
      if (!targetBoardId) throw new Error("还没有打开画布");
      const sentText = textRef.current;
      const sentRefs = refsRef.current.slice();
      // P015-②：风格标签作为后缀并进提示词
      const sentBody = applyStyle(sentText.trim(), styleRef.current);
      return api
        .sendMessage({
          boardId: targetBoardId,
          body: sentBody,
          refNodeIds: sentRefs,
          mode,
          ratio,
          count,
          durationTier,
          wake: true,
          channel,
        })
        .then((result) => ({ ...result, boardId: targetBoardId, sentText, sentRefs }));
    },
    onSuccess: (result) => {
      if (
        shouldClearComposer({
          currentBoardId: boardIdRef.current,
          sentBoardId: result.boardId,
          currentText: textRef.current,
          sentText: result.sentText,
          currentRefs: refsRef.current,
          sentRefs: result.sentRefs,
        })
      ) {
        setText("");
        setRefs([]);
        setMention(null);
      }
      setSendError("");
      invalidateAll(result.boardId);
      if (result.taskNodeId) {
        onNotice(
          result.wakeState === "notified"
            ? "任务已建好并通知未晞,结果会落到画布右侧"
            : "任务已排队,回聊天说「按画布来」即可触发",
        );
      } else if (result.replied) {
        onNotice("未晞回你了");
      } else if (result.wakeState !== "notified") {
        onNotice("消息已保存,回聊天说「按画布来」我就来回你");
      }
      nearBottomRef.current = true;
    },
    onError: (error) => setSendError(`没发出去:${error.message}`),
  });

  const cancelMutation = useMutation({
    mutationFn: (taskId: string) => {
      const targetBoardId = boardIdRef.current;
      if (!targetBoardId) throw new Error("还没有打开画布");
      return api.cancelTask({ boardId: targetBoardId, taskId }).then(() => targetBoardId);
    },
    onSuccess: (targetBoardId) => {
      invalidateAll(targetBoardId);
      onNotice("任务已取消");
    },
    onError: (error) => onNotice(`取消失败:${error.message}`, "error"),
  });

  const retryMutation = useMutation({
    mutationFn: (taskId: string) => {
      const targetBoardId = boardIdRef.current;
      if (!targetBoardId) throw new Error("还没有打开画布");
      return api
        .retryTask({ boardId: targetBoardId, taskId, wake: true })
        .then((result) => ({ ...result, boardId: targetBoardId }));
    },
    onSuccess: (result) => {
      invalidateAll(result.boardId);
      onNotice(
        result.wakeState === "notified"
          ? "已重新排队并通知未晞,新结果另落节点"
          : "已重新排队,回聊天说「按画布来」即可触发",
      );
      nearBottomRef.current = true;
    },
    onError: (error) => onNotice(`重试失败:${error.message}`, "error"),
  });

  // Keep the newest message in view when opening / when already at bottom.
  const lastMessageId = messages[messages.length - 1]?.id;
  const lastTaskStamp = tasks.map((t) => `${t.id}:${t.status}`).join(",");
  useEffect(() => {
    if (!open) return;
    const el = scrollRef.current;
    if (el && nearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [open, lastMessageId, lastTaskStamp]);

  useEffect(() => {
    if (open) nearBottomRef.current = true;
  }, [open]);

  const addRef = (nodeId: string) => {
    setRefs((prev) => (prev.includes(nodeId) ? prev : [...prev, nodeId].slice(0, 12)));
  };

  const updateMention = (value: string, cursor: number) => {
    const before = value.slice(0, cursor);
    const match = /(?:^|\s)@([^\s@]*)$/.exec(before);
    if (match) {
      setMention({ query: match[1] ?? "", start: cursor - (match[1]?.length ?? 0) - 1 });
    } else {
      setMention(null);
    }
  };

  const insertMention = (node: CanvasNode) => {
    if (!mention) return;
    const cursor = textareaRef.current?.selectionStart ?? text.length;
    const label = node.presetKey
      ? node.title.split("·")[0]?.trim() || node.title
      : node.title;
    const next = `${text.slice(0, mention.start)}@${label} ${text.slice(cursor)}`;
    setText(next);
    addRef(node.id);
    setMention(null);
    window.setTimeout(() => textareaRef.current?.focus(), 0);
  };

  const mentionResults = useMemo(() => {
    if (!mention) return [];
    const q = mention.query.toLowerCase();
    return nodes
      .filter((n) => n.kind !== "task")
      .filter(
        (n) =>
          !q ||
          n.title.toLowerCase().includes(q) ||
          (n.origFilename ?? "").toLowerCase().includes(q) ||
          (n.presetKey ?? "").toLowerCase() === q,
      )
      .slice(0, 8);
  }, [mention, nodes]);

  const submit = () => {
    if (!text.trim()) {
      setSendError(
        mode === "chat" ? "先写点什么再发送" : "先写清要生成什么,再发送",
      );
      return;
    }
    if (sendMutation.isPending) return;
    sendMutation.mutate();
  };

  const s1 = nodes.find((n) => n.presetKey === "s1");
  const examples: { label: string; apply: () => void }[] = [
    {
      label: "参考 S1,换一身冬日装",
      apply: () => {
        setMode("image");
        setRatio("3:4");
        if (s1) setRefs([s1.id]);
        setText("参考 @S1 的脸和星空裙,换成冬日场景:雪地、暖黄路灯,围巾和手套,还是她本人");
      },
    },
    {
      label: "星空裙转身短视频",
      apply: () => {
        setMode("video");
        setRatio("9:16");
        setDurationTier("medium");
        if (s1) setRefs([s1.id]);
        setText("参考 @S1,她在星空下轻轻转身,裙摆的星光拖出光轨,镜头缓推,最后回头笑");
      },
    },
    {
      label: "聊聊下一张画什么",
      apply: () => {
        setMode("chat");
        setText("未晞,你想下一张画什么?我听你的");
      },
    },
  ];

  if (!open) return null;

  const chipButton = (active: boolean) =>
    `min-h-8 shrink-0 whitespace-nowrap rounded-full px-2.5 py-1 text-[12.5px] transition-colors ${
      active
        ? "bg-[var(--accent)] font-semibold text-[var(--on-accent)]"
        : "bg-white/5 text-[var(--dim)] hover:bg-white/10 hover:text-[var(--text)]"
    }`;

  const refChip = (nodeId: string, removable: boolean): ReactNode => {
    // P015：资产库来的参考
    if (nodeId.startsWith("asset:")) {
      const asset = assetsById.get(nodeId.slice("asset:".length));
      if (!asset) return null;
      const src = asset.thumbUrl ?? asset.originalUrl ?? "";
      return (
        <span
          key={nodeId}
          className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-[rgba(122,197,242,0.45)] bg-[rgba(122,197,242,0.10)] py-0.5 pl-1 pr-2 text-xs text-[var(--text)]"
        >
          {src ? (
            <img src={src} alt="" className="h-5 w-5 shrink-0 rounded-full object-cover" />
          ) : (
            <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-white/10 text-[var(--dim)]">
              <CIcon name="image" size={11} />
            </span>
          )}
          <span className="min-w-0 truncate">资产 · {asset.title}</span>
          {removable && (
            <button
              type="button"
              aria-label={`移除资产「${asset.title}」`}
              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[var(--dim)] hover:bg-white/10 hover:text-[var(--text)]"
              style={{ minHeight: 0 }}
              onClick={() => setRefs((prev) => prev.filter((id) => id !== nodeId))}
            >
              <CIcon name="x" size={11} />
            </button>
          )}
        </span>
      );
    }
    const node = nodeById.get(nodeId);
    if (!node) return null;
    const thumb = nodeThumb(node);
    return (
      <span
        key={nodeId}
        className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-[rgba(242,197,114,0.45)] bg-[rgba(242,197,114,0.10)] py-0.5 pl-1 pr-2 text-xs text-[var(--text)]"
      >
        {thumb ? (
          <img src={thumb} alt="" className="h-5 w-5 shrink-0 rounded-full object-cover" />
        ) : (
          <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-white/10 text-[var(--dim)]">
            <CIcon name={kindIcon(node.kind)} size={11} />
          </span>
        )}
        <button
          type="button"
          className="min-w-0 truncate"
          style={{ minHeight: 0 }}
          aria-label={`定位到节点「${node.title}」`}
          onClick={() => onLocate(node.id)}
        >
          @{node.title}
        </button>
        {removable && (
          <button
            type="button"
            aria-label={`移除引用「${node.title}」`}
            className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[var(--dim)] hover:bg-white/10 hover:text-[var(--text)]"
            style={{ minHeight: 0 }}
            onClick={() => setRefs((prev) => prev.filter((id) => id !== nodeId))}
          >
            <CIcon name="x" size={11} />
          </button>
        )}
      </span>
    );
  };

  const resultThumbs = (nodeIds: string[]): ReactNode => {
    const found = nodeIds
      .map((id) => nodeById.get(id))
      .filter((n): n is CanvasNode => n !== undefined);
    if (found.length === 0) return null;
    return (
      <div className="mt-2 flex flex-wrap gap-2">
        {found.map((node) => {
          const thumb = nodeThumb(node);
          return (
            <button
              key={node.id}
              type="button"
              aria-label={`定位到结果「${node.title}」`}
              className="group relative overflow-hidden rounded-xl border border-[var(--border)]"
              style={{ minHeight: 0 }}
              onClick={() => onLocate(node.id)}
            >
              {thumb ? (
                <img
                  src={thumb}
                  alt={node.title}
                  className="h-20 w-20 object-cover transition-transform group-hover:scale-105"
                  loading="lazy"
                />
              ) : node.kind === "video" && node.originalUrl ? (
                <video
                  src={node.originalUrl}
                  muted
                  playsInline
                  preload="metadata"
                  className="h-20 w-20 object-cover"
                />
              ) : (
                <span className="flex h-20 w-20 items-center justify-center bg-white/5 text-[var(--dim)]">
                  <CIcon name={kindIcon(node.kind)} size={22} />
                </span>
              )}
              {node.kind === "video" && (
                <span className="absolute inset-0 flex items-center justify-center text-white drop-shadow">
                  <CIcon name="play" size={20} />
                </span>
              )}
              <span className="absolute inset-x-0 bottom-0 truncate bg-[rgba(6,12,29,0.72)] px-1.5 py-0.5 text-left text-[10px] text-[var(--text)]">
                {node.title}
              </span>
            </button>
          );
        })}
      </div>
    );
  };

  const taskCard = (task: GenTask): ReactNode => {
    const meta = TASK_STATUS_META[task.status];
    const detail =
      task.mediaType === "video"
        ? `视频 · ${task.ratio} · ${task.durationTier === "short" ? "短" : task.durationTier === "long" ? "长" : "中"}时长`
        : `图片 · ${task.ratio} · ${task.count} 张`;
    return (
      <div className="mt-2 rounded-2xl border border-[var(--border)] bg-[rgba(6,12,29,0.55)] px-3 py-2.5">
        <div className="flex items-center gap-2">
          <span className="text-[var(--accent)]">
            <CIcon name={task.mediaType === "video" ? "film" : "image"} size={15} />
          </span>
          <span className="min-w-0 flex-1 truncate text-[12.5px] text-[var(--dim)]">
            生成任务 · {detail}
          </span>
          <span
            className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium leading-none ${
              task.status === "pending" || task.status === "generating"
                ? "animate-pulse"
                : ""
            }`}
            style={{ color: meta.color, border: `1px solid ${meta.color}66` }}
          >
            <span
              className="inline-block h-1.5 w-1.5 rounded-full"
              style={{ background: meta.color }}
            />
            {meta.label}
          </span>
        </div>
        {task.refNodeIds.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {task.refNodeIds.map((id) => refChip(id, false))}
          </div>
        )}
        {task.status === "pending" && (
          <p className="mt-2 text-[12px] leading-relaxed text-[var(--dim)]">
            {task.wakeState === "notified"
              ? "已通知未晞,她领取后状态会变成生成中,结果自动落到画布右侧。"
              : "任务已排队。回聊天说「按画布来」,未晞就会来生成。"}
          </p>
        )}
        {task.status === "generating" && (
          <p className="mt-2 text-[12px] leading-relaxed text-[var(--dim)]">
            未晞正在生成,好了会直接落到画布右侧并在这里回你。
          </p>
        )}
        {task.status === "failed" && task.error && (
          <p className="mt-2 text-[12px] leading-relaxed text-[#f0a294]">
            {task.error}
          </p>
        )}
        {task.status === "completed" && resultThumbs(task.resultNodeIds)}
        <div className="mt-2 flex flex-wrap gap-1.5">
          {task.taskNodeId && task.status !== "completed" && (
            <button
              type="button"
              className="min-h-8 rounded-full bg-white/5 px-3 py-1 text-[12.5px] text-[var(--text)] hover:bg-white/10"
              onClick={() => task.taskNodeId && onLocate(task.taskNodeId)}
            >
              定位任务节点
            </button>
          )}
          {(task.status === "pending" || task.status === "generating") && (
            <button
              type="button"
              disabled={cancelMutation.isPending}
              className="inline-flex min-h-8 items-center gap-1 rounded-full bg-white/5 px-3 py-1 text-[12.5px] text-[#f0a294] hover:bg-white/10 disabled:opacity-50"
              onClick={() => cancelMutation.mutate(task.id)}
            >
              <CIcon name="ban" size={13} />
              取消任务
            </button>
          )}
          {(task.status === "failed" ||
            task.status === "cancelled" ||
            task.status === "completed") && (
            <button
              type="button"
              disabled={retryMutation.isPending}
              className="inline-flex min-h-8 items-center gap-1 rounded-full bg-white/5 px-3 py-1 text-[12.5px] text-[var(--text)] hover:bg-white/10 disabled:opacity-50"
              onClick={() => retryMutation.mutate(task.id)}
            >
              <CIcon name="refresh" size={13} />
              {task.status === "completed" ? "再生成一版" : "重试"}
            </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <aside
      className="canvas-fade-in fixed inset-y-0 right-0 z-40 flex w-full flex-col border-l border-[var(--border)] shadow-2xl sm:w-[min(420px,92vw)]"
      style={{
        background:
          "linear-gradient(180deg, rgba(22,34,63,0.98), rgba(10,18,38,0.98))",
        backdropFilter: "blur(10px)",
      }}
      role="dialog"
      aria-label="和未晞对话"
    >
      {/* header */}
      <div className="flex items-center gap-2.5 border-b border-[var(--border)] px-4 pb-3 pt-4">
        <span
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--on-accent)]"
          style={{
            background: "linear-gradient(135deg, #f2c572, #b39df2)",
          }}
          aria-hidden="true"
        >
          <CIcon name="star" size={18} />
        </span>
        <div className="min-w-0 flex-1">
          <div
            className="truncate text-[16px] font-semibold leading-tight"
            style={{ fontFamily: "var(--font-display)", letterSpacing: "0.03em" }}
          >
            和未晞对话
          </div>
          <div className="truncate text-[11.5px] text-[var(--dim)]">
            {pendingCount > 0
              ? `${pendingCount} 个任务进行中 · 结果自动落回画布`
              : "@ 引用节点,发任务,结果落回画布右侧"}
          </div>
        </div>
        <button
          type="button"
          aria-label="关闭对话"
          className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-[var(--border)] hover:bg-white/10"
          onClick={onClose}
        >
          <CIcon name="x" size={16} />
        </button>
      </div>

      {/* messages */}
      <div
        ref={scrollRef}
        className="min-h-0 flex-1 overflow-y-auto px-4 py-4"
        onScroll={(event) => {
          const el = event.currentTarget;
          nearBottomRef.current =
            el.scrollHeight - el.scrollTop - el.clientHeight < 90;
        }}
      >
        {conversation.isPending ? (
          <p className="py-10 text-center text-sm text-[var(--dim)]">
            正在打开对话…
          </p>
        ) : conversation.isError ? (
          <div className="py-10 text-center">
            <p className="text-sm text-[#f0a294]">对话没打开,再试一次</p>
            <button
              type="button"
              className="mt-3 rounded-full px-4 py-2 text-sm font-medium"
              style={{ background: "var(--accent)", color: "var(--on-accent)" }}
              onClick={() => void conversation.refetch()}
            >
              重新打开
            </button>
          </div>
        ) : messages.length === 0 ? (
          <div className="py-6">
            <p
              className="text-center text-[15px] leading-relaxed text-[var(--text)]"
              style={{ fontFamily: "var(--font-display)" }}
            >
              在这里直接跟我说话,或者把要画的、要拍的发给我。
            </p>
            <p className="mt-2 text-center text-[12.5px] leading-relaxed text-[var(--dim)]">
              输入 @ 可以引用画布上的节点当参考;生成任务会先在画布右侧占个位置,
              好了就变成正式节点,血缘连线都留着。
            </p>
            <div className="mt-5 flex flex-col gap-2">
              {examples.map((example) => (
                <button
                  key={example.label}
                  type="button"
                  className="rounded-2xl border border-[var(--border)] bg-white/[0.04] px-4 py-3 text-left text-sm text-[var(--text)] transition-colors hover:border-[rgba(242,197,114,0.6)] hover:bg-white/[0.07]"
                  onClick={example.apply}
                >
                  {example.label}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            {messages.map((message) => {
              const task = message.taskId ? taskById.get(message.taskId) : undefined;
              const isUser = message.role === "user";
              return (
                <div
                  key={message.id}
                  className={`flex ${isUser ? "justify-end" : "justify-start"}`}
                >
                  {!isUser && (
                    <span
                      className="mr-2 mt-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--on-accent)]"
                      style={{
                        background: "linear-gradient(135deg, #f2c572, #b39df2)",
                      }}
                      aria-hidden="true"
                    >
                      <CIcon name="star" size={14} />
                    </span>
                  )}
                  <div className={`min-w-0 max-w-[86%] ${isUser ? "" : "flex-1"}`}>
                    <div
                      className={`mb-1 flex items-baseline gap-2 text-[11px] text-[var(--dim)] ${
                        isUser ? "justify-end" : ""
                      }`}
                    >
                      <span>{isUser ? "宝宝" : "未晞"}</span>
                      <span>{formatTime(message.createdAt)}</span>
                    </div>
                    <div
                      className="whitespace-pre-wrap break-words rounded-2xl px-3.5 py-2.5 text-[14px] leading-relaxed"
                      style={
                        isUser
                          ? {
                              background: "rgba(242,197,114,0.16)",
                              border: "1px solid rgba(242,197,114,0.4)",
                              borderBottomRightRadius: 6,
                            }
                          : {
                              background: "rgba(155,140,242,0.13)",
                              border: "1px solid rgba(155,140,242,0.35)",
                              borderBottomLeftRadius: 6,
                            }
                      }
                    >
                      {message.body}
                      {message.refNodeIds.length > 0 && (
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {message.refNodeIds.map((id) => refChip(id, false))}
                        </div>
                      )}
                      {!isUser && resultThumbs(message.resultNodeIds)}
                    </div>
                    {task && taskCard(task)}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* composer */}
      <div className="border-t border-[var(--border)] px-4 pb-safe pt-3">
        <div
          className="flex items-center gap-1 rounded-full bg-white/5 p-1"
          role="group"
          aria-label="发送类型"
        >
          {(
            [
              { value: "chat", label: "对话", icon: "chat" },
              { value: "image", label: "图片", icon: "image" },
              { value: "video", label: "视频", icon: "film" },
            ] as const
          ).map((option) => (
            <button
              key={option.value}
              type="button"
              aria-pressed={mode === option.value}
              className={`inline-flex min-h-9 flex-1 items-center justify-center gap-1.5 rounded-full text-sm transition-colors ${
                mode === option.value
                  ? "bg-[var(--accent)] font-semibold text-[var(--on-accent)]"
                  : "text-[var(--dim)] hover:bg-white/10 hover:text-[var(--text)]"
              }`}
              onClick={() => setMode(option.value)}
            >
              <CIcon name={option.icon} size={15} />
              {option.label}
            </button>
          ))}
        </div>

        {mode !== "chat" && (
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            <span className="text-[11.5px] text-[var(--dim)]">比例</span>
            {RATIOS.map((r) => (
              <button
                key={r}
                type="button"
                aria-pressed={ratio === r}
                aria-label={`比例 ${r}`}
                className={chipButton(ratio === r)}
                onClick={() => setRatio(r)}
              >
                {r}
              </button>
            ))}
          </div>
        )}
        {mode === "image" && (
          <div className="mt-2 flex items-center gap-1.5">
            <span className="text-[11.5px] text-[var(--dim)]">数量</span>
            {[1, 2, 3, 4].map((n) => (
              <button
                key={n}
                type="button"
                aria-pressed={count === n}
                aria-label={`生成 ${n} 张`}
                className={chipButton(count === n)}
                onClick={() => setCount(n)}
              >
                {n} 张
              </button>
            ))}
          </div>
        )}
        {mode === "image" && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <span className="text-[11.5px] text-[var(--dim)]">通道</span>
            {(
              [
                { value: "comfy", label: "本机 ComfyUI" },
                { value: "doubao", label: "豆包 API" },
                // P014：驱动本机豆包电脑版，用客户端权益/免费额度
                { value: "doubao-app", label: "豆包客户端" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.value}
                type="button"
                aria-pressed={channel === opt.value}
                aria-label={`生图通道 ${opt.label}`}
                className={chipButton(channel === opt.value)}
                onClick={() => {
                  setChannel(opt.value);
                  setChannelTouched(true);
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>
        )}
        {mode === "image" && channel === "doubao-app" && count > 1 && (
          <p className="mt-1 text-[11px] leading-relaxed text-[var(--dim)]">
            豆包一次可能出多张；够 {count} 张就停，不够才自动补发（每次补发算一次额度）
          </p>
        )}
        {mode === "video" && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <span className="text-[11.5px] text-[var(--dim)]">时长</span>
            {DURATIONS.map((d) => (
              <button
                key={d.value}
                type="button"
                aria-pressed={durationTier === d.value}
                aria-label={`时长 ${d.label}`}
                className={chipButton(durationTier === d.value)}
                onClick={() => setDurationTier(d.value)}
              >
                {d.label}
              </button>
            ))}
          </div>
        )}

        {/* 风格标签：点一下把风格词并进提示词（P015-②） */}
        {mode === "image" && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <span className="text-[11.5px] text-[var(--dim)]">风格</span>
            {STYLE_PRESETS.map((s) => (
              <button
                key={s.id}
                type="button"
                aria-pressed={style === s.id}
                aria-label={`风格 ${s.label}`}
                title={s.suffix || "不追加风格词"}
                className={chipButton(style === s.id)}
                onClick={() => setStyle(s.id)}
              >
                {s.label}
              </button>
            ))}
            {/* P015-③：把一句话扩成完整提示词 */}
            <button
              type="button"
              aria-label="帮我写提示词"
              title="用 DeepSeek 把输入框里的话扩成完整提示词"
              disabled={!text.trim() || enhanceMutation.isPending}
              className="ml-auto inline-flex min-h-8 shrink-0 items-center gap-1 rounded-full border border-white/20 px-2.5 text-[12px] text-[var(--dim)] transition hover:border-[var(--accent)] hover:text-[var(--text)] disabled:opacity-40"
              onClick={() => {
                setEnhanceError("");
                enhanceMutation.mutate(text.trim());
              }}
            >
              <CIcon name="sparkles" size={12} />
              {enhanceMutation.isPending ? "写…" : "帮我写"}
            </button>
          </div>
        )}
        {enhanceError && (
          <p className="mt-1.5 text-[11.5px] text-[#ff8a8a]">帮写失败：{enhanceError}</p>
        )}

        {/* 参考区常显：没有引用时也要能看到「资产」入口 */}
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5" aria-label="已引用的节点">
          {refs.map((id) => refChip(id, true))}
          <button
            type="button"
            aria-label="从资产库选参考图"
            title="从资产库挑一张当参考"
            className="inline-flex min-h-6 items-center gap-1 rounded-full border border-dashed border-white/25 px-2 py-0.5 text-[11.5px] text-[var(--dim)] transition hover:border-white/45 hover:text-[var(--text)]"
            onClick={() => setAssetPickerOpen((v) => !v)}
          >
            <CIcon name="folder" size={11} />
            资产
          </button>
        </div>

        {assetPickerOpen && (
          <div
            className="mt-1.5 max-h-56 overflow-y-auto rounded-2xl border border-[var(--border)] p-2"
            style={{ background: "rgba(16,26,52,0.98)" }}
            role="listbox"
            aria-label="从资产库选参考图"
          >
            {(assetsQuery.data ?? []).length === 0 ? (
              <p className="px-2 py-2 text-[12.5px] text-[var(--dim)]">
                资产库还是空的 —— 去侧边栏「资产」里导入图片
              </p>
            ) : (
              <div className="grid grid-cols-5 gap-1.5">
                {(assetsQuery.data ?? []).map((asset) => {
                  const refId = `asset:${asset.id}`;
                  const picked = refs.includes(refId);
                  const src = asset.thumbUrl ?? asset.originalUrl ?? "";
                  return (
                    <button
                      key={asset.id}
                      type="button"
                      role="option"
                      aria-selected={picked}
                      title={asset.title}
                      className={`relative aspect-square overflow-hidden rounded-lg border transition ${
                        picked ? "border-[var(--accent)] ring-1 ring-[var(--accent)]" : "border-white/10 hover:border-white/35"
                      }`}
                      onClick={() => {
                        setRefs((prev) =>
                          prev.includes(refId)
                            ? prev.filter((id) => id !== refId)
                            : [...prev, refId].slice(0, 12),
                        );
                      }}
                    >
                      {src ? (
                        <img src={src} alt={asset.title} className="h-full w-full object-cover" />
                      ) : (
                        <span className="flex h-full w-full items-center justify-center text-[var(--dim)]">
                          <CIcon name="image" size={16} />
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        <div className="relative mt-2.5">
          {mention && (
            <div
              className="absolute bottom-full left-0 z-10 mb-2 max-h-64 w-[min(320px,100%)] overflow-y-auto rounded-2xl border border-[var(--border)] p-1.5 shadow-2xl"
              style={{ background: "rgba(16,26,52,0.98)" }}
              role="listbox"
              aria-label="引用画布节点"
            >
              {mentionResults.length === 0 ? (
                <p className="px-3 py-2.5 text-[13px] text-[var(--dim)]">
                  没有匹配的节点
                </p>
              ) : (
                mentionResults.map((node) => {
                  const thumb = nodeThumb(node);
                  return (
                    <button
                      key={node.id}
                      type="button"
                      role="option"
                      aria-selected="false"
                      className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-sm hover:bg-white/10"
                      onClick={() => insertMention(node)}
                    >
                      {thumb ? (
                        <img
                          src={thumb}
                          alt=""
                          className="h-9 w-9 shrink-0 rounded-lg object-cover"
                        />
                      ) : (
                        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-white/5 text-[var(--dim)]">
                          <CIcon name={kindIcon(node.kind)} size={16} />
                        </span>
                      )}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate">{node.title}</span>
                        <span className="block truncate text-[11px] text-[var(--dim)]">
                          {node.kind === "image"
                            ? "图片节点"
                            : node.kind === "video"
                              ? "视频节点"
                              : "文本节点"}
                          {node.status === "baseline" ? " · 基准" : ""}
                        </span>
                      </span>
                      {refs.includes(node.id) && (
                        <span className="shrink-0 text-[var(--accent)]">
                          <CIcon name="check" size={15} />
                        </span>
                      )}
                    </button>
                  );
                })
              )}
            </div>
          )}
          <textarea
            ref={textareaRef}
            aria-label={
              mode === "chat"
                ? "给未晞发消息"
                : mode === "image"
                  ? "描述要生成的图片"
                  : "描述要生成的视频"
            }
            className="w-full resize-none rounded-2xl border border-[var(--border)] bg-[rgba(6,12,29,0.6)] px-3.5 py-2.5 pr-12 text-[14.5px] leading-relaxed text-[var(--text)] outline-none placeholder:text-[var(--dim)] focus:border-[var(--accent)]"
            placeholder={
              mode === "chat"
                ? "跟未晞说点什么…输入 @ 引用节点"
                : mode === "image"
                  ? "描述要画的图…@S1 引用基准图当参考"
                  : "描述要拍的视频…@ 引用节点当参考"
            }
            rows={3}
            {...FIELDS.sendMessage.body}
            value={text}
            onChange={(event) => {
              setText(event.target.value);
              updateMention(
                event.target.value,
                event.target.selectionStart ?? event.target.value.length,
              );
              if (sendError) setSendError("");
            }}
            onClick={(event) =>
              updateMention(text, event.currentTarget.selectionStart ?? 0)
            }
            onKeyDown={(event) => {
              if (event.key === "Enter" && mention && mentionResults[0]) {
                event.preventDefault();
                insertMention(mentionResults[0]);
                return;
              }
              if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                submit();
              }
              if (event.key === "Escape" && mention) {
                event.preventDefault();
                setMention(null);
              }
            }}
          />
          <button
            type="button"
            aria-label={mode === "chat" ? "发送消息" : "发送生成任务"}
            disabled={sendMutation.isPending}
            className="absolute bottom-2.5 right-2.5 flex h-9 w-9 items-center justify-center rounded-full font-medium transition-transform hover:scale-105 disabled:opacity-50"
            style={{ background: "var(--accent)", color: "var(--on-accent)" }}
            onClick={submit}
          >
            <CIcon name="send" size={16} />
          </button>
        </div>

        <div className="mt-2 flex flex-wrap items-center gap-1.5 pb-3">
          <button
            type="button"
            className="inline-flex min-h-8 items-center gap-1 rounded-full bg-white/5 px-3 py-1 text-[12.5px] text-[var(--text)] hover:bg-white/10"
            onClick={() => {
              setText((prev) => `${prev}${prev && !prev.endsWith(" ") ? " " : ""}@`);
              window.setTimeout(() => {
                const el = textareaRef.current;
                if (el) {
                  el.focus();
                  updateMention(el.value, el.value.length);
                }
              }, 0);
            }}
          >
            <CIcon name="at" size={13} />
            引用节点
          </button>
          <button
            type="button"
            disabled={selectedNodes.length === 0}
            className="inline-flex min-h-8 items-center gap-1 rounded-full bg-white/5 px-3 py-1 text-[12.5px] text-[var(--text)] hover:bg-white/10 disabled:opacity-40"
            onClick={() => {
              for (const node of selectedNodes) addRef(node.id);
              onNotice(`已引用选中的 ${selectedNodes.length} 个节点`);
            }}
          >
            <CIcon name="plus" size={13} />
            引用选中{selectedNodes.length > 0 ? ` (${selectedNodes.length})` : ""}
          </button>
          <span className="ml-auto hidden text-[11px] text-[var(--dim)] sm:inline">
            Enter 发送 · Shift+Enter 换行
          </span>
        </div>
        {sendError && (
          <p role="alert" className="-mt-1 pb-3 text-[13px] text-[#f0a294]">
            {sendError}
          </p>
        )}
      </div>
    </aside>
  );
}
