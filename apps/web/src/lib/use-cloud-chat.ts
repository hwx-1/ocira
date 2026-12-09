"use client";

import { useCallback, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { streamCloudChat } from "./cloud-ai";

export interface CloudChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  /** 实际应答的模型 id（来自云网关目录） */
  modelId?: string;
}

let seq = 0;
const nextId = () => `m${Date.now().toString(36)}${(seq++).toString(36)}`;

/** 网页端对话状态：只走云网关，不接触任何本机引擎 / 设备 */
export function useCloudChat(modelId: string) {
  const [messages, setMessages] = useState<CloudChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const messagesRef = useRef<CloudChatMessage[]>(messages);
  messagesRef.current = messages;
  const modelRef = useRef(modelId);
  modelRef.current = modelId;

  const run = useCallback(async (history: CloudChatMessage[]) => {
    const model = modelRef.current;
    if (!model) {
      setError(new Error("请先选择一个模型"));
      return;
    }
    const assistantId = nextId();
    setMessages([...history, { id: assistantId, role: "assistant", content: "", modelId: model }]);
    setIsLoading(true);
    setError(null);

    const controller = new AbortController();
    abortRef.current = controller;
    try {
      await streamCloudChat({
        model,
        messages: history.map(({ role, content }) => ({ role, content })),
        signal: controller.signal,
        onDelta: (delta) =>
          setMessages((prev) => prev.map((m) => (m.id === assistantId ? { ...m, content: m.content + delta } : m)))
      });
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(err instanceof Error ? err : new Error(String(err)));
        // 半句话都没生成时不要留下空气泡
        setMessages((prev) => prev.filter((m) => m.id !== assistantId || m.content.length > 0));
      }
    } finally {
      setIsLoading(false);
      abortRef.current = null;
    }
  }, []);

  const handleInputChange = useCallback((e: ChangeEvent<HTMLTextAreaElement>) => {
    setInput(e.target.value);
  }, []);

  const handleSubmit = useCallback(
    async (e?: FormEvent) => {
      e?.preventDefault();
      const text = input.trim();
      if (!text || isLoading) return;
      setInput("");
      const history: CloudChatMessage[] = [...messagesRef.current, { id: nextId(), role: "user", content: text }];
      setMessages(history);
      await run(history);
    },
    [input, isLoading, run]
  );

  const reload = useCallback(() => {
    const current = messagesRef.current;
    const lastUserIndex = current.map((m) => m.role).lastIndexOf("user");
    if (lastUserIndex < 0 || isLoading) return;
    const history = current.slice(0, lastUserIndex + 1);
    setMessages(history);
    void run(history);
  }, [isLoading, run]);

  const stop = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const clear = useCallback(() => {
    abortRef.current?.abort();
    setMessages([]);
    setError(null);
  }, []);

  return { messages, input, handleInputChange, handleSubmit, isLoading, stop, error, reload, clear };
}
