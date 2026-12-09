"use client";

import { Loader2, Paperclip, Send, X } from "lucide-react";
import type { AttachmentInfo, ExpertConfig, LogicalModel } from "@myagent/protocol-sdk";
import { Button } from "@/components/ui/button";

interface TaskComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  busy: boolean;
  disabled?: boolean;
  placeholder?: string;
  submitLabel?: string;
  experts?: ExpertConfig[];
  expertId?: string;
  onExpertChange?: (value: string) => void;
  models?: LogicalModel[];
  modelId?: string;
  onModelChange?: (value: string) => void;
  isolation?: "local" | "worktree";
  onIsolationChange?: (value: "local" | "worktree") => void;
  attachments?: AttachmentInfo[];
  onAttachFiles?: (files: FileList) => void;
  onRemoveAttachment?: (id: string) => void;
  uploading?: boolean;
}

const SELECT_CLASS =
  "h-8 rounded-lg border border-input bg-background px-2 text-caption text-foreground focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-50";

/** 任务输入框：多行文本 + 专家 / 模型 / 隔离方式 + 图片附件（Enter 发送，Shift+Enter 换行） */
export function TaskComposer({
  value,
  onChange,
  onSubmit,
  busy,
  disabled,
  placeholder = "描述要交给云端专家的工程任务…",
  submitLabel = "派发任务",
  experts,
  expertId,
  onExpertChange,
  models,
  modelId,
  onModelChange,
  isolation,
  onIsolationChange,
  attachments,
  onAttachFiles,
  onRemoveAttachment,
  uploading
}: TaskComposerProps) {
  const canSubmit = !disabled && !busy && value.trim().length > 0;

  return (
    <div className="rounded-xl border border-border bg-background p-2.5 shadow-popover">
      <textarea
        value={value}
        onChange={(e) => onChange(e.target.value)}
        rows={3}
        placeholder={placeholder}
        aria-label="任务描述"
        disabled={disabled}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            if (canSubmit) onSubmit();
          }
        }}
        className="w-full resize-none bg-transparent px-1.5 py-1 text-sm leading-6 text-foreground placeholder:text-muted-foreground focus:outline-none disabled:opacity-50"
      />

      {attachments && attachments.length > 0 && (
        <div className="mb-2 flex flex-wrap gap-1.5 px-1.5">
          {attachments.map((att) => (
            <span
              key={att.id}
              className="flex items-center gap-1 rounded-full border border-border bg-surface px-2 py-0.5 text-caption text-muted-foreground"
            >
              {att.name}
              {onRemoveAttachment && (
                <button
                  type="button"
                  onClick={() => onRemoveAttachment(att.id)}
                  aria-label={`移除附件 ${att.name}`}
                  className="hover:text-foreground"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </span>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {onAttachFiles && (
          <label className="flex h-8 cursor-pointer items-center gap-1 rounded-lg border border-input px-2 text-caption text-muted-foreground hover:text-foreground">
            {uploading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Paperclip className="h-3.5 w-3.5" />}
            图片
            <input
              type="file"
              accept="image/*"
              multiple
              className="hidden"
              disabled={disabled || uploading}
              onChange={(e) => {
                if (e.target.files && e.target.files.length > 0) onAttachFiles(e.target.files);
                e.target.value = "";
              }}
            />
          </label>
        )}

        {experts && onExpertChange && (
          <select
            value={expertId ?? ""}
            onChange={(e) => onExpertChange(e.target.value)}
            aria-label="选择执行专家"
            disabled={disabled}
            className={SELECT_CLASS}
          >
            <option value="">自动路由专家</option>
            {experts.map((ex) => (
              <option key={ex.id} value={ex.id}>
                {ex.name}
              </option>
            ))}
          </select>
        )}

        {models && onModelChange && (
          <select
            value={modelId ?? ""}
            onChange={(e) => onModelChange(e.target.value)}
            aria-label="选择模型"
            disabled={disabled}
            className={SELECT_CLASS}
          >
            <option value="">自动选择模型</option>
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.displayName ?? m.id}
              </option>
            ))}
          </select>
        )}

        {isolation && onIsolationChange && (
          <select
            value={isolation}
            onChange={(e) => onIsolationChange(e.target.value === "local" ? "local" : "worktree")}
            aria-label="执行隔离方式"
            disabled={disabled}
            className={SELECT_CLASS}
          >
            <option value="worktree">隔离工作树</option>
            <option value="local">直接在项目目录执行</option>
          </select>
        )}

        <Button size="sm" onClick={onSubmit} disabled={!canSubmit} className="ml-auto gap-1.5">
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
          {busy ? "提交中…" : submitLabel}
        </Button>
      </div>
    </div>
  );
}
