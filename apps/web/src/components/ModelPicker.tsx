"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronUp, Lock, Plus, Sparkles } from "lucide-react";
import { vendorMetaOf } from "@/lib/model-vendor";
import type { EndpointStatusView, LogicalModel, ModelCapability } from "@myagent/protocol-sdk";

/** SSR 安全的布局副作用（服务端退化为 useEffect，避免 Next SSR 告警） */
const useIsoLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

/**
 * Trae / WorkBuddy 式模型选择面板：
 * 输入框右下角触发（当前模型名 + 箭头），向上弹出分组列表；
 * 顶部 Auto 智能路由行，行内厂商图标 + 能力标签 + 价格档，选中打勾，底部管理入口。
 */

const CAP_LABEL: Record<ModelCapability, string> = {
  reasoning: "推理",
  coding: "编码",
  fast: "快速",
  vision: "视觉",
  tool_use: "工具",
  structured_output: "结构化输出"
};

const PRICE_LABEL: Record<string, { text: string; cls: string }> = {
  free: { text: "免费", cls: "bg-emerald-50 text-emerald-700 border-emerald-200" },
  low: { text: "低价", cls: "bg-surface text-foreground-secondary border-border" },
  standard: { text: "标准", cls: "bg-surface text-foreground-secondary border-border" },
  premium: { text: "旗舰", cls: "bg-amber-50 text-amber-700 border-amber-200" }
};

/** 字母徽标回退：本地 CLI / 用户自定义逻辑模型等无官方 logo 的场景 */
function vendorBadge(lm: LogicalModel): { letter: string; cls: string } {
  const id = lm.id.toLowerCase();
  if (id.startsWith("local-")) return { letter: "L", cls: "bg-slate-200 text-slate-700" };
  return { letter: (lm.displayName[0] || "M").toUpperCase(), cls: "bg-zinc-200 text-zinc-700" };
}

interface ModelPickerProps {
  logicalModels: LogicalModel[];
  endpoints: EndpointStatusView[];
  selectedModel: string;
  onSelect: (modelId: string) => void;
  lockModel: boolean;
  onLockChange: (locked: boolean) => void;
  onManageModels: () => void;
}

