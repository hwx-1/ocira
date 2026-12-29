import { FileTypeIcon } from "../../lib/file-icons";
import React, { useEffect, useRef } from "react";
import { pathLabels } from "../../lib/project-folders";
import { X } from "lucide-react";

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
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.parentElement?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activePath, tabs.length]);
  if (!tabs.length) return null;
  const labels = pathLabels(tabs.map(t => t.path));
  const selectedIndex = Math.max(0, tabs.findIndex((tab) => tab.path === activePath));
  return (
    <div
      ref={listRef}
      className="flex h-9 shrink-0 items-center gap-0.5 overflow-x-auto border-b border-line px-1"
      role="tablist"
      aria-label="已打开文件"
    >
      {tabs.map((tab, index) => {
        const active = tab.path === activePath;
        return (
          <div
            key={tab.path}
            role="presentation"
            className={`group flex max-w-[220px] shrink-0 items-center rounded-md pr-0.5 ${active ? "bg-active" : "hover:bg-hover"}`}
            onAuxClick={(e) => {
              if (e.button === 1) onClose(tab.path);
            }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={active}
              tabIndex={index === selectedIndex ? 0 : -1}
              title={tab.path}
              className={`oc-button oc-button--compact h-7 min-w-0 justify-start gap-1.5 px-2 focus-visible:outline-offset-[-2px]! ${active ? "font-semibold text-fg" : "text-fg-muted"}`}
              onClick={() => onSelect(tab.path)}
              onKeyDown={(e) => {
                const next = e.key === "ArrowLeft" ? (index - 1 + tabs.length) % tabs.length
                  : e.key === "ArrowRight" ? (index + 1) % tabs.length
                  : e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : -1;
                if (next < 0) return;
                e.preventDefault();
                onSelect(tabs[next].path);
                listRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
              }}
            >
              <FileTypeIcon name={tab.path} size={15} />
              <span className="truncate">{labels[index]}</span>
              {tab.dirty && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber" aria-label="未保存" />}
              {tab.stale && !tab.dirty && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-blue" title="磁盘已被其他进程修改" />}
            </button>
            <button
              type="button"
              className="oc-button oc-button--icon oc-button--compact h-6 min-h-6 w-6 shrink-0 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:outline-offset-[-2px]!"
              title={`关闭 ${baseName(tab.path)}`}
              aria-label={`关闭 ${baseName(tab.path)}`}
              onClick={() => onClose(tab.path)}
            >
              <X size={12} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
