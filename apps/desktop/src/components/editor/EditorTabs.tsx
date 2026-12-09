import React from "react";
import { X } from "lucide-react";

export interface EditorTab {
  path: string;
  dirty: boolean;
  /** 磁盘内容在后台被改动（Ctrl/Cmd+S 保存前需要先决定是否重载） */
  stale: boolean;
}

interface EditorTabsProps {
  tabs: EditorTab[];
  activePath: string | null;
  onSelect: (path: string) => void;
  onClose: (path: string) => void;
}

function baseName(path: string): string {
  const idx = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return idx >= 0 ? path.slice(idx + 1) : path;
}

/** VS Code / Cursor 式标签栏：未保存圆点、中键关闭、溢出横向滚动 */
export function EditorTabs({ tabs, activePath, onSelect, onClose }: EditorTabsProps) {
  if (tabs.length === 0) return null;
  return (
    <div className="editor-tabs" role="tablist">
      {tabs.map((tab) => {
        const active = tab.path === activePath;
        return (
          <div
            key={tab.path}
            role="tab"
            aria-selected={active}
            tabIndex={0}
            title={tab.path}
            className={`editor-tab${active ? " active" : ""}`}
            onClick={() => onSelect(tab.path)}
            onAuxClick={(e) => {
              if (e.button === 1) onClose(tab.path);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") onSelect(tab.path);
            }}
          >
            {tab.dirty ? <span className="tab-dot" aria-label="未保存" /> : null}
            <span className="tab-label">{baseName(tab.path)}</span>
            {tab.stale && !tab.dirty ? <span className="tab-stale" title="磁盘已被其他进程修改" /> : null}
            <button
              type="button"
              className="tab-close"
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
