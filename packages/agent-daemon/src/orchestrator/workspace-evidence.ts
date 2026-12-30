import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { constants, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
export { requiresWorkspaceChangeEvidence } from "./prompt-intent.js";

const exec = promisify(execFile);
const MAX_FILES = 20_000;
const MAX_BYTES = 256 * 1024 * 1024;
const HASH_CONCURRENCY = 8;
const SNAPSHOT_RACE_RETRIES = 2;
const EXCLUDED = new Set([".git", "node_modules"]);
const FALLBACK_EXCLUDED = new Set([...EXCLUDED, ".cache", ".next", ".venv", "venv", "__pycache__", "dist", "build", "target"]);
const GIT_TREE_EXCLUDES = ["--", ".", ":(exclude)node_modules", ":(exclude)**/node_modules"] as const;

export type SnapshotFailureCode = "limit_files" | "limit_bytes" | "file_changed" | "git_error" | "io_error";
export type Snapshot =
  | { ok: true; digest: string; fileCount: number; strategy?: "content" | "git-tree" }
  | { ok: false; reason: string; reasonCode: SnapshotFailureCode };

export interface SnapshotOptions {
  maxFiles?: number;
  maxBytes?: number;
}

class SnapshotError extends Error {
  constructor(readonly code: SnapshotFailureCode, message: string) {
    super(message);
    this.name = "SnapshotError";
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? Object.assign(new Error("Aborted"), { name: "AbortError" }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? Object.assign(new Error("Aborted"), { name: "AbortError" }));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function execGitWithInput(
  cwd: string,
  args: readonly string[],
  input: Buffer,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  timeoutMs = 30_000
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? Object.assign(new Error("Aborted"), { name: "AbortError" }));
      return;
    }
    const child = spawn("git", [...args], { cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () => {
      child.kill("SIGKILL");
      done(() => reject(signal?.reason ?? Object.assign(new Error("Aborted"), { name: "AbortError" })));
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      done(() => reject(new SnapshotError("git_error", "Git 快照执行超时")));
    }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", chunk => stdout.push(Buffer.from(chunk)));
    child.stderr.on("data", chunk => stderr.push(Buffer.from(chunk)));
    child.on("error", err => done(() => reject(err)));
    child.on("close", code => {
      done(() => {
        if (code === 0) resolve(Buffer.concat(stdout).toString("utf8"));
        else reject(new SnapshotError("git_error", Buffer.concat(stderr).toString("utf8").trim() || `git exit ${code}`));
      });
    });
    child.stdin.on("error", () => { /* ignore EPIPE if git exits early */ });
    child.stdin.end(input);
  });
}

function hasExcludedSegment(relPath: string): boolean {
  return relPath.split(/[\\/]/u).some(seg => EXCLUDED.has(seg));
}

function parseStatusChanges(raw: string): { removed: string[]; updated: string[] } {
  const removed: string[] = [];
  const updated: string[] = [];
  const seenRemoved = new Set<string>();
  const seenUpdated = new Set<string>();
  const tokens = raw.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (xy.includes("R") || xy.includes("C")) i++; // skip original path; temp index already reflects staged rename
    if (!filePath || hasExcludedSegment(filePath)) continue;
    if (xy === "??") {
      if (!seenUpdated.has(filePath)) { seenUpdated.add(filePath); updated.push(filePath); }
    } else if (xy[1] === "D") {
      if (!seenRemoved.has(filePath)) { seenRemoved.add(filePath); removed.push(filePath); }
    } else if (xy[1] !== " ") {
      if (!seenUpdated.has(filePath)) { seenUpdated.add(filePath); updated.push(filePath); }
    }
  }
  return { removed, updated };
}

/**
 * Large-repo Git fallback: hash effective on-disk contents using an isolated temporary
 * GIT_INDEX_FILE without touching the user's real index, working tree, or hitting
 * Node.js file-count/byte caps. Corrupt Git indexes still fail loudly.
 */
