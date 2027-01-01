/**
 * 工作树原子提交事务框架（Snapshot → Clean Stage & Commit → Receipt Verify）。
 *
 * 将「只读快照核验」「非交互安全提交」「提交后凭据复核」拆成清晰的三阶段事务，
 * 并统一错误分类（WorktreeCommitError），避免上层结算逻辑吞掉底层 Git 失败原因。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { replacedDependencyLinks } from "./worktree-dependencies.js";
import type { WorktreeInfo } from "./git-worktree.js";
import { contentVersion, validSvg } from "./file-version.js";

const GIT_TIMEOUT_MS = 30_000;
const LOCK_RETRY_DELAY_MS = 150;

export const WORKTREE_COMMIT_PATHS = ["--", ".", ":(exclude)node_modules", ":(exclude)**/node_modules"] as const;

export interface WorktreeCommitResult {
  hasChanges: boolean;
  changedFiles: number;
  diffStat: string;
}

export interface WorktreeRevision {
  branch: string;
  parent: string;
  tree: string;
}

export interface WorktreeVerifiedCommit extends WorktreeCommitResult {
  commitSha: string;
}

export type WorktreeCommitErrorCode =
  | "WORKTREE_MISSING"
  | "BRANCH_MISMATCH"
  | "CONTENT_DRIFT"
  | "GIT_LOCKED"
  | "GIT_COMMIT_FAILED"
  | "VERIFICATION_FAILED";

export class WorktreeCommitError extends Error {
  constructor(
    readonly code: WorktreeCommitErrorCode,
    message: string,
    readonly detail?: string
  ) {
    super(message);
    this.name = "WorktreeCommitError";
  }

  /** 面向用户与日志的精简错误描述（保留具体原因，不含敏感路径堆叠）。 */
  userMessage(): string {
    const reason = (this.detail || this.message).split(/\r?\n/)[0].trim().slice(0, 140);
    return `工作树自动提交失败（${reason}），请检查任务分支和 Git 状态，审阅改动后再手动应用。`;
  }
}

