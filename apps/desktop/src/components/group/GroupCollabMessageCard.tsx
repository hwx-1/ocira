import React, { useMemo, useState } from "react";
import { ArrowRight, ChevronDown, ChevronUp, Mail, SendHorizontal, Radio } from "lucide-react";
import { relativeTime, type BotInfo, type GroupMessageView } from "../../lib/workspace-types";
import { BotAvatar } from "../BotAvatar";
import { CopyButton, Markdown } from "../thread/Markdown";

export interface GroupCollabMessageCardProps {
  message: GroupMessageView;
  fromBot?: BotInfo;
  toBot?: BotInfo;
  onInspectBot?: (botId: string) => void;
}

const COLLAPSE_CHAR_THRESHOLD = 460;
const COLLAPSE_LINE_THRESHOLD = 10;

/**
 * 群聊 Bot 间协作消息卡（同事提问 / 协作回信 / 子任务转交 / 非打扰进展）：
 * 全量走 Markdown + 语法高亮渲染，补齐头像、角色流向、复制与长文折叠，消除纯文本刷屏。
 */
export function GroupCollabMessageCard({
  message,
  fromBot,
  toBot,
  onInspectBot
}: GroupCollabMessageCardProps) {
  const collabKind = message.meta?.collabKind;
  const mailType = message.meta?.mailType;
  const mailId = typeof message.meta?.mailId === "number" ? message.meta.mailId : null;

  const badgeMeta = useMemo(() => {
    if (collabKind === "mail_reply") {
      return {
        label: "协作回信",
        chip: "bg-green-bg text-green border-green/20",
        icon: Mail,
        accent: "border-l-green/60"
      };
    }
    if (collabKind === "status") {
      return {
        label: "非打扰进展",
        chip: "bg-active text-fg-muted border-line",
        icon: Radio,
        accent: "border-l-line-strong"
      };
    }
    if (mailType === "handoff") {
      return {
        label: "子任务转交",
        chip: "bg-amber-bg text-amber border-amber-border/60",
        icon: SendHorizontal,
        accent: "border-l-amber/60"
      };
    }
    return {
      label: "同事提问",
      chip: "bg-blue/12 text-blue border-blue/25",
      icon: Mail,
      accent: "border-l-blue/60"
    };
  }, [collabKind, mailType]);

  const rawContent = message.content ?? "";
  const isLong = useMemo(() => {
    if (rawContent.length > COLLAPSE_CHAR_THRESHOLD) return true;
    return rawContent.split("\n").length > COLLAPSE_LINE_THRESHOLD;
  }, [rawContent]);
  const [expanded, setExpanded] = useState(false);

  const Icon = badgeMeta.icon;

  return (
    <article
      className={`group/collab my-1.5 w-full overflow-hidden rounded-2xl border border-line/70 border-l-[3px] ${badgeMeta.accent} bg-subtle/45 transition-colors hover:border-line-strong/80`}
    >
      <div className="flex flex-wrap items-center gap-1.5 border-b border-line/50 bg-subtle/60 px-3.5 py-2 text-[11px] text-fg-faint">
        <span className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-medium ${badgeMeta.chip}`}>
          <Icon size={10} />
          {badgeMeta.label}
        </span>

        {fromBot && (
          <button
            type="button"
            className="inline-flex min-w-0 items-center gap-1 rounded-md px-1 py-0.5 font-medium text-fg transition-colors hover:bg-hover"
            title={`查看 ${fromBot.name} 的独立工作树`}
            onClick={() => onInspectBot?.(fromBot.id)}
          >
            <BotAvatar avatar={fromBot.avatar} size="xs" />
            <span className="max-w-[200px] truncate">{fromBot.name}</span>
          </button>
        )}
        {toBot && (
          <>
            <ArrowRight size={11} className="shrink-0 text-fg-faint" />
            <button
              type="button"
              className="inline-flex min-w-0 items-center gap-1 rounded-md px-1 py-0.5 font-medium text-fg transition-colors hover:bg-hover"
              title={`查看 ${toBot.name} 的独立工作树`}
              onClick={() => onInspectBot?.(toBot.id)}
            >
              <BotAvatar avatar={toBot.avatar} size="xs" />
              <span className="max-w-[200px] truncate">{toBot.name}</span>
            </button>
          </>
        )}

        {mailId !== null && (
          <span className="rounded bg-surface/80 px-1.5 py-px font-code text-[10.5px] text-fg-muted">#{mailId}</span>
        )}

        <div className="ml-auto flex items-center gap-1.5">
          <CopyButton
            text={rawContent}
            className="h-5 px-1.5 opacity-0 transition-opacity group-hover/collab:opacity-100 focus-visible:opacity-100"
          />
          <span>{relativeTime(message.createdAt)}</span>
        </div>
      </div>

      <div className="relative px-3.5 py-2.5">
        <div className={!expanded && isLong ? "max-h-[240px] overflow-hidden" : ""}>
          <Markdown text={rawContent} className="text-[13px] leading-[1.7] text-fg" />
        </div>
        {!expanded && isLong && (
          <div
            className="pointer-events-none absolute inset-x-0 bottom-0 h-14 bg-gradient-to-t from-subtle via-subtle/80 to-transparent"
            aria-hidden
          />
        )}
      </div>

      {isLong && (
        <div className="flex items-center justify-center border-t border-line/40 bg-subtle/35 py-1">
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded-full px-3 py-0.5 text-[11px] font-medium text-fg-muted transition-colors hover:bg-hover hover:text-fg"
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            <span>{expanded ? "收起全文" : "展开全文"}</span>
          </button>
        </div>
      )}
    </article>
  );
}
