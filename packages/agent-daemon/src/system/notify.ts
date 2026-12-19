import { spawn } from "node:child_process";
import os from "node:os";

/**
 * 系统级通知：无任何客户端在线时，任务完成 / 需要审批通过 OS 通知中心提醒用户。
 * - macOS: osascript display notification
 * - Linux: notify-send
 * - Windows: WinRT ToastNotification（PowerShell 无弹窗调用）
 */
export function notifyDesktop(title: string, message: string) {
  const platform = os.platform();
  const safeTitle = String(title || "Ocira").slice(0, 120);
  const safeMessage = String(message || "").slice(0, 200);
  try {
    let child;
    if (platform === "darwin") {
      const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      child = spawn(
        "osascript",
        ["-e", `display notification "${esc(safeMessage)}" with title "${esc(safeTitle)}" sound name "Glass"`],
        { stdio: "ignore" }
      );
    } else if (platform === "linux") {
      child = spawn("notify-send", [safeTitle, safeMessage], { stdio: "ignore" });
    } else if (platform === "win32") {
      const xmlEsc = (s: string) =>
        s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
      const script = [
        "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
        "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null",
        `$xml = New-Object Windows.Data.Xml.Dom.XmlDocument`,
        `$xml.LoadXml('<toast><visual><binding template="ToastText02"><text id="1">${xmlEsc(safeTitle)}</text><text id="2">${xmlEsc(safeMessage)}</text></binding></visual></toast>')`,
        `$toast = New-Object Windows.UI.Notifications.ToastNotification $xml`,
        `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Ocira').Show($toast)`
      ].join("; ");
      const encoded = Buffer.from(script, "utf16le").toString("base64");
      child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded], {
        stdio: "ignore"
      });
    } else {
      return;
    }
    child.on("error", () => {});
    child.unref();
  } catch {
    // 通知失败不影响主流程
  }
}
