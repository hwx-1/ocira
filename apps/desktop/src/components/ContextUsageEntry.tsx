import React, { useId, useState } from "react";
import type { UsageStats } from "@myagent/protocol-sdk";

/** 浮层里的一行明细：只装当前确有数据来源的条目，后续替换/追加指标不必改结构 */
export interface ContextUsageRow {
  key: string;
  label: string;
  value: string;
}

export interface ContextUsageSummary {
  /** 完整文案（保留原千分位格式）：上下文 118,287 tokens */
  label: string;
  rows: ContextUsageRow[];
}

/**
 * 汇总输入框的上下文用量。数据源是 usage.stats（按 taskId 过滤的本机 usage_logs）：
 * totals.inputTokens / outputTokens / cachedInputTokens / requests，以及所选模型的声明窗口。
 * 注意：没有「当前上下文占用比例」这类数据 —— 累计 token 数 ≠ 单次请求占用的窗口比例，
 * 所以这里只把窗口上限作为参照列出，不推算百分比，也不画环形进度。
 */
export function summarizeContextUsage(usage: UsageStats, contextWindow?: number | null): ContextUsageSummary {
  const { inputTokens, outputTokens, cachedInputTokens, requests } = usage.totals;
  const total = inputTokens + outputTokens;
  const rows: ContextUsageRow[] = [
    { key: "input", label: "输入", value: `${inputTokens.toLocaleString()} tokens` },
    { key: "output", label: "输出", value: `${outputTokens.toLocaleString()} tokens` }
  ];
  if (cachedInputTokens > 0) {
    rows.push({ key: "cachedInput", label: "其中缓存输入", value: `${cachedInputTokens.toLocaleString()} tokens` });
  }
  if (requests > 0) rows.push({ key: "requests", label: "请求次数", value: requests.toLocaleString() });
  if (contextWindow && contextWindow > 0) {
    rows.push({ key: "window", label: "当前模型窗口", value: `${contextWindow.toLocaleString()} tokens` });
  }
  return { label: `上下文 ${total.toLocaleString()} tokens`, rows };
}

interface Props {
  usage: UsageStats;
  /** 所选模型声明的上下文窗口上限；未知时不显示窗口行 */
  contextWindow?: number | null;
}

/**
 * 输入框底栏右端的圆形上下文入口（直径 28px，与「+」和麦克风一致）。
 * hover / focus 向上展开浮层，移出或失焦收起，Esc 关闭；仅展示真实存在的用量数据。
 */
export function ContextUsageEntry({ usage, contextWindow }: Props) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const summary = summarizeContextUsage(usage, contextWindow);

  return (
    <div
      className="relative shrink-0"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false);
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) {
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
        }
      }}
    >
      <button
        type="button"
        aria-label={summary.label}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(true)}
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-fg-muted hover:bg-hover focus-visible:bg-hover"
      >
        {/* 极简「上下文环」标记：无依赖，避免引入固定比例的进度环 */}
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.25" opacity="0.55" />
          <circle cx="8" cy="8" r="2.25" fill="currentColor" />
        </svg>
      </button>
      {open && (
        <div id={id} role="dialog" aria-label={summary.label} className="absolute right-0 bottom-full z-[60] pb-1.5">
          <div className="oc-popover w-max max-w-[260px] p-2 text-fg">
            <div className="text-[12.5px] leading-snug font-medium text-fg">{summary.label}</div>
            <dl className="m-0 mt-1.5 flex flex-col gap-1">
              {summary.rows.map((row) => (
                <div key={row.key} className="flex items-center justify-between gap-4 text-[11.5px] leading-snug">
                  <dt className="m-0 text-fg-muted">{row.label}</dt>
                  <dd className="m-0 font-medium tabular-nums text-fg">{row.value}</dd>
                </div>
              ))}
            </dl>
            <p className="m-0 mt-1.5 max-w-[228px] text-[10.5px] leading-snug text-fg-faint">
              当前任务累计消耗（输入 + 输出），不等于单次请求占用的上下文比例。
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
