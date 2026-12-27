import { ReplyTimingSummary } from "./ReplyTimingSummary";
import React, { useState } from "react";
import { RefreshCw } from "lucide-react";
import { useLocalUsage } from "./account-data";
import { t, useI18n } from "../../../lib/i18n";
import { Trend, UsageTable } from "../charts";
import { SettingsTab, SettingsTabs } from "../SettingsTabs";
import { useSettings } from "../context";
import { Button, Card, Note, SectionDescription, Segmented } from "../primitives";

/** 用量分析：按日趋势 + 按模型 / 按入口 / 按工具拆分（7 天 / 30 天） */
export function UsageSection() {
  const { lang } = useI18n();
  const en = lang === "en";
  const { connected } = useSettings();
  const [days, setDays] = useState<"7" | "30">("30");
  const { data: stats, loading, error, refresh: load } = useLocalUsage(connected, Number(days));

  const totals = stats?.totals;

  return (
    <div>
      <SectionDescription desc={en ? "Model requests recorded by this device. Cloud charges are shown separately under Billing." : "本机记录的模型调用。云端计费请单独查看「用量与计费」。"} />

      <Card
        title={t("usage.trend")}
        right={<div className="flex flex-wrap items-center gap-2">
          <Segmented label={t("usage.range")} value={days}
            options={[["7", t("usage.last7")], ["30", t("usage.last30")]]}
            onChange={setDays} />
          <Button onClick={() => void load()} disabled={!connected} busy={loading} ariaLabel={t("common.refresh")}>
            <RefreshCw size={15} />
          </Button>
        </div>}
      >
        {stats && totals?.requests ? (
          <>
            <div className="settings-trend-head">
              <strong>{(totals.inputTokens + totals.outputTokens).toLocaleString()}</strong>
              <span>{t("billing.inputTokens")} {totals.inputTokens.toLocaleString()}</span>
              <span>{t("billing.outputTokens")} {totals.outputTokens.toLocaleString()}</span>
            </div>
            <Trend daily={stats.daily} />
            <div className="mt-3 flex flex-wrap justify-between gap-2 text-xs text-fg-muted">
              <span>{t("profile.requests")} {totals.requests.toLocaleString()}</span>
              <span>{t("usage.successRate")} {Math.round(totals.successRate * 100)}%</span>
            </div>
          </>
        ) : (
          <div className="mt-2 text-xs text-fg-faint">{!connected ? t("nav.engineOffline") : loading ? t("common.loading") : !error ? t("common.empty") : null}</div>
        )}
        {error && <div role="alert"><Note tone="err">{error}</Note></div>}
      </Card>

      {Boolean(stats?.totals.requests) && stats && (
        <SettingsTabs label={t("usage.title")}>
          {(["byModel", "bySource", "tools"] as const).map(key =>
            <SettingsTab key={key} value={key} label={t(`usage.${key}`)}>
              <UsageTable rows={stats[key]} label={t(`usage.${key}`)}
                totalRequests={key === "tools" ? undefined : stats.totals.requests} />
            </SettingsTab>
          )}
        </SettingsTabs>
      )}
      <ReplyTimingSummary />
    </div>
  );
}
