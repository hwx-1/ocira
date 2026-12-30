import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { QrCode, RefreshCw, Smartphone } from "lucide-react";
import { formatCloudPhone, type RemotePairResult, type RemoteStatus } from "@myagent/protocol-sdk";
import { AccountRequestScope, errorText, useScopedSettingsData } from "./account-data";
import { daemonRpc } from "../../../lib/daemon-rpc";
import { isMockPreview } from "../../../lib/cloud-client";
import { t, useI18n } from "../../../lib/i18n";
import { RemotePairingDialog } from "../RemotePairingDialog";
import { SettingsConfirmDialog } from "../SettingsConfirmDialog";
import { SettingsTab, SettingsTabs } from "../SettingsTabs";
import { useSettings } from "../context";
import { StringList } from "../StringList";
import { Button, Card, DangerConfirm, Note, Row, SectionDescription, Switch } from "../primitives";

function timeOf(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function normalizeUrl(url?: string | null): string {
  return (url ?? "").trim().replace(/\/+$/, "");
}

/** 连接：阻止休眠 + 远程操作（弹窗确认开关 / 配对弹窗二维码 / 实时状态 / 已配对设备 / 同步范围） */
export function ConnectionSection() {
  const { lang } = useI18n();
  const en = lang === "en";
  const { daemon, connected, session, prefs } = useSettings();
  const remote = daemon.settings.remote;
  const accountId = session?.user.id;
  const base = normalizeUrl(session?.cloudUrl ?? prefs.cloudRelayUrl);
  const scope = connected ? JSON.stringify([base, accountId, session?.sessionId, remote.enabled, remote.e2eeV2]) : null;
  const requestStatus = useCallback(async () => {
    const status = await daemonRpc.request<RemoteStatus>("remote.status", {});
    if (!status.cloudLinked) return { ...status, pairings: [] };
    if (isMockPreview) return status;
    const active = await daemonRpc.request<{ userId?: string; sessionId?: string; cloudUrl: string; linked: boolean }>("cloud.status");
    if (
      !accountId ||
      !active.linked ||
      active.userId !== accountId ||
      active.sessionId !== session?.sessionId ||
      normalizeUrl(active.cloudUrl) !== base ||
      normalizeUrl(status.cloudUrl) !== base
    ) {
      // The daemon may still be switching accounts. Never present old pairings or enable mutations.
      return { ...status, cloudLinked: false, connected: false, pairings: [], lastError: null };
    }
    return status;
  }, [base, accountId, session?.sessionId]);
  const { data: status, loading, error: statusError, refresh: loadStatus } = useScopedSettingsData(scope, requestStatus);
  const operation = useRef<AccountRequestScope | null>(null);
  const lock = useRef(false);
  const [pairOffer, setPair] = useState<{ scope: AccountRequestScope; offer: RemotePairResult } | null>(null);
  const [pairModalOpen, setPairModalOpen] = useState(false);
  const [confirmEnableOpen, setConfirmEnableOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useLayoutEffect(() => {
    const active = new AccountRequestScope(scope);
    operation.current = active;
    lock.current = false;
    setBusy(false);
    setMessage(null);
    setPair(null);
    setPairModalOpen(false);
    setConfirmEnableOpen(false);
    return () => { active.invalidate(); operation.current = null; };
  }, [scope]);

  const cloudLinked = Boolean(session && status?.cloudLinked);
  const pair = connected && remote.enabled && cloudLinked && pairOffer?.scope === operation.current &&
    pairOffer.scope.key === scope ? pairOffer.offer : null;
  const matchedPairing = pair ? status?.pairings.find((item) => item.id === pair.pairingId) ?? null : null;
  const pairedDevice = matchedPairing && matchedPairing.pairedAt && !matchedPairing.revoked ? matchedPairing : null;
  const used = Boolean(matchedPairing && (matchedPairing.pairedAt || matchedPairing.revoked));
  const expired = Boolean(pair && pair.expiresAt <= now);

  // Real-time daemon updates when a pairing connects, disconnects, or completes.
  useEffect(() => {
    if (!connected || !remote.enabled) return;
    return daemonRpc.onEvent((event) => {
      if (event.type === "remote.updated" && !lock.current) {
        void loadStatus();
      }
    });
  }, [connected, remote.enabled, loadStatus]);

  // Refresh status rapidly while waiting for a QR scan, then at low frequency while visible.
  useEffect(() => {
    if (!connected || !remote.enabled || loading) return;
    const waitingForScan = Boolean(pair && !expired && !used);
    const intervalMs = waitingForScan ? (pairModalOpen ? 2_000 : 5_000) : 30_000;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible" && !lock.current) void loadStatus();
    }, intervalMs);
    return () => clearInterval(timer);
  }, [connected, remote.enabled, pair, pairModalOpen, expired, used, loadStatus, loading]);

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
    setPairModalOpen(true);
    setNow(Date.now());
    await loadStatus();
  });

  const revoke = (pairingId: string) => run(async (current) => {
    if (!cloudLinked) return;
    const result = await daemonRpc.request<{ revoked: boolean }>("remote.revoke", { pairingId });
    if (!current()) return;
    if (pair?.pairingId === pairingId) {
      setPair(null);
      setPairModalOpen(false);
    }
    await loadStatus();
    if (!result.revoked) throw new Error(en ? "This pairing is no longer available. The list has been refreshed." : "该配对已不存在，列表已刷新。");
    if (current()) setMessage({ text: en ? "Pairing revoked" : "已撤销配对", error: false });
  });

  const allActivePairings = status?.pairings.filter((item) => !item.revoked && (item.pairedAt || item.expiresAt > now)) ?? [];
  const pairedDevices = allActivePairings.filter((item) => item.pairedAt !== null);
  const pendingPairings = allActivePairings.filter((item) => item.pairedAt === null);

  const accountLabel = session?.user.email
    || (session?.user.phone ? formatCloudPhone(session.user.phone) : "")
    || session?.user.displayName
    || t("account.notLoggedIn");

  const readyToPair = Boolean(remote.enabled && cloudLinked && status?.hostId && !status.lastError && pairedDevices.length === 0);
  const statusTone = !connected || !remote.enabled || !cloudLinked
    ? "text-fg-faint"
    : status?.connected || readyToPair
      ? "text-green"
      : status?.lastError || statusError
        ? "text-amber"
        : "text-fg-faint";

  const statusLabel = !connected ? t("nav.engineOffline")
    : !remote.enabled ? (en ? "Disabled" : "已关闭")
    : statusError ? (en ? "Unavailable" : "状态不可用")
    : !status ? t("common.loading")
    : !cloudLinked ? (session ? (en ? "Cloud account not linked to this engine" : "本机引擎尚未关联此云账号") : t("account.notLoggedIn"))
    : status.connected ? t("connection.remoteConnected")
    : status.lastError ? (en ? "Connection issue" : "连接异常")
    : readyToPair ? (en ? "Ready to pair" : "已就绪，等待配对")
    : t("connection.remoteDisconnected");

  return (
    <div>
      <SectionDescription desc={t("connection.desc")} />

      <SettingsConfirmDialog
        open={confirmEnableOpen && connected && !remote.enabled}
        tone="warn"
        title={t("connection.remoteEnable")}
        description={en
          ? "Enabling remote operation connects this engine to the cloud relay so paired devices signed in with the same cloud account can view tasks, handle approvals, and send instructions according to your permission scope."
          : "开启后，本机引擎将连接云中继，使用同一云账号扫码配对的手机或其他设备可按下方「远程权限」查看任务、处理审批和下发指令。"}
        confirmLabel={en ? "Enable remote operation" : "确认启用"}
        confirmDisabled={!connected || busy || daemon.loading}
        busy={busy}
        onCancel={() => setConfirmEnableOpen(false)}
        onConfirm={() => {
          setConfirmEnableOpen(false);
          void update({ remote: { enabled: true } });
        }}
      />

      <RemotePairingDialog
        open={pairModalOpen && Boolean(pair)}
        pair={pair}
        pairedDevice={pairedDevice}
        expired={expired}
        now={now}
        busy={busy}
        accountLabel={accountLabel}
        relayUrl={base}
        onRegenerate={() => void createPairing()}
        onClose={() => setPairModalOpen(false)}
      />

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
                onChange={(enabled) => {
                  if (enabled && !remote.enabled) setConfirmEnableOpen(true);
                  else void update({ remote: { enabled: false } });
                }}
              />
            </Row>
            <Row
              label={t("connection.remoteStatus")}
              desc={[
                status ? `${t("connection.remoteHost")}: ${status.deviceName}` : null,
                base ? `${en ? "Relay" : "中继"}: ${base}` : null
              ].filter(Boolean).join(" · ") || undefined}
            >
              <span className={`text-xs font-medium ${statusTone}`}>
                {statusLabel}
              </span>
            </Row>
            {remote.enabled && status && !session && <Note tone="warn">{t("connection.remoteNeedCloud")}</Note>}
            {remote.enabled && connected && session && status && !cloudLinked && (
              <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-amber-bg px-3 py-2.5 text-xs text-amber">
                <span>
                  {en
                    ? "Account details have changed. Refresh the status or sign in again before pairing."
                    : "云账号或中继状态已变化，请刷新状态或重新登录后再配对。"}
                </span>
                <Button variant="primary" disabled={busy} busy={loading} onClick={() => void loadStatus()}>
                  {en ? "Check account" : "重新检查账号"}
                </Button>
              </div>
            )}
            {remote.enabled && status?.lastError && <Note tone="warn">{status.lastError}</Note>}
            {statusError && <div role="alert"><Note tone="err">{statusError}</Note></div>}
            <Note>{t("connection.remoteDesc")}</Note>
          </Card>

          {remote.enabled && (
            <Card
              title={t("connection.remotePair")}
              right={
                <div className="flex flex-wrap items-center gap-2">
                  {pair && !expired && !used && (
                    <Button onClick={() => setPairModalOpen(true)}>
                      <QrCode size={13} />
                      {en ? "Show QR code" : "查看配对二维码"}
                    </Button>
                  )}
                  <Button
                    variant="primary"
                    onClick={() => void createPairing()}
                    disabled={!connected || busy || !cloudLinked || !status?.enabled || daemon.loading}
                    busy={busy}
                  >
                    <QrCode size={13} />
                    {t("connection.remotePair")}
                  </Button>
                </div>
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
              {pair && expired && !used && <Note tone="warn">{t("connection.remoteExpired")}</Note>}
              {pairedDevice && (
                <div role="status">
                  <Note tone="ok">
                    {en
                      ? `Paired with ${pairedDevice.clientName || "mobile device"}.`
                      : `已与「${pairedDevice.clientName || "移动设备"}」完成配对。`}
                  </Note>
                </div>
              )}
            </Card>
          )}

          {remote.enabled && (
            <Card title={t("connection.remoteDevices")}>
              {status && !pairedDevices.length && !pendingPairings.length && (
                <div className="text-xs text-fg-faint">{t("connection.remoteDevicesEmpty")}</div>
              )}
              {!status && <div className="text-xs text-fg-muted">{statusLabel}</div>}
              {pairedDevices.map((item) => (
                <Row
                  key={item.id}
                  label={
                    <span className="flex flex-wrap items-center gap-1.5">
                      <Smartphone size={13} className="text-fg-muted" />
                      <span>{item.clientName || (en ? "Paired device" : "已配对设备")}</span>
                      <span className="rounded bg-subtle px-1.5 py-0.5 font-code text-[10px] text-fg-muted">
                        v{item.protocol}
                      </span>
                    </span>
                  }
                  desc={item.pairedAt ? `${en ? "Paired" : "配对时间"} ${timeOf(item.pairedAt)}` : undefined}
                >
                  <span className={`inline-flex items-center gap-1.5 text-xs ${item.online ? "text-green" : "text-fg-faint"}`}>
                    <span className={`h-1.5 w-1.5 rounded-full ${item.online ? "bg-green" : "bg-fg-faint/50"}`} aria-hidden />
                    {item.online ? t("connection.remoteOnline") : t("connection.remoteOffline")}
                  </span>
                  <DangerConfirm
                    label={t("connection.remoteRevoke")}
                    title={t("connection.remoteRevoke")}
                    description={en
                      ? `Revoke access for "${item.clientName || "this device"}"? It will be disconnected immediately and must scan a new code to reconnect.`
                      : `确认撤销「${item.clientName || "该设备"}」的远程访问权限？撤销后将立即断开连接，需重新扫码配对。`}
                    confirmLabel={t("connection.remoteRevokeConfirm")}
                    disabled={!connected || !cloudLinked || busy || daemon.loading}
                    onConfirm={() => void revoke(item.id)}
                  />
                </Row>
              ))}
              {pendingPairings.map((item) => (
                <Row
                  key={item.id}
                  label={
                    <span className="flex flex-wrap items-center gap-1.5 text-fg-muted">
                      <QrCode size={13} className="text-fg-faint" />
                      <span>{t("connection.remotePending")}</span>
                      <span className="rounded bg-subtle px-1.5 py-0.5 font-code text-[10px] text-fg-muted">
                        v{item.protocol}
                      </span>
                    </span>
                  }
                  desc={t("connection.remoteExpires", { time: timeOf(item.expiresAt) })}
                >
                  {pair?.pairingId === item.id && !expired && (
                    <Button onClick={() => setPairModalOpen(true)}>
                      {en ? "Show QR" : "显示二维码"}
                    </Button>
                  )}
                  <DangerConfirm
                    label={t("connection.remoteRevoke")}
                    title={t("connection.remoteRevoke")}
                    description={en
                      ? "Cancel this pending pairing code? Anyone holding the QR code or link will no longer be able to pair."
                      : "确认作废这条待扫码的配对码？作废后原二维码与链接将立即失效。"}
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
              <Row
                label={en ? "Allow remote Git writes (commit / merge / push)" : "允许远程 Git 写操作（提交 / 合并 / 推送）"}
                desc={en
                  ? "Disabled by default. Requires remote dispatch and allowedProjects scope. Remote discard is always disabled."
                  : "默认关闭；开启后已配对设备可在允许项目白名单内逐次确认提交、合并与推送，远程始终不允许「丢弃改动」。"}
              >
                <Switch
                  label={en ? "Allow remote Git writes" : "允许远程 Git 写操作"}
                  checked={remote.allowGitWrite === true}
                  disabled={!connected || busy || daemon.loading || !remote.allowDispatch}
                  onChange={(allowGitWrite) => void update({ remote: { allowGitWrite } })}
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
              <Row label={t("connection.remoteAllowGroupManagement")} desc={t("connection.remoteAllowGroupManagementDesc")}>
                <Switch
                  checked={remote.allowGroupManagement === true}
                  disabled={!connected || busy || daemon.loading || !remote.allowGroupRead || !remote.allowGroupDispatch || !remote.allowDispatch}
                  onChange={(allowGroupManagement) => void update({ remote: { allowGroupManagement } })}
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
