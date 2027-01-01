import { useEffect, useRef } from "react";
import { isTauri } from "@tauri-apps/api/core";
import type { EngineSettings } from "@myagent/protocol-sdk";
import { botReminderPump } from "../lib/bot-reminders";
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
    const focused = () => document.visibilityState === "visible" && document.hasFocus();
    const pump = botReminderPump({
      request: (method, params) => daemonRpc.request(method, params),
      enabled: kind => (!onlyWhenUnfocused || !focused()) &&
        (kind === "approval" || kind === "input" ? onApprovalNeeded : onTaskComplete),
      focused,
      permitted: async () => (await notificationAccess()) === "granted",
      submit: kind => deliverDesktopNotification("Ocira", t({
        input: "notifications.botInput", review: "notifications.botReview", approval: "notifications.approvalMessage",
        failure: "notifications.taskFailed", interrupted: "notifications.botInterrupted"
      }[kind]))
    });
    const unsubscribe = daemonRpc.onEvent((event) => {
      if (event.botReminder === true) { pump.wake(); return; }
      if (event.gitOutcome && event.gitOutcome !== "executed") return;
      if (onlyWhenUnfocused && document.visibilityState === "visible" && document.hasFocus()) return;
      if (event.type === "plugin.notification" && typeof event.message === "string" && onTaskComplete) {
        void deliverDesktopNotification(`Ocira · ${event.pluginId}`, event.message).catch(() => undefined);
        return;
      }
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
    // React Strict Mode can immediately dispose a first mount; defer the claim.
    queueMicrotask(pump.wake);
    return () => { unsubscribe(); pump.stop(); };
  }, [enabled, onTaskComplete, onApprovalNeeded, onlyWhenUnfocused]);
}
