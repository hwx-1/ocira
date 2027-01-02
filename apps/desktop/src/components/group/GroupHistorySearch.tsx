import React from "react";
import { MessageSquare, Reply } from "lucide-react";
import {
  GROUP_SEARCH_EMPTY_TEXT,
  GROUP_SEARCH_ERROR_TEXT,
  type GroupSearchHit
} from "../../lib/group-search";
import { relativeTime } from "../../lib/workspace-types";

export interface GroupHistorySearchPanelProps {
  query: string;
  hits: readonly GroupSearchHit[];
  activeIndex: number;
  error?: string | null;
  onRetry?: () => void;
  onHoverIndex: (index: number) => void;
  onSelectHit: (hit: GroupSearchHit) => void;
  onReplyHit?: (hit: Extract<GroupSearchHit, { kind: "message" }>) => void;
}

function renderHighlighted(text: string, query: string): React.ReactNode {
  const needle = query.trim();
  if (!needle) return text;
  const lower = text.toLowerCase();
  const qLower = needle.toLowerCase();
  const idx = lower.indexOf(qLower);
  if (idx < 0) return text;
  return (
    <>
      {text.slice(0, idx)}
      <mark className="rounded bg-accent/18 px-0.5 text-fg">{text.slice(idx, idx + needle.length)}</mark>
      {text.slice(idx + needle.length)}
    </>
  );
}

/** Embedded search result list inside GroupThreadSwitcher (F7 / N10 / AC-15). */
export function GroupHistorySearch({
  query,
  hits,
  activeIndex,
  error,
  onRetry,
  onHoverIndex,
  onSelectHit,
  onReplyHit
}: GroupHistorySearchPanelProps) {
  if (error) {
    return (
      <div role="alert" className="flex flex-col items-center gap-2 px-3 py-6 text-center text-xs text-fg-muted">
        <span>{GROUP_SEARCH_ERROR_TEXT}</span>
        {onRetry && (
          <button
            type="button"
            className="rounded-lg bg-subtle px-3 py-1.5 text-xs font-medium text-fg hover:bg-hover"
            onClick={onRetry}
          >
            重试
          </button>
        )}
      </div>
    );
  }

  if (hits.length === 0) {
    return (
      <p role="status" className="px-3 py-6 text-center text-xs text-fg-muted">
        {GROUP_SEARCH_EMPTY_TEXT}
      </p>
    );
  }

  return (
    <div role="listbox" aria-label="群内搜索结果" className="flex flex-col gap-0.5">
      {hits.map((hit, index) => {
        const focused = index === activeIndex;
        if (hit.kind === "thread") {
          return (
            <button
              key={`thread:${hit.threadId}`}
              type="button"
              role="option"
              aria-selected={focused}
              data-highlighted={focused ? "true" : undefined}
              className="gc-search-hit"
              onMouseEnter={() => onHoverIndex(index)}
              onClick={() => onSelectHit(hit)}
            >
              <span className="flex items-center gap-2">
                <MessageSquare size={14} className="shrink-0 text-fg-faint" aria-hidden />
                <span className="min-w-0 flex-1 truncate font-medium text-fg">
                  {renderHighlighted(hit.title, query)}
                </span>
                <span className="shrink-0 text-[11px] text-fg-faint">{relativeTime(hit.updatedAt)}</span>
              </span>
              <span className="mt-0.5 block pl-[22px] text-[11px] text-fg-faint">对话标题</span>
            </button>
          );
        }

        return (
          <div
            key={`msg:${hit.threadId}:${hit.messageId}:${index}`}
            className="gc-search-hit-row"
            data-highlighted={focused ? "true" : undefined}
            onMouseEnter={() => onHoverIndex(index)}
          >
            <button
              type="button"
              role="option"
              aria-selected={focused}
              className="gc-search-hit"
              onClick={() => onSelectHit(hit)}
            >
              <span className="flex items-center gap-1.5 text-[11px] text-fg-faint">
                <span className="max-w-[120px] truncate font-medium text-fg-muted">{hit.threadTitle}</span>
                <span aria-hidden>·</span>
                <span className="truncate">{hit.author}</span>
                <span className="ml-auto shrink-0">{relativeTime(hit.createdAt)}</span>
              </span>
              <span className="mt-1 line-clamp-2 block text-xs text-fg">
                {renderHighlighted(hit.snippet, query)}
              </span>
              {hit.fromPreview && (
                <span className="mt-0.5 block text-[10.5px] text-fg-faint">来自摘要，点击打开对话</span>
              )}
            </button>
            {onReplyHit && !hit.fromPreview && hit.messageId > 0 && (
              <button
                type="button"
                className="gc-search-reply-btn"
                aria-label="引用此消息"
                title="引用此消息"
                onClick={(e) => {
                  e.stopPropagation();
                  onReplyHit(hit);
                }}
              >
                <Reply size={13} aria-hidden />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
