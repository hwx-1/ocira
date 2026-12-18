import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import type { EngineSettings } from "@myagent/protocol-sdk";
import { daemonConfig } from "../config.js";
import type { SandboxedSpawn } from "./seatbelt.js";
import { PROJECT_CONTROL_PATHS } from "./project-control-paths.js";

type Mode = Exclude<EngineSettings["sandbox"]["mode"], "full-access">;
const pinCache = new Map<string, string>();
const overlaps = (a: string, b: string) => {
  const inside = (root: string, child: string) => {
    const rel = path.win32.relative(root, child);
    return rel === "" || !path.win32.isAbsolute(rel) && rel !== ".." && !rel.startsWith("..\\");
  };
  return inside(a, b) || inside(b, a);
};
const toml = (value: string) => JSON.stringify(value);

export function windowsSandboxProfile(mode: Mode, allowNetwork: boolean, roots: readonly string[],
  state: string, scratch: string, protectedPaths: readonly string[] = [], readOnlyPaths: readonly string[] = []): string {
  const denied = new Set([state, ...protectedPaths].map(p => p.toLowerCase()));
  // Explicit filesystem and network profile; do not inherit a user's Codex configuration.
  return [
    'default_permissions = "ocira"',
    'approval_policy = "never"',
    '[windows]', 'sandbox = "elevated"', 'allow_mxc = false',
    '[shell_environment_policy]', 'inherit = "all"',
    '[permissions.ocira.filesystem]', '":root" = "read"',
    ...roots.map(root => `${toml(root)} = "${mode === "workspace-write" ? "write" : "read"}"`),
    `${toml(scratch)} = "write"`,
    ...readOnlyPaths.filter(file => !denied.has(file.toLowerCase())).map(file => `${toml(file)} = "read"`),
    ...[...new Set([state, ...protectedPaths])].map(denied => `${toml(denied)} = "deny"`),
    '[permissions.ocira.network]', `enabled = ${String(allowNetwork)}`, ''
  ].join("\n");
}

/** Opt-in native runtime supplied by the host, never discovered through PATH or project settings. */
function pinnedCodex(): string | undefined {
  if (process.platform !== "win32") return;
  const configured = process.env.OCIRA_WINDOWS_CODEX_EXE;
  const digest = process.env.OCIRA_WINDOWS_CODEX_SHA256?.toLowerCase();
  if (!configured || !/^[a-z]:\\/i.test(configured) || !digest || !/^[0-9a-f]{64}$/.test(digest)) return;
  try {
    const file = fs.realpathSync.native(configured);
    const stat = fs.statSync(file);
    if (!stat.isFile() || path.extname(file).toLowerCase() !== ".exe" || stat.size > 512 * 1024 * 1024) return;
    const key = JSON.stringify([file, stat.size, stat.mtimeMs, stat.ctimeMs, stat.ino]);
    let hash = pinCache.get(key);
    if (!hash) {
      pinCache.clear();
      hash = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
      pinCache.set(key, hash);
    }
    return hash === digest ? file : undefined;
  } catch { return undefined; }
}

export function isWindowsSandboxConfigured(): boolean {
  return !!pinnedCodex() && !!process.env.SystemRoot && path.win32.isAbsolute(process.env.SystemRoot);
}

export function wrapWithWindowsSandbox(command: string, opts: {
  workspaceRoot: string; extraRoots: readonly string[]; mode: Mode; allowNetwork: boolean;
}): SandboxedSpawn & { env: Record<string, string> } {
  const codex = pinnedCodex();
  if (!codex || !isWindowsSandboxConfigured()) throw new Error("需要配置经过校验的官方 Codex Windows 沙箱运行时");
  const systemRoot = fs.realpathSync.native(process.env.SystemRoot!);
  const engineHome = fs.realpathSync.native(daemonConfig.homeDir);
  const db = path.resolve(daemonConfig.dbPath);
  const shell = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  if (!fs.statSync(shell).isFile()) throw new Error("系统 PowerShell 不可用");
  const roots = [...new Set([opts.workspaceRoot, ...opts.extraRoots].map(root => fs.realpathSync.native(root)))];
  const forbidden = [engineHome, db, path.dirname(codex), systemRoot,
    ...(process.env.ProgramFiles ? [process.env.ProgramFiles] : [])];
  for (const root of roots) {
    if (!/^[a-z]:\\/i.test(root) || !fs.statSync(root).isDirectory() ||
        forbidden.some(p => overlaps(p, root)) ||
        path.win32.relative(root, os.homedir()) === "" || !path.win32.relative(path.win32.parse(root).root, root)) {
      throw new Error("工作区与系统、运行时或引擎保护路径重叠");
    }
  }
  // Match the existing Linux rule for project control metadata. Do not follow junctions.
  const metadata = new Map<string, string>();
  if (opts.mode === "workspace-write") {
    for (const root of roots) {
      for (const leaf of PROJECT_CONTROL_PATHS) {
        const entry = path.join(root, leaf);
        const stat = fs.lstatSync(entry, { throwIfNoEntry: false });
        if (!stat) continue;
        if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile()) ||
            path.win32.relative(entry, fs.realpathSync.native(entry)) !== "") {
          throw new Error("工作区保护元数据必须为普通文件或目录");
        }
        metadata.set(entry.toLowerCase(), entry);
      }
    }
    for (const root of roots) {
      if ([...metadata.values()].some(entry => {
        const rel = path.win32.relative(entry, root);
        return rel === "" || !path.win32.isAbsolute(rel) && rel !== ".." && !rel.startsWith("..\\");
      })) throw new Error("不能把受保护项目元数据作为终端根目录");
    }
  }
  // The state contains the authoritative policy. Scratch is deliberately a sibling, not a child.
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-win-sandbox-"));
  const cleanup = () => { try { fs.rmSync(parent, { recursive: true, force: true }); } catch { /* process teardown may still hold handles */ } };
  try {
    const state = path.join(parent, "state");
    const scratch = path.join(parent, "scratch");
    if (roots.some(root => overlaps(root, parent))) throw new Error("沙箱状态目录和工作区重叠");
    fs.mkdirSync(state);
    fs.mkdirSync(scratch);
    fs.writeFileSync(path.join(state, "config.toml"),
      windowsSandboxProfile(opts.mode, opts.allowNetwork, roots, state, scratch, [engineHome, db], [...metadata.values()]), { flag: "wx" });
    const env: Record<string, string> = {
      SystemRoot: systemRoot, WINDIR: systemRoot, PATH: path.join(systemRoot, "System32"),
      TEMP: scratch, TMP: scratch, CODEX_HOME: state, PATHEXT: ".COM;.EXE;.BAT;.CMD"
    };
    for (const name of ["USERPROFILE", "LOCALAPPDATA", "APPDATA", "ProgramData", "USERNAME", "USERDOMAIN"]) {
      if (process.env[name]) env[name] = process.env[name]!;
    }
    // EncodedCommand is an argv encoding for PowerShell; no outer cmd.exe, profile, or shell interpolation.
    const encoded = Buffer.from(command, "utf16le").toString("base64");
    return { file: codex, args: ["sandbox", "windows", "--permission-profile", "ocira", "--cd", roots[0], "--",
      shell, "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], env, cleanup };
  } catch (error) { cleanup(); throw error; }
}
