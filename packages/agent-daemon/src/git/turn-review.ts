import { execFile } from "node:child_process";
import { constants, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { formatPatch, structuredPatch } from "diff";
import type { GitChangesResult, GitFileDiffResult } from "@myagent/protocol-sdk";

// Review is a local, bounded convenience. Do not stash, stage, create Git
// objects, or copy working files into task history / synchronized messages.
const exec = promisify(execFile);
const FILE_LIMIT = 1024 * 1024;
const SNAPSHOT_LIMIT = 6 * FILE_LIMIT;
const CACHE_LIMIT = 32 * FILE_LIMIT;
const FILES = 160;
const MAX_AGE = 6 * 60 * 60_000;
const UNAVAILABLE = "这一轮没有可用的本地快照，请切换到「未提交」查看当前工作区。";

interface Snapshot {
  root: string;
  repo: string;
  head: string | null;
  branch: string;
  dirty: Map<string, Buffer | null>;
  bytes: number;
}
interface CapturedTurn {
  taskId: string;
  owner: string;
  round: number;
  turnId: string;
  before: Snapshot;
  after: Snapshot;
  timestamp: number;
  list?: GitChangesResult;
}
const turns = new Map<string, CapturedTurn>();

function run(root: string, signal: AbortSignal, args: string[], limit = FILE_LIMIT) {
  return exec("git", ["--literal-pathspecs", "-c", "core.fsmonitor=false", ...args], {
    cwd: root, timeout: 1800, maxBuffer: limit, signal, windowsHide: true, encoding: "buffer",
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: os.devNull, GIT_CEILING_DIRECTORIES: path.dirname(root), GIT_OPTIONAL_LOCKS: "0",
      GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "" }
  }).then(result => result.stdout);
}

