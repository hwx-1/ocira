/**
 * Worktree 枚举与只读状态聚合基础（RFC-001 §4.1、§2、§4.2）。
 * 只读：不 `worktree add/remove/prune`，不写 config/.gitignore，不改既有 `listWorktrees` 语义。
 */
import fs from "node:fs";
import path from "node:path";
import type {
  AccessState,
  GitWorktreeCounts,
  GitWorktreeView,
  WorktreeSource
} from "@myagent/protocol-sdk";
import { GitCollabError } from "./errors.js";
import { runGitResult } from "./exec.js";
import { detectGitCapabilities } from "./capabilities.js";

export interface WorktreeListEntry {
  /** realpath 后的工作树路径 */
  worktreePath: string;
  /** 原始 git 输出路径（realpath 失败时保留） */
  rawPath: string;
  headSha: string | null;
  branch: string | null;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  lockedReason?: string;
  prunable: boolean;
  prunableReason?: string;
}

export interface ListWorktreesOptions {
  /** 最多返回条数（默认 200，超出置 truncated） */
  limit?: number;
}

export interface ListWorktreesDetailedResult {
  entries: WorktreeListEntry[];
  truncated: boolean;
}

function realOrRaw(target: string): string {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
}

/** 解析 `git worktree list --porcelain[-z]` 输出。 */
export function parseWorktreeListPorcelain(output: string, nulSeparated: boolean): WorktreeListEntry[] {
  const records = nulSeparated
    ? output.split("\0").filter(line => line !== "")
    : output.split(/\r?\n/);
  const entries: WorktreeListEntry[] = [];
  let current: WorktreeListEntry | null = null;
  const flush = () => {
    if (current) entries.push(current);
    current = null;
  };
  for (const record of records) {
    const line = record.trimEnd();
    if (line === "") {
      if (!nulSeparated) flush();
      continue;
    }
    if (line.startsWith("worktree ")) {
      flush();
      const rawPath = line.slice("worktree ".length).trim();
      current = {
        worktreePath: realOrRaw(rawPath),
        rawPath,
        headSha: null,
        branch: null,
        detached: false,
        bare: false,
        locked: false,
        prunable: false
      };
      continue;
    }
    if (!current) continue;
    if (line.startsWith("HEAD ")) {
      const sha = line.slice("HEAD ".length).trim();
      current.headSha = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(sha) ? sha : null;
    } else if (line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
    } else if (line === "detached") {
      current.detached = true;
    } else if (line === "bare") {
      current.bare = true;
    } else if (line === "locked" || line.startsWith("locked ")) {
      current.locked = true;
      const reason = line.slice("locked".length).trim();
      if (reason) current.lockedReason = reason;
    } else if (line === "prunable" || line.startsWith("prunable ")) {
      current.prunable = true;
      const reason = line.slice("prunable".length).trim();
      if (reason) current.prunableReason = reason;
    }
  }
  flush();
  return entries;
}

/** 扩展枚举：返回路径/分支/HEAD/detached/bare/locked/prunable（只读）。 */
export function listWorktreesDetailed(repoRoot: string, options: ListWorktreesOptions = {}): ListWorktreesDetailedResult {
  const capabilities = detectGitCapabilities({ cwd: repoRoot });
  const args = capabilities.supportsWorktreeListPorcelainZ
    ? ["worktree", "list", "--porcelain", "-z"]
    : ["worktree", "list", "--porcelain"];
  const result = runGitResult(repoRoot, args, { raw: true });
  if (!result.ok) throw result.error;
  const entries = parseWorktreeListPorcelain(result.stdout, capabilities.supportsWorktreeListPorcelainZ);
  const limit = Math.max(1, options.limit ?? 200);
  const truncated = entries.length > limit;
  return { entries: truncated ? entries.slice(0, limit) : entries, truncated };
}

/* ------------------------------------------------------------------ */
/* 只读状态与计数                                                       */
/* ------------------------------------------------------------------ */

interface PorcelainEntry {
  x: string;
  y: string;
  path: string;
}

