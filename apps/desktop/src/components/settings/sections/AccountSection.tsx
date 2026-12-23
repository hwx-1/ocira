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
  Mic,
  Palette,
  RefreshCw,
  Settings2,
  Sparkles
} from "lucide-react";
import { formatCloudPhone } from "@myagent/protocol-sdk";
import { cloudRequiresEngine } from "../../../lib/cloud-client";
import { daemonRpc } from "../../../lib/daemon-rpc";
import { t, useI18n } from "../../../lib/i18n";
import { formatCount, type AccountOverview } from "../../../lib/workspace-types";
import { BarList } from "../charts";
import { useSettings } from "../context";
import { Button, Card, DangerConfirm, Note, Row, SectionHeader } from "../primitives";
import { useCloudOverview, useScopedSettingsData } from "./account-data";

function Metric({ value, label, hint }: { value: string; label: string; hint?: string }) {
  return (
    <div className="min-w-0 py-2">
      <div className="truncate text-[20px] leading-6 font-semibold tracking-[-0.02em] text-fg tabular-nums">{value}</div>
      <div className="mt-1 truncate text-[11.5px] text-fg-faint" title={hint}>{label}</div>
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
      className="group flex min-w-0 items-center gap-3 rounded-lg px-2 py-2.5 text-left transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent"
    >
      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-subtle text-fg-muted group-hover:text-fg">
        <Icon size={15} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-medium text-fg">{title}</span>
        <span className="mt-0.5 block truncate text-[11.5px] text-fg-faint">{desc}</span>
      </span>
      <ChevronRight size={14} className="shrink-0 text-fg-faint transition-transform group-hover:translate-x-0.5" />
    </button>
  );
}

