// P012d：按住空格松手弹出的快捷输入条。
//
// 为什么是「松手」才弹：空格 + 拖动在画布上是平移（老手感不能动），
// 判定放在 canvas 那边（移动 > 3px 算平移、没动算输入），这里只负责输入条本身。
//
// 发送走和对话抽屉同一条链路（api.sendMessage），所以生成任务、对话记录、
// 状态轮询全都复用，不另起一套。
import { useEffect, useRef, useState } from "react";
import { Icon as CIcon } from "./lib/icon";
import { STYLE_PRESETS, applyStyle } from "./lib/styles";

export interface QuickComposerRef {
  id: string;
  title: string;
  thumbUrl?: string | null;
}

/** 生图通道（和对话抽屉同一套值）。 */
export type QuickComposerChannel = "comfy" | "doubao" | "doubao-app";

export const QUICK_CHANNELS: { value: QuickComposerChannel; label: string; hint: string }[] = [
  { value: "comfy", label: "ComfyUI", hint: "本机 ComfyUI，零费用" },
  { value: "doubao", label: "豆包 API", hint: "火山方舟，按张计费" },
  { value: "doubao-app", label: "豆包客户端", hint: "用本机客户端权益/免费额度" },
];

export interface QuickComposerProps {
  open: boolean;
  /** 弹出时画布上选中的节点，等价于对话里的 @ 引用 */
  refs: QuickComposerRef[];
  busy: boolean;
  /** 当前通道；在输入条里能直接切 */
  channel: QuickComposerChannel;
  onChannelChange: (channel: QuickComposerChannel) => void;
  /** 当前风格预设 id（P015-②） */
  style: string;
  onStyleChange: (style: string) => void;
  /** P015-③：把当前输入扩写成完整提示词（返回新文本） */
  onEnhance: (text: string) => Promise<string>;
  onCancel: () => void;
  onSubmit: (text: string) => void;
}

export function QuickComposer({
  open,
  refs,
  busy,
  channel,
  onChannelChange,
  style,
  onStyleChange,
  onEnhance,
  onCancel,
  onSubmit,
}: QuickComposerProps) {
  const [text, setText] = useState("");
  const [enhancing, setEnhancing] = useState(false);
  const [enhanceError, setEnhanceError] = useState("");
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
    // P015-②：风格标签作为后缀并进提示词（点“不指定”就是原样）
    onSubmit(applyStyle(body, style));
  };

  return (
    <div
      data-canvas-ui
      className="canvas-fade-in absolute bottom-6 left-1/2 z-40 w-[min(560px,92%)] -translate-x-1/2 rounded-2xl border border-[var(--border)] p-2.5 shadow-2xl backdrop-blur"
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
        {/* P015-③：AI 帮写 —— 把一句话扩成完整提示词 */}
        <button
          type="button"
          aria-label="帮我写提示词"
          title="用 DeepSeek 把这句话扩成完整提示词"
          disabled={!text.trim() || enhancing}
          className="inline-flex h-8 shrink-0 items-center gap-1 rounded-full border border-white/20 px-2.5 text-[11.5px] text-[var(--dim)] transition hover:border-[var(--accent)] hover:text-[var(--text)] disabled:opacity-40"
          style={{ minHeight: 0 }}
          onClick={async () => {
            const brief = text.trim();
            if (!brief || enhancing) return;
            setEnhancing(true);
            setEnhanceError("");
            try {
              const better = await onEnhance(brief);
              if (better) setText(better);
            } catch (err) {
              setEnhanceError(String((err as Error)?.message ?? err));
            } finally {
              setEnhancing(false);
            }
          }}
        >
          <CIcon name="sparkles" size={12} />
          {enhancing ? "写…" : "帮我写"}
        </button>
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

      {/* 通道：这里直接切，不用开对话抽屉 */}
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <span className="pl-1 text-[11px] text-[var(--dim)]">通道</span>
        {QUICK_CHANNELS.map((opt) => (
          <button
            key={opt.value}
            type="button"
            aria-pressed={channel === opt.value}
            aria-label={`生图通道 ${opt.label}`}
            title={opt.hint}
            className={`rounded-full px-2.5 py-1 text-[11px] transition ${
              channel === opt.value
                ? "bg-[var(--accent)] font-medium text-[var(--on-accent)]"
                : "bg-white/[0.06] text-[var(--dim)] hover:bg-white/[0.12] hover:text-[var(--text)]"
            }`}
            onClick={() => onChannelChange(opt.value)}
          >
            {opt.label}
          </button>
        ))}
        <span className="ml-auto hidden text-[11px] text-[var(--dim)] sm:inline">
          {QUICK_CHANNELS.find((c) => c.value === channel)?.hint}
        </span>
      </div>

      {/* 风格：点一下把风格词并进提示词（对照 TapNow 的分类标签） */}
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
        <span className="pl-1 text-[11px] text-[var(--dim)]">风格</span>
        {STYLE_PRESETS.map((s) => (
          <button
            key={s.id}
            type="button"
            aria-pressed={style === s.id}
            aria-label={`风格 ${s.label}`}
            title={s.suffix || "不追加风格词"}
            className={`rounded-full px-2 py-0.5 text-[10.5px] transition ${
              style === s.id
                ? "bg-[var(--accent)] font-medium text-[var(--on-accent)]"
                : "bg-white/[0.06] text-[var(--dim)] hover:bg-white/[0.12] hover:text-[var(--text)]"
            }`}
            onClick={() => onStyleChange(s.id)}
          >
            {s.label}
          </button>
        ))}
      </div>
      {enhanceError && (
        <p className="mt-1.5 pl-1 text-[11px] text-[#ff8a8a]">帮写失败：{enhanceError}</p>
      )}
    </div>
  );
}
