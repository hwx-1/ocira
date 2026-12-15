import React from "react";
import { RefreshCw } from "lucide-react";
import { useLocalUsage } from "./account-data";
import { t, useI18n } from "../../../lib/i18n";
import { BarList, Heatmap, StatTile } from "../charts";
import { useSettings } from "../context";
import { Button, Card, Note, SectionHeader } from "../primitives";

function formatDuration(ms: number, en: boolean): string {
  if (ms <= 0) return "—";
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} ${en ? "min" : "分钟"}`;
  return `${(minutes / 60).toFixed(1)} ${en ? "h" : "小时"}`;
}

/** 简介：累计用量、连续使用天数、按日热力图、最常用模型与工具 */
export function ProfileSection() {
  const { lang } = useI18n();
  const en = lang === "en";
  const { connected } = useSettings();
  const { data: stats, loading, error, refresh: load } = useLocalUsage(connected, 90);

  const totals = stats?.totals;

  return (
    <div>
      <SectionHeader title={t("profile.title")} desc={en ? "The last 90 days of activity recorded by this device. This is not a cloud account profile." : "本机最近 90 天内记录的活动，不含其他设备的云账号记录。"} />

      <Card
        title={t("profile.overview")}
        right={
          <Button onClick={() => void load()} disabled={!connected} busy={loading}>
            <RefreshCw size={13} />
            {t("common.refresh")}
          </Button>
        }
      >
        {stats && totals?.requests ? (
          <>
            <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
              <StatTile value={(totals.inputTokens + totals.outputTokens).toLocaleString()} label={t("profile.totalTokens")} />
              <StatTile value={String(totals.requests)} label={t("profile.requests")} />
              <StatTile value={String(stats.streakDays)} label={t("profile.streak")} />
              <StatTile value={formatDuration(stats.longestSessionMs, en)} label={t("profile.longestSession")} />
            </div>
            <div className="mt-3">
              <div className="mb-2 text-[11.5px] text-fg-faint">
                {t("profile.heatmap")} · {t("profile.activeDays", { days: stats.activeDays })}
              </div>
              <Heatmap daily={stats.daily} days={90} />
            </div>
          </>
        ) : (
          <div className="text-xs text-fg-faint">{!connected ? t("nav.engineOffline") : loading ? t("common.loading") : !error ? t("common.empty") : null}</div>
        )}
        {error && <div role="alert"><Note tone="err">{error}</Note></div>}
      </Card>

      {Boolean(stats?.totals.requests) && stats && (
        <>
          <Card title={t("profile.topModels")}>
            <BarList rows={stats.byModel} emptyLabel={t("common.empty")} />
          </Card>
          <Card title={t("profile.topTools")}>
            <BarList rows={stats.tools} emptyLabel={t("common.empty")} />
          </Card>
        </>
      )}
    </div>
  );
}
