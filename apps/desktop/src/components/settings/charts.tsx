import React from "react";
import type { UsageStatsDaily, UsageStatsSlice } from "@myagent/protocol-sdk";
import { t, useI18n } from "../../lib/i18n";

export function StatTile({ value, label, hint }: { value: string; label: string; hint?: string }) {
  return (
    <div className="settings-stat">
      <span title={hint}>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

/** Balance may include top-ups. Period credits are a reference, not a hard cap. */
export function BalanceBar({ balance, allowance }: { balance: number; allowance: number }) {
  if (allowance <= 0 || balance < 0 || balance > allowance) return null;
  return (
    <div className="settings-balance" role="meter" aria-label={t("billing.balance")}
      aria-valuemin={0} aria-valuemax={allowance} aria-valuenow={balance}>
      <span style={{ width: `${100 * balance / allowance}%` }} />
    </div>
  );
}

export function Heatmap({ daily, days }: { daily: UsageStatsDaily[]; days: number }) {
  const { lang } = useI18n();
  const byDate = new Map(daily.map(d => [d.date, d.inputTokens + d.outputTokens]));
  const max = Math.max(1, ...byDate.values());
  const start = new Date();
  start.setDate(start.getDate() - days + 1);
  const offset = (start.getDay() + 6) % 7;
  const cells = Array.from({ length: days }, (_, index) => {
    const date = new Date(start);
    date.setDate(start.getDate() + index);
    const key = [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
    return { key, date, tokens: byDate.get(key) ?? 0 };
  });
  const month = new Intl.DateTimeFormat(lang === "zh" ? "zh-CN" : "en", { month: "short" });
  return (
    <div className="settings-heatmap">
      {(lang === "zh" ? ["周一", "周三", "周五", "周日"] : ["Mon", "Wed", "Fri", "Sun"]).map((label, i) =>
        <small key={label} style={{ gridRow: 2 * i + 1, gridColumn: 1 }}>{label}</small>)}
      {cells.map(({ key, tokens, date }, i) => {
        const column = 2 + Math.floor((offset + i) / 7);
        const row = (offset + i) % 7 + 1;
        const label = `${key} · ${tokens.toLocaleString()} tokens`;
        return <React.Fragment key={key}>
          <span role="img" aria-label={label} title={label} style={{
            gridRow: row, gridColumn: column,
            background: tokens ? `color-mix(in srgb, var(--settings-action) ${Math.ceil(tokens / max * 4) * 25}%, var(--settings-subtle))` : undefined
          }} />
          {date.getDate() === 1 && <small style={{ gridRow: 8, gridColumn: column }}>{month.format(date)}</small>}
        </React.Fragment>;
      })}
    </div>
  );
}

export function BarList({ rows, emptyLabel }: { rows: UsageStatsSlice[]; emptyLabel: string }) {
  const { lang } = useI18n();
  if (!rows.length) return <div className="py-2 text-xs text-fg-muted">{emptyLabel}</div>;
  const max = Math.max(1, ...rows.map(r => r.requests));
  return (
    <div className="flex flex-col gap-4">
      {rows.map(row => (
        <div key={row.key}>
          <div className="mb-2 flex flex-wrap items-baseline justify-between gap-1 text-[13px]">
            <span className="font-medium">{row.key}</span>
            <span className="text-xs text-fg-muted">
              {row.requests.toLocaleString()}{lang === "zh" ? " 次" : ""}
              {row.inputTokens + row.outputTokens > 0 ? ` · ${(row.inputTokens + row.outputTokens).toLocaleString()} tokens` : ""}
            </span>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-subtle">
            <span className="block h-full rounded-full bg-accent" style={{ width: `${row.requests / max * 100}%` }} />
          </div>
        </div>
      ))}
    </div>
  );
}

export function Trend({ daily }: { daily: UsageStatsDaily[] }) {
  if (!daily.length) return <span className="text-fg-muted">{t("common.empty")}</span>;
  const max = Math.max(...daily.map(d => d.inputTokens + d.outputTokens), 1);
  const step = Math.ceil(daily.length / 7);
  return (
    <div className="settings-trend" role="group" aria-label={t("usage.trend")}>
      {daily.map(({ date, inputTokens, outputTokens }) => {
        const label = `${date} · ${t("billing.inputTokens")} ${inputTokens.toLocaleString()} · ${t("billing.outputTokens")} ${outputTokens.toLocaleString()}`;
        return <div key={date} role="img" aria-label={label} title={label}>
          <span style={{ height: `${outputTokens / max * 100}%` }} />
          <span style={{ height: `${inputTokens / max * 100}%` }} />
        </div>;
      })}
      <div className="settings-trend-axis" aria-hidden>
        {daily.map(({ date }, i) => i % step === 0 && (
          <small key={date} style={{ left: `${(i + 0.5) / daily.length * 100}%` }}>{date.slice(5).replace("-", "/")}</small>
        ))}
      </div>
    </div>
  );
}

export function UsageTable({ rows, label, totalRequests }: {
  rows: UsageStatsSlice[];
  label: string;
  /** The daemon caps the ranking at 12 rows. Tool calls have no request denominator. */
  totalRequests?: number;
}) {
  const { lang } = useI18n();
  const tools = totalRequests === undefined;
  if (!rows.length) return <span className="text-fg-muted">{t("common.empty")}</span>;
  return (
    <div className="settings-table-wrap" role="region" aria-label={label} tabIndex={0}>
      <table className="settings-table" aria-label={label}>
        <thead><tr>
          <th>{label}</th><th>{tools ? (lang === "zh" ? "调用次数" : "Calls") : t("profile.requests")}</th>
          {!tools && <><th>{t("billing.inputTokens")}</th><th>{t("billing.outputTokens")}</th><th>{t("usage.share")}</th></>}
        </tr></thead>
        <tbody>{rows.map(row => <tr key={row.key}>
          <th scope="row">{row.key}</th><td>{row.requests.toLocaleString()}</td>
          {!tools && <>
            <td>{row.inputTokens.toLocaleString()}</td><td>{row.outputTokens.toLocaleString()}</td>
            <td>{totalRequests ? `${Math.round(row.requests / totalRequests * 100)}%` : "—"}</td>
          </>}
        </tr>)}</tbody>
      </table>
    </div>
  );
}