/** 个人主页（去卡片极简布局，对齐图三） */
export function AccountSection() {
  const { lang } = useI18n();
  const en = lang === "en";
  const {
    prefs,
    updatePrefs,
    session,
    connected,
    onManageModels,
    onLogout,
    onOpenWeb,
    onNavigate
  } = useSettings();
  const [nickname, setNickname] = useState(prefs.nickname);
  const { data: cloud, loading: cloudLoading, error: cloudError, refresh: refreshCloud } =
    useCloudOverview(prefs.cloudRelayUrl, session, connected);
  const loadLocal = useCallback(() => daemonRpc.request<AccountOverview>("account.overview"), []);
  const { data: overview, loading: localLoading, error: localError, refresh: refreshLocal } =
    useScopedSettingsData(connected ? "account-overview" : null, loadLocal);

  useEffect(() => setNickname(prefs.nickname), [prefs.nickname]);

  const contact = session?.user.email || (session?.user.phone ? formatCloudPhone(session.user.phone) : undefined);
  const displayName = prefs.nickname.trim() || session?.user.displayName || contact || overview?.device.name || "M";
  const avatar = displayName.slice(0, 1).toUpperCase();
  const isVerified = Boolean(session?.user.emailVerified || session?.user.phoneVerified);
  const nicknameDirty = nickname.trim() !== prefs.nickname;
  const usage = overview?.usage30d;
  const totalTokens = usage ? usage.inputTokens + usage.outputTokens : 0;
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

      {/* 账户与额度：无外框，平铺展示 */}
      <section className="mb-8">
        <div className="flex items-center gap-4 pb-5">
          <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-accent text-[19px] font-semibold text-accent-contrast">
            {avatar}
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="m-0 max-w-full truncate text-[17px] font-semibold tracking-[-0.02em] text-fg">{displayName}</h3>
              {isVerified && (
                <span className="inline-flex items-center gap-1 rounded-full bg-green-bg px-2 py-0.5 text-[10.5px] font-medium text-green">
                  <BadgeCheck size={11} />
                  {t("account.verified")}
                </span>
              )}
              {cloud && (
                <span className="rounded-full bg-active px-2.5 py-0.5 text-[10.5px] font-medium text-fg">
                  {cloud.plan.name}
                </span>
              )}
            </div>
            <div className="mt-0.5 truncate text-[12px] text-fg-muted">
              {contact ?? t("account.notLoggedIn")}
              {overview ? ` · ${overview.device.name}` : ""}
            </div>
          </div>
          <Button
            onClick={() => {
              void refreshLocal();
              void refreshCloud();
            }}
            busy={cloudLoading || localLoading}
            disabled={!connected && (!session || cloudRequiresEngine)}
            title={t("common.refresh")}
          >
            <RefreshCw size={13} />
            <span className="max-sm:hidden">{t("common.refresh")}</span>
          </Button>
        </div>

        {/* 昵称行 */}
        <div className="border-t border-line">
          <Row label={t("account.nickname")}>
            <div className="flex w-60 max-w-full items-center gap-2">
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
                className="oc-field h-8 min-w-0 flex-1 px-2.5 text-xs"
              />
              {nicknameDirty && (
                <Button variant="primary" onClick={saveNickname}>
                  {t("common.save")}
                </Button>
              )}
            </div>
          </Row>
        </div>

        {/* 关键指标：纯排版平铺，无框线无竖线 */}
        <div className="grid grid-cols-2 gap-x-6 gap-y-2 border-t border-line py-3.5 sm:grid-cols-4">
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
            className="block w-full rounded-lg px-2 py-2.5 text-left transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent"
            title={t("account.openBilling")}
          >
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-[12px]">
              <span className="text-fg-muted">
                {en ? "Credits used in the last 30 days" : "最近 30 天消耗算力点"}{" · "}
                <strong className="font-medium text-fg">{formatCount(cloud.usage30d.credits)}</strong>
              </span>
              <span className="inline-flex items-center gap-0.5 text-fg-faint">
                {cloud.planExpiresAt !== null
                  ? `${t("billing.expires")} ${new Date(cloud.planExpiresAt).toLocaleDateString()}`
                  : t("account.openBilling")}
                <ChevronRight size={12} className="shrink-0" />
              </span>
            </div>
          </button>
        )}
        {cloudLoading && !cloud && <p role="status" className="mt-2 text-xs text-fg-muted">{t("common.loading")}</p>}
        {session && cloudRequiresEngine && !connected && <Note tone="warn">{en ? "Signed in, but the local engine is offline. Cloud balance is unavailable." : "云账号已登录，但本机引擎未连接，暂时无法读取余额。"}</Note>}
        {cloudError && (
          <div className="mt-2">
            <div role="alert"><Note tone="err">{cloudError}</Note></div>
          </div>
        )}
      </section>

      {/* 常用设置：无卡片边框的简洁两列列表 */}
      <Card
        title={t("account.quickSettings")}
        right={
          <button
            type="button"
            onClick={() => onNavigate("general")}
            className="flex items-center gap-0.5 text-[12px] text-fg-faint hover:text-fg"
          >
            {t("account.allSettings")}
            <ArrowUpRight size={12} />
          </button>
        }
      >
        <div className="mt-1 grid grid-cols-1 gap-x-3 gap-y-0.5 sm:grid-cols-2">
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
      </Card>

      {/* 使用概览：扁平呈现 */}
      <Card
        title={t("account.localActivity")}
        right={
          <button
            type="button"
            onClick={() => onNavigate("usage")}
            className="flex items-center gap-1 text-[12px] text-fg-faint hover:text-fg"
          >
            <BarChart3 size={12} />
            {t("account.viewUsage")}
          </button>
        }
      >
        {overview ? (
          <>
            <div className="mb-4 grid grid-cols-3 gap-4 py-2">
              <div>
                <div className="text-[17px] font-semibold text-fg tabular-nums">{formatCount(totalTokens)}</div>
                <div className="mt-0.5 text-[11.5px] text-fg-faint">{t("account.localTokens30d")}</div>
              </div>
              <div>
                <div className="text-[17px] font-semibold text-fg tabular-nums">
                  {usage?.requests ? `${Math.round(usage.successRate * 100)}%` : "—"}
                </div>
                <div className="mt-0.5 text-[11.5px] text-fg-faint">{t("usage.successRate")}</div>
              </div>
              <div>
                <div className="text-[17px] font-semibold text-fg tabular-nums">{overview.tasks.active}</div>
                <div className="mt-0.5 text-[11.5px] text-fg-faint">{t("account.activeTasks")}</div>
              </div>
            </div>
            <div className="mb-2 text-[12px] text-fg-faint">{t("profile.topModels")}</div>
            <BarList rows={modelRows} emptyLabel={t("common.empty")} />
          </>
        ) : (
          <div className="py-3 text-xs text-fg-faint">
            {!connected ? t("nav.engineOffline") : localLoading ? t("common.loading") : localError ? <span role="alert">{localError}</span> : t("common.empty")}
          </div>
        )}
      </Card>

      {/* 账号与设备：与图三底部完全对齐的纯行样式 */}
      <Card title={t("account.cloudAndDevice")}>
        <Row label={t("account.cloud")} desc={contact ?? t("account.notLoggedIn")}>
          <Cloud size={15} className="text-fg-muted" />
        </Row>
        <Row
          label={t("account.engine")}
          desc={overview ? `v${overview.device.version} · ${overview.device.platform}` : undefined}
        >
          <span className={`text-xs ${connected ? "text-green" : "text-fg-muted"}`}>
            {connected ? (en ? "Connected" : "已连接") : t("nav.engineOffline")}
          </span>
        </Row>
        <Row label={t("account.openWeb")} desc={t("account.openWebDesc")}>
          <Button onClick={onOpenWeb}>
            <ExternalLink size={13} />
            <span>{t("common.open")}</span>
          </Button>
        </Row>
        {session && <Row label={t("account.logout")} desc={t("account.logoutDesc")}>
          <DangerConfirm label={t("account.logout")} confirmLabel={en ? "Confirm sign out" : "确认退出登录"} onConfirm={onLogout} />
        </Row>}
      </Card>
    </div>
  );
}
