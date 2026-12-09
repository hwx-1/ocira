"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  FilePlus2,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  Loader2,
  Pencil,
  RefreshCw,
  Save,
  Trash2,
  X
} from "lucide-react";
import type { FsEntry, FsReadResult, ProjectInfo } from "@myagent/protocol-sdk";
import type { AgentRpcClient } from "@/lib/cloud-client";
import { rpcErrorMessage } from "@/lib/workspace-tabs";
import { baseName, formatBytes, relativeTime } from "@/lib/timeline";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

interface FilesPanelProps {
  client: AgentRpcClient | null;
  projects: ProjectInfo[];
  connected: boolean;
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

/** 云端文件：选目录 → 浏览树 → 真实读取 / 编辑改写 / 新建 / 重命名 / 删除（全部经 daemon 落盘） */
export function FilesPanel({ client, projects, connected }: FilesPanelProps) {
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

  const roots = useMemo(
    () => [...projects.map((p) => p.path), ...extraRoots.filter((r) => !projects.some((p) => p.path === r))],
    [projects, extraRoots]
  );
  const dirty = open !== null && !open.binary && open.draft !== open.content;

  const flash = (msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice(null), 2600);
  };

  const loadDir = useCallback(
    async (dir: string) => {
      if (!client) return;
      setLoadingDir(dir);
      try {
        const entries = await client.call<FsEntry[]>("fs.list", { path: dir });
        setTree((prev) => ({ ...prev, [dir]: entries }));
      } catch (err) {
        setError(rpcErrorMessage(err, "读取目录失败"));
      } finally {
        setLoadingDir(null);
      }
    },
    [client]
  );

  useEffect(() => {
    if (activeRoot && connected) void loadDir(activeRoot);
  }, [activeRoot, connected, loadDir]);

  useEffect(() => {
    if (!projects.length) return;
    setActiveRoot((cur) => cur || projects[0].path);
  }, [projects]);

  // 其他窗口 / Agent 落盘后刷新已加载目录；被删文件关闭编辑器
  useEffect(() => {
    if (!client) return;
    const unsub = client.onEvent((raw) => {
      const ev = raw as Record<string, unknown>;
      if (String(ev.type ?? "") !== "fs.changed") return;
      const changed = String(ev.path ?? "");
      for (const dir of Object.keys(tree)) {
        if (isInside(changed, dir)) void loadDir(dir);
      }
      setOpen((cur) => (cur && changed === cur.path && String(ev.kind) === "delete" ? null : cur));
    });
    return () => {
      unsub();
    };
  }, [client, tree, loadDir]);

