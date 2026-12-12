// P012d：按住空格松手弹出的快捷输入条。
//
// 为什么是「松手」才弹：空格 + 拖动在画布上是平移（老手感不能动），
// 判定放在 canvas 那边（移动 > 3px 算平移、没动算输入），这里只负责输入条本身。
//
// 发送走和对话抽屉同一条链路（api.sendMessage），所以生成任务、对话记录、
// 状态轮询全都复用，不另起一套。
import { useEffect, useRef, useState } from "react";

export interface QuickComposerRef {
  id: string;
  title: string;
  thumbUrl?: string | null;
}

export interface QuickComposerProps {
  open: boolean;
  /** 弹出时画布上选中的节点，等价于对话里的 @ 引用 */
  refs: QuickComposerRef[];
  busy: boolean;
  onCancel: () => void;
  onSubmit: (text: string) => void;
}

export function QuickComposer({ open, refs, busy, onCancel, onSubmit }: QuickComposerProps) {
  const [text, setText] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setText("");
    // 输入条是「松手」才出来的，等一帧再聚焦，免得和 keyup 抢焦点
    const timer = window.setTimeout(() => inputRef.current?.focus(), 40);
    return () => window.clearTimeout(timer);
  }, [open]);

  if (!open) return null;

  const submit = () => {
    const body = text.trim();
    if (!body || busy) return;
    onSubmit(body);
  };

  return (
    <div
      data-canvas-ui
      className="canvas-fade-in absolute bottom-[136px] left-1/2 z-40 w-[min(560px,92%)] -translate-x-1/2 rounded-2xl border border-[var(--border)] p-2.5 shadow-2xl backdrop-blur"
      style={{ background: "rgba(16,26,52,0.96)" }}
      role="dialog"
      aria-label="快捷输入"
    >
      {refs.length > 0 && (
        <div className="mb-2 flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] text-[var(--dim)]">参考</span>
          {refs.map((ref) => (
            <span
              key={ref.id}
              className="flex max-w-[150px] items-center gap-1 rounded-full border border-[var(--border)] py-0.5 pl-0.5 pr-2 text-[11px] text-[var(--text)]"
              style={{ background: "rgba(6,12,29,0.55)" }}
              title={ref.title}
            >
              {ref.thumbUrl ? (
                <img
                  src={ref.thumbUrl}
                  alt=""
                  className="h-5 w-5 rounded-full object-cover"
                  draggable={false}
                />
              ) : (
                <span className="h-5 w-5 rounded-full" style={{ background: "var(--surface-raised)" }} />
              )}
              <span className="truncate">{ref.title}</span>
            </span>
          ))}
        </div>
      )}

      <div className="flex items-center gap-2">
        <span className="pl-1 text-[var(--accent)]">
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
          </svg>
        </span>
        <input
          ref={inputRef}
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder={
            refs.length > 0 ? "说要画什么，用上面这些当参考…" : "说一句要画的…（Enter 发送）"
          }
          className="min-w-0 flex-1 bg-transparent text-sm text-[var(--text)] outline-none placeholder:text-[var(--dim)]"
          style={{ minHeight: 0 }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              submit();
            }
            if (event.key === "Escape") {
              event.preventDefault();
              onCancel();
            }
          }}
        />
        <span className="hidden shrink-0 text-[11px] text-[var(--dim)] sm:inline">
          Enter 发送 · Esc 取消
        </span>
        <button
          type="button"
          aria-label="发送"
          title="发送 (Enter)"
          disabled={!text.trim() || busy}
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-transform hover:scale-105 disabled:opacity-40"
          style={{ background: "var(--accent)", color: "var(--on-accent)" }}
          onClick={submit}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M22 2 11 13" />
            <path d="M22 2 15 22l-4-9-9-4z" />
          </svg>
        </button>
      </div>
    </div>
  );
}