async function disk(root: string, name: string) {
  const file = path.join(root, name);
  if (path.isAbsolute(name) || name.split(/[\\/]/).some(part => !part || part === ".." || part === ".git")) throw Error(UNAVAILABLE);
  try {
    if (await fs.realpath(path.dirname(file)) !== path.dirname(file)) throw Error(UNAVAILABLE);
    const stat = await fs.lstat(file);
    if (stat.isSymbolicLink()) return Buffer.from(await fs.readlink(file));
    if (!stat.isFile() || stat.size > FILE_LIMIT) throw Error(UNAVAILABLE);
    const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const data = Buffer.allocUnsafe(stat.size);
      const { bytesRead } = await handle.read(data, 0, data.length, 0);
      const current = await handle.stat();
      if (bytesRead !== stat.size || current.ino !== stat.ino || current.size !== stat.size || current.mtimeMs !== stat.mtimeMs) throw Error(UNAVAILABLE);
      return data;
    } finally { await handle.close(); }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Only the task's own repository. Never fall back to its parent or run a
 * project-defined clean filter as a side effect of starting a task. */
async function capture(cwd: string, signal: AbortSignal): Promise<Snapshot> {
  if (!path.isAbsolute(cwd)) throw Error(UNAVAILABLE);
  const root = await fs.realpath(cwd);
  const meta = await fs.lstat(path.join(root, ".git"));
  if (!meta.isDirectory() && !meta.isFile()) throw Error(UNAVAILABLE);
  const git = (...args: string[]) => run(root, signal, args).then(b => b.toString("utf8"));
  const filters = await git("config", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|process)$")
    .catch(err => { if (err.code === 1) return ""; throw err; });
  if (filters) throw Error(UNAVAILABLE);
  const [header, ...rows] = (await git("status", "--porcelain=v2", "--branch", "-z",
    "--no-renames", "--ignore-submodules=all", "--untracked-files=all", "--", ".")).split("\0");
  const oid = header.match(/^# branch\.oid ([a-f0-9]{40,64}|\(initial\))$/)?.[1];
  if (!oid) throw Error(UNAVAILABLE);
  const dirty = new Map<string, Buffer | null>();
  let branch = "", bytes = 0;
  for (const row of rows) {
    signal.throwIfAborted();
    if (row.startsWith("# branch.head ")) branch = row.slice(14);
    if (!row || row.startsWith("# ")) continue;
    const name = row.startsWith("? ") ? row.slice(2) : row.match(/^1 (?:[^ ]+ ){7}([\s\S]+)$/)?.[1];
    if (!name || name.includes("\ufffd") || dirty.size >= FILES) throw Error(UNAVAILABLE);
    const data = await disk(root, name);
    bytes += data?.length ?? 0;
    if (bytes > SNAPSHOT_LIMIT) throw Error(UNAVAILABLE);
    dirty.set(name, data);
  }
  return { root, repo: meta.dev + ":" + meta.ino, head: oid === "(initial)" ? null : oid, branch, dirty, bytes };
}

function prune() {
  let size = 0, count = 0;
  for (const [key, item] of [...turns].reverse()) {
    if (Date.now() - item.timestamp >= MAX_AGE || count >= 32 ||
        size + item.before.bytes + item.after.bytes > CACHE_LIMIT) turns.delete(key);
    else {
      count++;
      size += item.before.bytes + item.after.bytes;
    }
  }
}

export async function startTurnReview(cwd: string, signal: AbortSignal) {
  try {
    const before = await capture(cwd, AbortSignal.any([signal, AbortSignal.timeout(2000)]));
    return async (identity: Pick<CapturedTurn, "taskId" | "round" | "turnId" | "owner">) => {
      try {
        const after = await capture(cwd, AbortSignal.any([signal, AbortSignal.timeout(2000)]));
        if (signal.aborted || after.root !== before.root || after.repo !== before.repo) return;
        turns.delete(identity.taskId);
        turns.set(identity.taskId, { ...identity, before, after, timestamp: Date.now() });
        setTimeout(prune, MAX_AGE + 1).unref();
        prune();
      } catch { /* Review failure must never change task settlement. */ }
    };
  } catch { return undefined; }
}

function lookup(input: { cwd: string; owner: string; taskId: string; turnId: string }) {
  prune();
  const item = turns.get(input.taskId);
  if (!item || input.owner !== item.owner || input.turnId !== item.turnId || input.cwd !== item.before.root) throw Error(UNAVAILABLE);
  return item;
}

async function changedNames(item: CapturedTurn, signal: AbortSignal) {
  const { before, after } = item;
  const names = new Set([...before.dirty.keys(), ...after.dirty.keys()]);
  if (before.head !== after.head) {
    const args = before.head && after.head
      ? ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "--ignore-submodules=all", "-z", before.head, after.head, "--"]
      : ["ls-tree", "-rz", "--name-only", (before.head ?? after.head)!];
    for (const file of (await run(after.root, signal, args)).toString().split("\0")) if (file) names.add(file);
  }
  if (names.size > FILES) throw Error(UNAVAILABLE);
  return [...names].sort();
}

async function version(snapshot: Snapshot, name: string, signal: AbortSignal) {
  if (snapshot.dirty.has(name)) return snapshot.dirty.get(name)!;
  if (!snapshot.head) return null;
  const entry = await run(snapshot.root, signal, ["ls-tree", "-z", snapshot.head, "--", name]);
  if (!entry.length) return null;
  const oid = entry.toString().match(/^\d+ blob ([a-f0-9]+)\t/)?.[1];
  if (!oid) throw Error(UNAVAILABLE);
  return run(snapshot.root, signal, ["cat-file", "blob", oid]);
}

function lineCount(text: string) {
  return text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;
}

async function compare(item: CapturedTurn, name: string, signal: AbortSignal): Promise<GitFileDiffResult | null> {
  const [a, b] = await Promise.all([version(item.before, name, signal), version(item.after, name, signal)]);
  if (a === b || a && b && a.equals(b)) return null;
  const binary = Boolean(a?.includes(0) || b?.includes(0));
  const oldText = binary ? "" : a?.toString() ?? "";
  const newText = binary ? "" : b?.toString() ?? "";
  const options = { context: 3, maxEditLength: 3000, timeout: 60 };
  const patch = binary ? null : structuredPatch("a/" + name, "b/" + name, oldText, newText, "", "", options);
  let additions = 0, deletions = 0;
  for (const hunk of patch?.hunks ?? []) for (const line of hunk.lines) {
    if (line.startsWith("+")) additions++;
    if (line.startsWith("-")) deletions++;
  }
  return { path: name, status: !a ? "A" : !b ? "D" : "M", scope: "turn", repoRoot: item.after.root,
    binary, oldText, newText, patch: patch ? formatPatch(patch) : "", additions, deletions, truncated: !binary && !patch,
    oldLineCount: lineCount(oldText), newLineCount: lineCount(newText) };
}

export async function turnChanges(input: Parameters<typeof lookup>[0]): Promise<GitChangesResult> {
  const item = lookup(input);
  if (item.list) return item.list;
  const signal = AbortSignal.timeout(6500);
  const names = await changedNames(item, signal);
  const files: GitChangesResult["files"] = [];
  for (let i = 0; i < names.length; i += 4) {
    signal.throwIfAborted();
    const rows = await Promise.all(names.slice(i, i + 4).map(name => compare(item, name, signal)));
    for (const row of rows) {
      if (!row) continue;
      const { path, status, binary, truncated, additions, deletions } = row;
      files.push({ path, status, binary, truncated, additions, deletions });
    }
  }
  item.list = { repoRoot: item.after.root, scope: "turn", branch: item.after.branch, round: item.round, turnId: item.turnId,
    generatedAt: item.timestamp, files, totalAdditions: files.reduce((sum, f) => sum + (f.additions ?? 0), 0),
    totalDeletions: files.reduce((sum, f) => sum + (f.deletions ?? 0), 0) };
  return item.list;
}

export async function turnFileDiff(input: Parameters<typeof lookup>[0], name: string) {
  const item = lookup(input);
  const signal = AbortSignal.timeout(3000);
  if (!(item.list?.files.map(f => f.path) ?? await changedNames(item, signal)).includes(name)) throw Error(UNAVAILABLE);
  const result = await compare(item, name, signal);
  if (!result) throw Error(UNAVAILABLE);
  return result;
}
