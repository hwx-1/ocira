import React, { useMemo, useState } from "react";
import { Check, ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, Search, X } from "lucide-react";
import type { GitFileChange } from "@myagent/protocol-sdk";
import { ChangeCounts, FileTypeIcon } from "../../lib/file-icons";
import { allDirPaths, buildChangeTree, filterChangeTree, filterReviewFiles, flattenChangeTree, type ReviewFileFilter } from "./change-file-tree";

export function ReviewTree({ files, path, viewed, select, close, autofocus }: {
  files: GitFileChange[]; path: string | null; viewed: Set<string>; select: (value: string) => void;
  close: () => void; autofocus?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ReviewFileFilter>("all");
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const tree = useMemo(() => buildChangeTree(filterReviewFiles(files, filter, viewed, path)), [files, viewed, filter, path]);
  const rows = useMemo(() => flattenChangeTree(filterChangeTree(tree, query), query ? new Set() : collapsed), [tree, query, collapsed]);
  const toggle = (name: string) => {
    const next = new Set(collapsed);
    if (next.has(name)) next.delete(name); else next.add(name);
    setCollapsed(next);
  };
  return <aside className="rv-tree" aria-label="已更改的文件">
    <header><b>已更改的文件</b><span>{files.length}</span>
      <button className="rv-icon" title={collapsed.size ? "展开所有目录" : "折叠所有目录"}
        disabled={!!query} onClick={() => setCollapsed(new Set(collapsed.size ? [] : allDirPaths(tree)))}>
        {collapsed.size ? <ChevronsUpDown size={14} /> : <ChevronsDownUp size={14} />}
      </button>
      <button className="rv-icon" title="隐藏文件树" onClick={close}><X size={15} /></button>
    </header>
    <label className="rv-input"><Search size={14} /><input autoFocus={autofocus} placeholder="搜索变更文件" value={query}
      onChange={e => setQuery(e.target.value)} onKeyDown={e => {
        if (e.key === "Enter") {
          const first = rows.find(row => row.node.kind === "file");
          if (first) select(first.node.path);
        }
      }} />{query && <button type="button" title="清除" onClick={() => setQuery("")}><X size={13} /></button>}</label>
    <div className="rv-tree-filter">
      <button aria-pressed={filter === "all"} onClick={() => setFilter("all")}>全部</button>
      <button aria-pressed={filter === "unreviewed"} onClick={() => setFilter("unreviewed")}>未审阅</button>
      <span>已审 {files.filter(f => viewed.has(f.path)).length} / {files.length}</span>
    </div>
    <div className="rv-tree-rows" onKeyDown={e => {
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
      e.preventDefault();
      const buttons = Array.from(e.currentTarget.querySelectorAll("button"));
      const i = buttons.indexOf(e.target as HTMLButtonElement);
      buttons[e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 : i + (e.key === "ArrowDown" ? 1 : -1)]?.focus();
    }}>
      {rows.map(({ node, depth }) => {
        const open = !!query || !collapsed.has(node.path);
        const style = { paddingLeft: 7 + Math.min(depth, 7) * 12 };
        return node.kind === "dir" ?
          <button type="button" key={"d:" + node.path} aria-expanded={open} title={node.path} style={style}
            onClick={() => { if (!query) toggle(node.path); }}>
            {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}<span>{node.name}</span>
          </button> :
          <button type="button" key={node.path} title={node.path} aria-current={path === node.path} style={style} onClick={() => select(node.path)}>
            <FileTypeIcon name={node.name} size={15} /><span>{node.name}</span>
            {viewed.has(node.path) ? <Check size={13} className="text-green" /> :
              <ChangeCounts additions={node.file.additions ?? 0} deletions={node.file.deletions ?? 0} />}
          </button>;
      })}
      {!rows.length && <div className="rv-explain">{query ? "没有匹配的文件" : "文件已全部审阅"}</div>}
    </div>
  </aside>;
}
