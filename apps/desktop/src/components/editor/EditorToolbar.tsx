import React from "react";
import { Code2, Columns2, ExternalLink, Eye, FolderTree, Loader2, Maximize2, PanelRightOpen, Pencil, RefreshCw, Save, ShieldAlert, Sparkles, Trash2 } from "lucide-react";
import type { PreviewKind, PreviewViewMode } from "../../lib/preview-types";

interface EditorToolbarProps {
  /** 当前文件（审阅中为 null） */
  filePath: string | null;
  /** 相对根目录的展示路径 */
  displayPath: string;
  dirty: boolean;
  stale: boolean;
  truncated: boolean;
  sizeLabel: string;
  reviewing: boolean;
  /** 右侧 Dock：隐藏低频文字按钮，保留保存 / AI 改写与展开 */
  compact?: boolean;
  treeOpen?: boolean;
  onShowTree?: () => void;
  onExpand?: () => void;
  renaming: boolean;
  renameName: string;
  deleteArmed: boolean;
  saving: boolean;
  disabled: boolean;
  binary: boolean;
  aiShortcut: string;
  canDispatchEdit: boolean;
  canOpenInSplit: boolean;
  previewKind?: PreviewKind | null;
  viewMode?: PreviewViewMode;
  onViewModeChange?: (mode: PreviewViewMode) => void;
  onOpenInPreviewPane?: () => void;
  onRenameNameChange: (value: string) => void;
  onStartRename: () => void;
  onSubmitRename: () => void;
  onCancelRename: () => void;
  onReload: () => void;
  onDelete: () => void;
  onArmDelete: () => void;
  onCancelDelete: () => void;
  onOpenInSplit: () => void;
  onOpenExternal: () => void;
  onOpenAi: () => void;
  onSave: () => void;
}

