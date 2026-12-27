import fs from "node:fs";
import path from "node:path";
import { ensureWindowsSandboxHelper } from "../sandbox/windows-sandbox.js";
import { isPathInside } from "../sandbox/protected-subpaths.js";
import { daemonConfig } from "../config.js";

function quote(arg: string) {
  if (arg.includes("\0")) throw new Error("非法插件参数");
  return '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, "$&$&") + '"';
}

/** AppContainer gets RX on an ephemeral tree only. Never alter the ACLs of
 * the installed app, a project, the plugin store, or a shared interpreter. */
export function windowsPluginLaunch(exe: string, args: string[], code: string[], stage: string) {
  const helper = ensureWindowsSandboxHelper(daemonConfig.homeDir);
  if (!helper) throw new Error("Windows 插件隔离启动程序不可用");
  const map = new Map<string, string>();
  for (const [i, src] of [exe, ...code].entries()) {
    if (isPathInside(src, stage)) throw new Error("插件目录不得包含隔离临时目录");
    const dest = path.join(stage, String(i), path.basename(src));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(src, dest, { recursive: true, filter: file => {
      if (fs.lstatSync(file).isSymbolicLink()) throw new Error("插件隔离目录不允许链接");
      return true;
    } });
    map.set(src, dest);
  }
  const rewrite = (arg: string) => {
    const prefix = arg.startsWith("--allow-fs-read=") ? "--allow-fs-read=" : "";
    const value = arg.slice(prefix.length);
    for (const [src, dest] of map) {
      if (value === src || value.startsWith(src + path.sep)) return prefix + dest + value.slice(src.length);
    }
    return arg;
  };
  const application = rewrite(exe);
  const command = [application, ...args.map(rewrite)].map(quote).join(" ");
  return { rewrite, executable: helper, args: [
    "--plugin", "--mode", "read-only", "--cwd", stage, "--application", application, "--cmd", command
  ] };
}