async function snapshotGitTreeRoot(root: string, signal?: AbortSignal): Promise<{ digest: string; fileCount: number }> {
  signal?.throwIfAborted();
  const { stdout: meta } = await exec(
    "git",
    ["-C", root, "rev-parse", "--show-toplevel", "--show-prefix", "--git-path", "index"],
    { signal, timeout: 15_000, maxBuffer: 1024 * 1024, windowsHide: true }
  );
  const lines = meta.replace(/\r?\n$/u, "").split(/\r?\n/u);
  const toplevel = lines[0]?.trim();
  const prefix = lines[1] ?? "";
  const indexRel = lines[2]?.trim();
  if (!toplevel || !indexRel) throw new SnapshotError("git_error", "无法读取 Git 仓库元数据");
  const realIndex = path.resolve(root, indexRel);
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "ocira-snap-"));
  const tempIndex = path.join(tempDir, "index");
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_INDEX_FILE: tempIndex };
  try {
    try {
      await fs.copyFile(realIndex, tempIndex);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    // Verify index integrity & list working-tree deltas scoped to root.
    const { stdout: statusRaw } = await exec(
      "git",
      ["-C", root, "--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all", ...GIT_TREE_EXCLUDES],
      { env, signal, timeout: 30_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true }
    );
    const { removed, updated } = parseStatusChanges(statusRaw);
    if (removed.length > 0) {
      await execGitWithInput(toplevel, ["update-index", "--force-remove", "-z", "--stdin"],
        Buffer.from(removed.join("\0") + "\0", "utf8"), env, signal);
    }
    if (updated.length > 0) {
      await execGitWithInput(toplevel, ["--literal-pathspecs", "add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"],
        Buffer.from(updated.join("\0") + "\0", "utf8"), env, signal);
    }
    // Strip any tracked node_modules from the isolated temp index to keep parity with EXCLUDED.
    const { stdout: trackedNodeModules } = await exec(
      "git",
      ["-C", toplevel, "ls-files", "-z", "--", "node_modules", "**/node_modules"],
      { env, signal, timeout: 15_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }
    );
    if (trackedNodeModules) {
      await execGitWithInput(toplevel, ["update-index", "--force-remove", "-z", "--stdin"],
        Buffer.from(trackedNodeModules, "utf8"), env, signal);
    }
    let treeOid: string;
    const writeArgs = prefix ? ["write-tree", `--prefix=${prefix}`] : ["write-tree"];
    try {
      const { stdout } = await exec("git", ["-C", toplevel, ...writeArgs], {
        env, signal, timeout: 30_000, maxBuffer: 1024 * 1024, windowsHide: true
      });
      treeOid = stdout.trim();
    } catch (error) {
      signal?.throwIfAborted();
      if (!prefix) throw error;
      const { stdout: subFiles } = await exec("git", ["-C", root, "ls-files", "-z", "--cached", "--"], {
        env, signal, timeout: 15_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true
      });
      if (subFiles.length > 0) throw error;
      treeOid = "empty";
    }
    const { stdout: listed } = await exec("git", ["-C", root, "ls-files", "-z", "--cached", "--"], {
      env, signal, timeout: 15_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true
    });
    const fileCount = listed ? listed.split("\0").filter(Boolean).length : 0;
    const digest = createHash("sha256").update(JSON.stringify(["git-tree", root, treeOid])).digest("hex");
    return { digest, fileCount };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function gitFiles(root: string, signal?: AbortSignal): Promise<{ listed?: string; overflow?: boolean }> {
  try {
    // Without --full-name Git limits the listing to this directory and returns paths relative to it.
    const { stdout } = await exec("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--"], {
      signal, timeout: 20_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true
    });
    return { listed: stdout };
  } catch (error) {
    signal?.throwIfAborted();
    const err = error as { code?: string | number };
    if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return { overflow: true };
    if (err.code === "ENOENT") return {};
    if (err.code !== 128) throw error;
    // Probe only on failure. A broken index in a repository must not silently change the file set.
    try {
      await exec("git", ["-C", root, "rev-parse", "--show-toplevel"], { signal, timeout: 10_000, windowsHide: true });
    } catch {
      signal?.throwIfAborted();
      return {};
    }
    throw new SnapshotError("git_error", error instanceof Error ? error.message : String(error));
  }
}

async function lstatIfPresent(file: string) {
  try { return await fs.lstat(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

// The index may still contain paths under a directory replaced by a file or link.
// Inspect each parent once per snapshot, from the root down, before visiting a child.
function entryResolver(root: string, signal?: AbortSignal) {
  const parents = new Map<string, Promise<string | undefined>>();
  async function blockingParent(dir: string): Promise<string | undefined> {
    if (dir === root) return;
    const pending = parents.get(dir);
    if (pending) return pending;
    const inspect = async () => {
      const parent = path.dirname(dir);
      if (parent === dir) throw new Error("文件路径越出工作区");
      const blocked = await blockingParent(parent);
      if (blocked) return blocked;
      signal?.throwIfAborted();
      const stat = await lstatIfPresent(dir);
      return stat?.isDirectory() && !stat.isSymbolicLink() ? undefined : dir;
    };
    const result = inspect();
    parents.set(dir, result);
    return result;
  }
  return async (file: string) => (await blockingParent(path.dirname(file))) ?? file;
}

async function snapshotOnce(roots: string[], signal?: AbortSignal, options?: SnapshotOptions): Promise<Snapshot> {
  const maxFiles = options?.maxFiles ?? MAX_FILES;
  const maxBytes = options?.maxBytes ?? MAX_BYTES;
  try {
    signal?.throwIfAborted();
    const hash = createHash("sha256");
    let count = 0;
    let bytes = 0;
    let usedGitTree = false;
    // 统一成 realpath：macOS 上 /var、/tmp 是符号链接，git rev-parse 返回的是真实路径，
    // 不归一化会让 path.relative(root, file) 变成 ../..，导致文件被全部过滤、指纹恒为空。
    const uniqueRoots = [
      ...new Set(
        await Promise.all(
          roots.map(async (root) => {
            try { return await fs.realpath(root); } catch { return path.resolve(root); }
          })
        )
      )
    ].sort();
    for (const root of uniqueRoots) {
      signal?.throwIfAborted();
      const rootStat = await fs.stat(root);
      if (!rootStat.isDirectory()) throw new SnapshotError("io_error", "工作区不是目录");
      const gitResult = await gitFiles(root, signal);
      const isGit = gitResult.listed !== undefined || gitResult.overflow === true;
      if (gitResult.overflow) {
        const tree = await snapshotGitTreeRoot(root, signal);
        hash.update(JSON.stringify(["root", root, "git-tree", tree.digest]));
        count += tree.fileCount;
        usedGitTree = true;
        continue;
      }
      let files: string[];
      if (gitResult.listed !== undefined) {
        files = [...new Set(gitResult.listed.split("\0").filter(Boolean).map((f) => path.resolve(root, f)))].filter((f) => {
          const rel = path.relative(root, f);
          return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel) && !rel.split(path.sep).some((p) => EXCLUDED.has(p));
        });
      } else {
        files = [];
        const walk = async (directory: string): Promise<void> => {
          signal?.throwIfAborted();
          for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
            if (FALLBACK_EXCLUDED.has(entry.name)) continue;
            const full = path.join(directory, entry.name);
            if (entry.isDirectory()) await walk(full);
            else files.push(full);
            if (files.length > maxFiles) throw new SnapshotError("limit_files", "文件数量超过核验上限");
          }
        };
        await walk(root);
      }
      if (count + files.length > maxFiles) {
        if (isGit) {
          const tree = await snapshotGitTreeRoot(root, signal);
          hash.update(JSON.stringify(["root", root, "git-tree", tree.digest]));
          count += tree.fileCount;
          usedGitTree = true;
          continue;
        }
        throw new SnapshotError("limit_files", "文件数量超过核验上限");
      }
      // Parallelize *reads*, never the order of the aggregate hash. File contents
      // are still hashed on both passes even when length and mtime are identical.
      // Eight reusable buffers, eight open handles at most, no full-file buffering.
      const resolveEntry = entryResolver(root, signal);
      const records = new Map<string, string | undefined>();
      let cursor = 0;
      let failure: { cause: unknown } | undefined;
      const bytesBeforeRoot = bytes;
      async function readEntry(file: string, buffer: Buffer): Promise<string | undefined> {
        signal?.throwIfAborted();
        const relative = path.relative(root, file);
        const stat = await lstatIfPresent(file);
        // Staging a prior deletion or a file-to-directory replacement must not change the digest.
        if (!stat || stat.isDirectory()) return;
        if (stat.isSymbolicLink()) return JSON.stringify([relative, "link", await fs.readlink(file)]);
        if (!stat.isFile()) return JSON.stringify([relative, "other", stat.mode]);
        bytes += stat.size;
        if (bytes > maxBytes) throw new SnapshotError("limit_bytes", "文件体积超过核验上限");
        const content = createHash("sha256");
        let handle: fs.FileHandle;
        try {
          handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            throw new SnapshotError("file_changed", "核验期间文件发生变化");
          }
          throw error;
        }
        try {
          let position = 0;
          while (true) {
            signal?.throwIfAborted();
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
            if (!bytesRead) break;
            position += bytesRead;
            if (position > stat.size) throw new SnapshotError("file_changed", "核验期间文件发生变化");
            content.update(buffer.subarray(0, bytesRead));
          }
          if (position !== stat.size) throw new SnapshotError("file_changed", "核验期间文件发生变化");
        } finally { await handle.close(); }
        return JSON.stringify([relative, "file", stat.mode & 0o111, stat.size, content.digest("hex")]);
      }
      await Promise.all(Array.from({ length: Math.min(files.length, HASH_CONCURRENCY) }, async () => {
        const buffer = Buffer.allocUnsafe(64 * 1024);
        while (!failure && cursor < files.length) {
          const candidate = files[cursor++];
          try {
            const file = await resolveEntry(candidate);
            if (records.has(file)) continue;
            records.set(file, undefined); // Reserve a shared parent before awaiting its read.
            records.set(file, await readEntry(file, buffer));
          } catch (cause) { failure ??= { cause }; }
        }
      }));
      // Wait for all handles to close, including on cancellation or a size limit.
      if (failure) {
        if (isGit && failure.cause instanceof SnapshotError && failure.cause.code === "limit_bytes") {
          bytes = bytesBeforeRoot;
          const tree = await snapshotGitTreeRoot(root, signal);
          hash.update(JSON.stringify(["root", root, "git-tree", tree.digest]));
          count += tree.fileCount;
          usedGitTree = true;
          continue;
        }
        throw failure.cause;
      }
      hash.update(JSON.stringify(["root", root]));
      for (const file of [...records.keys()].sort()) {
        const record = records.get(file);
        if (record === undefined) continue;
        hash.update(record);
        count++;
      }
    }
    signal?.throwIfAborted();
    return {
      ok: true,
      digest: hash.digest("hex"),
      fileCount: count,
      ...(usedGitTree ? { strategy: "git-tree" as const } : {})
    };
  } catch (error) {
    if (signal?.aborted) throw error;
    const reasonCode: SnapshotFailureCode = error instanceof SnapshotError ? error.code : "io_error";
    return { ok: false, reason: error instanceof Error ? error.message : String(error), reasonCode };
  }
}

/**
 * Hash effective on-disk contents, not git status/HEAD. This distinguishes this
 * round's work from changes that were already present or committed earlier.
 * Never follows symlinks; dependency trees and git internals are excluded.
 * Automatically retries transient mid-read file races and falls back to an
 * isolated Git tree snapshot on large Git repositories.
 */
export async function snapshotWorkspace(roots: string[], signal?: AbortSignal, options?: SnapshotOptions): Promise<Snapshot> {
  let result = await snapshotOnce(roots, signal, options);
  for (let attempt = 1; !result.ok && result.reasonCode === "file_changed" && attempt <= SNAPSHOT_RACE_RETRIES; attempt++) {
    await sleepAbortable(120 * attempt, signal);
    result = await snapshotOnce(roots, signal, options);
  }
  return result;
}
