"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronUp, Sparkles, Terminal } from "lucide-react";
import type { CloudModel } from "@/lib/cloud-ai";
import { VENDOR_GROUPS, modelIconOf, vendorKeyOf } from "@/lib/model-vendor";

/** SSR 安全的布局副作用（服务端退化为 useEffect，避免 Next SSR 告警） */
const useIsoLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

/** 弹层宽度：比旧下拉更宽，容纳能力标签与价格行 */
const PANEL_WIDTH = 380;

const TIER_LABEL: Record<NonNullable<CloudModel["priceTier"]>, string> = {
  free: "免费",
  low: "低价",
  standard: "标准",
  premium: "旗舰"
};

/** 能力 + 上下文，与桌面模型池卡片同一信息结构 */
function metaText(m: CloudModel): string {
  const ctx = m.contextWindow ? `ctx ${Math.round(m.contextWindow / 1000)}k` : "";
  return [m.capabilities.join(" / "), ctx].filter(Boolean).join(" · ");
}

/** 价格档 + 每千 token 算力点，口径与计费页一致 */
function costText(m: CloudModel): string {
  if (m.free) return "免费";
  const tier = m.priceTier && m.priceTier !== "free" ? `${TIER_LABEL[m.priceTier]} · ` : "";
  return `${tier}入 ${m.inputPer1k} · 出 ${m.outputPer1k} 点每千 token`;
}

interface ModelPickerProps {
  models: CloudModel[];
  selectedModel: string;
  onSelect: (modelId: string) => void;
}

/** 云网关模型选择：输入框左下角触发，向上弹出账号可见的官方模型列表 */
export function ModelPicker({ models, selectedModel, onSelect }: ModelPickerProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  // Portal + fixed 定位（标准 popover 做法）：彻底避开祖先 overflow/层叠上下文裁剪
  const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number }>({ left: 0 });

  useIsoLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const el = triggerRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      const left = Math.min(Math.max(r.right - PANEL_WIDTH, 8), Math.max(window.innerWidth - PANEL_WIDTH - 8, 8));
      // 上方空间足够则向上弹出，否则翻转到触发器下方
      if (r.top >= 420) setPos({ left, bottom: window.innerHeight - r.top + 8 });
      else setPos({ left, top: r.bottom + 8 });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);

  // 点击外部 / Esc 关闭面板（Portal 面板在 body 下，需同时排除）
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (rootRef.current?.contains(t) || panelRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const current = models.find((m) => m.id === selectedModel) ?? null;

  const badgeOf = (m: CloudModel) => {
    const Icon = modelIconOf(m.id, m.displayName);
    if (Icon) {
      return (
        <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center text-foreground" aria-hidden="true">
          <Icon size={16} />
        </span>
      );
    }
    if (vendorKeyOf(m.id) === "local-cli") {
      return <Terminal className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />;
    }
    return <Sparkles className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />;
  };

  // 厂商分组顺序与桌面「官方推荐」分区一致
  const groups = VENDOR_GROUPS.map((vendor) => ({
    vendor,
    items: models.filter((m) => vendorKeyOf(m.id) === vendor.key)
  })).filter((g) => g.items.length > 0);

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        aria-label="选择对话模型"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex h-8 max-w-[260px] items-center gap-1.5 rounded-lg border border-input bg-background px-3 text-caption font-medium text-foreground-secondary hover:bg-surface hover:text-foreground"
      >
        {current && badgeOf(current)}
        <span className="truncate">{current?.displayName ?? "选择模型"}</span>
        <ChevronUp className={`h-3.5 w-3.5 shrink-0 transition-transform ${open ? "" : "rotate-180"}`} />
      </button>

      {open &&
        createPortal(
          <div
            ref={panelRef}
            role="listbox"
            aria-label="模型列表"
            style={{
              position: "fixed",
              left: pos.left,
              top: pos.top,
              bottom: pos.bottom,
              width: PANEL_WIDTH,
              zIndex: 100
            }}
            className="max-h-[480px] overflow-y-auto rounded-xl border border-border bg-background py-1 shadow-popover"
          >
            {models.length === 0 ? (
              <p className="px-3 py-3 text-caption text-muted-foreground">云网关暂未提供可用模型。</p>
            ) : (
              groups.map((group) => (
                <div key={group.vendor.key}>
                  <p className="px-3 pb-1 pt-2 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                    {group.vendor.label}
                  </p>
                  {group.items.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      role="option"
                      aria-selected={m.id === selectedModel}
                      onClick={() => {
                        onSelect(m.id);
                        setOpen(false);
                      }}
                      className={`flex w-full items-center gap-2.5 px-3 py-2 text-left transition-colors hover:bg-surface ${
                        m.id === selectedModel ? "bg-surface" : ""
                      }`}
                    >
                      <span className="flex h-6 w-6 shrink-0 items-center justify-center">{badgeOf(m)}</span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] font-medium text-foreground">{m.displayName}</span>
                        <span className="block truncate font-mono text-[10px] text-muted-foreground">{m.id}</span>
                        {metaText(m) && (
                          <span className="block truncate text-[10px] text-muted-foreground">{metaText(m)}</span>
                        )}
                        <span
                          className={`block truncate text-[10px] ${
                            m.free ? "text-[color:var(--success-fg)]" : "text-muted-foreground"
                          }`}
                        >
                          {costText(m)}
                        </span>
                      </span>
                      {m.id === selectedModel && <Check className="h-4 w-4 shrink-0 text-[color:var(--success-fg)]" />}
                    </button>
                  ))}
                </div>
              ))
            )}
          </div>,
          document.body
        )}
    </div>
  );
}
