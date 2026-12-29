import { captureDirectory, sameDirectory } from "./runtime/directory.js";
import type { EngineSettings } from "@myagent/protocol-sdk";
import path from "node:path";
import { engineSettings } from "../system/settings.js";
import { currentSandboxInstance } from "./runtime/instance-pool.js";
import { SandboxNetworkProxy } from "./network-proxy.js";
import { resolveEffectiveNetworkMode } from "./protected-subpaths.js";
import { sameTerminalProfile, terminalIsolation, terminalIsolationUnavailableMessage, type TerminalProfile } from "./terminal-isolation.js";
import { prepareTerminalLaunch, type TerminalLaunch, type TerminalProxy } from "./terminal-launch.js";

export const TERMINAL_POLICY_CHANGED = "[Security] 等待审批或启动期间权限已变化，请在当前档位重新发起命令";

/** Capture the actual directories before crossing the approval/async boundary. */
export function captureTerminalRoots(profile: TerminalProfile, cwd: string, extraRoots: string[]) {
  const writable = profile.mode === "workspace-write" ? (profile.extraWritableRoots ?? []) : [];
  const configured = writable.map(root => root.trim()).filter(Boolean).map(root => {
    if (!path.isAbsolute(root)) throw new Error("附加可写目录必须是绝对路径");
    return captureDirectory(root);
  });
  return { primary: captureDirectory(cwd), extra: extraRoots.map(captureDirectory), configured };
}

export interface TerminalRequest {
  profile: TerminalProfile;
  roots: ReturnType<typeof captureTerminalRoots>;
  command: string;
  signal?: AbortSignal;
  requireConfinement?: boolean;
  /** Check the approval context again after proxy startup. Must be synchronous. */
  validateApproval?: (live: EngineSettings) => void;
}

/** Resources are owned until the process exits, including for detached jobs.
 * The consumer must start synchronously and resolve only after an exit receipt. */
export async function withTerminalSession<T>(
  request: TerminalRequest,
  run: (launch: TerminalLaunch, cwd: string) => Promise<T>
): Promise<T> {
  const { profile, roots, command, signal, requireConfinement } = request;
  signal?.throwIfAborted();
  const isolation = terminalIsolation(profile);
  if (isolation === "unavailable") throw new Error(terminalIsolationUnavailableMessage(profile));
  let proxy: SandboxNetworkProxy | undefined;
  let endpoint: TerminalProxy | undefined;
  let launch: TerminalLaunch | undefined;
  try {
    if (isolation !== "unrestricted" && resolveEffectiveNetworkMode(profile) === "restricted") {
      proxy = new SandboxNetworkProxy({
        allowedDomains: [...(profile.allowedDomains ?? [])], blockedDomains: [...(profile.blockedDomains ?? [])]
      });
      try { endpoint = await proxy.start(); }
      catch (error) { throw new Error(`[Security] 受限网络代理启动失败，命令未执行：${String(error)}`, { cause: error }); }
    }
    signal?.throwIfAborted();
    const live = engineSettings.get();
    if (!sameTerminalProfile(profile, live.sandbox)) throw new Error(TERMINAL_POLICY_CHANGED);
    request.validateApproval?.(live);
    for (const original of [roots.primary, ...roots.extra, ...roots.configured]) {
      if (!sameDirectory(original)) {
        throw new Error("[Security] 授权目录已变化，命令未执行");
      }
    }
    launch = prepareTerminalLaunch(isolation, { ...profile, extraWritableRoots: roots.configured.map(r => r.real) },
      roots.primary.real, roots.extra.map(r => r.real), command, requireConfinement, undefined, endpoint);
    signal?.throwIfAborted();
    const instance = currentSandboxInstance();
    if (instance) launch.env.OCIRA_SANDBOX_INSTANCE_ID = instance.id;
    return await run(launch, roots.primary.real);
  } finally {
    try { launch?.cleanup(); } finally { await proxy?.stop(); }
  }
}
