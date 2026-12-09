import React, { useEffect, useMemo, useRef, useState } from "react";
import { FileText, Loader2, Search } from "lucide-react";
import { daemonRpc } from "../../lib/daemon-rpc";
import type { FsEntry } from "../../lib/workspace-types";

interface QuickOpenProps {
  /** 文件索引的根目录（当前工作区） */
  root: string;
  onPick: (path: string) => void;
  onClose: () => void;
}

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
const INDEX_TTL_MS = 30_000;

const indexCache = new Map<string, { files: string[]; at: number }>();

/** 递归列目录建文件索引（并发 8，限深限量；失败目录静默跳过） */
async function buildFileIndex(root: string): Promise<string[]> {
  const hit = indexCache.get(root);
  if (hit && Date.now() - hit.at < INDEX_TTL_MS) return hit.files;
  const result: string[] = [];
  let visited = 0;
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  while (queue.length > 0 && visited < MAX_DIRS && result.length < MAX_FILES) {
    const batch = queue.splice(0, 8);
    await Promise.all(
      batch.map(async ({ dir, depth }) => {
        visited++;
        try {
          const entries = await daemonRpc.request<FsEntry[]>("fs.list", { path: dir, showHidden: true });
          for (const entry of entries) {
            if (entry.isDir) {
              if (depth < MAX_DEPTH && !SKIP_DIRS.has(entry.name) && !entry.name.startsWith(".")) {
                queue.push({ dir: entry.path, depth: depth + 1 });
              }
            } else if (result.length < MAX_FILES) {
              result.push(entry.path);
            }
          }
        } catch {
          // 目录在扫描期间被删除 / 无权限：忽略
        }
      })
    );
  }
  indexCache.set(root, { files: result, at: Date.now() });
  return result;
}

/** 连续子串优先、否则按子序列给分；不匹配返回 null */
function fuzzyScore(relPath: string, query: string): number | null {
  if (!query) return 0;
  const path = relPath.toLowerCase();
  const q = query.toLowerCase();
  const index = path.indexOf(q);
  if (index >= 0) return 1000 - index - (path.length - q.length) * 0.01;
  let cursor = 0;
  let last = -1;
  let score = 0;
  for (const ch of q) {
    const found = path.indexOf(ch, cursor);
    if (found < 0) return null;
    score += found - last <= 1 ? 8 : 1;
    last = found;
    cursor = found + 1;
  }
  return score;
}

function relOf(path: string, root: string): string {
  const base = root.replace(/[/\\]+$/, "");
  return path.startsWith(`${base}/`) || path.startsWith(`${base}\\`) ? path.slice(base.length + 1) : path;
}

function splitRel(rel: string): { dir: string; name: string } {
  const idx = Math.max(rel.lastIndexOf("/"), rel.lastIndexOf("\\"));
  return idx >= 0 ? { dir: rel.slice(0, idx + 1), name: rel.slice(idx + 1) } : { dir: "", name: rel };
}

/** ⌘P 快速打开：子序列匹配 + 键盘导航（对齐 VS Code / Cursor 的 Quick Open） */
export function QuickOpen({ root, onPick, onClose }: QuickOpenProps) {
  const [files, setFiles] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    buildFileIndex(root)
      .then((list) => {
        if (alive) setFiles(list);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [root]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const results = useMemo(() => {
    const scored: Array<{ rel: string; path: string; score: number }> = [];
    for (const path of files) {
      const rel = relOf(path, root);
      const score = fuzzyScore(rel, query.trim());
      if (score === null) continue;
      scored.push({ rel, path, score });
    }
    scored.sort((a, b) => b.score - a.score || a.rel.length - b.rel.length);
    return scored.slice(0, 50);
  }, [files, query, root]);

  useEffect(() => {
    setActive(0);
  }, [query]);

  // 键盘导航：↑↓ 选择、Enter 打开、Esc 关闭
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setActive((prev) => {
          if (results.length === 0) return 0;
          const next = e.key === "ArrowDown" ? prev + 1 : prev - 1;
          return (next + results.length) % results.length;
        });
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        const hit = results[active];
        if (hit) onPick(hit.path);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [results, active, onPick, onClose]);

  // 选中项滚动到可视区
  useEffect(() => {
    const list = listRef.current;
    const el = list?.querySelector<HTMLElement>(`[data-index="${active}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [active]);

  return (
    <div className="quick-open-backdrop" onMouseDown={onClose}>
      <div className="quick-open" onMouseDown={(e) => e.stopPropagation()}>
        <div className="quick-open-search">
          <Search size={14} color="var(--text-tertiary)" />
          <input
            ref={inputRef}
            value={query}
            placeholder="按文件名搜索（⌘P）"
            onChange={(e) => setQuery(e.target.value)}
            spellCheck={false}
          />
          {loading && <Loader2 size={14} className="spin" color="var(--text-tertiary)" />}
          <kbd className="kbd">Esc</kbd>
        </div>
        <div className="quick-open-list" ref={listRef}>
          {results.length === 0 && !loading && (
            <div className="quick-open-empty">{files.length === 0 ? "该目录下没有可打开的文件" : "没有匹配的文件"}</div>
          )}
          {results.map((item, i) => {
            const { dir, name } = splitRel(item.rel);
            return (
              <button
                key={item.path}
                type="button"
                data-index={i}
                className={`quick-open-item${i === active ? " active" : ""}`}
                onMouseEnter={() => setActive(i)}
                onClick={() => onPick(item.path)}
              >
                <FileText size={13} color="var(--text-tertiary)" />
                <span className="qo-name">{name}</span>
                <span className="qo-dir">{dir}</span>
              </button>
            );
          })}
        </div>
        <div className="quick-open-foot">
          <span>{files.length} 个文件 · 已建索引</span>
          <div className="spacer" />
          <span>↑↓ 选择 · ⏎ 打开</span>
        </div>
      </div>
    </div>
  );
}
