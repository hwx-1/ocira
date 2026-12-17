import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

let userSid: string | undefined;

function windowsCommand(tool: "whoami.exe" | "icacls.exe", args: string[]) {
  const root = process.env.SystemRoot ?? process.env.SYSTEMROOT;
  if (!root || !path.isAbsolute(root)) throw new Error("无法确定 Windows 系统目录");
  const cwd = path.join(root, "System32");
  try {
    return execFileSync(path.join(cwd, tool), args, {
      cwd, windowsHide: true, timeout: 10_000, stdio: "pipe", encoding: "utf8"
    });
  } catch {
    throw new Error("无法为本地状态设置 Windows 文件权限");
  }
}

/** Only for files and directories managed by the daemon. Never follow a link to alter its target. */
export function restrictPrivatePath(target: string) {
  const stat = fs.lstatSync(target);
  if (!stat.isFile() && !stat.isDirectory()) throw new Error("无法保护非普通文件或目录");
  if (process.platform !== "win32") {
    fs.chmodSync(target, stat.isDirectory() ? 0o700 : 0o600);
    return;
  }
  // chmod on Windows only controls the read-only bit. Use the account SID, independent of locale.
  userSid ??= windowsCommand("whoami.exe", ["/user", "/fo", "csv", "/nh"]).match(/"(S-1-\d+(?:-\d+)+)"\s*$/)?.[1];
  if (!userSid) throw new Error("未取得 Windows 用户 SID");
  const grant = "*" + userSid + (stat.isDirectory() ? ":(OI)(CI)F" : ":F");
  windowsCommand("icacls.exe", [path.resolve(target), "/inheritance:r", "/grant:r", grant, "/L", "/Q"]);
}
