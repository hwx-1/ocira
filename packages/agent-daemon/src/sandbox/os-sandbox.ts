import type { EngineSettings, SandboxCapabilities } from "@myagent/protocol-sdk";
import { engineSettings } from "../system/settings.js";
import { inspectTerminal } from "./terminal-isolation.js";

/** Capability reporting must use the very same backend and network gate as execution. */
export function getSandboxCapabilities(
  settings: Pick<EngineSettings, "sandbox"> = engineSettings.get()
): SandboxCapabilities {
  return inspectTerminal(settings.sandbox).capabilities;
}
