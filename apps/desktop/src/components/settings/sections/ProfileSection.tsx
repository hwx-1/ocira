import React, { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { UsageStats } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../../lib/daemon-rpc";
import { t, useI18n } from "../../../lib/i18n";
import { BarList, Heatmap, StatTile } from "../charts";
import { useSettings } from "../context";
import { Button, Card, Note, SectionHeader } from "../primitives";

function formatDuration(ms: number): string {
  if (ms <= 0) return "—";
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} 分钟`;
  return `${(minutes / 60).toFixed(1)} 小时`;
}

/** 简介：累计用量、连续使用天数、按日热力图、最常用模型与工具 */
export function ProfileSection() {
  useI18n();
  const { connected } = useSettings();
  const [stats, setStats] = useState<UsageStats | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!connected) return;
    setLoading(true);
    setError(null);
    try {
      setStats(await daemonRpc.request<UsageStats>("usage.stats", { days: 90 }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [connected]);

  useEffect(() => {
    void load();
  }, [load]);

  const totals = stats?.totals;

  return (
    <div>
      <SectionHeader title={t("profile.title")} desc={t("profile.desc")} />

      <Card
        title={t("profile.overview")}
        right={
          <Button onClick={() => void load()} disabled={!connected} busy={loading}>
            <RefreshCw size={13} />
            {t("common.refresh")}
          </Button>
        }
      >
        {stats ? (
          <>
            <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
              <StatTile value={(totals!.inputTokens + totals!.outputTokens).toLocaleString()} label={t("profile.totalTokens")} />
              <StatTile value={String(totals!.requests)} label={t("profile.requests")} />
              <StatTile value={String(stats.streakDays)} label={t("profile.streak")} />
              <StatTile value={formatDuration(stats.longestSessionMs)} label={t("profile.longestSession")} />
            </div>
            <div className="mt-3">
              <div className="mb-2 text-[11.5px] text-fg-faint">
                {t("profile.heatmap")} · {t("profile.activeDays", { days: stats.activeDays })}
              </div>
              <Heatmap daily={stats.daily} days={90} />
            </div>
          </>
        ) : (
          <div className="text-xs text-fg-faint">{loading ? t("common.loading") : t("common.empty")}</div>
        )}
        {error && <Note tone="err">{error}</Note>}
      </Card>

      {stats && (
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
