import React from "react";
import { FileText, X } from "lucide-react";

export interface EditorTabItem {
  path: string;
  dirty: boolean;
  /** 磁盘内容在后台被改动（保存前需要先决定是否重载） */
  stale: boolean;
}

interface EditorTabBarProps {
  tabs: EditorTabItem[];
  activePath: string | null;
  onSelect: (path: string) => void;
  onClose: (path: string) => void;
}

const baseName = (path: string) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;

/** 标签栏（Codex 风格）：当前标签与编辑区同底色、未保存圆点、中键关闭、溢出横向滚动 */
export function EditorTabBar({ tabs, activePath, onSelect, onClose }: EditorTabBarProps) {
  if (tabs.length === 0) {
    return <div className="h-9 shrink-0 border-b border-line bg-subtle" />;
  }
  return (
    <div className="flex h-9 shrink-0 items-stretch overflow-x-auto border-b border-line bg-subtle" role="tablist">
      {tabs.map((tab) => {
        const active = tab.path === activePath;
        return (
          <div
            key={tab.path}
            role="tab"
            aria-selected={active}
            tabIndex={0}
            title={tab.path}
            className={`group flex max-w-[220px] shrink-0 cursor-pointer items-center gap-1.5 border-r border-line px-3 text-xs outline-none ${
              active ? "bg-surface text-fg" : "text-fg-muted hover:bg-hover"
            }`}
            onClick={() => onSelect(tab.path)}
            onAuxClick={(e) => {
              if (e.button === 1) onClose(tab.path);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") onSelect(tab.path);
            }}
          >
            <FileText size={12} className="shrink-0 text-fg-faint" />
            <span className="truncate">{baseName(tab.path)}</span>
            {tab.dirty && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber" aria-label="未保存" />}
            {tab.stale && !tab.dirty && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-blue" title="磁盘已被其他进程修改" />}
            <button
              type="button"
              className="ml-1 shrink-0 rounded p-0.5 text-fg-faint opacity-0 hover:bg-hover hover:text-fg group-hover:opacity-100"
              aria-label={`关闭 ${baseName(tab.path)}`}
              onClick={(e) => {
                e.stopPropagation();
                onClose(tab.path);
              }}
            >
              <X size={12} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
