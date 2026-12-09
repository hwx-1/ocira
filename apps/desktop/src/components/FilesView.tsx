import React, { useCallback, useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, FilePlus2, FileText, Folder, FolderOpen, FolderPlus, Loader2, Pencil, RefreshCw, Save, Trash2, X } from "lucide-react";
import { daemonRpc } from "../lib/daemon-rpc";
import { baseName, relativeTime, type FsEntry, type FsReadResult, type ProjectInfo } from "../lib/workspace-types";

interface FilesViewProps {
  projects: ProjectInfo[];
  disabled: boolean;
}

interface OpenFile extends FsReadResult {
  draft: string;
}

/** 守护进程可能运行在 Windows（反斜杠路径），路径拼接与父子判断必须兼容两种分隔符 */
function parentDir(path: string): string {
  const idx = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return idx > 0 ? path.slice(0, idx) : "";
}

function joinPath(dir: string, name: string): string {
  const sep = dir.includes("\\") ? "\\" : "/";
  return `${dir.replace(/[/\\]+$/, "")}${sep}${name}`;
}

function isInside(child: string, dir: string): boolean {
  const base = dir.replace(/[/\\]+$/, "");
  return child === dir || child.startsWith(`${base}/`) || child.startsWith(`${base}\\`);
}

/** 云端文件视图：选目录 → 浏览树 → 真实读取 / 编辑改写 / 新建 / 重命名 / 删除（全部经 daemon 落盘） */
export function FilesView({ projects, disabled }: FilesViewProps) {
  const [extraRoots, setExtraRoots] = useState<string[]>([]);
  const [rootInput, setRootInput] = useState("");
  const [activeRoot, setActiveRoot] = useState<string>(projects[0]?.path ?? "");
  const [tree, setTree] = useState<Record<string, FsEntry[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [loadingDir, setLoadingDir] = useState<string | null>(null);
  const [open, setOpen] = useState<OpenFile | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [creating, setCreating] = useState<"file" | "dir" | null>(null);
  const [createName, setCreateName] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [renameName, setRenameName] = useState("");
  const [deleteArmed, setDeleteArmed] = useState(false);

  const roots = useMemo(() => [...projects.map((p) => p.path), ...extraRoots.filter((r) => !projects.some((p) => p.path === r))], [projects, extraRoots]);
  const dirty = open !== null && !open.binary && open.draft !== open.content;

  const flash = (msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice(null), 2600);
  };

  const loadDir = useCallback(async (dir: string) => {
    setLoadingDir(dir);
    try {
      const entries = await daemonRpc.request<FsEntry[]>("fs.list", { path: dir });
      setTree((prev) => ({ ...prev, [dir]: entries }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingDir(null);
    }
  }, []);

  useEffect(() => {
    if (activeRoot) void loadDir(activeRoot);
  }, [activeRoot, loadDir]);

  // 其他窗口/Agent 落盘后刷新已加载目录；被删文件关闭编辑器
  useEffect(() => {
    return daemonRpc.onEvent((ev) => {
      if (String(ev.type ?? "") !== "fs.changed") return;
      const changed = String(ev.path ?? "");
      setTree((prev) => {
        const next = { ...prev };
        for (const dir of Object.keys(next)) {
          if (isInside(changed, dir)) void loadDir(dir);
        }
        return next;
      });
      setOpen((cur) => (cur && (changed === cur.path || String(ev.kind) === "delete") && changed === cur.path ? null : cur));
    });
  }, [loadDir]);

  const addRoot = async () => {
    const p = rootInput.trim();
    if (!p) return;
    setError(null);
    try {
      await daemonRpc.request<FsEntry[]>("fs.list", { path: p });
      if (!roots.includes(p)) setExtraRoots((prev) => [...prev, p]);
      setActiveRoot(p);
      setRootInput("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const toggleDir = (dir: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(dir)) next.delete(dir);
      else {
        next.add(dir);
        if (!tree[dir]) void loadDir(dir);
      }
      return next;
    });
  };

  const openFile = async (entry: FsEntry) => {
    if (dirty && !window.confirm("当前文件有未保存的修改，放弃修改并打开新文件？")) return;
    setError(null);
    try {
      const res = await daemonRpc.request<FsReadResult>("fs.read", { path: entry.path });
      setOpen({ ...res, draft: res.content });
      setRenaming(false);
      setDeleteArmed(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const save = async () => {
    if (!open || open.binary || saving) return;
    setSaving(true);
    setError(null);
    try {
      const res = await daemonRpc.request<{ path: string; bytes: number; mtime: number }>("fs.write", { path: open.path, content: open.draft });
      setOpen({ ...open, content: open.draft, size: res.bytes, mtime: res.mtime });
      flash(`已保存 ${res.bytes} 字节到磁盘`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const reload = async () => {
    if (!open) return;
    if (dirty && !window.confirm("放弃未保存的修改并重新读取磁盘内容？")) return;
    try {
      const res = await daemonRpc.request<FsReadResult>("fs.read", { path: open.path });
      setOpen({ ...res, draft: res.content });
      flash("已重新读取磁盘内容");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const createEntry = async () => {
    if (!creating || !createName.trim() || !activeRoot) return;
    const full = joinPath(activeRoot, createName.trim());
    setError(null);
    try {
      await daemonRpc.request("fs.create", { path: full, kind: creating });
      setCreating(null);
      setCreateName("");
      await loadDir(activeRoot);
      flash(creating === "dir" ? "文件夹已创建" : "文件已创建");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const doRename = async () => {
    if (!open || !renameName.trim()) return;
    const parent = parentDir(open.path);
    setError(null);
    try {
      const res = await daemonRpc.request<{ path: string; newPath: string }>("fs.rename", { path: open.path, newPath: joinPath(parent, renameName.trim()) });
      setOpen({ ...open, path: res.newPath });
      setRenaming(false);
      await loadDir(parent);
      flash("已重命名");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const doDelete = async () => {
    if (!open) return;
    setError(null);
    try {
      await daemonRpc.request("fs.delete", { path: open.path, recursive: true });
      const parent = parentDir(open.path);
      setOpen(null);
      setDeleteArmed(false);
      await loadDir(parent);
      flash("已删除");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const renderDir = (dir: string, depth: number): React.ReactNode => {
    const entries = tree[dir];
    if (!entries) return null;
    return entries.map((e) => (
      <React.Fragment key={e.path}>
        <button
          type="button"
          className={`tree-row${open?.path === e.path ? " active" : ""}`}
          style={{ paddingLeft: 8 + depth * 14 }}
          onClick={() => (e.isDir ? toggleDir(e.path) : void openFile(e))}
          title={e.path}
        >
          {e.isDir ? (
            expanded.has(e.path) ? <ChevronDown size={12} /> : <ChevronRight size={12} />
          ) : (
            <span style={{ width: 12 }} />
          )}
          {e.isDir ? <Folder size={13} color="#8f8f8f" /> : <FileText size={13} color="#8f8f8f" />}
          <span className="tree-name">{e.name}</span>
          {!e.isDir && <span className="tree-meta">{e.size > 1024 ? `${(e.size / 1024).toFixed(1)}k` : `${e.size}b`}</span>}
          {loadingDir === e.path && <Loader2 size={11} className="spin" />}
        </button>
        {e.isDir && expanded.has(e.path) && renderDir(e.path, depth + 1)}
      </React.Fragment>
    ));
  };

  return (
    <div className="files-view">
      <div className="files-tree">
        <div className="files-tree-head">
          <FolderOpen size={14} color="#5d5d5d" />
          <select className="dropdown-input" style={{ flex: 1 }} value={activeRoot} onChange={(e) => setActiveRoot(e.target.value)} disabled={disabled}>
            {roots.length === 0 && <option value="">先添加项目或输入目录</option>}
            {roots.map((r) => (
              <option key={r} value={r}>{baseName(r)}</option>
            ))}
          </select>
          <button type="button" className="icon-btn" title="刷新当前目录" onClick={() => activeRoot && void loadDir(activeRoot)}>
            <RefreshCw size={12} />
          </button>
        </div>
        <div className="files-root-add">
          <input
            className="dropdown-input"
            placeholder="输入云端绝对路径添加目录…"
            value={rootInput}
            onChange={(e) => setRootInput(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && void addRoot()}
            disabled={disabled}
          />
          <button type="button" className="icon-btn" title="添加目录" onClick={() => void addRoot()} disabled={disabled}>
            <FolderPlus size={13} />
          </button>
        </div>
        <div className="files-tree-actions">
          <button type="button" className="btn" disabled={disabled || !activeRoot} onClick={() => { setCreating("file"); setCreateName(""); }}>
            <FilePlus2 size={12} />
            新建文件
          </button>
          <button type="button" className="btn" disabled={disabled || !activeRoot} onClick={() => { setCreating("dir"); setCreateName(""); }}>
            <FolderPlus size={12} />
            新建文件夹
          </button>
        </div>
        {creating && (
          <div className="files-create-row">
            <input
              className="dropdown-input"
              autoFocus
              placeholder={creating === "dir" ? "文件夹名（可含子路径）" : "文件名，如 notes.md"}
              value={createName}
              onChange={(e) => setCreateName(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && void createEntry()}
            />
            <button type="button" className="btn btn-primary" onClick={() => void createEntry()}>创建</button>
            <button type="button" className="icon-btn" onClick={() => setCreating(null)}><X size={12} /></button>
          </div>
        )}
        <div className="files-tree-scroll">
          {activeRoot ? renderDir(activeRoot, 0) : <div className="sidebar-empty">选择或添加一个云端目录开始浏览</div>}
        </div>
      </div>

      <div className="files-editor">
        {open ? (
          <>
            <div className="files-editor-head">
              <FileText size={14} color="#5d5d5d" />
              {renaming ? (
                <>
                  <input className="dropdown-input" style={{ flex: 1 }} value={renameName} onChange={(e) => setRenameName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void doRename()} />
                  <button type="button" className="btn btn-primary" onClick={() => void doRename()}>确定</button>
                  <button type="button" className="btn" onClick={() => setRenaming(false)}>取消</button>
                </>
              ) : (
                <>
                  <span className="files-path" title={open.path}>{open.path}</span>
                  {dirty && <span className="chip chip-amber">未保存</span>}
                  {open.truncated && <span className="chip chip-amber">超 2MB 已截断</span>}
                  <div className="spacer" />
                  <span className="thread-time">{open.size}b · {relativeTime(open.mtime)}</span>
                  <button type="button" className="btn" title="重新读取磁盘" onClick={() => void reload()} disabled={disabled}>
                    <RefreshCw size={12} />
                    重载
                  </button>
                  <button type="button" className="btn" title="重命名" onClick={() => { setRenaming(true); setRenameName(baseName(open.path)); }} disabled={disabled}>
                    <Pencil size={12} />
                  </button>
                  {deleteArmed ? (
                    <>
                      <button type="button" className="btn btn-danger-outline" onClick={() => void doDelete()} disabled={disabled}>确认删除</button>
                      <button type="button" className="btn" onClick={() => setDeleteArmed(false)}>取消</button>
                    </>
                  ) : (
                    <button type="button" className="btn" title="删除（二次确认）" onClick={() => setDeleteArmed(true)} disabled={disabled}>
                      <Trash2 size={12} />
                    </button>
                  )}
                  <button type="button" className="btn btn-primary" onClick={() => void save()} disabled={disabled || !dirty || open.binary || saving}>
                    {saving ? <Loader2 size={12} className="spin" /> : <Save size={12} />}
                    保存
                  </button>
                </>
              )}
            </div>
            {open.binary ? (
              <div className="chat-empty">
                <FileText size={26} color="#b8b8b8" />
                <h3>二进制文件</h3>
                <p>{open.size} 字节，不支持文本编辑。可重命名或删除。</p>
              </div>
            ) : (
              <textarea
                className="files-textarea"
                value={open.draft}
                spellCheck={false}
                disabled={disabled}
                onChange={(e) => setOpen({ ...open, draft: e.target.value })}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "s") {
                    e.preventDefault();
                    void save();
                  }
                }}
              />
            )}
          </>
        ) : (
          <div className="chat-empty">
            <FolderOpen size={26} color="#b8b8b8" />
            <h3>云端文件</h3>
            <p>左侧选择目录与文件：真实读取磁盘内容，编辑后保存即写回（原子替换），支持新建 / 重命名 / 删除。⌘S 快捷保存。</p>
          </div>
        )}
        {error && <div className="chat-error">{error}</div>}
        {notice && <div className="files-notice">{notice}</div>}
      </div>
    </div>
  );
}