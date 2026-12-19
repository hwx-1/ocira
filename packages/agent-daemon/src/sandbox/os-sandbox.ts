import os from "node:os";
import type { EngineSettings, SandboxCapabilities } from "@myagent/protocol-sdk";
import { daemonConfig } from "../config.js";
import { engineSettings } from "../system/settings.js";
import { buildSandboxEnv } from "./env-policy.js";
import { DEFAULT_PROTECTED_SUBPATH_NAMES, resolveEffectiveNetworkMode } from "./protected-subpaths.js";
import { probeSeatbelt, wrapWithSeatbelt, type SandboxedSpawn } from "./seatbelt.js";
import { isLinuxSandboxAvailable, probeLinuxSandbox, wrapWithLinuxSandbox } from "./linux-sandbox.js";
import { probeWindowsSandbox, wrapWithWindowsSandbox } from "./windows-sandbox.js";

/**
 * 统一跨操作系统 OS 沙箱调度层（对标 OpenAI Codex 三端沙箱矩阵）：
 * - macOS:   Seatbelt (sandbox-exec) + 保护子路径 (.git / .myagent / .ocira) + 敏感读保护 + 内核级代理锁定/断网
 * - Linux:   Bubblewrap (user/pid/ipc/uts/mount + --unshare-net) + Seccomp-BPF 系统调用过滤 + 保护子路径 --ro-bind
 * - Windows: 受限 Token (禁 Admin SID + Low-IL + 退出恢复 ACL) + Job Object (4GiB/64进程/UI限制) + AppContainer 断网 或 WSL2 + bwrap
 *
 * 三端在 `read-only` 与 `workspace-write` 档位下无论审批策略为何均统一启用经探针验证的 OS 级沙箱；
 * 无法通过探针验证时严格 fail-closed，不宣称已隔离。
 */

export function getSandboxCapabilities(
  settings: Pick<EngineSettings, "sandbox"> = engineSettings.get()
): SandboxCapabilities {
  const platform = os.platform();
  const { mode, windowsBackend, protectGitDir, denySensitiveReads } = settings.sandbox;
  const networkMode = resolveEffectiveNetworkMode(settings.sandbox);
  const effectiveAllowNetwork = networkMode !== "off";
  const protectedSubpaths =
    mode === "full-access"
      ? []
      : protectGitDir === false
        ? DEFAULT_PROTECTED_SUBPATH_NAMES.filter((name) => name !== ".git")
        : [...DEFAULT_PROTECTED_SUBPATH_NAMES];

  if (mode === "full-access") {
    return {
      platform,
      backend: "none",
      confined: false,
      networkIsolation: false,
      networkMode: "full",
      readDenyProtected: false,
      seccompEnabled: false,
      protectedSubpaths: [],
      probePassed: true,
      detail: "当前处于完全访问模式（full-access），已关闭 OS 级沙箱"
    };
  }

  if (platform === "darwin") {
    const probe = probeSeatbelt();
    return {
      platform,
      backend: probe.available ? "seatbelt" : "none",
      confined: probe.available,
      networkIsolation: probe.available && (networkMode === "off" || networkMode === "restricted"),
      networkMode,
      readDenyProtected: probe.available && denySensitiveReads !== false,
      seccompEnabled: false,
      protectedSubpaths: probe.available ? protectedSubpaths : [],
      probePassed: probe.available,
      detail: probe.detail
    };
  }

  if (platform === "linux") {
    const probe = probeLinuxSandbox(effectiveAllowNetwork);
    return {
      platform,
      backend: probe.available ? "linux-bwrap" : "none",
      confined: probe.available,
      networkIsolation: probe.available && networkMode === "off",
      networkMode,
      // Linux bwrap 本身不挂载用户家目录（仅挂载系统运行时与授权项目），天然阻断 ~/.ssh / ~/.aws 读取
      readDenyProtected: probe.available,
      seccompEnabled: probe.available && probe.seccompEnabled,
      protectedSubpaths: probe.available ? protectedSubpaths : [],
      probePassed: probe.available,
      detail: probe.detail
    };
  }

  if (platform === "win32") {
    const probe = probeWindowsSandbox({
      allowNetwork: effectiveAllowNetwork,
      backend: windowsBackend,
      helperCacheDir: daemonConfig.homeDir
    });
    return {
      platform,
      backend: probe.backend,
      confined: probe.available,
      networkIsolation: probe.available && probe.networkIsolated,
      networkMode,
      readDenyProtected: probe.available && (probe.backend === "windows-wsl2" || denySensitiveReads !== false),
      seccompEnabled: false,
      protectedSubpaths: probe.available ? protectedSubpaths : [],
      probePassed: probe.available,
      detail: probe.detail
    };
  }

  return {
    platform,
    backend: "none",
    confined: false,
    networkIsolation: false,
    networkMode,
    readDenyProtected: false,
    seccompEnabled: false,
    protectedSubpaths: [],
    probePassed: false,
    detail: `平台 ${platform} 暂无原生 OS 沙箱后端，回退至策略层人工审批`
  };
}

