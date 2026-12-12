import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Copy, RefreshCw, Smartphone } from "lucide-react";
import { renderSVG } from "uqr";
import type { RemotePairResult, RemoteStatus } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../../lib/daemon-rpc";
import { t, useI18n } from "../../../lib/i18n";
import { useSettings } from "../context";
import { StringList } from "../StringList";
import { Button, Card, DangerConfirm, Note, Row, SectionHeader, Switch } from "../primitives";

function timeOf(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 连接：阻止休眠 + 远程操作（开关 / 配对码二维码 / 已配对设备 / 同步范围） */
export function ConnectionSection() {
  useI18n();
  const { daemon, connected } = useSettings();
  const remote = daemon.settings.remote;
  const [status, setStatus] = useState<RemoteStatus | null>(null);
  const [pair, setPair] = useState<RemotePairResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const loadStatus = useCallback(async () => {
    if (!connected) return;
    try {
      setStatus(await daemonRpc.request<RemoteStatus>("remote.status", {}));
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    }
  }, [connected]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus, remote.enabled]);

  // 配对码倒计时：过期后按钮重新可用
  useEffect(() => {
    if (!pair) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [pair]);

  const expired = Boolean(pair && pair.expiresAt <= now);
  const qr = useMemo(
    () => (pair && !expired ? renderSVG(pair.url, { pixelSize: 4, border: 2 }) : ""),
    [pair, expired]
  );

  const createPairing = async () => {
    setBusy(true);
    setMessage(null);
    try {
      setPair(await daemonRpc.request<RemotePairResult>("remote.pair", {}));
      await loadStatus();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (pairingId: string) => {
    setMessage(null);
    try {
      await daemonRpc.request("remote.revoke", { pairingId });
      if (pair?.pairingId === pairingId) setPair(null);
      await loadStatus();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const copyLink = async () => {
    if (!pair) return;
    try {
      await navigator.clipboard.writeText(pair.url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setMessage(t("connection.remoteLink"));
    }
  };

  const cloudLinked = status?.cloudLinked ?? false;

  return (
    <div>
      <SectionHeader title={t("connection.title")} desc={t("connection.desc")} />

      <Card title={t("connection.keepAwake")}>
        <Row label={t("connection.keepAwakeAlways")} desc={t("connection.keepAwakeAlwaysDesc")}>
          <Switch
            checked={daemon.settings.connection.keepAwakeAlways}
            disabled={!connected}
            onChange={(keepAwakeAlways) => void daemon.update({ connection: { keepAwakeAlways } })}
          />
        </Row>
        <Note>{t("connection.platformNote")}</Note>
      </Card>

      <Card
        title={t("connection.remote")}
        right={
          <Button onClick={() => void loadStatus()} disabled={!connected}>
            <RefreshCw size={13} />
            {t("common.refresh")}
          </Button>
        }
      >
        <Row label={t("connection.remoteEnable")} desc={t("connection.remoteEnableDesc")}>
          <Switch
            checked={remote.enabled}
            disabled={!connected}
            onChange={(enabled) => void daemon.update({ remote: { enabled } })}
          />
        </Row>
        <Row label={t("connection.remoteStatus")} desc={status ? `${t("connection.remoteHost")}: ${status.deviceName}` : undefined}>
          <span className={`text-xs ${status?.connected ? "text-green" : "text-fg-faint"}`}>
            {status?.connected ? t("connection.remoteConnected") : t("connection.remoteDisconnected")}
          </span>
        </Row>
        {status && !cloudLinked && <Note tone="warn">{t("connection.remoteNeedCloud")}</Note>}
        {status?.lastError && <Note tone="err">{status.lastError}</Note>}
        <Note>{t("connection.remoteDesc")}</Note>
      </Card>

      {remote.enabled && (
        <Card
          title={t("connection.remotePair")}
          right={
            <Button onClick={() => void createPairing()} disabled={!connected || busy || !cloudLinked} busy={busy}>
              {t("connection.remotePair")}
            </Button>
          }
        >
          <Note>{t("connection.remotePairHint")}</Note>
          {pair && !expired && (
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
                  <code className="min-w-0 flex-1 truncate rounded bg-surface px-2 py-1 font-code text-[11px] text-fg-muted">
                    {pair.url}
                  </code>
                  <Button onClick={() => void copyLink()}>
                    <Copy size={13} />
                    {copied ? t("common.copied") : t("common.copy")}
                  </Button>
                </div>
                <Note>{t("connection.remoteExpires", { time: timeOf(pair.expiresAt) })}</Note>
              </div>
            </div>
          )}
          {pair && expired && <Note tone="warn">{t("connection.remoteExpired")}</Note>}
          {message && <Note tone="err">{message}</Note>}
        </Card>
      )}

      {remote.enabled && (
        <Card title={t("connection.remoteDevices")}>
          {(status?.pairings ?? []).length === 0 && (
            <div className="text-xs text-fg-faint">{t("connection.remoteDevicesEmpty")}</div>
          )}
          {(status?.pairings ?? []).map((item) => (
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
                onConfirm={() => void revoke(item.id)}
              />
            </Row>
          ))}
        </Card>
      )}

      {remote.enabled && (
        <Card title={t("connection.remoteScope")}>
          <Row label={t("connection.remoteAllowDispatch")} desc={t("connection.remoteAllowDispatchDesc")}>
            <Switch
              checked={remote.allowDispatch}
              disabled={!connected}
              onChange={(allowDispatch) => void daemon.update({ remote: { allowDispatch } })}
            />
          </Row>
          <Row label={t("connection.remoteAllowApprovals")} desc={t("connection.remoteAllowApprovalsDesc")}>
            <Switch
              checked={remote.allowApprovals}
              disabled={!connected}
              onChange={(allowApprovals) => void daemon.update({ remote: { allowApprovals } })}
            />
          </Row>
          <Row label={t("connection.remoteAllowTerminal")} desc={t("connection.remoteAllowTerminalDesc")}>
            <Switch
              checked={remote.allowTerminal}
              disabled={!connected}
              onChange={(allowTerminal) => void daemon.update({ remote: { allowTerminal } })}
            />
          </Row>
          <Row label={t("connection.remoteAllowedProjects")} desc={t("connection.remoteAllowedProjectsDesc")} stacked>
            <StringList
              items={remote.allowedProjects}
              placeholder="/Users/me/projects/demo"
              disabled={!connected}
              onChange={(allowedProjects) => void daemon.update({ remote: { allowedProjects } })}
            />
          </Row>
          <Note>{t("connection.remoteE2eNote")}</Note>
        </Card>
      )}
    </div>
  );
}
