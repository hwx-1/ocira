/**
 * 仓库身份识别与隔离判定（RFC-001 §4.1）。
 *
 * - `repoId = "repo_" + sha256(realpath(git-common-dir)).slice(0,16)`；
 * - 所有工作树共享同一 commonDir → 同一 repoId；不同克隆 → 不同 repoId；
 * - `primaryWorktree` 取 `git worktree list --porcelain` 第一项（bare 仓库取 commonDir 本身）；
 * - 隔离判定保守：commonDir 位于 os.tmpdir()、位于 settings.git.isolatedPrefixes、
 *   或不在任何已登记项目子树下 → `isolated=true`（只读）。
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_PROTECTED_BRANCHES,
  type GitRepoIdentity,
  type IsolatedReason
} from "@myagent/protocol-sdk";
import { GitCollabError } from "./errors.js";
import { runGit, runGitResult } from "./exec.js";
import { detectGitCapabilities } from "./capabilities.js";

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function repoIdFromCommonDir(realCommonDir: string): string {
  return "repo_" + sha256Hex(realCommonDir).slice(0, 16);
}

function realOrNull(target: string): string | null {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return null;
  }
}

function isInside(parent: string, child: string): boolean {
  if (parent === child) return true;
  const relative = path.relative(parent, child);
  return relative !== "" && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

export interface RepoIdentityOptions {
  /** 已登记项目路径（用于 isolatedReason="unregistered_root"）；缺省表示不做登记校验 */
  registeredProjects?: readonly string[];
  /** settings.git.isolatedPrefixes */
  isolatedPrefixes?: readonly string[];
  /** settings.git.protectedBranches */
  protectedBranches?: readonly string[];
  /** 展示名（缺省取主工作树/公共目录 basename） */
  name?: string;
  /** 允许临时目录内仓库视为非隔离（仅测试/显式本机打开场景用） */
  allowTmpdir?: boolean;
}

export interface RepoLocation {
  commonDir: string;
  /** `git rev-parse --show-toplevel`（bare 仓库为空） */
  toplevel: string | null;
  bare: boolean;
}

/** 读取 cwd 所在仓库的 realpath 化 commonDir；不是仓库或目录不存在 → NOT_A_REPO。 */
export function locateRepository(cwd: string): RepoLocation {
  if (!cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    throw new GitCollabError("NOT_A_REPO", "目录不存在或不是 Git 仓库");
  }
  const capabilities = detectGitCapabilities({ cwd });
  const commonArgs = capabilities.supportsPathFormatAbsolute
    ? ["rev-parse", "--path-format=absolute", "--git-common-dir"]
    : ["rev-parse", "--git-common-dir"];
  const insideResult = runGitResult(cwd, ["rev-parse", "--is-inside-work-tree", "--is-bare-repository"], {});
  if (!insideResult.ok) throw insideResult.error;
  const [insideRaw = "", bareRaw = ""] = insideResult.stdout.split(/\r?\n/);
  const inside = insideRaw.trim() === "true";
  const bare = bareRaw.trim() === "true";
  if (!inside && !bare) throw new GitCollabError("NOT_A_REPO", "目录不是 Git 仓库");

  const commonRaw = runGit(cwd, commonArgs).trim();
  const commonDir = path.resolve(fs.realpathSync.native(cwd), commonRaw);
  const realCommon = realOrNull(commonDir);
  if (!realCommon) throw new GitCollabError("NOT_A_REPO", "无法解析 Git 公共目录");
  let toplevel: string | null = null;
  if (!bare) {
    const top = runGitResult(cwd, ["rev-parse", "--show-toplevel"], {});
    if (top.ok && top.stdout.trim()) toplevel = realOrNull(path.resolve(top.stdout.trim())) ?? path.resolve(top.stdout.trim());
  }
  return { commonDir: realCommon, toplevel, bare };
}

