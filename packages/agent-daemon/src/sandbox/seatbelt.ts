import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SandboxMode } from "../config.js";

/**
 * macOS Seatbelt（sandbox-exec）OS 级沙箱。
 * 在策略层（白名单 + 人工审批）之下再加一层内核强制隔离：
 * 即使命令被放行，写入范围也被限制在工作区与临时目录内。
 *
 * 档位：
 * - read-only        只读检查：禁止一切文件写入（终端设备除外）
 * - workspace-write  工作区可写（默认）：仅允许写工作区 + 系统临时目录
 * - full-access      完全访问：不启用 OS 沙箱，仅保留策略层审批
 *
 * 非 macOS 平台自动回退到策略层防护（返回 null）。
 */

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

export function isSeatbeltAvailable(): boolean {
  return os.platform() === "darwin" && fs.existsSync(SANDBOX_EXEC);
}

/** Seatbelt profile 字符串字面量转义（反斜杠与双引号） */
function sbEscape(p: string): string {
  return p.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function realpathOrSelf(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

export function buildSeatbeltProfile(opts: {
  workspaceRoot: string;
  /** 附加根（多根工作区）：与主根同等放行写权限 */
  extraRoots?: string[];
  mode: Exclude<SandboxMode, "full-access">;
  allowNetwork: boolean;
}): string {
  const workspace = realpathOrSelf(path.resolve(opts.workspaceRoot));
  const extras = (opts.extraRoots ?? []).map((root) => realpathOrSelf(path.resolve(root)));
  const tmpDir = realpathOrSelf(os.tmpdir());

  // 终端与基础设备：node-pty 下 shell 需要写 /dev/ttysN 才能回显输出
  const lines: string[] = [
    "(version 1)",
    "(deny default)",
    "(allow process-exec)",
    "(allow process-fork)",
    "(allow signal (target same-sandbox))",
    "(allow file-read*)",
    "(allow sysctl-read)",
    "(allow mach-lookup)",
    "(allow ipc-posix-shm)",
    '(allow file-write-data (literal "/dev/null") (literal "/dev/dtracehelper"))',
    '(allow file-ioctl (literal "/dev/dtracehelper") (literal "/dev/null"))',
    '(allow file-write* (regex #"^/dev/ttys[0-9]+$"))',
    '(allow file-ioctl (regex #"^/dev/ttys[0-9]+$"))'
  ];

  if (opts.allowNetwork) {
    lines.push("(allow network*)");
  }

  if (opts.mode === "workspace-write") {
    const writableRoots = [workspace, ...extras, tmpDir, "/private/tmp"];
    for (const root of writableRoots) {
      lines.push(`(allow file-write* (subpath "${sbEscape(root)}"))`);
    }
  }

  return lines.join("\n") + "\n";
}

export interface SandboxedSpawn {
  file: string;
  args: string[];
  cleanup: () => void;
}

/**
 * 将 shell 启动命令包装进 sandbox-exec。
 * 返回 null 表示不启用 OS 沙箱（full-access 档位或非 macOS 平台）。
 */
export function wrapWithSeatbelt(
  shell: string,
  shellArgs: string[],
  opts: { workspaceRoot: string; extraRoots?: string[]; mode: SandboxMode; allowNetwork: boolean }
): SandboxedSpawn | null {
  if (opts.mode === "full-access" || !isSeatbeltAvailable()) return null;

  const profile = buildSeatbeltProfile({
    workspaceRoot: opts.workspaceRoot,
    extraRoots: opts.extraRoots,
    mode: opts.mode,
    allowNetwork: opts.allowNetwork
  });

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-sb-"));
  const profilePath = path.join(profileDir, "sandbox.sb");
  fs.writeFileSync(profilePath, profile, "utf8");

  return {
    file: SANDBOX_EXEC,
    args: ["-f", profilePath, shell, ...shellArgs],
    cleanup: () => {
      try {
        fs.rmSync(profileDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  };
}