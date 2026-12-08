import React, { useEffect, useRef, useState } from "react";
import { ArrowUp, ImagePlus, Loader2, MessageSquare, Pencil, Plus, Sparkles, Square, Trash2, X } from "lucide-react";
import type { LogicalModel } from "@myagent/protocol-sdk";
import type { useChat } from "../hooks/useChat";
import { relativeTime } from "../lib/workspace-types";
import { MenuItem, Picker } from "./Picker";

interface ChatViewProps {
  chat: ReturnType<typeof useChat>;
  models: LogicalModel[];
  disabled: boolean;
}

function readAsDataURL(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("图片读取失败"));
    reader.readAsDataURL(file);
  });
}

/** 多轮对话视图：会话管理（新建 / 切换 / 重命名 / 删除）+ 流式消息 + 图片识图 */
export function ChatView({ chat, models, disabled }: ChatViewProps) {
  const [draft, setDraft] = useState("");
  const [images, setImages] = useState<{ name: string; dataURL: string }[]>([]);
  const [modelId, setModelId] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [chat.messages, chat.streaming]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [draft]);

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
    <div className="chat-view">
      <div className="chat-sessions">
        <button type="button" className="btn btn-primary" style={{ margin: 10 }} onClick={chat.newSession} disabled={chat.streaming}>
          <Plus size={13} />
          新对话
        </button>
        <div className="chat-session-list">
          {chat.sessions.length === 0 && <div className="sidebar-empty">还没有对话记录</div>}
          {chat.sessions.map((s) => (
            <div
              key={s.id}
              className={`chat-session-row${s.id === chat.activeId ? " active" : ""}`}
              onClick={() => chat.selectSession(s.id)}
            >
              {editingId === s.id ? (
                <input
                  className="dropdown-input"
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
                  <MessageSquare size={12} color="#8f8f8f" />
                  <span className="chat-session-title" title={s.title}>{s.title}</span>
                  <span className="thread-time">{relativeTime(s.updatedAt)}</span>
                  <span className="chat-session-actions" onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      className="icon-btn"
                      title="重命名"
                      onClick={() => {
                        setEditingId(s.id);
                        setEditDraft(s.title);
                      }}
                    >
                      <Pencil size={11} />
                    </button>
                    <button type="button" className="icon-btn" title="删除会话" onClick={() => void chat.deleteSession(s.id)}>
                      <Trash2 size={11} />
                    </button>
                  </span>
                </>
              )}
            </div>
          ))}
        </div>
      </div>

      <div className="chat-main">
        <div className="chat-scroll" ref={scrollRef}>
          {chat.messages.length === 0 && !chat.loadingHistory && (
            <div className="chat-empty">
              <MessageSquare size={26} color="#b8b8b8" />
              <h2>开始对话</h2>
              <p>多轮上下文由本地引擎持久化，可随时续聊；粘贴截图即可识图问答。</p>
            </div>
          )}
          {chat.loadingHistory && (
            <div className="chat-empty"><Loader2 size={20} className="spin" color="#8f8f8f" /></div>
          )}
          {chat.messages.map((m, i) => (
            <div key={`${m.id}_${i}`} className={`chat-msg ${m.role}`}>
              {m.images && m.images.length > 0 && (
                <div className="chat-msg-images">
                  {m.images.map((img, j) => (
                    <img key={j} src={img} alt="附件图片" />
                  ))}
                </div>
              )}
              {m.content && <div className="chat-bubble">{m.content}</div>}
              {m.role === "assistant" && m.id === -1 && chat.streaming && <Loader2 size={12} className="spin" color="#8f8f8f" />}
            </div>
          ))}
          {chat.error && <div className="chat-error">{chat.error}</div>}
        </div>

        <div
          className={`composer chat-composer${dragOver ? " drag-over" : ""}`}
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
            <div className="composer-attachments">
              {images.map((img, i) => (
                <span className="attachment-thumb" key={i} title={img.name}>
                  <img src={img.dataURL} alt={img.name} />
                  <button type="button" className="attachment-remove" onClick={() => setImages((prev) => prev.filter((_, j) => j !== i))}>
                    <X size={10} />
                  </button>
                </span>
              ))}
            </div>
          )}
          <textarea
            ref={textareaRef}
            rows={1}
            value={draft}
            placeholder={chat.streaming ? "回复生成中…" : "继续对话（Enter 发送，可粘贴截图）…"}
            disabled={disabled || chat.streaming}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void submit();
              }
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
            style={{ display: "none" }}
            onChange={(e) => {
              void attachFiles(Array.from(e.target.files ?? []));
              e.target.value = "";
            }}
          />
          <div className="composer-bar">
            <button type="button" className="picker-btn" title="添加图片" disabled={disabled || chat.streaming} onClick={() => fileInputRef.current?.click()}>
              <ImagePlus size={13} />
            </button>
            <div className="spacer" />
            <Picker icon={<Sparkles size={13} />} label={modelLabel} alignRight title="选择逻辑模型">
              {(close) => (
                <>
                  <MenuItem primary="自动路由" sub="识图自动走视觉通道" selected={!modelId} onClick={() => { setModelId(""); close(); }} />
                  {models.map((m) => (
                    <MenuItem key={m.id} primary={m.displayName} sub={m.capabilities.join(" · ")} selected={m.id === modelId} onClick={() => { setModelId(m.id); close(); }} />
                  ))}
                </>
              )}
            </Picker>
            {chat.streaming ? (
              <button type="button" className="send-btn" title="停止生成" onClick={() => void chat.cancel()}>
                <Square size={12} fill="currentColor" />
              </button>
            ) : (
              <button type="button" className="send-btn" disabled={!canSend} title="发送（Enter）" onClick={() => void submit()}>
                <ArrowUp size={16} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}