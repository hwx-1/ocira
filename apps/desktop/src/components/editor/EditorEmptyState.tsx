import React from "react";
import { FileText, FolderOpen, FolderTree, Search, Sparkles } from "lucide-react";

interface EditorEmptyStateProps {
  hasRoot: boolean;
  disabled: boolean;
  aiShortcut: string;
  onPickFolder: () => void;
  onQuickOpen: () => void;
  onShowTree?: () => void;
  treeOpen?: boolean;
}

const Hint = ({ keys, label, icon }: { keys: string; label: string; icon: React.ReactNode }) => (
  <span className="flex items-center gap-1.5 text-xs text-fg-faint">
    {icon}
    <kbd className="rounded border border-line bg-subtle px-1.5 py-0.5 text-[10px] text-fg-muted">{keys}</kbd>
    {label}
  </span>
);

/** 未打开文件时的引导页（Codex 风格：居中图标 + 主操作 + 快捷键提示） */
export function EditorEmptyState({ hasRoot, disabled, aiShortcut, onPickFolder, onQuickOpen, onShowTree, treeOpen = true }: EditorEmptyStateProps) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      {hasRoot ? <FileText size={26} className="text-fg-faint" /> : <FolderOpen size={26} className="text-fg-faint" />}
      <div className="text-sm font-medium text-fg">{hasRoot ? "选择文件开始编辑" : "引入一个文件夹开始"}</div>
      <p className="max-w-md text-xs text-fg-muted">
        {hasRoot
          ? "从左侧文件树选文件，或用快速打开定位。Agent 提议的文件改动会在这里以左右对比出现，接受即写盘。"
          : "引入本机文件夹后即可浏览、编辑文件，并让 Agent 在其中改写代码。"}
      </p>
      <div className="flex items-center gap-2">
        {!hasRoot && (
          <button
            type="button"
            className="rounded-full bg-accent px-4 py-1.5 text-xs text-accent-contrast disabled:opacity-50"
            onClick={onPickFolder}
            disabled={disabled}
          >
            引入文件夹
          </button>
        )}
        {!treeOpen && onShowTree && (
          <button
            type="button"
            className="flex items-center gap-1.5 rounded-full border border-line px-4 py-1.5 text-xs text-fg hover:bg-hover"
            onClick={onShowTree}
          >
            <FolderTree size={13} />
            显示文件树
          </button>
        )}
        <button
          type="button"
          className="rounded-full border border-line px-4 py-1.5 text-xs text-fg hover:bg-hover disabled:opacity-50"
          onClick={onQuickOpen}
          disabled={disabled || !hasRoot}
        >
          快速打开
        </button>
      </div>
      <div className="mt-2 flex flex-wrap items-center justify-center gap-4">
        <Hint keys="⌘P" label="快速打开" icon={<Search size={12} />} />
        <Hint keys={aiShortcut} label="AI 改写选区" icon={<Sparkles size={12} />} />
        <Hint keys="⌘S" label="保存" icon={<FileText size={12} />} />
        <Hint keys="⌘B" label="收起文件树" icon={<FolderOpen size={12} />} />
      </div>
    </div>
  );
}
