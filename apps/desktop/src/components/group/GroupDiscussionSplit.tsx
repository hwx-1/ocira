import { useGroupModelName } from "./GroupModelNames";
import { useEffect, useRef, useState } from "react";
import { AtSign, ChevronUp, CircleX, Loader2, Maximize2, MessageSquare, Reply, Zap } from "lucide-react";
import { relativeTime, type BotInfo } from "../../lib/workspace-types";
import {
  discussionPreview,
  type DiscussionFocus,
  type GroupDiscussionParticipant,
  type GroupDiscussionThread
} from "../../lib/group-discussion";
import { resolvePaneColumns } from "../../lib/group-batch";
import { groupAnswer } from "../../lib/group-presentation";
import { useElementWidth } from "../../hooks/useElementWidth";
import { CopyButton, Markdown } from "../thread/Markdown";
import { GeneratedAssetCards, GeneratedAssetChip } from "../thread/GeneratedAssetCards";
import { GroupReplyProcess } from "./GroupReplyProcess";
import { hideDispatchBlocks } from "../../lib/group-dispatch";
import { useGroupReply, type GroupStreamStore } from "../../lib/group-stream-store";
import { useGroupScroll } from "../../hooks/useGroupScroll";
import { BotAvatar } from "../BotAvatar";
import { GroupReplyTile } from "./GroupReplyTile";

export interface GroupDiscussionSplitProps {
  groupId: string;
  store: GroupStreamStore;
  onInspect: (botId: string, focus: DiscussionFocus) => void;
  thread: GroupDiscussionThread;
  bots: Map<string, BotInfo>;
  /** 群项目目录：讨论回复里落盘的素材按它解析成可打开 / 可预览的卡片 */
  projectPath?: string;
  onReply: (author: string, snippet: string, messageId: number) => void;
  onAppendMention: (botName: string) => void;
  onDispatchFromReply?: (params: { botId: string; botName: string; messageId?: number; content: string }) => void;
}

const CHIP = "inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-px text-[10px] font-medium whitespace-nowrap";

function DiscussionChip({ status }: { status: GroupDiscussionParticipant["status"] }) {
  if (status === "failed") {
    return (
      <span className={`${CHIP} bg-red-bg text-red`}>
        <CircleX size={9} />
        失败
      </span>
    );
  }
  const streaming = status === "streaming";
  return (
    <span className={`${CHIP} ${streaming ? "bg-blue/10 text-blue" : "bg-green-bg text-green"}`}>
      {streaming && <Loader2 size={9} className="animate-spin" />}
      {streaming ? "生成中" : "已回复"}
    </span>
  );
}

/**
 * 群聊并发讨论分屏：一轮 @多位 Bot 的讨论按 Bot 分栏并排展示，
 * 运行中默认展开实时看各自生成；全部回复后自动收起为结果速览，点卡片可展开读全文。
 */