export function ModelPicker({
  logicalModels,
  endpoints,
  selectedModel,
  onSelect,
  lockModel,
  onLockChange,
  onManageModels
}: ModelPickerProps) {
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
      const W = 340;
      const left = Math.min(Math.max(r.right - W, 8), Math.max(window.innerWidth - W - 8, 8));
      // 上方空间足够则向上弹出（Trae 式），否则翻转到触发器下方
      if (r.top >= 460) setPos({ left, bottom: window.innerHeight - r.top + 8 });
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

  const available = new Set(endpoints.filter((e) => e.enabled).map((e) => e.logicalModelId));
  const current = selectedModel === "auto" ? null : logicalModels.find((m) => m.id === selectedModel);
  const official = logicalModels.filter((m) => m.official);
  const custom = logicalModels.filter((m) => !m.official);

  const pick = (id: string) => {
    onSelect(id);
    if (id === "auto") onLockChange(false);
    setOpen(false);
  };

  const renderRow = (lm: LogicalModel) => {
    const usable = available.has(lm.id);
    const Icon = vendorMetaOf(lm.id).Icon;
    const badge = vendorBadge(lm);
    const price = lm.priceTier ? PRICE_LABEL[lm.priceTier] : null;
    const selected = selectedModel === lm.id;
    // 型号：该逻辑模型绑定的真实上游模型名（如 claude-sonnet-4-5 / deepseek-chat）
    const bound = endpoints.filter((e) => e.logicalModelId === lm.id);
    const modelNos = bound.slice(0, 2).map((e) => e.actualModelName).join(" / ") + (bound.length > 2 ? ` +${bound.length - 2}` : "");
    return (
      <button
        key={lm.id}
        type="button"
        disabled={!usable}
        onClick={() => pick(lm.id)}
        title={usable ? lm.description || lm.displayName : "待激活：请到模型池为该模型配置 API Key 或官方供给"}
        className={`flex w-full items-center gap-2.5 px-3 py-2 text-left transition-colors ${
          usable ? "hover:bg-surface cursor-pointer" : "opacity-45 cursor-not-allowed"
        } ${selected ? "bg-surface" : ""}`}
      >
        {Icon ? (
          <span className="flex h-6 w-6 shrink-0 items-center justify-center">
            <Icon size={24} />
          </span>
        ) : (
          <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[11px] font-bold ${badge.cls}`}>
            {badge.letter}
          </span>
        )}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] font-medium text-foreground">{lm.displayName}</span>
          <span className="block truncate font-mono text-[10px] text-muted-foreground" title={bound.map((e) => e.actualModelName).join(" / ")}>
            {modelNos || lm.id}
          </span>
          <span className="mt-0.5 flex flex-wrap items-center gap-1">
            {lm.capabilities.slice(0, 3).map((c) => (
              <span key={c} className="rounded border border-border bg-background px-1 py-px text-[9px] text-muted-foreground">
                {CAP_LABEL[c]}
              </span>
            ))}
            {price && (
              <span className={`rounded border px-1 py-px text-[9px] ${price.cls}`}>{price.text}</span>
            )}
            {!usable && <span className="text-[9px] text-amber-600">待激活</span>}
          </span>
        </span>
        {selected && <Check className="h-4 w-4 shrink-0 text-emerald-600" />}
        {!usable && <Lock className="h-3 w-3 shrink-0 text-muted-foreground" />}
      </button>
    );
  };

  const sectionTitle = (text: string) => (
    <div className="px-3 pt-2 pb-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">{text}</div>
  );

  return (
    <div ref={rootRef} className="relative">
      {/* 触发器：当前模型名 + 箭头（Trae 式，位于输入框右下角） */}
      <button
        ref={triggerRef}
        type="button"
        aria-label="选择对话模型"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex h-8 max-w-[260px] items-center gap-1.5 rounded-lg border border-input bg-background px-3 text-caption font-medium text-foreground-secondary hover:text-foreground hover:bg-surface"
      >
        {current ? (
          <>
            {(() => {
              const Icon = vendorMetaOf(current.id).Icon;
              return Icon ? (
                <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                  <Icon size={16} />
                </span>
              ) : (
                <span className={`flex h-4 w-4 shrink-0 items-center justify-center rounded text-[9px] font-bold ${vendorBadge(current).cls}`}>
                  {vendorBadge(current).letter}
                </span>
              );
            })()}
            <span className="truncate">{current.displayName}</span>
            {lockModel && <Lock className="h-3 w-3 shrink-0 text-amber-500" />}
          </>
        ) : (
          <>
            <Sparkles className="h-3.5 w-3.5 shrink-0 text-blue-500" />
            <span className="truncate">Auto 智能路由</span>
          </>
        )}
        <ChevronUp className={`h-3.5 w-3.5 shrink-0 transition-transform ${open ? "" : "rotate-180"}`} />
      </button>

      {open &&
        createPortal(
        <div
          ref={panelRef}
          role="listbox"
          aria-label="模型列表"
          style={{ position: "fixed", left: pos.left, top: pos.top, bottom: pos.bottom, width: 340, zIndex: 100 }}
          className="max-h-[440px] overflow-y-auto rounded-xl border border-border bg-background py-1 shadow-popover"
        >
          {/* Auto 智能路由行（对齐 Trae 的 Auto Mode 顶置行） */}
          <button
            type="button"
            onClick={() => pick("auto")}
            className={`flex w-full items-center gap-2.5 px-3 py-2.5 text-left hover:bg-surface ${
              selectedModel === "auto" ? "bg-surface" : ""
            }`}
          >
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-blue-100 text-blue-700">
              <Sparkles className="h-3.5 w-3.5" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-[13px] font-medium text-foreground">Auto 智能路由</span>
              <span className="text-[10px] text-muted-foreground">按任务能力自动匹配 + 故障自动降级</span>
            </span>
            {selectedModel === "auto" && <Check className="h-4 w-4 shrink-0 text-emerald-600" />}
          </button>

          <div className="mx-3 my-1 border-t border-border" />

          {official.length > 0 && (
            <>
              {sectionTitle("官方推荐")}
              {official.map(renderRow)}
            </>
          )}
          {custom.length > 0 && (
            <>
              {sectionTitle("我的模型")}
              {custom.map(renderRow)}
            </>
          )}

          <div className="mx-3 my-1 border-t border-border" />

          {/* 锁定开关行：仅用所选模型，故障不降级 */}
          <div
            className={`flex items-center gap-2.5 px-3 py-2 ${selectedModel === "auto" ? "opacity-40" : ""}`}
            title="锁定后仅使用所选模型，故障时直接报错、不自动降级到其他模型"
          >
            <Lock className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1">
              <span className="block text-[12px] text-foreground">仅用所选模型</span>
              <span className="text-[10px] text-muted-foreground">故障不降级，成本可控</span>
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={lockModel}
              disabled={selectedModel === "auto"}
              onClick={() => onLockChange(!lockModel)}
              className={`relative h-[18px] w-8 shrink-0 rounded-full transition-colors ${
                lockModel ? "bg-amber-500" : "bg-zinc-300"
              }`}
            >
              <span
                className={`absolute top-[2px] h-[14px] w-[14px] rounded-full bg-white shadow transition-all ${
                  lockModel ? "left-[16px]" : "left-[2px]"
                }`}
              />
            </button>
          </div>

          {/* 底部管理入口（对齐 Trae 的「添加模型」） */}
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              onManageModels();
            }}
            className="mt-1 flex w-full items-center justify-center gap-1.5 border-t border-border px-3 py-2.5 text-[12px] font-medium text-foreground-secondary hover:bg-surface hover:text-foreground"
          >
            <Plus className="h-3.5 w-3.5" />
            添加模型 / 管理模型池
          </button>
        </div>,
        document.body
      )}
    </div>
  );
}
