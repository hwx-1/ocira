import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createTwoFilesPatch } from "diff";
import type {
  GitChangesResult,
  GitReviewRange,
  GitReviewTargets,
  GitDiffScope,
  GitFileChange,
  GitFileDiffResult,
  GitPathOperationResult,
  GitStatusResult,
  PrStatusResult, PrCheck, PrComment, PrCreateResult
} from "@myagent/protocol-sdk";
import { sensitive, status as collabStatus } from "./collab-scan.js";
import { modelPool } from "../model-pool/gateway.js";
import { engineSettings } from "../system/settings.js";

/**
 * Git 集成（对齐 Orca 的 Git Integration）：
 * - 状态 / diff / 提交 / 推送（全部 execFileSync 参数数组，杜绝 shell 注入，绝不 force push）；
 * - 用模型池起草提交信息与 PR 描述；
 * - 通过 gh CLI 读取 PR 的检查结果与评审意见，供桌面端回灌给 Agent 修复。
 */

const GIT_TIMEOUT_MS = 30_000;
const MAX_DIFF_CHARS = 12_000;

function git(cwd: string, args: string[], timeoutMs = GIT_TIMEOUT_MS): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

/** 不 trim：porcelain 首行的前导空格是状态位的一部分，trim 会把路径切错 */
function gitRaw(cwd: string, args: string[], timeoutMs = GIT_TIMEOUT_MS): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"]
  });
}

