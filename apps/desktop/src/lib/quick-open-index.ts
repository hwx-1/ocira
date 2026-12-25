import type { FsEntry } from "@myagent/protocol-sdk";

/** 建索引时跳过的重目录：编辑器只关心源码 */
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  "dist",
  "build",
  "out",
  ".next",
  ".turbo",
  ".cache",
  "target",
  "DerivedData",
  "Pods"
]);
const MAX_DIRS = 600;
const MAX_FILES = 6000;
const MAX_DEPTH = 9;

/** Seed one breadth-first queue with all selected roots. Share limits across projects. */
export async function indexWorkspaceFiles(
  roots: readonly string[], list: (dir: string) => Promise<FsEntry[]>, signal?: AbortSignal
) {
  const files = new Set<string>();
  const seen = new Set(roots);
  const queue = [...seen].map(dir => ({ dir, depth: 0 }));
  let visited = 0;
  while (queue.length && visited < MAX_DIRS && files.size < MAX_FILES) {
    signal?.throwIfAborted();
    const batch = queue.splice(0, Math.min(8, MAX_DIRS - visited));
    visited += batch.length;
    const pages = await Promise.all(batch.map(({ dir }) => list(dir).catch(() => [])));
    signal?.throwIfAborted();
    for (const [index, entries] of pages.entries()) {
      const { depth } = batch[index];
      for (const entry of entries) {
        if (entry.isSymlink) continue;
        if (!entry.isDir) {
          files.add(entry.path);
          if (files.size === MAX_FILES) return [...files];
        } else if (depth < MAX_DEPTH && !entry.name.startsWith(".") && !SKIP_DIRS.has(entry.name)
            && seen.size < MAX_DIRS && !seen.has(entry.path)) {
          seen.add(entry.path);
          queue.push({ dir: entry.path, depth: depth + 1 });
        }
      }
    }
  }
  return [...files];
}
