import React from "react";
import type { UsageStatsDaily, UsageStatsSlice } from "@myagent/protocol-sdk";

/** 设置页图表：纯 SVG / CSS 实现，不引入图表库 */

export function StatTile({ value, label }: { value: string; label: string }) {
  return (
    <div className="flex flex-col gap-0.5 rounded-lg border border-line bg-surface px-3 py-2.5">
      <strong className="text-base font-semibold text-fg">{value}</strong>
      <span className="text-[11px] text-fg-faint">{label}</span>
    </div>
  );
}

/** 按日热力图：每格一天，颜色深浅按 token 量分档 */
export function Heatmap({ daily, days }: { daily: UsageStatsDaily[]; days: number }) {
  const byDate = new Map(daily.map((d) => [d.date, d.inputTokens + d.outputTokens]));
  const max = Math.max(1, ...[...byDate.values()]);
  const cells: Array<{ date: string; tokens: number }> = [];
  const cursor = new Date();
  cursor.setHours(0, 0, 0, 0);
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(cursor.getTime() - i * 86_400_000);
    const pad = (n: number) => String(n).padStart(2, "0");
    const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    cells.push({ date: key, tokens: byDate.get(key) ?? 0 });
  }
  const level = (tokens: number) => {
    if (tokens === 0) return "bg-active/40";
    const ratio = tokens / max;
    if (ratio > 0.66) return "bg-accent";
    if (ratio > 0.33) return "bg-accent/60";
    return "bg-accent/30";
  };
  return (
    <div className="flex flex-wrap gap-1">
      {cells.map((cell) => (
        <span
          key={cell.date}
          title={`${cell.date} · ${cell.tokens.toLocaleString()} tokens`}
          className={`h-3 w-3 rounded-[3px] ${level(cell.tokens)}`}
        />
      ))}
    </div>
  );
}

/** 横向条形列表：按请求数排序，条宽按占比 */
export function BarList({ rows, emptyLabel }: { rows: UsageStatsSlice[]; emptyLabel: string }) {
  if (rows.length === 0) return <div className="py-2 text-xs text-fg-faint">{emptyLabel}</div>;
  const max = Math.max(1, ...rows.map((r) => r.requests));
  return (
    <div className="flex flex-col gap-2">
      {rows.map((row) => (
        <div key={row.key} className="flex flex-col gap-1">
          <div className="flex items-baseline justify-between gap-2 text-xs">
            <span className="min-w-0 truncate font-code text-[11.5px] text-fg">{row.key}</span>
            <span className="shrink-0 text-[11px] text-fg-faint">
              {row.requests} 次
              {row.inputTokens + row.outputTokens > 0
                ? ` · ${(row.inputTokens + row.outputTokens).toLocaleString()} tokens`
                : ""}
            </span>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-active">
            <span className="block h-full rounded-full bg-accent" style={{ width: `${Math.max(2, (row.requests / max) * 100)}%` }} />
          </div>
        </div>
      ))}
    </div>
  );
}

/** 按日趋势（token 折线，纯 SVG polyline） */
export function Trend({ daily }: { daily: UsageStatsDaily[] }) {
  if (daily.length < 2) return <div className="py-2 text-xs text-fg-faint">数据不足，无法绘制趋势</div>;
  const width = 640;
  const height = 96;
  const values = daily.map((d) => d.inputTokens + d.outputTokens);
  const max = Math.max(1, ...values);
  const points = values
    .map((v, i) => `${(i / (values.length - 1)) * width},${height - (v / max) * (height - 8) - 4}`)
    .join(" ");
  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="h-24 w-full" preserveAspectRatio="none" role="img" aria-label="按日 token 趋势">
      <polyline points={points} fill="none" stroke="currentColor" strokeWidth="2" className="text-accent" />
    </svg>
  );
}
