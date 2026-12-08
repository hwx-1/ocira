import { spawn } from "node:child_process";
import os from "node:os";

/**
 * 系统级通知：无任何客户端在线时，任务完成 / 需要审批通过 OS 通知中心提醒用户。
 * macOS 走 osascript display notification；其他平台暂静默（后续接 Windows toast）。
 */
export function notifyDesktop(title: string, message: string) {
  if (os.platform() !== "darwin") return;
  const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').slice(0, 200);
  try {
    const child = spawn(
      "osascript",
      ["-e", `display notification "${esc(message)}" with title "${esc(title)}" sound name "Glass"`],
      { stdio: "ignore" }
    );
    child.on("error", () => {});
    child.unref();
  } catch {
    // 通知失败不影响主流程
  }
}