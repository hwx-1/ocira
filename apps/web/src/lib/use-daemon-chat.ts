"use client";

import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent, type RefObject } from "react";
import type { AgentRpcClient } from "./cloud-client";

export interface DaemonChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  /** 本条回复实际命中的逻辑模型（由 Daemon chat.done 事件回填） */
  usedModelId?: string;
  /** true 表示所选模型故障后发生了自动降级 */
  fellBack?: boolean;
}

interface DaemonChatOptions {
  preferredModelId?: string;
  strict: boolean;
}

/**
 * 对话推理全部经 Daemon 模型池路由（核壳分离基线）：
 * chat.send RPC + chat.delta / chat.done / chat.error 事件流。
 * 对外暴露与 ai/react useChat 相近的接口，便于 UI 复用。
 */
export function useDaemonChat(
  clientRef: RefObject<AgentRpcClient | null>,
  connected: boolean,
  options: DaemonChatOptions
) {
  const [messages, setMessages] = useState<DaemonChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const chatIdRef = useRef<string | null>(null);
  const assistantIdRef = useRef<string | null>(null);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  useEffect(() => {
    const client = clientRef.current;
    if (!client || !connected) return;

    const unsub = client.onEvent((ev) => {
      if (ev.type === "chat.delta" && ev.chatId === chatIdRef.current) {
        setMessages((prev) =>
          prev.map((m) => (m.id === assistantIdRef.current ? { ...m, content: m.content + ev.delta } : m))
        );
      } else if (ev.type === "chat.done" && ev.chatId === chatIdRef.current) {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === assistantIdRef.current
              ? { ...m, usedModelId: ev.logicalModelId || undefined, fellBack: ev.fellBack }
              : m
          )
        );
        chatIdRef.current = null;
        setIsLoading(false);
      } else if (ev.type === "chat.error" && ev.chatId === chatIdRef.current) {
        setError(new Error(ev.message));
        setMessages((prev) => prev.filter((m) => !(m.id === assistantIdRef.current && !m.content)));
        chatIdRef.current = null;
        setIsLoading(false);
      }
    });
    return () => {
      unsub();
    };
  }, [clientRef, connected]);

  // 连接断开时终止进行中的请求状态，避免 UI 永远转圈
  useEffect(() => {
    if (!connected && isLoading) {
      setError(new Error("与云端引擎的连接已断开，请重连后重试"));
      setIsLoading(false);
      chatIdRef.current = null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected]);

  const send = useCallback(
    async (text: string, historyOverride?: DaemonChatMessage[]) => {
      const client = clientRef.current;
      if (!client || !connected) {
        setError(new Error("云端引擎未连接，请先在「账号与设备」页登录云端账号"));
        return;
      }

      const userMsg: DaemonChatMessage = { id: `u_${Date.now()}`, role: "user", content: text };
      const assistantId = `a_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      assistantIdRef.current = assistantId;

      const history = [...(historyOverride ?? messagesRef.current).filter((m) => m.content), userMsg].map((m) => ({
        role: m.role,
        content: m.content
      }));

      setMessages((prev) => [...prev, userMsg, { id: assistantId, role: "assistant", content: "" }]);
      setError(null);
      setIsLoading(true);

      try {
        const { chatId } = await client.sendChat({
          messages: history,
          preferredModelId: optionsRef.current.preferredModelId || undefined,
          strict: optionsRef.current.strict
        });
        chatIdRef.current = chatId;
      } catch (err) {
        setError(err instanceof Error ? err : new Error(String((err as { message?: string })?.message ?? err)));
        setMessages((prev) => prev.filter((m) => m.id !== assistantId));
        setIsLoading(false);
      }
    },
    [clientRef, connected]
  );

  const handleSubmit = useCallback(
    (e?: FormEvent) => {
      e?.preventDefault();
      const text = input.trim();
      if (!text || isLoading) return;
      setInput("");
      void send(text);
    },
    [input, isLoading, send]
  );

  const handleInputChange = useCallback((e: ChangeEvent<HTMLTextAreaElement>) => {
    setInput(e.target.value);
  }, []);

  const stop = useCallback(() => {
    const chatId = chatIdRef.current;
    if (chatId) {
      clientRef.current?.cancelChat(chatId).catch(() => {});
    }
    setIsLoading(false);
  }, [clientRef]);

  const reload = useCallback(() => {
    if (isLoading) return;
    const current = messagesRef.current;
    const lastUser = [...current].reverse().find((m) => m.role === "user");
    if (!lastUser) return;
    const idx = current.findIndex((m) => m.id === lastUser.id);
    const truncated = idx >= 0 ? current.slice(0, idx) : current;
    setMessages(truncated);
    setError(null);
    void send(lastUser.content, truncated);
  }, [isLoading, send]);

  const clear = useCallback(() => {
    chatIdRef.current = null;
    assistantIdRef.current = null;
    setMessages([]);
    setError(null);
    setIsLoading(false);
  }, []);

  return { messages, input, handleInputChange, handleSubmit, isLoading, stop, error, reload, clear };
}