import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Copy, RefreshCw, Smartphone } from "lucide-react";
import { renderSVG } from "uqr";
import type { RemotePairResult, RemoteStatus } from "@myagent/protocol-sdk";
import { AccountRequestScope, errorText, useScopedSettingsData } from "./account-data";
import { daemonRpc } from "../../../lib/daemon-rpc";
import { isMockPreview } from "../../../lib/cloud-client";
import { t, useI18n } from "../../../lib/i18n";
import { SettingsTab, SettingsTabs } from "../SettingsTabs";
import { useSettings } from "../context";
import { StringList } from "../StringList";
import { Button, Card, DangerConfirm, Note, Row, SectionDescription, Switch } from "../primitives";

function timeOf(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 连接：阻止休眠 + 远程操作（开关 / 配对码二维码 / 已配对设备 / 同步范围） */
export function ConnectionSection() {
  const { lang } = useI18n();
  const en = lang === "en";
  const { daemon, connected, session, prefs } = useSettings();
  const remote = daemon.settings.remote;
  const accountId = session?.user.id;
  const base = prefs.cloudRelayUrl.trim().replace(/\/+$/, "");
  const scope = connected ? JSON.stringify([base, accountId, remote.enabled, remote.e2eeV2]) : null;
  const requestStatus = useCallback(async () => {
    const status = await daemonRpc.request<RemoteStatus>("remote.status", {});
    if (!status.cloudLinked) return { ...status, pairings: [] };
    if (isMockPreview) return status;
    const active = await daemonRpc.request<{ userId?: string; cloudUrl: string; linked: boolean }>("cloud.status");
    if (!accountId || !active.linked || active.userId !== accountId || active.cloudUrl !== base || status.cloudUrl !== base) {
      // The daemon may still be switching accounts. Never present old pairings or enable mutations.
      return { ...status, cloudLinked: false, connected: false, pairings: [], lastError: null };
    }
    return status;
  }, [base, accountId]);
  const { data: status, loading, error: statusError, refresh: loadStatus } = useScopedSettingsData(scope, requestStatus);
  const operation = useRef<AccountRequestScope | null>(null);
  const lock = useRef(false);
  const [pairOffer, setPair] = useState<{ scope: AccountRequestScope; offer: RemotePairResult } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [copyState, setCopyState] = useState<{ pairingId: string; copied: boolean } | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useLayoutEffect(() => {
    const active = new AccountRequestScope(scope);
    operation.current = active;
    lock.current = false;
    setBusy(false);
    setMessage(null);
    setPair(null);
    setCopyState(null);
    return () => { active.invalidate(); operation.current = null; };
  }, [scope]);

  const cloudLinked = Boolean(session && status?.cloudLinked);
  const pair = connected && remote.enabled && cloudLinked && pairOffer?.scope === operation.current &&
    pairOffer.scope.key === scope ? pairOffer.offer : null;
  const used = Boolean(pair && status?.pairings.some(({ id, pairedAt, revoked }) => id === pair.pairingId && (pairedAt || revoked)));
  const expired = Boolean(pair && pair.expiresAt <= now);
  const qr = useMemo(
    () => (pair && !expired && !used ? renderSVG(pair.url, { pixelSize: 4, border: 2 }) : ""),
    [pair, expired, used]
  );

  // Refresh local status after pairing, then at low frequency while visible.
  // An expired, used, disabled or disconnected pairing cannot be copied.
  useEffect(() => {
    if (!connected || !remote.enabled || loading) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible" && !lock.current) void loadStatus();
    }, pair && !expired && !used ? 5_000 : 30_000);
    return () => clearInterval(timer);
  }, [connected, remote.enabled, pair, expired, used, loadStatus, loading]);
  useEffect(() => {
    if (!pair || expired || used) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [pair, expired, used]);

  async function run(work: (current: () => boolean, active: AccountRequestScope) => Promise<void>) {
    const active = operation.current;
    if (!connected || lock.current || !active || active.key !== scope) return;
    lock.current = true;
    const current = active.ticket();
    setBusy(true);
    setMessage(null);
    try {
      await work(current, active);
    } catch (err) {
      if (current()) setMessage({ error: true, text: errorText(err) });
    } finally {
      if (current()) { lock.current = false; setBusy(false); }
    }
  }

  const update = (patch: unknown) => run(async (current) => {
    await daemon.update(patch);
    if (current()) setMessage({ error: false, text: en ? "Saved" : "已保存" });
  });
  const createPairing = () => run(async (current, active) => {
    if (!remote.enabled || !cloudLinked) return;
    const offer = await daemonRpc.request<RemotePairResult>("remote.pair", {});
    if (!current()) return;
    setPair({ scope: active, offer });
    setNow(Date.now());
    setCopyState(null);
    await loadStatus();
  });
  const revoke = (pairingId: string) => run(async (current) => {
    if (!cloudLinked) return;
    const result = await daemonRpc.request<{ revoked: boolean }>("remote.revoke", { pairingId });
    if (!current()) return;
    if (pair?.pairingId === pairingId) setPair(null);
    await loadStatus();
    if (!result.revoked) throw new Error(en ? "This pairing is no longer available. The list has been refreshed." : "该配对已不存在，列表已刷新。");
    if (current()) setMessage({ text: en ? "Pairing revoked" : "已撤销配对", error: false });
  });
  const copyLink = async () => {
    if (!pair || used || pair.expiresAt <= Date.now()) return;
    const active = operation.current;
    try {
      await navigator.clipboard.writeText(pair.url);
      if (operation.current === active) setCopyState({ pairingId: pair.pairingId, copied: true });
    } catch {
      if (operation.current === active) setCopyState({ pairingId: pair.pairingId, copied: false });
    }
  };
  const pairings = status?.pairings.filter((item) => !item.revoked && (item.pairedAt || item.expiresAt > now)) ?? [];
  const statusLabel = !connected ? t("nav.engineOffline")
    : !remote.enabled ? (en ? "Disabled" : "已关闭")
    : statusError ? (en ? "Unavailable" : "状态不可用")
    : !status ? t("common.loading")
    : !cloudLinked ? (session ? (en ? "Cloud account not linked to this engine" : "本机引擎尚未关联此云账号") : t("account.notLoggedIn"))
    : status.connected ? t("connection.remoteConnected") : t("connection.remoteDisconnected");

  return (
    <div>
      <SectionDescription desc={t("connection.desc")} />

      {message && <div role={message.error ? "alert" : "status"}><Note tone={message.error ? "err" : "ok"}>{message.text}</Note></div>}
      <SettingsTabs label={t("connection.title")}>
        <SettingsTab value="pair" label={t("connection.pairing")}>
          <Card
            title={t("connection.remote")}
            right={
              <Button onClick={() => void loadStatus()} disabled={!connected || busy} busy={loading}>
                <RefreshCw size={13} />
                {t("common.refresh")}
              </Button>
            }
          >
            <Row label={t("connection.remoteEnable")} desc={t("connection.remoteEnableDesc")}>
              <Switch
                checked={remote.enabled}
                disabled={!connected || busy || daemon.loading}
                onChange={(enabled) => void update({ remote: { enabled } })}
              />
            </Row>
            <Row label={t("connection.remoteStatus")} desc={status ? `${t("connection.remoteHost")}: ${status.deviceName}` : undefined}>
              <span className={`text-xs ${remote.enabled && cloudLinked && status?.connected ? "text-green" : "text-fg-faint"}`}>
                {statusLabel}
              </span>
            </Row>
            {remote.enabled && status && !session && <Note tone="warn">{t("connection.remoteNeedCloud")}</Note>}
            {remote.enabled && status?.lastError && <Note tone="warn">{status.lastError}</Note>}
            {statusError && <div role="alert"><Note tone="err">{statusError}</Note></div>}
            <Note>{t("connection.remoteDesc")}</Note>
          </Card>

          {remote.enabled && (
            <Card
              title={t("connection.remotePair")}
              right={
                <Button onClick={() => void createPairing()} disabled={!connected || busy || !cloudLinked || !status?.enabled || daemon.loading} busy={busy}>
                  {t("connection.remotePair")}
                </Button>
              }
            >
              {remote.e2eeV2 !== "only" && (
                <Row label={t("connection.remotePairV2")} desc={t("connection.remotePairV2Desc")}>
                  <Switch
                    checked={remote.e2eeV2 === "on"}
                    disabled={!connected || busy || daemon.loading}
                    onChange={(on) => void update({ remote: { e2eeV2: on ? "on" : "off" } })}
                  />
                </Row>
              )}
              <Note>{t("connection.remotePairHint")}</Note>
              {pair && !expired && !used && (
                <div className="mt-3 flex flex-wrap items-start gap-4">
                  <div
                    className="rounded-lg bg-white p-2 [&_svg]:block [&_svg]:h-[168px] [&_svg]:w-[168px]"
                    dangerouslySetInnerHTML={{ __html: qr }}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="text-[11.5px] text-fg-faint">{t("connection.remoteCode")}</div>
                    <div className="font-code text-lg tracking-[0.2em] text-fg">{pair.code}</div>
                    <div className="mt-2 text-[11.5px] text-fg-faint">{t("connection.remoteLink")}</div>
                    <div className="mt-1 flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-[11px] text-fg-muted">
                        {en ? "Share only with your own device." : "仅在自己的设备上打开此链接。"}
                      </span>
                      <Button onClick={() => void copyLink()}>
                        <Copy size={13} />
                        {copyState?.pairingId === pair.pairingId && copyState.copied ? t("common.copied") : t("common.copy")}
                      </Button>
                    </div>
                    {copyState?.pairingId === pair.pairingId && !copyState.copied && <div role="alert"><Note tone="err">
                      {en ? "Clipboard access failed. Scan the code instead." : "无法复制链接，请直接扫码。"}
                    </Note></div>}
                    <Note>{t("connection.remoteExpires", { time: timeOf(pair.expiresAt) })}</Note>
                  </div>
                </div>
              )}
              {pair && expired && <Note tone="warn">{t("connection.remoteExpired")}</Note>}
              {used && <div role="status"><Note tone="ok">{en ? "This pairing offer is no longer active." : "此配对码已不能再次使用。"}</Note></div>}
            </Card>
          )}

          {remote.enabled && (
            <Card title={t("connection.remoteDevices")}>
              {status && !pairings.length && (
                <div className="text-xs text-fg-faint">{t("connection.remoteDevicesEmpty")}</div>
              )}
              {!status && <div className="text-xs text-fg-muted">{statusLabel}</div>}
              {pairings.map((item) => (
                <Row
                  key={item.id}
                  label={
                    <span className="flex items-center gap-1.5">
                      <Smartphone size={13} className="text-fg-muted" />
                      {item.clientName || t("connection.remotePending")}
                    </span>
                  }
                  desc={item.pairedAt ? timeOf(item.pairedAt) : t("connection.remotePairHint")}
                >
                  <span className={`text-xs ${item.online ? "text-green" : "text-fg-faint"}`}>
                    {item.online ? t("connection.remoteOnline") : t("connection.remoteOffline")}
                  </span>
                  <DangerConfirm
                    label={t("connection.remoteRevoke")}
                    confirmLabel={t("connection.remoteRevokeConfirm")}
                    disabled={!connected || !cloudLinked || busy || daemon.loading}
                    onConfirm={() => void revoke(item.id)}
                  />
                </Row>
              ))}
            </Card>
          )}
        </SettingsTab>
        <SettingsTab value="permissions" label={t("connection.permissions")}>
          {remote.enabled ? (
            <Card title={t("connection.remoteScope")}>
              <Row label={t("connection.remoteAllowDispatch")} desc={t("connection.remoteAllowDispatchDesc")}>
                <Switch
                  checked={remote.allowDispatch}
                  disabled={!connected || busy || daemon.loading}
                  onChange={(allowDispatch) => void update({ remote: { allowDispatch } })}
                />
              </Row>
              <Row label={t("connection.remoteAllowApprovals")} desc={t("connection.remoteAllowApprovalsDesc")}>
                <Switch
                  checked={remote.allowApprovals}
                  disabled={!connected || busy || daemon.loading}
                  onChange={(allowApprovals) => void update({ remote: { allowApprovals } })}
                />
              </Row>
              <Row label={t("connection.remoteAllowGroupRead")} desc={t("connection.remoteAllowGroupReadDesc")}>
                <Switch
                  checked={remote.allowGroupRead === true}
                  disabled={!connected || busy || daemon.loading}
                  onChange={(allowGroupRead) => void update({ remote: { allowGroupRead } })}
                />
              </Row>
              <Row label={t("connection.remoteAllowGroupDispatch")} desc={t("connection.remoteAllowGroupDispatchDesc")}>
                <Switch
                  checked={remote.allowGroupDispatch === true}
                  disabled={!connected || busy || daemon.loading || !remote.allowGroupRead || !remote.allowDispatch}
                  onChange={(allowGroupDispatch) => void update({ remote: { allowGroupDispatch } })}
                />
              </Row>
              <Row label={t("connection.remoteAllowGroupDecisions")} desc={t("connection.remoteAllowGroupDecisionsDesc")}>
                <Switch
                  checked={remote.allowGroupDecisions === true}
                  disabled={!connected || busy || daemon.loading || !remote.allowGroupRead || !remote.allowGroupDispatch || !remote.allowDispatch || !remote.allowApprovals}
                  onChange={(allowGroupDecisions) => void update({ remote: { allowGroupDecisions } })}
                />
              </Row>
              <Row label={t("connection.remoteAllowBotReview")} desc={t("connection.remoteAllowBotReviewDesc")}>
                <Switch
                  checked={remote.allowBotReview === true}
                  disabled={!connected || busy || daemon.loading}
                  onChange={(allowBotReview) => void update({ remote: { allowBotReview } })}
                />
              </Row>
              <Row label={t("connection.remoteAllowTerminal")} desc={t("connection.remoteAllowTerminalDesc")}>
                <Switch
                  checked={remote.allowTerminal}
                  disabled={!connected || busy || daemon.loading || remote.allowedProjects.length > 0}
                  onChange={(allowTerminal) => void update({ remote: { allowTerminal } })}
                />
              </Row>
              <Row label={t("connection.remoteAllowedProjects")} desc={t("connection.remoteAllowedProjectsDesc")} stacked>
                <StringList
                  items={remote.allowedProjects}
                  placeholder="/Users/me/projects/demo"
                  disabled={!connected || busy || daemon.loading}
                  onChange={(allowedProjects) => void update({ remote: { allowedProjects } })}
                />
              </Row>
              <Note>{t("connection.remoteE2eNote")}</Note>
            </Card>
          ) : <Note>{en ? "Enable remote access in Device pairing to manage permissions." : "在「设备配对」中启用远程操作后，可在这里管理权限。"}</Note>}
        </SettingsTab>
        <SettingsTab value="power" label={t("connection.power")}>
          <Card title={t("connection.keepAwake")}>
            <Row label={t("connection.keepAwakeAlways")} desc={t("connection.keepAwakeAlwaysDesc")}>
              <Switch
                checked={daemon.settings.connection.keepAwakeAlways}
                disabled={!connected || busy || daemon.loading}
                onChange={(keepAwakeAlways) => void update({ connection: { keepAwakeAlways } })}
              />
            </Row>
          </Card>
        </SettingsTab>
      </SettingsTabs>
    </div>
  );
}
