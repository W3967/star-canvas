// P012b：资产库（侧边栏里的资产视图）。
//
// 一张图 = 一条资产，独立于任何画布。拖到画布是**复制**：
// 新节点拿到自己的 <boardId>/<nodeId>.<ext>，删资产不影响节点，删节点也不影响资产。
//
// 240px 宽的侧边栏，所以布局刻意克制：两列方格 + 一个搜索框 + 右键菜单。
// 导入走系统文件框（input[type=file]），也可以把图片直接拖到这块面板上。
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  DragEvent as ReactDragEvent,
  MouseEvent as ReactMouseEvent,
} from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type Asset } from "./api";
import { bytesToBase64 } from "./lib/compat";
import { ASSET_DRAG_TYPE } from "./lib/assetDrag";
import { Icon } from "./lib/icon";

const MAX_ASSET_BYTES = 30 * 1024 * 1024;

async function fileToBase64(file: Blob): Promise<string> {
  return bytesToBase64(new Uint8Array(await file.arrayBuffer()));
}

/** 资产标题：文件名去掉扩展名；空名字给个兜底。 */
function titleFromFile(file: File): string {
  return file.name.replace(/\.[^.]+$/, "").trim() || "未命名资产";
}

export interface AssetLibraryProps {
  onBack: () => void;
  onNotice: (text: string, tone?: "info" | "error") => void;
}

