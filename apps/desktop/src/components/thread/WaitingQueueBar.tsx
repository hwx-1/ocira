import { CopyButton } from "./Markdown";
import React, { useState } from "react";
import { Check, Clock, Pencil, Trash2, X, Zap } from "lucide-react";

export interface WaitingQueueItem {
  id: string;
  text: string;
  error?: string;
  imageCount?: number;
  attachmentCount?: number;
}

interface WaitingQueueBarProps {
  items: WaitingQueueItem[];
  busy?: boolean;
  onUpdate: (id: string, newText: string) => void | Promise<void>;
  onDelete: (id: string) => void | Promise<void>;
  /** 传 id 表示立即发送单条；不传 id 表示一键发送全部最新队列（同时停止未完成任务） */
  onSendNow: (id?: string) => void | Promise<void>;
  className?: string;
}

/**
 * 等待发送消息栏：
 * 上一条消息尚未处理完时，追加的消息先进入等待队列，支持：
 * - 行内编辑等待发送的消息
 * - 删除 / 撤回等待中的消息
 * - 一键发送（停止当前未完成任务，立即请求 AI 处理最新消息队列）
 */
export function WaitingQueueBar({
  items,
  busy = false,
  onUpdate,
  onDelete,
  onSendNow,
  className = ""
}: WaitingQueueBarProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [acting, setActing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (items.length === 0) return null;

  const startEdit = (item: WaitingQueueItem) => {
    setEditingId(item.id);
    setDraft(item.text);
  };

  const commitEdit = async (id: string) => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    setError(null);
    setActing(true);
    try {
      await onUpdate(id, trimmed);
      setEditingId(null);
      setDraft("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setActing(false);
    }
  };

  const runAction = async (fn: () => void | Promise<void>) => {
    setError(null);
    setActing(true);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setActing(false);
    }
  };

  const disabled = busy || acting;

  return (
    <div
      className={`mb-2 w-full overflow-hidden rounded-2xl bg-amber-bg/55 ${className}`}
    >
      {/* 头部：等待条数 + 一键发送最新队列 */}
      <div className="flex items-center gap-2 px-3.5 pt-2.5 pb-1.5">
        <Clock size={13} className="shrink-0 text-amber" />
        <span className="text-[12px] font-semibold text-fg">等待处理的消息 ({items.length})</span>
        <span className="hidden text-[11px] text-fg-faint sm:inline">当前回复完成后将自动发送（停止本轮也会立刻发送），也可随时编辑或一键抢发</span>
        <button
          type="button"
          disabled={disabled}
          onClick={() => void runAction(() => onSendNow())}
          title="停止当前未完成的任务，立即让 AI 处理最新等待消息队列"
          className="ml-auto inline-flex shrink-0 items-center gap-1 rounded-full bg-accent px-2.5 py-1 text-[11.5px] font-medium text-accent-contrast transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          <Zap size={11.5} />
          <span>一键发送</span>
        </button>
      </div>

      {error && <div role="alert" className="px-3.5 py-1 text-xs text-red">{error}</div>}
      {/* 排队消息列表 */}
      <div className="flex flex-col gap-0.5 pb-1.5">
        {items.map((item, idx) => {
          const isEditing = editingId === item.id;
          return (
            <div key={item.id} className="flex items-start gap-2 px-3.5 py-2 text-[12.5px]">
              <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-subtle text-[10px] font-medium tabular-nums text-fg-muted">
                {idx + 1}
              </span>
              {isEditing ? (
                <div className="min-w-0 flex-1">
                  <textarea
                    rows={2}
                    autoFocus
                    className="oc-field w-full resize-none rounded-lg px-2.5 py-1.5 text-[12.5px] leading-[1.55] text-fg"
                    value={draft}
                    disabled={disabled}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                        e.preventDefault();
                        void commitEdit(item.id);
                      } else if (e.key === "Escape") {
                        setEditingId(null);
                      }
                    }}
                  />
                  <div className="mt-1.5 flex items-center justify-end gap-1.5">
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => setEditingId(null)}
                      className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11.5px] text-fg-muted hover:bg-hover hover:text-fg"
                    >
                      <X size={11} /> 取消
                    </button>
                    <button
                      type="button"
                      disabled={disabled || !draft.trim()}
                      onClick={() => void commitEdit(item.id)}
                      className="inline-flex items-center gap-1 rounded-md bg-accent px-2.5 py-0.5 text-[11.5px] font-medium text-accent-contrast hover:opacity-90 disabled:opacity-50"
                    >
                      <Check size={11} /> 保存
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="min-w-0 flex-1 break-words whitespace-pre-wrap text-fg">
                    {item.text}
                    {item.error && <div role="alert" className="mt-1 text-xs text-red">{item.error}</div>}
                    {!!item.attachmentCount && <span className="text-[10px] text-fg-faint">含 {item.attachmentCount} 个附件</span>}
                    {item.imageCount ? (
                      <span className="ml-1.5 rounded bg-subtle px-1.5 py-px text-[10.5px] text-fg-muted">
                        含 {item.imageCount} 张图片
                      </span>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {item.text.trim() && <CopyButton text={item.text} label="复制" className="px-1" />}
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => startEdit(item)}
                      title="编辑等待发送的消息"
                      className="inline-flex h-6 items-center gap-0.5 rounded-md px-1.5 text-[11px] text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-40"
                    >
                      <Pencil size={11} />
                      <span>编辑</span>
                    </button>
                    {items.length > 1 && (
                      <button
                        type="button"
                        disabled={disabled}
                        onClick={() => void runAction(() => onSendNow(item.id))}
                        title="停止当前任务，优先发送这一条"
                        className="inline-flex h-6 items-center gap-0.5 rounded-md px-1.5 text-[11px] text-accent hover:bg-accent/10 disabled:opacity-40"
                      >
                        <Zap size={11} />
                        <span>立即发</span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => void runAction(() => onDelete(item.id))}
                      title="撤回此条等待消息"
                      className="flex h-6 w-6 items-center justify-center rounded-md text-fg-faint hover:bg-hover hover:text-red disabled:opacity-40"
                    >
                      <Trash2 size={11.5} />
                    </button>
                  </div>
                </>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
