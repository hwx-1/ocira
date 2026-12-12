import React, { useEffect, useState } from "react";
import {
  deliverDesktopNotification,
  hasNotificationPermission,
  requestNotificationPermission,
  supportsNotifications
} from "../../../lib/desktop-notifications";
import { useI18n } from "../../../lib/i18n";
import { useSettings } from "../context";
import { Button, Card, Note, Row, SectionHeader, Switch } from "../primitives";

export function NotificationsSection() {
  const { t } = useI18n();
  const { daemon, connected } = useSettings();
  const { notifications } = daemon.settings;
  const [granted, setGranted] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const supported = supportsNotifications();

  useEffect(() => {
    if (!supported) return;
    const refresh = () => {
      void hasNotificationPermission().then(setGranted).catch(() => setGranted(false));
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [supported]);

  const save = (patch: Partial<typeof notifications>) => {
    setError(null);
    void daemon.update({ notifications: patch }).catch((err: unknown) => setError(String(err)));
  };

  const requestAccess = async () => {
    setBusy(true);
    setError(null);
    try {
      setGranted(await requestNotificationPermission());
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <SectionHeader title={t("settings.section.notifications")} desc={t("notifications.desc")} />
      <Card>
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
      <Card title={t("notifications.permissions")}>
        <Row label={t("notifications.permission")} desc={t(
          !supported ? "notifications.unsupported" : granted === null ? "common.loading" : granted ? "notifications.granted" : "notifications.notGranted"
        )}>
          {supported && granted === true && (
            <Button onClick={() => void deliverDesktopNotification("Ocira", t("notifications.testMessage"))
              .catch((err: unknown) => setError(String(err)))}>{t("notifications.test")}</Button>
          )}
          {supported && granted === false && (
            <Button busy={busy} disabled={busy} onClick={() => void requestAccess()}>{t("notifications.request")}</Button>
          )}
        </Row>
        <Row label={t("notifications.promptForPermission")} desc={t("notifications.promptForPermissionDesc")}>
          <Switch label={t("notifications.promptForPermission")} checked={notifications.promptForPermission} disabled={!connected || !supported}
            onChange={(promptForPermission) => save({ promptForPermission })} />
        </Row>
      </Card>
      {error && <Note tone="err">{error}</Note>}
    </div>
  );
}