/**
 * 当前平台与配置下是否具备经探针验证的 OS 终端隔离能力。
 */
export function isOsSandboxConfined(
  settings: Pick<EngineSettings, "sandbox"> = engineSettings.get()
): boolean {
  return getSandboxCapabilities(settings).confined;
}

export interface WrapOsSandboxParams {
  command: string;
  shell: string;
  shellArgs: string[];
  workspaceRoot: string;
  extraRoots?: string[];
  settings?: Pick<EngineSettings, "sandbox">;
  protectedRoots?: readonly string[];
  /** networkMode="restricted" 时本地托管过滤代理端口与 URL */
  managedProxyPort?: number;
  managedProxyUrl?: string;
}

/**
 * 为命令构造当前平台对应的 OS 级沙箱启动封装；
 * - full-access 模式返回 null；
 * - 平台探针不可用时返回 null（调用方若要求强制隔离需 fail-closed 拒绝启动）。
 */
export function wrapCommandInOsSandbox(params: WrapOsSandboxParams): SandboxedSpawn | null {
  const settings = params.settings ?? engineSettings.get();
  const {
    mode,
    windowsBackend,
    protectGitDir,
    denySensitiveReads,
    extraWritableRoots,
    excludeTmpdirEnvVar,
    excludeSlashTmp
  } = settings.sandbox;
  if (mode === "full-access") return null;

  const networkMode = resolveEffectiveNetworkMode(settings.sandbox);
  const effectiveAllowNetwork = networkMode !== "off";
  const protectedRoots = params.protectedRoots ?? [daemonConfig.homeDir, daemonConfig.dbPath];
  const platform = os.platform();

  if (platform === "darwin") {
    const wrapped = wrapWithSeatbelt(params.shell, params.shellArgs, {
      workspaceRoot: params.workspaceRoot,
      extraRoots: params.extraRoots,
      extraWritableRoots,
      mode,
      allowNetwork: effectiveAllowNetwork,
      networkMode,
      managedProxyPort: params.managedProxyPort,
      protectedRoots,
      protectGitDir,
      denySensitiveReads,
      excludeTmpdirEnvVar,
      excludeSlashTmp
    });
    if (!wrapped) return null;
    wrapped.envOverride = buildSandboxEnv({
      backend: "seatbelt",
      mode,
      networkMode,
      managedProxyUrl: params.managedProxyUrl
    });
    return wrapped;
  }

  if (platform === "linux") {
    if (!isLinuxSandboxAvailable(effectiveAllowNetwork)) return null;
    return wrapWithLinuxSandbox(params.command, {
      workspaceRoot: params.workspaceRoot,
      extraRoots: params.extraRoots,
      extraWritableRoots,
      mode,
      allowNetwork: effectiveAllowNetwork,
      networkMode,
      managedProxyUrl: params.managedProxyUrl,
      protectedRoots,
      protectGitDir,
      excludeSlashTmp
    });
  }

  if (platform === "win32") {
    try {
      return wrapWithWindowsSandbox(params.command, {
        workspaceRoot: params.workspaceRoot,
        extraRoots: params.extraRoots,
        extraWritableRoots,
        mode,
        allowNetwork: effectiveAllowNetwork,
        networkMode,
        managedProxyUrl: params.managedProxyUrl,
        protectedRoots,
        protectGitDir,
        denySensitiveReads,
        excludeTmpdirEnvVar,
        backend: windowsBackend,
        helperCacheDir: daemonConfig.homeDir
      });
    } catch {
      return null;
    }
  }

  return null;
}
