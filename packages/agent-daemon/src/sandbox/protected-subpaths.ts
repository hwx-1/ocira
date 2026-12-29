import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EngineSettings, SandboxNetworkMode } from "@myagent/protocol-sdk";

/**
 * 跨平台只读保护子路径与敏感读阻断路径计算（对标 OpenAI Codex 沙箱边界）：
 * 1. 写入保护：即使命令在工作区内被允许写入，也不得篡改仓库元数据与 Agent 自身策略/配置目录：
 *    - `.git`（含 Git worktree 的 `.git` 指针文件所指向的实际 gitdir）
 *    - `.myagent` / `.ocira` / `.codex` / `.agents`
 *    - 宿主引擎保护目录（如 `~/.myagent`、`agent-daemon.db` 所在目录）
 * 2. 敏感读取保护：防止被放行的命令窃取本机 SSH 私钥、云厂商凭据、包管理器令牌与宿主远控私钥。
 */
export const DEFAULT_PROTECTED_SUBPATH_NAMES = [
  ".git",
  ".myagent",
  ".ocira",
  ".codex",
  ".agents"
] as const;

export const DEFAULT_SENSITIVE_HOME_RELATIVE_PATHS = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker/config.json",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".git-credentials",
  ".config/gh/hosts.yml"
] as const;

/**
 * 统一解析有效网络模式：
 * - 若显式设置了 `networkMode` 则以之为准；
 * - 否则兼容旧配置 `allowNetwork: true -> "full"`, `false -> "off"`。
 */
export function resolveEffectiveNetworkMode(
  sandbox: Pick<EngineSettings["sandbox"], "allowNetwork" | "networkMode">
): SandboxNetworkMode {
  if (sandbox.networkMode) return sandbox.networkMode;
  return sandbox.allowNetwork ? "full" : "off";
}

/**
 * 归一化路径：若目标不存在则向上回溯至最深已存在祖先执行 realpathSync，再拼接剩余片段。
 * 保证 macOS `/var` -> `/private/var` 等符号链接前缀在 Seatbelt 规则中始终指向内核规范路径。
 */
export function realpathOrResolve(p: string): string {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const tail: string[] = [];
    let current = resolved;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      tail.unshift(path.basename(current));
      current = parent;
      try {
        return path.join(fs.realpathSync(current), ...tail);
      } catch {
        // continue walking up
      }
    }
  }
}

export function isPathInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep));
}

/**
 * 若 `.git` 是一个 worktree / submodule 指针文件（内容形如 `gitdir: /path/to/...`），
 * 解析出其指向的真实 gitdir 路径以便同样施加只读写保护。
 */
export function resolveGitDirPointer(gitPath: string): string | null {
  try {
    const stat = fs.lstatSync(gitPath);
    if (!stat.isFile() || stat.size > 4096) return null;
    const content = fs.readFileSync(gitPath, "utf8").trim();
    const match = /^gitdir:\s*(.+)$/m.exec(content);
    if (!match?.[1]) return null;
    const raw = match[1].trim();
    const abs = path.isAbsolute(raw) ? raw : path.resolve(path.dirname(gitPath), raw);
    return realpathOrResolve(abs);
  } catch {
    return null;
  }
}

/** Only a direct child of the engine-created workspaces directory qualifies. */
export function isManagedWorkspace(engineHome: string, root: string): boolean {
  return path.dirname(root) === path.join(engineHome, "workspaces");
}

export interface ProtectedSubpathsResult {
  /** 需要禁止写入的绝对路径列表（去重、已 realpath 归一化） */
  paths: string[];
  /** 仅返回在磁盘上实际存在的路径（Linux bwrap --ro-bind 需要源路径存在） */
  existingPaths: string[];
  /** 启用的子路径名称清单（用于能力展示与审计） */
  names: string[];
}

export function collectProtectedSubpaths(opts: {
  writableRoots: readonly string[];
  protectedRoots?: readonly string[];
  protectGitDir?: boolean;
}): ProtectedSubpathsResult {
  const protectGitDir = opts.protectGitDir !== false;
  const names = protectGitDir
    ? [...DEFAULT_PROTECTED_SUBPATH_NAMES]
    : DEFAULT_PROTECTED_SUBPATH_NAMES.filter((name) => name !== ".git");

  const all = new Set<string>();
  const existing = new Set<string>();

  const add = (candidate: string) => {
    const norm = realpathOrResolve(candidate);
    all.add(norm);
    if (fs.existsSync(norm)) {
      existing.add(norm);
    }
  };

  for (const rawRoot of opts.writableRoots) {
    const root = realpathOrResolve(rawRoot);
    for (const name of names) {
      const target = path.join(root, name);
      add(target);
      if (name === ".git") {
        const gitDir = resolveGitDirPointer(target);
        if (gitDir) {
          add(gitDir);
        }
      }
    }
  }

  for (const rawProtected of opts.protectedRoots ?? []) {
    if (!rawProtected) continue;
    add(rawProtected);
  }

  return {
    paths: [...all],
    existingPaths: [...existing],
    names
  };
}

/**
 * 收集应禁止沙箱子进程读取的本机敏感凭据路径（对标 Codex 凭据防外泄边界）：
 * 不影响工作区本身；若某敏感路径与工作区重叠则跳过，避免误锁用户显式打开的目录。
 */
export function collectSensitiveReadPaths(opts: {
  workspaceRoots: readonly string[];
  protectedRoots?: readonly string[];
  homeDir?: string;
}): string[] {
  const home = opts.homeDir ?? os.homedir();
  const normalizedWorkspaces = opts.workspaceRoots.map((r) => realpathOrResolve(r));
  const candidates = new Set<string>();

  if (home) {
    for (const rel of DEFAULT_SENSITIVE_HOME_RELATIVE_PATHS) {
      const full = realpathOrResolve(path.join(home, rel));
      candidates.add(full);
    }
  }
  for (const root of opts.protectedRoots ?? []) {
    if (!root) continue;
    candidates.add(realpathOrResolve(root));
  }

  const out: string[] = [];
  for (const target of candidates) {
    if (normalizedWorkspaces.some((ws) => isPathInside(ws, target) || isPathInside(target, ws))) {
      continue;
    }
    out.push(target);
  }
  return out;
}