/** 主工作树 realpath：`git worktree list --porcelain -z` 第一项；bare 仓库取 commonDir。 */
export function resolvePrimaryWorktree(repoRoot: string, commonDir: string, bare: boolean): string {
  if (bare) return commonDir;
  const capabilities = detectGitCapabilities({ cwd: repoRoot });
  const args = capabilities.supportsWorktreeListPorcelainZ
    ? ["worktree", "list", "--porcelain", "-z"]
    : ["worktree", "list", "--porcelain"];
  const result = runGitResult(repoRoot, args, { raw: true });
  if (!result.ok) return repoRoot;
  const records = capabilities.supportsWorktreeListPorcelainZ
    ? result.stdout.split("\0")
    : result.stdout.split(/\r?\n/);
  for (const record of records) {
    const line = record.trim();
    if (line.startsWith("worktree ")) {
      const listed = line.slice("worktree ".length).trim();
      if (listed) return realOrNull(listed) ?? listed;
    }
    if (capabilities.supportsWorktreeListPorcelainZ && line === "") break;
  }
  return repoRoot;
}

/**
 * 隔离原因判定；返回 null 表示不隔离。
 * 优先级：tmpdir > container_prefix（settings.git.isolatedPrefixes）> unregistered_root。
 */
export function resolveIsolation(
  commonDir: string,
  options: Pick<RepoIdentityOptions, "registeredProjects" | "isolatedPrefixes" | "allowTmpdir"> = {}
): IsolatedReason | null {
  const realCommon = commonDir;
  if (!options.allowTmpdir) {
    const tmp = realOrNull(os.tmpdir());
    if (tmp && isInside(tmp, realCommon)) return "tmpdir";
  }
  for (const prefix of options.isolatedPrefixes ?? []) {
    if (!prefix.trim()) continue;
    const realPrefix = realOrNull(path.resolve(prefix)) ?? path.resolve(prefix);
    if (isInside(realPrefix, realCommon)) return "container_prefix";
  }
  const projects = options.registeredProjects;
  if (projects) {
    const roots = projects
      .map(project => realOrNull(path.resolve(project)))
      .filter((value): value is string => Boolean(value));
    if (!roots.some(root => isInside(root, realCommon) || isInside(realCommon, root))) return "unregistered_root";
  }
  return null;
}

/** 组合仓库身份（纯只读，不写任何 Git 状态）。 */
export function identifyRepository(cwd: string, options: RepoIdentityOptions = {}): GitRepoIdentity {
  const location = locateRepository(cwd);
  const primaryWorktree = resolvePrimaryWorktree(cwd, location.commonDir, location.bare);
  const isolatedReason = resolveIsolation(location.commonDir, options);
  const protectedBranches = [...(options.protectedBranches ?? DEFAULT_PROTECTED_BRANCHES)];
  return {
    repoId: repoIdFromCommonDir(location.commonDir),
    commonDir: location.commonDir,
    primaryWorktree,
    name: options.name?.trim() || deriveRepoName(primaryWorktree, location.commonDir, location.bare),
    isolated: isolatedReason !== null,
    ...(isolatedReason ? { isolatedReason } : {}),
    protectedBranches
  };
}

function deriveRepoName(primaryWorktree: string, commonDir: string, bare: boolean): string {
  const base = bare ? commonDir : primaryWorktree;
  const name = path.basename(base);
  return name.endsWith(".git") && name.length <= 4 ? path.basename(path.dirname(base)) : name;
}

export interface RepositoryIdentityResolverDeps {
  registeredProjects?: () => readonly string[];
  settings?: () => { isolatedPrefixes: readonly string[]; protectedBranches: readonly string[] };
}

export interface ResolvedRepository {
  identity: GitRepoIdentity;
  location: RepoLocation;
  /** commonDir realpath 不在任何已登记项目子树（用于 REPO_NOT_REGISTERED 判定） */
  registered: boolean;
}

/**
 * 供 daemon 路由/领域模块使用：结合已登记项目与引擎设置解析仓库身份。
 * 无已登记项目时 `registered=false` 且仓库标记 isolated（保守只读）。
 */
export function resolveRepository(
  cwd: string,
  deps: Required<RepositoryIdentityResolverDeps>
): ResolvedRepository {
  const registeredProjects = deps.registeredProjects();
  const settings = deps.settings();
  const location = locateRepository(cwd);
  const identity = identifyRepository(cwd, {
    registeredProjects,
    isolatedPrefixes: settings.isolatedPrefixes,
    protectedBranches: settings.protectedBranches
  });
  const roots = registeredProjects
    .map(project => realOrNull(path.resolve(project)))
    .filter((value): value is string => Boolean(value));
  const registered = roots.some(root => isInside(root, location.commonDir) || isInside(location.commonDir, root));
  return { identity, location, registered };
}
