import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { SandboxNetworkMode } from "@myagent/protocol-sdk";
import type { SandboxMode } from "../config.js";
import {
  collectProtectedSubpaths,
  collectSensitiveReadPaths,
  isPathInside,
  realpathOrResolve
} from "./protected-subpaths.js";

/**
 * macOS Seatbelt（sandbox-exec）OS 级沙箱（对标 OpenAI Codex `seatbelt.rs` + `seatbelt_base_policy.sbpl`）。
 *
 * 核心内核边界：
 * - deny-by-default 基线策略，禁止剪贴板 / 窗口服务 / 辅助功能注入等敏感 Mach 服务；
 * - `read-only` 禁止一切文件写入（终端设备除外）；
 * - `workspace-write` 仅放行工作区 + 附加可写根 + 可选临时目录，并用 `require-not` + 尾部显式 `deny file-write*`
 *   保护 `.git`（含 worktree gitdir）、`.myagent`、`.ocira`、`.codex`、`.agents` 与引擎数据目录；
 * - 敏感凭据读保护（`denySensitiveReads`，默认开启）：显式 `deny file-read-data` 阻断读取
 *   `~/.ssh` / `~/.aws` / `~/.gnupg` / `~/.kube` / `~/.npmrc` / 引擎密钥与数据库；
 * - 三档网络策略：
 *   - `full`：`(allow network*)`
 *   - `restricted`：仅放行 `(allow network-outbound (remote ip "localhost:<proxyPort>"))`，内核强制所有出站流量经过托管过滤代理
 *   - `off`：完全断网（不放行任何 network 规则）。
 *
 * 不支持的平台返回 null；受限档位的调用方必须拒绝启动。
 */

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

let seatbeltProbeCache: { time: number; available: boolean; detail: string } | null = null;

export function probeSeatbelt(): { available: boolean; detail: string } {
  if (os.platform() !== "darwin") {
    return { available: false, detail: "非 macOS 平台" };
  }
  if (seatbeltProbeCache && Date.now() - seatbeltProbeCache.time < 30_000) {
    return { available: seatbeltProbeCache.available, detail: seatbeltProbeCache.detail };
  }
  if (!fs.existsSync(SANDBOX_EXEC)) {
    const res = { available: false, detail: "未找到 /usr/bin/sandbox-exec" };
    seatbeltProbeCache = { time: Date.now(), ...res };
    return res;
  }
  try {
    const probe = spawnSync(
      SANDBOX_EXEC,
      ["-p", "(version 1)(deny default)(allow process-exec)(allow file-read*)(allow sysctl-read)(allow mach-lookup)", "/usr/bin/true"],
      { stdio: "ignore", timeout: 2_000 }
    );
    const available = probe.status === 0;
    const detail = available
      ? "macOS Seatbelt 内核沙箱已验证可用"
      : `sandbox-exec 探针退出码 ${probe.status ?? "unknown"}`;
    seatbeltProbeCache = { time: Date.now(), available, detail };
    return { available, detail };
  } catch (err) {
    const detail = `sandbox-exec 探针失败: ${err instanceof Error ? err.message : String(err)}`;
    seatbeltProbeCache = { time: Date.now(), available: false, detail };
    return { available: false, detail };
  }
}

export function isSeatbeltAvailable(): boolean {
  return probeSeatbelt().available;
}

