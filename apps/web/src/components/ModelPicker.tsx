"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronUp } from "lucide-react";
import type { CloudModel } from "@/lib/cloud-ai";
import { vendorMetaOf } from "@/lib/model-vendor";

/** SSR 安全的布局副作用（服务端退化为 useEffect，避免 Next SSR 告警） */
const useIsoLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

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
      const W = 320;
      const left = Math.min(Math.max(r.right - W, 8), Math.max(window.innerWidth - W - 8, 8));
      // 上方空间足够则向上弹出，否则翻转到触发器下方
      if (r.top >= 400) setPos({ left, bottom: window.innerHeight - r.top + 8 });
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
    const Icon = vendorMetaOf(m.id).Icon;
    if (Icon) return <Icon size={16} />;
    return (
      <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded bg-zinc-200 text-[9px] font-bold text-zinc-700">
        {(m.displayName[0] || "M").toUpperCase()}
      </span>
    );
  };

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
            style={{ position: "fixed", left: pos.left, top: pos.top, bottom: pos.bottom, width: 320, zIndex: 100 }}
            className="max-h-[400px] overflow-y-auto rounded-xl border border-border bg-background py-1 shadow-popover"
          >
            {models.length === 0 ? (
              <p className="px-3 py-3 text-caption text-muted-foreground">云网关暂未提供可用模型。</p>
            ) : (
              models.map((m) => (
                <button
                  key={m.id}
                  type="button"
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
                    <span className="mt-0.5 flex items-center gap-1">
                      <span
                        className={`rounded border px-1 py-px text-[9px] ${
                          m.free
                            ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                            : "border-border bg-background text-muted-foreground"
                        }`}
                      >
                        {m.free ? "免费" : `${m.inputPer1k} / ${m.outputPer1k} 点每千 token`}
                      </span>
                    </span>
                  </span>
                  {m.id === selectedModel && <Check className="h-4 w-4 shrink-0 text-emerald-600" />}
                </button>
              ))
            )}
          </div>,
          document.body
        )}
    </div>
  );
}
