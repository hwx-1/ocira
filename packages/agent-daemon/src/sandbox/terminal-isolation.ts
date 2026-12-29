import { isDeepStrictEqual } from "node:util";
import type { EngineSettings, SandboxCapabilities } from "@myagent/protocol-sdk";
import { probeLinuxSandbox } from "./linux-sandbox.js";
import { isWindowsSandboxConfigured } from "./windows-sandbox.js";
import { probeSeatbelt } from "./seatbelt.js";
import { DEFAULT_PROTECTED_SUBPATH_NAMES, resolveEffectiveNetworkMode } from "./protected-subpaths.js";

type Profile = EngineSettings["sandbox"];
export type TerminalProfile = Pick<Profile, "mode" | "allowNetwork"> & Partial<Profile>;
export type TerminalIsolation = "unrestricted" | "linux" | "windows" | "seatbelt" | "unavailable";

export const terminalBackends = {
  linux: "linux-bwrap", windows: "windows-restricted-token", seatbelt: "seatbelt"
} as const;

interface Probe {
  available: boolean;
  detail: string;
  seccompEnabled?: boolean;
}
interface Probes {
  platform: NodeJS.Platform;
  linux: (network: boolean) => Probe;
  mac: () => Probe;
  windows: () => Probe;
}

const nativeProbes: Probes = {
  platform: process.platform, linux: probeLinuxSandbox, mac: probeSeatbelt,
  windows() {
    // The desktop terminal only trusts the host-pinned runner. The plugin
    // helper and the experimental WSL probe do not attest to this launch.
    const available = isWindowsSandboxConfigured();
    return { available, detail: available ? "已校验宿主配置的 Windows 沙箱运行时" : "未配置可信的 Windows 沙箱运行时" };
  }
};

export const TERMINAL_ISOLATION_UNAVAILABLE =
  "[Security] 当前平台或环境无法提供所选档位的系统终端沙箱，命令未执行。人工审批不会替代系统隔离。";

export function terminalIsolationUnavailableMessage(
  profile: TerminalProfile, platform: NodeJS.Platform = process.platform
): string {
  const network = resolveEffectiveNetworkMode(profile);
  if (network === "restricted" && platform !== "darwin") {
    return TERMINAL_ISOLATION_UNAVAILABLE + "此后端无法强制所有出站连接经过域名过滤代理。";
  }
  switch (platform) {
    case "win32":
      return TERMINAL_ISOLATION_UNAVAILABLE + "请检查宿主配置的官方 Windows 沙箱运行时及其 SHA-256。";
    case "linux":
      return TERMINAL_ISOLATION_UNAVAILABLE + (network === "off"
        ? "请检查系统 bubblewrap 是否可用，以及宿主是否允许创建用户和网络命名空间。"
        : "请检查系统 bubblewrap 是否可用，以及宿主是否允许创建用户命名空间。");
    case "darwin":
      return TERMINAL_ISOLATION_UNAVAILABLE + "请检查系统 Seatbelt 是否可用。";
    default:
      return TERMINAL_ISOLATION_UNAVAILABLE + "此平台未提供受支持的受限终端后端。";
  }
}

/** One decision for capability RPCs, approval and the last check before spawn.
 * Proxy environment variables alone do not enforce a network boundary. */
export function inspectTerminal(profile: TerminalProfile, probes: Probes = nativeProbes): {
  isolation: TerminalIsolation;
  capabilities: SandboxCapabilities;
} {
  const { platform } = probes;
  const full = profile.mode === "full-access";
  const networkMode = full ? "full" : resolveEffectiveNetworkMode(profile);
  const base: SandboxCapabilities = {
    platform, backend: "none", networkMode, confined: false, networkIsolation: false,
    readDenyProtected: false, seccompEnabled: false, protectedSubpaths: [], probePassed: full,
    detail: full ? "完全访问模式（full-access），已关闭 OS 级沙箱" : terminalIsolationUnavailableMessage(profile, platform)
  };
  if (full) return { isolation: "unrestricted", capabilities: base };

  let isolation: TerminalIsolation;
  let probe: Probe;
  if (platform === "darwin") {
    isolation = "seatbelt";
    probe = probes.mac();
  } else if (platform === "linux" && networkMode !== "restricted") {
    isolation = "linux";
    probe = probes.linux(networkMode === "full");
  } else if (platform === "win32" && networkMode !== "restricted") {
    isolation = "windows";
    probe = probes.windows();
  } else {
    return { isolation: "unavailable", capabilities: base };
  }
  if (!probe.available) return { isolation: "unavailable", capabilities: { ...base, detail: probe.detail } };
  return {
    isolation,
    capabilities: {
      ...base, confined: true, probePassed: true, detail: probe.detail,
      backend: terminalBackends[isolation],
      networkIsolation: networkMode !== "full",
      seccompEnabled: probe.seccompEnabled === true,
      readDenyProtected: profile.denySensitiveReads !== false,
      protectedSubpaths: DEFAULT_PROTECTED_SUBPATH_NAMES.filter(name => name !== ".git" || profile.protectGitDir !== false)
    }
  };
}

export function terminalIsolation(profile: TerminalProfile, probes?: Probes): TerminalIsolation {
  return inspectTerminal(profile, probes).isolation;
}

// Include future sandbox controls by default. Chat asset preferences don't
// affect shell authority. Settings are replaced as a unit on reload.
function terminalPolicy({ autoSaveChatAssets: _, ...profile }: TerminalProfile) {
  return { ...profile, networkMode: resolveEffectiveNetworkMode(profile) };
}

export function sameTerminalProfile(a: TerminalProfile, b: TerminalProfile): boolean {
  return a === b || isDeepStrictEqual(terminalPolicy(a), terminalPolicy(b));
}