function runGit(cwd: string, args: readonly string[], timeoutMs = GIT_TIMEOUT_MS, env?: NodeJS.ProcessEnv): string {
  return execFileSync("git", [...args], {
    cwd,
    env,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

function runGitRaw(
  cwd: string,
  args: readonly string[],
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv; input?: Buffer } = {}
): string {
  return execFileSync("git", [...args], {
    cwd,
    env: options.env,
    input: options.input,
    encoding: "utf8",
    timeout: options.timeoutMs ?? GIT_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
    stdio: [options.input ? "pipe" : "ignore", "pipe", "pipe"]
  });
}

/** Return the subset of relative paths that Git currently ignores (and would omit from commits). */
export function findGitIgnoredPaths(cwd: string, paths: readonly string[]): string[] {
  const normalized = [...new Set(paths.map(p => p.replaceAll("\\", "/").replace(/^\.\//, "")).filter(Boolean))];
  if (!normalized.length) return [];
  try {
    const out = execFileSync("git", ["check-ignore", "-z", "--stdin"], {
      cwd,
      input: Buffer.from(normalized.join("\0") + "\0", "utf8"),
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 1024 * 1024,
      stdio: ["pipe", "pipe", "ignore"]
    });
    const matched = new Set(out.split("\0").filter(Boolean));
    return normalized.filter(p => matched.has(p));
  } catch {
    return [];
  }
}

/** Examine the exact isolated tree that will be committed. A rename away, deletion,
 * ignored file or symlink can never count as a delivered file. */
export function checkDeliveryTree(info: WorktreeInfo, tree: string, outputs: string[], versions?: ReadonlyMap<string, string>, strict = !!versions) {
  const paths = outputs.map(file => ":(literal)" + file);
  const changed = new Set(runGitRaw(info.worktreePath, ["diff", "--no-ext-diff", "--no-renames",
    "--name-only", "-z", info.baseRef, tree, "--", ...(strict ? [] : paths)]).split("\0").filter(Boolean));
  const outside = strict && [...changed].some(name => !outputs.includes(name));
  const verified = outputs.map(name => {
    if (!changed.has(name)) return false;
    const file = runGitRaw(info.worktreePath, ["--literal-pathspecs", "ls-tree", "-z", "-l", tree, "--", name]);
    const blob = /^100(?:644|755) blob ([a-f0-9]+)\s+(\d+)\t/u.exec(file);
    if (!blob || !Number(blob[2])) return false;
    const svg = /\.svg$/i.test(name);
    if (!versions && !svg) return true;
    const maxBuffer = 16 * 1024 * 1024;
    if (Number(blob[2]) > maxBuffer) return false;
    const bytes = execFileSync("git", ["cat-file", "blob", blob[1]], {
      cwd: info.worktreePath, timeout: GIT_TIMEOUT_MS, maxBuffer, stdio: ["ignore", "pipe", "pipe"]
    });
    // The staged bytes may differ from the working copy (filters, late edits, prior index entries).
    if (versions && versions.get(name) !== contentVersion(bytes)) return false;
    if (!svg) return true;
    try { return validSvg(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { return false; }
  });
  const missingNames = outputs.filter((name, index) => !verified[index] && !changed.has(name));
  const ignored = missingNames.length
    ? findGitIgnoredPaths(info.worktreePath, missingNames).filter(name => {
        try { return fs.lstatSync(path.join(info.worktreePath, name)).isFile(); }
        catch { return false; }
      })
    : [];
  return { outside, missing: verified.filter(ok => !ok).length, ignored };
}

export function observeWorktreeDirty(info: WorktreeInfo) {
  try {
    assertWorktreeBranch(info);
    const raw = runGitRaw(info.worktreePath, ["--no-optional-locks", "status", "--porcelain=v1", "-z",
      "--untracked-files=normal", ...WORKTREE_COMMIT_PATHS]);
    return parsePorcelainV1Paths(raw).length > 0;
  } catch { return undefined; }
}

export function extractGitErrorDetail(err: unknown): string {
  if (err && typeof err === "object") {
    const stderr = (err as { stderr?: unknown }).stderr;
    if (typeof stderr === "string" && stderr.trim()) return stderr.trim();
    if (Buffer.isBuffer(stderr) && stderr.length > 0) return stderr.toString("utf8").trim();
  }
  return err instanceof Error ? err.message : String(err);
}

function hasNodeModulesSegment(filePath: string): boolean {
  return filePath.split(/[\\/]/).includes("node_modules");
}

/**
 * 解析 `git status --porcelain=v1 -z --untracked-files=all` 原始输出（不可 trim，首字符可能为空格）。
 * 自动过滤任何位于 `node_modules` 下的路径，既避免把未忽略的依赖目录提交入库，
 * 也彻底规避 Git 在 `git add -A -- . :(exclude)node_modules` 下遇到 `.gitignore` 忽略符号链接时以 exit 1 报错的已知缺陷。
 */
export function parsePorcelainV1Paths(raw: string): string[] {
  if (!raw) return [];
  const tokens = raw.split("\0");
  const seen = new Set<string>();
  const paths: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const currentPath = entry.slice(3);
    if (currentPath && !hasNodeModulesSegment(currentPath) && !seen.has(currentPath)) {
      seen.add(currentPath);
      paths.push(currentPath);
    }
    if (xy.includes("R") || xy.includes("C")) {
      const origPath = tokens[++i];
      if (origPath && !hasNodeModulesSegment(origPath) && !seen.has(origPath)) {
        seen.add(origPath);
        paths.push(origPath);
      }
    }
  }
  return paths;
}

/**
 * 安全暂存工作树改动：先用 `status --porcelain=v1 -z` 列出真实非忽略改动并剔除 `node_modules`，
 * 再通过 `--literal-pathspecs add -A --pathspec-from-file=- --pathspec-file-nul` 精确暂存。
 * 彻底绕开 Git 对 `:(exclude)node_modules` 触发「The following paths are ignored: node_modules (exit 1)」的缺陷，
 * 并内置锁冲突重试与真实 stderr 透出。
 */
function stageWorktreeChanges(worktreePath: string, env?: NodeJS.ProcessEnv): void {
  const statusRaw = runGitRaw(
    worktreePath,
    ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all", ...WORKTREE_COMMIT_PATHS],
    { env }
  );
  const paths = parsePorcelainV1Paths(statusRaw);
  if (paths.length === 0) return;

  const payload = Buffer.from(`${paths.join("\0")}\0`, "utf8");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      runGitRaw(
        worktreePath,
        ["--literal-pathspecs", "add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"],
        { env, input: payload }
      );
      return;
    } catch (err) {
      const detail = extractGitErrorDetail(err);
      if (isGitLockError(detail)) {
        if (attempt === 0) {
          sleepSync(LOCK_RETRY_DELAY_MS);
          continue;
        }
        throw new WorktreeCommitError("GIT_LOCKED", "Git 索引锁被占用，无法暂存改动", detail);
      }
      throw new WorktreeCommitError("GIT_COMMIT_FAILED", "暂存工作树改动失败", detail);
    }
  }
}

function isGitLockError(detail: string): boolean {
  return /\.lock['"]?\s*:|Unable to create .*\.lock|Another git process seems to be running/i.test(detail);
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function hasGitConfig(cwd: string, key: string): boolean {
  try {
    return Boolean(runGit(cwd, ["config", "--get", key]));
  } catch {
    return false;
  }
}

/** A directory-only ignore rule covers the dependency directory in the
 * project but not the symlink Ocira creates in its checkout. Exempt only
 * those exact links. Keep tracked files, ordinary files and retargeted links. */
export function untrackedWorktreeFiles(worktreePath: string, repoRoot?: string): string[] {
  const files = runGitRaw(worktreePath, ["ls-files", "-z", "--others", "--exclude-standard"]).split("\0").filter(Boolean);
  if (!repoRoot || worktreePath === repoRoot) return files;
  for (const name of replacedDependencyLinks(worktreePath, repoRoot)) if (!files.includes(name)) files.push(name);
  // Older checkouts predate worktree-specific excludes. Verify those exact links.
  const links = files.filter(file => {
    if (!/(?:^|\/)node_modules$/u.test(file)) return false;
    try {
      const target = path.join(repoRoot, file);
      return fs.readlinkSync(path.join(worktreePath, file)) === target && fs.statSync(target).isDirectory();
    } catch { return false; }
  });
  if (!links.length) return files;
  const ignored = new Set(findGitIgnoredPaths(repoRoot, links));
  return files.filter(file => !ignored.has(file));
}

export function summarizeWorktreeDiff(worktreePath: string, baseRef: string, repoRoot?: string): WorktreeCommitResult {
  try {
    const names = runGitRaw(worktreePath, ["diff", "--name-only", "-z", baseRef]);
    const files = new Set([...names.split("\0").filter(Boolean), ...untrackedWorktreeFiles(worktreePath, repoRoot)]);
    const diffStat = runGit(worktreePath, ["diff", "--stat", baseRef]);
    return { hasChanges: files.size > 0, changedFiles: files.size, diffStat: diffStat.slice(0, 4000) };
  } catch {
    return { hasChanges: false, changedFiles: 0, diffStat: "" };
  }
}

function assertWorktreeBranch(info: WorktreeInfo): void {
  if (!info.worktreePath || !fs.existsSync(info.worktreePath)) {
    throw new WorktreeCommitError("WORKTREE_MISSING", "任务工作树已不存在");
  }
  const [root, common, headRef] = runGit(info.worktreePath,
    ["rev-parse", "--show-toplevel", "--git-common-dir", "--symbolic-full-name", "HEAD"]).split(/\r?\n/);
  const repoGit = path.join(info.repoRoot, ".git");
  const expected = fs.statSync(repoGit, { throwIfNoEntry: false })?.isDirectory() ? repoGit :
    path.resolve(info.repoRoot, runGit(info.repoRoot, ["rev-parse", "--git-common-dir"]));
  if (fs.realpathSync(root) !== fs.realpathSync(info.worktreePath) ||
      fs.realpathSync(path.resolve(root, common)) !== fs.realpathSync(expected)) {
    throw new WorktreeCommitError("BRANCH_MISMATCH", "工作树路径或所属仓库不一致");
  }
  if (replacedDependencyLinks(info.worktreePath, info.repoRoot).length) {
    throw new WorktreeCommitError("CONTENT_DRIFT", "任务依赖软链已被替换，请先核对实际文件。");
  }
  if (headRef !== `refs/heads/${info.branch}`) {
    throw new WorktreeCommitError("BRANCH_MISMATCH", "工作树当前分支与任务分支不一致");
  }
}

function readCheckoutFingerprint(info: WorktreeInfo, parent: string): string {
  const state = runGit(info.worktreePath, [
    "--no-optional-locks", "status", "--porcelain=v2", "--branch", "--no-ahead-behind",
    "-z", "--untracked-files=all", ...WORKTREE_COMMIT_PATHS
  ]);
  if (!state.startsWith(`# branch.oid ${parent}\0# branch.head ${info.branch}\0`)) {
    throw new WorktreeCommitError("BRANCH_MISMATCH", "分支已变化，请重新核对");
  }
  return state;
}

/** 在隔离临时索引中计算精确树哈希，完全不污染工作树真实索引。 */
function withIsolatedSnapshot<T>(
  info: WorktreeInfo,
  parent: string,
  use: (revision: WorktreeRevision, indexEnv: NodeJS.ProcessEnv) => T
): T {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-review-"));
  const env = { ...process.env, GIT_INDEX_FILE: path.join(temp, "index") };
  try {
    runGit(info.worktreePath, ["read-tree", parent], GIT_TIMEOUT_MS, env);
    stageWorktreeChanges(info.worktreePath, env);
    const tree = runGit(info.worktreePath, ["write-tree"], GIT_TIMEOUT_MS, env);
    return use({ branch: info.branch, parent, tree }, env);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

/** Cheap identity check before consulting an earlier task. Do not stage its dirty files. */
export function currentWorktreeHead(info: WorktreeInfo): string {
  assertWorktreeBranch(info);
  return runGit(info.worktreePath, ["rev-parse", "HEAD"]);
}

/** A manual follow-up can supply a reference, never a delivery receipt.
 * Limit it to one direct child that changes exactly the declared files. */
export function retainedOutputCommit(info: WorktreeInfo, outputs: string[]) {
  if (!outputs.length) return;
  const head = currentWorktreeHead(info);
  if (head === info.baseRef || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(head)) return;
  if (runGit(info.worktreePath, ["rev-list", "--parents", "-n1", head]) !== head + " " + info.baseRef) return;
  const files = runGitRaw(info.worktreePath, ["diff", "--no-ext-diff", "--no-renames", "--name-only", "-z",
    info.baseRef, head, "--"]).split("\0").filter(Boolean);
  if (files.length !== outputs.length || files.some(f => !outputs.includes(f))) return;
  if (!checkDeliveryTree(info, head, outputs).missing) return head;
}

/** Phase 1（只读）：抓取待人工审阅的精确工作树快照。 */
export function reviewWorktree(info: WorktreeInfo): WorktreeRevision {
  return withIsolatedSnapshot(info, currentWorktreeHead(info), (revision) => revision);
}

/** Phase 3（只读）：核验工作树 HEAD、父提交、树哈希与 Ocira-Operation 凭据。 */
export function inspectWorktreeCommit(
  info: WorktreeInfo,
  revision: WorktreeRevision,
  operationId: string
): WorktreeVerifiedCommit {
  assertWorktreeBranch(info);
  const { worktreePath, branch, baseRef } = info;
  const [commitSha, parents, tree, ...text] = runGit(
    worktreePath,
    ["show", "-s", "--format=%H%n%P%n%T%n%B", "HEAD"]
  ).split("\n");
  const originalTree = commitSha === revision.parent
    ? tree
    : runGit(worktreePath, ["rev-parse", `${revision.parent}^{tree}`]);
  const matches = originalTree === revision.tree
    ? commitSha === revision.parent
    : parents === revision.parent && text.at(-1) === `Ocira-Operation: ${operationId}`;
  const mismatch = "工作树与已核验的结果不一致，请核对任务分支";
  if (branch !== revision.branch || !matches || tree !== revision.tree) {
    throw new WorktreeCommitError("VERIFICATION_FAILED", mismatch);
  }

  const statusArgs = ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=normal", ...WORKTREE_COMMIT_PATHS];
  const dirtyPaths = parsePorcelainV1Paths(runGitRaw(worktreePath, statusArgs));
  if (commitSha === baseRef && dirtyPaths.length === 0) {
    return { commitSha, hasChanges: false, changedFiles: 0, diffStat: "" };
  }
  if (dirtyPaths.length > 0) {
    throw new WorktreeCommitError("VERIFICATION_FAILED", mismatch);
  }
  // A receipt counts only the verified commit, never dependency links or later drafts.
  const names = runGitRaw(worktreePath, ["diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", baseRef, commitSha, "--"]);
  const changedFiles = names.split("\0").filter(Boolean).length;
  const diffStat = runGit(worktreePath, ["diff", "--no-ext-diff", "--stat", baseRef, commitSha, "--"]).slice(0, 4000);
  return { hasChanges: changedFiles > 0, changedFiles, diffStat, commitSha };
}

function buildSafeCommitArgs(cwd: string, message: string, trailer: readonly string[]): string[] {
  const configArgs = ["-c", "commit.gpgsign=false", "-c", "gc.auto=0"];
  if (!hasGitConfig(cwd, "user.name")) configArgs.push("-c", "user.name=Ocira");
  if (!hasGitConfig(cwd, "user.email")) configArgs.push("-c", "user.email=ocira@local");
  return [...configArgs, "commit", "-m", message, ...trailer, "--no-verify"];
}

function commitWithLockRetry(cwd: string, args: readonly string[]): void {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      runGit(cwd, args);
      return;
    } catch (err) {
      const detail = extractGitErrorDetail(err);
      if (isGitLockError(detail)) {
        if (attempt === 0) {
          sleepSync(LOCK_RETRY_DELAY_MS);
          continue;
        }
        throw new WorktreeCommitError("GIT_LOCKED", "Git 锁文件占用，无法完成自动提交", detail);
      }
      throw new WorktreeCommitError("GIT_COMMIT_FAILED", "Git 提交失败", detail);
    }
  }
}

/**
 * 执行完整三阶段原子提交事务：
 * 1. 隔离快照 + 人工审阅校验 + 持久化 prepare 意图；
 * 2. 核对真实索引无独立修改后暂存并执行非交互安全提交（自动防 GPG/gc/缺省身份与短暂锁冲突）；
 * 3. 只读复核 HEAD 凭据，确保落盘结果与快照字节级一致。
 */
export function commitWorktreeChanges(
  info: WorktreeInfo,
  message: string,
  attempt?: {
    id: string;
    reviewed?: WorktreeRevision;
    prepare: (revision: WorktreeRevision, willCommit: boolean) => string;
  }
): WorktreeCommitResult & { commitSha?: string } {
  assertWorktreeBranch(info);
  const { worktreePath, branch, baseRef } = info;
  const [parent, previousTree] = runGit(worktreePath, ["rev-parse", "HEAD", "HEAD^{tree}"]).split(/\r?\n/);
  if (attempt?.reviewed && (parent !== attempt.reviewed.parent || branch !== attempt.reviewed.branch)) {
    throw new WorktreeCommitError("BRANCH_MISMATCH", "分支已变化，请重新核对");
  }

  const prepared = attempt && withIsolatedSnapshot(info, parent, (snapshot, indexEnv) => {
    if (attempt.reviewed && snapshot.tree !== attempt.reviewed.tree) {
      throw new WorktreeCommitError("CONTENT_DRIFT", "内容已变化，请重新核对");
    }
    const willCommit = snapshot.tree !== previousTree;
    const before = willCommit ? readCheckoutFingerprint(info, parent) : undefined;
    const operationId = attempt.prepare(snapshot, willCommit);
    if (
      willCommit &&
      (readCheckoutFingerprint(info, parent) !== before ||
        runGit(worktreePath, ["diff", "--name-only", "-z", ...WORKTREE_COMMIT_PATHS], GIT_TIMEOUT_MS, indexEnv))
    ) {
      throw new WorktreeCommitError("CONTENT_DRIFT", "内容已变化，请重新核对");
    }
    return { snapshot, operationId };
  });

  if (prepared && prepared.snapshot.tree === previousTree) {
    return inspectWorktreeCommit(info, prepared.snapshot, prepared.operationId);
  }

  if (prepared || parsePorcelainV1Paths(runGitRaw(worktreePath, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all", ...WORKTREE_COMMIT_PATHS])).length > 0) {
    // Never discard a distinct index-only draft (including a partially staged file).
    if (prepared) {
      const index = runGit(worktreePath, ["write-tree"]);
      if (index !== previousTree && index !== prepared.snapshot.tree) {
        throw new WorktreeCommitError("CONTENT_DRIFT", "暂存区存在独立修改，已保留现场");
      }
    }
    stageWorktreeChanges(worktreePath);
  }
  const tree = runGit(worktreePath, ["write-tree"]);
  if (prepared && tree !== prepared.snapshot.tree) {
    throw new WorktreeCommitError("CONTENT_DRIFT", "暂存内容已变化，请重新核对");
  }

  const revision: WorktreeRevision = { branch, parent, tree };
  if (tree !== previousTree) {
    assertWorktreeBranch(info);
    if (parent !== runGit(worktreePath, ["rev-parse", "HEAD"]) || tree !== runGit(worktreePath, ["write-tree"])) {
      throw new WorktreeCommitError("CONTENT_DRIFT", "工作树在提交前发生变化");
    }
    const trailer = attempt && prepared
      ? ["-m", `Ocira-Attempt: ${attempt.id}\nOcira-Operation: ${prepared.operationId}`]
      : [];
    commitWithLockRetry(worktreePath, buildSafeCommitArgs(worktreePath, message, trailer));
  }

  if (prepared) {
    return inspectWorktreeCommit(info, revision, prepared.operationId);
  }
  const summary = summarizeWorktreeDiff(worktreePath, baseRef, info.repoRoot);
  return { ...summary, commitSha: runGit(worktreePath, ["rev-parse", "HEAD"]) };
}

const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const localEnv = () => ({ ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" });

/** Read-only evidence: never synthesize a tree with add/write-tree during recovery. */
export function deliverySnapshot(cwd: string, baseRef: string) {
  if (!objectId.test(baseRef)) throw new WorktreeCommitError("VERIFICATION_FAILED", "无效基线");
  const env = localEnv();
  const [headSha, treeSha, baseTree] = runGit(cwd, ["rev-parse", "HEAD", "HEAD^{tree}", `${baseRef}^{tree}`], GIT_TIMEOUT_MS, env).split(/\r?\n/);
  const actualBranch = runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"], GIT_TIMEOUT_MS, env);
  const pending = runGitRaw(cwd, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "-uall", ...WORKTREE_COMMIT_PATHS], { env });
  const pendingPaths = parsePorcelainV1Paths(pending);
  const changed = runGitRaw(cwd, ["diff", "--name-only", "--no-renames", "-z", baseRef, headSha, "--"], { env });
  return { headSha, treeSha, baseTree, actualBranch, dirty: pendingPaths.length > 0,
    pendingFiles: pendingPaths.length, changedFiles: changed.split("\0").filter(Boolean).length };
}

/** Validate immutable objects rather than trusting the event's changedFiles counter. */
export function verifiedHistory(root: string, branch: string, base: string, sha: string,
  tree: string, baseTree: string, outputs: string[], edit: boolean, legacy = false) {
  if (![base, sha, tree].every(value => objectId.test(value)) || !branch || (!legacy && !objectId.test(baseTree))) return false;
  const git = (...args: string[]) => runGit(root, args, GIT_TIMEOUT_MS, localEnv());
  try {
    git("check-ref-format", `refs/heads/${branch}`);
    const original = git("rev-parse", `${base}^{tree}`);
    if (git("rev-parse", `${sha}^{tree}`) !== tree || (!legacy && original !== baseTree)) return false;
    git("merge-base", "--is-ancestor", base, sha);
    try { git("merge-base", "--is-ancestor", sha, `refs/heads/${branch}`); }
    catch { git("merge-base", "--is-ancestor", sha, "HEAD"); }
    if (!edit) return true;
    if (tree === original) return false;
    const names = git("diff", "--no-renames", "--name-only", "-z", base, sha, "--").split("\0").filter(Boolean);
    // Prior contracts listed required outputs, not an exclusive write set.
    return names.length > 0 && (!outputs.length ||
      (legacy || names.length === outputs.length) && outputs.every(n => names.includes(n)));
  } catch { return false; }
}
