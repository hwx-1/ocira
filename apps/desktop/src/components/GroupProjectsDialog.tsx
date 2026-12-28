import React, { useEffect, useId, useMemo, useState } from "react";
import {
  Check,
  Folder,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  Loader2,
  Plus,
  Search,
  Star,
  Upload,
  X
} from "lucide-react";
import type { GroupInfo, ProjectInfo } from "../lib/workspace-types";
import { baseName } from "../lib/workspace-types";
import { canPickFolder, pickFolders } from "../lib/folder-picker";
import { useDialogFocus } from "../lib/dialog-focus";

const PRIMARY_BTN = "oc-button oc-button--primary oc-button--compact px-3.5 py-1.5";
const SECONDARY_BTN = "oc-button oc-button--compact px-3 py-1.5";

/** 统一读取群聊关联的全部项目路径（首项为主项目，自动去重）。 */
export function resolveGroupProjectPaths(group: Pick<GroupInfo, "projectPath" | "projectPaths">): string[] {
  const seen = new Set<string>();
  const list: string[] = [];
  const push = (value?: string) => {
    const trimmed = value?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    list.push(trimmed);
  };
  push(group.projectPath);
  for (const p of group.projectPaths ?? []) push(p);
  return list;
}

/** 路径去重工具（保持首次出现顺序）。 */
export function uniqueProjectPaths(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of paths) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export interface GroupProjectsDialogProps {
  open: boolean;
  mode: "select" | "edit";
  groupName?: string;
  projects: ProjectInfo[];
  initialPaths: string[];
  zIndexClass?: string;
  onAddProject?: (path: string, name?: string) => Promise<ProjectInfo>;
  onClose: () => void;
  onConfirm: (projectPaths: string[]) => void | Promise<void>;
}

/**
 * 群聊关联项目弹窗：
 * - 支持多选复用已有项目（带搜索、路径展示、全选/清空、主项目切换）
 * - 支持批量上传/导入多个新项目（原生多选文件夹 + 手动多行路径输入）
 * - 创建群聊与创建后编辑复用同一交互与视觉语言
 */
