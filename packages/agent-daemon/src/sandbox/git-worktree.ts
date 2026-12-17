/**
 * Git worktree 多任务隔离（对齐 Codex 桌面 App 的并行任务工作树模式）。
 * 每个隔离任务在独立 worktree + 独立分支上执行，互不污染主工作区；
 * 任务完成后自动提交，用户可一键把变更应用回本地工作区或整体丢弃。
 * 所有 git 调用使用 execFileSync 参数数组，杜绝 shell 注入。
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { MergeStrategy } from "@myagent/protocol-sdk";
import { engineSettings } from "../system/settings.js";

const GIT_TIMEOUT_MS = 30_000;
const MAX_DIFF_CHARS = 200_000;

function git(cwd: string, args: string[], timeoutMs = GIT_TIMEOUT_MS, env?: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, {
    cwd, env,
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

/** 分支名净化：模板渲染后去掉 git ref 不允许的字符，避免 worktree add 直接报错 */
function sanitizeBranch(raw: string): string {
  const cleaned = raw
    .replace(/[\s~^:?*[\\\x00-\x1f]+/g, "-")
    .replace(/\/{2,}/g, "/")
    .replace(/^[./-]+|[./-]+$/g, "")
    .replace(/-+$/g, "");
  if (!cleaned) throw new Error(`分支命名模板渲染结果非法: ${raw}`);
  return cleaned;
}

/** 工作树根目录：设置页配置优先，否则落在 git 公共目录下的 myagent-worktrees */
export function worktreeRootOf(repoRoot: string, commonDir?: string): string {
  const configured = engineSettings.get().worktrees.root.trim();
  if (configured) return path.resolve(configured);
  const gitCommonDir = commonDir ?? path.resolve(repoRoot, git(repoRoot, ["rev-parse", "--git-common-dir"]));
  return path.join(gitCommonDir, "myagent-worktrees");
}

/**
 * 为任务创建隔离 worktree：
 * - 分支名来自设置页「Git → 分支命名模板」（{taskId} 占位符），默认 myagent/<taskId>；
 * - worktree 落在设置页「Worktrees → 根目录」或 git 公共目录下的 myagent-worktrees/<taskId>。
 */
/** 安全软链主仓库已忽略的 node_modules 到 worktree，避免隔离沙箱缺少依赖导致无法跑类型检查/单测 */
function linkIgnoredNodeModules(repoRoot: string, worktreePath: string): void {
  const candidates: string[] = ["node_modules"];
  for (const container of ["apps", "packages"]) {
    const dir = path.join(repoRoot, container);
    if (!fs.existsSync(dir)) continue;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        candidates.push(path.join(container, entry.name, "node_modules"));
      }
    } catch {
      // 忽略不可读目录
    }
  }
  const present = candidates.filter(rel => {
    const dst = path.join(worktreePath, rel);
    return fs.existsSync(path.join(repoRoot, rel)) && !fs.existsSync(dst) && fs.existsSync(path.dirname(dst));
  }).map(rel => rel.split(path.sep).join("/"));
  if (!present.length) return;

  // NUL framing keeps spaces and newlines literal. Only link paths present in both lists.
  let ignored: Set<string>;
  try {
    const matched = execFileSync("git", ["check-ignore", "-z", "--stdin"], {
      cwd: repoRoot, input: present.join("\0") + "\0", encoding: "utf8",
      timeout: 5_000, stdio: ["pipe", "pipe", "ignore"]
    });
    ignored = new Set(matched.split("\0"));
  } catch {
    return; // Git also exits non-zero if none of the candidates are ignored.
  }
  for (const rel of present) {
    if (!ignored.has(rel)) continue;
    try {
      fs.symlinkSync(path.join(repoRoot, rel), path.join(worktreePath, rel), "dir");
    } catch {
      // 非忽略目录或软链失败时静默跳过
    }
  }
}

type PinnedCommit = { repository: string; headSha: string };

