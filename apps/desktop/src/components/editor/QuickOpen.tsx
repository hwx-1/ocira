import { ChoiceCheck } from "../Controls";
import { FileTypeIcon } from "../../lib/file-icons";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { Loader2, Search } from "lucide-react";
import { daemonRpc } from "../../lib/daemon-rpc";
import { MAX_BATCH_FILES } from "@myagent/protocol-sdk";
import { fileRoot, pathLabels } from "../../lib/project-folders";
import { indexWorkspaceFiles } from "../../lib/quick-open-index";

interface QuickOpenProps {
  roots: string[];
  onPick: (paths: string[]) => void;
  onClose: () => void;
}

const INDEX_TTL_MS = 30_000;

let indexCache: { key: string; files: string[]; at: number } | undefined;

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
export function QuickOpen({ roots, onPick, onClose }: QuickOpenProps) {
  const [selected, setSelected] = useState<string[]>([]);
  const toggle = (path: string) => setSelected(prev => prev.includes(path)
    ? prev.filter(p => p !== path) : prev.length < MAX_BATCH_FILES ? [...prev, path] : prev);
  const [files, setFiles] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const scope = JSON.stringify(roots);
  useEffect(() => {
    if (indexCache?.key === scope && Date.now() - indexCache.at < INDEX_TTL_MS) {
      setFiles(indexCache.files);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    void indexWorkspaceFiles(JSON.parse(scope), dir => daemonRpc.request("fs.list", { path: dir, showHidden: true }),
      controller.signal).then(list => {
        if (controller.signal.aborted) return;
        indexCache = { key: scope, files: list, at: Date.now() };
        setFiles(list);
        setLoading(false);
      }).catch(error => {
        if (!controller.signal.aborted) {
          console.error("无法建立文件索引", error);
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [scope]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const results = useMemo(() => {
    const scored: Array<{ rel: string; path: string; score: number }> = [];
    const labels = pathLabels(roots);
    for (const path of files) {
      const root = fileRoot(path, roots);
      const prefix = root && roots.length > 1 ? labels[roots.indexOf(root)] + "/" : "";
      const rel = prefix + relOf(path, root);
      const score = fuzzyScore(rel, query.trim());
      if (score === null) continue;
      scored.push({ rel, path, score });
    }
    scored.sort((a, b) => b.score - a.score || a.rel.length - b.rel.length);
    return scored.slice(0, 50);
  }, [files, query, roots]);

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
      if (e.isComposing) return;
      if (e.target instanceof HTMLInputElement && e.target.type === "checkbox" && e.key === "Enter" && selected.length) {
        e.preventDefault();
        onPick(selected);
        return;
      }
      if (e.target !== inputRef.current) return;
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
        if (e.shiftKey && hit) toggle(hit.path);
        else if (selected.length) onPick(selected);
        else if (hit) onPick([hit.path]);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [results, active, selected, onPick, onClose]);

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
              <div
                key={item.path}
                data-index={i}
                className={`quick-open-item${i === active ? " active" : ""}`}
                onMouseEnter={() => setActive(i)}
                title={item.path}
              >
                <ChoiceCheck aria-label={`选择 ${item.rel}`} checked={selected.includes(item.path)}
                  disabled={selected.length >= MAX_BATCH_FILES && !selected.includes(item.path)}
                  onChange={() => toggle(item.path)} />
                <button type="button" className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  onClick={() => selected.length ? toggle(item.path) : onPick([item.path])}>
                  <FileTypeIcon name={item.path} size={15} />
                  <span className="qo-name">{name}</span>
                  <span className="qo-dir">{dir}</span>
                </button>
              </div>
            );
          })}
        </div>
        <div className="quick-open-foot">
          <span>{roots.length} 个目录 · {files.length} 个文件</span>
          <div className="spacer" />
          <span>⇧⏎ 多选 · ⏎ 打开</span>
          {selected.length > 0 && (
            <button type="button" className="oc-button oc-button--compact oc-button--primary" onClick={() => onPick(selected)}>
              打开所选 ({selected.length}/{MAX_BATCH_FILES})
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