export function GroupProjectsDialog({
  open,
  mode,
  groupName,
  projects,
  initialPaths,
  zIndexClass = "z-[110]",
  onAddProject,
  onClose,
  onConfirm
}: GroupProjectsDialogProps) {
  const titleId = useId();
  const manualId = useId();
  const [selectedPaths, setSelectedPaths] = useState<string[]>(() => uniqueProjectPaths(initialPaths));
  const [addedItems, setAddedItems] = useState<ProjectInfo[]>([]);
  const [query, setQuery] = useState("");
  const [manualOpen, setManualOpen] = useState(!canPickFolder);
  const [manualInput, setManualInput] = useState("");
  const [picking, setPicking] = useState(false);
  const [adding, setAdding] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const busy = picking || adding || saving;
  const panelRef = useDialogFocus({
    enabled: open,
    onClose: () => {
      if (!busy) onClose();
    },
    initialFocus: "[data-group-projects-focus]"
  });

  useEffect(() => {
    if (!open) return;
    setSelectedPaths(uniqueProjectPaths(initialPaths));
    setAddedItems([]);
    setQuery("");
    setManualOpen(!canPickFolder);
    setManualInput("");
    setPicking(false);
    setAdding(false);
    setSaving(false);
    setError(null);
  }, [open, initialPaths]);

  const allProjects = useMemo(() => {
    const map = new Map<string, ProjectInfo>();
    for (const p of projects) map.set(p.path, p);
    for (const p of addedItems) {
      if (!map.has(p.path)) map.set(p.path, p);
    }
    return Array.from(map.values());
  }, [projects, addedItems]);

  const projectMap = useMemo(() => new Map(allProjects.map((p) => [p.path, p])), [allProjects]);
  const addedPathSet = useMemo(() => new Set(addedItems.map((p) => p.path)), [addedItems]);
  const selectedSet = useMemo(() => new Set(selectedPaths), [selectedPaths]);

  const filteredProjects = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allProjects;
    return allProjects.filter((p) => `${p.name} ${p.path}`.toLowerCase().includes(q));
  }, [allProjects, query]);

  if (!open) return null;

  const projectLabel = (p: string) => projectMap.get(p)?.name || baseName(p) || p;

  const toggleProject = (targetPath: string) => {
    if (busy) return;
    setError(null);
    setSelectedPaths((prev) =>
      prev.includes(targetPath) ? prev.filter((item) => item !== targetPath) : [...prev, targetPath]
    );
  };

  const promotePrimary = (targetPath: string) => {
    if (busy) return;
    setSelectedPaths((prev) => {
      if (!prev.includes(targetPath)) return [targetPath, ...prev];
      return [targetPath, ...prev.filter((item) => item !== targetPath)];
    });
  };

  const removeSelected = (targetPath: string) => {
    if (busy) return;
    setSelectedPaths((prev) => prev.filter((item) => item !== targetPath));
  };

  const selectAllVisible = () => {
    if (busy || filteredProjects.length === 0) return;
    setError(null);
    setSelectedPaths((prev) => uniqueProjectPaths([...prev, ...filteredProjects.map((p) => p.path)]));
  };

  const clearSelected = () => {
    if (busy) return;
    setSelectedPaths([]);
  };

  const importFolders = async (rawPaths: string[]) => {
    const candidates = uniqueProjectPaths(rawPaths);
    if (candidates.length === 0) return { failed: [] as string[] };
    setError(null);
    setAdding(true);
    const succeeded: string[] = [];
    const newlyCreated: ProjectInfo[] = [];
    const failedLines: string[] = [];
    const errors: string[] = [];

    try {
      for (const candidate of candidates) {
        if (projectMap.has(candidate)) {
          succeeded.push(candidate);
          continue;
        }
        if (onAddProject) {
          try {
            const info = await onAddProject(candidate);
            const resolvedPath = info?.path || candidate;
            succeeded.push(resolvedPath);
            newlyCreated.push(info ?? { path: resolvedPath, name: baseName(resolvedPath) || resolvedPath, createdAt: Date.now() });
          } catch (err) {
            failedLines.push(candidate);
            errors.push(err instanceof Error ? err.message : String(err));
          }
        } else {
          succeeded.push(candidate);
          newlyCreated.push({ path: candidate, name: baseName(candidate) || candidate, createdAt: Date.now() });
        }
      }
      if (newlyCreated.length > 0) {
        setAddedItems((prev) => {
          const existing = new Set(prev.map((item) => item.path));
          return [...prev, ...newlyCreated.filter((item) => !existing.has(item.path))];
        });
      }
      if (succeeded.length > 0) {
        setSelectedPaths((prev) => uniqueProjectPaths([...prev, ...succeeded]));
      }
      if (errors.length > 0) {
        setError(errors.length === 1 ? errors[0]! : `部分项目导入失败（${errors.length} 个）：${errors[0]}`);
      }
      return { failed: failedLines };
    } finally {
      setAdding(false);
    }
  };

  const handlePickFolders = async () => {
    if (busy) return;
    if (!canPickFolder) {
      setManualOpen(true);
      return;
    }
    setError(null);
    setPicking(true);
    try {
      const picked = await pickFolders("选择要关联的项目文件夹（可多选）");
      if (!picked || picked.length === 0) return;
      await importFolders(picked);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPicking(false);
    }
  };

  const handleManualAdd = async () => {
    const lines = manualInput
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines.length === 0 || busy) return;
    const { failed } = await importFolders(lines);
    setManualInput(failed.join("\n"));
  };

  const handleConfirm = async () => {
    if (selectedPaths.length === 0 || busy) return;
    setSaving(true);
    setError(null);
    try {
      await onConfirm(selectedPaths);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSaving(false);
    }
  };

  const primaryPath = selectedPaths[0];

  return (
    <div
      className={`oc-dialog-backdrop fixed inset-0 ${zIndexClass} flex items-center justify-center p-4`}
      role="presentation"
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}
        className="oc-dialog-surface flex max-h-[min(680px,calc(100vh-48px))] w-full max-w-[580px] flex-col overflow-hidden rounded-2xl"
      >
        <header className="flex shrink-0 items-center gap-2 px-5 pt-4 pb-2">
          <FolderGit2 size={16} className="shrink-0 text-fg-muted" />
          <h3 id={titleId} className="truncate text-sm font-semibold text-fg">
            {mode === "edit" ? `编辑关联项目${groupName ? ` · ${groupName}` : ""}` : "选择关联项目"}
          </h3>
          <span className="shrink-0 rounded-full bg-active px-2 py-0.5 text-[11px] font-medium text-fg-muted">
            已选 {selectedPaths.length} 个
          </span>
          <div className="flex-1" />
          <button
            type="button"
            aria-label="关闭"
            disabled={busy}
            className="oc-button oc-button--icon oc-button--compact"
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </header>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-3">
          {/* 已选项目汇总 */}
          <section className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium text-fg-muted">
                已关联项目（首项为主项目，其余为附加项目）
              </span>
              {selectedPaths.length > 0 && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={clearSelected}
                  className="text-[11px] text-fg-faint transition-colors hover:text-fg disabled:opacity-50"
                >
                  清空已选
                </button>
              )}
            </div>

            {selectedPaths.length === 0 ? (
              <div className="rounded-xl border border-dashed border-line-strong/70 bg-subtle/35 px-3 py-3 text-center text-xs text-fg-faint">
                暂未选择项目，请从下方复用已有项目或上传新的本地项目
              </div>
            ) : (
              <div className="max-h-[144px] space-y-1.5 overflow-y-auto pr-0.5">
                {selectedPaths.map((p, idx) => {
                  const isPrimary = idx === 0;
                  const isNewlyAdded = addedPathSet.has(p);
                  return (
                    <div
                      key={p}
                      className={`flex items-center gap-2 rounded-xl px-2.5 py-2 ${
                        isPrimary ? "bg-accent/12" : "bg-subtle/65"
                      }`}
                    >
                      <FolderOpen size={15} className={`shrink-0 ${isPrimary ? "text-accent" : "text-fg-muted"}`} />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-xs font-medium text-fg">{projectLabel(p)}</span>
                          {isPrimary && (
                            <span className="shrink-0 rounded-full bg-accent/18 px-1.5 py-0.2 text-[10px] font-medium text-accent">
                              主项目
                            </span>
                          )}
                          {isNewlyAdded && (
                            <span className="shrink-0 rounded-full bg-green-bg px-1.5 py-0.2 text-[10px] font-medium text-green">
                              新导入
                            </span>
                          )}
                        </div>
                        <div className="truncate font-code text-[10.5px] text-fg-faint" title={p}>
                          {p}
                        </div>
                      </div>
                      {!isPrimary && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => promotePrimary(p)}
                          title="设为主项目"
                          className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[11px] text-fg-muted transition-colors hover:bg-hover hover:text-fg disabled:opacity-50"
                        >
                          <Star size={11} />
                          <span>设为主项目</span>
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={busy}
                        aria-label={`移除 ${projectLabel(p)}`}
                        title="移出关联"
                        onClick={() => removeSelected(p)}
                        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-fg-faint transition-colors hover:bg-hover hover:text-fg disabled:opacity-50"
                      >
                        <X size={13} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* 上传 / 导入新项目 */}
          <section className="rounded-xl border border-dashed border-line-strong/80 bg-subtle/40 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-fg">
                  <Upload size={13} className="text-fg-muted" />
                  <span>上传 / 导入新项目</span>
                </div>
                <p className="mt-0.5 text-[11px] text-fg-faint">
                  支持一次选择多个本地文件夹，或多次追加不同目录，导入后自动勾选关联
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {canPickFolder && (
                  <button
                    type="button"
                    data-group-projects-focus={allProjects.length === 0 ? "" : undefined}
                    disabled={busy}
                    onClick={() => void handlePickFolders()}
                    className="oc-button oc-button--compact bg-active px-3 py-1.5 text-xs font-medium text-fg hover:bg-line"
                  >
                    {picking || adding ? <Loader2 size={13} className="animate-spin" /> : <FolderPlus size={13} />}
                    <span>{picking ? "选择中…" : "选择本地文件夹（可多选）"}</span>
                  </button>
                )}
                {canPickFolder && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setManualOpen((v) => !v)}
                    className="rounded-lg px-2 py-1.5 text-[11px] text-fg-muted transition-colors hover:bg-hover hover:text-fg"
                  >
                    {manualOpen ? "收起路径输入" : "粘贴路径"}
                  </button>
                )}
              </div>
            </div>

            {manualOpen && (
              <div className="mt-3 space-y-2">
                <label htmlFor={manualId} className="sr-only">输入新项目本地路径（每行一个）</label>
                <textarea
                  id={manualId}
                  data-group-projects-focus={!canPickFolder && allProjects.length === 0 ? "" : undefined}
                  rows={2}
                  disabled={busy}
                  value={manualInput}
                  onChange={(e) => {
                    setManualInput(e.target.value);
                    setError(null);
                  }}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                      e.preventDefault();
                      void handleManualAdd();
                    }
                  }}
                  placeholder={"输入本机项目绝对路径，支持每行一个批量添加\n例如：/Users/you/frontend"}
                  className="oc-field w-full resize-none rounded-lg px-2.5 py-2 font-code text-[11.5px] leading-5 text-fg"
                />
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10.5px] text-fg-faint">支持一次粘贴多行路径，按 Cmd/Ctrl + Enter 快速导入</span>
                  <button
                    type="button"
                    disabled={busy || !manualInput.trim()}
                    onClick={() => void handleManualAdd()}
                    className="oc-button oc-button--compact bg-active px-2.5 py-1 text-[11.5px] font-medium text-fg hover:bg-line disabled:opacity-50"
                  >
                    {adding ? <Loader2 size={12} className="animate-spin" /> : <Plus size={12} />}
                    <span>{adding ? "导入中…" : "添加到关联列表"}</span>
                  </button>
                </div>
              </div>
            )}
          </section>

          {/* 复用已有项目 */}
          <section className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium text-fg-muted">
                复用已有项目（共 {allProjects.length} 个，可多选）
              </span>
              {filteredProjects.length > 0 && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={selectAllVisible}
                  className="text-[11px] text-fg-faint transition-colors hover:text-fg disabled:opacity-50"
                >
                  全选当前列表
                </button>
              )}
            </div>

            {allProjects.length > 0 && (
              <label className="oc-field flex items-center gap-2 rounded-lg px-2.5 py-1.5">
                <Search size={12} className="shrink-0 text-fg-faint" />
                <input
                  data-group-projects-focus=""
                  aria-label="搜索已有项目名称或路径"
                  className="oc-field-inner flex-1 text-xs text-fg"
                  placeholder="搜索已有项目名称或目录路径…"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                {query && (
                  <button
                    type="button"
                    aria-label="清空搜索"
                    onClick={() => setQuery("")}
                    className="text-fg-faint hover:text-fg"
                  >
                    <X size={12} />
                  </button>
                )}
              </label>
            )}

            <div className="max-h-[210px] space-y-1.5 overflow-y-auto pr-0.5">
              {allProjects.length === 0 ? (
                <div className="rounded-xl bg-subtle/45 py-6 text-center text-xs text-fg-faint">
                  还没有已登记的项目，点击上方按钮即可导入本地代码目录
                </div>
              ) : filteredProjects.length === 0 ? (
                <div className="rounded-xl bg-subtle/45 py-6 text-center text-xs text-fg-faint">
                  没有匹配「{query}」的已有项目
                </div>
              ) : (
                filteredProjects.map((project) => {
                  const checked = selectedSet.has(project.path);
                  const isPrimary = primaryPath === project.path;
                  return (
                    <button
                      key={project.path}
                      type="button"
                      aria-pressed={checked}
                      disabled={busy}
                      onClick={() => toggleProject(project.path)}
                      className={`flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left transition-colors ${
                        checked
                          ? "bg-accent/12 text-fg"
                          : "bg-subtle/45 text-fg-muted hover:bg-hover hover:text-fg"
                      }`}
                    >
                      {checked ? (
                        <FolderOpen size={15} className="shrink-0 text-accent" />
                      ) : (
                        <Folder size={15} className="shrink-0 text-fg-faint" />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-xs font-medium text-fg">{project.name || baseName(project.path)}</span>
                          {isPrimary && (
                            <span className="shrink-0 rounded-full bg-accent/18 px-1.5 text-[9.5px] font-medium text-accent">
                              主项目
                            </span>
                          )}
                          {addedPathSet.has(project.path) && (
                            <span className="shrink-0 rounded-full bg-green-bg px-1.5 text-[9.5px] font-medium text-green">
                              新导入
                            </span>
                          )}
                        </div>
                        <div className="truncate font-code text-[10.5px] text-fg-faint" title={project.path}>
                          {project.path}
                        </div>
                      </div>
                      <span
                        className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                          checked ? "border-accent bg-accent text-accent-contrast" : "border-line-strong"
                        }`}
                      >
                        {checked && <Check size={10} />}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </section>

          {error && (
            <div role="alert" className="rounded-lg bg-red-bg px-3 py-2 text-xs text-red">
              {error}
            </div>
          )}
        </div>

        <footer className="flex shrink-0 items-center justify-between gap-3 px-5 pt-2 pb-4">
          <span className="min-w-0 truncate text-[11px] text-fg-faint">
            {selectedPaths.length === 0
              ? "请至少关联 1 个项目"
              : selectedPaths.length > 1
                ? `主项目：${projectLabel(primaryPath!)}，另关联 ${selectedPaths.length - 1} 个项目`
                : `主项目：${projectLabel(primaryPath!)}`}
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <button type="button" className={SECONDARY_BTN} onClick={onClose} disabled={busy}>
              取消
            </button>
            <button
              type="button"
              className={PRIMARY_BTN}
              disabled={busy || selectedPaths.length === 0}
              onClick={() => void handleConfirm()}
            >
              {saving ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
              <span>
                {mode === "edit"
                  ? saving
                    ? "保存中…"
                    : "保存关联项目"
                  : `确定关联（${selectedPaths.length}）`}
              </span>
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
