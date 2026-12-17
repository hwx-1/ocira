import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { startupPhase, startupStep, type StartupStage } from "./startup-diagnostic.js";

let userSid: string | undefined;
type PermissionStage = Extract<StartupStage,
  "backup.directory" | "backup.database" | "backup.settings_source" | "backup.settings_copy" | "backup.manifest">;

function windowsCommand(tool: "whoami" | "icacls", args: string[], stage?: StartupStage) {
  const phase = stage && startupPhase(stage, tool);
  const root = process.env.SystemRoot ?? process.env.SYSTEMROOT;
  if (!root || !path.isAbsolute(root)) throw phase?.fail(null, "spawn") ?? new Error("无法确定 Windows 系统目录");
  const cwd = path.join(root, "System32");
  let output: string;
  try {
    output = execFileSync(path.join(cwd, tool + ".exe"), args, {
      cwd, windowsHide: true, timeout: 10_000, stdio: "pipe", encoding: "utf8"
    });
  } catch (error) {
    throw phase?.fail(error) ?? new Error("无法为本地状态设置 Windows 文件权限");
  }
  if (tool === "whoami") {
    const sid = output.match(/"(S-1-\d+(?:-\d+)+)"\s*$/)?.[1];
    if (!sid) throw phase?.fail(null, "invalid") ?? new Error("未取得 Windows 用户 SID");
    phase?.ok();
    return sid;
  }
  phase?.ok();
  return "";
}

/** Only for files and directories managed by the daemon. Never follow a link to alter its target. */
export function restrictPrivatePath(target: string, stage?: PermissionStage) {
  const inspect = () => {
    const stat = fs.lstatSync(target);
    if (!stat.isFile() && !stat.isDirectory()) throw new Error("无法保护非普通文件或目录");
    return stat;
  };
  const stat = stage ? startupStep(stage, "fs", inspect) : inspect();
  if (process.platform !== "win32") {
    const restrict = () => fs.chmodSync(target, stat.isDirectory() ? 0o700 : 0o600);
    if (stage) startupStep(stage, "chmod", restrict);
    else restrict();
    return;
  }
  // chmod on Windows only controls the read-only bit. Use the account SID, independent of locale.
  userSid ??= windowsCommand("whoami", ["/user", "/fo", "csv", "/nh"], stage && "backup.identity");
  const grant = "*" + userSid + (stat.isDirectory() ? ":(OI)(CI)F" : ":F");
  windowsCommand("icacls", [path.resolve(target), "/inheritance:r", "/grant:r", grant, "/L", "/Q"], stage);
}
