"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUpRight, Cpu, Play, RefreshCw, Square } from "lucide-react";
import type { EndpointStatusView, LogicalModel } from "@myagent/protocol-sdk";
import type { useDaemonChat } from "@/lib/use-daemon-chat";
import { MarkdownMessage } from "@/components/MarkdownMessage";
import { ModelPicker } from "@/components/ModelPicker";
import { Button } from "@/components/ui/button";

interface ChatWorkspaceProps {
  chat: ReturnType<typeof useDaemonChat>;
  selectedModel: string;
  onModelChange: (modelId: string) => void;
  lockModel: boolean;
  onLockChange: (locked: boolean) => void;
  logicalModels: LogicalModel[];
  endpoints: EndpointStatusView[];
  daemonConnected: boolean;
  onForwardToDesktop: (aiContent: string) => void;
  onManageModels: () => void;
}

export function ChatWorkspace({
  chat,
  selectedModel,
  onModelChange,
  lockModel,
  onLockChange,
  logicalModels,
  endpoints,
  daemonConnected,
  onForwardToDesktop,
  onManageModels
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

  // 输入框自适应高度 + Enter 发送（兼容中文输入法组合态）
  const formRef = useRef<HTMLFormElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [input]);

  return (
    <div className="max-w-4xl mx-auto px-4 py-6 flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-body text-muted-foreground">多模型对话 · 统一经桌面端 Daemon 模型池路由</p>
      </div>

      {!daemonConnected && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-caption text-amber-700">
          未连接桌面端 Daemon：对话推理需经本地模型池路由，请先启动 Daemon（pnpm daemon:dev）并确认连接。
        </div>
      )}

      {error && (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-caption text-red-700">
          <span>请求失败：{error.message || "模型服务暂时不可用"}</span>
          <Button size="sm" variant="outline" onClick={() => reload()} className="h-7 gap-1 shrink-0">
            <RefreshCw className="h-3 w-3" />
            重试
          </Button>
        </div>
      )}

      <div className="relative">
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="h-[58vh] min-h-[360px] overflow-y-auto rounded-xl border border-border bg-background p-4 space-y-3"
        >
          {messages.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-body text-muted-foreground">
              <Cpu className="h-8 w-8 text-[var(--gray-7)]" />
              <p className="max-w-md">
                选择模型（或保持智能路由）后直接提问；若需修改本地项目代码或执行终端命令，请切换至「桌面控制与审批」。
              </p>
            </div>
          ) : (
            messages.map((m) => (
              <div
                key={m.id}
                className={`rounded-xl border p-3 text-sm ${
                  m.role === "user" ? "border-border bg-surface" : "border-border bg-background"
                }`}
              >
                <div className="mb-1 flex items-center justify-between text-caption text-muted-foreground">
                  <span className="flex items-center gap-2 font-medium">
                    {m.role === "user" ? "你" : "AI 模型池"}
                    {m.role === "assistant" && m.usedModelId && (
                      <span className="rounded-full border border-border bg-surface px-2 py-0.5 text-[10px] font-mono text-foreground-secondary">
                        {m.usedModelId}
                      </span>
                    )}
                    {m.role === "assistant" && m.fellBack && (
                      <span className="text-[10px] text-amber-600">所选模型故障，已自动降级</span>
                    )}
                  </span>
                  {m.role === "assistant" && m.content && (
                    <button
                      type="button"
                      onClick={() => onForwardToDesktop(m.content)}
                      className="flex items-center gap-1 text-caption text-foreground-secondary underline-offset-4 hover:text-foreground hover:underline"
                    >
                      <ArrowUpRight className="h-3 w-3" />
                      转交桌面执行
                    </button>
                  )}
                </div>
                {m.role === "user" ? (
                  <p className="whitespace-pre-wrap break-words leading-7 text-foreground">{m.content}</p>
                ) : (
                  <MarkdownMessage content={m.content} />
                )}
              </div>
            ))
          )}
        </div>
        {jumpVisible && (
          <button
            type="button"
            onClick={jumpToBottom}
            className="absolute bottom-3 right-3 flex items-center gap-1 rounded-full border border-border bg-background px-3 py-1.5 text-caption text-foreground-secondary shadow-popover hover:text-foreground"
          >
            <ArrowDown className="h-3 w-3" />
            回到底部
          </button>
        )}
      </div>

      <form ref={formRef} onSubmit={handleSubmit} className="flex items-end gap-2">
        <textarea
          ref={composerRef}
          value={input}
          onChange={handleInputChange}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (!isLoading && input.trim()) formRef.current?.requestSubmit();
            }
          }}
          rows={1}
          placeholder="输入对话内容..."
          aria-label="对话输入框"
          className="flex-1 resize-none rounded-lg border border-input bg-background px-3 py-2.5 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring leading-6"
        />
        {isLoading ? (
          <Button type="button" variant="outline" onClick={() => stop()} className="gap-1.5">
            <Square className="h-3.5 w-3.5" />
            停止
          </Button>
        ) : (
          <Button type="submit" disabled={!input.trim() || !daemonConnected} className="gap-1.5">
            <Play className="h-4 w-4" />
            发送
          </Button>
        )}
      </form>
      <div className="flex items-center justify-between gap-2">
        <p className="text-caption text-muted-foreground">Enter 发送 · Shift + Enter 换行</p>
        <ModelPicker
          logicalModels={logicalModels}
          endpoints={endpoints}
          selectedModel={selectedModel}
          onSelect={onModelChange}
          lockModel={lockModel}
          onLockChange={onLockChange}
          onManageModels={onManageModels}
        />
      </div>
    </div>
  );
}