  const addRoot = async () => {
    const p = rootInput.trim();
    if (!client || !p) return;
    setError(null);
    try {
      await client.call<FsEntry[]>("fs.list", { path: p });
      if (!roots.includes(p)) setExtraRoots((prev) => [...prev, p]);
      setActiveRoot(p);
      setRootInput("");
    } catch (err) {
      setError(rpcErrorMessage(err, "目录不可访问"));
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
    if (!client) return;
    if (dirty && !window.confirm("当前文件有未保存的修改，放弃修改并打开新文件？")) return;
    setError(null);
    try {
      const res = await client.call<FsReadResult>("fs.read", { path: entry.path });
      setOpen({ ...res, draft: res.content });
      setRenaming(false);
      setDeleteArmed(false);
    } catch (err) {
      setError(rpcErrorMessage(err, "读取文件失败"));
    }
  };

  const save = async () => {
    if (!client || !open || open.binary || saving) return;
    setSaving(true);
    setError(null);
    try {
      const res = await client.call<{ path: string; bytes: number; mtime: number }>("fs.write", {
        path: open.path,
        content: open.draft
      });
      setOpen({ ...open, content: open.draft, size: res.bytes, mtime: res.mtime });
      flash(`已保存 ${res.bytes} 字节到磁盘`);
    } catch (err) {
      setError(rpcErrorMessage(err, "保存失败"));
    } finally {
      setSaving(false);
    }
  };

  const reload = async () => {
    if (!client || !open) return;
    if (dirty && !window.confirm("放弃未保存的修改并重新读取磁盘内容？")) return;
    try {
      const res = await client.call<FsReadResult>("fs.read", { path: open.path });
      setOpen({ ...res, draft: res.content });
      flash("已重新读取磁盘内容");
    } catch (err) {
      setError(rpcErrorMessage(err, "重新读取失败"));
    }
  };

  const createEntry = async () => {
    if (!client || !creating || !createName.trim() || !activeRoot) return;
    const full = joinPath(activeRoot, createName.trim());
    setError(null);
    try {
      await client.call("fs.create", { path: full, kind: creating });
      setCreating(null);
      setCreateName("");
      await loadDir(activeRoot);
      flash(creating === "dir" ? "文件夹已创建" : "文件已创建");
    } catch (err) {
      setError(rpcErrorMessage(err, "创建失败"));
    }
  };

  const doRename = async () => {
    if (!client || !open || !renameName.trim()) return;
    const parent = parentDir(open.path);
    setError(null);
    try {
      const res = await client.call<{ path: string; newPath: string }>("fs.rename", {
        path: open.path,
        newPath: joinPath(parent, renameName.trim())
      });
      setOpen({ ...open, path: res.newPath });
      setRenaming(false);
      await loadDir(parent);
      flash("已重命名");
    } catch (err) {
      setError(rpcErrorMessage(err, "重命名失败"));
    }
  };

  const doDelete = async () => {
    if (!client || !open) return;
    setError(null);
    try {
      await client.call("fs.delete", { path: open.path, recursive: true });
      const parent = parentDir(open.path);
      setOpen(null);
      setDeleteArmed(false);
      await loadDir(parent);
      flash("已删除");
    } catch (err) {
      setError(rpcErrorMessage(err, "删除失败"));
    }
  };

  const renderDir = (dir: string, depth: number): React.ReactNode => {
    const entries = tree[dir];
    if (!entries) return null;
    return entries.map((e) => (
      <div key={e.path}>
        <button
          type="button"
          onClick={() => (e.isDir ? toggleDir(e.path) : void openFile(e))}
          title={e.path}
          style={{ paddingLeft: 8 + depth * 14 }}
          className={`flex w-full items-center gap-1.5 rounded-md py-1 pr-2 text-left text-caption hover:bg-surface ${
            open?.path === e.path ? "bg-muted" : ""
          }`}
        >
          {e.isDir ? (
            expanded.has(e.path) ? (
              <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
            ) : (
              <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground" />
            )
          ) : (
            <span className="w-3 shrink-0" />
          )}
          {e.isDir ? (
            <Folder className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          )}
          <span className="min-w-0 flex-1 truncate">{e.name}</span>
          {!e.isDir && <span className="shrink-0 text-[11px] text-muted-foreground">{formatBytes(e.size)}</span>}
          {loadingDir === e.path && <Loader2 className="h-3 w-3 shrink-0 animate-spin" />}
        </button>
        {e.isDir && expanded.has(e.path) && renderDir(e.path, depth + 1)}
      </div>
    ));
  };

  return (
    <div className="flex flex-col md:h-full md:flex-row">
      <aside className="flex w-full shrink-0 flex-col border-b border-border md:w-72 md:border-b-0 md:border-r">
        <div className="flex items-center gap-2 px-3 py-2.5">
          <FolderOpen className="h-4 w-4 text-muted-foreground" />
          <select
            value={activeRoot}
            onChange={(e) => setActiveRoot(e.target.value)}
            aria-label="选择云端目录"
            disabled={!connected}
            className="h-8 min-w-0 flex-1 rounded-lg border border-input bg-background px-2 text-caption text-foreground focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-50"
          >
            {roots.length === 0 && <option value="">先添加项目或输入目录</option>}
            {roots.map((r) => (
              <option key={r} value={r}>
                {baseName(r)}
              </option>
            ))}
          </select>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => activeRoot && void loadDir(activeRoot)}
            title="刷新当前目录"
            aria-label="刷新当前目录"
            className="h-7 w-7 p-0"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>
        </div>

        <div className="flex gap-2 px-3 pb-2">
          <Input
            value={rootInput}
            onChange={(e) => setRootInput(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && void addRoot()}
            placeholder="输入云端绝对路径添加目录…"
            aria-label="添加云端目录"
            disabled={!connected}
            className="h-8 text-caption"
          />
          <Button
            size="sm"
            variant="secondary"
            onClick={() => void addRoot()}
            disabled={!connected || !rootInput.trim()}
            title="添加目录"
            aria-label="添加目录"
            className="h-8 w-8 shrink-0 p-0"
          >
            <FolderPlus className="h-3.5 w-3.5" />
          </Button>
        </div>

        <div className="flex gap-2 px-3 pb-2">
          <Button
            size="sm"
            variant="secondary"
            disabled={!connected || !activeRoot}
            onClick={() => {
              setCreating("file");
              setCreateName("");
            }}
            className="h-7 flex-1 gap-1 text-caption"
          >
            <FilePlus2 className="h-3 w-3" />
            新建文件
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={!connected || !activeRoot}
            onClick={() => {
              setCreating("dir");
              setCreateName("");
            }}
            className="h-7 flex-1 gap-1 text-caption"
          >
            <FolderPlus className="h-3 w-3" />
            新建文件夹
          </Button>
        </div>

        {creating && (
          <div className="flex items-center gap-1.5 px-3 pb-2">
            <Input
              autoFocus
              value={createName}
              onChange={(e) => setCreateName(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && void createEntry()}
              placeholder={creating === "dir" ? "文件夹名（可含子路径）" : "文件名，如 notes.md"}
              aria-label="新建名称"
              className="h-8 text-caption"
            />
            <Button size="sm" onClick={() => void createEntry()} className="h-8 shrink-0 px-2 text-caption">
              创建
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setCreating(null)}
              aria-label="取消新建"
              className="h-8 w-8 shrink-0 p-0"
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
          {activeRoot ? (
            renderDir(activeRoot, 0)
          ) : (
            <p className="px-2 py-6 text-caption text-muted-foreground">选择或添加一个云端目录开始浏览</p>
          )}
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        {open ? (
          <>
            <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
              <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
              {renaming ? (
                <>
                  <Input
                    value={renameName}
                    onChange={(e) => setRenameName(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && void doRename()}
                    aria-label="新文件名"
                    className="h-8 min-w-[160px] flex-1 text-caption"
                  />
                  <Button size="sm" onClick={() => void doRename()} className="h-8 px-2 text-caption">
                    确定
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setRenaming(false)} className="h-8 px-2 text-caption">
                    取消
                  </Button>
                </>
              ) : (
                <>
                  <span className="min-w-0 flex-1 truncate font-mono text-caption" title={open.path}>
                    {open.path}
                  </span>
                  {dirty && <Badge variant="warning">未保存</Badge>}
                  {open.truncated && <Badge variant="warning">超限已截断</Badge>}
                  <span className="shrink-0 text-caption text-muted-foreground">
                    {formatBytes(open.size)} · {relativeTime(open.mtime)}
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => void reload()}
                    disabled={!connected}
                    title="重新读取磁盘"
                    className="h-8 gap-1 px-2 text-caption"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    重载
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setRenaming(true);
                      setRenameName(baseName(open.path));
                    }}
                    disabled={!connected}
                    title="重命名"
                    aria-label="重命名"
                    className="h-8 w-8 p-0"
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </Button>
                  {deleteArmed ? (
                    <>
                      <Button
                        size="sm"
                        variant="destructive"
                        onClick={() => void doDelete()}
                        disabled={!connected}
                        className="h-8 px-2 text-caption"
                      >
                        确认删除
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setDeleteArmed(false)} className="h-8 px-2 text-caption">
                        取消
                      </Button>
                    </>
                  ) : (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => setDeleteArmed(true)}
                      disabled={!connected}
                      title="删除（二次确认）"
                      aria-label="删除"
                      className="h-8 w-8 p-0 text-destructive"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  )}
                  <Button
                    size="sm"
                    onClick={() => void save()}
                    disabled={!connected || !dirty || open.binary || saving}
                    className="h-8 gap-1 px-2 text-caption"
                  >
                    {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                    保存
                  </Button>
                </>
              )}
            </div>

            {open.binary ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
                <FileText className="h-8 w-8 text-muted-foreground/50" />
                <p className="text-sm font-medium">二进制文件</p>
                <p className="text-caption text-muted-foreground">{open.size} 字节，不支持文本编辑。可重命名或删除。</p>
              </div>
            ) : (
              <textarea
                value={open.draft}
                spellCheck={false}
                disabled={!connected}
                onChange={(e) => setOpen({ ...open, draft: e.target.value })}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "s") {
                    e.preventDefault();
                    void save();
                  }
                }}
                aria-label="文件内容"
                className="min-h-0 flex-1 resize-none bg-background p-3 font-mono text-caption leading-relaxed text-foreground focus:outline-none disabled:opacity-50"
              />
            )}
          </>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
            <FolderOpen className="h-8 w-8 text-muted-foreground/50" />
            <p className="text-sm font-medium">云端文件</p>
            <p className="max-w-md text-caption leading-relaxed text-muted-foreground">
              左侧选择目录与文件：真实读取磁盘内容，编辑后保存即写回（原子替换），支持新建 / 重命名 / 删除。Ctrl+S 快捷保存。
            </p>
          </div>
        )}

        {error && <div className="border-t border-red-200 bg-red-50 px-3 py-2 text-caption text-red-700">{error}</div>}
        {notice && <div className="border-t border-border bg-surface px-3 py-2 text-caption text-emerald-700">{notice}</div>}
      </div>
    </div>
  );
}