/** Seatbelt profile 字符串字面量转义（拦截控制字符并转义反斜杠与双引号） */
function sbEscape(p: string): string {
  if (/[\x00-\x1f\x7f]/.test(p)) {
    throw new Error(`Seatbelt 路径包含非法控制字符: ${JSON.stringify(p)}`);
  }
  return p.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export interface SeatbeltProfileOptions {
  workspaceRoot: string;
  /** 附加根（多根工作区）：与主根同等放行写权限 */
  extraRoots?: string[];
  /** 用户配置的额外可写根目录（对标 Codex writable_roots） */
  extraWritableRoots?: readonly string[];
  mode: Exclude<SandboxMode, "full-access">;
  allowNetwork: boolean;
  /** 精细网络模式（未传时按 allowNetwork 推断） */
  networkMode?: SandboxNetworkMode;
  /** networkMode="restricted" 时本地托管过滤代理监听的 loopback 端口 */
  managedProxyPort?: number;
  /** 引擎数据目录等需要绝对禁写的保护路径 */
  protectedRoots?: readonly string[];
  /** 是否将工作区内的 .git 保护为只读（默认 true，对标 Codex） */
  protectGitDir?: boolean;
  /** 是否阻断读取 ~/.ssh / ~/.aws / ~/.gnupg / 引擎凭据（默认 true） */
  denySensitiveReads?: boolean;
  /** 是否排除 $TMPDIR（对标 Codex exclude_tmpdir_env_var） */
  excludeTmpdirEnvVar?: boolean;
  /** 是否排除 /tmp 与 /private/tmp（对标 Codex exclude_slash_tmp） */
  excludeSlashTmp?: boolean;
  /** 单元测试可覆盖的 homeDir */
  homeDir?: string;
}

export function buildSeatbeltProfile(opts: SeatbeltProfileOptions): string {
  const workspace = realpathOrResolve(opts.workspaceRoot);
  const extras = (opts.extraRoots ?? []).map((root) => realpathOrResolve(root));
  const configuredWritable = (opts.extraWritableRoots ?? [])
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) => realpathOrResolve(r));
  const tmpDir = realpathOrResolve(os.tmpdir());
  const networkMode: SandboxNetworkMode = opts.networkMode ?? (opts.allowNetwork ? "full" : "off");

  // 终端与基础设备：node-pty 下 shell 需要写 /dev/ttysN 才能回显输出
  const lines: string[] = [
    "(version 1)",
    "(deny default)",
    "(allow process-exec)",
    "(allow process-fork)",
    "(allow signal (target same-sandbox))",
    "(allow file-read*)",
    "(allow sysctl-read)",
    // 对标 Codex seatbelt_base_policy.sbpl：放行基础 POSIX/系统 Mach 服务，显式阻断剪贴板与 GUI/辅助功能注入
    "(allow mach-lookup)",
    '(deny mach-lookup (global-name "com.apple.pasteboard.1") (global-name "com.apple.windowserver.active") (global-name "com.apple.coreservices.launchservicesd") (global-name-prefix "com.apple.accessibility."))',
    "(allow ipc-posix-shm)",
    '(allow file-write-data (literal "/dev/null") (literal "/dev/dtracehelper"))',
    '(allow file-ioctl (literal "/dev/dtracehelper") (literal "/dev/null"))',
    '(allow file-write* (regex #"^/dev/ttys[0-9]+$"))',
    '(allow file-ioctl (regex #"^/dev/ttys[0-9]+$"))'
  ];

  // 三档网络隔离：full / restricted（内核锁定仅可连本地托管代理端口）/ off（全断）
  if (networkMode === "full") {
    lines.push("(allow network*)");
  } else if (networkMode === "restricted" && opts.managedProxyPort && opts.managedProxyPort > 0) {
    lines.push("(allow system-socket)");
    lines.push(`(allow network-outbound (remote ip "localhost:${Math.floor(opts.managedProxyPort)}"))`);
  }

  const projectRoots = [...new Set([workspace, ...extras])];

  // 敏感凭据读保护（~/.ssh / ~/.aws / ~/.gnupg / ~/.kube / 引擎凭据与 DB）：
  // 使用 file-read-data 禁止读文件内容与列目录，同时保留 stat 遍历不破坏父目录 realpath
  if (opts.denySensitiveReads !== false) {
    const sensitiveReads = collectSensitiveReadPaths({
      workspaceRoots: [...projectRoots, ...configuredWritable],
      protectedRoots: opts.protectedRoots,
      homeDir: opts.homeDir
    });
    for (const secretPath of sensitiveReads) {
      lines.push(`(deny file-read-data (subpath "${sbEscape(secretPath)}"))`);
      lines.push(`(deny file-write* (subpath "${sbEscape(secretPath)}"))`);
    }
  }

  if (opts.mode === "workspace-write") {
    const protectedInfo = collectProtectedSubpaths({
      writableRoots: [...projectRoots, ...configuredWritable],
      protectedRoots: opts.protectedRoots,
      protectGitDir: opts.protectGitDir
    });
    const writableCandidates = [...projectRoots, ...configuredWritable];
    if (!opts.excludeTmpdirEnvVar) writableCandidates.push(tmpDir);
    if (!opts.excludeSlashTmp) writableCandidates.push("/private/tmp");
    const writableRoots = [...new Set(writableCandidates)];

    for (const root of writableRoots) {
      // 若保护路径落在当前可写根内，用 require-all + require-not 精确抠除，并在末尾追加显式 deny
      const carved = protectedInfo.paths.filter((p) => isPathInside(root, p));
      if (carved.length === 0) {
        lines.push(`(allow file-write* (subpath "${sbEscape(root)}"))`);
      } else {
        const excludes = carved.map((p) => `(require-not (subpath "${sbEscape(p)}"))`).join(" ");
        lines.push(`(allow file-write* (require-all (subpath "${sbEscape(root)}") ${excludes}))`);
      }
    }
    // Seatbelt 最后匹配优先：再显式 deny 全部保护子路径（含 .git / .myagent / .ocira / 引擎数据目录）
    for (const p of protectedInfo.paths) {
      lines.push(`(deny file-write* (subpath "${sbEscape(p)}"))`);
    }
  }

  return lines.join("\n") + "\n";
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

