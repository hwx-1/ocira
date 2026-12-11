import React, { useEffect, useRef, useState } from "react";
import { Archive, ArrowUp, ImagePlus, Loader2, MessageSquare, Pencil, Plus, Sparkles, Square, Trash2, X } from "lucide-react";
import type { LogicalModel, TaskModelOption } from "@myagent/protocol-sdk";
import type { useChat } from "../hooks/useChat";
import { relativeTime, type ChatMessageView } from "../lib/workspace-types";
import { usePrefs } from "../hooks/usePrefs";
import { MenuItem, Picker } from "./Picker";

interface ChatViewProps {
  chat: ReturnType<typeof useChat>;
  models: LogicalModel[];
  /** 任务模型池：用来判断哪些逻辑模型还没配通道（待激活） */
  taskModels?: TaskModelOption[] | null;
  disabled: boolean;
}

const ICON_BTN =
  "flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded text-fg-faint hover:bg-hover hover:text-fg";

function readAsDataURL(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("图片读取失败"));
    reader.readAsDataURL(file);
  });
}

/**
 * 打字机效果：把模型返回的增量按稳定节奏逐字铺开。
 * 网络分片往往一次给出一大段（甚至整段），直接渲染会「突然出现」；
 * 这里只在展示层做平滑追赶，不改变消息事实数据。
 */
