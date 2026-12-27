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
  Pencil,
  RefreshCw,
  Settings2,
  Sparkles
} from "lucide-react";
import { formatCloudPhone } from "@myagent/protocol-sdk";
import { cloudRequiresEngine } from "../../../lib/cloud-client";
import { daemonRpc } from "../../../lib/daemon-rpc";
import { t, useI18n } from "../../../lib/i18n";
import { formatCount, type AccountOverview } from "../../../lib/workspace-types";
import { BalanceBar, BarList, StatTile } from "../charts";
import { useSettings } from "../context";
import { Button, Card, DangerConfirm, Note, Row, SectionDescription } from "../primitives";
import { useCloudOverview, useScopedSettingsData } from "./account-data";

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
  const [editing, setEditing] = useState(false);
  const [nickname, setNickname] = useState(prefs.nickname);
  const { data: cloud, loading: cloudLoading, error: cloudError, refresh: refreshCloud } =
    useCloudOverview(prefs.cloudRelayUrl, session, connected);
  const loadLocal = useCallback(() => daemonRpc.request<AccountOverview>("account.overview"), []);
  const { data: overview, loading: localLoading, error: localError, refresh: refreshLocal } =
    useScopedSettingsData(connected ? "account-overview" : null, loadLocal);

  useEffect(() => setNickname(prefs.nickname), [prefs.nickname]);

  const contact = session?.user.email || (session?.user.phone ? formatCloudPhone(session.user.phone) : undefined);
  const displayName = prefs.nickname.trim() || session?.user.displayName || contact || overview?.device.name || "M";
  const avatar = Array.from(displayName)[0]?.toUpperCase() ?? "O";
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
    setEditing(false);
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
      <SectionDescription desc={t("account.desc")} />

      <Card>
        <div className="flex flex-wrap items-center gap-4 py-2.5">
          <span className="oc-pref-avatar settings-large-avatar">
            {avatar}
          </span>
          <div className="min-w-0 flex-1 basis-36">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="m-0 max-w-full truncate text-[21px] font-semibold tracking-[-0.02em] text-fg">{displayName}</h3>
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
            <div className="mt-0.5 truncate text-[13.5px] text-fg-muted">
              {contact ?? t("account.notLoggedIn")}
              {overview ? ` · ${overview.device.name}` : ""}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button onClick={() => { setNickname(prefs.nickname); setEditing(!editing); }}>
              <Pencil size={14} />{t(editing ? "common.cancel" : "account.editName")}
            </Button>
            <Button
              onClick={() => {
                void refreshLocal();
                void refreshCloud();
              }}
              busy={cloudLoading || localLoading}
              disabled={!connected && (!session || cloudRequiresEngine)}
              ariaLabel={t("common.refresh")} title={t("common.refresh")}
            >
              <RefreshCw size={13} />
            </Button>
          </div>
        </div>
        {editing && <div className="mt-3 border-t border-line">
          <Row label={t("account.nickname")}>
            <div className="flex w-60 max-w-full items-center gap-2">
              <input
                autoFocus value={nickname}
                maxLength={24}
                placeholder={t("account.nicknamePlaceholder")}
                aria-label={t("account.nickname")}
                onChange={(e) => setNickname(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === "Escape") {
                    e.stopPropagation();
                    setEditing(false);
                  }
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
        </div>}
      </Card>

      <Card title={t("account.last30")} right={
        <button type="button" className="settings-link" onClick={() => onNavigate("usage")}>
          {t("account.viewUsage")}<ChevronRight size={15} />
        </button>
      }>
        <div className="settings-stats">
          <StatTile
            value={cloud ? formatCount(cloud.usage30d.requests) : "—"}
            label={t("account.cloudRequests")}
          />
          <StatTile value={usage ? formatCount(usage.requests) : "—"} label={t("account.localRequests")} />
          <StatTile value={overview ? String(overview.tasks.done30d) : "—"} label={t("account.tasksDone30d")} />
          <StatTile value={overview ? String(overview.tasks.active) : "—"} label={t("account.activeTasks")} />
        </div>
        {cloud && <div className="mt-3 border-t border-line pt-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-sm">
            <span>{t("billing.balance")} <strong className="ml-2 text-blue">{formatCount(cloud.balance)}</strong>
              {cloud.plan.periodCredits > 0 && cloud.balance <= cloud.plan.periodCredits && <span className="text-fg-muted"> / {formatCount(cloud.plan.periodCredits)}</span>}</span>
            <button type="button" className="settings-link" onClick={() => onNavigate("billing")}>
              {t("billing.title")}<ChevronRight size={15} />
            </button>
          </div>
          <BalanceBar balance={cloud.balance} allowance={cloud.plan.periodCredits} />
          <div className="mt-2 flex flex-wrap justify-between gap-2 text-xs text-fg-muted">
            <span>{en ? "Credits used in the last 30 days" : "近 30 天消耗算力点"} {formatCount(cloud.usage30d.credits)}</span>
            {cloud.planExpiresAt !== null && <span>{t("billing.expires")} {new Date(cloud.planExpiresAt).toLocaleDateString()}</span>}
          </div>
        </div>}
        {cloudLoading && !cloud && <p role="status" className="mt-2 text-xs text-fg-muted">{t("common.loading")}</p>}
        {session && cloudRequiresEngine && !connected && <Note tone="warn">{en ? "Signed in, but the local engine is offline. Cloud balance is unavailable." : "云账号已登录，但本机引擎未连接，暂时无法读取余额。"}</Note>}
        {cloudError && (
          <div className="mt-2">
            <div role="alert"><Note tone="err">{cloudError}</Note></div>
          </div>
        )}
      </Card>

      <Card title={t("account.cloudAndDevice")}>
        <Row
          label={t("account.engine")}
          desc={overview ? `${overview.device.name} · v${overview.device.version} · ${overview.device.platform}` : undefined}
        >
          <span className={`text-xs ${connected ? "text-green" : "text-fg-muted"}`}>
            {connected ? (en ? "Connected" : "已连接") : t("nav.engineOffline")}
          </span>
        </Row>
        <Row label={<span className="inline-flex items-center gap-2"><Cloud size={16} />{t("account.cloud")}</span>}
          desc={<>{contact ?? t("account.notLoggedIn")} · {t("account.openWebDesc")}</>}>
          <Button onClick={onOpenWeb}><ExternalLink size={14} />{t("account.openWeb")}</Button>
        </Row>
        {session && <Row label={t("account.logout")} desc={t("account.logoutDesc")}>
          <DangerConfirm
            label={t("account.logout")}
            title={t("account.logout")}
            description={t("account.logoutDesc")}
            confirmLabel={en ? "Confirm sign out" : "确认退出登录"}
            onConfirm={onLogout}
          />
        </Row>}
      </Card>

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

      <Card
        title={t("account.localActivity")}
        right={
          <button
            type="button"
            onClick={() => onNavigate("usage")}
            className="settings-link"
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
    </div>
  );
}
