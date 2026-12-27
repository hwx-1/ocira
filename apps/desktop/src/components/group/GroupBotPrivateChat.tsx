import { PromptTextarea } from "../PromptTextarea";
import { chatPrediction } from "../../lib/prompt-prediction";
import { getReplyTimingRef } from "../../lib/reply-timing";
import React, { useEffect, useState } from "react";
import { Lock, Loader2, Send, Square } from "lucide-react";
import { daemonRpc } from "../../lib/daemon-rpc";
import { useChat } from "../../hooks/useChat";
import { loadDraft, saveDraft } from "../../lib/draft-store";
import { shouldSendPrompt } from "../../lib/shortcuts";
import { usePrefs } from "../../hooks/usePrefs";
import { MessageControls } from "../thread/MessageControls";
import { AssistantReply } from "../thread/AssistantReply";
import { ReplyList } from "../thread/ReplyProgressRow";
import { useJumpToLatest } from "../../hooks/useJumpToLatest";
import { JumpToLatestButton } from "../thread/JumpToLatestButton";
import type { BotInfo } from "../../lib/workspace-types";

export function GroupBotPrivateChat({ groupId, bot, disabled }: { groupId: string; bot: BotInfo; disabled: boolean }) {
  const [session, setSession] = useState<{ id: string } | null>(null);
  const [loadError, setLoadError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (disabled) return;
    let active = true;
    setLoadError("");
    void daemonRpc.request<{ sessionId: string }>("group.botChat.open", { groupId, botId: bot.id })
      .then((result) => {
        if (!result?.sessionId) throw new Error("当前引擎不支持群内单聊，请更新桌面端。");
        if (active) setSession({ id: result.sessionId });
      })
      .catch((error) => { if (active) setLoadError(error instanceof Error ? error.message : String(error)); });
    return () => { active = false; };
  }, [groupId, bot.id, disabled, attempt]);

  if (session) return <PrivateThread key={session.id} sessionId={session.id} bot={bot} disabled={disabled} />;
  return (
    <div className="grid min-h-0 flex-1 place-items-center p-4 text-center text-xs text-fg-muted">
      {loadError ? <div role="alert">{loadError}<button type="button" onClick={() => setAttempt((n) => n + 1)}
        className="ml-2 rounded px-2 py-1 text-blue hover:bg-hover">重试</button></div> :
        disabled ? "引擎离线，连接后可继续单聊。" :
        <span role="status" className="inline-flex items-center gap-2"><Loader2 size={14} className="motion-safe:animate-spin" />正在载入单聊…</span>}
    </div>
  );
}

function PrivateThread({ sessionId, bot, disabled }: { sessionId: string; bot: BotInfo; disabled: boolean }) {
  const chat = useChat(!disabled, bot.id, { fixedSession: true });
  const selectSession = chat.selectSession;
  const key = `group-bot:${sessionId}`;
  const [draft, setDraft] = useState(() => loadDraft(key));
  const { prefs } = usePrefs();
  const scroll = React.useRef<HTMLDivElement>(null);
  const jump = useJumpToLatest({
    ref: scroll, count: chat.messages.length, resetKey: sessionId,
    followKey: chat.messages.at(-1)?.content.length ?? 0, enabled: true
  });
  useEffect(() => { selectSession(sessionId); }, [selectSession, sessionId]);

  function changeDraft(value: string) {
    setDraft(value);
    saveDraft(key, value);
  }
  const canSend = !disabled && bot.enabled && chat.activeId === sessionId && !chat.loadingHistory && !chat.streaming && Boolean(draft.trim());
  const send = async () => {
    if (!canSend) return;
    const submitted = draft.trim();
    const ok = await chat.send(submitted, [], bot.preferredModelId ?? undefined, undefined, { retry: true });
    if (ok) {
      setDraft((current) => {
        if (current.trim() !== submitted) return current;
        saveDraft(key, "");
        return "";
      });
    }
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center justify-center gap-1.5 px-3 py-2 text-[11px] text-fg-muted">
        <Lock size={12} aria-hidden /> 仅在当前设备保存，不发到群里，也不会派活或写入项目。
      </div>
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div ref={scroll} className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
          <div className="mx-auto flex max-w-[780px] flex-col gap-4">
            {chat.loadingHistory && <div role="status" className="text-center text-xs text-fg-muted">正在读取单聊记录…</div>}
            {!chat.loadingHistory && chat.messages.length === 0 &&
              <div className="rounded-xl bg-subtle px-3 py-3 text-xs text-fg-muted">给「{bot.name}」发一条单聊消息，群消息和 Bot 任务照常运行。</div>}
            <ReplyList messages={chat.messages} progress={chat.progress}>{(msg, index) => msg.role === "user"
              ? <div key={msg.id} className="flex w-full flex-col items-end gap-1">
                  <MessageControls text={msg.content}
                    retryText={msg.id === chat.failedEdit?.target.messageId ? chat.failedEdit.text : undefined} version={String(chat.messages.at(-1)?.id)}
                    hint="重新回答成功后替换本轮和后续对话。仅在此私聊生效"
                    onEdit={chat.streaming || msg.id < 1 ? undefined : value => chat.editMessage(msg.id, value, msg.images, bot.preferredModelId ?? undefined)}
                    onRecall={chat.streaming || msg.id < 1 ? undefined : () => chat.recallMessage(msg.id)}>
                    <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl bg-bubble px-3 py-2 text-sm text-fg">{msg.content}</div>
                  </MessageControls>
                </div>
              : <AssistantReply key={`${index}:${msg.id}`} body={msg.content} bodyRef={getReplyTimingRef(msg)} copyText={msg.content}
                  state={msg.id === -1 && chat.streaming ? "streaming" : "final"} codeCursor />}</ReplyList>
            {chat.error && <div role="alert" className="rounded-xl bg-red-bg px-3 py-2 text-xs text-red">{chat.error}</div>}
          </div>
        </div>
        <JumpToLatestButton visible={jump.visible} unread={jump.unread} onClick={() => jump.jumpToLatest()} />
      </div>
      <form className="mx-auto flex w-full max-w-[820px] shrink-0 items-end gap-2 p-3"
        onSubmit={(event) => { event.preventDefault(); void send(); }}>
        <div className="oc-field min-w-0 flex-1 rounded-xl px-2 py-1.5">
          <PromptTextarea aria-label={`单独发消息给 ${bot.name}`}
            className="oc-field-inner w-full resize-y px-1 py-0.5 text-[13px] leading-[1.6] text-fg placeholder:text-fg-faint"
            prediction={prefs.showSuggestedPrompts && chat.activeId === sessionId && !chat.loadingHistory &&
              !chat.streaming && !chat.error ? chatPrediction(sessionId, chat.messages.at(-1), "private") : null}
            onAccept={changeDraft}
            rows={2} value={draft} disabled={!bot.enabled || disabled} placeholder={bot.enabled ? `单独发给 ${bot.name}…` : "这个 Bot 已暂停"}
            onChange={(e) => changeDraft(e.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || !shouldSendPrompt(event.nativeEvent, prefs.sendShortcut, draft)) return;
              event.preventDefault();
              if (canSend) void send();
            }} />
        </div>
        {chat.streaming ?
          <button type="button" className="rounded-full bg-active p-2 text-fg" aria-label="停止单聊回复" onClick={() => void chat.cancel()}><Square size={16} /></button> :
          <button type="submit" className="rounded-full bg-accent p-2 text-accent-contrast disabled:opacity-45" aria-label="发送单聊消息" disabled={!canSend}><Send size={16} /></button>}
      </form>
    </div>
  );
}