function useTypewriter(text: string, animate: boolean) {
  const [shown, setShown] = useState(() => (animate ? "" : text));
  const shownRef = useRef(animate ? "" : text);
  const targetRef = useRef(text);
  targetRef.current = text;

  useEffect(() => {
    if (!animate) return;
    let frame = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const target = targetRef.current;
      const current = shownRef.current;
      if (!target.startsWith(current)) {
        // 内容被整体替换（重新生成 / 历史回填）：直接对齐，避免逐字回退
        shownRef.current = target;
        setShown(target);
      } else if (current.length < target.length) {
        const elapsed = Math.min(now - last, 100);
        last = now;
        const backlog = target.length - current.length;
        // 积压越多追赶越快：既保留打字机观感，也不会长时间落后于真实输出
        const cps = backlog > 400 ? 900 : backlog > 160 ? 520 : backlog > 40 ? 240 : 110;
        const step = Math.max(1, Math.round((cps * elapsed) / 1000));
        const next = target.slice(0, current.length + step);
        shownRef.current = next;
        setShown(next);
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [animate]);

  return animate ? shown : text;
}

/** 单条消息：助手流式消息按打字机节奏展示，其余消息直接渲染 */
function ChatMessageItem({ message, streaming }: { message: ChatMessageView; streaming: boolean }) {
  const typing = message.role === "assistant" && message.id === -1 && streaming;
  const shown = useTypewriter(message.content, typing);

  return (
    <div
      className={`mx-auto flex w-full max-w-[760px] flex-col gap-1.5 ${
        message.role === "user" ? "items-end" : "items-start"
      }`}
    >
      {message.images && message.images.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {message.images.map((img, j) => (
            <img key={j} src={img} alt="附件图片" className="max-h-[140px] max-w-[180px] rounded-[10px] border border-line-strong object-cover" />
          ))}
        </div>
      )}
      {(shown || typing) && (
        <div
          className={`rounded-[14px] border border-line px-3.5 py-2.5 text-[13.5px] leading-[1.7] break-words whitespace-pre-wrap ${
            message.role === "user" ? "bg-hover" : "bg-surface"
          }`}
        >
          {shown}
          {typing && (
            <span className="ml-0.5 inline-block h-[13px] w-[2px] translate-y-[2px] animate-pulse rounded-full bg-fg-muted align-baseline" />
          )}
        </div>
      )}
    </div>
  );
}

/** 多轮对话视图：会话管理（新建 / 切换 / 重命名 / 删除）+ 流式消息 + 图片识图 */
export function ChatView({ chat, models, taskModels, disabled }: ChatViewProps) {
  const [draft, setDraft] = useState("");
  const [images, setImages] = useState<{ name: string; dataURL: string }[]>([]);
  const [modelId, setModelId] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const { prefs } = usePrefs();
  const sendShortcut = prefs.sendShortcut;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  /** 已配通道的逻辑模型 id；引擎没给任务模型池时不做判断（老引擎） */
  const activated = React.useMemo(() => {
    if (!taskModels) return null;
    return new Set(
      taskModels
        .filter((model) => !model.id.startsWith("pending:") && model.logicalModelId)
        .map((model) => model.logicalModelId as string)
    );
  }, [taskModels]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [chat.messages, chat.streaming]);

  // 打字机逐字铺开时消息高度持续增长：仅在用户停留在底部附近时跟随滚动
  useEffect(() => {
    if (!chat.streaming) return;
    const el = scrollRef.current;
    const content = el?.firstElementChild;
    if (!el || !content) return;
    const observer = new ResizeObserver(() => {
      if (el.scrollHeight - el.scrollTop - el.clientHeight < 120) el.scrollTop = el.scrollHeight;
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [chat.streaming]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [draft]);

  // 语音输入：热键识别结果注入当前输入框（别的输入框有焦点时不抢）
  useEffect(() => {
    const onVoice = (event: Event) => {
      const text = (event as CustomEvent<{ text?: string }>).detail?.text;
      if (!text) return;
      const active = document.activeElement;
      const focusedHere = active === textareaRef.current;
      const otherInput =
        !focusedHere && active instanceof HTMLElement && (active.tagName === "TEXTAREA" || active.tagName === "INPUT");
      if (otherInput) return;
      setDraft((prev) => (prev ? `${prev} ${text}` : text));
    };
    window.addEventListener("myagent:voice-text", onVoice);
    return () => window.removeEventListener("myagent:voice-text", onVoice);
  }, []);

  const attachFiles = async (files: File[]) => {
    const picked = files.filter((f) => f.type.startsWith("image/")).slice(0, 4 - images.length);
    for (const f of picked) {
      const dataURL = await readAsDataURL(f);
      setImages((prev) => [...prev, { name: f.name, dataURL }]);
    }
  };

  const canSend = !disabled && !chat.streaming && (draft.trim().length > 0 || images.length > 0);

  const submit = async () => {
    if (!canSend) return;
    const text = draft;
    const imgs = images.map((i) => i.dataURL);
    setDraft("");
    setImages([]);
    await chat.send(text, imgs, modelId);
  };

  const modelLabel = modelId ? models.find((m) => m.id === modelId)?.displayName ?? modelId : "自动路由";

  return (
    <div className="flex min-w-0 flex-1 bg-surface">
      <div className="flex w-[230px] shrink-0 flex-col border-r border-line bg-sidebar max-[900px]:w-[180px]">
        <button
          type="button"
          className="mx-2.5 mt-2.5 flex items-center justify-center gap-1.5 rounded-full bg-accent px-3 py-1.5 text-[12.5px] font-medium text-accent-contrast hover:opacity-90 disabled:opacity-50"
          onClick={chat.newSession}
          disabled={chat.streaming}
        >
          <Plus size={13} />
          新对话
        </button>
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pt-2 pb-2.5">
          {chat.sessions.length === 0 && <div className="px-2 py-1.5 text-xs leading-[1.7] text-fg-faint">还没有对话记录</div>}
          {chat.sessions.map((s) => (
            <div
              key={s.id}
              className={`group flex cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1.5 text-[12.5px] ${
                s.id === chat.activeId ? "bg-hover font-semibold text-fg" : "text-fg hover:bg-hover"
              }`}
              onClick={() => chat.selectSession(s.id)}
            >
              {editingId === s.id ? (
                <input
                  className="min-w-0 flex-1 rounded-lg border border-line-strong bg-surface px-2 py-1 text-xs font-normal text-fg outline-none focus:border-amber-border"
                  autoFocus
                  value={editDraft}
                  onClick={(e) => e.stopPropagation()}
                  onChange={(e) => setEditDraft(e.target.value)}
                  onKeyDown={async (e) => {
                    if (e.key === "Enter" && editDraft.trim()) {
                      await chat.renameSession(s.id, editDraft.trim());
                      setEditingId(null);
                    }
                    if (e.key === "Escape") setEditingId(null);
                  }}
                />
              ) : (
                <>
                  <MessageSquare size={12} className="shrink-0 text-fg-faint" />
                  <span className="min-w-0 flex-1 truncate" title={s.title}>{s.title}</span>
                  <span className="shrink-0 text-[11px] font-normal text-fg-faint group-hover:hidden">{relativeTime(s.updatedAt)}</span>
                  <span className="hidden shrink-0 gap-0.5 group-hover:flex" onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      className={ICON_BTN}
                      title="重命名"
                      onClick={() => {
                        setEditingId(s.id);
                        setEditDraft(s.title);
                      }}
                    >
                      <Pencil size={11} />
                    </button>
                    <button
                      type="button"
                      className={ICON_BTN}
                      title="归档会话"
                      onClick={() => void chat.archiveSession(s.id)}
                    >
                      <Archive size={11} />
                    </button>
                    <button type="button" className={ICON_BTN} title="删除会话" onClick={() => void chat.deleteSession(s.id)}>
                      <Trash2 size={11} />
                    </button>
                  </span>
                </>
              )}
            </div>
          ))}
        </div>
      </div>

      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-5 pt-6 pb-3" ref={scrollRef}>
          {chat.messages.length === 0 && !chat.loadingHistory && (
            <div className="m-auto flex flex-col items-center gap-2 text-center text-fg-faint">
              <MessageSquare size={26} />
              <h2 className="m-0 text-[19px] font-semibold text-fg">开始对话</h2>
              <p className="m-0 max-w-[380px] text-[12.5px] leading-[1.7]">多轮上下文由本机引擎持久化，可随时续聊；粘贴截图即可识图问答。</p>
            </div>
          )}
          {chat.loadingHistory && (
            <div className="m-auto flex flex-col items-center gap-2 text-center text-fg-faint">
              <Loader2 size={20} className="animate-spin" />
            </div>
          )}
          {chat.messages.map((m, i) => (
            <ChatMessageItem key={`${m.id}_${i}`} message={m} streaming={chat.streaming} />
          ))}
          {chat.error && (
            <div className="mx-auto w-full max-w-[760px] rounded-[10px] border border-red/30 bg-red-bg px-3 py-2 text-[12.5px] text-red">
              {chat.error}
            </div>
          )}
        </div>

        <div
          className={`mx-auto mt-2 mb-4 w-[calc(100%-44px)] max-w-[760px] rounded-[20px] border bg-surface px-3 pt-2.5 pb-2 focus-within:border-fg-faint ${
            dragOver ? "border-accent shadow-[0_0_0_3px_rgba(0,0,0,0.06)]" : "border-line-strong shadow-[0_2px_10px_rgba(0,0,0,0.04)]"
          }`}
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes("Files")) {
              e.preventDefault();
              setDragOver(true);
            }
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            void attachFiles(Array.from(e.dataTransfer.files));
          }}
        >
          {images.length > 0 && (
            <div className="flex flex-wrap gap-1.5 pb-2">
              {images.map((img, i) => (
                <span
                  className="relative inline-flex h-[52px] w-[52px] items-center justify-center overflow-hidden rounded-lg border border-line-strong bg-hover"
                  key={i}
                  title={img.name}
                >
                  <img src={img.dataURL} alt={img.name} className="h-full w-full object-cover" />
                  <button
                    type="button"
                    className="absolute top-0.5 right-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-black/60 text-white"
                    onClick={() => setImages((prev) => prev.filter((_, j) => j !== i))}
                  >
                    <X size={10} />
                  </button>
                </span>
              ))}
            </div>
          )}
          <textarea
            ref={textareaRef}
            rows={1}
            className="max-h-[160px] w-full resize-none border-0 bg-transparent px-1 py-0.5 text-[13px] leading-[1.6] text-fg outline-none placeholder:text-fg-faint disabled:opacity-50"
            value={draft}
            placeholder={chat.streaming ? "回复生成中…" : "继续对话（Enter 发送，可粘贴截图）…"}
            disabled={disabled || chat.streaming}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
              const mod = e.metaKey || e.ctrlKey;
              const shouldSend = sendShortcut === "enter" ? !e.shiftKey : mod;
              if (!shouldSend) return;
              e.preventDefault();
              void submit();
            }}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData?.files ?? []);
              if (files.some((f) => f.type.startsWith("image/"))) {
                e.preventDefault();
                void attachFiles(files);
              }
            }}
          />
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            multiple
            className="hidden"
            onChange={(e) => {
              void attachFiles(Array.from(e.target.files ?? []));
              e.target.value = "";
            }}
          />
          <div className="mt-1.5 flex flex-wrap items-center gap-1">
            <button
              type="button"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-fg-muted hover:bg-hover disabled:opacity-50"
              title="添加图片"
              disabled={disabled || chat.streaming}
              onClick={() => fileInputRef.current?.click()}
            >
              <ImagePlus size={13} />
            </button>
            <div className="flex-1" />
            <Picker icon={<Sparkles size={13} />} label={modelLabel} alignRight title="选择逻辑模型">
              {(close) => (
                <>
                  <MenuItem primary="自动路由" sub="识图自动走视觉通道" selected={!modelId} onClick={() => { setModelId(""); close(); }} />
                  {models.map((m) => {
                    const pending = activated !== null && !activated.has(m.id);
                    return (
                      <MenuItem
                        key={m.id}
                        primary={m.displayName}
                        sub={pending ? "待激活：去模型池配 Key" : m.capabilities.join(" · ")}
                        disabled={pending}
                        selected={m.id === modelId}
                        onClick={() => { setModelId(m.id); close(); }}
                      />
                    );
                  })}
                </>
              )}
            </Picker>
            {chat.streaming ? (
              <button
                type="button"
                className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-full bg-accent text-accent-contrast hover:opacity-90"
                title="停止生成"
                onClick={() => void chat.cancel()}
              >
                <Square size={12} fill="currentColor" />
              </button>
            ) : (
              <button
                type="button"
                className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-full bg-accent text-accent-contrast hover:opacity-90 disabled:bg-active disabled:text-fg-faint"
                disabled={!canSend}
                title="发送（Enter）"
                onClick={() => void submit()}
              >
                <ArrowUp size={16} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
