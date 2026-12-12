import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowUpRight,
  BadgeCheck,
  BarChart3,
  ChevronRight,
  Cloud,
  Cpu,
  ExternalLink,
  Keyboard,
  LogOut,
  Mic,
  Palette,
  RefreshCw,
  Settings2,
  Sparkles
} from "lucide-react";
import type { BillingOverview } from "@myagent/protocol-sdk";
import { cloudOverview } from "../../../lib/cloud-client";
import { t, useI18n } from "../../../lib/i18n";
import { formatCount } from "../../../lib/workspace-types";
import { BarList } from "../charts";
import { useSettings } from "../context";
import { Button, Card, Note, Row, SectionHeader } from "../primitives";

function Metric({ value, label, hint }: { value: string; label: string; hint?: string }) {
  return (
    <div className="min-w-0 px-4 py-3.5 first:pl-0 max-sm:px-3 max-sm:first:pl-3">
      <div className="truncate text-[19px] leading-6 font-semibold tracking-[-0.02em] text-fg tabular-nums">{value}</div>
      <div className="mt-0.5 truncate text-[11.5px] text-fg-faint" title={hint}>{label}</div>
    </div>
  );
}

function QuickLink({
  icon: Icon,
  title,
  desc,
  onClick
}: {
  icon: typeof Palette;
  title: string;
  desc: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="group flex min-w-0 items-center gap-3 rounded-xl border border-line bg-surface px-3.5 py-3 text-left transition-colors hover:border-line-strong hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent"
    >
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-active text-fg-muted">
        <Icon size={15} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[12.5px] font-medium text-fg">{title}</span>
        <span className="mt-0.5 block truncate text-[11px] text-fg-faint">{desc}</span>
      </span>
      <ChevronRight size={14} className="shrink-0 text-fg-faint transition-transform group-hover:translate-x-0.5" />
    </button>
  );
}

