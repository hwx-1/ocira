"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowDown, Cloud, Cpu, Loader2, Play, RefreshCw, Square, X } from "lucide-react";
import type { CloudAttachmentView } from "@myagent/protocol-sdk";
import type { CloudModel } from "@/lib/cloud-ai";
import type { SendShortcutPref } from "@/lib/prefs";
import type { useCloudChat } from "@/lib/use-cloud-chat";
import { MarkdownMessage } from "@/components/MarkdownMessage";
import { ModelPicker } from "@/components/ModelPicker";
import { hasLocalGitWriteIntent } from "@/components/remote/remote-git-collab-model";
import { Button } from "@/components/ui/button";

function ImageAttachments({ attachments }: { attachments?: CloudAttachmentView[] }) {
  const images = (attachments ?? []).filter(
    (attachment) => attachment.mimeType?.startsWith("image/") && Boolean(attachment.url)
  );
  if (images.length === 0) return null;
  return (
    <div className={`mt-2 flex flex-wrap gap-2 ${images.length > 1 ? "" : "max-w-sm"}`}>
      {images.map((attachment) => (
        <a
          key={attachment.id}
          href={attachment.url}
          target="_blank"
          rel="noreferrer"
          title={`查看原图：${attachment.name || "图片附件"}`}
          className="block overflow-hidden rounded-xl border border-border bg-surface"
        >
          {/* 历史附件是短时签名 URL，不能由 Next/Image 重新优化或缓存。 */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={attachment.url}
            alt={attachment.name || "对话图片附件"}
            loading="lazy"
            className="max-h-72 max-w-full object-contain"
          />
        </a>
      ))}
    </div>
  );
}

interface ChatWorkspaceProps {
  chat: ReturnType<typeof useCloudChat>;
  models: CloudModel[];
  modelsLoading: boolean;
  selectedModel: string;
  onModelChange: (modelId: string) => void;
  /** 访客态：允许输入，但发送时先要求登录 */
  requireAuth?: boolean;
  onRequireAuth?: () => void;
  sendShortcut: SendShortcutPref;
}

export function ChatWorkspace({
  chat,
  models,
  modelsLoading,
  selectedModel,
  onModelChange,
  requireAuth = false,
  onRequireAuth,
  sendShortcut
}: ChatWorkspaceProps) {
  const {
    messages,
    input,
    handleInputChange,
    handleSubmit,
    isLoading,
    stop,
    queuedMessages,
    removeQueuedMessage,
    error,
    reload,
    activeConversation,
    activeConversationId,
    loadingHistory,
    loadingOlder,
    hasMoreHistory,
    historyError,
    loadOlder,
    selectConversation
  } = chat;

  // 自动吸底：用户上翻阅读时不打断
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  const previousConversationRef = useRef<string | null>(null);
  const preserveScrollRef = useRef<{ height: number; top: number } | null>(null);
  const [jumpVisible, setJumpVisible] = useState(false);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const pinned = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    pinnedRef.current = pinned;
    setJumpVisible(!pinned && messages.length > 0);
  };

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const conversationChanged = previousConversationRef.current !== activeConversationId;
    if (conversationChanged) {
      previousConversationRef.current = activeConversationId;
      pinnedRef.current = true;
      el.scrollTop = 0;
      setJumpVisible(false);
      return;
    }
    if (historyError?.scope === "older") preserveScrollRef.current = null;
    if (preserveScrollRef.current) {
      const previous = preserveScrollRef.current;
      preserveScrollRef.current = null;
      el.scrollTop = previous.top + (el.scrollHeight - previous.height);
      return;
    }
    if (pinnedRef.current) el.scrollTop = el.scrollHeight;
  }, [messages, activeConversationId, historyError]);

  const loadEarlier = () => {
    const el = scrollRef.current;
    if (el) preserveScrollRef.current = { height: el.scrollHeight, top: el.scrollTop };
    void loadOlder();
  };

  const jumpToBottom = () => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    pinnedRef.current = true;
    setJumpVisible(false);
  };

  // 输入框自适应高度 + 可配置发送快捷键（兼容中文输入法组合态）
  const formRef = useRef<HTMLFormElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [input]);

  const noModel = !requireAuth && !modelsLoading && models.length === 0;

  const sourceName = activeConversation?.deviceName || (activeConversationId ? "云端" : null);

  return (
    <div className="flex h-full min-h-0 flex-col">
      {sourceName && (
        <div className="mx-auto flex w-full max-w-3xl shrink-0 items-center gap-1.5 px-4 pt-3 text-[11px] text-muted-foreground">
          {activeConversation?.source === "desktop" ? <Cpu className="h-3 w-3" /> : <Cloud className="h-3 w-3" />}
          <span className="truncate" title={`消息来源：${sourceName}`}>
            {sourceName}
          </span>
          <span aria-hidden="true">·</span>
          <span>云端同步</span>
        </div>
      )}

      {(error || noModel || historyError) && (
        <div className="mx-auto w-full max-w-3xl space-y-2 px-4 pt-4">
          {noModel && (
            <div className="rounded-lg border border-[color:var(--warning-border)] bg-[color:var(--warning-bg)] px-3 py-2 text-caption text-[color:var(--warning-fg)]">
              云网关暂未提供可用模型，请稍后再试。
            </div>
          )}

          {error && (
            <div className="flex items-center justify-between gap-3 rounded-lg border border-[color:var(--danger-border)] bg-[color:var(--danger-bg)] px-3 py-2 text-caption text-[color:var(--danger-fg)]">
              <span>请求失败：{error.message || "模型服务暂时不可用"}</span>
              <Button size="sm" variant="outline" onClick={() => reload()} className="h-7 gap-1 shrink-0">
                <RefreshCw className="h-3 w-3" />
                重试
              </Button>
            </div>
          )}

          {historyError && (
            <div
              role="alert"
              className="flex items-center justify-between gap-3 rounded-lg border border-[color:var(--danger-border)] bg-[color:var(--danger-bg)] px-3 py-2 text-caption text-[color:var(--danger-fg)]"
            >
              <span>{historyError.message}</span>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  if (historyError.scope === "older") loadEarlier();
                  else if (activeConversationId) void selectConversation(activeConversationId);
                }}
                className="h-7 gap-1 shrink-0"
              >
                <RefreshCw className="h-3 w-3" />
                重试
              </Button>
            </div>
          )}
        </div>
      )}

      {/* 消息流：单列居中，滚动只发生在这一层 */}
      <div className="relative min-h-0 flex-1">
        <div ref={scrollRef} onScroll={handleScroll} className="h-full overflow-y-auto">
          <div className="mx-auto w-full max-w-3xl space-y-6 px-4 py-6">
            {activeConversationId && !loadingHistory && messages.length > 0 && (
              <div className="flex justify-center">
                {hasMoreHistory ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={loadEarlier}
                    disabled={loadingOlder || isLoading}
                    className="h-7 gap-1.5 text-caption text-muted-foreground"
                  >
                    {loadingOlder && <Loader2 className="h-3 w-3 animate-spin" />}
                    {loadingOlder ? "正在加载更早消息…" : "加载更早消息"}
                  </Button>
                ) : (
                  <span className="text-[11px] text-muted-foreground">已到会话开头</span>
                )}
              </div>
            )}

            {loadingHistory && messages.length === 0 ? (
              <div
                className="flex min-h-[50vh] flex-col items-center justify-center gap-3 text-body text-muted-foreground"
                role="status"
              >
                <Loader2 className="h-6 w-6 animate-spin" aria-hidden="true" />
                <span className="text-caption">正在恢复云端对话…</span>
              </div>
            ) : messages.length === 0 ? (
              <div className="flex min-h-[50vh] flex-col items-center justify-center gap-2 text-center text-body text-muted-foreground">
                <Cpu className="h-8 w-8 text-[var(--gray-7)]" />
                <p className="max-w-md">
                  选择模型后直接提问。网页端只提供 AI 对话，读写本地文件与执行终端命令请使用桌面端。
                </p>
                <Link
                  href="/download"
                  className="text-caption text-foreground-secondary underline-offset-4 hover:text-foreground hover:underline"
                >
                  下载桌面端
                </Link>
              </div>
            ) : (
              messages.map((m) => {
                if (m.role === "system") return null;
                return m.role === "user" ? (
                  <div key={m.id} className="flex flex-col items-end">
                    <ImageAttachments attachments={m.attachments} />
                    {m.content && (
                      <p className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl bg-surface px-4 py-2.5 text-sm leading-7 text-foreground">
                        {m.content}
                      </p>
                    )}
                  </div>
                ) : (
                  <div key={m.id} className="space-y-1.5">
                    <div className="flex items-center gap-2 text-caption text-muted-foreground">
                      <span className="font-medium">AI</span>
                      {m.modelId && (
                        <span className="max-w-[70%] truncate rounded-full border border-border bg-surface px-2 py-0.5 text-[10px] font-mono text-foreground-secondary">
                          {m.modelId}
                        </span>
                      )}
                    </div>
                    <ImageAttachments attachments={m.attachments} />
                    {m.content ? (
                      <MarkdownMessage content={m.content} />
                    ) : (
                      <span
                        className="inline-block h-4 w-2 animate-pulse rounded-sm bg-muted-foreground/50"
                        aria-label="正在生成回答"
                      />
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>

        {jumpVisible && (
          <button
            type="button"
            onClick={jumpToBottom}
            className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full border border-border bg-background px-3 py-1.5 text-caption text-foreground-secondary shadow-popover hover:text-foreground"
          >
            <ArrowDown className="h-3 w-3" />
            回到底部
          </button>
        )}
      </div>

      {/* 输入区固定在底部，模型选择与发送收进同一个圆角框 */}
      <form
        ref={formRef}
        onSubmit={(e) => {
          if (requireAuth) {
            e.preventDefault();
            onRequireAuth?.();
            return;
          }
          void handleSubmit(e);
        }}
        className="mx-auto w-full max-w-3xl px-4 pb-4"
      >
        <div className="rounded-2xl border border-input bg-background p-2 shadow-popover focus-within:ring-2 focus-within:ring-ring">
          {hasLocalGitWriteIntent(input) && (
            <div
              role="status"
              className="mb-1.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--warning-border)] bg-[var(--warning-bg)] px-3 py-2 text-xs text-[var(--warning-fg)]"
            >
              <span>
                云端对话工作台无法直接访问本地 Git 仓库或执行多分支提交/合并/推送。请使用桌面端「Git 协同」或前往已配对的远程控制页。
              </span>
              <Link
                href="/remote"
                className="shrink-0 font-medium underline underline-offset-4 hover:opacity-80"
              >
                前往 /remote
              </Link>
            </div>
          )}
          {queuedMessages.length > 0 && (
            <div className="mb-1.5 space-y-1 rounded-xl border border-border bg-surface px-2 py-1.5">
              <p className="text-[11px] text-muted-foreground">等待发送 · 本轮结束后自动发出（点停止会立即发出）</p>
              {queuedMessages.map((item, index) => (
                <div key={item.id} className="flex items-center gap-2 text-caption text-foreground-secondary">
                  <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{index + 1}</span>
                  <span className="min-w-0 flex-1 truncate" title={item.text}>
                    {item.text}
                  </span>
                  <button
                    type="button"
                    onClick={() => removeQueuedMessage(item.id)}
                    aria-label="撤回等待中的消息"
                    title="撤回等待中的消息"
                    className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>
          )}
          <textarea
            ref={composerRef}
            value={input}
            onChange={handleInputChange}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
              const shouldSend =
                sendShortcut === "enter" ? !e.shiftKey : Boolean(e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey;
              if (!shouldSend) return;
              e.preventDefault();
              // 回复进行中回车不打断本轮，而是进入等待队列（与桌面端 / 移动端一致）
              if (input.trim()) formRef.current?.requestSubmit();
            }}
            rows={1}
            placeholder={isLoading ? "回复中：输入内容后按回车加入等待队列" : "输入对话内容..."}
            aria-label="对话输入框"
            className="w-full resize-none bg-transparent px-2 py-1.5 text-sm leading-6 text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
          <div className="flex items-center justify-between gap-2 px-1 pt-1">
            <ModelPicker models={models} selectedModel={selectedModel} onSelect={onModelChange} />
            {isLoading ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => stop()}
                title={queuedMessages.length > 0 ? "停止本轮并立即发送等待中的消息" : "停止生成"}
                className="gap-1.5"
              >
                <Square className="h-3.5 w-3.5" />
                停止
              </Button>
            ) : (
              <Button
                type="submit"
                disabled={!input.trim() || (!requireAuth && !selectedModel)}
                className="gap-1.5"
              >
                <Play className="h-4 w-4" />
                发送
              </Button>
            )}
          </div>
        </div>
        <p className="mt-1.5 text-center text-caption text-muted-foreground">
          {isLoading
            ? "回复中：回车加入等待队列 · 点停止立即发送等待消息"
            : sendShortcut === "enter"
              ? "Enter 发送 · Shift + Enter 换行"
              : "⌘ / Ctrl + Enter 发送 · Enter 换行"}
        </p>
      </form>
    </div>
  );
}
