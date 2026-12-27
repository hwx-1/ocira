import { BellRing, CircleCheck, Send } from "lucide-react";
import React, { useEffect, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import {
  deliverDesktopNotification,
  notificationAccess,
  type NotificationAccess,
  requestNotificationPermission,
  supportsNotifications
} from "../../../lib/desktop-notifications";
import { useI18n } from "../../../lib/i18n";
import { useSettings } from "../context";
import { Button, Card, Note, Row, SectionDescription, Switch } from "../primitives";

export function NotificationsSection() {
  const { t } = useI18n();
  const { daemon, connected } = useSettings();
  const { notifications } = daemon.settings;
  const [permission, setPermission] = useState<NotificationAccess | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "err"; text: string } | null>(null);
  const supported = supportsNotifications();
  const canPromptAutomatically = supported && isTauri();
  const sequence = useRef(0);
  const osAction = useRef(false);

  useEffect(() => {
    if (!supported) return;
    const refresh = () => {
      if (osAction.current) return;
      const version = ++sequence.current;
      void notificationAccess().then((access) => {
        if (version === sequence.current) setPermission(access);
      }).catch((err: unknown) => {
        if (version === sequence.current) {
          setPermission(null);
          setNotice({ tone: "err", text: String(err) });
        }
      });
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      sequence.current++;
      window.removeEventListener("focus", refresh);
    };
  }, [supported]);

  const save = (patch: Partial<typeof notifications>) => {
    if (!connected) return;
    void daemon.update({ notifications: patch }).catch(() => undefined);
  };

  const runOsAction = async (action: "request" | "test") => {
    if (osAction.current || !supported) return;
    osAction.current = true;
    const version = ++sequence.current;
    setBusy(true);
    setNotice(null);
    try {
      const sent = action === "test" && await deliverDesktopNotification("Ocira", t("notifications.testMessage"));
      const requested = action === "request" && await requestNotificationPermission();
      const access = requested || sent ? "granted" : await notificationAccess();
      if (version === sequence.current) {
        setPermission(access);
        if (sent) setNotice({ tone: "ok", text: t("notifications.testRequested") });
      }
    } catch (err) {
      if (version === sequence.current) setNotice({ tone: "err", text: String(err) });
    } finally {
      osAction.current = false;
      if (version === sequence.current) setBusy(false);
    }
  };

  const permissionLabel = !supported ? "notifications.unsupported"
    : permission === null ? notice?.tone === "err" ? "notifications.permissionUnavailable" : "common.loading"
      : permission === "granted" ? "notifications.granted"
        : permission === "denied" ? "notifications.denied" : "notifications.notGranted";

  return (
    <div>
      <SectionDescription desc={t("notifications.desc")} />
      <Card title={t("notifications.permissions")}>
        <Row label={t("notifications.permission")} desc={t(permissionLabel)}>
          <BellRing size={18} className="text-fg-muted" aria-hidden />
          {supported && permission === "prompt" &&
            <Button busy={busy} disabled={busy} onClick={() => void runOsAction("request")}>{t("notifications.request")}</Button>}
        </Row>
        {canPromptAutomatically && <Row label={t("notifications.promptForPermission")} desc={t("notifications.promptForPermissionDesc")}>
          <Switch label={t("notifications.promptForPermission")} checked={notifications.promptForPermission} disabled={!connected}
            onChange={(promptForPermission) => save({ promptForPermission })} />
        </Row>}
      </Card>
      <Card title={t("notifications.events")}>
        <Row label={t("general.notifyTaskComplete")} desc={t("general.notifyTaskCompleteDesc")}>
          <Switch label={t("general.notifyTaskComplete")} checked={notifications.onTaskComplete} disabled={!connected}
            onChange={(onTaskComplete) => save({ onTaskComplete })} />
        </Row>
        <Row label={t("general.notifyApproval")} desc={t("general.notifyApprovalDesc")}>
          <Switch label={t("general.notifyApproval")} checked={notifications.onApprovalNeeded} disabled={!connected}
            onChange={(onApprovalNeeded) => save({ onApprovalNeeded })} />
        </Row>
        <Row label={t("general.notifyOnlyUnfocused")} desc={t("general.notifyOnlyUnfocusedDesc")}>
          <Switch label={t("general.notifyOnlyUnfocused")} checked={notifications.onlyWhenUnfocused} disabled={!connected}
            onChange={(onlyWhenUnfocused) => save({ onlyWhenUnfocused })} />
        </Row>
      </Card>
      <div className="settings-notification">
        <div className="settings-panel flex flex-1 items-center gap-3">
          <CircleCheck size={23} className="shrink-0 text-green" aria-hidden />
          <div><strong>Ocira</strong><div className="text-[13px] text-fg-muted">{t("notifications.testMessage")}</div></div>
        </div>
        <Button busy={busy} disabled={!supported || permission !== "granted" || busy}
          onClick={() => void runOsAction("test")}><Send size={15} />{t("notifications.test")}</Button>
      </div>
      {daemon.error && <Note tone="err">{daemon.error}</Note>}
      {notice && <Note tone={notice.tone}>{notice.text}</Note>}
    </div>
  );
}