/** Only an already present object in the explicitly configured GitHub project can be used. */
export function verifyProjectCommit(workspacePath: string, pin: PinnedCommit) {
  const origin = git(workspacePath, ["config", "--get", "remote.origin.url"]);
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-z\d-]+\/[a-z\d._-]+?)(?:\.git)?\/?$/i.exec(origin);
  if (!match || match[1].toLowerCase() !== pin.repository.toLowerCase()) {
    throw new Error("项目 origin 与 GitHub 检查仓库不一致");
  }
  if (!/^[a-f0-9]{40}$/.test(pin.headSha)) throw new Error("无效的 GitHub 提交");
  try {
    // Disable implicit object downloads from partial clones, too.
    const sha = git(workspacePath, ["rev-parse", "--verify", pin.headSha + "^{commit}"], GIT_TIMEOUT_MS,
      { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" });
    if (sha === pin.headSha) return sha;
  } catch { /* Show a bounded message, never an origin URL or credentials. */ }
  throw new Error("本机尚无该 PR 的提交，请同步后再试");
}

export function createWorktree(workspacePath: string, taskId: string, pin?: PinnedCommit): WorktreeInfo {
  if (!fs.existsSync(workspacePath)) {
    throw new Error(`项目目录不存在: ${workspacePath}`);
  }
  // --revs-only omits HEAD on a new branch. The common directory may be relative
  // to the supplied workspace, which can be below a linked worktree's root.
  let metadata: string[];
  try {
    metadata = git(workspacePath, [
      "rev-parse", "--is-inside-work-tree", "--show-toplevel", "--git-common-dir", "--revs-only", "HEAD"
    ]).split(/\r?\n/);
  } catch {
    throw new Error("该项目不是 Git 仓库，无法使用工作树隔离。请切换为「本地目录」模式，或先 git init 并提交一次。");
  }
  const [inside, repoRoot, common, head] = metadata;
  if (inside !== "true" || !repoRoot || !common || metadata.length > 4 || (head && !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(head))) {
    throw new Error("无法确定 Git 仓库根目录或基线，请核对项目路径。");
  }
  const baseRef = pin ? verifyProjectCommit(repoRoot, pin) : head;
  if (!baseRef) {
    throw new Error("Git 仓库还没有任何提交，无法创建工作树。请先完成一次初始提交。");
  }

  const commonDir = path.resolve(fs.realpathSync(workspacePath), common);
  const worktreePath = path.join(worktreeRootOf(repoRoot, commonDir), taskId);
  const branch = sanitizeBranch(engineSettings.get().git.branchTemplate.replace(/\{taskId\}/g, taskId));

  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  git(repoRoot, ["worktree", "add", "-b", branch, worktreePath, baseRef]);
  if (!pin) linkIgnoredNodeModules(repoRoot, worktreePath);
  return { worktreePath, branch, baseRef, repoRoot };
}

export interface WorktreeCommitResult {
  hasChanges: boolean;
  changedFiles: number;
  diffStat: string;
}

const paths = ["--", ".", ":(exclude)node_modules", ":(exclude)**/node_modules"];

export interface WorktreeRevision {
  branch: string;
  parent: string;
  tree: string;
}

function requireBranch(info: WorktreeInfo) {
  if (!info.worktreePath || !fs.existsSync(info.worktreePath)) throw new Error("任务工作树已不存在");
  if (git(info.worktreePath, ["symbolic-ref", "--quiet", "HEAD"]) !== `refs/heads/${info.branch}`) {
    throw new Error("工作树当前分支与任务分支不一致");
  }
}

/** Capture exactly the content being offered for manual review, without changing the user's index. */
export function reviewWorktree(info: WorktreeInfo): WorktreeRevision {
  requireBranch(info);
  return withSnapshot(info, git(info.worktreePath, ["rev-parse", "HEAD"]), revision => revision);
}

function withSnapshot<T>(
  info: WorktreeInfo,
  parent: string,
  use: (revision: WorktreeRevision, indexEnv: NodeJS.ProcessEnv) => T
): T {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-review-"));
  const env = { ...process.env, GIT_INDEX_FILE: path.join(temp, "index") };
  try {
    git(info.worktreePath, ["read-tree", parent], GIT_TIMEOUT_MS, env);
    git(info.worktreePath, ["add", "-A", ...paths], GIT_TIMEOUT_MS, env);
    const tree = git(info.worktreePath, ["write-tree"], GIT_TIMEOUT_MS, env);
    return use({ branch: info.branch, parent, tree }, env);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

/** Recovery is read-only. A different commit with similar files is not a receipt. */
export function inspectWorktreeCommit(info: WorktreeInfo, revision: WorktreeRevision, operationId: string) {
  requireBranch(info);
  const { worktreePath, branch, baseRef } = info;
  const [commitSha, parents, tree, ...text] = git(worktreePath, ["show", "-s", "--format=%H%n%P%n%T%n%B", "HEAD"]).split("\n");
  const originalTree = commitSha === revision.parent ? tree : git(worktreePath, ["rev-parse", revision.parent + "^{tree}"]);
  const matches = originalTree === revision.tree
    ? commitSha === revision.parent
    : parents === revision.parent && text.at(-1) === `Ocira-Operation: ${operationId}`;
  const mismatch = "工作树与已核验的结果不一致，请核对任务分支";
  if (branch !== revision.branch || !matches || tree !== revision.tree) throw new Error(mismatch);

  // Only a completely clean checkout at the original base has an empty cumulative diff.
  // The summary historically includes paths excluded from the task's commit, so check all paths first.
  const status = ["status", "--porcelain", "--untracked-files=normal"];
  if (commitSha === baseRef && !git(worktreePath, status)) {
    return { commitSha, hasChanges: false, changedFiles: 0, diffStat: "" };
  }
  if (git(worktreePath, [...status, ...paths])) throw new Error(mismatch);
  return { ...summarizeDiff(worktreePath, baseRef), commitSha };
}

// Porcelain v2 includes the real index object IDs. Include individual untracked paths
// and keep status read-only while the caller persists the intent.
function checkoutState(info: WorktreeInfo, parent: string): string {
  const state = git(info.worktreePath, [
    "--no-optional-locks", "status", "--porcelain=v2", "--branch", "--no-ahead-behind",
    "-z", "--untracked-files=all", ...paths
  ]);
  if (!state.startsWith(`# branch.oid ${parent}\0# branch.head ${info.branch}\0`)) {
    throw new Error("分支已变化，请重新核对");
  }
  return state;
}

/** Persist the exact staged tree before Git can advance the branch. */
export function commitWorktreeChanges(info: WorktreeInfo, message: string, attempt?: {
  id: string;
  reviewed?: WorktreeRevision;
  prepare: (revision: WorktreeRevision, willCommit: boolean) => string;
}): WorktreeCommitResult & { commitSha?: string } {
  requireBranch(info);
  const { worktreePath, branch, baseRef } = info;
  const [parent, previousTree] = git(worktreePath, ["rev-parse", "HEAD", "HEAD^{tree}"]).split(/\r?\n/);
  if (attempt?.reviewed && (parent !== attempt.reviewed.parent || branch !== attempt.reviewed.branch)) {
    throw new Error("分支已变化，请重新核对");
  }
  const prepared = attempt && withSnapshot(info, parent, (snapshot, indexEnv) => {
    if (attempt.reviewed && snapshot.tree !== attempt.reviewed.tree) throw new Error("内容已变化，请重新核对");
    const willCommit = snapshot.tree !== previousTree;
    const before = willCommit ? checkoutState(info, parent) : undefined;
    const operationId = attempt.prepare(snapshot, willCommit);
    // Status detects changes to the index and new paths. Compare the files against the
    // temporary index too, since editing an already modified file can leave status unchanged.
    if (willCommit && (checkoutState(info, parent) !== before ||
        git(worktreePath, ["diff", "--name-only", "-z", ...paths], GIT_TIMEOUT_MS, indexEnv))) {
      throw new Error("内容已变化，请重新核对");
    }
    return { snapshot, operationId };
  });
  if (prepared && prepared.snapshot.tree === previousTree) {
    return inspectWorktreeCommit(info, prepared.snapshot, prepared.operationId);
  }
  if (prepared || git(worktreePath, ["status", "--porcelain", ...paths])) git(worktreePath, ["add", "-A", ...paths]);
  const tree = git(worktreePath, ["write-tree"]);
  if (prepared && tree !== prepared.snapshot.tree) throw new Error("暂存内容已变化，请重新核对");
  const revision = { branch, parent, tree };
  if (tree !== previousTree) {
    requireBranch(info);
    if (parent !== git(worktreePath, ["rev-parse", "HEAD"]) || tree !== git(worktreePath, ["write-tree"])) {
      throw new Error("工作树在提交前发生变化");
    }
    const trailer = attempt && prepared ? ["-m", `Ocira-Attempt: ${attempt.id}\nOcira-Operation: ${prepared.operationId}`] : [];
    git(worktreePath, ["commit", "-m", message, ...trailer, "--no-verify"]);
  }
  return prepared ? inspectWorktreeCommit(info, revision, prepared.operationId) : summarizeDiff(worktreePath, baseRef);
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

/** Read-only fingerprint of the receiving repository, including staged and merge states. */
export function applicationTarget(root: string) {
  const branch = git(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const head = git(root, ["rev-parse", "HEAD"]);
  let mergeHead: string | undefined;
  try { mergeHead = git(root, ["rev-parse", "--verify", "MERGE_HEAD"]); } catch { /* no merge */ }
  const index = createHash("sha256").update(git(root, ["ls-files", "--stage", "-z"])).digest("hex");
  const dirty = !!git(root, ["status", "--porcelain", "--untracked-files=normal"]);
  if (!dirty) git(root, ["diff", "--quiet", "--no-ext-diff"]);
  return { branch, head, index, mergeHead: mergeHead ?? null, dirty };
}

export interface WorktreeApplyResult {
  applied: boolean;
  changedFiles: number;
  message: string;
}

/**
 * 把任务分支变更应用回主工作区，合并策略来自设置页「Git → 合并策略」：
 * - squash：合并成一个暂存变更（不提交），与原行为一致；
 * - merge：--no-commit --no-ff，保留分支历史但停在暂存态，由用户审查后自行 commit；
 * - rebase：在工作树内把任务分支重放到主工作区 HEAD，主工作区再快进（会在主分支产生提交）。
 * 先检查冲突，不以 reset 或 clean 清除可能属于用户的并发改动。
 */
export function applyWorktreeToWorkspace(
  info: WorktreeInfo,
  commitMessage: string,
  strategy: MergeStrategy = engineSettings.get().git.mergeStrategy,
  operation?: { id: string; reviewed: WorktreeRevision; before?: ReturnType<typeof applicationTarget>; pinned?: string }
): WorktreeApplyResult {
  const { repoRoot, worktreePath, branch } = info;
  const dirty = git(repoRoot, ["status", "--porcelain"]);
  if (dirty) {
    throw new Error("本地工作区存在未提交变更，请先提交或 git stash 后再应用任务变更。");
  }
  const summary = commitWorktreeChanges(info, commitMessage, operation ? {
    id: operation.id, reviewed: operation.reviewed, prepare: () => operation.id
  } : undefined);
  if (!summary.hasChanges) {
    return { applied: false, changedFiles: 0, message: "任务没有产生任何代码变更" };
  }

  const target = operation?.before;
  const assertTarget = () => {
    if (target && JSON.stringify(applicationTarget(repoRoot)) !== JSON.stringify(target)) {
      throw new Error("本地分支、暂存区或工作区已变化，未应用。");
    }
  };
  const source = summary.commitSha ?? git(worktreePath, ["rev-parse", "HEAD"]);
  if (operation?.pinned && source !== operation.pinned) throw new Error("候选版本已变化，请重新验收");
  assertTarget();

  if (strategy === "rebase") {
    const mainHead = git(repoRoot, ["rev-parse", "HEAD"]);
    try {
      // 任务分支被工作树检出，rebase 必须在工作树内做
      if (!operation?.pinned) git(worktreePath, ["rebase", "--onto", mainHead, info.baseRef]);
    } catch (err) {
      try {
        git(worktreePath, ["rebase", "--abort"]);
      } catch {
        /* noop */
      }
      throw new Error(`任务变更与本地代码冲突（rebase），已中止。请手动处理分支 ${branch}。原始错误: ${String(err).slice(0, 300)}`);
    }
    try {
      const tip = operation?.pinned ?? git(worktreePath, ["rev-parse", "HEAD"]);
      assertTarget();
      git(repoRoot, ["merge", "--no-overwrite-ignore", "--ff-only", tip]);
    } catch (err) {
      throw new Error(`rebase 后快进失败，主工作区未改动。原始错误: ${String(err).slice(0, 300)}`);
    }
    return {
      applied: true,
      changedFiles: summary.changedFiles,
      message: `已把 ${summary.changedFiles} 个文件的变更 rebase 到本地分支并快进（已提交）`
    };
  }

  try {
    // A divergent history must merge cleanly in memory before touching the checkout.
    if (git(repoRoot, ["rev-parse", "HEAD"]) !== info.baseRef) {
      git(repoRoot, ["merge-tree", "--write-tree", "HEAD", source]);
    }
    assertTarget();
    if (strategy === "merge") git(repoRoot, ["merge", "--no-overwrite-ignore", "--no-commit", "--no-ff", source]);
    else git(repoRoot, ["merge", "--no-overwrite-ignore", "--squash", source]);
  } catch (err) {
    throw new Error(`应用中止，未强制清理任何文件。请核对工作区和分支 ${branch}。原始错误: ${String(err).slice(0, 300)}`);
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

export interface WorktreeListItem {
  worktreePath: string;
  branch: string | null;
}

/** 仓库当前登记的全部工作树（git worktree list --porcelain） */
export function listWorktrees(repoRoot: string): WorktreeListItem[] {
  const out = git(repoRoot, ["worktree", "list", "--porcelain"]);
  const items: WorktreeListItem[] = [];
  let current: WorktreeListItem | null = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (current) items.push(current);
      current = { worktreePath: line.slice("worktree ".length).trim(), branch: null };
    } else if (line.startsWith("branch ") && current) {
      current.branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
    }
  }
  if (current) items.push(current);
  return items;
}

/** 只删工作树目录、保留分支（自动清理 / 归档用：分支里的提交仍可恢复） */
export function removeWorktreeDir(repoRoot: string, worktreePath: string): boolean {
  if (!fs.existsSync(worktreePath)) {
    try {
      git(repoRoot, ["worktree", "prune"]);
    } catch {
      /* noop */
    }
    return false;
  }
  // Never force cleanup: Git must reject both local edits and untracked data.
  // Explicit task discard remains a separate action with its own confirmation.
  git(repoRoot, ["worktree", "remove", worktreePath]);
  try {
    git(repoRoot, ["worktree", "prune"]);
  } catch {
    /* noop */
  }
  return true;
}
