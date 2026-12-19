import type { EngineSettings } from "@myagent/protocol-sdk";
import { isLinuxSandboxAvailable } from "./linux-sandbox.js";
import { isWindowsSandboxConfigured } from "./windows-sandbox.js";
import { isSeatbeltAvailable } from "./seatbelt.js";

type Profile = EngineSettings["sandbox"];
export type TerminalIsolation = "unrestricted" | "linux" | "windows" | "seatbelt" | "unavailable";

/** Approval and OS isolation are independent. No wrapper means no launch
 * for a restricted profile, including after a manually approved request. */
export function terminalIsolation(
  profile: Pick<Profile, "mode" | "allowNetwork">,
  backend: { platform: NodeJS.Platform; linux: (network: boolean) => boolean; mac: () => boolean; windows?: () => boolean } = { platform: process.platform, linux: isLinuxSandboxAvailable, mac: isSeatbeltAvailable, windows: isWindowsSandboxConfigured }
): TerminalIsolation {
  if (profile.mode === "full-access") return "unrestricted";
  if (backend.platform === "linux" && backend.linux(profile.allowNetwork)) return "linux";
  if (backend.platform === "darwin" && backend.mac()) return "seatbelt";
  if (backend.platform === "win32" && backend.windows?.()) return "windows";
  return "unavailable";
}

export const sameTerminalProfile = (a: Pick<Profile, "mode" | "allowNetwork">, b: Pick<Profile, "mode" | "allowNetwork">) =>
  a.mode === b.mode && a.allowNetwork === b.allowNetwork;

export const TERMINAL_ISOLATION_UNAVAILABLE =
  "[Security] 当前平台或环境无法提供所选档位的系统终端沙箱，命令未执行。人工审批不会替代系统隔离。";


/** A failed probe never changes the saved profile or grants a less restrictive launch. */
export function terminalIsolationUnavailableMessage(
  profile: Pick<Profile, "mode" | "allowNetwork">, platform: NodeJS.Platform = process.platform
): string {
  if (profile.mode === "full-access") return TERMINAL_ISOLATION_UNAVAILABLE;
  let hint: string;
  switch (platform) {
    case "win32":
      hint = "请检查宿主是否已配置受信的官方 Windows 沙箱运行时，并核对 SHA-256。";
      break;
    case "linux":
      hint = profile.allowNetwork
        ? "请检查系统 bubblewrap 是否可用，以及宿主是否允许创建用户命名空间。"
        : "请检查系统 bubblewrap 是否可用，以及宿主是否允许创建用户和网络命名空间。";
      break;
    case "darwin":
      hint = "请检查系统 Seatbelt 是否可用。";
      break;
    default:
      hint = "此平台未提供受支持的受限终端后端。";
  }
  return TERMINAL_ISOLATION_UNAVAILABLE + hint;
}
