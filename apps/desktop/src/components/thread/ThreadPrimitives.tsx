import React, { useEffect, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { formatDuration } from "./activity-model";

/** 每秒刷新的当前时间（仅在 active 时计时，避免空转渲染） */
export function useNow(active: boolean, intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [active, intervalMs]);
  return now;
}

const SPARK_FRAMES = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"];
export const COMPACTING_LABEL = "正在压缩，请稍等";

/** Claude Code 风格的星芒转圈：字符帧动画，比通用 spinner 更轻 */
export function SparkSpinner({ className = "" }: { className?: string }) {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => setFrame((f) => (f + 1) % SPARK_FRAMES.length), 110);
    return () => window.clearInterval(id);
  }, []);
  return (
    <span aria-hidden className={`inline-flex w-[14px] shrink-0 justify-center font-code text-[13px] leading-none text-thinking-accent ${className}`}>
      {SPARK_FRAMES[frame]}
    </span>
  );
}

/**
 * 底部实时状态行（对齐 Claude Code）：「✻ 正在读取 …/App.tsx… 12s」
 * 文案带流光，右侧持续计时，让用户始终知道 AI 在做什么、做了多久。
 */
export function WorkingIndicator({
  label,
  held,
  startedAt,
  retryAt,
  meta,
  steps,
  className = ""
}: {
  label: string;
  held?: boolean;
  startedAt?: number;
  retryAt?: number;
  meta?: React.ReactNode;
  /** 执行步骤的展开 / 收起入口：默认只保留一行实时状态 */
  steps?: { open: boolean; onToggle: () => void };
  className?: string;
}) {
  const now = useNow(true, retryAt ? 250 : 1000);
  const elapsed = startedAt ? now - startedAt : undefined;
  return (
    <div className={`thread-enter flex min-w-0 items-center gap-2 py-0.5 text-[12.5px] ${className}`} role="status" aria-live="polite">
      {!held && <SparkSpinner />}
      <span className={`min-w-0 truncate font-medium ${held ? "text-fg-muted" : "thinking-shimmer"}`}>{label}{!held && "…"}</span>
      {retryAt !== undefined && (
        <span className="shrink-0 tabular-nums text-fg-muted">
          {retryAt > now ? `${Math.ceil((retryAt - now) / 1000)} 秒后重连` : "正在重连"}
        </span>
      )}
      {elapsed !== undefined && elapsed >= 1000 && (
        <span className="shrink-0 text-[11.5px] tabular-nums text-fg-thinking-head/75">{formatDuration(elapsed)}</span>
      )}
      {meta}
      {steps && (
        <button
          type="button"
          onClick={steps.onToggle}
          aria-expanded={steps.open}
          className="-ml-1 inline-flex shrink-0 items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[11px] text-fg-faint transition-colors hover:bg-hover hover:text-fg"
        >
          <span>{steps.open ? "收起步骤" : "查看步骤"}</span>
          {steps.open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
        </button>
      )}
    </div>
  );
}

/** Legacy streams may still contain private text. Render only an observed milestone. */
export const ThinkingRow = React.memo(function ThinkingRow({
  live, durationMs, label
}: {
  live: boolean;
  durationMs?: number;
  label?: string;
}) {
  return (
    <div className="flex min-w-0 items-center gap-1.5 py-1 text-[12px] text-fg-thinking-head">
      <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${live ? "motion-safe:animate-pulse bg-thinking-accent" : "bg-thinking-accent/45"}`} />
      <span className="truncate">{label ?? (live ? "正在推理" : "收到推理信号")}</span>
      {!live && durationMs !== undefined && durationMs >= 1000 && (
        <span className="shrink-0 tabular-nums text-fg-faint">{formatDuration(durationMs)}</span>
      )}
    </div>
  );
});

/**
 * 极简过程折叠行：「已处理 2m 13s · 读取 5 个文件 ›」（去掉贯穿横线，用留白自然过渡到最终回答）
 */
export function ProcessSummaryBar({
  title,
  meta,
  open,
  onToggle,
  tone = "default"
}: {
  title: string;
  meta?: string;
  open: boolean;
  onToggle: () => void;
  tone?: "default" | "danger" | "muted";
}) {
  return (
    <button
      type="button"
      className="group -ml-2 inline-flex w-fit max-w-full min-w-0 items-center gap-1.5 rounded-full px-2 py-1 text-left text-[12.5px] transition-colors hover:bg-subtle"
      onClick={onToggle}
      aria-expanded={open}
    >
      <span
        className={`shrink-0 font-medium ${
          tone === "danger" ? "text-red" : tone === "muted" ? "text-fg-faint" : "text-fg-thinking-head"
        } group-hover:text-fg`}
      >
        {title}
      </span>
      {meta && <span className="min-w-0 truncate text-fg-faint">{meta}</span>}
      {open ? (
        <ChevronDown size={13} className="shrink-0 text-fg-faint group-hover:text-fg-muted" />
      ) : (
        <ChevronRight size={13} className="shrink-0 text-fg-faint group-hover:text-fg-muted" />
      )}
    </button>
  );
}
