// P012a：左侧常驻侧边栏（替代原来的顶部栏）。
//
// 尺寸照 TapNow 的实测值：面板宽 240、内边距 8、导航按钮 224×32、
// 圆角 8、字号 14、行间距 4。配色不用 TapNow 的黑灰，沿用本项目的
// 星空主题变量（--surface / --border / --text / --dim / --accent）。
//
// 顶部栏（header）在 P012a 被删掉，元素按技术卡 3.3 的搬迁表搬到这里：
// 画布名 / 统计 / 画布列表 / 新建 / 对话 / 整理画布 / 撤销重做 / 设置。
import { useState } from "react";
import type { BoardMeta } from "./api";
import { AssetLibrary } from "./AssetLibrary";
import { Icon } from "./lib/icon";

export interface SidebarStats {
  nodes: number;
  edges: number;
  groups: number;
  boardReady: boolean;
  saving: boolean;
}

export interface SidebarProps {
  collapsed: boolean;
  onToggle: () => void;
  /** 收起后画布左上角那个 » 按钮已经点了，这里只负责状态。 */
  boards: BoardMeta[];
  activeBoardId: string | null;
  activeTitle: string;
  stats: SidebarStats;
  onSwitchBoard: (boardId: string) => void;
  onCreateBoard: () => void;
  onRenameBoard: (board: BoardMeta) => void;
  onDeleteBoard: (board: BoardMeta) => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  chatOpen: boolean;
  liveTaskCount: number;
  onToggleChat: () => void;
  onArrange: () => void;
  onOpenSettings: () => void;
  /** 提示条（资产库导入/删除的结果要让用户看见） */
  onNotice: (text: string, tone?: "info" | "error") => void;
}

/** 导航行：224×32、圆角 8、14px、左内边距 9（TapNow 实测值）。 */
const navClass = (active: boolean) =>
  `flex h-8 w-full items-center gap-2 rounded-lg pl-[9px] pr-2 text-left text-sm transition-colors ${
    active
      ? "bg-[var(--surface-raised)] text-[var(--text)]"
      : "text-[var(--dim)] hover:bg-white/10 hover:text-[var(--text)]"
  }`;

const iconButton =
  "inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--dim)] transition-colors hover:bg-white/10 hover:text-[var(--text)] disabled:opacity-30 disabled:hover:bg-transparent";

