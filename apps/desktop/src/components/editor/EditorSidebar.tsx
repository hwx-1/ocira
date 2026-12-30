import { ChoiceField } from "../Controls";
import { DropdownMenu } from "radix-ui";
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Ellipsis,
  Eye,
  EyeOff,
  FilePlus2,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Loader2,
  PanelLeftClose,
  RefreshCw,
  Search,
  X
} from "lucide-react";
import type { FsEntry } from "@myagent/protocol-sdk";
import { pathLabels } from "../../lib/project-folders";
import { canPickFolder } from "../../lib/folder-picker";
import { FileTypeIcon, GIT_TEXT_CLASS, gitStatusLabel, gitTone } from "../../lib/file-icons";

interface EditorSidebarProps {
  width: number;
  side?: "left" | "right";
  roots: string[];
  activeRoot: string;
  onSelectRoot: (path: string) => void;
  tree: Record<string, FsEntry[]>;
  expanded: Set<string>;
  loadingDir: string | null;
  activePath: string | null;
  dirtyPaths: Set<string>;
  openPaths: Set<string>;
  /** 引擎 Git 状态：返回 porcelain 两位码；普通目录为空 */
  gitStatusFor?: (path: string, isDir: boolean) => string | undefined;
  showHidden?: boolean;
  onToggleHidden?: () => void;
  disabled: boolean;
  creating: "file" | "dir" | null;
  createName: string;
  onCreateNameChange: (value: string) => void;
  onStartCreate: (kind: "file" | "dir") => void;
  onCancelCreate: () => void;
  onSubmitCreate: () => void;
  onToggleDir: (path: string) => void;
  onOpenFile: (path: string) => void;
  onRefresh: () => void;
  onQuickOpen: () => void;
  onAddRoot: (path: string) => Promise<void>;
  onPickFolder: () => Promise<void>;
  onCollapse: () => void;
}

interface Row {
  entry: FsEntry;
  depth: number;
}

const formatSize = (size: number) => (size > 1024 ? `${(size / 1024).toFixed(1)}k` : `${size}b`);