function parseStatusPorcelain(raw: string): PorcelainEntry[] {
  const tokens = raw.split("\0");
  const entries: PorcelainEntry[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.length < 4) continue;
    const x = token.slice(0, 1);
    const y = token.slice(1, 2);
    const filePath = token.slice(3);
    entries.push({ x, y, path: filePath });
    if (x === "R" || x === "C" || y === "R" || y === "C") i++;
  }
  return entries;
}

const CONFLICT_XY = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

export interface WorktreeStatusSnapshot {
  counts: Omit<GitWorktreeCounts, "committed">;
  hasConflict: boolean;
  mergeInProgress: boolean;
  upstream: string | null;
}

/** 读取单工作树的计数快照（只读；失败交给调用方决定 stale/access）。 */
export function readWorktreeStatusSnapshot(worktreePath: string): WorktreeStatusSnapshot {
  const statusResult = runGitResult(worktreePath, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"], { raw: true });
  if (!statusResult.ok) throw statusResult.error;
  const entries = parseStatusPorcelain(statusResult.stdout);
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  let conflict = 0;
  for (const entry of entries) {
    if (entry.x === "?" && entry.y === "?") {
      untracked++;
      continue;
    }
    if (entry.x === "!" && entry.y === "!") continue;
    if (CONFLICT_XY.has(entry.x + entry.y)) {
      conflict++;
      continue;
    }
    if (entry.x !== " ") staged++;
    if (entry.y !== " ") unstaged++;
  }
  let upstream: string | null = null;
  let unpushed: number | null = null;
  let behind: number | null = null;
  const upstreamResult = runGitResult(worktreePath, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
  if (upstreamResult.ok && upstreamResult.stdout.trim()) {
    upstream = upstreamResult.stdout.trim();
    const counts = runGitResult(worktreePath, ["rev-list", "--left-right", "--count", `${upstream}...HEAD`]);
    if (counts.ok) {
      const [behindRaw, aheadRaw] = counts.stdout.trim().split(/\s+/);
      behind = Number(behindRaw) || 0;
      unpushed = Number(aheadRaw) || 0;
    }
  }
  const mergeHead = runGitResult(worktreePath, ["rev-parse", "--verify", "MERGE_HEAD"]);
  return {
    counts: { staged, unstaged, untracked, conflict, unpushed, behind },
    hasConflict: conflict > 0,
    mergeInProgress: mergeHead.ok && Boolean(mergeHead.stdout.trim()),
    upstream
  };
}

export interface WorktreeAccessResult {
  access: AccessState;
  reason?: string;
}

/** 判定工作树可访问性（只读；不创建/删除任何目录）。 */
export function checkWorktreeAccess(entry: WorktreeListEntry, expectedCommonDir?: string): WorktreeAccessResult {
  if (entry.prunable && !fs.existsSync(entry.rawPath)) return { access: "missing", reason: "工作树目录已缺失" };
  if (!fs.existsSync(entry.rawPath)) return { access: "missing", reason: "工作树目录已缺失" };
  try {
    fs.accessSync(entry.rawPath, fs.constants.R_OK);
  } catch {
    return { access: "permission", reason: "工作树目录不可读" };
  }
  if (expectedCommonDir) {
    const real = realOrRaw(entry.rawPath);
    if (real !== entry.worktreePath) {
      // 路径在枚举后被替换为软链或移走 → 不信任
      return { access: "not_a_worktree", reason: "工作树路径已被替换" };
    }
    const probe = runGitResult(entry.worktreePath, ["rev-parse", "--git-common-dir"]);
    if (!probe.ok) return { access: "not_a_worktree", reason: "无法读取工作树元数据" };
    const commonRaw = probe.stdout.trim();
    const resolvedCommon = (() => {
      try {
        return fs.realpathSync.native(path.resolve(entry.worktreePath, commonRaw));
      } catch {
        return path.resolve(entry.worktreePath, commonRaw);
      }
    })();
    if (resolvedCommon !== expectedCommonDir) {
      return { access: "not_a_worktree", reason: "commonDir 与仓库身份不一致" };
    }
  }
  return { access: "ok" };
}

export interface DiscoverWorktreesOptions {
  /** Probe only the bound checkout for a single-worktree operation. */
  onlyWorktree?: string;
  /** Refuse out-of-scope entries before probing their contents. */
  permits?: (realPath: string) => boolean;
  /** 仓库身份（commonDir 用于归属核对） */
  repoId: string;
  commonDir: string;
  /** 已登记任务映射（realpath worktreePath → taskId/taskTitle/baseRef） */
  taskByWorktree?: ReadonlyMap<string, { taskId: string; taskTitle?: string; baseRef?: string }>;
  /** 手动登记映射（worktreePath → 登记来源） */
  manualByWorktree?: ReadonlyMap<string, { source?: WorktreeSource }>;
  /** 本进程执行中的工作树（busy 标记） */
  busyWorktrees?: ReadonlySet<string>;
  /** 超过条数截断 */
  limit?: number;
  /** 注入当前时间（测试） */
  now?: () => number;
}

export interface DiscoveredWorktrees {
  worktrees: GitWorktreeView[];
  truncated: boolean;
}

/**
 * 发现并聚合工作树视图：
 * - 来源判定：已登记任务 → orica_task；其它主工作树 → primary/manual/external；
 * - 计数失败或路径缺失时 `access` 反映真实状态，其余工作树不受影响；
 * - 每个工作树的 git 读取相互独立，单个异常不拖垮整个列表。
 */
export function discoverWorktrees(repoRoot: string, options: DiscoverWorktreesOptions): DiscoveredWorktrees {
  // The display limit applies to the whole list. A bound checkout can occur
  // anywhere in that list and only that checkout is probed below.
  const { entries, truncated } = listWorktreesDetailed(repoRoot, {
    limit: options.onlyWorktree ? Number.MAX_SAFE_INTEGER : options.limit
  });
  const now = options.now ?? (() => Date.now());
  const checkedAt = now();
  const worktrees: GitWorktreeView[] = [];
  entries.forEach((entry, index) => {
    if (options.onlyWorktree && entry.worktreePath !== options.onlyWorktree) return;
    if (options.permits?.(entry.worktreePath) === false) throw new GitCollabError("PROJECT_OUT_OF_SCOPE", "工作树不在允许范围内");
    const task = options.taskByWorktree?.get(entry.worktreePath);
    const manual = options.manualByWorktree?.get(entry.worktreePath);
    const source: WorktreeSource = task
      ? "orica_task"
      : index === 0 && !entry.bare
        ? (manual?.source ?? "primary")
        : manual?.source ?? (entry.bare ? "manual" : "external");
    const accessResult = checkWorktreeAccess(entry, options.commonDir);
    const base: GitWorktreeView = {
      worktreePath: entry.worktreePath,
      branch: entry.branch,
      headSha: entry.headSha,
      detached: entry.detached,
      bare: entry.bare,
      locked: entry.locked,
      prunable: entry.prunable,
      source,
      ...(task?.taskId ? { taskId: task.taskId } : {}),
      ...(task?.taskTitle ? { taskTitle: task.taskTitle } : {}),
      ...(task?.baseRef ? { baseRef: task.baseRef } : {}),
      access: accessResult.access,
      ...(accessResult.reason ? { accessReason: accessResult.reason } : {}),
      isolated: false,
      upstream: null,
      counts: { staged: 0, unstaged: 0, untracked: 0, conflict: 0, committed: null, unpushed: null, behind: null },
      mergeInProgress: false,
      busy: options.busyWorktrees?.has(entry.worktreePath) ?? false,
      checkedAt,
      stale: false
    };
    if (accessResult.access !== "ok" || entry.bare) {
      worktrees.push(base);
      return;
    }
    try {
      const snapshot = readWorktreeStatusSnapshot(entry.worktreePath);
      worktrees.push({
        ...base,
        upstream: snapshot.upstream,
        counts: { ...snapshot.counts, committed: null },
        mergeInProgress: snapshot.mergeInProgress
      });
    } catch (error) {
      const code = error instanceof GitCollabError ? error.code : "INTERNAL";
      worktrees.push({
        ...base,
        access: code === "WORKTREE_INACCESSIBLE" ? "permission" : base.access,
        stale: true,
        accessReason: error instanceof GitCollabError ? error.message : base.accessReason
      });
    }
  });
  return { worktrees, truncated };
}
