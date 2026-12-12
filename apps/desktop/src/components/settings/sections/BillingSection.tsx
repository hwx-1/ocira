import React, { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { BillingOverview, CloudSession } from "@myagent/protocol-sdk";
import { cloudOverview, cloudRedeem, loadCloudSession, saveOverviewCache } from "../../../lib/cloud-client";
import { t, useI18n } from "../../../lib/i18n";
import { formatCount } from "../../../lib/workspace-types";
import { useSettings } from "../context";
import { Button, Card, Note, Row, SectionHeader, TextInput } from "../primitives";

function Stat({ value, label }: { value: string; label: string }) {
  return (
    <div className="flex flex-col gap-0.5 rounded-lg border border-line bg-surface px-3 py-2.5">
      <strong className="text-base font-semibold text-fg">{value}</strong>
      <span className="text-[11px] text-fg-faint">{label}</span>
    </div>
  );
}

/** 用量与计费：套餐 / 余额 / 周期用量 / 兑换码（数据来自云网关计费接口） */
export function BillingSection() {
  useI18n();
  const { connected, prefs, onRefreshLocal } = useSettings();
  const [session] = useState<CloudSession | null>(() => loadCloudSession());
  const [cloud, setCloud] = useState<BillingOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [redeemCode, setRedeemCode] = useState("");
  const [redeemBusy, setRedeemBusy] = useState(false);
  const [redeemMsg, setRedeemMsg] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const current = loadCloudSession();
    if (!current) return;
    setLoading(true);
    setError(null);
    try {
      const overview = await cloudOverview(prefs.cloudRelayUrl, current);
      setCloud(overview);
      saveOverviewCache(overview);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [prefs.cloudRelayUrl]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const redeem = async () => {
    if (!session) return;
    setRedeemBusy(true);
    setRedeemMsg(null);
    setError(null);
    try {
      const result = await cloudRedeem(prefs.cloudRelayUrl, session, redeemCode.trim());
      setRedeemMsg(
        result.kind === "plan"
          ? `兑换成功：已开通套餐，余额 ${formatCount(result.balance)} 算力点`
          : `兑换成功：+${formatCount(result.credits)} 算力点，余额 ${formatCount(result.balance)}`
      );
      setRedeemCode("");
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRedeemBusy(false);
    }
  };

  const periodPct = cloud
    ? Math.min(100, Math.round((cloud.usage30d.credits / Math.max(1, cloud.plan.periodCredits)) * 100))
    : 0;
  const nextGrantAt = cloud ? cloud.periodStartedAt + cloud.plan.periodDays * 86400_000 : 0;

  return (
    <div>
      <SectionHeader title={t("billing.title")} desc={t("billing.desc")} />

      <Card
        title={t("billing.plan")}
        right={
          <Button
            onClick={() => {
              onRefreshLocal();
              void refresh();
            }}
            disabled={!connected || loading}
            busy={loading}
          >
            <RefreshCw size={13} />
            {t("common.refresh")}
          </Button>
        }
      >
        {session && cloud ? (
          <>
            <div className="flex flex-wrap items-baseline gap-3">
              <span className="rounded-full bg-accent px-2.5 py-0.5 text-[11px] font-semibold text-accent-contrast">{cloud.plan.name}</span>
              <span className="text-[22px] font-semibold text-fg">
                {formatCount(cloud.balance)}
                <em className="ml-1.5 text-[11.5px] font-normal text-fg-faint">{t("billing.balance")}</em>
              </span>
              {cloud.planExpiresAt !== null && (
                <span className="text-[11.5px] text-fg-faint">
                  {t("billing.expires")} {new Date(cloud.planExpiresAt).toLocaleDateString()}
                </span>
              )}
            </div>
            <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-active">
              <span className="block h-full rounded-full bg-accent" style={{ width: `${periodPct}%` }} />
            </div>
            <div className="mt-2 text-[11.5px] text-fg-faint">
              {t("billing.period")} {formatCount(cloud.usage30d.credits)} / {formatCount(cloud.plan.periodCredits)}（{periodPct}%） ·{" "}
              {t("billing.nextGrant")} {new Date(nextGrantAt).toLocaleDateString()}
            </div>
            <div className="mt-3 grid grid-cols-2 gap-2.5 lg:grid-cols-4">
              <Stat value={formatCount(cloud.usage30d.requests)} label={t("billing.requests")} />
              <Stat value={formatCount(cloud.usage30d.inputTokens)} label={t("billing.inputTokens")} />
              <Stat value={formatCount(cloud.usage30d.outputTokens)} label={t("billing.outputTokens")} />
              <Stat value={formatCount(cloud.usage30d.credits)} label={t("billing.credits")} />
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <TextInput
                className="min-w-0 flex-1 basis-52"
                value={redeemCode}
                placeholder={t("billing.redeemPlaceholder")}
                onChange={(e) => setRedeemCode(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !redeemBusy && redeemCode.trim().length >= 6) void redeem();
                }}
              />
              <Button variant="primary" disabled={redeemBusy || redeemCode.trim().length < 6} busy={redeemBusy} onClick={() => void redeem()}>
                {t("billing.redeemAction")}
              </Button>
            </div>
            {redeemMsg && <Note tone="ok">{redeemMsg}</Note>}
          </>
        ) : session ? (
          <div className="text-[11.5px] text-fg-faint">{loading ? t("common.loading") : t("billing.cloudFailed")}</div>
        ) : (
          <p className="m-0 text-xs text-fg-muted">登录云端账号后显示算力点额度、周期用量与模型费率；兑换码可开通套餐或充值算力点。</p>
        )}
        {error && <Note tone="err">{error}</Note>}
      </Card>

      <Card title={t("billing.modelLimits")}>
        <Row label={t("billing.modelLimits")} desc={t("billing.modelLimitsDesc")} />
      </Card>
    </div>
  );
}
