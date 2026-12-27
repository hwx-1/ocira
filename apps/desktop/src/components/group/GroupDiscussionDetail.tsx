import { Maximize2 } from "lucide-react";
import { useGroupScroll } from "../../hooks/useGroupScroll";
import type { findDiscussionTurn } from "../../lib/group-discussion";
import { hideDispatchBlocks } from "../../lib/group-dispatch";
import { useGroupReply, type GroupStreamStore } from "../../lib/group-stream-store";
import { groupAnswer } from "../../lib/group-presentation";
import { CopyButton, Markdown } from "../thread/Markdown";
import { useGroupModelName } from "./GroupModelNames";
import { GeneratedAssetCards } from "../thread/GeneratedAssetCards";
import { GroupReplyProcess } from "./GroupReplyProcess";

export function GroupDiscussionDetail({ groupId, store, turn, projectPath, onExpand }: {
  groupId: string;
  store: GroupStreamStore;
  turn: ReturnType<typeof findDiscussionTurn>;
  projectPath: string;
  onExpand?: () => void;
}) {
  const live = useGroupReply(store, groupId, turn?.stream?.streamId);
  const modelName = useGroupModelName();
  const { ref, bodyRef } = useGroupScroll(!!live);
  if (!turn) return <p className="p-4 text-xs text-fg-muted">这条讨论已不在当前群聊记录中。</p>;
  const { question, answer, error } = turn;
  const meta = answer?.meta ?? error?.meta;
  const { body, assets } = live ? { body: hideDispatchBlocks(live.content), assets: [] } : groupAnswer(answer?.content ?? "");
  return (
    <section className="flex min-h-0 flex-1 flex-col" aria-label="群聊讨论详情">
      <header className="flex items-center gap-2 px-3.5 py-2 text-xs text-fg-muted">
        <span className="min-w-0 truncate">{modelName(live?.modelId || meta?.modelId || "群聊讨论")}</span>
        {onExpand && <button className="ml-auto inline-flex shrink-0 items-center gap-1 rounded-md bg-subtle px-2 py-1 hover:bg-hover"
          type="button" onClick={onExpand}><Maximize2 size={11} />完整线程</button>}
      </header>
      <div ref={ref} className="min-h-0 flex-1 overflow-y-auto">
        <div ref={bodyRef} className="mx-auto flex max-w-[760px] flex-col gap-3 px-4 pb-4">
          {question && <p className="m-0 self-end rounded-2xl bg-bubble px-3.5 py-2 text-[13px] leading-6 break-words whitespace-pre-wrap">{question.content}</p>}
          {question?.content.trim() && <CopyButton text={question.content} label="复制" className="self-end px-1 py-0.5" />}
          <GroupReplyProcess live={live} meta={meta} expanded />
          {body && <Markdown text={body} streaming={!!live} className="text-[13.5px] leading-[1.75] text-fg" />}
          {body.trim() && <CopyButton text={body} label={live ? "复制当前内容" : "复制"} className="self-start px-1 py-0.5" />}
          {!!assets.length && <GeneratedAssetCards assets={assets} projectPath={projectPath} variant="compact" />}
          {error && <div className="rounded-lg bg-red-bg p-2 text-xs break-words text-red">{error.meta?.error}</div>}
          {!live && !answer && !error && <p className="text-xs text-fg-muted">当前讨论没有可用的回复记录。</p>}
        </div>
      </div>
    </section>
  );
}
