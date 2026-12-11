"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowDown, Cpu, Play, RefreshCw, Square } from "lucide-react";
import type { CloudModel } from "@/lib/cloud-ai";
import type { SendShortcutPref } from "@/lib/prefs";
import type { useCloudChat } from "@/lib/use-cloud-chat";
import { MarkdownMessage } from "@/components/MarkdownMessage";
import { ModelPicker } from "@/components/ModelPicker";
import { Button } from "@/components/ui/button";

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
  const { messages, input, handleInputChange, handleSubmit, isLoading, stop, error, reload } = chat;

  // 自动吸底：用户上翻阅读时不打断
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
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
    if (el && pinnedRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages]);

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

  return (
    <div className="flex h-full flex-col">
      {(error || noModel) && (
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
        </div>
      )}

      {/* 消息流：单列居中，滚动只发生在这一层 */}
      <div className="relative min-h-0 flex-1">
        <div ref={scrollRef} onScroll={handleScroll} className="h-full overflow-y-auto">
          <div className="mx-auto w-full max-w-3xl space-y-6 px-4 py-6">
            {messages.length === 0 ? (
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
              messages.map((m) =>
                m.role === "user" ? (
                  <div key={m.id} className="flex justify-end">
                    <p className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl bg-surface px-4 py-2.5 text-sm leading-7 text-foreground">
                      {m.content}
                    </p>
                  </div>
                ) : (
                  <div key={m.id} className="space-y-1.5">
                    <div className="flex items-center gap-2 text-caption text-muted-foreground">
                      <span className="font-medium">AI</span>
                      {m.modelId && (
                        <span className="rounded-full border border-border bg-surface px-2 py-0.5 text-[10px] font-mono text-foreground-secondary">
                          {m.modelId}
                        </span>
                      )}
                    </div>
                    <MarkdownMessage content={m.content} />
                  </div>
                )
              )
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
              if (!isLoading && input.trim()) formRef.current?.requestSubmit();
            }}
            rows={1}
            placeholder="输入对话内容..."
            aria-label="对话输入框"
            className="w-full resize-none bg-transparent px-2 py-1.5 text-sm leading-6 text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
          <div className="flex items-center justify-between gap-2 px-1 pt-1">
            <ModelPicker models={models} selectedModel={selectedModel} onSelect={onModelChange} />
            {isLoading ? (
              <Button type="button" variant="outline" onClick={() => stop()} className="gap-1.5">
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
          {sendShortcut === "enter" ? "Enter 发送 · Shift + Enter 换行" : "⌘ / Ctrl + Enter 发送 · Enter 换行"}
        </p>
      </form>
    </div>
  );
}