/** 编辑器左侧：引入文件夹 + 文件树（Codex 风格：紧凑行、悬浮显示次要信息、键盘可导航） */
export function EditorSidebar(props: EditorSidebarProps) {
  const {
    width,
    side = "left",
    roots,
    activeRoot,
    onSelectRoot,
    tree,
    expanded,
    loadingDir,
    activePath,
    dirtyPaths,
    openPaths,
    gitStatusFor,
    showHidden = false,
    onToggleHidden,
    disabled,
    creating,
    createName,
    onCreateNameChange,
    onStartCreate,
    onCancelCreate,
    onSubmitCreate,
    onToggleDir,
    onOpenFile,
    onRefresh,
    onQuickOpen,
    onAddRoot,
    onPickFolder,
    onCollapse
  } = props;

  const labels = useMemo(() => pathLabels(roots), [roots]);
  const [pathOpen, setPathOpen] = useState(false);
  const afterMenu = useRef<(() => void) | null>(null);
  const pathField = useRef<HTMLInputElement>(null);
  const nameField = useRef<HTMLInputElement>(null);
  const openPath = () => {
    onCancelCreate();
    setPathOpen(true);
    pathField.current?.focus();
  };
  const startCreate = (kind: "file" | "dir") => {
    setPathOpen(false);
    onStartCreate(kind);
    nameField.current?.focus();
  };
  const [rootInput, setRootInput] = useState("");
  const [filter, setFilter] = useState("");
  const [focusIndex, setFocusIndex] = useState(0);
  const listRef = useRef<HTMLDivElement | null>(null);

  /** 展开状态下的可见行；有筛选词时递归保留命中文件及其祖先目录 */
  const rows = useMemo(() => {
    const query = filter.trim().toLowerCase();
    const list: Row[] = [];
    const walk = (dir: string, depth: number): boolean => {
      let descendantMatched = false;
      for (const entry of tree[dir] ?? []) {
        const nameMatches = !query || entry.name.toLowerCase().includes(query);
        if (entry.isDir) {
          const previousLength = list.length;
          list.push({ entry, depth });
          // 筛选时递归搜索已加载目录；未加载的目录先保留目录名命中
          const matched = expanded.has(entry.path) || (Boolean(query) && Boolean(tree[entry.path]))
            ? walk(entry.path, depth + 1)
            : false;
          if (matched || nameMatches) descendantMatched = true;
          else list.splice(previousLength);
        } else if (nameMatches) {
          list.push({ entry, depth });
          descendantMatched = true;
        }
      }
      return descendantMatched;
    };
    if (activeRoot) walk(activeRoot, 0);
    return list;
  }, [tree, expanded, activeRoot, filter]);

  useEffect(() => {
    setFocusIndex((index) => Math.min(index, Math.max(rows.length - 1, 0)));
  }, [rows.length]);

  const submitPath = async () => {
    const value = rootInput.trim();
    if (!value) return;
    await onAddRoot(value);
    setRootInput("");
    setPathOpen(false);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (rows.length === 0) return;
    const row = rows[focusIndex];
    const move = (index: number) => {
      e.preventDefault();
      (listRef.current?.children[index] as HTMLElement | undefined)?.focus();
    };
    if (e.key === "ArrowDown") move(focusIndex + 1);
    else if (e.key === "ArrowUp") move(focusIndex - 1);
    else if (e.key === "Home") move(0);
    else if (e.key === "End") move(rows.length - 1);
    else if (e.key === "ArrowRight" && row?.entry.isDir) {
      e.preventDefault();
      if (!expanded.has(row.entry.path)) onToggleDir(row.entry.path);
      else if (rows[focusIndex + 1]?.depth > row.depth) move(focusIndex + 1);
    } else if (e.key === "ArrowLeft" && row) {
      e.preventDefault();
      if (row.entry.isDir && expanded.has(row.entry.path)) onToggleDir(row.entry.path);
      else {
        let parent = focusIndex - 1;
        while (parent >= 0 && rows[parent].depth >= row.depth) parent--;
        if (parent >= 0) move(parent);
      }
    }
  };

  return (
    <aside
      className={`flex h-full shrink-0 flex-col bg-sidebar ${side === "right" ? "border-l border-line" : "border-r border-line"}`}
      style={{ width }}
    >
      <div data-file-filter className="oc-field relative mx-2 mb-2 flex h-8 shrink-0 items-center gap-1 px-2">
        <Search size={12} className="shrink-0 text-fg-faint" />
        <input
          className="oc-field-inner min-w-0 flex-1 text-xs placeholder:text-fg-faint"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="筛选文件"
          aria-label="筛选当前文件树"
        />
        {filter && (
          <button type="button" className="oc-button oc-button--icon oc-button--compact h-[26px] w-[26px]" title="清除筛选" onClick={() => setFilter("")}>
            <X size={11} />
          </button>
        )}
      </div>

      <div className="flex h-9 shrink-0 items-center gap-1 px-2">
        <FolderOpen size={14} className="shrink-0 text-fg-muted" />
        <ChoiceField className="oc-field min-w-0 flex-1 truncate px-1 py-1 text-xs" value={activeRoot}
          onChange={onSelectRoot} disabled={disabled}
          options={[
            ...(roots.length === 0 ? [["", "尚未引入文件夹"] as const] : []),
            ...roots.map((root, index) => [root, labels[index]] as const)
          ]}
          title={activeRoot || "尚未引入文件夹"} />
        <button type="button" className="oc-button oc-button--icon oc-button--compact h-[26px] w-[26px]" title="快速打开文件（⌘P）" onClick={onQuickOpen}>
          <Search size={13} />
        </button>
        <DropdownMenu.Root modal={false}>
          <DropdownMenu.Trigger type="button" aria-label="文件树操作" title="文件树操作"
            className="oc-button oc-button--icon oc-button--compact h-[26px] w-[26px]">
            <Ellipsis size={15} />
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content className="oc-project-menu oc-popover" sideOffset={5} collisionPadding={10} align="end"
              onCloseAutoFocus={event => {
                const run = afterMenu.current;
                afterMenu.current = null;
                if (run) { event.preventDefault(); run(); }
              }}>
              <DropdownMenu.Item disabled={disabled || !activeRoot} onSelect={() => { afterMenu.current = () => startCreate("file"); }}>
                <FilePlus2 size={15} />新建文件
              </DropdownMenu.Item>
              <DropdownMenu.Item disabled={disabled || !activeRoot} onSelect={() => { afterMenu.current = () => startCreate("dir"); }}>
                <FolderPlus size={15} />新建文件夹
              </DropdownMenu.Item>
              {canPickFolder && <DropdownMenu.Item disabled={disabled} onSelect={() => void onPickFolder()}>
                <FolderOpen size={15} />引入文件夹…
              </DropdownMenu.Item>}
              <DropdownMenu.Item disabled={disabled} onSelect={() => { afterMenu.current = openPath; }}>
                <FolderInput size={15} />用路径引入…
              </DropdownMenu.Item>
              <DropdownMenu.Separator className="my-1 h-px bg-line" />
              {onToggleHidden && <DropdownMenu.Item onSelect={onToggleHidden}>
                {showHidden ? <Eye size={15} /> : <EyeOff size={15} />}
                {showHidden ? "隐藏点开头的文件" : "显示隐藏文件"}
              </DropdownMenu.Item>}
              <DropdownMenu.Item disabled={!activeRoot || disabled} onSelect={onRefresh}>
                <RefreshCw size={15} />刷新当前目录
              </DropdownMenu.Item>
              <DropdownMenu.Item onSelect={onCollapse}>
                <PanelLeftClose size={15} />收起文件树
              </DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      </div>

      {pathOpen && (
        <div className="flex shrink-0 items-center gap-1 px-2 pb-2">
          <input
            ref={pathField}
            autoFocus
            aria-label="文件夹绝对路径"
            className="oc-field min-w-0 flex-1 px-2 py-1 text-xs"
            placeholder="粘贴本机绝对路径，回车引入"
            value={rootInput}
            onChange={(e) => setRootInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void submitPath();
              if (e.key === "Escape") setPathOpen(false);
            }}
            disabled={disabled}
          />
          <button type="button" className="oc-button oc-button--icon oc-button--compact h-[26px] w-[26px]" title="引入该路径" onClick={() => void submitPath()} disabled={disabled || !rootInput.trim()}>
            <FolderPlus size={13} />
          </button>
          <button type="button" className="rounded p-1 text-fg-faint hover:bg-hover" title="收起路径输入" onClick={() => setPathOpen(false)}>
            <X size={12} />
          </button>
        </div>
      )}

      {creating && (
        <div className="flex shrink-0 items-center gap-1 px-2 pb-2">
          <input
            ref={nameField}
            className="oc-field min-w-0 flex-1 px-2 py-1 text-xs"
            autoFocus
            placeholder={creating === "dir" ? "文件夹名（可含子路径）" : "文件名，如 notes.md"}
            value={createName}
            onChange={(e) => onCreateNameChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") onSubmitCreate();
              if (e.key === "Escape") onCancelCreate();
            }}
          />
          <button type="button" className="oc-button oc-button--compact oc-button--primary px-2 text-xs" onClick={onSubmitCreate}>
            创建
          </button>
          <button type="button" className="oc-button oc-button--icon oc-button--compact h-[26px] w-[26px]" onClick={onCancelCreate}>
            <X size={12} />
          </button>
        </div>
      )}

      <div
        ref={listRef}
        tabIndex={rows.length ? -1 : 0}
        role="tree"
        aria-label="文件树"
        className="min-h-0 flex-1 overflow-auto pb-2 focus-visible:outline-offset-[-2px]!"
        onKeyDown={onKeyDown}
      >
        {activeRoot ? (
          rows.map(({ entry, depth }, index) => {
            const isOpen = entry.isDir && expanded.has(entry.path);
            const active = !entry.isDir && activePath === entry.path;
            const focused = index === focusIndex;
            const gitStatus = gitStatusFor?.(entry.path, entry.isDir);
            const gitToneName = gitStatus ? gitTone(gitStatus) : null;
            const gitLabel = gitStatus ? gitStatusLabel(gitStatus) : null;
            // 有筛选词时命中的祖先目录可能处于折叠态，但仍要展示其后代命中
            const showAsOpen = isOpen || Boolean(filter.trim() && tree[entry.path]);
            return (
              <button
                key={entry.path}
                type="button"
                role="treeitem"
                tabIndex={focused ? 0 : -1}
                aria-level={depth + 1}
                aria-selected={active}
                aria-expanded={entry.isDir ? showAsOpen : undefined}
                className={`group mx-1 flex h-7 w-[calc(100%_-_0.5rem)] items-center gap-1 rounded-md pr-2 text-left text-xs focus-visible:outline-offset-[-2px]! ${
                  active ? "bg-active text-fg" : "text-fg-muted hover:bg-hover focus-visible:bg-hover"
                }`}
                style={{ paddingLeft: 8 + depth * 14 }}
                onClick={() => (entry.isDir ? onToggleDir(entry.path) : onOpenFile(entry.path))}
                onFocus={() => setFocusIndex(index)}
                title={entry.path}
              >
                {entry.isDir ? (
                  showAsOpen ? (
                    <ChevronDown size={12} className="shrink-0 text-fg-faint" />
                  ) : (
                    <ChevronRight size={12} className="shrink-0 text-fg-faint" />
                  )
                ) : (
                  <span className="w-3 shrink-0" />
                )}
                <FileTypeIcon name={entry.name} isDir={entry.isDir} open={showAsOpen} />
                <span className={`min-w-0 flex-1 truncate ${gitToneName ? GIT_TEXT_CLASS[gitToneName] : ""}`}>{entry.name}</span>
                {dirtyPaths.has(entry.path) && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber" title="未保存" />}
                {gitLabel && !dirtyPaths.has(entry.path) && (
                  <span className={`w-3 shrink-0 text-center font-code text-[10px] ${gitToneName ? GIT_TEXT_CLASS[gitToneName] : ""}`} title={`Git 状态：${gitStatus}`}>
                    {gitLabel}
                  </span>
                )}
                {loadingDir === entry.path && <Loader2 size={11} className="shrink-0 animate-spin" />}
                {!entry.isDir && !openPaths.has(entry.path) && !gitLabel && (
                  <span className="shrink-0 text-[10px] text-fg-faint opacity-0 group-hover:opacity-100">{formatSize(entry.size)}</span>
                )}
              </button>
            );
          })
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center">
            <FolderOpen size={22} className="text-fg-faint" />
            <div className="text-xs text-fg-muted">引入一个本机文件夹开始编辑</div>
            <button
              type="button"
              className="rounded bg-accent px-3 py-1 text-xs text-accent-contrast disabled:opacity-50"
              onClick={() => (canPickFolder ? void onPickFolder() : openPath())}
              disabled={disabled}
            >
              引入文件夹
            </button>
            {!pathOpen && canPickFolder && (
              <button type="button" className="text-[11px] text-fg-faint hover:underline" onClick={openPath}>
                或粘贴本机绝对路径
              </button>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
