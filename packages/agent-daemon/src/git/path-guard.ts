/**
 * Git 协同路径校验（RFC-001 §4.1、§3.2 `INVALID_PARAMS`）：
 * - 复用既有 `normalizeRepoPath` 语义（拒绝绝对路径、`..`、NUL、反斜杠绕过）；
 * - 真实路径 containment：解析最深存在祖先的 realpath，确保未越出工作树（防符号链接逃逸）；
 * - 结果一律归一为 `GitCollabError`（INVALID_PARAMS / NOT_A_WORKTREE）。
 */
import fs from "node:fs";
import path from "node:path";
import { RepoRelativePathSchema } from "@myagent/protocol-sdk";
import { normalizeRepoPath } from "./integration.js";
import { tryResolveRealPath } from "../sandbox/real-path.js";
import { GitCollabError } from "./errors.js";

export interface NormalizedRepoPath {
  /** 规范化后的仓库相对路径（/ 分隔） */
  path: string;
}

/** 规范化仓库相对路径；任何非法输入 → `GitCollabError(INVALID_PARAMS)`。 */
export function normalizeCollabPath(input: string): string {
  const parsed = RepoRelativePathSchema.safeParse(typeof input === "string" ? input : String(input ?? ""));
  if (!parsed.success) {
    throw new GitCollabError("INVALID_PARAMS", `非法的仓库相对路径: ${String(input).slice(0, 120)}`, { paths: [String(input).slice(0, 120)] });
  }
  try {
    return normalizeRepoPath(parsed.data);
  } catch (error) {
    throw new GitCollabError("INVALID_PARAMS", error instanceof Error ? error.message : "非法的仓库相对路径", {
      paths: [String(input).slice(0, 120)],
      cause: error
    });
  }
}

export function normalizeCollabPaths(inputs: readonly string[] | undefined): string[] {
  if (!inputs) return [];
  return [...new Set(inputs.map(normalizeCollabPath))];
}

function isInside(parent: string, child: string): boolean {
  if (parent === child) return true;
  const relative = path.relative(parent, child);
  return relative !== "" && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

/**
 * 校验规范化相对路径在真实工作树内的落点：
 * - 目标存在时 realpath 必须仍位于 worktreeRealPath 内（符号链接逃逸 → NOT_A_WORKTREE）；
 * - 目标不存在时解析最深存在祖先的 realpath 后拼回，父级逃逸同样拒绝；
 * - 结果返回绝对真实路径，供调用方做 I/O 前二次核对。
 */
export function resolvePathInsideWorktree(worktreeRealPath: string, relPath: string): string {
  const normalized = normalizeCollabPath(relPath);
  const worktreeReal = (() => {
    try {
      return fs.realpathSync.native(worktreeRealPath);
    } catch {
      throw new GitCollabError("WORKTREE_INACCESSIBLE", "工作树目录不存在或无法访问");
    }
  })();
  const resolved = tryResolveRealPath(worktreeReal, normalized);
  if (!resolved || !isInside(worktreeReal, resolved)) {
    throw new GitCollabError("NOT_A_WORKTREE", `路径越出工作树或经符号链接指向外部: ${normalized}`, { paths: [normalized] });
  }
  return resolved;
}

/** 批量校验；返回规范化相对路径。 */
export function assertPathsInsideWorktree(worktreeRealPath: string, relPaths: readonly string[]): string[] {
  const normalized = normalizeCollabPaths(relPaths);
  for (const rel of normalized) resolvePathInsideWorktree(worktreeRealPath, rel);
  return normalized;
}

/** 工作树路径必须是仓库已登记的真实工作树（防被替换的目录/软链）。 */
export function assertIsRegisteredWorktree(worktreePath: string, knownRealPaths: Iterable<string>): string {
  let real: string;
  try {
    real = fs.realpathSync.native(worktreePath);
  } catch {
    throw new GitCollabError("WORKTREE_INACCESSIBLE", "工作树目录不存在或无法访问");
  }
  for (const known of knownRealPaths) {
    if (known === real) return real;
  }
  throw new GitCollabError("NOT_A_WORKTREE", "路径不是该仓库已登记的工作树", { paths: [path.basename(worktreePath)] });
}