/**
 * 将 shell 启动命令包装进 sandbox-exec。
 * 返回 null 表示不启用 OS 沙箱（full-access 档位或非 macOS 平台）。
 */
export function wrapWithSeatbelt(
  shell: string,
  shellArgs: string[],
  opts: {
    workspaceRoot: string;
    extraRoots?: string[];
    extraWritableRoots?: readonly string[];
    mode: SandboxMode;
    allowNetwork: boolean;
    networkMode?: SandboxNetworkMode;
    managedProxyPort?: number;
    protectedRoots?: readonly string[];
    protectGitDir?: boolean;
    denySensitiveReads?: boolean;
    excludeTmpdirEnvVar?: boolean;
    excludeSlashTmp?: boolean;
  }
): SandboxedSpawn | null {
  if (opts.mode === "full-access" || !isSeatbeltAvailable()) return null;

  const networkMode: SandboxNetworkMode = opts.networkMode ?? (opts.allowNetwork ? "full" : "off");
  const profile = buildSeatbeltProfile({
    workspaceRoot: opts.workspaceRoot,
    extraRoots: opts.extraRoots,
    extraWritableRoots: opts.extraWritableRoots,
    mode: opts.mode,
    allowNetwork: opts.allowNetwork,
    networkMode,
    managedProxyPort: opts.managedProxyPort,
    protectedRoots: opts.protectedRoots,
    protectGitDir: opts.protectGitDir,
    denySensitiveReads: opts.denySensitiveReads,
    excludeTmpdirEnvVar: opts.excludeTmpdirEnvVar,
    excludeSlashTmp: opts.excludeSlashTmp
  });

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-sb-"));
  const profilePath = path.join(profileDir, "sandbox.sb");
  fs.writeFileSync(profilePath, profile, "utf8");

  return {
    file: SANDBOX_EXEC,
    args: ["-f", profilePath, shell, ...shellArgs],
    backend: "seatbelt",
    networkIsolated: networkMode === "off" || (networkMode === "restricted" && Boolean(opts.managedProxyPort)),
    cleanup: () => {
      try {
        fs.rmSync(profileDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  };
}
