/**
 * Git worktree 多任务隔离（对齐 Codex 桌面 App 的并行任务工作树模式）。
 * 每个隔离任务在独立 worktree + 独立分支上执行，互不污染主工作区；
 * 任务完成后自动提交，用户可一键把变更应用回本地工作区或整体丢弃。
 * 所有 git 调用使用 execFileSync 参数数组，杜绝 shell 注入。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const GIT_TIMEOUT_MS = 30_000;
const MAX_DIFF_CHARS = 200_000;

function git(cwd: string, args: string[], timeoutMs = GIT_TIMEOUT_MS): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

export function isGitRepo(dir: string): boolean {
  try {
    return git(dir, ["rev-parse", "--is-inside-work-tree"]) === "true";
  } catch {
    return false;
  }
}

/** 解析目录所在仓库的真实根目录（workspace 可能是仓库子目录） */
export function repoRootOf(dir: string): string {
  return git(dir, ["rev-parse", "--show-toplevel"]);
}

export interface WorktreeInfo {
  worktreePath: string;
  branch: string;
  baseRef: string;
  repoRoot: string;
}

/**
 * 为任务创建隔离 worktree：
 * - 分支名 myagent/<taskId>，基于当前 HEAD；
 * - worktree 落在 git 公共目录下的 myagent-worktrees/<taskId>，不污染项目目录。
 */
export function createWorktree(workspacePath: string, taskId: string): WorktreeInfo {
  if (!fs.existsSync(workspacePath)) {
    throw new Error(`项目目录不存在: ${workspacePath}`);
  }
  if (!isGitRepo(workspacePath)) {
    throw new Error("该项目不是 Git 仓库，无法使用工作树隔离。请切换为「本地目录」模式，或先 git init 并提交一次。");
  }
  const repoRoot = git(workspacePath, ["rev-parse", "--show-toplevel"]);
  let baseRef: string;
  try {
    baseRef = git(repoRoot, ["rev-parse", "HEAD"]);
  } catch {
    throw new Error("Git 仓库还没有任何提交，无法创建工作树。请先完成一次初始提交。");
  }

  // submodule / linked worktree 场景下 .git 是文件，用 git-common-dir 定位真实 git 目录
  const gitCommonDir = path.resolve(repoRoot, git(repoRoot, ["rev-parse", "--git-common-dir"]));
  const worktreePath = path.join(gitCommonDir, "myagent-worktrees", taskId);
  const branch = `myagent/${taskId}`;

  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  git(repoRoot, ["worktree", "add", "-b", branch, worktreePath, baseRef]);
  return { worktreePath, branch, baseRef, repoRoot };
}

export interface WorktreeCommitResult {
  hasChanges: boolean;
  changedFiles: number;
  diffStat: string;
}

/** 任务结束时把工作树内的全部变更自动提交到任务分支（专家已自行提交的部分保持原样） */
export function commitWorktreeChanges(info: WorktreeInfo, message: string): WorktreeCommitResult {
  const { worktreePath, baseRef } = info;
  if (!fs.existsSync(worktreePath)) {
    return { hasChanges: false, changedFiles: 0, diffStat: "" };
  }
  const dirty = git(worktreePath, ["status", "--porcelain"]);
  if (dirty) {
    git(worktreePath, ["add", "-A"]);
    // 空变更保护：add 后可能没有实际可提交内容（如仅 ignore 文件）
    const staged = git(worktreePath, ["diff", "--cached", "--name-only"]);
    if (staged) {
      git(worktreePath, ["commit", "-m", message, "--no-verify"]);
    }
  }
  return summarizeDiff(worktreePath, baseRef);
}

