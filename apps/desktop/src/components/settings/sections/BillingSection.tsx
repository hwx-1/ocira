import React, { useLayoutEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { DesktopCloudAccount } from "@myagent/protocol-sdk";
import { cloudRedeem, cloudRequiresEngine } from "../../../lib/cloud-client";
import { t, useI18n } from "../../../lib/i18n";
import { formatCount } from "../../../lib/workspace-types";
import { useSettings } from "../context";
import { Button, Card, Note, SectionDescription, TextInput } from "../primitives";
import { BalanceBar, StatTile } from "../charts";
import { errorText, nextGrantAt, useCloudOverview } from "./account-data";

function Redeem({ base, session, refresh }: { base: string; session: DesktopCloudAccount; refresh: () => Promise<void> }) {
  const { lang } = useI18n();
  const en = lang === "en";
  const [code, setCode] = useState("");
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState<{ error: boolean; text: string } | null>(null);
  const current = useRef(false);
  const locked = useRef(false);
  useLayoutEffect(() => {
    current.current = true;
    return () => { current.current = false; };
  }, []);
  const send = async () => {
    if (locked.current || code.trim().length < 6) return;
    locked.current = true;
    setPending(true);
    setFeedback(null);
    try {
      const result = await cloudRedeem(base, session, code.trim());
      if (!current.current) return;
      setCode("");
      setFeedback({
        error: false,
        text: en
          ? `${result.kind === "plan" ? "Plan redeemed." : "Credits redeemed."} Balance: ${formatCount(result.balance)}`
          : `${result.kind === "plan" ? "套餐兑换成功。" : "算力点兑换成功。"}余额：${formatCount(result.balance)}`
      });
      await refresh();
    } catch (error) {
      if (current.current) setFeedback({ error: true, text: errorText(error) });
    } finally {
      locked.current = false;
      if (current.current) setPending(false);
    }
  };
  return (
    <Card title={en ? "Redeem a code" : "兑换码"}>
      <p className="m-0 mb-3 text-[13px] text-fg-muted">{en ? "Redeem a code to activate a plan or add credits." : "使用兑换码开通套餐或充值算力点。"}</p>
      <div className="flex flex-wrap gap-2">
        <TextInput className="min-w-0 flex-1 basis-52" value={code} disabled={pending} maxLength={256}
          autoComplete="off" spellCheck={false} aria-label={t("billing.redeemPlaceholder")}
          placeholder={t("billing.redeemPlaceholder")} onChange={(event) => setCode(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); } }} />
        <Button variant="primary" disabled={code.trim().length < 6} busy={pending} onClick={() => void send()}>
          {t("billing.redeemAction")}
        </Button>
      </div>
      {feedback && <div role={feedback.error ? "alert" : "status"}>
        <Note tone={feedback.error ? "err" : "ok"}>{feedback.text}</Note>
      </div>}
    </Card>
  );
}

export function BillingSection() {
  const { lang } = useI18n();
  const en = lang === "en";
  const { connected, prefs, session, onNavigate } = useSettings();
  const base = prefs.cloudRelayUrl;
  const { data: cloud, loading, error, refresh } = useCloudOverview(base, session, connected);
  const ready = Boolean(session && (connected || !cloudRequiresEngine));
  const nextGrant = cloud ? nextGrantAt(cloud) : null;
  return (
    <div>
      <SectionDescription desc={en ? "Cloud plan, credit balance and the last 30 days of cloud usage." : "云账号套餐、算力点余额和最近 30 天的云端用量。"} />
      <Card title={t("billing.plan")} right={
        <Button onClick={() => void refresh()} disabled={!ready} busy={loading}>
          <RefreshCw size={13} />{t("common.refresh")}
        </Button>
      }>
        {!session ? <Note>{en ? "Sign in to see your cloud balance and redeem a code." : "登录云账号后可查看余额和兑换算力点。"}</Note>
          : !ready ? <Note tone="warn">{en ? "Signed in, but the local engine is offline. Cloud balance is unavailable." : "云账号已登录，但本机引擎未连接，暂时无法读取余额。"}</Note>
          : !cloud && loading ? <div role="status" className="text-xs text-fg-muted">{t("common.loading")}</div>
          : null}
        {error && <div role="alert"><Note tone="err">{error}</Note></div>}
        {cloud && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <strong className="text-lg font-semibold">{cloud.plan.name}</strong>
              {cloud.planExpiresAt !== null && <span className="text-[13px] text-fg-muted">
                {t("billing.expires")} {new Date(cloud.planExpiresAt).toLocaleDateString()}
              </span>}
            </div>
            <div className="my-4 flex flex-wrap items-baseline gap-3">
              <strong className="text-[32px] font-semibold">{formatCount(cloud.balance)}</strong>
              <span className="text-[13px] text-fg-muted">{t("billing.balance")}</span>
            </div>
            <BalanceBar balance={cloud.balance} allowance={cloud.plan.periodCredits} />
            <div className="mt-4 flex flex-wrap justify-between gap-2 text-[13px]">
              <span>{en ? `Credits every ${cloud.plan.periodDays} days` : `每 ${cloud.plan.periodDays} 天发放`} {formatCount(cloud.plan.periodCredits)}</span>
              {nextGrant !== null && <span className="text-fg-muted">{t("billing.nextGrant")} {new Date(nextGrant).toLocaleDateString()}</span>}
            </div>
          </>
        )}
      </Card>
      {cloud && <Card title={en ? "Cloud usage · Last 30 days" : "云端用量 · 最近 30 天"} right={
        <button type="button" className="settings-link" onClick={() => onNavigate("usage")}>{t("usage.title")}</button>
      }>
        <div className="settings-stats">
          <StatTile value={formatCount(cloud.usage30d.requests)} label={t("billing.requests")} />
          <StatTile value={formatCount(cloud.usage30d.inputTokens)} label={t("billing.inputTokens")} />
          <StatTile value={formatCount(cloud.usage30d.outputTokens)} label={t("billing.outputTokens")} />
          <StatTile value={formatCount(cloud.usage30d.credits)} label={t("billing.credits")} />
        </div>
      </Card>}
      {ready && session && <Redeem key={JSON.stringify([base, session.user.id, session.user.createdAt])} base={base} session={session} refresh={refresh} />}
    </div>
  );
}
