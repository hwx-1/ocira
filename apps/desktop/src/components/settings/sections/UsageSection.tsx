import React, { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { UsageStats } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../../lib/daemon-rpc";
import { t, useI18n } from "../../../lib/i18n";
import { BarList, StatTile, Trend } from "../charts";
import { useSettings } from "../context";
import { Button, Card, Note, Row, SectionHeader, Segmented } from "../primitives";

/** 用量分析：按日趋势 + 按模型 / 按入口 / 按工具拆分（7 天 / 30 天） */
export function UsageSection() {
  useI18n();
  const { connected } = useSettings();
  const [days, setDays] = useState<"7" | "30">("30");
  const [stats, setStats] = useState<UsageStats | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!connected) return;
    setLoading(true);
    setError(null);
    try {
      setStats(await daemonRpc.request<UsageStats>("usage.stats", { days: Number(days) }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [connected, days]);

  useEffect(() => {
    void load();
  }, [load]);

  const totals = stats?.totals;

  return (
    <div>
      <SectionHeader title={t("usage.title")} desc={t("usage.desc")} />

      <Card
        title={t("usage.range")}
        right={
          <Button onClick={() => void load()} disabled={!connected} busy={loading}>
            <RefreshCw size={13} />
            {t("common.refresh")}
          </Button>
        }
      >
        <Row label={t("usage.range")}>
          <Segmented
            value={days}
            options={[
              ["7", t("usage.last7")],
              ["30", t("usage.last30")]
            ]}
            onChange={setDays}
          />
        </Row>
        {stats ? (
          <>
            <div className="mt-3 grid grid-cols-2 gap-2.5 lg:grid-cols-4">
              <StatTile value={String(totals!.requests)} label={t("billing.requests")} />
              <StatTile value={totals!.inputTokens.toLocaleString()} label={t("billing.inputTokens")} />
              <StatTile value={totals!.outputTokens.toLocaleString()} label={t("billing.outputTokens")} />
              <StatTile value={`${Math.round(totals!.successRate * 100)}%`} label={t("usage.successRate")} />
            </div>
            <div className="mt-4">
              <div className="mb-1 text-[11.5px] text-fg-faint">{t("usage.trend")}</div>
              <Trend daily={stats.daily} />
            </div>
          </>
        ) : (
          <div className="mt-2 text-xs text-fg-faint">{loading ? t("common.loading") : t("common.empty")}</div>
        )}
        {error && <Note tone="err">{error}</Note>}
      </Card>

      {stats && (
        <>
          <Card title={t("usage.byModel")}>
            <BarList rows={stats.byModel} emptyLabel={t("common.empty")} />
          </Card>
          <Card title={t("usage.bySource")}>
            <BarList rows={stats.bySource} emptyLabel={t("common.empty")} />
          </Card>
          <Card title={t("usage.tools")}>
            <BarList rows={stats.tools} emptyLabel={t("common.empty")} />
          </Card>
        </>
      )}
    </div>
  );
}
