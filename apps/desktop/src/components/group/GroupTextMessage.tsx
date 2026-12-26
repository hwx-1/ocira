import React from "react";
import { AtSign, FileText, Reply, Terminal, Zap } from "lucide-react";
import { cleanGroupSummary } from "../../lib/group-batch";
import type { DiscussionFocus, GroupDiscussionThread } from "../../lib/group-discussion";
import type { GroupStreamStore } from "../../lib/group-stream-store";
import { parseGeneratedAssets } from "../../lib/generated-assets";
import { relativeTime, type BotInfo, type GroupMessageView } from "../../lib/workspace-types";
import { BotAvatar } from "../BotAvatar";
import { GeneratedAssetCards } from "../thread/GeneratedAssetCards";
import { Markdown } from "../thread/Markdown";
import { GroupDiscussionSplit, type GroupDiscussionSplitProps } from "./GroupDiscussionSplit";
import { GroupReplyProcess } from "./GroupReplyProcess";

/** 用户气泡最大宽度：与单聊一致，超过后换行，不再撑满整栏 */
const GROUP_USER_BUBBLE_MAX = "max-w-[85%]";
/** 气泡本体不设百分比宽度：百分比相对收窄后的外层才生效（见下方 wrapper） */
const GROUP_USER_BUBBLE = "max-w-full";

/** 高亮正文中的 @BotName / @all */
function renderMentionText(text: string): React.ReactNode {
  const parts = text.split(/(@(?:all|全体成员|全体|[^\s@，。！？,.:;!?]+))/gu);
  return parts.map((part, idx) =>
    part.startsWith("@") && part.length > 1 ? (
      <span key={idx} className="rounded bg-accent/12 px-1 py-px font-medium text-accent">
        {part}
      </span>
    ) : (
      <React.Fragment key={idx}>{part}</React.Fragment>
    )
  );
}

export interface MessageActions {
  setReplyTo: (reply: { id: number; author: string; snippet: string }) => void;
  setHandoff: (handoff: { groupId: string; initial: GroupMessageView }) => void;
  appendMention: (name: string) => void;
  dispatchFromReply: NonNullable<GroupDiscussionSplitProps["onDispatchFromReply"]>;
  inspect: (botId: string, focus: DiscussionFocus) => void;
  inspectMessage: (message: GroupMessageView) => void;
}

