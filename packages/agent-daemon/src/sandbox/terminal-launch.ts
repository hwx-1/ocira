import type { EngineSettings } from "@myagent/protocol-sdk";
import { daemonConfig } from "../config.js";
import { linuxSandboxEnv, wrapWithLinuxSandbox } from "./linux-sandbox.js";
import { wrapWithSeatbelt, type SandboxedSpawn } from "./seatbelt.js";
import { TERMINAL_ISOLATION_UNAVAILABLE, terminalIsolationUnavailableMessage, type TerminalIsolation } from "./terminal-isolation.js";
import { wrapWithWindowsSandbox } from "./windows-sandbox.js";

/**
 * 传给子 shell 的环境变量白名单：
 * daemon 进程环境里持有模型 API Key 等敏感凭据，不能整体透传给任意命令。
 */
const ENV_WHITELIST = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE",
  "TERM", "TMPDIR", "TZ", "PWD", "OLDPWD", "SHLVL", "_",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY",
  "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME",
  "npm_config_registry", "PNPM_HOME", "NVM_DIR", "VOLTA_HOME", "BUN_INSTALL"
]);

export function buildChildEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string" && ENV_WHITELIST.has(key)) env[key] = value;
  }
  env.TERM = "xterm-color";
  return env;
}

type Profile = Pick<EngineSettings["sandbox"], "mode" | "allowNetwork"> &
  Partial<Pick<EngineSettings["sandbox"], "networkMode" | "extraWritableRoots" | "protectGitDir" | "denySensitiveReads" | "excludeTmpdirEnvVar" | "excludeSlashTmp">>;
export type TerminalLaunch = SandboxedSpawn & { env: Record<string, string>; pipeOnly: boolean };
export interface TerminalLaunchExtra {
  managedProxyPort?: number;
  managedProxyUrl?: string;
}

const nativeBackends = {
  platform: process.platform, linux: wrapWithLinuxSandbox, linuxEnv: linuxSandboxEnv,
  seatbelt: wrapWithSeatbelt, windows: wrapWithWindowsSandbox, childEnv: buildChildEnv
};

/** Single launch boundary for foreground and background. Restricted profiles
 * have no path to a raw shell, even when a backend changes or returns null. */
export function prepareTerminalLaunch(
  isolation: TerminalIsolation, profile: Profile, workspaceRoot: string, extraRoots: string[],
  command: string, requireConfinement = false, backends = nativeBackends, extra?: TerminalLaunchExtra
): TerminalLaunch {
  if (isolation === "unavailable") throw new Error(terminalIsolationUnavailableMessage(profile, backends.platform));
  if (isolation === "unrestricted" &&
      (profile.mode !== "full-access" || requireConfinement) ||
      isolation !== "unrestricted" && profile.mode === "full-access") {
    throw new Error(TERMINAL_ISOLATION_UNAVAILABLE);
  }
  try {
    if (profile.mode !== "full-access") {
      const opts = {
        workspaceRoot, extraRoots, mode: profile.mode, allowNetwork: profile.allowNetwork,
        ...(profile.networkMode ? { networkMode: profile.networkMode } : {}),
        ...(profile.extraWritableRoots?.length ? { extraWritableRoots: profile.extraWritableRoots } : {}),
        ...(profile.protectGitDir !== undefined ? { protectGitDir: profile.protectGitDir } : {}),
        ...(profile.denySensitiveReads !== undefined ? { denySensitiveReads: profile.denySensitiveReads } : {}),
        ...(profile.excludeTmpdirEnvVar !== undefined ? { excludeTmpdirEnvVar: profile.excludeTmpdirEnvVar } : {}),
        ...(profile.excludeSlashTmp !== undefined ? { excludeSlashTmp: profile.excludeSlashTmp } : {}),
        ...(extra?.managedProxyPort !== undefined ? { managedProxyPort: extra.managedProxyPort } : {}),
        ...(extra?.managedProxyUrl ? { managedProxyUrl: extra.managedProxyUrl } : {})
      };
      if (isolation === "linux") {
        const wrapped = backends.linux(command, {
          ...opts, protectedRoots: [daemonConfig.homeDir, daemonConfig.dbPath]
        });
        return { ...wrapped, env: wrapped.envOverride ?? backends.linuxEnv(), pipeOnly: true };
      }
      if (isolation === "windows") return { ...backends.windows(command, opts), pipeOnly: true };
      if (isolation === "seatbelt") {
        const wrapped = backends.seatbelt(process.env.SHELL || "/bin/zsh", ["-lc", command], {
          ...opts, protectedRoots: [daemonConfig.homeDir, daemonConfig.dbPath]
        });
        if (wrapped) {
          const baseEnv = wrapped.envOverride ?? backends.childEnv();
          const env = extra?.managedProxyUrl
            ? { ...baseEnv, HTTP_PROXY: extra.managedProxyUrl, HTTPS_PROXY: extra.managedProxyUrl, http_proxy: extra.managedProxyUrl, https_proxy: extra.managedProxyUrl }
            : baseEnv;
          return { ...wrapped, env, pipeOnly: false };
        }
      }
      throw new Error(TERMINAL_ISOLATION_UNAVAILABLE);
    }
    const windows = backends.platform === "win32";
    // GUI launches and services need not inherit SHELL. Linux does not require zsh.
    const defaultShell = process.env.SHELL?.trim() || (backends.platform === "darwin" ? "/bin/zsh" : "/bin/sh");
    return { file: windows ? "powershell.exe" : defaultShell,
      args: [windows ? "-Command" : "-lc", command], env: backends.childEnv(), pipeOnly: false, cleanup: () => {} };
  } catch (error) {
    if (error instanceof Error && error.message === TERMINAL_ISOLATION_UNAVAILABLE) throw error;
    throw new Error(`[Security] 终端隔离配置失败，命令未执行：${String(error)}`, { cause: error });
  }
}
