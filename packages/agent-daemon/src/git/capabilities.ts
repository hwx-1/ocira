/**
 * Git 能力检测（RFC-001 阶段 0 前置）：
 * - Git 是否可用、版本号；
 * - 是否支持 `rev-parse --path-format=absolute`（仓库身份识别必需，Git >= 2.31）；
 * - 是否支持 `merge-tree --write-tree`（合并预检，Git >= 2.38）；
 * - 是否支持 `worktree list --porcelain -z`（Git >= 2.36）。
 * 不修改任何仓库状态。
 */
import { runGitResult, DEFAULT_GIT_TIMEOUT_MS } from "./exec.js";

export interface GitCapabilities {
  available: boolean;
  version: string | null;
  versionTuple: [number, number, number] | null;
  supportsPathFormatAbsolute: boolean;
  supportsMergeTreeWriteTree: boolean;
  supportsWorktreeListPorcelainZ: boolean;
  /** 不可用或降级原因（面向用户，已脱敏） */
  reason?: string;
}

const MIN_PATH_FORMAT_ABSOLUTE: [number, number] = [2, 31];
const MIN_WORKTREE_LIST_Z: [number, number] = [2, 36];
const MIN_MERGE_TREE_WRITE_TREE: [number, number] = [2, 38];

function atLeast(tuple: [number, number, number] | null, min: [number, number]): boolean {
  if (!tuple) return false;
  const [major, minor] = tuple;
  return major > min[0] || (major === min[0] && minor >= min[1]);
}

export function parseGitVersion(output: string): { version: string | null; versionTuple: [number, number, number] | null } {
  const match = /git version\s+(\d+)\.(\d+)(?:\.(\d+))?/i.exec(output);
  if (!match) return { version: null, versionTuple: null };
  const tuple: [number, number, number] = [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
  return { version: `${tuple[0]}.${tuple[1]}.${tuple[2]}`, versionTuple: tuple };
}

export function detectGitCapabilities(options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): GitCapabilities {
  const cwd = options.cwd ?? process.cwd();
  const timeoutMs = options.timeoutMs ?? Math.min(DEFAULT_GIT_TIMEOUT_MS, 10_000);
  const versionResult = runGitResult(cwd, ["--version"], { env: options.env, timeoutMs });
  if (!versionResult.ok) {
    return {
      available: false,
      version: null,
      versionTuple: null,
      supportsPathFormatAbsolute: false,
      supportsMergeTreeWriteTree: false,
      supportsWorktreeListPorcelainZ: false,
      reason: versionResult.error.message
    };
  }
  const { version, versionTuple } = parseGitVersion(versionResult.stdout);
  let supportsPathFormatAbsolute = atLeast(versionTuple, MIN_PATH_FORMAT_ABSOLUTE);
  if (supportsPathFormatAbsolute) {
    // 在仓库内实际探测一次，避免被系统 git 包装/别名误导。
    const probe = runGitResult(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], { env: options.env, timeoutMs });
    if (!probe.ok && probe.error.code === "NOT_A_REPO") {
      supportsPathFormatAbsolute = false;
    }
  }
  return {
    available: true,
    version,
    versionTuple,
    supportsPathFormatAbsolute,
    supportsMergeTreeWriteTree: atLeast(versionTuple, MIN_MERGE_TREE_WRITE_TREE),
    supportsWorktreeListPorcelainZ: atLeast(versionTuple, MIN_WORKTREE_LIST_Z),
    ...(version ? {} : { reason: "无法识别 Git 版本输出" })
  };
}
