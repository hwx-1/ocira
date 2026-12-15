import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
export { requiresWorkspaceChangeEvidence } from "./prompt-intent.js";

const exec = promisify(execFile);
const MAX_FILES = 20_000;
const MAX_BYTES = 256 * 1024 * 1024;
const HASH_CONCURRENCY = 8;
const EXCLUDED = new Set([".git", "node_modules"]);
const FALLBACK_EXCLUDED = new Set([...EXCLUDED, ".cache", ".next", ".venv", "venv", "__pycache__", "dist", "build", "target"]);

type Snapshot = { ok: true; digest: string; fileCount: number } | { ok: false; reason: string };

/**
 * Hash effective on-disk contents, not git status/HEAD. This distinguishes this
 * round's work from changes that were already present or committed earlier.
 * Never follows symlinks; dependency trees and git internals are excluded.
 */
export async function snapshotWorkspace(roots: string[], signal?: AbortSignal): Promise<Snapshot> {
  try {
    signal?.throwIfAborted();
    const hash = createHash("sha256");
    let count = 0;
    let bytes = 0;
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
      if (!rootStat.isDirectory()) throw new Error("工作区不是目录");
      let repo: string | undefined;
      try {
        repo = (await exec("git", ["-C", root, "rev-parse", "--show-toplevel"], { signal, timeout: 10_000, maxBuffer: 1024 * 1024 })).stdout.trim();
      } catch {
        signal?.throwIfAborted();
        // Not a repository (or Git unavailable): use bounded traversal instead.
      }
      let files: string[];
      if (repo) {
        const listed = (await exec("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--full-name"], { signal, timeout: 20_000, maxBuffer: 16 * 1024 * 1024 })).stdout;
        files = [...new Set(listed.split("\0").filter(Boolean).map((f) => path.resolve(repo!, f)))].filter((f) => {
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
            if (files.length > MAX_FILES) throw new Error("文件数量超过核验上限");
          }
        };
        await walk(root);
      }
      hash.update(JSON.stringify(["root", root]));
      count += files.length;
      if (count > MAX_FILES) throw new Error("文件数量超过核验上限");
      // Parallelize *reads*, never the order of the aggregate hash. File contents
      // are still hashed on both passes even when length and mtime are identical.
      // Eight reusable buffers, eight open handles at most, no full-file buffering.
      files.sort();
      const records = new Array<string>(files.length);
      let cursor = 0;
      let failure: { cause: unknown } | undefined;
      async function readEntry(file: string, buffer: Buffer): Promise<string> {
        signal?.throwIfAborted();
        const relative = path.relative(root, file);
        let stat;
        try { stat = await fs.lstat(file); } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return JSON.stringify([relative, "missing"]);
          throw error;
        }
        if (stat.isSymbolicLink()) return JSON.stringify([relative, "link", await fs.readlink(file)]);
        if (!stat.isFile()) return JSON.stringify([relative, "other", stat.mode]);
        bytes += stat.size;
        if (bytes > MAX_BYTES) throw new Error("文件体积超过核验上限");
        const content = createHash("sha256");
        const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          let position = 0;
          while (true) {
            signal?.throwIfAborted();
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
            if (!bytesRead) break;
            position += bytesRead;
            if (position > stat.size) throw new Error("核验期间文件发生变化");
            content.update(buffer.subarray(0, bytesRead));
          }
          if (position !== stat.size) throw new Error("核验期间文件发生变化");
        } finally { await handle.close(); }
        return JSON.stringify([relative, "file", stat.mode & 0o111, stat.size, content.digest("hex")]);
      }
      await Promise.all(Array.from({ length: Math.min(files.length, HASH_CONCURRENCY) }, async () => {
        const buffer = Buffer.allocUnsafe(64 * 1024);
        while (!failure && cursor < files.length) {
          const index = cursor++;
          try { records[index] = await readEntry(files[index], buffer); }
          catch (cause) { failure ??= { cause }; }
        }
      }));
      // Wait for all handles to close, including on cancellation or a size limit.
      if (failure) throw failure.cause;
      for (const record of records) hash.update(record);
    }
    signal?.throwIfAborted();
    return { ok: true, digest: hash.digest("hex"), fileCount: count };
  } catch (error) {
    if (signal?.aborted) throw error;
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}
