import { memo, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { GroupMessageMeta } from "@myagent/protocol-sdk";
import type { GroupChatStreamItem } from "../../hooks/useCollab";
import { formatDuration } from "../thread/activity-model";
import { useNow } from "../thread/ThreadPrimitives";

type Props = {
  live?: GroupChatStreamItem;
  meta?: GroupMessageMeta | null;
  expanded?: boolean;
};

/** A public outline and measured events, never legacy thinking text. */
export const GroupReplyProcess = memo(function GroupReplyProcess({ live, meta, expanded }: Props) {
  const [manual, setManual] = useState<boolean>();
  const saved = meta?.replyProgress;
  const summary = live?.summary || saved?.summary;
  const duration = live?.thinkingDurationMs ?? meta?.thinkingDurationMs;
  const reasoning = !!(live?.thinking || meta?.thinking || duration !== undefined);
  const waiting = !!live && (!live.firstTextAt || !!live.retry || live.compacting);
  const now = useNow(!!waiting);
  if (!live && !reasoning && !saved) return null;

  const started = live?.startedAt ?? saved?.startedAt;
  const first = live?.firstTextAt ?? saved?.firstTextAt;
  const ended = saved?.finishedAt;
  const retry = live?.retry;
  const label = live?.compacting ? "正在整理上下文"
    : retry ? `第 ${retry.attempt} 次重试${retry.retryAt > now ? ` · ${Math.ceil((retry.retryAt - now) / 1000)} 秒后` : "中"}`
    : summary ? "思路摘要"
    : waiting ? reasoning ? "正在推理" : "等待模型回复"
    : reasoning ? "推理过程" : "回复过程";
  const open = manual ?? (expanded || (!!summary && !!live));
  const elapsed = waiting && started !== undefined ? now - started
    : ended !== undefined && started !== undefined ? ended - started : duration;
  return (
    <div className="min-w-0 text-xs leading-5 text-fg-thinking-head" data-group-process="">
      <button type="button" aria-expanded={open} onClick={() => setManual(!open)}
        className="flex max-w-full items-center gap-1.5 py-1 hover:text-fg">
        <span aria-hidden className={`size-1.5 shrink-0 rounded-full bg-thinking-accent ${waiting ? "motion-safe:animate-pulse" : "opacity-50"}`} />
        <span role="status">{label}</span>
        {elapsed !== undefined && <span className="tabular-nums text-fg-faint">{formatDuration(Math.max(0, elapsed))}</span>}
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
      </button>
      {open && <div className="mb-1.5 border-l-2 border-line pl-2.5 text-fg-muted">
        {summary && <p className="m-0 break-words">{summary}</p>}
        <div className="flex flex-wrap gap-x-3 text-[11.5px] tabular-nums text-fg-faint">
          {(saved?.didCompact || live?.compacting) && <span>整理上下文</span>}
          {!!saved?.retries && <span>重试 {saved.retries} 次</span>}
          {reasoning && <span>{duration !== undefined ? `推理阶段 ${formatDuration(duration)}` :
            live?.thinkingStartedAt != null && waiting ? `推理中 ${formatDuration(Math.max(0, now - live.thinkingStartedAt))}` : "收到推理信号"}</span>}
          {first !== undefined && started !== undefined && <span>首段正文 {formatDuration(first - started)}</span>}
          {waiting && !reasoning && !summary && <span>已发送，等待模型返回内容</span>}
          {ended !== undefined && started !== undefined && <span>总耗时 {formatDuration(ended - started)}</span>}
        </div>
      </div>}
    </div>
  );
});