/** 工作树相对基线的完整 Diff（已提交 + 未提交），供变更面板展示 */
export function worktreeDiff(info: WorktreeInfo): WorktreeCommitResult & { diff: string } {
  const { worktreePath, baseRef } = info;
  if (!fs.existsSync(worktreePath)) {
    return { hasChanges: false, changedFiles: 0, diffStat: "", diff: "" };
  }
  const summary = summarizeDiff(worktreePath, baseRef);
  let diff = "";
  try {
    // 先固化未提交变更到临时索引视图：diff baseRef 直接对比工作区（含未提交）
    diff = git(worktreePath, ["diff", baseRef]);
    // 新增未跟踪文件不在 git diff 内，补一份 no-index 视图
    const untracked = git(worktreePath, ["ls-files", "--others", "--exclude-standard"]);
    if (untracked) {
      for (const file of untracked.split("\n").slice(0, 50)) {
        try {
          const part = execFileSync(
            "git",
            ["diff", "--no-index", "--", "/dev/null", file],
            { cwd: worktreePath, encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }
          );
          diff += `\n${part}`;
        } catch (err) {
          // git diff --no-index 有差异时退出码为 1，stdout 仍是有效 diff
          const out = (err as { stdout?: string }).stdout;
          if (out) diff += `\n${out}`;
        }
      }
    }
  } catch {
    diff = "";
  }
  return { ...summary, diff: diff.slice(0, MAX_DIFF_CHARS) };
}

function summarizeDiff(worktreePath: string, baseRef: string): WorktreeCommitResult {
  try {
    const names = git(worktreePath, ["diff", "--name-only", baseRef]);
    const untracked = git(worktreePath, ["ls-files", "--others", "--exclude-standard"]);
    const files = new Set([...names.split("\n"), ...untracked.split("\n")].filter(Boolean));
    const diffStat = git(worktreePath, ["diff", "--stat", baseRef]);
    return { hasChanges: files.size > 0, changedFiles: files.size, diffStat: diffStat.slice(0, 4000) };
  } catch {
    return { hasChanges: false, changedFiles: 0, diffStat: "" };
  }
}

export interface WorktreeApplyResult {
  applied: boolean;
  changedFiles: number;
  message: string;
}

/**
 * 把任务分支变更应用回主工作区（squash 合并，只暂存不提交，留给用户审查后自行 commit）。
 * 前置校验主工作区必须干净，冲突时回滚到应用前状态。
 */
export function applyWorktreeToWorkspace(info: WorktreeInfo, commitMessage: string): WorktreeApplyResult {
  const { repoRoot, worktreePath, branch } = info;
  const dirty = git(repoRoot, ["status", "--porcelain"]);
  if (dirty) {
    throw new Error("本地工作区存在未提交变更，请先提交或 git stash 后再应用任务变更。");
  }
  const summary = commitWorktreeChanges(info, commitMessage);
  if (!summary.hasChanges) {
    return { applied: false, changedFiles: 0, message: "任务没有产生任何代码变更" };
  }
  try {
    git(repoRoot, ["merge", "--squash", branch]);
  } catch (err) {
    // 应用前已确认工作区干净：冲突回滚只会清除本次合并写入的内容
    try {
      git(repoRoot, ["reset", "--hard", "HEAD"]);
      git(repoRoot, ["clean", "-fd"]);
    } catch {
      /* 回滚尽力而为 */
    }
    throw new Error(`任务变更与本地代码冲突，已回滚。请手动合并分支 ${branch}。原始错误: ${String(err).slice(0, 300)}`);
  }
  return {
    applied: true,
    changedFiles: summary.changedFiles,
    message: `已把 ${summary.changedFiles} 个文件的变更暂存到本地工作区（未提交），请审查后自行 commit`
  };
}

/** 丢弃任务工作树与分支（不可恢复，由用户在 UI 显式触发） */
export function discardWorktree(info: WorktreeInfo): void {
  const { repoRoot, worktreePath, branch } = info;
  try {
    if (fs.existsSync(worktreePath)) {
      git(repoRoot, ["worktree", "remove", "--force", worktreePath]);
    }
  } finally {
    try {
      git(repoRoot, ["worktree", "prune"]);
    } catch {
      /* noop */
    }
    try {
      git(repoRoot, ["branch", "-D", branch]);
    } catch {
      /* 分支可能已不存在 */
    }
  }
}