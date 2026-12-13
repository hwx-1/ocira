import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
export { requiresWorkspaceChangeEvidence } from "./prompt-intent.js";

const exec = promisify(execFile);
const MAX_FILES = 20_000;
const MAX_BYTES = 256 * 1024 * 1024;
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
        repo = (await exec("git", ["-C", root, "rev-parse", "--show-toplevel"], { timeout: 10_000, maxBuffer: 1024 * 1024 })).stdout.trim();
      } catch {
        // Not a repository (or Git unavailable): use bounded traversal instead.
      }
      let files: string[];
      if (repo) {
        const listed = (await exec("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--full-name"], { timeout: 20_000, maxBuffer: 16 * 1024 * 1024 })).stdout;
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
      for (const file of files.sort()) {
        signal?.throwIfAborted();
        if (++count > MAX_FILES) throw new Error("文件数量超过核验上限");
        const relative = path.relative(root, file);
        let stat;
        try { stat = await fs.lstat(file); } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") { hash.update(JSON.stringify([relative, "missing"])); continue; }
          throw error;
        }
        if (stat.isSymbolicLink()) {
          hash.update(JSON.stringify([relative, "link", await fs.readlink(file)]));
        } else if (stat.isFile()) {
          bytes += stat.size;
          if (bytes > MAX_BYTES) throw new Error("文件体积超过核验上限");
          hash.update(JSON.stringify([relative, "file", stat.mode & 0o111, stat.size]));
          const handle = await fs.open(file, "r");
          try {
            const buffer = Buffer.allocUnsafe(64 * 1024);
            let position = 0;
            while (true) {
              signal?.throwIfAborted();
              const result = await handle.read(buffer, 0, buffer.length, position);
              if (!result.bytesRead) break;
              hash.update(buffer.subarray(0, result.bytesRead));
              position += result.bytesRead;
              if (position > stat.size) throw new Error("核验期间文件发生变化");
            }
            if (position !== stat.size) throw new Error("核验期间文件发生变化");
          } finally { await handle.close(); }
        } else {
          hash.update(JSON.stringify([relative, "other", stat.mode]));
        }
      }
    }
    return { ok: true, digest: hash.digest("hex"), fileCount: count };
  } catch (error) {
    if (signal?.aborted) throw error;
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}
