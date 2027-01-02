import { useConfirmAction } from "../ConfirmAction";
import { useGroupModelName } from "./GroupModelNames";
import React from "react";
import { AtSign, FileText, Reply, Terminal, Zap } from "lucide-react";
import { groupMessageImageCount, normalizeGroupMessageMedia } from "@myagent/protocol-sdk";
import { groupAnswer, groupReviewSummary } from "../../lib/group-presentation";
import { groupMessageReplySnippet, toGroupMessageMediaSource } from "../../lib/group-image-queue";
import type { DiscussionFocus, GroupDiscussionThread } from "../../lib/group-discussion";
import type { GroupStreamStore } from "../../lib/group-stream-store";
import { relativeTime, type BotInfo, type GroupMessageView } from "../../lib/workspace-types";
import { BotAvatar } from "../BotAvatar";
import { GeneratedAssetCards } from "../thread/GeneratedAssetCards";
import { MessageControls } from "../thread/MessageControls";
import { CopyButton, Markdown } from "../thread/Markdown";
import { GroupDiscussionSplit, type GroupDiscussionSplitProps } from "./GroupDiscussionSplit";
import { GroupMessageImages } from "./GroupMessageImages";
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
  change: (message: GroupMessageView, content?: string) => Promise<void>;
  setReplyTo: (reply: { id: number; author: string; snippet: string }) => void;
  setHandoff: (handoff: { groupId: string; initial: GroupMessageView }) => void;
  appendMention: (name: string) => void;
  dispatchFromReply: NonNullable<GroupDiscussionSplitProps["onDispatchFromReply"]>;
  inspect: (botId: string, focus: DiscussionFocus) => void;
  inspectMessage: (message: GroupMessageView) => void;
}