export const GroupTextMessage = React.memo(function GroupTextMessage({
  message: m, thread, bots: botOf, projectPath, store, actions
}: {
  message: GroupMessageView;
  thread?: GroupDiscussionThread;
  bots: Map<string, BotInfo>;
  projectPath?: string;
  store: GroupStreamStore;
  actions: React.RefObject<MessageActions>;
}) {
  if (m.sender === "user") {
    const metaReply = m.meta?.replyTo;
    const msgMode = m.meta?.mode;
    const msgSkills = Array.isArray(m.meta?.skills)
      ? (m.meta.skills as Array<{ id?: string; name?: string }>).filter((s) => typeof s?.name === "string")
      : [];
    return (
      <>
        <div className="group flex w-full flex-col items-end gap-1">
          {metaReply?.snippet && (
            <div className="max-w-[80%] rounded-lg border-l-2 border-accent/60 bg-subtle/70 px-2.5 py-1 text-[11px] text-fg-muted">
              <span className="font-medium text-fg">{metaReply.author ?? "引用"}：</span>
              <span className="line-clamp-1">{metaReply.snippet}</span>
            </div>
          )}
          {/* 回复按钮浮在气泡左侧：不占位，气泡右边缘才能与整栏对齐 */}
          <div className={`relative flex items-end ${GROUP_USER_BUBBLE_MAX}`}>
            <button
              type="button"
              className="absolute -left-7 bottom-1 rounded p-1 text-fg-faint opacity-0 transition-opacity group-hover:opacity-100 hover:bg-hover hover:text-fg"
              title="引用回复"
              onClick={() => actions.current.setReplyTo({ id: m.id, author: "我", snippet: m.content.slice(0, 120) })}
            >
              <Reply size={12} />
            </button>
            <div className={`rounded-[18px] bg-bubble px-4 py-2.5 text-[13.5px] leading-[1.7] break-words whitespace-pre-wrap ${GROUP_USER_BUBBLE}`}>
              {renderMentionText(m.content)}
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-1.5 pr-1 text-[10.5px] text-fg-faint">
            {msgSkills.map((skill, idx) => (
              <span key={`${skill.id ?? skill.name}_${idx}`} className="rounded-full bg-active px-1.5 py-px font-code text-[10px] text-fg-muted">
                /{skill.name}
              </span>
            ))}
            {msgMode && (
              <span className="rounded-full bg-subtle px-1.5 py-px text-[10px]">
                {msgMode === "chat" ? "讨论" : msgMode === "board" ? "认领" : "派活"}
              </span>
            )}
            <button type="button" className="flex size-[22px] shrink-0 items-center justify-center rounded text-fg-faint hover:bg-hover hover:text-fg opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
              title="提炼为群交接" aria-label="提炼为群交接" onClick={() => actions.current.setHandoff({ groupId: m.groupId, initial: m })}><FileText size={12} /></button>
            <span>{relativeTime(m.createdAt)}</span>
          </div>
        </div>
        {thread && (
          <GroupDiscussionSplit
            thread={thread}
            store={store}
            groupId={m.groupId}
            onInspect={(botId, focus) => actions.current.inspect(botId, focus)}
            bots={botOf}
            projectPath={projectPath}
            onReply={(author, snippet, messageId) => actions.current.setReplyTo({ id: messageId, author, snippet })}
            onAppendMention={name => actions.current.appendMention(name)}
            onDispatchFromReply={(params) => void actions.current.dispatchFromReply(params)}
          />
        )}
      </>
    );
  }

  if (m.sender === "bot") {
    const bot = m.botId ? botOf.get(m.botId) : undefined;
    const modelId = typeof m.meta?.modelId === "string" ? m.meta.modelId : "";
    const openThisBot = () => actions.current.inspectMessage(m);
    // 群聊发言里「已生成素材」清单同样渲染成可打开 / 可预览的卡片（素材落在群项目目录）
    const summary = cleanGroupSummary(m.content) || m.content;
    const { body: bodyText, assets: assetViews } = parseGeneratedAssets(summary);
    return (
      <div className="group flex w-full items-start gap-2.5">
        <button
          type="button"
          className="mt-0.5 shrink-0 rounded-lg transition-transform hover:scale-105"
          title="查看本轮群聊讨论"
          onClick={openThisBot}
        >
          <BotAvatar avatar={bot?.avatar} size="md" />
        </button>
        <div className="min-w-0 flex-1">
          <div className="mb-1.5 flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="text-xs font-semibold text-fg hover:text-accent hover:underline"
              title="查看本轮群聊讨论"
              onClick={openThisBot}
            >
              {bot?.name ?? "机器人"}
            </button>
            {modelId && (
              <span className="rounded-full bg-subtle px-1.5 py-px font-code text-[10px] text-fg-faint">
                {modelId}
              </span>
            )}
            <span className="text-[10.5px] text-fg-faint">{relativeTime(m.createdAt)}</span>
            <div className="ml-auto flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100">
              {bot && (
                <button
                  type="button"
                  className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10.5px] text-fg-faint hover:bg-hover hover:text-fg"
                  onClick={openThisBot}
                >
                  <Terminal size={11} /> 过程
                </button>
              )}
              <button
                type="button"
                className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10.5px] text-fg-faint hover:bg-hover hover:text-fg"
                onClick={() => actions.current.setReplyTo({ id: m.id, author: bot?.name ?? "机器人", snippet: m.content.slice(0, 120) })}
              >
                <Reply size={11} /> 回复
              </button>
              {bot && m.meta?.mode === "chat" && m.content.trim() && (
                <button
                  type="button"
                  className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium text-accent hover:bg-accent/10"
                  title="无需切模式或 @，直接按此方案派活开工"
                  onClick={() => void actions.current.dispatchFromReply({
                    botId: bot.id,
                    botName: bot.name,
                    messageId: m.id,
                    content: m.content
                  })}
                >
                  <Zap size={11} /> 派活
                </button>
              )}
              {bot && (
                <button
                  type="button"
                  className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10.5px] text-fg-faint hover:bg-hover hover:text-fg"
                  onClick={() => actions.current.appendMention(bot.name)}
                >
                  <AtSign size={11} /> 追问
                </button>
              )}
            </div>
          </div>
          <GroupReplyProcess meta={m.meta} />
          <div className="pt-0.5">
            <Markdown text={bodyText} className="text-[14px] leading-[1.78] text-fg" />
            {assetViews.length > 0 && (
              <div className="mt-2">
                <GeneratedAssetCards assets={assetViews} projectPath={projectPath} />
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  return null;
});
