// P008：设置与用量面板。
//
// 一个弹层两组内容：
//   设置 —— 默认通道、日阈值、两个 API Key（只写不读，写进去就加密）
//   用量 —— 最近天数按日聚合的张数与费用
//
// 样式只复用 theme.css 的变量与 chipButton 那套观感，不引新依赖。
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type AppSettings } from "./api";

type Tab = "settings" | "usage";

const CHANNELS = [
  { value: "comfy", label: "本机 ComfyUI", hint: "零费用，支持参考图" },
  { value: "doubao", label: "豆包 API", hint: "火山方舟，按张计费" },
  {
    value: "doubao-app",
    label: "豆包客户端",
    hint: "驱动本机豆包电脑版，用你的会员权益/免费额度；客户端要开着",
  },
] as const;

function chip(active: boolean) {
  return [
    "rounded-full px-2.5 py-1 text-[11.5px] transition",
    active
      ? "bg-[var(--accent)] text-[#1b1526] font-medium"
      : "bg-white/[0.06] text-[var(--muted)] hover:bg-white/[0.12] hover:text-[var(--text)]",
  ].join(" ");
}

export function SettingsPanel({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<Tab>("settings");
  const [deepseekDraft, setDeepseekDraft] = useState("");
  const [arkDraft, setArkDraft] = useState("");
  const [budgetDraft, setBudgetDraft] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const queryClient = useQueryClient();

  const settingsQuery = useQuery({
    queryKey: ["settings"],
    queryFn: () => api.getSettings(),
    enabled: open,
  });

  const usageQuery = useQuery({
    queryKey: ["usage", 30],
    queryFn: () => api.usageStats(30),
    enabled: open && tab === "usage",
  });

  const keysQuery = useQuery({
    queryKey: ["key-status"],
    queryFn: async () => ({
      deepseek: await api.deepseekKeyConfigured(),
      ark: await api.arkKeyConfigured(),
    }),
    enabled: open,
  });

  // 打开时把当前值填进草稿
  useEffect(() => {
    if (open && settingsQuery.data) {
      setBudgetDraft(String(settingsQuery.data.dailyBudget));
    }
  }, [open, settingsQuery.data]);

  const saveMutation = useMutation({
    mutationFn: async (patch: Partial<AppSettings>) => {
      const base: AppSettings = settingsQuery.data ?? {
        defaultChannel: "comfy",
        dailyBudget: 5,
        sidebarCollapsed: false,
      };
      return api.saveSettings({ ...base, ...patch });
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["settings"] });
      setNotice("已保存");
      setTimeout(() => setNotice(null), 1600);
    },
  });

  const keyMutation = useMutation({
    mutationFn: async (input: { kind: "deepseek" | "ark"; key: string }) => {
      if (input.kind === "deepseek") return api.setDeepseekKey(input.key);
      return api.setArkKey(input.key);
    },
    onSuccess: (_r, input) => {
      void queryClient.invalidateQueries({ queryKey: ["key-status"] });
      if (input.kind === "deepseek") setDeepseekDraft("");
      else setArkDraft("");
      setNotice(`${input.kind === "deepseek" ? "DeepSeek" : "豆包"}密钥已封存`);
      setTimeout(() => setNotice(null), 2000);
    },
    onError: (err: Error) => {
      setNotice(`写入失败：${err.message}`);
      setTimeout(() => setNotice(null), 3000);
    },
  });

  const usage = usageQuery.data;
  const maxDayImages = useMemo(
    () => Math.max(1, ...(usage?.days ?? []).map((d) => d.images)),
    [usage],
  );

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 backdrop-blur-[2px]"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="设置与用量"
    >
      <div
        className="w-[520px] max-h-[80vh] overflow-y-auto rounded-2xl border border-white/10 bg-[#171426]/95 p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h2 className="text-[15px] font-medium text-[var(--text)]">设置</h2>
          <button
            type="button"
            aria-label="关闭设置"
            className="rounded-full px-2 py-1 text-[var(--muted)] hover:bg-white/10 hover:text-[var(--text)]"
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        <div className="mt-3 flex gap-1.5">
          <button
            type="button"
            aria-pressed={tab === "settings"}
            className={chip(tab === "settings")}
            onClick={() => setTab("settings")}
          >
            通道与密钥
          </button>
          <button
            type="button"
            aria-pressed={tab === "usage"}
            className={chip(tab === "usage")}
            onClick={() => setTab("usage")}
          >
            用量统计
          </button>
        </div>

        {notice && (
          <div className="mt-3 rounded-lg bg-white/[0.06] px-3 py-2 text-[11.5px] text-[var(--text)]">
            {notice}
          </div>
        )}

        {tab === "settings" && (
          <div className="mt-4 space-y-5">
            <section>
              <div className="text-[11.5px] text-[var(--dim)]">默认生图通道</div>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {CHANNELS.map((c) => (
                  <button
                    key={c.value}
                    type="button"
                    aria-pressed={settingsQuery.data?.defaultChannel === c.value}
                    className={chip(settingsQuery.data?.defaultChannel === c.value)}
                    onClick={() => saveMutation.mutate({ defaultChannel: c.value })}
                    title={c.hint}
                  >
                    {c.label}
                  </button>
                ))}
              </div>
              <div className="mt-1 text-[11px] text-[var(--dim)]">
                {CHANNELS.find(
                  (c) => c.value === settingsQuery.data?.defaultChannel,
                )?.hint ?? ""}
              </div>
            </section>

            <section>
              <div className="text-[11.5px] text-[var(--dim)]">
                单日费用阈值（元）
              </div>
              <div className="mt-1.5 flex items-center gap-2">
                <input
                  type="number"
                  min={0}
                  step={0.5}
                  value={budgetDraft}
                  onChange={(e) => setBudgetDraft(e.target.value)}
                  className="w-24 rounded-lg bg-white/[0.06] px-2.5 py-1.5 text-[12px] text-[var(--text)] outline-none focus:bg-white/[0.1]"
                  aria-label="单日费用阈值"
                />
                <button
                  type="button"
                  className={chip(false)}
                  onClick={() => {
                    const n = Number(budgetDraft);
                    if (!Number.isFinite(n) || n < 0) {
                      setNotice("阈值要是一个不小于 0 的数");
                      setTimeout(() => setNotice(null), 2000);
                      return;
                    }
                    saveMutation.mutate({ dailyBudget: n });
                  }}
                >
                  保存阈值
                </button>
                <span className="text-[11px] text-[var(--dim)]">
                  只对花钱的云通道生效
                </span>
              </div>
            </section>

            <section>
              <div className="text-[11.5px] text-[var(--dim)]">
                DeepSeek 密钥
                <span className="ml-1.5">
                  {keysQuery.data?.deepseek ? "（已配置）" : "（未配置）"}
                </span>
              </div>
              <div className="mt-1.5 flex gap-2">
                <input
                  type="password"
                  value={deepseekDraft}
                  onChange={(e) => setDeepseekDraft(e.target.value)}
                  placeholder="sk-..."
                  className="flex-1 rounded-lg bg-white/[0.06] px-2.5 py-1.5 text-[12px] text-[var(--text)] outline-none focus:bg-white/[0.1]"
                  aria-label="DeepSeek 密钥"
                />
                <button
                  type="button"
                  className={chip(false)}
                  disabled={!deepseekDraft.trim()}
                  onClick={() =>
                    keyMutation.mutate({
                      kind: "deepseek",
                      key: deepseekDraft.trim(),
                    })
                  }
                >
                  保存
                </button>
              </div>
            </section>

            <section>
              <div className="text-[11.5px] text-[var(--dim)]">
                豆包（火山方舟）密钥
                <span className="ml-1.5">
                  {keysQuery.data?.ark ? "（已配置）" : "（未配置）"}
                </span>
              </div>
              <div className="mt-1.5 flex gap-2">
                <input
                  type="password"
                  value={arkDraft}
                  onChange={(e) => setArkDraft(e.target.value)}
                  placeholder="ark-..."
                  className="flex-1 rounded-lg bg-white/[0.06] px-2.5 py-1.5 text-[12px] text-[var(--text)] outline-none focus:bg-white/[0.1]"
                  aria-label="豆包密钥"
                />
                <button
                  type="button"
                  className={chip(false)}
                  disabled={!arkDraft.trim()}
                  onClick={() =>
                    keyMutation.mutate({ kind: "ark", key: arkDraft.trim() })
                  }
                >
                  保存
                </button>
              </div>
            </section>

            <p className="text-[11px] leading-relaxed text-[var(--dim)]">
              密钥写入后立即加密封存到本机数据目录，不会再回传到界面；
              输入框留空表示不修改。
            </p>
          </div>
        )}

        {tab === "usage" && (
          <div className="mt-4 space-y-4">
            {usageQuery.isLoading && (
              <div className="text-[12px] text-[var(--dim)]">读取中…</div>
            )}
            {usage && (
              <>
                <div className="grid grid-cols-3 gap-2">
                  <Stat label="任务" value={String(usage.totalTasks)} />
                  <Stat label="出图" value={String(usage.totalImages)} />
                  <Stat
                    label="费用"
                    value={`¥${usage.totalCost.toFixed(2)}`}
                  />
                </div>
                <div className="text-[11px] text-[var(--dim)]">
                  今天：{usage.todayImages} 张 · ¥{usage.todayCost.toFixed(2)}
                  （阈值 ¥{usage.dailyBudget.toFixed(2)}）
                </div>

                {usage.days.length === 0 && (
                  <div className="text-[12px] text-[var(--dim)]">
                    最近 30 天还没有生成记录。
                  </div>
                )}

                {usage.days.length > 0 && (
                  <div className="space-y-1.5">
                    {usage.days
                      .slice()
                      .reverse()
                      .map((d) => (
                        <div
                          key={d.date}
                          className="flex items-center gap-2 text-[11.5px]"
                        >
                          <span className="w-[74px] shrink-0 text-[var(--dim)]">
                            {d.date}
                          </span>
                          <div className="h-2 flex-1 overflow-hidden rounded-full bg-white/[0.06]">
                            <div
                              className="h-full rounded-full bg-[var(--accent)]/70"
                              style={{
                                width: `${Math.max(
                                  4,
                                  (d.images / maxDayImages) * 100,
                                )}%`,
                              }}
                            />
                          </div>
                          <span className="w-[86px] shrink-0 text-right text-[var(--muted)]">
                            {d.images} 张 · ¥{d.cost.toFixed(2)}
                          </span>
                        </div>
                      ))}
                  </div>
                )}

                {usage.byProvider.length > 0 && (
                  <div className="pt-1">
                    <div className="text-[11.5px] text-[var(--dim)]">
                      按通道
                    </div>
                    <div className="mt-1 space-y-1">
                      {usage.byProvider.map((p) => (
                        <div
                          key={p.provider}
                          className="flex justify-between text-[11.5px] text-[var(--muted)]"
                        >
                          <span>{p.provider}</span>
                          <span>
                            {p.images} 张 · ¥{p.cost.toFixed(2)}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl bg-white/[0.05] px-3 py-2">
      <div className="text-[11px] text-[var(--dim)]">{label}</div>
      <div className="mt-0.5 text-[15px] text-[var(--text)]">{value}</div>
    </div>
  );
}