export const GroupTextMessage = React.memo(function GroupTextMessage({
  message: m, thread, replying, bots: botOf, projectPath, store, actions, continued
}: {
  message: GroupMessageView;
  continued?: boolean;
  thread?: GroupDiscussionThread;
  replying: boolean;
  bots: Map<string, BotInfo>;
  projectPath?: string;
  store: GroupStreamStore;
  actions: React.RefObject<MessageActions>;
}) {
  const confirmAction = useConfirmAction(JSON.stringify([m.id, m.meta?.revision, replying]));
  const modelName = useGroupModelName();
  if (m.sender === "user") {
    if (m.meta?.editState === "recalled") return <div role="status" className="py-1 text-center text-xs text-fg-muted">你撤回了一条消息</div>;
    const mutable = m.meta?.editState === "discussion" && !!m.meta.revision && !replying;
    const metaReply = m.meta?.replyTo;
    const msgMode = m.meta?.mode;
    const modeLabel = m.meta?.discussionOnly ? "分享 · 仅讨论"
      : m.meta?.autoSwitchedMode === "task" ? "自动派活"
      : m.meta?.autoSwitchedMode === "chat" ? "自动讨论"
      : m.meta?.intent === "direct" && msgMode === "chat" ? "执行指令"
      : msgMode === "board" ? "认领" : msgMode === "task" ? "派活" : null;
    const msgSkills = Array.isArray(m.meta?.skills)
      ? (m.meta.skills as Array<{ id?: string; name?: string }>).filter((s) => typeof s?.name === "string")
      : [];
    const media = normalizeGroupMessageMedia(toGroupMessageMediaSource(m));
    const hasImages = media.attachments.length > 0 || media.images.length > 0;
    const hasText = m.content.trim().length > 0;
    const replySnippet = groupMessageReplySnippet(m);
    const recallHandler = mutable ? async () => await confirmAction({ title: "撤回这条讨论及其直接回复？",
      description: "其他讨论和已执行的操作会保留。", confirmLabel: "撤回", tone: "danger" })
      ? actions.current.change(m) : false : undefined;
    return (
      <>
        <div id={`group-message-${m.id}`} data-message-id={m.id} className="gc-user-message group flex w-full flex-col items-end gap-1">
          {metaReply?.snippet && (
            <div className="max-w-[80%] rounded-xl bg-subtle/60 px-3 py-1 text-[11px] text-fg-muted">
              <span className="font-medium text-fg">{metaReply.author ?? "引用"}：</span>
              <span className="line-clamp-1">{metaReply.snippet}</span>
            </div>
          )}
          {hasImages && hasText && <GroupMessageImages message={m} align="end" />}
          <MessageControls text={m.content} version={JSON.stringify([m.groupId, m.id, m.meta?.revision])}
            hint="原消息的直接回复将移除。只保存修改，不会派发任务" saveLabel="保存修改"
            blocked={replying ? "等待回复结束" : m.meta?.editState === "protected" ? "执行记录，请引用补充" :
              m.meta?.editState === "readonly" ? "请在原账号操作" : !m.meta?.revision ? "旧记录，请引用更正" : undefined}
            onEdit={mutable && hasText ? value => actions.current.change(m, value) : undefined}
            onRecall={recallHandler}>

          {hasText ? (
            <div className={`relative flex items-end ${GROUP_USER_BUBBLE_MAX}`}>
              <button
                type="button"
                className="absolute -left-7 bottom-1 rounded p-1 text-fg-faint opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 hover:bg-hover hover:text-fg"
                title="引用回复"
                onClick={() => actions.current.setReplyTo({ id: m.id, author: "我", snippet: replySnippet })}
              >
                <Reply size={12} />
              </button>
              <div className={`gc-bubble rounded-[18px] bg-bubble px-4 py-2.5 text-[13.5px] leading-[1.7] break-words whitespace-pre-wrap ${GROUP_USER_BUBBLE}`}>
                {renderMentionText(m.content)}
              </div>
            </div>
          ) : hasImages ? (
            <div className="relative flex items-end justify-end max-w-full">
              <button
                type="button"
                className="mr-1 mb-1 rounded p-1 text-fg-faint opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 hover:bg-hover hover:text-fg"
                title="引用回复"
                onClick={() => actions.current.setReplyTo({ id: m.id, author: "我", snippet: replySnippet })}
              >
                <Reply size={12} />
              </button>
              <GroupMessageImages message={m} align="end" />
            </div>
          ) : (
            <div className={`relative flex items-end ${GROUP_USER_BUBBLE_MAX}`}>
              <div className={`gc-bubble rounded-[18px] bg-bubble px-4 py-2.5 text-[13.5px] leading-[1.7] break-words whitespace-pre-wrap ${GROUP_USER_BUBBLE}`}>
                {renderMentionText(m.content)}
              </div>
            </div>
          )}
          </MessageControls>
          <div className="flex flex-wrap items-center justify-end gap-1.5 pr-1 text-[10.5px] text-fg-faint">
            {m.meta?.editedAt && <span>已编辑</span>}
            {msgSkills.map((skill, idx) => (
              <span key={`${skill.id ?? skill.name}_${idx}`} className="rounded-full bg-active px-1.5 py-px font-code text-[10px] text-fg-muted">
                /{skill.name}
              </span>
            ))}
            {modeLabel && <span className="rounded-full bg-subtle px-1.5 py-px text-[10px]">{modeLabel}</span>}
            <button type="button" className="flex size-[22px] shrink-0 items-center justify-center rounded text-fg-faint hover:bg-hover hover:text-fg opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
              title="提炼为群交接" aria-label="提炼为群交接" onClick={() => actions.current.setHandoff({ groupId: m.groupId, initial: m })}><FileText size={12} /></button>
            <span>{relativeTime(m.createdAt)}</span>
          </div>
        </div>
        {thread && (
          <GroupDiscussionSplit
            thread={thread}
            store={store}
            groupId={m.threadId ?? m.groupId}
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
    const answer = groupAnswer(m.content, m.meta?.reviewVerdict);
    const { body: bodyText, assets: assetViews } = answer;
    const review = groupReviewSummary(answer);
    return (
      <div id={`group-message-${m.id}`} data-message-id={m.id} className="gc-bot-message group flex w-full items-start gap-3">
        <button
          type="button"
          className={continued ? "invisible shrink-0" : "mt-0.5 shrink-0 rounded-lg transition-transform hover:scale-105"}
          title="查看本轮群聊讨论"
          onClick={openThisBot}
        >
          <BotAvatar avatar={bot?.avatar} size="lg" />
        </button>
        <div className="min-w-0 flex-1">
          <div className="mb-1.5 flex flex-wrap items-center gap-2">
            <button
              type="button"
              className={continued ? "sr-only focus:not-sr-only" : "text-xs font-semibold text-fg hover:text-accent hover:underline"}
              title="查看本轮群聊讨论"
              onClick={openThisBot}
            >
              {bot?.name ?? "机器人"}
            </button>
            {modelId && (
              <span className="rounded-full bg-subtle px-1.5 py-px font-code text-[10px] text-fg-faint">
                {modelName(modelId)}
              </span>
            )}
            <span className="text-[10.5px] text-fg-faint">{relativeTime(m.createdAt)}</span>
            <div className="ml-auto flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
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
                onClick={() => actions.current.setReplyTo({ id: m.id, author: bot?.name ?? "机器人", snippet: (review?.summary ?? bodyText).slice(0, 120) })}
              >
                <Reply size={11} /> 回复
              </button>
              {bot && !answer.verdict && m.meta?.mode === "chat" && m.content.trim() && (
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
          {groupMessageImageCount(toGroupMessageMediaSource(m)) > 0 && (
            <div className="mb-2 pt-0.5">
              <GroupMessageImages message={m} align="start" />
            </div>
          )}
          <div className="pt-0.5">
            <Markdown text={review?.summary ?? bodyText} className="text-[14px] leading-[1.78] text-fg" />
            {review && (
              <details className="mt-2 text-xs text-fg-muted">
                <summary className="w-fit cursor-pointer py-1 hover:text-fg">查看验收明细</summary>
                <Markdown text={review.details} className="text-[13px] leading-[1.7] text-fg" />
              </details>
            )}
            {bodyText.trim() && <CopyButton text={bodyText} label="复制" className="mt-1 px-1 py-1" />}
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