export function AssetLibrary({ onBack, onNotice }: AssetLibraryProps) {
  const queryClient = useQueryClient();
  const assetsQuery = useQuery({
    queryKey: ["assets"],
    queryFn: () => api.listAssets({}),
  });
  const assets = useMemo(() => assetsQuery.data ?? [], [assetsQuery.data]);

  const [query, setQuery] = useState("");
  const [importing, setImporting] = useState(0);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; title: string } | null>(null);
  const [tagging, setTagging] = useState<{ id: string; text: string } | null>(null);
  const [dragOverPanel, setDragOverPanel] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const invalidate = () => void queryClient.invalidateQueries({ queryKey: ["assets"] });

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return assets;
    return assets.filter(
      (a) =>
        a.title.toLowerCase().includes(q) ||
        a.tags.some((t) => t.toLowerCase().includes(q)),
    );
  }, [assets, query]);

  // 菜单点外面就关掉
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", close);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", close);
    };
  }, [menu]);

  const importMutation = useMutation({
    mutationFn: async (files: File[]) => {
      const images = files.filter((f) => f.type.startsWith("image/"));
      if (images.length === 0) throw new Error("只能导入图片");
      setImporting(images.length);
      let added = 0;
      let skipped = 0;
      try {
        for (const file of images) {
          if (file.size > MAX_ASSET_BYTES) {
            skipped += 1;
            onNotice(`${file.name} 超过 30MB，跳过了`, "error");
            continue;
          }
          // 自然宽高从位图拿；拿不到就留空（节点会用默认比例）
          let naturalW: number | undefined;
          let naturalH: number | undefined;
          try {
            const bitmap = await createImageBitmap(file);
            naturalW = bitmap.width;
            naturalH = bitmap.height;
            bitmap.close();
          } catch {
            /* 位图打不开就只是没有尺寸，后面后端照样能落盘 */
          }
          await api.importAsset({
            title: titleFromFile(file),
            filename: file.name,
            mime: file.type || "image/png",
            originalBase64: await fileToBase64(file),
            naturalW,
            naturalH,
          });
          added += 1;
        }
        return { added, skipped };
      } finally {
        setImporting(0);
      }
    },
    onSuccess: ({ added, skipped }) => {
      invalidate();
      if (added > 0) {
        onNotice(`已导入 ${added} 个资产${skipped > 0 ? `，跳过 ${skipped} 个` : ""}`);
      }
    },
    onError: (error: unknown) => {
      onNotice(
        `没导入上:${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
    },
  });

  const renameMutation = useMutation({
    mutationFn: (input: { id: string; title: string }) => api.renameAsset(input),
    onSuccess: () => invalidate(),
    onError: (error: unknown) =>
      onNotice(`没改成:${error instanceof Error ? error.message : String(error)}`, "error"),
  });

  const tagsMutation = useMutation({
    mutationFn: (input: { id: string; tags: string[] }) => api.setAssetTags(input),
    onSuccess: () => invalidate(),
    onError: (error: unknown) =>
      onNotice(`标签没存上:${error instanceof Error ? error.message : String(error)}`, "error"),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.deleteAsset({ id }),
    onSuccess: () => {
      invalidate();
      onNotice("资产已删除（文件在回收站，7 天后清理）");
    },
    onError: (error: unknown) =>
      onNotice(`没删掉:${error instanceof Error ? error.message : String(error)}`, "error"),
  });

  const busy = importMutation.isPending || importing > 0;

  return (
    <div
      className="relative flex h-full flex-col gap-1"
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        setDragOverPanel(true);
      }}
      onDragLeave={() => setDragOverPanel(false)}
      onDrop={(event) => {
        const files = Array.from(event.dataTransfer.files);
        if (files.length === 0) return;
        event.preventDefault();
        setDragOverPanel(false);
        importMutation.mutate(files);
      }}
    >
      {dragOverPanel && (
        <div className="pointer-events-none absolute inset-1 z-10 flex items-center justify-center rounded-xl border-2 border-dashed border-[var(--accent)] bg-[rgba(10,18,38,0.72)] px-2 text-center text-[11px] leading-relaxed text-[var(--accent)]">
          松手，把图片导入资产库
        </div>
      )}

      {/* 顶部：返回 + 标题 + 导入 */}
      <div className="flex h-8 items-center gap-1 pl-[9px] pr-0.5">
        <button
          type="button"
          aria-label="回到画布"
          title="回到画布"
          className="inline-flex h-8 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--dim)] transition-colors hover:bg-white/10 hover:text-[var(--text)]"
          onClick={onBack}
        >
          <Icon name="chevron-left" size={16} />
        </button>
        <span className="min-w-0 flex-1 truncate text-sm font-semibold">资产库</span>
        <button
          type="button"
          aria-label="导入图片"
          title="导入图片到资产库"
          disabled={busy}
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--dim)] transition-colors hover:bg-white/10 hover:text-[var(--text)] disabled:opacity-40"
          onClick={() => fileRef.current?.click()}
        >
          <Icon name="plus" size={16} />
        </button>
      </div>
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        aria-label="选择要导入资产库的图片"
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = "";
          if (files.length > 0) importMutation.mutate(files);
        }}
      />

      {/* 搜索 */}
      <div className="relative px-0.5">
        <span className="pointer-events-none absolute left-[13px] top-1/2 -translate-y-1/2 text-[var(--dim)]">
          <Icon name="search" size={13} />
        </span>
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="搜标题或标签"
          className="h-8 w-full rounded-lg border border-[var(--border)] bg-[var(--bg-deep)] pl-[26px] pr-2 text-[12px] text-[var(--text)] outline-none placeholder:text-[var(--dim)] focus:border-[var(--accent)]"
          style={{ minHeight: 0 }}
        />
      </div>

      {/* 网格 */}
      <div className="min-h-0 flex-1 overflow-y-auto px-0.5 pb-1">
        {assetsQuery.isLoading ? (
          <p className="px-1 py-4 text-center text-[11px] text-[var(--dim)]">正在读资产库…</p>
        ) : filtered.length === 0 ? (
          <div className="mt-2 rounded-xl border border-dashed border-[var(--border)] px-2.5 py-4 text-center text-[11px] leading-relaxed text-[var(--dim)]">
            {assets.length === 0 ? (
              <>
                还没有资产
                <br />
                点上面「+」导入图片
                <br />
                也可以把图片拖到这块面板上
              </>
            ) : (
              <>没有匹配「{query}」的资产</>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-1.5">
            {filtered.map((asset) => (
              <AssetCell
                key={asset.id}
                asset={asset}
                editing={editing?.id === asset.id ? editing : null}
                tagging={tagging?.id === asset.id ? tagging : null}
                confirming={confirmId === asset.id}
                onStartRename={() => {
                  setMenu(null);
                  setEditing({ id: asset.id, title: asset.title });
                }}
                onRenameChange={(title) => setEditing({ id: asset.id, title })}
                onCommitRename={() => {
                  const title = editing?.title.trim() ?? "";
                  if (title && title !== asset.title) renameMutation.mutate({ id: asset.id, title });
                  setEditing(null);
                }}
                onCancelRename={() => setEditing(null)}
                onStartTags={() => {
                  setMenu(null);
                  setTagging({ id: asset.id, text: asset.tags.join(", ") });
                }}
                onTagsChange={(text) => setTagging({ id: asset.id, text })}
                onCommitTags={() => {
                  const tags = (tagging?.text ?? "")
                    .split(/[,，\s]+/)
                    .map((t) => t.trim())
                    .filter(Boolean);
                  tagsMutation.mutate({ id: asset.id, tags });
                  setTagging(null);
                }}
                onCancelTags={() => setTagging(null)}
                onRequestDelete={() => {
                  setMenu(null);
                  setConfirmId(asset.id);
                }}
                onConfirmDelete={() => {
                  setConfirmId(null);
                  deleteMutation.mutate(asset.id);
                }}
                onCancelDelete={() => setConfirmId(null)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  setConfirmId(null);
                  setMenu({ id: asset.id, x: event.clientX, y: event.clientY });
                }}
                onDragStartEvent={(event) => {
                  event.dataTransfer.setData(ASSET_DRAG_TYPE, asset.id);
                  event.dataTransfer.setData("text/plain", asset.title);
                  event.dataTransfer.effectAllowed = "copy";
                }}
              />
            ))}
          </div>
        )}
      </div>

      <p className="px-1 text-[10px] leading-relaxed text-[var(--dim)]">
        {busy ? "正在导入…" : "拖到画布 = 复制 · 右键改名/标签/删除"}
      </p>

      {/* 右键菜单（fixed：侧边栏 overflow hidden 会裁掉 absolute） */}
      {menu && (
        <AssetMenu
          menu={menu}
          onRename={() => {
            const asset = assets.find((a) => a.id === menu.id);
            if (!asset) return;
            setMenu(null);
            setEditing({ id: asset.id, title: asset.title });
          }}
          onTags={() => {
            const asset = assets.find((a) => a.id === menu.id);
            if (!asset) return;
            setMenu(null);
            setTagging({ id: asset.id, text: asset.tags.join(", ") });
          }}
          onDelete={() => {
            const id = menu.id;
            setMenu(null);
            setConfirmId(id);
          }}
        />
      )}
    </div>
  );
}

function AssetMenu({
  menu,
  onRename,
  onTags,
  onDelete,
}: {
  menu: { id: string; x: number; y: number };
  onRename: () => void;
  onTags: () => void;
  onDelete: () => void;
}) {
  const item =
    "flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-[var(--text)] transition-colors hover:bg-white/10";
  return (
    <div
      className="canvas-fade-in fixed z-50 w-36 rounded-xl border border-[var(--border)] p-1 shadow-2xl backdrop-blur"
      style={{
        left: Math.min(menu.x, window.innerWidth - 150),
        top: Math.min(menu.y, window.innerHeight - 120),
        background: "rgba(16,26,52,0.97)",
      }}
      role="menu"
      aria-label="资产操作"
      onPointerDown={(event) => event.stopPropagation()}
    >
      <button type="button" className={item} onClick={onRename}>
        <Icon name="pencil" size={14} />
        重命名
      </button>
      <button type="button" className={item} onClick={onTags}>
        <Icon name="pin" size={14} />
        加标签
      </button>
      <button
        type="button"
        className={`${item} text-[#ff9b8a] hover:bg-[rgba(179,64,46,0.22)]`}
        onClick={onDelete}
      >
        <Icon name="trash" size={14} />
        删除
      </button>
    </div>
  );
}

function AssetCell({
  asset,
  editing,
  tagging,
  confirming,
  onStartRename,
  onRenameChange,
  onCommitRename,
  onCancelRename,
  onStartTags,
  onTagsChange,
  onCommitTags,
  onCancelTags,
  onRequestDelete,
  onConfirmDelete,
  onCancelDelete,
  onContextMenu,
  onDragStartEvent,
}: {
  asset: Asset;
  editing: { id: string; title: string } | null;
  tagging: { id: string; text: string } | null;
  confirming: boolean;
  onStartRename: () => void;
  onRenameChange: (title: string) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
  onStartTags: () => void;
  onTagsChange: (text: string) => void;
  onCommitTags: () => void;
  onCancelTags: () => void;
  onRequestDelete: () => void;
  onConfirmDelete: () => void;
  onCancelDelete: () => void;
  onContextMenu: (event: ReactMouseEvent) => void;
  onDragStartEvent: (event: ReactDragEvent) => void;
}) {
  const src = asset.thumbUrl ?? asset.originalUrl ?? "";
  const inputClass =
    "w-full rounded-md border border-[var(--accent)] bg-[var(--bg-deep)] px-1 py-0.5 text-[11px] text-[var(--text)] outline-none";

  if (confirming) {
    return (
      <div className="flex aspect-square flex-col items-center justify-center gap-1 rounded-lg border border-[#b3402e] bg-[rgba(84,26,18,0.6)] p-1 text-center">
        <span className="text-[10px] leading-tight text-[var(--text)]">删除这张？</span>
        <button
          type="button"
          className="w-full rounded-md px-1 py-0.5 text-[10px] font-medium"
          style={{ background: "#b3402e", color: "#fff", minHeight: 0 }}
          onClick={onConfirmDelete}
        >
          删除
        </button>
        <button
          type="button"
          className="w-full rounded-md border border-[var(--border)] px-1 py-0.5 text-[10px] text-[var(--dim)]"
          style={{ minHeight: 0 }}
          onClick={onCancelDelete}
        >
          取消
        </button>
      </div>
    );
  }

  return (
    <div
      className="group relative aspect-square overflow-hidden rounded-lg border border-[var(--border)] transition-colors hover:border-[var(--accent)]"
      style={{ background: "var(--bg-deep)", cursor: "grab" }}
      draggable
      onDragStart={onDragStartEvent}
      onContextMenu={onContextMenu}
      title={`${asset.title}${asset.tags.length > 0 ? `\n标签：${asset.tags.join("、")}` : ""}\n拖到画布 = 复制一份`}
    >
      {src ? (
        <img
          src={src}
          alt={asset.title}
          className="h-full w-full object-cover"
          draggable={false}
          loading="lazy"
        />
      ) : (
        <div className="flex h-full w-full items-center justify-center text-[var(--dim)]">
          <Icon name="image" size={18} />
        </div>
      )}

      {/* 有标签就点一个小圆点，别在缩略图上堆字 */}
      {asset.tags.length > 0 && (
        <span
          className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full"
          style={{ background: "var(--accent)", boxShadow: "0 0 0 2px rgba(6,12,29,0.7)" }}
          aria-hidden="true"
        />
      )}

      {editing ? (
        <input
          autoFocus
          value={editing.title}
          onChange={(event) => onRenameChange(event.target.value)}
          onBlur={onCommitRename}
          onKeyDown={(event) => {
            if (event.key === "Enter") onCommitRename();
            if (event.key === "Escape") onCancelRename();
          }}
          className={`absolute inset-x-1 top-1 ${inputClass}`}
          onPointerDown={(event) => event.stopPropagation()}
        />
      ) : (
        <span className="pointer-events-none absolute inset-x-0 bottom-0 truncate bg-[linear-gradient(to_top,rgba(6,12,29,0.92),rgba(6,12,29,0))] px-1 pb-0.5 pt-3 text-[10px] leading-tight text-[var(--text)]">
          {asset.title}
        </span>
      )}

      {tagging && (
        <input
          autoFocus
          value={tagging.text}
          placeholder="标签，逗号分隔"
          onChange={(event) => onTagsChange(event.target.value)}
          onBlur={onCommitTags}
          onKeyDown={(event) => {
            if (event.key === "Enter") onCommitTags();
            if (event.key === "Escape") onCancelTags();
          }}
          className={`absolute inset-x-1 top-1 ${inputClass}`}
          onPointerDown={(event) => event.stopPropagation()}
        />
      )}

      {/* hover 时右上角露出两个快捷操作：改名 / 标签（右键也有） */}
      {!editing && !tagging && (
        <div className="absolute right-0.5 top-0.5 hidden gap-0.5 group-hover:flex">
          <button
            type="button"
            aria-label={`给「${asset.title}」改名`}
            title="重命名"
            className="inline-flex h-5 w-5 items-center justify-center rounded-md bg-[rgba(6,12,29,0.82)] text-[var(--dim)] hover:text-[var(--text)]"
            style={{ minHeight: 0 }}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onStartRename();
            }}
          >
            <Icon name="pencil" size={11} />
          </button>
          <button
            type="button"
            aria-label={`给「${asset.title}」加标签`}
            title="加标签"
            className="inline-flex h-5 w-5 items-center justify-center rounded-md bg-[rgba(6,12,29,0.82)] text-[var(--dim)] hover:text-[var(--text)]"
            style={{ minHeight: 0 }}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onStartTags();
            }}
          >
            <Icon name="pin" size={11} />
          </button>
          <button
            type="button"
            aria-label={`删除「${asset.title}」`}
            title="删除"
            className="inline-flex h-5 w-5 items-center justify-center rounded-md bg-[rgba(6,12,29,0.82)] text-[var(--dim)] hover:text-[#ff9b8a]"
            style={{ minHeight: 0 }}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onRequestDelete();
            }}
          >
            <Icon name="trash" size={11} />
          </button>
        </div>
      )}
    </div>
  );
}
