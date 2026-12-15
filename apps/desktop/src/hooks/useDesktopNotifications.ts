import { useEffect, useRef } from "react";
import { isTauri } from "@tauri-apps/api/core";
import type { EngineSettings } from "@myagent/protocol-sdk";
import { daemonRpc } from "../lib/daemon-rpc";
import { deliverDesktopNotification, notificationAccess, requestNotificationPermission, supportsNotifications } from "../lib/desktop-notifications";
import { t } from "../lib/i18n";

export function useDesktopNotifications(enabled: boolean, settings: EngineSettings["notifications"]) {
  const prompted = useRef(false);
  const { onTaskComplete, onApprovalNeeded, onlyWhenUnfocused, promptForPermission } = settings;

  useEffect(() => {
    if (!promptForPermission) prompted.current = false;
    if (!enabled || !promptForPermission || (!onTaskComplete && !onApprovalNeeded)
        || prompted.current || !isTauri() || !supportsNotifications()) return;
    let active = true;
    void notificationAccess().then((access) => {
      if (!active || prompted.current) return;
      prompted.current = true;
      if (access === "prompt") return requestNotificationPermission();
    }).catch(() => undefined);
    return () => { active = false; };
  }, [enabled, promptForPermission, onTaskComplete, onApprovalNeeded]);

  useEffect(() => {
    if (!enabled) return;
    return daemonRpc.onEvent((event) => {
      if (onlyWhenUnfocused && document.visibilityState === "visible" && document.hasFocus()) return;
      let message: string | undefined;
      if (event.type === "approval.required" && onApprovalNeeded) {
        message = t("notifications.approvalMessage");
      } else if (onTaskComplete && event.type === "task.finished" && (event.status === "completed" || event.status === "failed")) {
        message = t(event.status === "completed" ? "notifications.taskCompleted" : "notifications.taskFailed");
      } else if (onTaskComplete && event.type === "chat.done" && !event.cancelled) {
        message = t("notifications.chatCompleted");
      }
      if (message) void deliverDesktopNotification("Ocira", message).catch(() => undefined);
    });
  }, [enabled, onTaskComplete, onApprovalNeeded, onlyWhenUnfocused]);
}
