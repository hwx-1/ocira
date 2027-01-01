import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { constants, promises as fs } from "node:fs";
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

/** Git determines membership only. Streaming the NUL-delimited inventory keeps
 * large repositories off execFile's stdout limit. A copied index retains Git's
 * stat-cache shortcuts (and assume-unchanged bits), which cannot attest bytes. */
async function gitFiles(root: string, signal?: AbortSignal): Promise<string[] | undefined> {
  const files = new Set<string>();
  const child = spawn("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--"], {
    signal, timeout: 60_000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"]
  });
  let tail = "", errorText = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    const entries = (tail + chunk).split("\0");
    tail = entries.pop()!;
    for (const name of entries) {
      if (!name || name.split("/").some(segment => EXCLUDED.has(segment))) continue;
      const file = path.resolve(root, name);
      const rel = path.relative(root, file);
      if (rel && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel)) files.add(file);
    }
  });
  child.stderr.setEncoding("utf8").on("data", (part: string) => {
    if (errorText.length < 4096) errorText += part.slice(0, 4096 - errorText.length);
  });
  let exit: number | null;
  try {
    exit = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
  } catch (error) {
    signal?.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  signal?.throwIfAborted();
  if (exit === 0 && !tail) return [...files];
  if (exit === 128) {
    // A broken index must not silently switch to a different set of files.
    try {
      await exec("git", ["-C", root, "rev-parse", "--show-toplevel"], { signal, timeout: 10_000, windowsHide: true });
    } catch {
      signal?.throwIfAborted();
      return;
    }
  }
  throw new SnapshotError("git_error", errorText.trim() || "Git 未能完整枚举工作区文件");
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
    let plainFiles = 0, plainBytes = 0;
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
      const tracked = await gitFiles(root, signal);
      const files = tracked ?? [];
      if (!tracked) {
        const walk = async (directory: string): Promise<void> => {
          signal?.throwIfAborted();
          for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
            if (FALLBACK_EXCLUDED.has(entry.name)) continue;
            const full = path.join(directory, entry.name);
            if (entry.isDirectory()) await walk(full);
            else {
              if (++plainFiles > maxFiles) throw new SnapshotError("limit_files", "文件数量超过核验上限");
              files.push(full);
            }
          }
        };
        await walk(root);
      }
      if (tracked) usedGitTree ||= files.length > maxFiles;
      // Parallelize *reads*, never the order of the aggregate hash. File contents
      // are still hashed on both passes even when length and mtime are identical.
      // Eight reusable buffers, eight open handles at most, no full-file buffering.
      const resolveEntry = entryResolver(root, signal);
      const records = new Map<string, string | undefined>();
      let cursor = 0;
      let failure: { cause: unknown } | undefined;
      let treeBytes = 0;
      async function readEntry(file: string, buffer: Buffer): Promise<string | undefined> {
        signal?.throwIfAborted();
        const relative = path.relative(root, file);
        const stat = await lstatIfPresent(file);
        // Staging a prior deletion or a file-to-directory replacement must not change the digest.
        if (!stat || stat.isDirectory()) return;
        if (stat.isSymbolicLink()) return JSON.stringify([relative, "link", await fs.readlink(file)]);
        if (!stat.isFile()) return JSON.stringify([relative, "other", stat.mode]);
        if (tracked) {
          treeBytes += stat.size;
          usedGitTree ||= treeBytes > maxBytes;
        } else if ((plainBytes += stat.size) > maxBytes) throw new SnapshotError("limit_bytes", "文件体积超过核验上限");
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
      if (failure) throw failure.cause;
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
 * Git trees and ordinary directories use the same streamed content digest.
 * Only unbounded directory walks need the non-Git file and byte limits.
 */
export async function snapshotWorkspace(roots: string[], signal?: AbortSignal, options?: SnapshotOptions): Promise<Snapshot> {
  let result = await snapshotOnce(roots, signal, options);
  for (let attempt = 1; !result.ok && result.reasonCode === "file_changed" && attempt <= SNAPSHOT_RACE_RETRIES; attempt++) {
    await sleepAbortable(120 * attempt, signal);
    result = await snapshotOnce(roots, signal, options);
  }
  return result;
}
