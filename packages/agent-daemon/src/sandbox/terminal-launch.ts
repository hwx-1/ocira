import { daemonConfig } from "../config.js";
import { buildSandboxEnv } from "./env-policy.js";
import { linuxSandboxEnv, wrapWithLinuxSandbox } from "./linux-sandbox.js";
import { realpathOrResolve, resolveEffectiveNetworkMode } from "./protected-subpaths.js";
import { wrapWithSeatbelt } from "./seatbelt.js";
import {
  TERMINAL_ISOLATION_UNAVAILABLE, terminalBackends, terminalIsolationUnavailableMessage,
  type TerminalIsolation, type TerminalProfile
} from "./terminal-isolation.js";
import { wrapWithWindowsSandbox } from "./windows-sandbox.js";

export function buildChildEnv(): Record<string, string> {
  return buildSandboxEnv();
}

export interface SandboxedSpawn {
  file: string;
  args: string[];
  cleanup: () => void;
  /** 实际生效的 OS 沙箱后端标识 */
  backend?: "seatbelt" | "linux-bwrap" | "windows-restricted-token" | "windows-wsl2";
  /** 当前沙箱实例是否提供了可核验的网络隔离（含断网或内核锁定托管代理） */
  networkIsolated?: boolean;
  /** Linux bwrap --seccomp 使用的额外文件描述符（fd 3） */
  extraFd?: number;
  /** 沙箱覆盖后的受限环境变量（如 Linux bwrap / Windows 隔离临时目录 / 托管代理） */
  envOverride?: Record<string, string>;
}

export type TerminalLaunch = SandboxedSpawn & { env: Record<string, string>; pipeOnly: boolean };
export interface TerminalProxy {
  port: number;
  proxyUrl: string;
}

const nativeBackends = {
  platform: process.platform, linux: wrapWithLinuxSandbox, linuxEnv: linuxSandboxEnv,
  seatbelt: wrapWithSeatbelt, windows: wrapWithWindowsSandbox, childEnv: buildChildEnv
};

function configuredShell(platform: NodeJS.Platform) {
  return process.env.SHELL?.trim() || (platform === "darwin" ? "/bin/zsh" : "/bin/sh");
}

/** Expose only known shell names. Never inject a user-supplied path into a prompt. */
export function terminalSessionHint() {
  if (process.platform !== "darwin") return "";
  const shell = configuredShell(process.platform).split("/").at(-1);
  return shell === "zsh" || shell === "bash"
    ? `本机工具使用 ${shell} -lc。核验新交互终端时使用相同的 ${shell} -lic 运行一条只读查询，勿切换到其他 shell。`
    : "";
}

/** Only this function translates the selected policy into executable arguments. */
export function prepareTerminalLaunch(
  isolation: TerminalIsolation, profile: TerminalProfile, workspaceRoot: string, extraRoots: string[],
  command: string, requireConfinement = false, backends = nativeBackends, proxy?: TerminalProxy
): TerminalLaunch {
  if (isolation === "unavailable") throw new Error(terminalIsolationUnavailableMessage(profile, backends.platform));
  const shell = configuredShell(backends.platform);
  if (profile.mode === "full-access") {
    if (isolation !== "unrestricted" || requireConfinement) throw new Error(TERMINAL_ISOLATION_UNAVAILABLE);
    const windows = backends.platform === "win32";
    return {
      file: windows ? "powershell.exe" : shell, args: [windows ? "-Command" : "-lc", command],
      env: backends.childEnv(), pipeOnly: false, cleanup: () => {}
    };
  }
  if (isolation === "unrestricted") throw new Error(TERMINAL_ISOLATION_UNAVAILABLE);
  const networkMode = resolveEffectiveNetworkMode(profile);
  if (networkMode === "restricted" && (isolation !== "seatbelt" || !proxy?.proxyUrl ||
      !Number.isInteger(proxy.port) || proxy.port < 1 || proxy.port > 65535)) {
    throw new Error("[Security] 无法强制使用受限网络代理，命令未执行");
  }
  const engineHome = realpathOrResolve(daemonConfig.homeDir);
  const protectedRoots = [engineHome];
  if (daemonConfig.dbPath !== ":memory:") {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) protectedRoots.push(daemonConfig.dbPath + suffix);
  }
  const options = {
    workspaceRoot, extraRoots, mode: profile.mode, networkMode, allowNetwork: networkMode !== "off",
    extraWritableRoots: profile.extraWritableRoots, engineHome, protectedRoots,
    protectGitDir: profile.protectGitDir, denySensitiveReads: profile.denySensitiveReads,
    excludeTmpdirEnvVar: profile.excludeTmpdirEnvVar, excludeSlashTmp: profile.excludeSlashTmp
  };
  let wrapped: SandboxedSpawn | null = null;
  try {
    switch (isolation) {
      case "linux":
        wrapped = backends.linux(command, options);
        break;
      case "windows":
        wrapped = backends.windows(command, { ...options, requirePinnedRuntime: true });
        break;
      case "seatbelt":
        wrapped = backends.seatbelt(shell, ["-lc", command], { ...options, managedProxyPort: proxy?.port });
        break;
    }
    if (!wrapped || wrapped.backend !== terminalBackends[isolation] ||
        (isolation === "windows" && !wrapped.envOverride) ||
        (networkMode !== "full" && !wrapped.networkIsolated)) {
      throw new Error(TERMINAL_ISOLATION_UNAVAILABLE);
    }
    const env = buildSandboxEnv({
      baseEnv: wrapped.envOverride ?? (isolation === "linux" ? backends.linuxEnv() : undefined),
      backend: wrapped.backend, mode: profile.mode, networkMode, managedProxyUrl: proxy?.proxyUrl
    });
    return { ...wrapped, env, pipeOnly: isolation !== "seatbelt" };
  } catch (error) {
    wrapped?.cleanup();
    if (error instanceof Error && error.message === TERMINAL_ISOLATION_UNAVAILABLE) throw error;
    throw new Error(`[Security] 终端隔离配置失败，命令未执行：${String(error)}`, { cause: error });
  }
}
