"use client";

import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import type { CloudAttachmentView, CloudConversationSummary, CloudHistoryMessage } from "@myagent/protocol-sdk";
import { cloudApi } from "./cloud-api";
import { streamCloudChat } from "./cloud-ai";

export interface CloudChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  /** 实际应答的模型 id（来自云网关目录） */
  modelId?: string | null;
  createdAt?: number;
  attachments?: CloudAttachmentView[];
  /** 本地乐观消息；服务端历史回来后会被稳定 id 替换。 */
  pending?: boolean;
}

/**
 * 等待发送队列里的消息。
 *
 * 产品语义与桌面端 / 移动端一致：回复进行中按回车不打断本轮，而是进入等待区；
 * 本轮收敛（正常结束或被手动停止）后立刻按 FIFO 自动发出队首。
 */
export interface QueuedCloudMessage {
  id: string;
  text: string;
  createdAt: number;
}

let seq = 0;
const nextId = () => `local-${Date.now().toString(36)}-${(seq++).toString(36)}`;

function toChatMessage(message: CloudHistoryMessage): CloudChatMessage {
  return {
    id: message.id,
    role: message.role,
    content: message.content,
    modelId: message.modelId,
    createdAt: message.createdAt,
    attachments: message.attachments,
    pending: false
  };
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException ? err.name === "AbortError" : err instanceof Error && err.name === "AbortError";
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("已取消", "AbortError"));
      return;
    }
    const timer = window.setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(new DOMException("已取消", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** 合并最新一页云端历史，同时保留已经向前加载的旧消息和尚未落库的流式回答。 */
function mergeLatestPage(
  current: CloudChatMessage[],
  incoming: CloudChatMessage[],
  optimisticUserId: string,
  assistantId: string,
  answerPersisted: boolean,
  knownServerIds: Set<string>
): CloudChatMessage[] {
  const incomingIds = new Set(incoming.map((message) => message.id));
  const older = current.filter(
    (message) => message.id !== optimisticUserId && !message.pending && !incomingIds.has(message.id)
  );
  const merged = [...older, ...incoming];

  const optimisticUser = current.find((message) => message.id === optimisticUserId && message.pending);
  const optimisticSaved = Boolean(
    optimisticUser &&
      incoming.some(
        (message) =>
          message.role === "user" &&
          message.content === optimisticUser.content &&
          !knownServerIds.has(message.id)
      )
  );
  if (optimisticUser && !optimisticSaved) {
    merged.push(optimisticUser);
  }
  if (!answerPersisted) {
    const assistant = current.find((message) => message.id === assistantId);
    if (assistant && !merged.some((message) => message.id === assistant.id)) merged.push(assistant);
  }

  const seen = new Set<string>();
  return merged.filter((message) => {
    if (seen.has(message.id)) return false;
    seen.add(message.id);
    return true;
  });
}

/** 网页端对话状态：云端会话列表、历史分页、续聊与流式生成。 */
export function useCloudChat(modelId: string, signedIn = false) {
  const [messages, setMessages] = useState<CloudChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [queuedMessages, setQueuedMessages] = useState<QueuedCloudMessage[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const [conversations, setConversations] = useState<CloudConversationSummary[]>([]);
  const [archivedConversations, setArchivedConversations] = useState<CloudConversationSummary[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  const [loadingConversations, setLoadingConversations] = useState(false);
  const [loadingMoreConversations, setLoadingMoreConversations] = useState(false);
  const [hasMoreConversations, setHasMoreConversations] = useState(false);
  const [loadingArchived, setLoadingArchived] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasMoreHistory, setHasMoreHistory] = useState(false);
  const [historyError, setHistoryError] = useState<{ message: string; scope: "initial" | "older" } | null>(null);
  const [conversationsError, setConversationsError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const authRef = useRef(signedIn);
  authRef.current = signedIn;

  const messagesRef = useRef<CloudChatMessage[]>(messages);
  messagesRef.current = messages;
  const modelRef = useRef(modelId);
  modelRef.current = modelId;
  const queuedRef = useRef<QueuedCloudMessage[]>(queuedMessages);
  queuedRef.current = queuedMessages;

  const activeIdRef = useRef<string | null>(null);
  const epochRef = useRef(0);
  const runIdRef = useRef(0);
  const runRef = useRef<{ id: number; epoch: number; controller: AbortController } | null>(null);
  const loadingRunRef = useRef(false);
  /** 本轮收敛后自动发送等待队列的入口（在 startRun 之后才定义，用 ref 打通顺序） */
  const flushQueueRef = useRef<(() => void) | null>(null);

  const updateQueue = useCallback((updater: (queue: QueuedCloudMessage[]) => QueuedCloudMessage[]) => {
    const next = updater(queuedRef.current);
    queuedRef.current = next;
    setQueuedMessages(next);
  }, []);

  const historyAbortRef = useRef<AbortController | null>(null);
  const loadingHistoryRef = useRef(false);
  const loadingOlderRef = useRef(false);
  const historyRevision = useRef(0);
  const nextHistoryCursorRef = useRef<string | null>(null);

  const listSeqRef = useRef(0);
  const listCursorRef = useRef<string | null>(null);
  const archivedSeqRef = useRef(0);

  const refreshConversations = useCallback(async (options: { silent?: boolean } = {}) => {
    if (!authRef.current) return;
    const seq = ++listSeqRef.current;
    if (!options.silent) setLoadingConversations(true);
    setConversationsError(null);
    try {
      const page = await cloudApi.historyConversations({ limit: 50 });
      if (!mountedRef.current || seq !== listSeqRef.current || !authRef.current) return;
      setConversations(page.conversations);
      setHasMoreConversations(page.hasMore);
      listCursorRef.current = page.nextCursor;
    } catch (err) {
      if (!mountedRef.current || seq !== listSeqRef.current || !authRef.current) return;
      setConversationsError(errorMessage(err, "云端会话列表加载失败"));
    } finally {
      if (mountedRef.current && seq === listSeqRef.current) {
        setLoadingConversations(false);
        setLoadingMoreConversations(false);
      }
    }
  }, []);

  const loadMoreConversations = useCallback(async () => {
    const cursor = listCursorRef.current;
    if (!authRef.current || !cursor || loadingMoreConversations || loadingConversations) return;
    const seq = listSeqRef.current;
    setLoadingMoreConversations(true);
    try {
      const page = await cloudApi.historyConversations({ limit: 50, cursor });
      if (!mountedRef.current || seq !== listSeqRef.current || !authRef.current) return;
      setConversations((prev) => {
        const known = new Set(prev.map((item) => item.id));
        return [...prev, ...page.conversations.filter((item) => !known.has(item.id))];
      });
      setHasMoreConversations(page.hasMore);
      listCursorRef.current = page.nextCursor;
    } catch (err) {
      if (mountedRef.current && seq === listSeqRef.current) {
        setConversationsError(errorMessage(err, "更早会话加载失败"));
      }
    } finally {
      if (mountedRef.current && seq === listSeqRef.current) setLoadingMoreConversations(false);
    }
  }, [loadingConversations, loadingMoreConversations]);

  const refreshArchivedConversations = useCallback(async () => {
    if (!authRef.current) return;
    const seq = ++archivedSeqRef.current;
    setLoadingArchived(true);
    try {
      const page = await cloudApi.historyConversations({ limit: 50, archived: true });
      if (!mountedRef.current || seq !== archivedSeqRef.current || !authRef.current) return;
      setArchivedConversations(page.conversations);
    } catch (err) {
      if (mountedRef.current && seq === archivedSeqRef.current && authRef.current) {
        setConversationsError(errorMessage(err, "归档会话加载失败"));
      }
    } finally {
      if (mountedRef.current && seq === archivedSeqRef.current) setLoadingArchived(false);
    }
  }, []);

  const resetChat = useCallback(() => {
    epochRef.current += 1;
    runIdRef.current += 1;
    runRef.current?.controller.abort();
    runRef.current = null;
    historyAbortRef.current?.abort();
    historyAbortRef.current = null;

    activeIdRef.current = null;
    loadingRunRef.current = false;
    loadingHistoryRef.current = false;
    loadingOlderRef.current = false;
    nextHistoryCursorRef.current = null;

    setActiveConversationId(null);
    setMessages([]);
    setInput("");
    // 新建 / 退出登录：上一段对话的等待队列不再有意义
    updateQueue(() => []);
    setError(null);
    setIsLoading(false);
    setLoadingHistory(false);
    setLoadingOlder(false);
    setHasMoreHistory(false);
    setHistoryError(null);
  }, [updateQueue]);

  const selectConversation = useCallback(async (conversationId: string) => {
    if (!authRef.current || !conversationId) return;

    const epoch = ++epochRef.current;
    runIdRef.current += 1;
    runRef.current?.controller.abort();
    runRef.current = null;
    historyAbortRef.current?.abort();

    activeIdRef.current = conversationId;
    nextHistoryCursorRef.current = null;
    loadingRunRef.current = false;
    loadingHistoryRef.current = true;
    loadingOlderRef.current = false;

    setActiveConversationId(conversationId);
    setMessages([]);
    setInput("");
    // 切换会话：等待队列属于上一段对话，直接丢弃
    updateQueue(() => []);
    setError(null);
    setIsLoading(false);
    setLoadingHistory(true);
    setLoadingOlder(false);
    setHasMoreHistory(false);
    setHistoryError(null);

    const controller = new AbortController();
    historyAbortRef.current = controller;
    try {
      const page = await cloudApi.historyMessages(conversationId, { limit: 100, signal: controller.signal });
      if (!mountedRef.current || epoch !== epochRef.current || activeIdRef.current !== conversationId) return;
      historyRevision.current = page.historyRevision ?? 0;
      setMessages(page.messages.map(toChatMessage));
      setHasMoreHistory(page.hasMore);
      nextHistoryCursorRef.current = page.nextCursor;
    } catch (err) {
      if (!mountedRef.current || epoch !== epochRef.current || isAbortError(err)) return;
      if (activeIdRef.current === conversationId) {
        setHistoryError({ message: errorMessage(err, "云端历史加载失败"), scope: "initial" });
      }
    } finally {
      if (mountedRef.current && epoch === epochRef.current) {
        loadingHistoryRef.current = false;
        setLoadingHistory(false);
        if (historyAbortRef.current === controller) historyAbortRef.current = null;
      }
    }
  }, [updateQueue]);

  const loadOlder = useCallback(async () => {
    const conversationId = activeIdRef.current;
    const cursor = nextHistoryCursorRef.current;
    if (
      !conversationId ||
      !cursor ||
      loadingOlderRef.current ||
      loadingHistoryRef.current ||
      loadingRunRef.current
    ) {
      return;
    }
    const epoch = epochRef.current;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    try {
      const page = await cloudApi.historyMessages(conversationId, { limit: 100, before: cursor });
      if (
        !mountedRef.current ||
        epoch !== epochRef.current ||
        activeIdRef.current !== conversationId
      ) {
        return;
      }
      setHistoryError(null);
      if (historyRevision.current !== (page.historyRevision ?? 0)) {
        await selectConversation(conversationId);
        return;
      }
      const older = page.messages.map(toChatMessage);
      setMessages((prev) => {
        const known = new Set(prev.map((message) => message.id));
        return [...older.filter((message) => !known.has(message.id)), ...prev];
      });
      setHasMoreHistory(page.hasMore);
      nextHistoryCursorRef.current = page.nextCursor;
    } catch (err) {
      if (mountedRef.current && epoch === epochRef.current && activeIdRef.current === conversationId) {
        setHistoryError({ message: errorMessage(err, "更早消息加载失败"), scope: "older" });
      }
    } finally {
      if (mountedRef.current && epoch === epochRef.current) {
        loadingOlderRef.current = false;
        setLoadingOlder(false);
      }
    }
  }, [selectConversation]);

  const renameConversation = useCallback(async (conversationId: string, title: string) => {
    const normalized = title.trim();
    if (!normalized) throw new Error("会话标题不能为空");
    await cloudApi.renameConversation(conversationId, normalized);
    const update = (item: CloudConversationSummary) => (item.id === conversationId ? { ...item, title: normalized } : item);
    setConversations((prev) => prev.map(update));
    setArchivedConversations((prev) => prev.map(update));
  }, []);

  const archiveConversation = useCallback(
    async (conversationId: string, archived = true) => {
      await cloudApi.archiveConversation(conversationId, archived);
      if (archived && activeIdRef.current === conversationId) resetChat();
      setConversations((prev) => prev.filter((item) => item.id !== conversationId));
      setArchivedConversations((prev) => prev.filter((item) => item.id !== conversationId));
      void refreshConversations({ silent: true });
      void refreshArchivedConversations();
    },
    [refreshArchivedConversations, refreshConversations, resetChat]
  );

  const deleteConversation = useCallback(
    async (conversationId: string) => {
      await cloudApi.deleteConversation(conversationId);
      if (activeIdRef.current === conversationId) resetChat();
      setConversations((prev) => prev.filter((item) => item.id !== conversationId));
      setArchivedConversations((prev) => prev.filter((item) => item.id !== conversationId));
      void refreshConversations({ silent: true });
      void refreshArchivedConversations();
    },
    [refreshArchivedConversations, refreshConversations, resetChat]
  );

  const startRun = useCallback(
    async (text: string, optimisticUserId: string): Promise<boolean> => {
      const model = modelRef.current;
      if (!model) {
        setError(new Error("请先选择一个模型"));
        return false;
      }
      if (loadingRunRef.current || loadingHistoryRef.current || !authRef.current) return false;

      const epoch = epochRef.current;
      const targetConversationId = activeIdRef.current;
      const knownServerIds = new Set(
        messagesRef.current.filter((message) => !message.pending).map((message) => message.id)
      );
      const assistantId = nextId();
      const controller = new AbortController();
      const runId = ++runIdRef.current;
      runRef.current = { id: runId, epoch, controller };
      loadingRunRef.current = true;
      setIsLoading(true);
      setError(null);
      setHistoryError(null);
      setMessages((prev) => [...prev, { id: assistantId, role: "assistant", content: "", modelId: model, pending: true }]);

      const bindConversation = (conversationId: string | null) => {
        if (!conversationId || epoch !== epochRef.current || !mountedRef.current) return;
        if (!activeIdRef.current) {
          activeIdRef.current = conversationId;
          setActiveConversationId(conversationId);
        }
        void refreshConversations({ silent: true });
      };

      try {
        const result = await streamCloudChat({
          model,
          // persist 模式只取最后一条 user；完整上下文由服务端从云端历史读取。
          messages: [{ role: "user", content: text }],
          persist: true,
          conversationId: targetConversationId,
          // 乐观用户消息 id 在重试时复用，作为服务端幂等键，避免网络重试产生重复用户消息。
          clientMessageId: optimisticUserId,
          signal: controller.signal,
          onConversationId: bindConversation,
          onDelta: (delta) => {
            if (runRef.current?.id !== runId || epoch !== epochRef.current) return;
            setMessages((prev) => prev.map((message) => (message.id === assistantId ? { ...message, content: message.content + delta } : message)));
          }
        });
        bindConversation(result.conversationId);
        const serverConversationId = result.conversationId || activeIdRef.current;

        // 助手消息在服务端流结束后异步落库；短暂轮询，成功后用稳定历史 id 替换乐观消息。
        if (serverConversationId && !controller.signal.aborted && epoch === epochRef.current) {
          const delays = [350, 500, 800];
          for (let attempt = 0; attempt < delays.length; attempt += 1) {
            await abortableDelay(delays[attempt], controller.signal);
            // 会话已切走：消息早就被服务端受理，不当作「未发出」处理
            if (epoch !== epochRef.current) return true;
            let page: CloudHistoryMessage[];
            try {
              const historyPage = await cloudApi.historyMessages(serverConversationId, {
                limit: 100,
                signal: controller.signal
              });
              page = historyPage.messages;
            } catch (err) {
              if (isAbortError(err)) throw err;
              break; // 历史补拉失败不影响已生成的回答，保留下方流式内容。
            }
            if (epoch !== epochRef.current) return true;

            let savedUserIndex = -1;
            for (let index = page.length - 1; index >= 0; index -= 1) {
              const message = page[index];
              if (message.role === "user" && message.content === text && !knownServerIds.has(message.id)) {
                savedUserIndex = index;
                break;
              }
            }
            const answerPersisted =
              savedUserIndex >= 0 &&
              page
                .slice(savedUserIndex + 1)
                .some((message) => message.role === "assistant" && Boolean(message.content.trim()));
            const incoming = page.map(toChatMessage);
            setMessages((current) =>
              mergeLatestPage(current, incoming, optimisticUserId, assistantId, answerPersisted, knownServerIds)
            );
            if (answerPersisted) break;
            if (attempt === delays.length - 1) {
              // 异步落库仍未可见：保留流式回答，下次打开会话会重新读取云端权威历史。
              break;
            }
          }
        }
        void refreshConversations({ silent: true });
        return true;
      } catch (err) {
        if (runRef.current?.id !== runId || epoch !== epochRef.current) return false;
        if (!controller.signal.aborted) {
          setError(new Error(errorMessage(err, "模型服务暂时不可用")));
        }
        // 不自动重试，也不额外调用接口保存用户消息：服务端已在请求开始时落库。
        setMessages((prev) =>
          prev.filter((message) => message.id !== assistantId || message.content.length > 0)
        );
        void refreshConversations({ silent: true });
        return true;
      } finally {
        if (mountedRef.current && runRef.current?.id === runId) {
          runRef.current = null;
          loadingRunRef.current = false;
          setIsLoading(false);
        }
        // 本轮收敛（正常结束或被手动停止）后立刻发出等待队列里的下一条
        if (mountedRef.current && epoch === epochRef.current && authRef.current) {
          window.setTimeout(() => flushQueueRef.current?.(), 0);
        }
      }
    },
    [refreshConversations]
  );

  const handleInputChange = useCallback((e: ChangeEvent<HTMLTextAreaElement>) => {
    setInput(e.target.value);
  }, []);

  /** 发送一条真实消息：先落乐观用户消息，再开一轮生成 */
  const submitText = useCallback(
    async (text: string) => {
      const optimisticUser: CloudChatMessage = {
        id: nextId(),
        role: "user",
        content: text,
        createdAt: Date.now(),
        pending: true
      };
      setMessages((prev) => [...prev, optimisticUser]);
      return startRun(text, optimisticUser.id);
    },
    [startRun]
  );

  /** 本轮收敛后取出队首消息直接发送（手动停止也是同一个入口） */
  const flushQueue = useCallback(() => {
    if (loadingRunRef.current || loadingHistoryRef.current || !authRef.current) return;
    const [next, ...rest] = queuedRef.current;
    if (!next) return;
    updateQueue(() => rest);
    void submitText(next.text).then((accepted) => {
      // 没真正开跑（模型未选 / 历史加载中）时把它放回队首，等下次就绪再试
      if (!accepted) updateQueue((queue) => [next, ...queue]);
    });
  }, [submitText, updateQueue]);

  flushQueueRef.current = flushQueue;

  const handleSubmit = useCallback(
    async (e?: FormEvent) => {
      e?.preventDefault();
      const text = input.trim();
      if (!text || loadingHistoryRef.current || !authRef.current) return;
      if (!modelRef.current) {
        setError(new Error("请先选择一个模型"));
        return;
      }
      setInput("");
      // 回复进行中按回车不打断本轮（只有点停止才会停），先把消息放进等待区
      if (loadingRunRef.current) {
        updateQueue((queue) => [...queue, { id: nextId(), text, createdAt: Date.now() }]);
        return;
      }
      await submitText(text);
    },
    [input, submitText, updateQueue]
  );

  const removeQueuedMessage = useCallback(
    (id: string) => {
      updateQueue((queue) => queue.filter((item) => item.id !== id));
    },
    [updateQueue]
  );

  const reload = useCallback(() => {
    if (loadingRunRef.current || loadingHistoryRef.current) return;
    const current = messagesRef.current;
    const lastUserIndex = current.map((message) => message.role).lastIndexOf("user");
    if (lastUserIndex < 0) {
      // 没有可重发的消息时，重试按钮用于重新加载失败的历史页。
      if (activeIdRef.current) void selectConversation(activeIdRef.current);
      return;
    }
    const history = current.slice(0, lastUserIndex + 1);
    const lastUser = history[lastUserIndex];
    setMessages(history);
    setError(null);
    void startRun(lastUser.content, lastUser.id);
  }, [selectConversation, startRun]);

  const stop = useCallback(() => {
    // 只打断本轮生成：已生成内容与等待队列都保留，本轮收敛后会立刻发出队首
    runRef.current?.controller.abort();
  }, []);

  const newConversation = useCallback(() => {
    resetChat();
  }, [resetChat]);

  // 登录后拉取首屏；退出或凭证失效时使所有在途请求失效并清空网页内云端数据。
  useEffect(() => {
    authRef.current = signedIn;
    if (!signedIn) {
      listSeqRef.current += 1;
      archivedSeqRef.current += 1;
      setConversations([]);
      setArchivedConversations([]);
      setConversationsError(null);
      setHasMoreConversations(false);
      setLoadingConversations(false);
      setLoadingMoreConversations(false);
      setLoadingArchived(false);
      listCursorRef.current = null;
      resetChat();
      return;
    }
    void refreshConversations();
  }, [signedIn, refreshConversations, resetChat]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
      runRef.current?.controller.abort();
      historyAbortRef.current?.abort();
    };
  }, []);

  const activeConversation =
    conversations.find((item) => item.id === activeConversationId) ??
    archivedConversations.find((item) => item.id === activeConversationId) ??
    null;

  return {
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
    clear: newConversation,
    conversations,
    archivedConversations,
    activeConversation,
    activeConversationId,
    loadingConversations,
    loadingMoreConversations,
    hasMoreConversations,
    loadingArchived,
    conversationsError,
    loadingHistory,
    loadingOlder,
    hasMoreHistory,
    historyError,
    loadOlder,
    loadMoreConversations,
    refreshConversations,
    refreshArchivedConversations,
    selectConversation,
    newConversation,
    renameConversation,
    archiveConversation,
    deleteConversation
  };
}
