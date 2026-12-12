import React, { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { extractThinkingHeadline, formatDuration } from "./activity-model";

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

/** Claude Code 风格的星芒转圈：字符帧动画，比通用 spinner 更轻 */
export function SparkSpinner({ className = "" }: { className?: string }) {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => setFrame((f) => (f + 1) % SPARK_FRAMES.length), 110);
    return () => window.clearInterval(id);
  }, []);
  return (
    <span aria-hidden className={`inline-flex w-[14px] shrink-0 justify-center font-code text-[13px] leading-none text-amber ${className}`}>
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
  startedAt,
  meta,
  className = ""
}: {
  label: string;
  startedAt?: number;
  meta?: React.ReactNode;
  className?: string;
}) {
  const now = useNow(true);
  const elapsed = startedAt ? now - startedAt : undefined;
  return (
    <div className={`thread-enter flex min-w-0 items-center gap-2 py-0.5 text-[12.5px] ${className}`} role="status" aria-live="polite">
      <SparkSpinner />
      <span className="thread-shimmer min-w-0 truncate font-medium">{label}…</span>
      {elapsed !== undefined && elapsed >= 1000 && (
        <span className="shrink-0 text-[11.5px] tabular-nums text-fg-faint">{formatDuration(elapsed)}</span>
      )}
      {meta}
    </div>
  );
}

/**
 * 思考块（对齐 Claude 的 Thinking）：
 * - 思考中：流光文案「思考中」+ 展开的思考预览（左侧细线，自动滚动到底部）；
 * - 思考结束：自动收起为「已思考 8s ›」，点击可再展开。
 */
export function ThinkingRow({
  text,
  live,
  durationMs,
  defaultOpen
}: {
  text: string;
  live: boolean;
  durationMs?: number;
  defaultOpen?: boolean;
}) {
  const [manual, setManual] = useState<boolean | null>(null);
  const open = manual ?? (defaultOpen ?? live);
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = bodyRef.current;
    if (el && live) el.scrollTop = el.scrollHeight;
  }, [text, live]);

  const headline = extractThinkingHeadline(text);
  const label = headline
    ? headline
    : live
      ? "思考中"
      : durationMs !== undefined && durationMs >= 1000
        ? `已思考 ${formatDuration(durationMs)}`
        : "已思考";

  return (
    <div className="flex min-w-0 flex-col">
      <button
        type="button"
        className="group inline-flex w-fit max-w-full items-center gap-1.5 rounded-md py-0.5 text-left text-[12.5px] text-fg-faint hover:text-fg-muted"
        onClick={() => setManual(!open)}
        aria-expanded={open}
      >
        <span className={live ? "thread-shimmer truncate font-medium" : "truncate font-normal"}>{label}</span>
        {text.trim() && (open ? <ChevronDown size={13} className="shrink-0 text-fg-faint" /> : <ChevronRight size={13} className="shrink-0 text-fg-faint" />)}
      </button>
      {open && text.trim() && (
        <div
          ref={bodyRef}
          className={`thread-enter mt-1 ml-[3px] overflow-y-auto border-l-2 border-line pl-3 text-[12.5px] leading-[1.65] break-words whitespace-pre-wrap text-fg-faint ${
            live ? "max-h-[132px]" : "max-h-[320px]"
          }`}
        >
          {text.trim()}
        </div>
      )}
    </div>
  );
}

/**
 * Codex 式过程折叠条：「已处理 2m 13s · 读取 5 个文件 · 运行 2 条命令 ›」+ 右侧延伸分隔线。
 * 完成后过程默认收起到这里，最终回答直接呈现在下方。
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
      className="group flex w-full min-w-0 items-center gap-2 py-1 text-left text-[12.5px]"
      onClick={onToggle}
      aria-expanded={open}
    >
      <span
        className={`shrink-0 font-medium ${
          tone === "danger" ? "text-red" : tone === "muted" ? "text-fg-faint" : "text-fg-muted"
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
      <span className="h-px min-w-6 flex-1 bg-line" />
    </button>
  );
}
