import React from "react";
import { ArrowUp, Loader2, Sparkles, X } from "lucide-react";

interface AiRewritePanelProps {
  filePath: string;
  displayPath: string;
  /** 选区范围说明（未选中则说明按整文件改写） */
  scopeText: string;
  rootLabel: string;
  instruction: string;
  onInstructionChange: (value: string) => void;
  error: string | null;
  dirty: boolean;
  taskId: string | null;
  progress?: string;
  busy: boolean;
  disabled: boolean;
  canSubmit: boolean;
  shortcut: string;
  /** 模型选择器（与任务输入框同一模型池），由外层注入 */
  modelPicker: React.ReactNode;
  onSubmit: () => void;
  onClose: () => void;
  onOpenTask?: (taskId: string) => void;
}

/** AI 改写浮层（Codex composer 风格：圆角卡片、选区说明、Enter 派发、Esc 关闭） */
export function AiRewritePanel(props: AiRewritePanelProps) {
  const {
    filePath,
    displayPath,
    scopeText,
    rootLabel,
    instruction,
    onInstructionChange,
    error,
    dirty,
    taskId,
    busy,
    disabled,
    canSubmit,
    shortcut,
    modelPicker,
    onSubmit,
    onClose,
    onOpenTask
  } = props;

  return (
    <div
      className="absolute bottom-3 left-1/2 z-20 w-[min(680px,calc(100%-24px))] -translate-x-1/2 rounded-xl border border-line bg-surface shadow-lg"
      role="dialog"
      aria-label="AI 改写"
    >
      <div className="flex items-center gap-2 border-b border-line px-3 py-2 text-xs">
        <Sparkles size={13} className="text-fg" />
        <strong className="text-fg">AI 改写</strong>
        <span className="rounded bg-subtle px-1.5 py-0.5 text-[10px] text-fg-faint" title="快捷键">
          {shortcut}
        </span>
        <span className="min-w-0 flex-1 truncate font-code text-fg-faint" title={filePath}>
          {displayPath}
        </span>
        <button type="button" className="rounded p-1 text-fg-muted hover:bg-hover" title="关闭（Esc）" onClick={onClose}>
          <X size={13} />
        </button>
      </div>

      <div className="px-3 pt-2 text-[11px] text-fg-muted">
        {scopeText}
        <span className="text-fg-faint" title={rootLabel}>
          {" "}
          · {rootLabel}
        </span>
      </div>

      <textarea
        className="mx-3 mt-2 block w-[calc(100%-24px)] resize-none rounded-lg border border-line bg-surface p-2 text-xs text-fg outline-none focus:border-amber-border"
        autoFocus
        rows={3}
        value={instruction}
        placeholder="要改什么？例如：把这段 useEffect 抽成自定义 hook，并补上清理逻辑"
        onChange={(e) => onInstructionChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            onSubmit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          }
        }}
      />

      {error && (
        <p className="mx-3 mt-1 text-[11px] text-red" role="alert">
          {error}
        </p>
      )}
      {dirty && (
        <p className="mx-3 mt-1 text-[11px] text-amber">
          文件有未保存修改：Agent 读到的是磁盘版本，先 ⌘S 再派发更稳妥。
        </p>
      )}
      {taskId && (
        <p className="mx-3 mt-1 flex min-w-0 items-center gap-1.5 text-[11px] text-fg-muted" role="status">
          <span className="min-w-0 truncate" title={props.progress}>{disabled ? "引擎离线" : props.progress ?? "已派发任务"}</span>
          {onOpenTask && (
            <button type="button" className="shrink-0 text-blue hover:underline" onClick={() => onOpenTask(taskId)}>
              查看任务
            </button>
          )}
        </p>
      )}

      <div className="flex items-center gap-2 px-3 py-2">
        {modelPicker}
        <div className="flex-1" />
        <button
          type="button"
          className="flex items-center gap-1 rounded-full bg-accent px-3 py-1 text-xs text-accent-contrast disabled:opacity-50"
          onClick={onSubmit}
          disabled={!canSubmit}
          title="派发给 Agent（Enter）"
        >
          {busy ? <Loader2 size={12} className="animate-spin" /> : <ArrowUp size={13} />}
          {busy ? "派发中" : "派发"}
        </button>
      </div>
    </div>
  );
}
