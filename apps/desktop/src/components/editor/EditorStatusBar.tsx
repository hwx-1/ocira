import React from "react";

interface EditorStatusBarProps {
  language: string;
  cursor: { line: number; column: number };
  hasFile: boolean;
  modelLabel: string;
  notice: string | null;
  error: string | null;
  onManageModels?: () => void;
}

/** 编辑器底部状态栏：语言 / 光标 / 模型 / 通知与错误 */
export function EditorStatusBar({ language, cursor, hasFile, modelLabel, notice, error, onManageModels }: EditorStatusBarProps) {
  return (
    <div className="flex h-6 shrink-0 items-center gap-3 border-t border-line bg-subtle px-3 text-[11px] text-fg-faint">
      <span>{hasFile ? language : "—"}</span>
      {hasFile && (
        <span>
          行 {cursor.line}，列 {cursor.column}
        </span>
      )}
      <div className="flex-1" />
      {error ? (
        <span className="max-w-[50%] truncate text-red" title={error}>
          {error}
        </span>
      ) : (
        notice && (
          <span className="max-w-[50%] truncate text-green" title={notice}>
            {notice}
          </span>
        )
      )}
      <button
        type="button"
        className="shrink-0 rounded px-1 hover:bg-hover hover:text-fg-muted"
        onClick={onManageModels}
        title="改写所用模型（与任务输入框同一个模型池）"
      >
        {modelLabel}
      </button>
    </div>
  );
}