export function Sidebar({
  collapsed,
  onToggle,
  boards,
  activeBoardId,
  activeTitle,
  stats,
  onSwitchBoard,
  onCreateBoard,
  onRenameBoard,
  onDeleteBoard,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  chatOpen,
  liveTaskCount,
  onToggleChat,
  onArrange,
  onOpenSettings,
  onNotice,
}: SidebarProps) {
  // P012b：侧边栏有两个视图 —— 画布视图和资产库视图。
  const [view, setView] = useState<"board" | "assets">("board");
  const statsText = stats.boardReady
    ? `${stats.nodes} 节点 · ${stats.edges} 连线${
        stats.groups > 0 ? ` · ${stats.groups} 分组` : ""
      } · ${stats.saving ? "保存中…" : "自动保存"}`
    : "正在展开画布…";

  return (
    <aside
      aria-label="侧边栏"
      aria-hidden={collapsed}
      className={`relative z-20 flex h-full shrink-0 overflow-hidden border-r border-[var(--border)] transition-[width] duration-[180ms] ease-out ${
        collapsed ? "w-0 border-r-0" : "w-[240px]"
      }`}
      style={{ background: "var(--surface)" }}
    >
      {/* 收起时外层宽度是 0，里面这层固定 240 宽，视觉上滑出去 */}
      <div className="flex h-full w-[240px] shrink-0 flex-col gap-1 p-2">
        {view === "assets" ? (
          <AssetLibrary onBack={() => setView("board")} onNotice={onNotice} />
        ) : (
          <>
        {/* 顶部：星标 + 产品名 + 收起 */}
        <div className="flex h-8 items-center gap-1.5 pl-[9px] pr-0.5">
          <span className="text-[var(--accent)]">
            <Icon name="star" size={17} />
          </span>
          <span
            className="min-w-0 flex-1 truncate text-[15px] font-semibold leading-tight"
            style={{ fontFamily: "var(--font-display)", letterSpacing: "0.04em" }}
          >
            星空画布
          </span>
          <button
            type="button"
            aria-label="收起侧边栏"
            title="收起侧边栏"
            className={iconButton}
            onClick={onToggle}
          >
            <Icon name="chevron-left" size={16} />
          </button>
        </div>

        {/* 当前画布：名字 + 统计（原顶部栏中间那块） */}
        <div
          className="rounded-xl border border-[var(--border)] px-2.5 py-2"
          style={{ background: "var(--bg-deep)" }}
        >
          <p className="truncate text-sm font-semibold leading-tight">{activeTitle}</p>
          <p className="mt-0.5 truncate text-[11px] text-[var(--dim)]">{statsText}</p>
        </div>

        {/* 画布列表：原顶部栏的「画布列表」下拉搬成常驻列表 */}
        <div className="mt-1 flex h-6 items-center justify-between pl-[9px] pr-0.5">
          <span className="text-[11px] font-medium tracking-wide text-[var(--dim)]">画布</span>
          <button
            type="button"
            aria-label="新建画布"
            title="新建画布（可摆上 S1–S12 设定集）"
            className={iconButton}
            onClick={onCreateBoard}
          >
            <Icon name="plus" size={15} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="flex flex-col gap-1">
            {boards.map((item) => {
              const current = item.id === activeBoardId;
              const onlyOne = boards.length <= 1;
              return (
                <div
                  key={item.id}
                  className={`group flex h-8 items-center rounded-lg pr-0.5 transition-colors ${
                    current
                      ? "bg-[var(--surface-raised)]"
                      : "hover:bg-white/10"
                  }`}
                >
                  <button
                    type="button"
                    aria-current={current ? "page" : undefined}
                    title={item.title}
                    className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg pl-[9px] pr-1 text-left text-sm"
                    style={{ color: current ? "var(--text)" : "var(--dim)" }}
                    onClick={() => onSwitchBoard(item.id)}
                  >
                    <Icon name="folder" size={14} />
                    <span className="truncate">{item.title}</span>
                  </button>
                  {/* 改名 / 删除：原顶部栏每个列表项右侧那两个小按钮 */}
                  <button
                    type="button"
                    aria-label={`给「${item.title}」改名`}
                    title="改名"
                    className="hidden h-7 w-6 items-center justify-center rounded-md text-[var(--dim)] hover:bg-white/10 hover:text-[var(--text)] group-hover:inline-flex group-focus-within:inline-flex"
                    style={{ minHeight: 0 }}
                    onClick={() => onRenameBoard(item)}
                  >
                    <Icon name="pencil" size={13} />
                  </button>
                  <button
                    type="button"
                    aria-label={`删除「${item.title}」`}
                    title={onlyOne ? "至少保留一张画布" : "删除这张画布"}
                    disabled={onlyOne}
                    className="hidden h-7 w-6 items-center justify-center rounded-md text-[var(--dim)] hover:bg-white/10 hover:text-[var(--text)] disabled:opacity-30 disabled:hover:bg-transparent group-hover:inline-flex group-focus-within:inline-flex"
                    style={{ minHeight: 0 }}
                    onClick={() => onDeleteBoard(item)}
                  >
                    <Icon name="trash" size={13} />
                  </button>
                </div>
              );
            })}
          </div>
        </div>

        {/* 功能入口 */}
        <div className="mt-1 flex flex-col gap-1 border-t border-[var(--border)] pt-2">
          {/* P012b：资产库入口（技术卡第四节）。点进去右侧原来是同一个侧边栏换成网格。 */}
          <button
            type="button"
            className={navClass(false)}
            title="资产库：跨画布复用的图片，拖到画布是复制"
            onClick={() => setView("assets")}
          >
            <Icon name="image" size={16} />
            <span className="min-w-0 flex-1 truncate">资产</span>
          </button>
          <button
            type="button"
            aria-label={
              liveTaskCount > 0 ? `和未晞对话,${liveTaskCount} 个任务进行中` : "和未晞对话"
            }
            aria-pressed={chatOpen}
            className={navClass(chatOpen)}
            title="和未晞对话、生成图片或视频 (C)"
            onClick={onToggleChat}
          >
            <Icon name="chat" size={16} />
            <span className="min-w-0 flex-1 truncate">和未晞对话</span>
            {liveTaskCount > 0 && (
              <span
                className="flex h-5 min-w-5 items-center justify-center rounded-full px-1 text-[11px] font-bold leading-none"
                style={{ background: "var(--violet)", color: "#0a1226" }}
                aria-label={`${liveTaskCount} 个任务进行中`}
              >
                {liveTaskCount}
              </span>
            )}
          </button>
          <button
            type="button"
            className={navClass(false)}
            title="按左输入右结果分层排布，可撤销"
            onClick={onArrange}
          >
            <Icon name="layout" size={16} />
            <span className="min-w-0 flex-1 truncate">整理画布</span>
          </button>
        </div>

        {/* 底部：撤销 / 重做 / 设置（原顶部栏最右侧三颗） */}
        <div className="mt-auto flex items-center gap-1 border-t border-[var(--border)] pt-2">
          <button
            type="button"
            aria-label="撤销"
            title="撤销 (Ctrl+Z)"
            disabled={!canUndo}
            className={iconButton}
            onClick={onUndo}
          >
            <Icon name="undo" size={16} />
          </button>
          <button
            type="button"
            aria-label="重做"
            title="重做 (Ctrl+Shift+Z)"
            disabled={!canRedo}
            className={iconButton}
            onClick={onRedo}
          >
            <Icon name="redo" size={16} />
          </button>
          <button
            type="button"
            aria-label="设置"
            title="通道、密钥与用量统计"
            className="ml-auto flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg text-sm text-[var(--dim)] transition-colors hover:bg-white/10 hover:text-[var(--text)]"
            onClick={onOpenSettings}
          >
            <Icon name="gear" size={16} />
            设置
          </button>
        </div>
          </>
        )}
      </div>
    </aside>
  );
}