/** 编辑器工具条：面包屑 + 状态标签 + 操作（Codex 风格：主操作靠右、危险操作二次确认） */
export function EditorToolbar(props: EditorToolbarProps) {
  const {
    filePath,
    displayPath,
    dirty,
    stale,
    truncated,
    sizeLabel,
    reviewing,
    compact = false,
    treeOpen = true,
    onShowTree,
    onExpand,
    renaming,
    renameName,
    deleteArmed,
    saving,
    disabled,
    binary,
    aiShortcut,
    canDispatchEdit,
    canOpenInSplit,
    previewKind,
    viewMode = "code",
    onViewModeChange,
    onOpenInPreviewPane,
    onRenameNameChange,
    onStartRename,
    onSubmitRename,
    onCancelRename,
    onReload,
    onDelete,
    onArmDelete,
    onCancelDelete,
    onOpenInSplit,
    onOpenExternal,
    onOpenAi,
    onSave
  } = props;

  if (reviewing) {
    return (
      <div className="flex h-9 shrink-0 items-center gap-2 px-3 text-xs text-fg">
        <ShieldAlert size={14} className="text-amber" />
        <span>引擎提议改动 · 审阅中</span>
      </div>
    );
  }

  if (!filePath) {
    return (
      <div className="flex h-9 shrink-0 items-center px-3 text-xs text-fg-faint">未打开文件</div>
    );
  }

  return (
    <div className="flex h-9 shrink-0 items-center gap-2 px-3 text-xs">
      <span className="min-w-0 max-w-[42%] truncate font-code text-fg-muted" title={filePath}>
        {displayPath}
      </span>
      {dirty && <span className="shrink-0 rounded bg-amber-bg px-1.5 py-0.5 text-[11px] text-amber">未保存</span>}
      {stale && <span className="shrink-0 rounded bg-amber-bg px-1.5 py-0.5 text-[11px] text-amber">磁盘已变更</span>}
      {truncated && <span className="shrink-0 rounded bg-amber-bg px-1.5 py-0.5 text-[11px] text-amber">超限已截断 · 只读</span>}
      {!compact && <span className="shrink-0 text-[11px] text-fg-faint">{sizeLabel}</span>}
      <div className="flex-1" />

      {compact && !treeOpen && onShowTree && (
        <button type="button" className="oc-button oc-button--icon oc-button--compact h-[26px] w-[26px]" title="显示文件树（⌘B）" onClick={onShowTree}>
          <FolderTree size={13} />
        </button>
      )}
      {compact && onExpand && (
        <button type="button" className="oc-button oc-button--icon oc-button--compact h-[26px] w-[26px]" title="展开为完整工作区" onClick={onExpand}>
          <Maximize2 size={13} />
        </button>
      )}

      {renaming ? (
        <>
          <input
            className="oc-field w-44 min-w-0 px-2 py-1 text-xs"
            autoFocus
            value={renameName}
            onChange={(e) => onRenameNameChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") onSubmitRename();
              if (e.key === "Escape") onCancelRename();
            }}
          />
          <button type="button" className="oc-button oc-button--compact oc-button--primary px-2" onClick={onSubmitRename}>
            确定
          </button>
          <button type="button" className="oc-button oc-button--compact px-2" onClick={onCancelRename}>
            取消
          </button>
        </>
      ) : (
        <>
          {previewKind && onViewModeChange && (
            <div role="tablist" aria-label="文件视图模式" className="inline-flex shrink-0 items-center rounded-lg bg-subtle p-0.5">
              {(
                [
                  { id: "code", label: "源码", Icon: Code2 },
                  { id: "split", label: "分屏", Icon: Columns2 },
                  { id: "preview", label: "预览", Icon: Eye }
                ] as const
              ).map(({ id, label, Icon }) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={viewMode === id}
                  title={`${label}视图`}
                  onClick={() => onViewModeChange(id)}
                  className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] transition-colors ${
                    viewMode === id ? "bg-surface font-medium text-fg shadow-xs" : "text-fg-muted hover:text-fg"
                  }`}
                >
                  <Icon size={12} />
                  {(!compact || viewMode === id) && <span>{label}</span>}
                </button>
              ))}
            </div>
          )}
          {previewKind && onOpenInPreviewPane && (
            <button
              type="button"
              className="oc-button oc-button--icon oc-button--compact h-[26px] w-[26px]"
              title="发送到右侧「预览」画布"
              onClick={onOpenInPreviewPane}
            >
              <PanelRightOpen size={13} />
            </button>
          )}
          <button type="button" className="oc-button oc-button--icon oc-button--compact h-[26px] w-[26px]" title="从磁盘重载（丢弃本地修改）" onClick={onReload} disabled={disabled}>
            <RefreshCw size={13} />
          </button>
          <button type="button" className="oc-button oc-button--icon oc-button--compact h-[26px] w-[26px]" title="重命名" onClick={onStartRename} disabled={disabled}>
            <Pencil size={13} />
          </button>
          {deleteArmed ? (
            <>
              <button type="button" className="oc-button oc-button--compact oc-button--danger px-2" onClick={onDelete} disabled={disabled}>
                确认删除
              </button>
              <button type="button" className="oc-button oc-button--compact px-2" onClick={onCancelDelete}>
                取消
              </button>
            </>
          ) : (
            <button type="button" className="oc-button oc-button--icon oc-button--compact h-[26px] w-[26px]" title="删除（二次确认）" onClick={onArmDelete} disabled={disabled}>
              <Trash2 size={13} />
            </button>
          )}
          {!compact && canOpenInSplit && (
            <button
              type="button"
              className="oc-button oc-button--compact gap-1 px-2"
              onClick={onOpenInSplit}
              disabled={disabled || binary}
              title="把当前文件送到「工作区」的分屏里，和终端并排看"
            >
              <Columns2 size={12} />
              在分屏中打开
            </button>
          )}
          {!compact && <button
            type="button"
            className="oc-button oc-button--compact gap-1 px-2"
            onClick={onOpenExternal}
            disabled={disabled}
            title="用设置页「文件默认打开方式」配置的外部应用（留空 = 系统默认程序）打开"
          >
            <ExternalLink size={12} />
            外部打开
          </button>}
          <button
            type="button"
            className="oc-button oc-button--compact gap-1 px-2"
            onClick={onOpenAi}
            disabled={disabled || !canDispatchEdit || binary}
            title={`用模型池里的模型改写当前文件（${aiShortcut}）；派发给 Agent，改动以审批 diff 呈现`}
          >
            <Sparkles size={12} />
            {!compact && "AI 改写"}
          </button>
          <button
            type="button"
            className="oc-button oc-button--compact oc-button--primary gap-1 px-3"
            onClick={onSave}
            disabled={disabled || !dirty || binary || truncated || saving}
          >
            {saving ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />}
            保存
          </button>
        </>
      )}
    </div>
  );
}