export function GroupDiscussionSplit({ thread, groupId, store, onInspect, bots, projectPath, onReply, onAppendMention, onDispatchFromReply }: GroupDiscussionSplitProps) {
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const [focusedBotId, setFocusedBotId] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const paneRefs = useRef(new Map<string, HTMLElement>());
  const width = useElementWidth(panelRef);

  const total = thread.participants.length;
  // 这一轮讨论里落盘的素材总数：收起态也能一眼看到「有素材」
  const assetCount = thread.participants.reduce(
    (sum, participant) => sum + (participant.streamId ? 0 : groupAnswer(participant.content).assets.length),
    0
  );
  const streamingCount = thread.participants.filter((p) => p.status === "streaming").length;
  const doneCount = thread.participants.filter((p) => p.status === "completed").length;
  const failedCount = thread.participants.filter((p) => p.status === "failed").length;
  const open = manualOpen ?? thread.live;
  const columns = resolvePaneColumns(total, width);
  const percent = total > 0 ? Math.round(((doneCount + failedCount) / total) * 100) : 0;
  const panelId = `group-discussion-panel-${thread.userMessageId}`;

  useEffect(() => {
    if (!open || !focusedBotId) return;
    paneRefs.current.get(focusedBotId)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    const timer = window.setTimeout(() => setFocusedBotId(null), 2200);
    return () => window.clearTimeout(timer);
  }, [open, focusedBotId]);

  return (
    <section
      className="my-2 w-full rounded-2xl border border-line/65 bg-subtle/25 p-2.5 sm:p-3"
      aria-label={`多 Bot 并发讨论：${thread.prompt}`}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-0.5">
        <span className="inline-flex shrink-0 items-center gap-1 text-[11.5px] font-semibold text-fg">
          <MessageSquare size={12} className="text-accent" />
          并发讨论
        </span>
        <span className="shrink-0 text-[11px] text-fg-faint">{total} 位 Bot</span>
        {streamingCount > 0 && (
          <span className={`${CHIP} bg-blue/10 text-blue`}>
            <Loader2 size={9} className="animate-spin" />
            {streamingCount} 生成中
          </span>
        )}
        {doneCount > 0 && (
          <span className={`${CHIP} bg-green-bg text-green`}>
            <span className="h-1.5 w-1.5 rounded-full bg-green" />
            {doneCount} 已回复
          </span>
        )}
        {failedCount > 0 && (
          <span className={`${CHIP} bg-red-bg text-red`}>
            <span className="h-1.5 w-1.5 rounded-full bg-red" />
            {failedCount} 失败
          </span>
        )}
        {thread.live && <span className="shrink-0 text-[10.5px] tabular-nums text-fg-faint">{percent}%</span>}
        <GeneratedAssetChip count={assetCount} />

        <span className="ml-auto shrink-0 text-[10.5px] text-fg-faint">{relativeTime(thread.createdAt)}</span>
        <button
          type="button"
          className="inline-flex shrink-0 items-center gap-1 rounded-full bg-surface px-2 py-0.5 text-[11px] font-medium text-fg-muted ring-1 ring-line transition-colors hover:text-fg hover:ring-line-strong"
          aria-expanded={open}
          aria-controls={panelId}
          title={open ? "收起为回复速览" : "展开每位 Bot 的完整回复"}
          onClick={() => {
            setManualOpen(!open);
            setFocusedBotId(null);
          }}
        >
          {open ? <ChevronUp size={11} /> : <Maximize2 size={11} />}
          {open ? "收起分屏" : "展开分屏"}
        </button>
      </div>

      <div
        className="mt-2 mb-2.5 h-[3px] w-full overflow-hidden rounded-full bg-active"
        role="progressbar"
        aria-label="讨论回复进度"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
      >
        <div className="flex h-full w-full">
          {doneCount > 0 && <div className="h-full bg-green transition-all duration-300" style={{ width: `${(doneCount / total) * 100}%` }} />}
          {failedCount > 0 && <div className="h-full bg-red transition-all duration-300" style={{ width: `${(failedCount / total) * 100}%` }} />}
          {streamingCount > 0 && (
            <div
              className="h-full animate-pulse bg-blue/20 transition-all duration-300"
              style={{ width: `${(streamingCount / total) * 100}%` }}
            />
          )}
        </div>
      </div>

      <div ref={panelRef} id={panelId}
        onWheelCapture={event => {
          if (thread.live && open && event.deltaY < 0 && manualOpen === null) setManualOpen(true);
        }}>
        {open ? (
          <div
            className="grid items-stretch gap-2.5"
            style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
          >
            {thread.participants.map((participant) => (
              <DiscussionPane
                key={participant.botId}
                participant={participant}
                groupId={groupId} store={store}
                bot={bots.get(participant.botId)}
                projectPath={projectPath}
                onInspect={() => onInspect(participant.botId, {
                  replyToId: thread.userMessageId, streamId: participant.streamId, messageId: participant.messageId
                })}
                focused={focusedBotId === participant.botId}
                onRegister={(el) => {
                  if (el) paneRefs.current.set(participant.botId, el);
                  else paneRefs.current.delete(participant.botId);
                }}
                onReply={onReply}
                onAppendMention={onAppendMention}
                onDispatchFromReply={onDispatchFromReply}
              />
            ))}
          </div>
        ) : (
          <div className={`grid gap-2 ${total === 1 ? "grid-cols-1" : "grid-cols-1 sm:grid-cols-2"}`}>
            {thread.participants.map((participant) => (
              <DiscussionTile
                key={participant.botId}
                participant={participant}
                groupId={groupId} store={store}
                bot={bots.get(participant.botId)}
                onExpand={() => {
                  setManualOpen(true);
                  setFocusedBotId(participant.botId);
                }}
              />
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

function DiscussionTile({
  groupId, store, participant,
  bot,
  onExpand
}: {
  participant: GroupDiscussionParticipant;
  groupId: string;
  store: GroupStreamStore;
  bot?: BotInfo;
  onExpand: () => void;
}) {
  const name = bot?.name ?? participant.botName;
  const live = useGroupReply(store, groupId, participant.streamId);
  const answer = live || participant.status === "streaming" ? undefined : groupAnswer(participant.content);
  const assetCount = answer?.assets.length ?? 0;
  return (
    <GroupReplyTile
      body={answer?.body ?? ""}
      onExpand={onExpand}
      title={`展开查看「${name}」的完整回复`}
      label={`展开查看 ${name} 的讨论回复`}
      tone={participant.status === "failed" ? "bg-red-bg/30 ring-red/15 hover:bg-red-bg/45"
        : "bg-surface/70 ring-line/50 hover:bg-surface hover:ring-line-strong"}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <BotAvatar avatar={bot?.avatar} size="sm" />
        <span className="min-w-0 flex-1 truncate text-[12px] font-semibold text-fg" title={name}>
          {name}
        </span>
        <DiscussionChip status={participant.status} />
        <Maximize2 size={10} className="shrink-0 text-fg-faint opacity-0 transition-opacity group-hover/tile:opacity-100" />
      </span>
      <span className="line-clamp-2 min-w-0 text-[11.5px] leading-[1.55] text-fg-muted">
        {live ? discussionPreview({ ...participant, ...live, content: hideDispatchBlocks(live.content.slice(0, 600)) }) : discussionPreview(participant)}
      </span>
      {assetCount > 0 && (
        <span className="flex min-w-0 items-center gap-1 pt-0.5">
          <GeneratedAssetChip count={assetCount} />
          <span className="shrink-0 text-[10px] text-fg-faint">展开可预览 / 打开</span>
        </span>
      )}
    </GroupReplyTile>
  );
}

function DiscussionPane({
  groupId, store, onInspect, participant,
  bot,
  projectPath,
  focused,
  onRegister,
  onReply,
  onAppendMention,
  onDispatchFromReply
}: {
  participant: GroupDiscussionParticipant;
  groupId: string;
  store: GroupStreamStore;
  bot?: BotInfo;
  projectPath?: string;
  focused: boolean;
  onRegister: (el: HTMLElement | null) => void;
  onInspect: () => void;
  onReply: (author: string, snippet: string, messageId: number) => void;
  onAppendMention: (botName: string) => void;
  onDispatchFromReply?: (params: { botId: string; botName: string; messageId?: number; content: string }) => void;
}) {
  const name = bot?.name ?? participant.botName;
  const streaming = participant.status === "streaming";
  const live = useGroupReply(store, groupId, participant.streamId);
  const shown = live ? hideDispatchBlocks(live.content) : participant.content;
  const modelName = useGroupModelName();
  const modelId = live?.modelId ?? participant.modelId;
  const { ref, bodyRef } = useGroupScroll(streaming);
  // 回复收尾后把「已生成素材」清单从正文里摘出来，渲染成可打开 / 可预览的卡片（生成中不替换，避免抖动）
  const { body: paneText, assets: paneAssets } = streaming
    ? { body: shown, assets: [] }
    : groupAnswer(shown);

  return (
    <article
      ref={onRegister}
      aria-label={`${name} 的讨论回复`}
      className={`flex min-w-0 flex-col overflow-hidden rounded-xl bg-surface transition-colors ${
        focused ? "ring-2 ring-accent" : "ring-1 ring-line/60"
      }`}
    >
      <header className="flex min-w-0 items-center gap-1.5 px-2.5 pt-2 pb-1">
        <BotAvatar avatar={bot?.avatar} size="sm" title={name} />
        <span className="min-w-0 flex-1 truncate text-[12px] font-semibold text-fg" title={name}>
          {name}
        </span>
        {!streaming && <DiscussionChip status={participant.status} />}
      </header>

      {modelId && (
        <div className="min-w-0 px-2.5 pb-1">
          <span className="inline-block max-w-full truncate rounded-full bg-subtle px-1.5 py-px font-code text-[10px] text-fg-faint">
            {modelName(modelId)}
          </span>
        </div>
      )}

      <div ref={ref} className="min-h-[120px] max-h-[360px] flex-1 overflow-y-auto px-2.5 pb-2">
        <div ref={bodyRef}>
          <GroupReplyProcess live={live} meta={participant.meta} />
          {participant.status === "failed" ? (
            <>
              <div className="flex items-start gap-1.5 rounded-lg bg-red-bg/60 px-2.5 py-2 text-[11.5px] leading-[1.6] text-red">
                <CircleX size={13} className="mt-0.5 shrink-0" />
                <span className="min-w-0 break-words">{participant.error || "回复失败"}</span>
              </div>
              {shown && (
                <div className="mt-1.5 flex flex-col gap-2">
                  {paneText.trim() && (
                    <div className="rounded-lg bg-subtle/40 px-2.5 py-2">
                      <Markdown text={paneText} className="text-[12.5px] leading-[1.7] text-fg" />
                    </div>
                  )}
                  {paneAssets.length > 0 && (
                    <GeneratedAssetCards assets={paneAssets} projectPath={projectPath} variant="compact" />
                  )}
                </div>
              )}
            </>
          ) : (
            <>
              {shown ? (
                <div className="flex flex-col gap-2">
                  {paneText.trim() && (
                    <div className="rounded-lg bg-subtle/40 px-2.5 py-2">
                      <Markdown
                        text={paneText} streaming={streaming}
                        className="text-[12.5px] leading-[1.7] text-fg"
                        trailing={streaming ? <span className="inline-block h-[12px] w-[2px] animate-pulse bg-fg/70 align-middle" /> : undefined}
                      />
                    </div>
                  )}
                  {paneAssets.length > 0 && (
                    <GeneratedAssetCards assets={paneAssets} projectPath={projectPath} variant="compact" />
                  )}
                </div>
              ) : streaming ? null : (
                <p className="m-0 text-[11.5px] leading-[1.6] text-fg-faint">没有返回回复内容。</p>
              )}
            </>
          )}
        </div>
      </div>

      <footer className="mt-auto flex min-w-0 flex-wrap items-center gap-1 border-t border-line/50 px-2.5 py-1.5">
        {paneText.trim() && <CopyButton text={paneText} label={streaming ? "复制当前内容" : "复制"} className="px-1 py-0.5" />}
        <button type="button" onClick={onInspect} title="查看本轮群聊讨论"
          className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-[10.5px] text-fg-muted hover:bg-hover">
          <MessageSquare size={10} />过程
        </button>
        {participant.messageId !== undefined && (
          <button
            type="button"
            className="inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-[10.5px] text-fg-faint transition-colors hover:bg-hover hover:text-fg"
            onClick={() => onReply(name, participant.content.slice(0, 120), participant.messageId!)}
          >
            <Reply size={10} /> 引用回复
          </button>
        )}
        {onDispatchFromReply && participant.status === "completed" && participant.content.trim() && (
          <button
            type="button"
            className="inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[10.5px] font-medium text-accent transition-colors hover:bg-accent/10"
            title="无需切模式或 @，直接按此方案派活开工"
            onClick={() => onDispatchFromReply({
              botId: participant.botId,
              botName: name,
              messageId: participant.messageId,
              content: participant.content
            })}
          >
            <Zap size={10} /> 派活
          </button>
        )}
        <button
          type="button"
          className="ml-auto inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-[10.5px] text-fg-faint transition-colors hover:bg-hover hover:text-fg"
          title="在输入框中 @ 该 Bot 继续追问"
          onClick={() => onAppendMention(name)}
        >
          <AtSign size={10} /> 追问
        </button>
      </footer>
    </article>
  );
}