function run(cmd: string, args: string[], cwd: string): string {
  return execFileSync(cmd, args, {
    cwd,
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

function requireRepo(cwd: string): string {
  if (!fs.existsSync(cwd)) throw new Error(`目录不存在: ${cwd}`);
  const root = git(cwd, ["rev-parse", "--show-toplevel"]);
  return root;
}

const MAX_STATUS_FILES = 5_000;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILE_DIFF_CHARS = 2 * 1024 * 1024;

function gitBuffer(cwd: string, args: string[], maxBuffer = 32 * 1024 * 1024): Buffer {
  return execFileSync("git", args, {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer,
    stdio: ["ignore", "pipe", "pipe"]
  });
}

function gitText(cwd: string, args: string[]): string {
  return gitBuffer(cwd, args).toString("utf8");
}

/** 仓库相对路径校验：拒绝绝对路径、.. 逃逸、NUL 与反斜杠绕过（Git 路径统一用 /） */
export function normalizeRepoPath(input: string): string {
  const raw = String(input ?? "").replace(/\\/g, "/");
  if (!raw || raw.includes("\0") || path.isAbsolute(raw) || /^[a-zA-Z]:\//.test(raw)) {
    throw new Error(`非法的仓库相对路径: ${input}`);
  }
  const normalized = path.posix.normalize(raw);
  if (normalized === "." || normalized === "./" || normalized === ".." || normalized.startsWith("../")) {
    throw new Error(`路径必须位于仓库内: ${input}`);
  }
  return normalized;
}

function decodeRenamePath(value: string): string {
  // -z 已关闭 core.quotePath；保留原样即可。单独函数便于未来处理特殊编码。
  return value;
}

interface NameStatusEntry {
  status: string;
  path: string;
  oldPath?: string;
}

/** 解析 `--name-status -z`：R/C 后跟两个路径，其余状态只有一个路径 */
function parseNameStatus(output: string): NameStatusEntry[] {
  const tokens = output.split("\0").filter(Boolean);
  const result: NameStatusEntry[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const raw = tokens[i];
    const code = raw.slice(0, 1);
    if (code === "R" || code === "C") {
      const oldPath = tokens[++i];
      const next = tokens[++i];
      if (oldPath !== undefined && next !== undefined) result.push({ status: raw, path: next, oldPath });
    } else {
      const filePath = tokens[++i];
      if (filePath !== undefined) result.push({ status: raw, path: filePath });
    }
  }
  return result;
}

interface NumstatEntry {
  path: string;
  oldPath?: string;
  additions: number;
  deletions: number;
  binary: boolean;
}

/** 解析 `--numstat -z -M`：重命名记录为 added \t deleted \t \0 old \0 new \0 */
function parseNumstat(output: string, raw?: Map<string, string>): NumstatEntry[] {
  const tokens = output.split("\0");
  const result: NumstatEntry[] = [];
  let i = 0;
  // With --raw --numstat -z Git sends all raw records first. Consume the
  // status-specific number of names so tabs or colons in a name stay literal.
  while (raw && tokens[i]?.startsWith(":")) {
    const header = tokens[i++];
    const oldName = tokens[i++];
    const name = / [RC]\d+$/.test(header) ? tokens[i++] : oldName;
    if (name) raw.set(name, header);
  }
  for (; i < tokens.length; i++) {
    const line = tokens[i];
    if (!line) continue;
    const firstTab = line.indexOf("\t");
    const secondTab = line.indexOf("\t", firstTab + 1);
    if (firstTab < 0 || secondTab < 0) continue;
    const addRaw = line.slice(0, firstTab);
    const delRaw = line.slice(firstTab + 1, secondTab);
    const firstPath = line.slice(secondTab + 1);
    let oldPath: string | undefined;
    let filePath = firstPath;
    // 普通记录：add\t del\t path；重命名：add\t del\t \0 old \0 new。
    if (firstPath === "") {
      oldPath = tokens[++i];
      filePath = tokens[++i] ?? "";
    }
    if (!filePath) continue;
    result.push({
      path: filePath,
      oldPath,
      additions: addRaw === "-" ? 0 : Number(addRaw) || 0,
      deletions: delRaw === "-" ? 0 : Number(delRaw) || 0,
      binary: addRaw === "-" || delRaw === "-"
    });
  }
  return result;
}

function countTextLines(text: string): number {
  if (!text) return 0;
  return text.endsWith("\n") ? text.slice(0, -1).split("\n").length : text.split("\n").length;
}

// Git 恢复子文件时可能用目录替换已有文件。不要跨过链接或覆盖父路径上的文件。
function hasBlockedParent(repoRoot: string, relPath: string): boolean {
  let parent = repoRoot;
  for (const name of relPath.split("/").slice(0, -1)) {
    parent = path.join(parent, name);
    const stat = fs.lstatSync(parent, { throwIfNoEntry: false });
    if (!stat) break;
    if (stat.isSymbolicLink() || !stat.isDirectory()) return true;
  }
  return false;
}

interface WorkingText { text: string; binary: boolean; truncated: boolean; fingerprint?: string }
function readWorktreeText(repoRoot: string, relPath: string, versioned = false): WorkingText {
  const absolute = path.resolve(repoRoot, ...relPath.split("/"));
  const relative = path.relative(repoRoot, absolute);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error(`路径越出仓库: ${relPath}`);
  if (hasBlockedParent(repoRoot, relPath)) return { text: "", binary: false, truncated: true };
  const stat = fs.lstatSync(absolute, { throwIfNoEntry: false });
  if (!stat) return { text: "", binary: false, truncated: false, fingerprint: "absent" };
  if (stat.isSymbolicLink()) {
    const target = fs.readlinkSync(absolute, { encoding: "buffer" });
    return { text: target.toString("utf8"), binary: false, truncated: false,
      fingerprint: versioned ? "link:" + createHash("sha256").update(target).digest("hex") : undefined };
  }
  if (!stat.isFile()) return { text: "", binary: false, truncated: true };
  if (stat.size > MAX_FILE_BYTES) return { text: "", binary: false, truncated: true };
  const buffer = fs.readFileSync(absolute);
  const binary = buffer.includes(0);
  const truncated = buffer.length > MAX_FILE_BYTES;
  return { text: binary || truncated ? "" : buffer.toString("utf8"), binary, truncated,
    fingerprint: versioned && !truncated ? stat.mode + ":" + createHash("sha256").update(buffer).digest("hex") : undefined };
}

function discardVersion(repo: string, file: GitFileChange, head: string | null, disk: WorkingText): string | undefined {
  if (!disk.fingerprint || file.conflict || disk.truncated) return;
  const paths = file.oldPath ? [file.oldPath, file.path] : [file.path];
  // For a clean index the corresponding blob is already identified by HEAD.
  const index = file.staged ? gitText(repo, ["--literal-pathspecs", "ls-files", "--stage", "-z", "--", ...paths]) : "";
  const state = [repo, paths, file.status, head, index, disk.fingerprint];
  return createHash("sha256").update(JSON.stringify(state)).digest("hex");
}

function readRevisionText(repoRoot: string, revision: string, relPath: string): { text: string; binary: boolean; truncated: boolean } {
  try {
    const buffer = gitBuffer(repoRoot, ["cat-file", "blob", `${revision}:${relPath}`], MAX_FILE_BYTES);
    const binary = buffer.includes(0);
    const truncated = buffer.length > MAX_FILE_BYTES;
    return { text: binary || truncated ? "" : buffer.toString("utf8"), binary, truncated };
  } catch (error) {
    const truncated = (error as NodeJS.ErrnoException).code === "ENOBUFS";
    return { text: "", binary: false, truncated };
  }
}

function resolveHead(repoRoot: string): string | null {
  try {
    return git(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  } catch {
    return null;
  }
}

function currentBranch(repoRoot: string): string {
  try {
    return git(repoRoot, ["symbolic-ref", "--short", "-q", "HEAD"]) || "HEAD";
  } catch {
    return "HEAD";
  }
}

/**
 * porcelain v1 -z：XY SP path NUL（重命名为 XY SP new NUL old NUL）。
 * 不能对普通 status 做 trim，前导空格本身是 worktree 状态位。
 */
function parseStatusPorcelainZ(output: string): GitFileChange[] {
  const tokens = output.split("\0").filter((part) => part.length > 0);
  const files: GitFileChange[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    let filePath = entry.slice(3);
    let oldPath: string | undefined;
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      oldPath = tokens[++i];
    }
    const untracked = x === "?" && y === "?";
    const conflict = x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D");
    files.push({
      status: entry.slice(0, 2),
      indexStatus: x,
      worktreeStatus: y,
      path: decodeRenamePath(filePath),
      oldPath: oldPath ? decodeRenamePath(oldPath) : undefined,
      staged: x !== " " && x !== "?" && x !== "!",
      unstaged: y !== " " && y !== "?" && y !== "!",
      untracked,
      conflict
    });
  }
  return files;
}

type DiffOptions = Partial<GitReviewRange>;
interface DiffRevision {
  oldRev: string | null;
  newRev?: string;
  args: string[];
}

/** Selectors only read local refs. Never fetch or check out a branch to review it. */
export function gitReviewTargets(cwd: string): GitReviewTargets {
  const repo = requireRepo(cwd);
  const branch = currentBranch(repo);
  let upstream = null;
  try { upstream = git(repo, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]); } catch { /* no tracking branch */ }
  const rows = gitRaw(repo, ["for-each-ref", "--sort=-committerdate", "--count=1001",
    "--format=%(refname)%00%(objectname)%00%(symref)", "refs/heads/", "refs/remotes/"]).trimEnd().split("\n");
  const branches = rows.slice(0, 1000).flatMap(line => {
    const [ref, sha, symbolic] = line.split("\0");
    return ref && sha && !symbolic ? [{ ref, name: ref.replace(/^refs\/(heads|remotes)\//, ""), sha, remote: ref.startsWith("refs/remotes/") }] : [];
  });
  const log = resolveHead(repo) ? gitRaw(repo, ["log", "--no-show-signature", "--format=%H%x00%ct%x00%s", "-n", "80", "HEAD", "--"]) : "";
  const commits = log.split("\n").filter(Boolean).map(line => {
    const [sha, time, subject] = line.split("\0");
    return { sha, timestamp: Number(time) * 1000, subject: (subject ?? "").slice(0, 240) };
  });
  return { branch, upstream, branches, commits, truncated: rows.length > 1000 };
}

const fullSha = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i;
function reviewRef(repo: string, name?: string) {
  if (!name || !(name === "HEAD" || fullSha.test(name) ||
    (/^refs\/(heads|remotes)\/.+/.test(name) && !/[\s:^~?*\[\\]|\.\.|@\{/.test(name)))) {
    throw new Error("请选择有效的本地分支或远程跟踪分支");
  }
  return resolveRevision(repo, name);
}

function resolveDiffRevision(repoRoot: string, scope: GitDiffScope, baseRef?: string, headRef?: string): DiffRevision {
  if (scope === "turn") throw new Error("请从任务的轮次快照读取变更");
  if (scope === "unstaged") return { oldRev: ":0", args: [] };
  if (scope === "branch") {
    const oldRev = reviewRef(repoRoot, baseRef);
    const newRev = reviewRef(repoRoot, headRef ?? "HEAD");
    return { oldRev, newRev, args: [oldRev, newRev] };
  }
  if (scope === "commit") {
    if (!headRef || !fullSha.test(headRef)) throw new Error("请选择有效的提交");
    const newRev = resolveRevision(repoRoot, headRef);
    const parent = git(repoRoot, ["show", "-s", "--no-show-signature", "--format=%P", newRev, "--"]).split(" ")[0];
    const oldRev = parent || null;
    return { oldRev, newRev, args: [oldRev ?? git(repoRoot, ["hash-object", "-t", "tree", "--stdin"]), newRev] };
  }
  if (scope === "base") {
    if (!baseRef?.trim()) throw new Error("base 范围必须提供 baseRef");
    const oldRev = resolveRevision(repoRoot, baseRef);
    return { oldRev, args: [oldRev] };
  }
  const oldRev = resolveHead(repoRoot);
  if (scope === "staged") {
    return { oldRev, args: oldRev ? ["--cached", oldRev] : ["--cached"] };
  }
  // 首次提交前以空树为基线。由仓库自己的对象格式计算，不写入对象库。
  const tree = oldRev ?? git(repoRoot, ["hash-object", "-t", "tree", "--stdin"]);
  return { oldRev, args: [tree] };
}

function scopeFiles(repoRoot: string, scope: GitDiffScope, revision: DiffRevision): GitFileChange[] {
  if (revision.newRev) {
    return parseNameStatus(gitText(repoRoot, ["diff", "--no-ext-diff", "--no-textconv", "--name-status", "-M", "-z", ...revision.args, "--"]));
  }
  const untracked = scope === "staged" ? "--untracked-files=no" : "--untracked-files=all";
  const status = parseStatusPorcelainZ(gitRaw(repoRoot, ["status", "--porcelain=v1", "-z", "-M", untracked]));
  if (scope === "staged") return status.filter(file => file.staged);
  if (scope === "working") return status;
  if (scope === "unstaged") {
    // For a staged rename followed by edits, the index already uses the new name.
    return status.filter(file => file.unstaged || file.untracked || file.conflict).map(file =>
      file.oldPath && file.indexStatus === "R" ? { ...file, oldPath: undefined } : file);
  }

  // 先找基线以来的重命名，再限定路径。只查询新文件名会把重命名误判为新增。
  const entries = parseNameStatus(gitText(repoRoot, ["diff", "--name-status", "-M", "-z", ...revision.args, "--"]));
  const byPath = new Map(status.map(file => [file.path, file]));
  const files: GitFileChange[] = entries.map(entry => {
    const existing = byPath.get(entry.path);
    return {
      ...entry,
      indexStatus: entry.status.slice(0, 1),
      worktreeStatus: existing?.worktreeStatus,
      staged: true,
      unstaged: existing?.unstaged ?? false,
      untracked: false,
      conflict: existing?.conflict ?? false
    };
  });
  const known = new Set(files.map(file => file.path));
  for (const file of status) {
    if (file.untracked && !known.has(file.path)) files.push(file);
  }
  return files;
}

/** A lightweight refresh hint. Destructive actions still verify the exact contents separately. */
function reviewVersion(repo: string, file: GitFileChange, scope: GitDiffScope, raw?: string) {
  let disk = "";
  if (scope !== "staged" && scope !== "branch" && scope !== "commit") {
    try {
      const stat = fs.lstatSync(path.join(repo, file.path), { bigint: true, throwIfNoEntry: false });
      disk = stat ? [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":") : "absent";
    } catch { disk = "unavailable"; }
  }
  const status = scope === "staged" ? file.indexStatus : scope === "unstaged" ? file.worktreeStatus : file.status;
  return createHash("sha256").update(JSON.stringify([status, file.oldPath, raw, disk])).digest("hex").slice(0, 24);
}

function attachStats(repoRoot: string, files: GitFileChange[], revision: DiffRevision, paths: string[] = [], review?: GitDiffScope): void {
  const raw = review ? new Map<string, string>() : undefined;
  const byPath = new Map(files.map(file => [file.path, file]));
  const byOldPath = new Map(files.filter(file => file.oldPath).map(file => [file.oldPath, file]));
  if (files.some(file => !file.untracked)) {
    try {
      const output = gitText(repoRoot, ["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv",
        ...(raw ? ["--raw", "--no-abbrev"] : []), "--numstat", "-M", "-z", ...revision.args, "--", ...paths]);
      for (const entry of parseNumstat(output, raw)) {
        const file = byPath.get(entry.path) ?? byOldPath.get(entry.path);
        if (!file) continue;
        file.additions = (file.additions ?? 0) + entry.additions;
        file.deletions = (file.deletions ?? 0) + entry.deletions;
        file.binary = Boolean(file.binary || entry.binary);
        if (entry.oldPath) file.oldPath ??= entry.oldPath;
      }
    } catch {
      /* 统计失败不影响状态与逐文件读取 */
    }
  }
  for (const file of files) {
    if (file.untracked && (file.additions === undefined || file.deletions === undefined)) {
      const disk = readWorktreeText(repoRoot, file.path);
      file.additions = disk.binary || disk.truncated ? 0 : countTextLines(disk.text);
      file.deletions = 0;
      file.binary = disk.binary;
      file.truncated = disk.truncated;
    }
    if (review) file.reviewVersion = reviewVersion(repoRoot, file, review, raw?.get(file.path));
    file.additions ??= 0;
    file.deletions ??= 0;
  }
}

function listChanges(repoRoot: string, scope: GitDiffScope, revision: DiffRevision, review = false) {
  const changes = scopeFiles(repoRoot, scope, revision);
  const files = changes.slice(0, MAX_STATUS_FILES);
  attachStats(repoRoot, files, revision, [], review ? scope : undefined);
  return { files, truncated: changes.length > MAX_STATUS_FILES };
}

export function gitStatus(cwd: string): GitStatusResult {
  const repoRoot = requireRepo(cwd);
  const branch = currentBranch(repoRoot);
  const revision = resolveDiffRevision(repoRoot, "working");
  const headSha = revision.oldRev;
  const unborn = !headSha;
  const { files, truncated } = listChanges(repoRoot, "working", revision);
  let remoteUrl: string | null = null;
  try {
    remoteUrl = git(repoRoot, ["remote", "get-url", "origin"]) || null;
  } catch {
    /* 无 origin 远端 */
  }
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  try {
    upstream = git(repoRoot, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
    const counts = git(repoRoot, ["rev-list", "--left-right", "--count", `${upstream}...HEAD`]).split(/\s+/);
    behind = Number(counts[0]) || 0;
    ahead = Number(counts[1]) || 0;
  } catch {
    /* 没有 upstream 或尚未 fetch */
  }
  return {
    repoRoot,
    branch,
    dirty: files.length > 0,
    files,
    remoteUrl,
    upstream,
    ahead,
    behind,
    headSha,
    unborn,
    truncated
  };
}

export function gitChanges(cwd: string, options?: DiffOptions): GitChangesResult {
  const repoRoot = requireRepo(cwd);
  const scope = options?.scope ?? "working";
  const revision = resolveDiffRevision(repoRoot, scope, options?.baseRef, options?.headRef);
  const { files, truncated } = listChanges(repoRoot, scope, revision, true);
  return {
    repoRoot,
    branch: currentBranch(repoRoot),
    baseRef: scope === "base" || revision.newRev ? revision.oldRev ?? undefined : undefined,
    headRef: revision.newRev,
    scope,
    files,
    totalAdditions: files.reduce((sum, file) => sum + (file.additions ?? 0), 0),
    totalDeletions: files.reduce((sum, file) => sum + (file.deletions ?? 0), 0),
    generatedAt: Date.now(),
    truncated
  };
}

function resolveRevision(repoRoot: string, revision: string): string {
  const raw = revision.trim();
  if (!raw || raw.startsWith("-") || raw.includes("\0")) throw new Error(`非法 Git 基线: ${revision}`);
  // 先解析成完整 commit，后续所有命令都不再把用户输入当作选项解析。
  return git(repoRoot, ["rev-parse", "--verify", `${raw}^{commit}`]);
}

/** 单文件的文本、统计和补丁使用同一基线，且不加载其他文件的内容。 */
export function gitFileDiff(cwd: string, input: DiffOptions & { path: string }): GitFileDiffResult {
  const repoRoot = requireRepo(cwd);
  const relPath = normalizeRepoPath(input.path);
  const scope = input.scope ?? "working";
  const revision = resolveDiffRevision(repoRoot, scope, input.baseRef, input.headRef);
  // 只从索引读取暂存版本。磁盘上的同名文件可能已经再次编辑、变成二进制或被删除。
  const file = scopeFiles(repoRoot, scope, revision).find(item => item.path === relPath);
  const oldPath = file?.oldPath;
  const paths = oldPath ? [oldPath, relPath] : [relPath];
  const oldRead = revision.oldRev
    ? readRevisionText(repoRoot, revision.oldRev, oldPath ?? relPath)
    : { text: "", binary: false, truncated: false };
  const newRead = revision.newRev ? readRevisionText(repoRoot, revision.newRev, relPath) : scope === "staged"
    ? readRevisionText(repoRoot, ":0", relPath)
    : readWorktreeText(repoRoot, relPath, scope === "working");
  if (file && !file.untracked) attachStats(repoRoot, [file], revision, paths);
  const binary = oldRead.binary || newRead.binary || Boolean(file?.binary);
  const truncated = oldRead.truncated || newRead.truncated;
  const patchPath = oldPath ?? relPath;
  let patch = "";
  // 即使开启 literal-pathspecs，目录名仍会选中其下全部路径。
  if (file && !binary && !truncated) {
    try {
      patch = gitText(repoRoot, ["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", ...revision.args, "-M", "--", ...paths]);
    } catch (err) {
      // git diff 正常返回 0；这里不因为单文件 patch 失败而丢掉已读到的文本。
      const stdout = (err as { stdout?: Buffer | string }).stdout;
      if (stdout) patch = stdout.toString();
    }
    // 未跟踪文件在普通 git diff 中为空：用旧空文本生成补丁。
    if (!patch && !oldRead.text && newRead.text) {
      patch = createTwoFilesPatch(`a/${patchPath}`, `b/${relPath}`, "", newRead.text, "/dev/null", relPath, { context: 3 });
    }
    if (!patch && oldRead.text !== newRead.text) {
      patch = createTwoFilesPatch(`a/${patchPath}`, `b/${relPath}`, oldRead.text, newRead.text, oldPath ? `a/${oldPath}` : undefined, `b/${relPath}`, { context: 3 });
    }
  }
  if (patch.length > MAX_FILE_DIFF_CHARS) {
    patch = `${patch.slice(0, MAX_FILE_DIFF_CHARS)}\n\n[diff truncated after ${MAX_FILE_DIFF_CHARS} characters]\n`;
  }
  const additions = file?.additions ?? (file?.untracked ? countTextLines(newRead.text) : 0);
  const deletions = file?.deletions ?? 0;
  return {
    repoRoot,
    path: relPath,
    discardVersion: scope === "working" && file && !truncated ? discardVersion(repoRoot, file, revision.oldRev, newRead) : undefined,
    oldPath,
    status: file?.status ?? " M",
    indexStatus: file?.indexStatus,
    worktreeStatus: file?.worktreeStatus,
    scope,
    baseRef: scope === "base" ? input.baseRef : revision.newRev ? revision.oldRev ?? undefined : undefined,
    oldText: oldRead.text,
    newText: newRead.text,
    patch,
    binary,
    truncated,
    additions,
    deletions,
    oldLineCount: countTextLines(oldRead.text),
    newLineCount: countTextLines(newRead.text)
  };
}

function normalizeOperationPaths(paths: string[] | undefined, all?: boolean): string[] {
  if (all) return [];
  if (!Array.isArray(paths) || paths.length === 0) throw new Error("请选择至少一个文件");
  return [...new Set(paths.map(normalizeRepoPath))];
}

function checkOperationPaths(repoRoot: string, paths: string[]): void {
  for (const file of paths) {
    if (hasBlockedParent(repoRoot, file)) throw new Error(`上级路径是文件或目录链接，拒绝操作: ${file}`);
  }
}

function runPathGit(repoRoot: string, args: string[], paths: string[]): void {
  // -- 只结束选项解析，文件名里的 [ ] 等仍会被解释为 Git 路径模式。
  git(repoRoot, ["--literal-pathspecs", ...args, "--", ...paths], 60_000);
}

/** A literal Git pathspec still expands directories. Resolve the exact rows
 * again, including the source of an indexed rename, before mutating the index. */
function indexTargets(repo: string, input: { paths?: string[]; all?: boolean }, unstage: boolean) {
  const paths = normalizeOperationPaths(input.paths, input.all);
  const selection = new Set(paths);
  if (!input.all) checkOperationPaths(repo, paths);
  const scope = unstage ? "staged" : "unstaged";
  const files = scopeFiles(repo, scope, resolveDiffRevision(repo, scope));
  const rows = files.filter(row => !row.conflict && (input.all || selection.has(row.path)));
  if (!input.all && (rows.length !== paths.length || new Set(rows.map(f => f.path)).size !== paths.length)) {
    throw new Error("文件状态已变化或存在冲突，请刷新后重新选择");
  }
  const targets = [...new Set(rows.flatMap(row => unstage && row.indexStatus === "R" && row.oldPath
    ? [row.oldPath, row.path] : [row.path]))];
  checkOperationPaths(repo, targets);
  for (const file of targets) {
    if (fs.lstatSync(path.join(repo, file), { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error("不能按目录操作，请逐个选择文件");
    }
  }
  return targets;
}

export function gitStage(cwd: string, input: { paths?: string[]; all?: boolean }): GitPathOperationResult {
  const repoRoot = requireRepo(cwd);
  const affected = indexTargets(repoRoot, input, false);
  if (affected.length === 0) return { ok: true, affected, status: gitStatus(repoRoot) };
  runPathGit(repoRoot, ["add"], affected);
  return { ok: true, affected, status: gitStatus(repoRoot) };
}

export function gitUnstage(cwd: string, input: { paths?: string[]; all?: boolean }): GitPathOperationResult {
  const repoRoot = requireRepo(cwd);
  const affected = indexTargets(repoRoot, input, true);
  if (affected.length === 0) return { ok: true, affected, status: gitStatus(repoRoot) };
  const args = resolveHead(repoRoot) ? ["restore", "--staged"] : ["rm", "--cached", "-f"];
  runPathGit(repoRoot, args, affected);
  return { ok: true, affected, status: gitStatus(repoRoot) };
}

/**
 * 恢复选中的已跟踪文件和暂存区，移除指定的新增文件。拒绝自动处理冲突文件。
 */
export function gitDiscard(cwd: string, input: { paths?: string[]; all?: boolean; expectedVersion?: string }): GitPathOperationResult {
  const repoRoot = requireRepo(cwd);
  const requested = normalizeOperationPaths(input.paths, input.all);
  const all = Boolean(input.all);
  const before = gitStatus(repoRoot);
  const selected = new Set(requested);
  const candidates = all ? before.files : before.files.filter(file => selected.has(file.path));
  const unique = new Set(candidates.map(file => file.path));
  const originalNames = candidates.flatMap(file => file.oldPath ? [file.oldPath] : []);
  checkOperationPaths(repoRoot, [...(all ? unique : selected), ...originalNames]);
  if ((all && before.truncated) || (!all && unique.size !== selected.size) || unique.size !== candidates.length) {
    throw new Error("选中的变更已失效、存在同名文件或列表不完整，请刷新后逐项处理");
  }
  if (candidates.some((file) => file.conflict)) throw new Error("存在合并冲突，请先手工解决后再丢弃");
  const tracked: string[] = [];
  const added: string[] = [];
  const untracked: string[] = [];
  const headExists = !before.unborn;
  for (const file of candidates) {
    if (file.untracked) untracked.push(file.path);
    else if (!headExists || file.indexStatus === "A") added.push(file.path);
    else if (file.unstaged || file.staged || file.status !== "  ") {
      tracked.push(file.path);
      if (file.oldPath) tracked.push(file.oldPath);
    }
  }
  // 先核对整个批次。恢复删除或重命名可能覆盖同名的新文件，即使它已被忽略。
  const destinations = new Set(tracked);
  for (const file of candidates) {
    const stat = fs.lstatSync(path.join(repoRoot, file.path), { throwIfNoEntry: false });
    if ((file.indexStatus === "D" && stat) ||
        (file.oldPath && fs.lstatSync(path.join(repoRoot, file.oldPath), { throwIfNoEntry: false }))) {
      throw new Error(`原路径已有内容，请先移走再恢复: ${file.oldPath ?? file.path}`);
    }
    if (stat?.isDirectory()) {
      throw new Error(`拒绝按目录丢弃变更: ${file.path}`);
    }
  }
  if (input.expectedVersion !== undefined) {
    const file = candidates[0];
    if (all || candidates.length !== 1 || !input.expectedVersion ||
        input.expectedVersion !== discardVersion(repoRoot, file, before.headSha ?? null, readWorktreeText(repoRoot, file.path, true))) {
      throw new Error("文件、暂存区或提交基线已改变，请刷新并重新检查后再丢弃。");
    }
  }
  if (tracked.length > 0) {
    const indexed = gitText(repoRoot, ["--literal-pathspecs", "ls-files", "-z", "--", ...destinations]);
    if (indexed.split("\0").some(name => name && !destinations.has(name))) {
      throw new Error("恢复会覆盖未选择的暂存文件，请刷新后逐项处理");
    }
    // 同时恢复 index 与 worktree，确保「丢弃」不会留下已暂存的旧版本。
    runPathGit(repoRoot, ["restore", "--source=HEAD", "--staged", "--worktree"], [...destinations]);
  }
  if (added.length > 0) {
    // HEAD 中不存在的新增文件无法 restore：移出 index 并删除工作区文件。
    runPathGit(repoRoot, ["rm", "-f"], added);
  }
  if (untracked.length > 0) {
    for (const relPath of untracked) {
      const absolute = path.resolve(repoRoot, ...relPath.split("/"));
      const relative = path.relative(repoRoot, absolute);
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error(`拒绝删除仓库外路径: ${relPath}`);
      const stat = fs.lstatSync(absolute, { throwIfNoEntry: false });
      if (!stat) continue;
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        // untracked 目录由 status --untracked-files=all 展开为其中的文件；这里仅兜底逐文件删除。
        throw new Error(`拒绝递归删除未跟踪目录，请逐个选择文件: ${relPath}`);
      }
      fs.rmSync(absolute, { force: true });
    }
  }
  return { ok: true, affected: candidates.map((file) => file.path), status: gitStatus(repoRoot) };
}

/** 工作区相对 HEAD 的完整 diff（含已暂存与未暂存）；未跟踪文件只列名 */
export function gitDiffText(cwd: string, maxChars = MAX_DIFF_CHARS): string {
  const repoRoot = requireRepo(cwd);
  let diff = "";
  try {
    diff = git(repoRoot, ["diff", "HEAD"]);
  } catch {
    diff = "";
  }
  const untracked = git(repoRoot, ["ls-files", "--others", "--exclude-standard"]);
  if (untracked) diff += `\n\n# 未跟踪文件\n${untracked}`;
  return diff.slice(0, maxChars);
}

export interface GitCommitResult {
  committed: boolean;
  sha: string;
  branch: string;
  files: number;
}

export function gitCommit(cwd: string, message: string, options?: { all?: boolean; noVerify?: boolean }): GitCommitResult {
  const repoRoot = requireRepo(cwd);
  const text = message.trim();
  if (!text) throw new Error("提交信息不能为空");
  if (options?.all !== false) git(repoRoot, ["add", "-A"]);
  const staged = git(repoRoot, ["diff", "--cached", "--name-only"]);
  if (!staged) throw new Error("没有可提交的变更");
  const files = staged.split("\n").filter(Boolean).length;
  // RFC-001 §5.1：手动提交（noVerify:false）需要真实执行 pre-commit 钩子；旧调用默认保持 --no-verify。
  const verifyArgs = options?.noVerify === false ? [] : ["--no-verify"];
  git(repoRoot, ["commit", "-m", text, ...verifyArgs]);
  return { committed: true, sha: git(repoRoot, ["rev-parse", "--short", "HEAD"]), branch: git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]), files };
}

export interface GitPushResult {
  pushed: boolean;
  branch: string;
  output: string;
}

export function gitPush(cwd: string, options?: { remote?: string; branch?: string; setUpstream?: boolean }): GitPushResult {
  const repoRoot = requireRepo(cwd);
  const remote = options?.remote?.trim() || "origin";
  const branch = options?.branch?.trim() || git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const args = ["push", ...(options?.setUpstream === false ? [] : ["-u"]), remote, branch];
  const output = git(repoRoot, args, 120_000);
  return { pushed: true, branch, output: output.slice(0, 2000) };
}

/** 解析 PR 基线分支：优先显式传入，其次 origin/main、origin/master、main、master */
export function resolveBaseBranch(cwd: string, base?: string): string {
  const repoRoot = requireRepo(cwd);
  if (base?.trim()) return base.trim();
  for (const candidate of ["origin/main", "origin/master", "main", "master"]) {
    try {
      git(repoRoot, ["rev-parse", "--verify", candidate]);
      return candidate;
    } catch {
      /* 试下一个 */
    }
  }
  return "HEAD";
}

export interface PrDraftContext {
  base: string;
  diff: string;
  commits: string;
}

export function prDraftContext(cwd: string, base?: string): PrDraftContext {
  const repoRoot = requireRepo(cwd);
  const resolved = resolveBaseBranch(repoRoot, base);
  let diff = "";
  let commits = "";
  try {
    diff = git(repoRoot, ["diff", resolved]).slice(0, MAX_DIFF_CHARS);
  } catch {
    diff = "";
  }
  try {
    commits = git(repoRoot, ["log", "--oneline", `${resolved}..HEAD`]).slice(0, 4000);
  } catch {
    commits = "";
  }
  return { base: resolved, diff, commits };
}

// ---------- 模型池起草 ----------

async function generate(system: string, prompt: string, modelId?: string): Promise<{ text: string; endpointId: string }> {
  // 官方通道可能刚配置过：起草前先同步一次
  await modelPool.syncOfficialModels();
  // 路由必须给 tier 或指定模型，否则候选为空：优先便宜的 fast，其次 coding / reasoning
  const attempts = modelId?.trim()
    ? [{ preferredModelId: modelId.trim(), strict: true }]
    : [{ tier: "fast" as const }, { tier: "coding" as const }, { tier: "reasoning" as const }];
  let lastError: unknown;
  for (const attempt of attempts) {
    try {
      const res = await modelPool.generateWithFallback({
        traceId: `git-${randomUUID().slice(0, 8)}`,
        expertId: "git-integration",
        ...attempt,
        system,
        prompt,
        temperature: 0.2
      });
      return { text: res.text.trim(), endpointId: res.usedEndpoint };
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

function stripCodeFence(text: string): string {
  return text.replace(/^```[a-z]*\n?/i, "").replace(/\n?```$/, "").trim();
}

/** Draft only from selected, tracked changes. For new files we expose names, never their contents. */
export function commitDraftDiff(cwd: string, paths: string[]): string {
  const repo = requireRepo(cwd);
  const chosen = normalizeOperationPaths(paths);
  checkOperationPaths(repo, chosen);
  const changes = new Map(collabStatus(repo).map(row => [row.slice(3), row.slice(0, 2)]));
  const tracked: string[] = [], added: string[] = [];
  for (const name of chosen) {
    const status = changes.get(name);
    const stat = fs.lstatSync(path.join(repo, name), { throwIfNoEntry: false });
    if (!status || sensitive(name) || /^(?:DD|AU|UD|UA|DU|AA|UU)$/.test(status) || (stat && !stat.isFile())) {
      throw new Error("所选文件已变化或不支持生成说明，请重新预览");
    }
    (status === "??" ? added : tracked).push(name);
  }
  const patch = tracked.length ? gitText(repo, ["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv",
    "--no-renames", "HEAD", "--", ...tracked]) : "";
  return [patch, added.length ? "# 未跟踪文件\n" + added.join("\n") : ""].filter(Boolean).join("\n").slice(0, MAX_DIFF_CHARS);
}

export async function draftCommitMessage(cwd: string, modelId?: string, paths?: string[]): Promise<{ message: string; model: string }> {
  const repoRoot = requireRepo(cwd);
  const diff = paths === undefined ? gitDiffText(repoRoot) : commitDraftDiff(repoRoot, paths);
  if (!diff.trim()) throw new Error("工作区没有变更，无法生成提交信息");
  const { text, endpointId } = await generate(
    "你是严谨的提交信息撰写者。只输出提交信息本身，不要解释、不要代码块。",
    [
      "根据以下 git diff 写一条提交信息：",
      "- 第一行是 Conventional Commits 标题（<= 72 字符，如 feat: / fix: / refactor: / docs: / chore:）",
      "- 空一行后用 2~5 条要点概括改动动机与影响",
      "- 与用户相同的语言书写（中文或英文跟随 diff 中的注释语言）",
      "",
      diff
    ].join("\n"),
    modelId
  );
  return { message: stripCodeFence(text), model: endpointId };
}

export async function draftPullRequest(
  cwd: string,
  options?: { base?: string; modelId?: string }
): Promise<{ title: string; body: string; base: string; model: string }> {
  const repoRoot = requireRepo(cwd);
  const context = prDraftContext(repoRoot, options?.base);
  if (!context.diff.trim() && !context.commits.trim()) {
    throw new Error("当前分支相对基线没有改动，无法起草 PR");
  }
  const { text, endpointId } = await generate(
    "你是严谨的 PR 撰写者。只输出 JSON，不要解释、不要代码块。",
    [
      `基线分支：${context.base}`,
      "根据以下改动起草一个 Pull Request，输出严格 JSON：{\"title\": \"...\", \"body\": \"...\"}",
      "- title <= 72 字符，概括改动",
      "- body 用 Markdown：## 背景 / ## 改动内容 / ## 验证方式",
      "",
      "## 提交记录",
      context.commits || "（无）",
      "",
      "## Diff",
      context.diff || "（无）"
    ].join("\n"),
    options?.modelId
  );
  const cleaned = stripCodeFence(text);
  const match = /\{[\s\S]*\}/.exec(cleaned);
  if (!match) throw new Error("模型未返回可解析的 PR 草稿");
  const parsed = JSON.parse(match[0]) as { title?: string; body?: string };
  return {
    title: String(parsed.title ?? "").trim(),
    body: String(parsed.body ?? "").trim(),
    base: context.base,
    model: endpointId
  };
}

// ---------- gh CLI：PR 状态与创建 ----------

export function ghAvailable(): boolean {
  try {
    run("gh", ["--version"], process.cwd());
    return true;
  } catch {
    return false;
  }
}

export type { PrCheck, PrComment, PrStatusResult, PrCreateResult } from "@myagent/protocol-sdk";

function parseChecks(rollup: unknown): PrCheck[] {
  if (!Array.isArray(rollup)) return [];
  return rollup.map((entry) => {
    const item = entry as Record<string, unknown>;
    if (item.__typename === "StatusContext") {
      const state = String(item.state ?? "");
      return { name: String(item.context ?? "status"), state, conclusion: state, url: item.targetUrl ? String(item.targetUrl) : undefined, failed: ["FAILURE", "ERROR"].includes(state.toUpperCase()) };
    }
    const conclusion = item.conclusion ? String(item.conclusion) : null;
    return {
      name: String(item.name ?? "check"),
      state: String(item.status ?? ""),
      conclusion,
      url: item.detailsUrl ? String(item.detailsUrl) : undefined,
      failed: conclusion !== null && ["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED"].includes(conclusion.toUpperCase())
    };
  });
}

export function prStatus(cwd: string, prNumber?: number): PrStatusResult {
  const repoRoot = requireRepo(cwd);
  const preview = pullRequestPreview(repoRoot);
  const empty: PrStatusResult = { preview, available: false, pr: null, checks: [], reviewComments: [], comments: [], failing: 0 };
  if (!ghAvailable()) return { ...empty, reason: "未安装 gh CLI，无法读取 PR 状态（brew install gh 并 gh auth login）" };

  let raw: string;
  try {
    const args = ["pr", "view", ...(prNumber ? [String(prNumber)] : []), "--json", "number,title,url,state,isDraft,headRefName,baseRefName,statusCheckRollup,comments"];
    raw = run("gh", args, repoRoot);
  } catch (error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? "");
    if (/no pull requests? found|no open pull request|no pull requests? (?:exist|associated)/i.test(stderr)) {
      return { ...empty, available: true, reason: "当前分支没有关联的 PR" };
    }
    return { ...empty, reason: "无法检查拉取请求，请检查网络、仓库和 gh 登录状态。" };
  }
  const data = JSON.parse(raw) as {
    number: number;
    title: string;
    url: string;
    state: string;
    isDraft: boolean;
    headRefName: string;
    baseRefName: string;
    statusCheckRollup?: unknown;
    comments?: Array<{ author?: { login?: string }; body?: string; url?: string }>;
  };
  const checks = parseChecks(data.statusCheckRollup);

  // 行级评审意见需要走 REST API
  let reviewComments: PrComment[] = [];
  try {
    const repo = JSON.parse(run("gh", ["repo", "view", "--json", "owner,name"], repoRoot)) as { owner: { login: string }; name: string };
    const api = run(
      "gh",
      ["api", `repos/${repo.owner.login}/${repo.name}/pulls/${data.number}/comments`, "--paginate"],
      repoRoot
    );
    const list = JSON.parse(api) as Array<{ path?: string; line?: number; body?: string; html_url?: string; user?: { login?: string } }>;
    reviewComments = list.map((item) => ({
      author: item.user?.login ?? "unknown",
      body: item.body ?? "",
      path: item.path,
      line: item.line ?? undefined,
      url: item.html_url
    }));
  } catch {
    /* 没有行级评审意见或权限不足 */
  }

  const comments: PrComment[] = (data.comments ?? []).map((item) => ({
    author: item.author?.login ?? "unknown",
    body: item.body ?? "",
    url: item.url
  }));

  return {
    available: true, preview,
    pr: {
      number: data.number,
      title: data.title,
      url: data.url,
      state: data.state,
      isDraft: Boolean(data.isDraft),
      head: data.headRefName,
      base: data.baseRefName
    },
    checks,
    reviewComments,
    comments,
    failing: checks.filter((check) => check.failed).length
  };
}

function pullRequestPreview(root: string): NonNullable<PrStatusResult["preview"]> {
  const branch = currentBranch(root);
  const head = resolveHead(root);
  const { prAutoMerge: autoMerge, mergeStrategy } = engineSettings.get().git;
  // Only the digest leaves the daemon. Remote URLs can include credentials.
  const remotes = gitRaw(root, ["remote", "-v"]);
  const version = createHash("sha256").update(JSON.stringify([root, branch, head, remotes, autoMerge, mergeStrategy])).digest("hex");
  return { branch, head, autoMerge, version };
}

export function prCreate(cwd: string, input: { title: string; body: string; base?: string; draft?: boolean; expectedVersion?: string }): PrCreateResult {
  const repoRoot = requireRepo(cwd);
  const preview = pullRequestPreview(repoRoot);
  if (input.expectedVersion !== undefined && (preview.version !== input.expectedVersion || !preview.head || preview.branch === "HEAD")) {
    throw new Error("分支、提交或自动合并设置已改变，请重新核对后创建 PR。");
  }
  if (!ghAvailable()) throw new Error("未安装 gh CLI，无法创建 PR");
  const title = input.title.trim();
  if (!title) throw new Error("PR 标题不能为空");
  const args = ["pr", "create", "--title", title, "--body", input.body || ""];
  // Use the selected remote head explicitly. Pushing is a separate, confirmed action.
  if (input.expectedVersion !== undefined) args.push("--head", preview.branch);
  if (input.base?.trim()) args.push("--base", input.base.trim());
  if (input.draft) args.push("--draft");
  const output = run("gh", args, repoRoot);
  const url = /https?:\/\/\S+/.exec(output)?.[0] ?? output;
  const number = Number(/\/pull\/(\d+)/.exec(url)?.[1] ?? 0);
  const result: PrCreateResult = { url, number };

  // 自动合并：仓库需开启 allow_auto_merge，否则 gh 会报错；失败不影响 PR 本身
  if (preview.autoMerge && number > 0) {
    const strategy = engineSettings.get().git.mergeStrategy;
    const flag = strategy === "merge" ? "--merge" : strategy === "rebase" ? "--rebase" : "--squash";
    try {
      run("gh", ["pr", "merge", "--auto", flag, String(number)], repoRoot);
      result.autoMerge = true;
    } catch (err) {
      result.autoMerge = false;
      result.autoMergeError = String(err).slice(0, 300);
    }
  }
  return result;
}

/** 提交前确认不会带上无关文件：返回将被提交的路径列表 */
export function stagedPaths(cwd: string): string[] {
  const repoRoot = requireRepo(cwd);
  const out = git(repoRoot, ["diff", "--cached", "--name-only"]);
  return out ? out.split("\n").filter(Boolean) : [];
}

export function repoRootOfPath(cwd: string): string {
  return path.resolve(requireRepo(cwd));
}