/** 个人主页：云账号与套餐、本机使用概况、常用偏好入口、账户设备操作 */
export function AccountSection() {
  useI18n();
  const {
    prefs,
    updatePrefs,
    overview,
    session,
    connected,
    onRefreshLocal,
    onManageModels,
    onLogout,
    onOpenWeb,
    onNavigate
  } = useSettings();
  const [nickname, setNickname] = useState(prefs.nickname);
  const [cloud, setCloud] = useState<BillingOverview | null>(null);
  const [cloudLoading, setCloudLoading] = useState(false);
  const [cloudError, setCloudError] = useState<string | null>(null);

  useEffect(() => setNickname(prefs.nickname), [prefs.nickname]);

  const refreshCloud = useCallback(async () => {
    if (!session) {
      setCloud(null);
      return;
    }
    setCloudLoading(true);
    setCloudError(null);
    try {
      setCloud(await cloudOverview(prefs.cloudRelayUrl, session));
    } catch (err) {
      setCloudError(err instanceof Error ? err.message : String(err));
    } finally {
      setCloudLoading(false);
    }
  }, [prefs.cloudRelayUrl, session]);

  useEffect(() => {
    void refreshCloud();
  }, [refreshCloud]);

  const displayName = prefs.nickname.trim() || session?.user.displayName || session?.user.email || overview?.device.name || "M";
  const avatar = displayName.slice(0, 1).toUpperCase();
  const email = session?.user.email;
  const nicknameDirty = nickname.trim() !== prefs.nickname;
  const usage = overview?.usage30d;
  const totalTokens = usage ? usage.inputTokens + usage.outputTokens : 0;
  const periodPct = cloud
    ? Math.min(100, Math.round((cloud.usage30d.credits / Math.max(1, cloud.plan.periodCredits)) * 100))
    : 0;
  const nextGrantAt = cloud?.periodStartedAt
    ? cloud.periodStartedAt + cloud.plan.periodDays * 86_400_000
    : null;

  const modelRows = useMemo(
    () => (overview?.byModel ?? []).slice(0, 5).map((row) => ({
      key: row.modelId,
      requests: row.requests,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens
    })),
    [overview]
  );

  const saveNickname = () => {
    const next = nickname.trim().slice(0, 24);
    setNickname(next);
    if (next !== prefs.nickname) updatePrefs({ nickname: next });
  };

  const quickLinks = [
    { id: "appearance", icon: Palette, desc: t("account.quick.appearance") },
    { id: "general", icon: Settings2, desc: t("account.quick.general") },
    { id: "personalization", icon: Sparkles, desc: t("account.quick.personalization") },
    { id: "voice", icon: Mic, desc: t("account.quick.voice") },
    { id: "shortcuts", icon: Keyboard, desc: t("account.quick.shortcuts") }
  ] as const;

  return (
    <div>
      <SectionHeader title={t("account.title")} desc={t("account.desc")} />

      {/* 身份与额度：首屏只保留最重要的信息，不再拆成多张重复卡片 */}
      <section className="mb-4 overflow-hidden rounded-2xl border border-line bg-subtle">
        <div className="p-5">
          <div className="flex items-start gap-4">
            <span className="flex h-14 w-14 shrink-0 items-center justify-center rounded-full bg-active text-[22px] font-semibold text-fg-muted">
              {avatar}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="m-0 max-w-full truncate text-[18px] font-semibold tracking-[-0.02em] text-fg">{displayName}</h3>
                {session?.user.emailVerified && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-green-bg px-2 py-0.5 text-[10.5px] font-medium text-green">
                    <BadgeCheck size={11} />
                    {t("account.verified")}
                  </span>
                )}
                {cloud && (
                  <span className="rounded-full bg-accent px-2.5 py-0.5 text-[10.5px] font-semibold text-accent-contrast">
                    {cloud.plan.name}
                  </span>
                )}
              </div>
              <div className="mt-1 truncate text-[12px] text-fg-muted">
                {email ?? t("account.notLoggedIn")}
                {overview ? ` · ${overview.device.name}` : ""}
              </div>
              <div className="mt-3 flex max-w-[420px] items-center gap-2">
                <input
                  value={nickname}
                  maxLength={24}
                  placeholder={t("account.nicknamePlaceholder")}
                  aria-label={t("account.nickname")}
                  onChange={(e) => setNickname(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      saveNickname();
                    }
                  }}
                  onBlur={saveNickname}
                  className="h-8 min-w-0 flex-1 rounded-lg border border-line-strong bg-surface px-2.5 text-xs text-fg outline-none focus:border-amber-border"
                />
                {nicknameDirty && (
                  <Button variant="primary" onClick={saveNickname}>
                    {t("common.save")}
                  </Button>
                )}
              </div>
              <p className="m-0 mt-1.5 text-[11px] text-fg-faint">{t("account.nicknameDesc")}</p>
            </div>
            <Button
              onClick={() => {
                onRefreshLocal();
                void refreshCloud();
              }}
              busy={cloudLoading}
              title={t("common.refresh")}
            >
              <RefreshCw size={13} />
              <span className="max-sm:hidden">{t("common.refresh")}</span>
            </Button>
          </div>

          <div className="mt-5 grid grid-cols-2 divide-line border-t border-line pt-1 max-sm:grid-cols-2 lg:grid-cols-4 lg:divide-x">
            <Metric
              value={cloud ? formatCount(cloud.balance) : "—"}
              label={t("billing.balance")}
              hint={cloud ? t("account.cloudUsage30d", { count: cloud.usage30d.requests }) : undefined}
            />
            <Metric
              value={cloud ? formatCount(cloud.usage30d.requests) : "—"}
              label={t("account.cloudRequests")}
            />
            <Metric value={usage ? formatCount(usage.requests) : "—"} label={t("account.localRequests")} />
            <Metric value={overview ? String(overview.tasks.done30d) : "—"} label={t("account.tasksDone30d")} />
          </div>

          {cloud && (
            <button
              type="button"
              onClick={() => onNavigate("billing")}
              className="mt-2 block w-full rounded-xl border border-line bg-surface/60 px-3.5 py-3 text-left transition-colors hover:border-line-strong hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent"
              title={t("account.openBilling")}
            >
              <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-[11.5px]">
                <span className="text-fg-muted">
                  {t("billing.period")}{" "}
                  <strong className="font-medium text-fg">{formatCount(cloud.usage30d.credits)}</strong>
                  {" / "}
                  {formatCount(cloud.plan.periodCredits)} · {periodPct}%
                </span>
                <span className="text-fg-faint">
                  {cloud.planExpiresAt !== null
                    ? `${t("billing.expires")} ${new Date(cloud.planExpiresAt).toLocaleDateString()}`
                    : nextGrantAt
                      ? `${t("billing.nextGrant")} ${new Date(nextGrantAt).toLocaleDateString()}`
                      : t("account.freePlan")}
                  <ChevronRight size={12} className="shrink-0" />
                </span>
              </div>
              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-active">
                <span className="block h-full rounded-full bg-accent transition-[width]" style={{ width: `${periodPct}%` }} />
              </div>
            </button>
          )}
          {cloudError && (
            <div className="mt-2">
              <Note tone="err">{cloudError}</Note>
            </div>
          )}
        </div>
      </section>

      {/* 常用设置：从个人主页可以一步到达，不必先理解完整分组 */}
      <div className="mb-4">
        <div className="mb-2 flex items-center justify-between">
          <h3 className="m-0 text-[13px] font-semibold text-fg">{t("account.quickSettings")}</h3>
          <button
            type="button"
            onClick={() => onNavigate("general")}
            className="flex items-center gap-0.5 text-[11.5px] text-fg-faint hover:text-fg"
          >
            {t("account.allSettings")}
            <ArrowUpRight size={12} />
          </button>
        </div>
        <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
          {quickLinks.map((item) => {
            const label = t(`settings.section.${item.id}`);
            return (
              <QuickLink
                key={item.id}
                icon={item.icon}
                title={label}
                desc={item.desc}
                onClick={() => onNavigate(item.id)}
              />
            );
          })}
          <QuickLink
            icon={Cpu}
            title={t("nav.models")}
            desc={t("account.quick.models")}
            onClick={onManageModels}
          />
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-5">
        <Card
          title={t("account.localActivity")}
          right={
            <button
              type="button"
              onClick={() => onNavigate("usage")}
              className="flex items-center gap-1 text-[11.5px] text-fg-faint hover:text-fg"
            >
              <BarChart3 size={12} />
              {t("account.viewUsage")}
            </button>
          }
          className="mb-0 xl:col-span-3"
        >
          {overview ? (
            <>
              <div className="mb-3 grid grid-cols-3 gap-2">
                <div className="rounded-lg border border-line bg-surface px-3 py-2.5">
                  <div className="text-[15px] font-semibold text-fg tabular-nums">{formatCount(totalTokens)}</div>
                  <div className="mt-0.5 text-[10.5px] text-fg-faint">{t("account.localTokens30d")}</div>
                </div>
                <div className="rounded-lg border border-line bg-surface px-3 py-2.5">
                  <div className="text-[15px] font-semibold text-fg tabular-nums">
                    {Math.round((usage?.successRate ?? 0) * 100)}%
                  </div>
                  <div className="mt-0.5 text-[10.5px] text-fg-faint">{t("usage.successRate")}</div>
                </div>
                <div className="rounded-lg border border-line bg-surface px-3 py-2.5">
                  <div className="text-[15px] font-semibold text-fg tabular-nums">{overview.tasks.active}</div>
                  <div className="mt-0.5 text-[10.5px] text-fg-faint">{t("account.activeTasks")}</div>
                </div>
              </div>
              <div className="mb-1.5 text-[11.5px] text-fg-faint">{t("profile.topModels")}</div>
              <BarList rows={modelRows} emptyLabel={t("common.empty")} />
            </>
          ) : (
            <div className="py-3 text-xs text-fg-faint">
              {connected ? t("common.empty") : t("nav.engineOffline")}
            </div>
          )}
        </Card>

        <Card title={t("account.cloudAndDevice")} className="mb-0 xl:col-span-2">
          <Row label={t("account.cloud")} desc={email ?? t("account.notLoggedIn")}>
            <Cloud size={15} className="text-fg-muted" />
          </Row>
          <Row
            label={t("account.engine")}
            desc={overview ? `v${overview.device.version} · ${overview.device.platform}` : t("nav.engineOffline")}
          >
            <span className={`h-2 w-2 rounded-full ${connected ? "bg-green" : "bg-red"}`} />
          </Row>
          <Row label={t("account.openWeb")} desc={t("account.openWebDesc")}>
            <Button onClick={onOpenWeb}>
              <ExternalLink size={13} />
              <span className="max-sm:hidden">{t("common.open")}</span>
            </Button>
          </Row>
          <Row label={t("account.logout")} desc={t("account.logoutDesc")}>
            <Button variant="danger" onClick={onLogout}>
              <LogOut size={13} />
              {t("account.logout")}
            </Button>
          </Row>
        </Card>
      </div>
    </div>
  );
}
