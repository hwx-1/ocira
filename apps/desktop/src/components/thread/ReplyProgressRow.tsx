import React, { useId, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { progressIndex, type ReplyProgress, type RetryNotice } from "../../lib/reply-progress";
import { useStore } from "zustand";
import type { ReplyMessage } from "../../lib/chat-stream";
import type { ChatMessageView } from "../../lib/workspace-types";
import { formatDuration } from "./activity-model";
import { useNow } from "./ThreadPrimitives";

type Status = {
  startedAt?: number;
  retry?: RetryNotice;
  compacting?: boolean;
  reasoning?: boolean;
  firstTextAt?: number;
  finishedAt?: number;
  durationMs?: number;
  streaming: boolean;
  hasReply: boolean;
  retries?: number;
  didCompact?: boolean;
  cancelled?: boolean;
};

/** One status row. All times refer to observable events, not the model's compute time. */
export const ReplyProgressRow = React.memo(function ReplyProgressRow(props: Status) {
  const { streaming, hasReply, retry, compacting, reasoning, startedAt, firstTextAt, finishedAt } = props;
  const waiting = streaming && (!hasReply || !!retry || !!compacting);
  const [open, setOpen] = useState(false);
  const now = useNow(waiting && (open || !!retry), 1000);
  const detailsId = useId();
  const elapsed = startedAt === undefined ? undefined : Math.max(0, (finishedAt ?? (waiting ? now : firstTextAt ?? now)) - startedAt);
  const lines: string[] = [];
  if (props.didCompact || compacting) lines.push(compacting ? "正在整理对话上下文" : "已整理对话上下文");
  if (props.retries) lines.push(`自动重试 ${props.retries} 次`);
  if (props.durationMs !== undefined && (waiting || finishedAt !== undefined)) lines.push(`推理阶段 ${formatDuration(props.durationMs)}`);
  if (firstTextAt !== undefined && startedAt !== undefined) lines.push(`发送至首段正文 ${formatDuration(Math.max(0, firstTextAt - startedAt))}`);
  if (waiting && elapsed !== undefined && startedAt !== undefined) lines.push(`已等待 ${formatDuration(elapsed)}`);
  if (!waiting && !reasoning && !props.retries && !props.didCompact && !props.cancelled && !open) return null;
  const summary = props.cancelled ? "已停止" : finishedAt !== undefined && elapsed !== undefined
    ? `总耗时 ${formatDuration(elapsed)}`
    : props.durationMs !== undefined ? `推理阶段 ${formatDuration(props.durationMs)}` : "处理过程";
  const label = !waiting ? summary : compacting ? "整理上下文" : retry
    ? retry.retryAt > now ? `第 ${retry.attempt} 次重试 · ${Math.ceil((retry.retryAt - now) / 1000)} 秒后` : `第 ${retry.attempt} 次重试中`
    : reasoning ? "正在推理" : "等待模型回复";
  const title = <>
    <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${waiting ? "motion-safe:animate-pulse bg-thinking-accent" : "bg-thinking-accent/45"}`} />
    <span role="status" className="min-w-0 truncate">{label}</span>
  </>;
  const classes = "inline-flex w-fit max-w-full items-center gap-1.5 py-1 text-[12px] text-fg-thinking-head";
  return (
    <div className="flex min-w-0 flex-col" data-reply-progress="">
      {lines.length ? (
        <button type="button" className={`${classes} hover:text-fg`} aria-expanded={open}
          aria-controls={open ? detailsId : undefined} onClick={() => setOpen(v => !v)}>
          {title}
          {open ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
        </button>
      ) : <div className={classes}>{title}</div>}
      {open && lines.length > 0 && <div id={detailsId} className="py-1 text-xs leading-5 text-fg-muted">
        {lines.map(line => <div key={line}>{line}</div>)}
      </div>}
    </div>
  );
});

function LiveReply({ message, liveText, index, render }: {
  message: ChatMessageView;
  liveText: NonNullable<ReplyMessage["liveText"]>;
  index: number;
  render: (message: ChatMessageView, index: number) => React.ReactElement;
}) {
  const content = useStore(liveText);
  return render({ ...message, content }, index);
}

/** The keyed row stays mounted through first text, ID reconciliation and completion. */
export function ReplyList({ messages, progress, children }: {
  messages: ReplyMessage[];
  progress: ReplyProgress | null;
  children: (message: ChatMessageView, index: number) => React.ReactElement;
}) {
  const rows = messages.map((message, index) => message.id === -1 && message.liveText
    ? <LiveReply key={`draft:${index}`} message={message} liveText={message.liveText} index={index} render={children} />
    : children(message, index));
  if (progress) {
    const index = progressIndex(messages, progress);
    if (index >= 0) rows.splice(index, 0,
      <ReplyProgressRow key={`turn:${progress.requestId}`} {...progress}
        streaming={progress.finishedAt === undefined} hasReply={progress.firstTextAt !== undefined}
        reasoning={progress.reasoningAt !== undefined} />
    );
  }
  return <>{rows}</>;
}
