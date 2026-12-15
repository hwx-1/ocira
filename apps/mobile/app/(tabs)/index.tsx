import { randomUUID } from "expo-crypto";
import { buildDesktopChatParams } from "@/lib/desktop-chat-message";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Image,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  View
} from "react-native";
import {
  Brain,
  Check,
  ChevronDown,
  CircleAlert,
  Copy,
  FileEdit,
  FileText,
  Folder,
  Laptop,
  ListChecks,
  Menu,
  MessageSquare,
  Monitor,
  MoreHorizontal,
  RefreshCw,
  Share2,
  ShieldCheck,
  Smartphone,
  SquarePen,
  ThumbsDown,
  ThumbsUp,
  X
} from "lucide-react-native";
import { ApprovalSheet } from "@/components/ApprovalSheet";
import {
  CircleButton,
  ComposerAttachTray,
  FilterChips,
  ListRow,
  PillComposer,
  PillGroup,
  SectionLabel,
  TopBar
} from "@/components/ChatChrome";
import { Markdown } from "@/components/Markdown";
import { NewTaskSheet } from "@/components/NewTaskSheet";
import { ThinkingBlock, TypewriterCursor } from "@/components/ThinkingBlock";
import { HistoryImage } from "@/components/HistoryImage";
import { Appear, Banner, Button, PressableScale, Screen, Sheet, StatusDot } from "@/components/ui";
import { ensureUploadedImages, type PickedImage } from "@/lib/attachments";
import {
  canFlushChatQueue,
  createQueuedChatSend,
  enqueueChatSend,
  queuedChatSendLabel,
  removeChatSend,
  takeNextChatSend,
  type QueuedChatSend
} from "@/lib/chat-queue";
import { basename, formatRelativeTime, isTaskActive } from "@/lib/format";
import { prefs } from "@/lib/storage";
import { splitThinkContent, takeTypewriterStep } from "@/lib/stream-text";
import type { ChatHistoryMessage, CloudAttachmentView } from "@/lib/types";
import { useVoiceInput } from "@/lib/use-voice-input";
import { composeMessageWithFiles, formatFileSize } from "@/lib/voice-text";
import {
  captureImageFromCamera,
  pickFilesFromDevice,
  pickImagesFromLibrary,
  type PickedFile
} from "@/lib/voice";
import { useChat } from "@/state/chat";
import { useDrawer } from "@/state/drawer";
import { useRemote } from "@/state/remote";
import { useSession } from "@/state/session";
import { useTheme } from "@/theme/ThemeProvider";
import { pressScale, radius, spacing, typeScale } from "@/theme/tokens";

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  thinking?: string;
  thinkingDurationMs?: number;
  error?: string;
  images?: string[];
  files?: Array<{ name: string; size: number }>;
  modelId?: string;
  createdAt?: number;
  /** 云端历史消息的图片/文件附件（短时签名 URL，只读展示） */
  attachments?: CloudAttachmentView[];
}

/** 加载更早消息时按 id 去重，避免游标重叠造成重复气泡。 */
function mergeMessagePages(older: ChatMessage[], current: ChatMessage[]): ChatMessage[] {
  const seen = new Set(current.map((message) => message.id));
  const prefix = older.filter((message) => {
    if (seen.has(message.id)) return false;
    seen.add(message.id);
    return true;
  });
  return [...prefix, ...current];
}

const DEFAULT_MODEL_ID = "deepseek-v4.1-flash";
const LAST_CHAT_MODEL_PREF = "last-chat-model-id";
/** 桌面对话取消的兜底超时：daemon 未及时回 chat.done 时也要收敛 streaming */
const CANCEL_WATCHDOG_MS = 1500;

function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === "AbortError" || /abort/i.test(err.message));
}

function toChatMessage(message: ChatHistoryMessage): ChatMessage | null {
  if (message.role === "system") return null;
  if (message.role === "assistant") {
    const parsed = splitThinkContent(message.content);
    return {
      id: message.id,
      role: message.role,
      content: parsed.content,
      thinking: parsed.thinking || undefined,
      modelId: message.modelId ?? undefined,
      createdAt: message.createdAt,
      attachments: message.attachments
    };
  }
  return {
    id: message.id,
    role: message.role,
    content: message.content,
    modelId: message.modelId ?? undefined,
    createdAt: message.createdAt,
    attachments: message.attachments
  };
}

function greetingPrefix(): string {
  const hour = new Date().getHours();
  if (hour < 6) return "夜深了";
  if (hour < 12) return "早上好";
  if (hour < 14) return "中午好";
  if (hour < 18) return "下午好";
  return "晚上好";
}

export default function HomeChatScreen() {
  const router = useRouter();
  const { theme } = useTheme();
  const { api, session } = useSession();
  const { openDrawer } = useDrawer();
  const { activeId, openSeq, open, bind, conversations, refresh: refreshConversations } = useChat();
  const { active, peerOnline, protocol, tasks, approvals, projects, capabilities, request, subscribeEvents, startTask, uploadAttachment } = useRemote();

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [chatImages, setChatImages] = useState<PickedImage[]>([]);
  const [chatFiles, setChatFiles] = useState<PickedFile[]>([]);
  const [streaming, setStreaming] = useState(false);
  /** 对话进行中按回车/发送排队的消息，本轮回复结束（含用户手动停止）后立刻按 FIFO 发送 */
  const [queuedSends, setQueuedSends] = useState<QueuedChatSend[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [modelId, setModelId] = useState("");
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasOlderMessages, setHasOlderMessages] = useState(false);
  const [olderCursor, setOlderCursor] = useState<string | null>(null);

  const [target, setTarget] = useState<"cloud" | "desktop">("cloud");
  const [desktopMode, setDesktopMode] = useState<"task" | "chat">("task");
  const [desktopWorkspace, setDesktopWorkspace] = useState("");
  const [desktopSessionId, setDesktopSessionId] = useState<string | null>(null);
  const [desktopPickerOpen, setDesktopPickerOpen] = useState(false);

  const [deviceExpanded, setDeviceExpanded] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [approvalSheetOpen, setApprovalSheetOpen] = useState(false);
  const [newTaskOpen, setNewTaskOpen] = useState(false);

  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [feedbackMap, setFeedbackMap] = useState<Record<string, "up" | "down">>({});

  const listRef = useRef<FlatList<ChatMessage>>(null);
  const abortRef = useRef<AbortController | null>(null);
  const desktopChatIdRef = useRef<string | null>(null);
  const desktopAssistantIdRef = useRef<string | null>(null);
  const pendingDesktopSendRef = useRef(false);
  const cancelWatchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const earlyDesktopEventsRef = useRef<Array<Record<string, unknown>>>([]);
  const activeIdRef = useRef<string | null>(activeId);
  activeIdRef.current = activeId;
  const queuedSendsRef = useRef<QueuedChatSend[]>([]);
  const streamingRef = useRef(false);
  streamingRef.current = streaming;

  /** 队列状态与 ref 同步，供异步回调（流结束、停止）读到最新值 */
  const updateQueue = useCallback((updater: (queue: QueuedChatSend[]) => QueuedChatSend[]) => {
    const next = updater(queuedSendsRef.current);
    queuedSendsRef.current = next;
    setQueuedSends(next);
  }, []);
  const clearQueue = useCallback(() => updateQueue(() => []), [updateQueue]);
  const lastHandledOpenSeqRef = useRef(0);
  const conversationCacheRef = useRef<Map<string, ChatMessage[]>>(new Map());
  const requestSeqRef = useRef(0);
  const messageSeqRef = useRef(0);
  const typewriterRef = useRef<{
    messageId: string | null;
    thinkingQueue: string;
    contentQueue: string;
    streamFinished: boolean;
    thinkingStartedAt: number | null;
    thinkingFinished: boolean;
    timer: ReturnType<typeof setInterval> | null;
    onDrained: (() => void) | null;
  }>({
    messageId: null,
    thinkingQueue: "",
    contentQueue: "",
    streamFinished: false,
    thinkingStartedAt: null,
    thinkingFinished: false,
    timer: null,
    onDrained: null
  });

  const resetTypewriter = useCallback(() => {
    const tw = typewriterRef.current;
    if (tw.timer) {
      clearInterval(tw.timer);
      tw.timer = null;
    }
    tw.messageId = null;
    tw.thinkingQueue = "";
    tw.contentQueue = "";
    tw.streamFinished = false;
    tw.thinkingStartedAt = null;
    tw.thinkingFinished = false;
    tw.onDrained = null;
  }, []);

  /**
   * 停止 / 中断时把打字机缓冲里「已经收到但还没渲染完」的增量一次性写进消息，
   * 保证「停止只停运行，AI 已经生成的内容不丢」。
   */
  const flushTypewriter = useCallback(() => {
    const tw = typewriterRef.current;
    const messageId = tw.messageId;
    const thinking = tw.thinkingQueue;
    const content = tw.contentQueue;
    if (tw.timer) {
      clearInterval(tw.timer);
      tw.timer = null;
    }
    let durationMs: number | undefined;
    if (content && !tw.thinkingFinished && tw.thinkingStartedAt) {
      tw.thinkingFinished = true;
      durationMs = Math.max(1000, Date.now() - tw.thinkingStartedAt);
    }
    tw.messageId = null;
    tw.thinkingQueue = "";
    tw.contentQueue = "";
    tw.streamFinished = false;
    tw.thinkingStartedAt = null;
    tw.thinkingFinished = false;
    tw.onDrained = null;
    if (!messageId || (!thinking && !content)) return;
    setMessages((prev) =>
      prev.map((m) =>
        m.id === messageId
          ? {
              ...m,
              ...(thinking ? { thinking: (m.thinking ?? "") + thinking } : {}),
              ...(content ? { content: m.content + content } : {}),
              ...(durationMs !== undefined && !m.thinkingDurationMs ? { thinkingDurationMs: durationMs } : {})
            }
          : m
      )
    );
  }, []);

  const beginTypewriter = useCallback(
    (messageId: string) => {
      resetTypewriter();
      const tw = typewriterRef.current;
      tw.messageId = messageId;
      tw.thinkingStartedAt = Date.now();
      tw.timer = setInterval(() => {
        if (tw.messageId !== messageId) return;

        if (tw.thinkingQueue.length > 0) {
          const { chunk, rest } = takeTypewriterStep(tw.thinkingQueue);
          tw.thinkingQueue = rest;
          setMessages((prev) =>
            prev.map((m) =>
              m.id === messageId ? { ...m, thinking: (m.thinking ?? "") + chunk } : m
            )
          );
          return;
        }

        if (tw.contentQueue.length > 0) {
          let durationMs: number | undefined;
          if (!tw.thinkingFinished && tw.thinkingStartedAt) {
            tw.thinkingFinished = true;
            durationMs = Math.max(1000, Date.now() - tw.thinkingStartedAt);
          }
          const { chunk, rest } = takeTypewriterStep(tw.contentQueue);
          tw.contentQueue = rest;
          setMessages((prev) =>
            prev.map((m) =>
              m.id === messageId
                ? {
                    ...m,
                    content: m.content + chunk,
                    ...(durationMs !== undefined && !m.thinkingDurationMs
                      ? { thinkingDurationMs: durationMs }
                      : {})
                  }
                : m
            )
          );
          return;
        }

        if (tw.streamFinished) {
          const doneCb = tw.onDrained;
          resetTypewriter();
          doneCb?.();
        }
      }, 24);
    },
    [resetTypewriter]
  );

  const enqueueThinking = useCallback((messageId: string, delta: string) => {
    const tw = typewriterRef.current;
    if (tw.messageId === messageId && delta) {
      tw.thinkingQueue += delta;
    }
  }, []);

  const enqueueContent = useCallback((messageId: string, delta: string) => {
    const tw = typewriterRef.current;
    if (tw.messageId === messageId && delta) {
      tw.contentQueue += delta;
    }
  }, []);

  const finishTypewriter = useCallback(
    (messageId: string, onDrained: () => void) => {
      const tw = typewriterRef.current;
      if (tw.messageId !== messageId) {
        onDrained();
        return;
      }
      tw.streamFinished = true;
      tw.onDrained = onDrained;
      if (tw.thinkingQueue.length === 0 && tw.contentQueue.length === 0) {
        resetTypewriter();
        onDrained();
      }
    },
    [resetTypewriter]
  );

  useEffect(() => resetTypewriter, [resetTypewriter]);

  const attachAssistantError = useCallback((assistantId: string, message: string) => {
    setMessages((prev) => prev.map((m) => (m.id === assistantId ? { ...m, error: message } : m)));
  }, []);

  // 将已绑定会话的消息同步到本地缓存，切换会话再切回时立刻可见
  useEffect(() => {
    if (openSeq === lastHandledOpenSeqRef.current && activeId && !loadingHistory && messages.length > 0) {
      conversationCacheRef.current.set(activeId, messages);
    }
  }, [activeId, loadingHistory, messages, openSeq]);

  const displayName = session?.user.displayName || session?.user.email.split("@")[0] || "";
  const runningTasks = useMemo(() => tasks.filter((t) => isTaskActive(t.status)), [tasks]);

  // 云端对话不提供模型选择：按「上次使用 → 默认 → 第一个可用」自动确定模型
  const loadModels = useCallback(async () => {
    try {
      const [list, saved] = await Promise.all([
        api.fetchModels(),
        prefs.get<string>(LAST_CHAT_MODEL_PREF, "")
      ]);
      setModelId((current) => {
        if (current && list.some((m) => m.id === current && m.available)) return current;
        if (saved && list.some((m) => m.id === saved && m.available)) return saved;
        const preferred = list.find((m) => m.id === DEFAULT_MODEL_ID && m.available);
        return preferred?.id ?? list.find((m) => m.available)?.id ?? "";
      });
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [api]);

  useEffect(() => {
    void loadModels();
    void refreshConversations();
  }, [loadModels, refreshConversations]);

  useEffect(() => {
    if (!desktopWorkspace && projects.length > 0) {
      setDesktopWorkspace(projects[0].path);
    }
  }, [desktopWorkspace, projects]);

  const applyDesktopChatEvent = useCallback(
    (event: Record<string, unknown>) => {
      const assistantId = desktopAssistantIdRef.current;
      if (event.type === "chat.thinking" && assistantId) {
        const thinking = String(event.delta ?? event.thinking ?? "");
        if (thinking) enqueueThinking(assistantId, thinking);
      } else if (event.type === "chat.delta" && assistantId) {
        const reasoning = String(event.reasoningDelta ?? event.reasoning ?? event.thinking ?? "");
        if (reasoning) enqueueThinking(assistantId, reasoning);
        const delta = String(event.delta ?? "");
        if (delta) enqueueContent(assistantId, delta);
      } else if (event.type === "chat.done") {
        desktopChatIdRef.current = null;
        desktopAssistantIdRef.current = null;
        if (assistantId) {
          finishTypewriter(assistantId, () => setStreaming(false));
        } else {
          setStreaming(false);
        }
      } else if (event.type === "chat.error") {
        desktopChatIdRef.current = null;
        desktopAssistantIdRef.current = null;
        flushTypewriter();
        setStreaming(false);
        const msg = String(event.message ?? "桌面对话失败");
        if (assistantId) attachAssistantError(assistantId, msg);
        setError(msg);
      }
    },
    [attachAssistantError, enqueueContent, enqueueThinking, finishTypewriter, flushTypewriter]
  );

  // 订阅桌面端本机对话流（chat.thinking / chat.delta / chat.done / chat.error）
  useEffect(
    () =>
      subscribeEvents((event) => {
        const type = String(event.type ?? "");
        if (type !== "chat.thinking" && type !== "chat.delta" && type !== "chat.done" && type !== "chat.error") return;
        const activeChatId = desktopChatIdRef.current;
        if (!activeChatId) {
          if (pendingDesktopSendRef.current) {
            earlyDesktopEventsRef.current.push(event);
          }
          return;
        }
        if (String(event.chatId ?? "") !== activeChatId) return;
        applyDesktopChatEvent(event);
      }),
    [applyDesktopChatEvent, subscribeEvents]
  );

  // 桌面端在流式对话途中离线：立即结束思考态并提示错误，避免一直卡在「正在深度思考」
  useEffect(() => {
    if (peerOnline) return;
    const assistantId = desktopAssistantIdRef.current;
    if (!assistantId) return;
    pendingDesktopSendRef.current = false;
    earlyDesktopEventsRef.current = [];
    desktopChatIdRef.current = null;
    desktopAssistantIdRef.current = null;
    flushTypewriter();
    setStreaming(false);
    const msg = "桌面端已断开连接，对话已中断";
    attachAssistantError(assistantId, msg);
    setError(msg);
  }, [attachAssistantError, flushTypewriter, peerOnline]);

  // 仅在 openSeq 变化（显式切换或新建会话）时重载历史；bind() 回填 conversationId 不触发重置
  useEffect(() => {
    if (openSeq === lastHandledOpenSeqRef.current) return;
    lastHandledOpenSeqRef.current = openSeq;

    requestSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    resetTypewriter();
    pendingDesktopSendRef.current = false;
    earlyDesktopEventsRef.current = [];
    if (desktopChatIdRef.current) {
      const chatId = desktopChatIdRef.current;
      desktopChatIdRef.current = null;
      desktopAssistantIdRef.current = null;
      void request("chat.cancel", { chatId }).catch(() => undefined);
    } else {
      desktopAssistantIdRef.current = null;
    }
    setStreaming(false);
    setError(null);
    setHasOlderMessages(false);
    setOlderCursor(null);
    setLoadingOlder(false);
    // 切换 / 新建会话：上一会话的等待队列属于上一段对话，直接丢弃
    clearQueue();

    const targetId = activeIdRef.current;
    if (!targetId) {
      setLoadingHistory(false);
      setMessages([]);
      return;
    }

    const cached = conversationCacheRef.current.get(targetId);
    if (cached && cached.length > 0) {
      setMessages(cached);
      setLoadingHistory(false);
    } else {
      setMessages([]);
      setLoadingHistory(true);
    }

    const historySeq = requestSeqRef.current;
    let cancelled = false;
    const historyCurrent = () => !cancelled && requestSeqRef.current === historySeq && activeIdRef.current === targetId;
    void api
      .fetchMessagePage(targetId, { limit: 100 })
      .then((page) => {
        if (!historyCurrent()) return;
        const remote = page.messages.map(toChatMessage).filter((item): item is ChatMessage => item !== null);
        setHasOlderMessages(page.hasMore);
        setOlderCursor(page.nextCursor);
        if (remote.length > 0) {
          let next = remote;
          if (cached && cached.length > 0) {
            const lastCached = cached[cached.length - 1];
            const lastRemote = remote[remote.length - 1];
            if (lastCached?.role === "assistant" && lastCached.error && lastRemote?.role === "user") {
              next = [...remote, lastCached];
            }
          }
          conversationCacheRef.current.set(targetId, next);
          setMessages(next);
        } else if (!cached || cached.length === 0) {
          setMessages([]);
        }
      })
      .catch((err: unknown) => {
        if (historyCurrent()) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled && activeIdRef.current === targetId) setLoadingHistory(false);
      });
    return () => {
      cancelled = true;
    };
  }, [openSeq, api, clearQueue, request, resetTypewriter]);

  /** 加载更早消息：按 before 游标向前翻页并去重；切换会话后丢弃旧响应。 */
  const loadOlderMessages = useCallback(async () => {
    const requestedId = activeIdRef.current;
    if (!requestedId || !olderCursor || loadingOlder) return;
    const requestSeq = requestSeqRef.current;
    setLoadingOlder(true);
    try {
      const page = await api.fetchMessagePage(requestedId, { limit: 100, before: olderCursor });
      if (activeIdRef.current !== requestedId || requestSeqRef.current !== requestSeq) return;
      const older = page.messages.map(toChatMessage).filter((item): item is ChatMessage => item !== null);
      setMessages((current) => {
        const next = mergeMessagePages(older, current);
        conversationCacheRef.current.set(requestedId, next);
        return next;
      });
      setHasOlderMessages(page.hasMore);
      setOlderCursor(page.nextCursor);
    } catch (err) {
      if (activeIdRef.current === requestedId) setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingOlder(false);
    }
  }, [api, loadingOlder, olderCursor]);

  useEffect(() => {
    const showEvent = Platform.OS === "ios" ? "keyboardWillShow" : "keyboardDidShow";
    const hideEvent = Platform.OS === "ios" ? "keyboardWillHide" : "keyboardDidHide";
    const onShow = Keyboard.addListener(showEvent, () => {
      setKeyboardOpen(true);
      setToolsOpen(false);
      setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 80);
    });
    const onHide = Keyboard.addListener(hideEvent, () => {
      setKeyboardOpen(false);
    });
    return () => {
      onShow.remove();
      onHide.remove();
    };
  }, []);

  useEffect(() => {
    // 加载更早消息（向前插入）时不强制滚到底部，避免打断阅读位置。
    if (messages.length === 0 || loadingOlder) return;
    const timer = setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 60);
    return () => clearTimeout(timer);
  }, [messages, loadingOlder]);

  /**
   * 停止只打断「这一轮生成」：
   * - 对话记录与 AI 已生成的内容（包括打字机缓冲里没渲染完的增量）全部保留；
   * - 等待队列也保留，本轮收敛（streaming 转 false）后立刻发送队首消息，不再另外等待。
   */
  const stop = useCallback(() => {
    flushTypewriter();
    pendingDesktopSendRef.current = false;
    earlyDesktopEventsRef.current = [];
    const desktopChatId = desktopChatIdRef.current;
    if (desktopChatId) {
      // 桌面对话：保留 desktopChatIdRef，等 daemon 的 chat.done(cancelled) 回来再收敛 streaming
      // （daemon 在同一会话还在回复时会拒绝新的 chat.send，等它真正结束才不会和队列抢）。
      desktopAssistantIdRef.current = null;
      void request("chat.cancel", { chatId: desktopChatId }).catch(() => undefined);
      if (cancelWatchdogRef.current) clearTimeout(cancelWatchdogRef.current);
      cancelWatchdogRef.current = setTimeout(() => {
        cancelWatchdogRef.current = null;
        if (desktopChatIdRef.current !== desktopChatId) return;
        desktopChatIdRef.current = null;
        setStreaming(false);
      }, CANCEL_WATCHDOG_MS);
      return;
    }
    desktopAssistantIdRef.current = null;
    const controller = abortRef.current;
    abortRef.current = null;
    if (controller) {
      // 云端流：abort 后由 streamChat 的 catch(AbortError) 收敛 streaming
      controller.abort();
      return;
    }
    setStreaming(false);
  }, [flushTypewriter, request]);

  const startNew = useCallback(() => {
    requestSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    resetTypewriter();
    clearQueue();
    pendingDesktopSendRef.current = false;
    earlyDesktopEventsRef.current = [];
    if (desktopChatIdRef.current) {
      const chatId = desktopChatIdRef.current;
      desktopChatIdRef.current = null;
      desktopAssistantIdRef.current = null;
      void request("chat.cancel", { chatId }).catch(() => undefined);
    } else {
      desktopAssistantIdRef.current = null;
    }
    setDesktopSessionId(null);
    setLoadingHistory(false);
    setStreaming(false);
    setMessages([]);
    setInput("");
    setChatImages([]);
    setChatFiles([]);
    setToolsOpen(false);
    setError(null);
    open(null);
  }, [clearQueue, open, request, resetTypewriter]);

  const sendText = useCallback(
    async (
      rawText: string,
      options: {
        forceCloud?: boolean;
        images?: PickedImage[];
        files?: PickedFile[];
        /** 是否清空输入框草稿：等待队列自动发送时传 false，避免抹掉用户正在输入的内容 */
        consumeDraft?: boolean;
      } = {}
    ) => {
      const { forceCloud = false, consumeDraft = true } = options;
      const text = rawText.trim();
      const attached = forceCloud ? [] : options.images ?? chatImages;
      const attachedFiles = forceCloud ? [] : options.files ?? chatFiles;
      if ((!text && attached.length === 0 && attachedFiles.length === 0) || streaming) return;
      const promptWithFiles = composeMessageWithFiles(text, attachedFiles);

      const useDesktop = !forceCloud && target === "desktop";
      if (useDesktop) {
        if (!active) {
          router.push("/pair");
          return;
        }
        if (!peerOnline) {
          setError("桌面端当前离线，上线后才能发送指令");
          return;
        }

        if (desktopMode === "task") {
          const workspace = desktopWorkspace || projects[0]?.path || "";
          if (!workspace) {
            setError("桌面端还没有登记项目目录，请先切换为「桌面对话」或在桌面端添加项目");
            return;
          }
          setStreaming(true);
          setError(null);
          try {
            const attachmentIds =
              attached.length > 0
                ? await ensureUploadedImages(attached, uploadAttachment, (localId, attachment) => {
                    setChatImages((current) =>
                      current.map((img) =>
                        img.localId === localId ? { ...img, uploadState: "uploaded", attachment } : img
                      )
                    );
                  })
                : [];
            const result = await startTask({
              prompt: promptWithFiles || "请查看附带的图片",
              workspace,
              isolation: "local",
              attachmentIds
            });
            if (consumeDraft) {
              setInput("");
              setChatImages([]);
              setChatFiles([]);
            }
            router.push({ pathname: "/task/[id]", params: { id: result.taskId } });
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
          } finally {
            setStreaming(false);
          }
          return;
        }

        // 桌面对话模式：经 E2EE 直连桌面引擎 chat.send 流式回复
        let chatParams: ReturnType<typeof buildDesktopChatParams>;
        try {
          chatParams = buildDesktopChatParams(promptWithFiles, attached, {
            sessionId: desktopSessionId,
            projectPath: desktopWorkspace || projects[0]?.path
          });
        } catch (error) {
          setError(error instanceof Error ? error.message : String(error));
          return;
        }
        messageSeqRef.current += 1;
        const userMessage: ChatMessage = {
          id: `desk-u-${messageSeqRef.current}`,
          role: "user",
          content: text,
          images: attached.map((img) => img.uri),
          files: attachedFiles.map((f) => ({ name: f.name, size: f.size }))
        };
        messageSeqRef.current += 1;
        const assistantId = `desk-a-${messageSeqRef.current}`;
        setMessages((prev) => [
          ...prev,
          userMessage,
          { id: assistantId, role: "assistant", content: "", modelId: active.hostName }
        ]);
        if (consumeDraft) {
          setInput("");
          setChatImages([]);
          setChatFiles([]);
        }
        setError(null);
        setStreaming(true);
        desktopAssistantIdRef.current = assistantId;
        pendingDesktopSendRef.current = true;
        earlyDesktopEventsRef.current = [];
        beginTypewriter(assistantId);
        try {
          const res = await request<{ chatId: string; sessionId: string }>("chat.send", chatParams);
          if (desktopAssistantIdRef.current !== assistantId) return;
          pendingDesktopSendRef.current = false;
          desktopChatIdRef.current = res.chatId;
          if (res.sessionId) setDesktopSessionId(res.sessionId);
          const buffered = earlyDesktopEventsRef.current;
          earlyDesktopEventsRef.current = [];
          for (const evt of buffered) {
            if (String(evt.chatId ?? "") === res.chatId) applyDesktopChatEvent(evt);
          }
        } catch (err) {
          if (desktopAssistantIdRef.current !== assistantId) return;
          pendingDesktopSendRef.current = false;
          earlyDesktopEventsRef.current = [];
          desktopChatIdRef.current = null;
          desktopAssistantIdRef.current = null;
          flushTypewriter();
          setStreaming(false);
          const errMsg = err instanceof Error ? err.message : String(err);
          attachAssistantError(assistantId, errMsg);
          setError(errMsg);
        }
        return;
      }

      if (!modelId) {
        setError("暂无可用模型，请稍后再试");
        return;
      }

      messageSeqRef.current += 1;
      const userMessage: ChatMessage = {
        id: `local-u-${randomUUID()}`,
        role: "user",
        content: text,
        images: attached.map((img) => img.uri),
        files: attachedFiles.map((f) => ({ name: f.name, size: f.size }))
      };
      messageSeqRef.current += 1;
      const assistantId = `local-a-${messageSeqRef.current}`;

      setMessages((prev) => [
        ...prev,
        userMessage,
        { id: assistantId, role: "assistant", content: "", modelId }
      ]);
      if (consumeDraft) {
        setInput("");
        setChatImages([]);
        setChatFiles([]);
      }
      setError(null);

      const controller = new AbortController();
      abortRef.current = controller;
      requestSeqRef.current += 1;
      const requestId = requestSeqRef.current;
      setStreaming(true);
      beginTypewriter(assistantId);

      try {
        const result = await api.streamChat({
          model: modelId,
          conversationId: activeIdRef.current,
          message: promptWithFiles,
          images: attached.map((img) => ({ mimeType: img.mimeType, data: img.base64 })),
          // 本地 user 消息 id 作为幂等键：重试不会在云端重复落库。
          clientMessageId: userMessage.id,
          signal: controller.signal,
          onConversationId: (cid) => {
            if (requestSeqRef.current !== requestId) return;
            if (cid && cid !== activeIdRef.current) bind(cid);
          },
          onReasoningDelta: (delta) => {
            if (requestSeqRef.current !== requestId) return;
            enqueueThinking(assistantId, delta);
          },
          onDelta: (delta) => {
            if (requestSeqRef.current !== requestId) return;
            enqueueContent(assistantId, delta);
          }
        });
        if (requestSeqRef.current !== requestId) return;
        if (result.conversationId && result.conversationId !== activeIdRef.current) bind(result.conversationId);
        void refreshConversations();
        abortRef.current = null;
        finishTypewriter(assistantId, () => {
          if (requestSeqRef.current === requestId) setStreaming(false);
        });
      } catch (err) {
        if (requestSeqRef.current !== requestId) return;
        // 中止（用户点停止）时把已收到的内容写进消息，保留对话现场
        flushTypewriter();
        abortRef.current = null;
        setStreaming(false);
        if (isAbortError(err)) {
          // 已经生成出内容的消息保留；一字未出时才移除空占位气泡
          setMessages((prev) => prev.filter((m) => !(m.id === assistantId && !m.content && !m.thinking)));
          void refreshConversations();
        } else {
          const errMsg = err instanceof Error ? err.message : String(err);
          attachAssistantError(assistantId, errMsg);
          setError(errMsg);
          void refreshConversations();
        }
      }
    },
    [
      active,
      api,
      applyDesktopChatEvent,
      attachAssistantError,
      beginTypewriter,
      bind,
      chatFiles,
      chatImages,
      desktopMode,
      desktopSessionId,
      desktopWorkspace,
      enqueueContent,
      enqueueThinking,
      finishTypewriter,
      flushTypewriter,
      modelId,
      peerOnline,
      projects,
      refreshConversations,
      request,
      router,
      startTask,
      streaming,
      target,
      uploadAttachment
    ]
  );

  /** 是否允许「对话进行中按回车排队」：桌面任务模式下 streaming 只是一瞬的创建态，不排队 */
  const queueDestination = target === "desktop"
    ? `desktop:${active?.pairingId ?? ""}:${desktopMode}`
    : "cloud";
  useEffect(() => {
    if (target !== "desktop" || peerOnline || !desktopAssistantIdRef.current) return;
    const assistantId = desktopAssistantIdRef.current;
    pendingDesktopSendRef.current = false;
    earlyDesktopEventsRef.current = [];
    desktopAssistantIdRef.current = null;
    desktopChatIdRef.current = null;
    flushTypewriter();
    attachAssistantError(assistantId, "桌面端连接已中断，重连后可重新发送");
    setStreaming(false);
  }, [attachAssistantError, flushTypewriter, peerOnline, target]);
  const queueingAllowed = !(target === "desktop" && desktopMode === "task");
  const composerReady = target === "cloud" ? Boolean(modelId) : Boolean(active && peerOnline);
  // 本轮一收敛（正常结束或用户点停止）就立刻放行等待队列，不做额外延迟
  const queueFlushReady = canFlushChatQueue({ streaming, loadingHistory, ready: composerReady });

  useEffect(
    () => () => {
      if (cancelWatchdogRef.current) clearTimeout(cancelWatchdogRef.current);
    },
    []
  );

  // 本轮回复结束（含用户手动停止）后立刻按 FIFO 发送等待队列里的下一条消息；停止按钮只由用户手动点击触发
  useEffect(() => {
    if (!queueFlushReady) return;
    const { next, rest } = takeNextChatSend(queuedSendsRef.current);
    if (!next) return;
    if (next.destination && next.destination !== queueDestination) return;
    queuedSendsRef.current = rest;
    setQueuedSends(rest);
    void sendText(next.text, { images: next.images, files: next.files, consumeDraft: false });
  }, [queueDestination, queueFlushReady, sendText]);

  const handlePickLibrary = useCallback(async () => {
    setToolsOpen(false);
    try {
      const picked = await pickImagesFromLibrary(chatImages.length);
      if (picked.length > 0) setChatImages((prev) => [...prev, ...picked]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [chatImages.length]);

  const handlePickCamera = useCallback(async () => {
    setToolsOpen(false);
    try {
      const photo = await captureImageFromCamera(chatImages.length);
      if (photo) setChatImages((prev) => [...prev, photo]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [chatImages.length]);

  const handlePickFiles = useCallback(async () => {
    setToolsOpen(false);
    try {
      const picked = await pickFilesFromDevice(chatFiles.length);
      if (picked.length > 0) setChatFiles((prev) => [...prev, ...picked]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [chatFiles.length]);

  const handleCopy = async (id: string, content: string) => {
    await Clipboard.setStringAsync(content);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setCopiedId(id);
    setTimeout(() => setCopiedId((curr) => (curr === id ? null : curr)), 1600);
  };

  const handleShare = async (content: string) => {
    try {
      await Share.share({ message: content });
    } catch {
      // 用户取消分享时忽略
    }
  };

  const handleRegenerate = (assistantIndex: number) => {
    if (streaming) return;
    const failed = messages[assistantIndex];
    for (let i = assistantIndex - 1; i >= 0; i--) {
      if (messages[i]?.role === "user") {
        const original = messages[i];
        if (original.images?.length || original.files?.length) {
          setError("请重新选择原消息的附件后发送");
          return;
        }
        const userText = original.content;
        if (failed?.role === "assistant" && failed.error && !failed.content) {
          setMessages((prev) => prev.filter((m) => m.id !== failed.id));
        }
        void sendText(userText, { images: [], files: [], consumeDraft: false });
        return;
      }
    }
  };

  const voice = useVoiceInput({
    value: input,
    onChangeText: setInput,
    onError: setError
  });

  const inConversation = messages.length > 0;
  const hasDraft = Boolean(input.trim()) || chatImages.length > 0 || chatFiles.length > 0;
  const canSendDraft = hasDraft && !voice.listening && composerReady;

  /**
   * 输入区的唯一主按钮语义：空闲→发送；回复中→按钮变成停止键（点击才停止），
   * 此时按回车走这里入队，不会打断当前回复。
   */
  const handleComposerSend = useCallback(() => {
    if (voice.listening) voice.stop();
    setToolsOpen(false);
    if (streamingRef.current) {
      if (target === "desktop" && desktopMode === "chat") {
        try {
          buildDesktopChatParams(composeMessageWithFiles(input.trim(), chatFiles), chatImages, {
            sessionId: desktopSessionId, projectPath: desktopWorkspace || projects[0]?.path
          });
        } catch (error) {
          setError(error instanceof Error ? error.message : String(error));
          return;
        }
      }
      const item = createQueuedChatSend({ text: input, images: chatImages, files: chatFiles, destination: queueDestination });
      if (!item) return;
      updateQueue((queue) => enqueueChatSend(queue, item));
      setInput("");
      setChatImages([]);
      setChatFiles([]);
      return;
    }
    void sendText(input);
  }, [chatFiles, chatImages, desktopMode, desktopSessionId, desktopWorkspace, input, projects, queueDestination, sendText, target, updateQueue, voice]);
  const recentChats = useMemo(() => conversations.slice(0, 3), [conversations]);

  const suggestions = useMemo(
    () => [
      { icon: MessageSquare, text: "把本周更新整理成 5 分钟演示", remote: false },
      ...(active
        ? [{ icon: ListChecks, text: `看看 ${active.hostName} 上正在进行什么`, remote: true }]
        : [{ icon: ListChecks, text: "如何配置桌面端远程操控？", remote: false }]),
      { icon: Brain, text: "用简单的话说明端到端加密 v2", remote: false },
      { icon: FileEdit, text: "起草一份中英双语 README", remote: false }
    ],
    [active]
  );

  const renderAttachments = (item: ChatMessage) => {
    const attachments = item.attachments ?? [];
    if (attachments.length === 0) return null;
    return (
      <View style={styles.attachmentList}>
        {attachments.map((attachment) =>
          attachment.mimeType.startsWith("image/") || /\.(?:png|jpe?g|gif|webp|heic|heif)$/i.test(attachment.name) ? (
            <HistoryImage key={attachment.id} attachment={attachment} />
          ) : (
            <Text key={attachment.id} style={[styles.fileAttachment, { color: theme.textSecondary }]} numberOfLines={1}>
              {attachment.name || "附件"}
            </Text>
          )
        )}
      </View>
    );
  };

  const renderMessage = ({ item, index }: { item: ChatMessage; index: number }) => {
    if (item.role === "user") {
      return (
        <Appear offset={6} style={styles.userRow}>
          <View style={[styles.userBubble, { backgroundColor: theme.userBubble }]}>
            {item.images && item.images.length > 0 ? (
              <View style={styles.bubbleImages}>
                {item.images.map((uri, i) => (
                  <Image key={`${uri}-${i}`} source={{ uri }} style={styles.bubbleThumb} />
                ))}
              </View>
            ) : null}
            {item.files && item.files.length > 0 ? (
              <View style={styles.bubbleFiles}>
                {item.files.map((file, i) => (
                  <View key={`${file.name}-${i}`} style={[styles.bubbleFileChip, { borderColor: theme.border }]}>
                    <FileText size={13} color={theme.userBubbleText} strokeWidth={2} />
                    <Text style={[styles.bubbleFileName, { color: theme.userBubbleText }]} numberOfLines={1}>
                      {file.name}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}
            {item.content ? (
              <Text style={[styles.userText, { color: theme.userBubbleText }]} selectable>
                {item.content}
              </Text>
            ) : null}
            {renderAttachments(item)}
          </View>
        </Appear>
      );
    }

    const isLast = index === messages.length - 1;
    const isGenerating = streaming && isLast;
    const feedback = feedbackMap[item.id];
    const parsed = splitThinkContent(item.content);
    const combinedThinking = [item.thinking?.trim(), parsed.thinking].filter(Boolean).join("\n\n");
    const answerContent = parsed.content;
    const isThinkingNow =
      isGenerating && (parsed.inThinkTag || !answerContent);
    const showThinkingBlock = Boolean(combinedThinking) || isThinkingNow;

    return (
      <Appear offset={6} style={styles.assistantBlock}>
        {showThinkingBlock ? (
          <ThinkingBlock
            content={combinedThinking}
            active={isThinkingNow}
            durationMs={item.thinkingDurationMs}
          />
        ) : null}
        {answerContent ? (
          <View style={styles.answerWrap}>
            <Markdown content={answerContent} />
            {isGenerating && !isThinkingNow ? <TypewriterCursor /> : null}
          </View>
        ) : null}
        {renderAttachments(item)}
        {item.error ? (
          <View style={[styles.errorCard, { backgroundColor: theme.redBg, borderColor: theme.red }]}>
            <View style={styles.errorCardBody}>
              <CircleAlert size={16} color={theme.red} strokeWidth={2} style={styles.errorCardIcon} />
              <Text style={[styles.errorCardText, { color: theme.red }]} selectable>
                {item.error}
              </Text>
            </View>
            {!streaming ? (
              <PressableScale
                accessibilityLabel="重试"
                onPress={() => handleRegenerate(index)}
                scaleTo={pressScale.subtle}
                style={[styles.errorRetryBtn, { borderColor: theme.red }]}
              >
                <RefreshCw size={12} color={theme.red} strokeWidth={2.2} />
                <Text style={[styles.errorRetryText, { color: theme.red }]}>重试</Text>
              </PressableScale>
            ) : null}
          </View>
        ) : null}
        {!isGenerating && answerContent ? (
          <View style={styles.msgActions}>
            <PressableScale
              accessibilityLabel="复制回答"
              onPress={() => void handleCopy(item.id, answerContent)}
              scaleTo={pressScale.strong}
              style={styles.msgActionBtn}
            >
              {copiedId === item.id ? (
                <Check size={16} color={theme.green} strokeWidth={2.2} />
              ) : (
                <Copy size={16} color={theme.textSecondary} strokeWidth={1.8} />
              )}
            </PressableScale>
            <PressableScale
              accessibilityLabel="赞同"
              onPress={() =>
                setFeedbackMap((prev) => ({ ...prev, [item.id]: prev[item.id] === "up" ? undefined! : "up" }))
              }
              scaleTo={pressScale.strong}
              style={styles.msgActionBtn}
            >
              <ThumbsUp
                size={16}
                color={feedback === "up" ? theme.text : theme.textSecondary}
                strokeWidth={feedback === "up" ? 2.3 : 1.8}
              />
            </PressableScale>
            <PressableScale
              accessibilityLabel="反对"
              onPress={() =>
                setFeedbackMap((prev) => ({ ...prev, [item.id]: prev[item.id] === "down" ? undefined! : "down" }))
              }
              scaleTo={pressScale.strong}
              style={styles.msgActionBtn}
            >
              <ThumbsDown
                size={16}
                color={feedback === "down" ? theme.text : theme.textSecondary}
                strokeWidth={feedback === "down" ? 2.3 : 1.8}
              />
            </PressableScale>
            <PressableScale
              accessibilityLabel="重新生成"
              onPress={() => handleRegenerate(index)}
              scaleTo={pressScale.strong}
              style={styles.msgActionBtn}
            >
              <RefreshCw size={16} color={theme.textSecondary} strokeWidth={1.8} />
            </PressableScale>
            <PressableScale
              accessibilityLabel="分享回答"
              onPress={() => void handleShare(answerContent)}
              scaleTo={pressScale.strong}
              style={styles.msgActionBtn}
            >
              <Share2 size={16} color={theme.textSecondary} strokeWidth={1.8} />
            </PressableScale>
          </View>
        ) : null}
      </Appear>
    );
  };

  return (
    <Screen>
      <TopBar
        left={<CircleButton icon={Menu} label="打开历史与菜单" onPress={openDrawer} />}
        right={
          <PillGroup>
            {[
              <CircleButton key="new" icon={SquarePen} label="新建对话" onPress={startNew} flat />,
              <CircleButton
                key="more"
                icon={MoreHorizontal}
                label="更多"
                onPress={() => setMoreOpen(true)}
                flat
              />
            ]}
          </PillGroup>
        }
      />

      {error ? (
        <View style={styles.bannerWrap}>
          <Banner text={error} tone="red" onDismiss={() => setError(null)} />
        </View>
      ) : null}

      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        keyboardVerticalOffset={0}
      >
        {loadingHistory ? (
          <View style={styles.center}>
            <ActivityIndicator color={theme.textTertiary} />
          </View>
        ) : !inConversation ? (
          <ScrollView
            contentContainerStyle={styles.homeContent}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            <Appear style={styles.greeting}>
              <Text style={[styles.greetingTitle, { color: theme.text }]}>
                {greetingPrefix()}
                {displayName ? `，${displayName}` : ""}
              </Text>
              <Text style={[styles.greetingSub, { color: theme.textSecondary }]}>
                今天想一起完成什么？
              </Text>
            </Appear>

            <View style={[styles.hairline, { backgroundColor: theme.border }]} />

            {approvals.length > 0 ? (
              <ListRow
                icon={ShieldCheck}
                iconColor={theme.amber}
                title={`${approvals.length} 项操作等待审批`}
                subtitle={`${approvals[0].summary} · 需要你确认`}
                chevron
                onPress={() => setApprovalSheetOpen(true)}
              />
            ) : null}

            {active ? (
              <>
                <ListRow
                  icon={Laptop}
                  iconColor={peerOnline ? theme.text : theme.textTertiary}
                  title={active.hostName}
                  subtitle={
                    peerOnline
                      ? `在线 · 端到端加密 v${protocol}`
                      : "桌面端离线 · 显示上次同步内容"
                  }
                  chevron
                  onPress={() => setDeviceExpanded((v) => !v)}
                />
                {deviceExpanded ? (
                  <View style={[styles.devicePanel, { backgroundColor: theme.bgSubtle, borderColor: theme.border }]}>
                    <View style={styles.devicePanelHead}>
                      <Text style={[styles.devicePanelTitle, { color: theme.text }]} numberOfLines={1}>
                        {runningTasks.length > 0
                          ? `正在进行 · ${runningTasks[0].title || runningTasks[0].prompt}`
                          : peerOnline
                            ? "桌面端已就绪，随时可以派发任务"
                            : "桌面端当前离线"}
                      </Text>
                    </View>
                    <View style={styles.deviceActions}>
                      <PressableScale
                        onPress={() => router.navigate("/(tabs)/tasks")}
                        scaleTo={pressScale.subtle}
                        style={[styles.deviceActionBtn, { backgroundColor: theme.bg, borderColor: theme.border }]}
                      >
                        <Text style={[styles.deviceActionText, { color: theme.text }]}>查看任务</Text>
                      </PressableScale>
                      {capabilities.includes("remote.computer.v1") ? (
                        <PressableScale
                          onPress={() => router.push("/computer")}
                          scaleTo={pressScale.subtle}
                          style={[styles.deviceActionBtn, { backgroundColor: theme.bg, borderColor: theme.border }]}
                        >
                          <Text style={[styles.deviceActionText, { color: theme.text }]}>实时桌面</Text>
                        </PressableScale>
                      ) : (
                        <PressableScale
                          onPress={() => setNewTaskOpen(true)}
                          scaleTo={pressScale.subtle}
                          style={[styles.deviceActionBtn, { backgroundColor: theme.bg, borderColor: theme.border }]}
                        >
                          <Text style={[styles.deviceActionText, { color: theme.text }]}>派发任务</Text>
                        </PressableScale>
                      )}
                      <PressableScale
                        onPress={() => router.navigate("/(tabs)/terminals")}
                        scaleTo={pressScale.subtle}
                        style={[styles.deviceActionBtn, { backgroundColor: theme.bg, borderColor: theme.border }]}
                      >
                        <Text style={[styles.deviceActionText, { color: theme.text }]}>打开终端</Text>
                      </PressableScale>
                    </View>
                  </View>
                ) : null}
              </>
            ) : (
              <ListRow
                icon={Laptop}
                title="连接桌面端"
                subtitle="扫码配对后可远程查看进度、处理审批与操控终端"
                chevron
                onPress={() => router.push("/pair")}
              />
            )}

            {suggestions.map((item) => (
              <ListRow
                key={item.text}
                icon={item.icon}
                title={item.text}
                onPress={() => {
                  if (item.remote) router.navigate("/(tabs)/tasks");
                  else void sendText(item.text);
                }}
              />
            ))}

            {recentChats.length > 0 ? (
              <>
                <SectionLabel actionLabel="全部" onAction={() => router.push("/chats")}>
                  最近对话
                </SectionLabel>
                {recentChats.map((chat, idx) => (
                  <ListRow
                    key={chat.id}
                    title={chat.title || "新对话"}
                    time={formatRelativeTime(chat.updatedAt)}
                    hideBorder={idx === recentChats.length - 1}
                    onPress={() => open(chat.id)}
                  />
                ))}
              </>
            ) : null}
          </ScrollView>
        ) : (
          <FlatList
            ref={listRef}
            data={messages}
            keyExtractor={(item) => item.id}
            renderItem={renderMessage}
            contentContainerStyle={styles.chatContent}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
            ListHeaderComponent={
              hasOlderMessages ? (
                <Button
                  label={loadingOlder ? "正在加载更早消息…" : "加载更早消息"}
                  variant="ghost"
                  size="sm"
                  loading={loadingOlder}
                  disabled={loadingOlder}
                  onPress={() => void loadOlderMessages()}
                  style={styles.loadOlder}
                />
              ) : undefined
            }
          />
        )}

        <PillComposer
          value={input}
          onChangeText={setInput}
          placeholder={
            streaming && queueingAllowed
              ? "回复中：输入后按回车排队，点按钮停止"
              : target === "cloud"
                ? "给 ocira 发送消息"
                : !active
                  ? "请先绑定电脑端"
                  : desktopMode === "task"
                    ? `给 ${active.hostName} 下发任务指令…`
                    : `向 ${active.hostName} 本机模型提问…`
          }
          streaming={streaming}
          submitOnEnter={streaming && queueingAllowed}
          canSend={canSendDraft}
          onSend={handleComposerSend}
          onStop={stop}
          onPressPlus={() => {
            Keyboard.dismiss();
            setToolsOpen((open) => !open);
          }}
          plusActive={toolsOpen}
          onFocusInput={() => setToolsOpen(false)}
          onPressVoice={() => {
            setToolsOpen(false);
            voice.toggle();
          }}
          voiceListening={voice.listening}
          voiceElapsedSec={voice.elapsedSec}
          voiceLevel={voice.level}
          onStopVoice={voice.stop}
          onCancelVoice={voice.cancel}
          footnote={
            !inConversation && !keyboardOpen
              ? target === "cloud"
                ? "ocira 可能会出错，重要操作请先确认。"
                : active && peerOnline
                  ? desktopMode === "task"
                    ? `将在 ${basename(desktopWorkspace || projects[0]?.path || "工作区")} 由电脑端 Agent 执行，高危操作需审批。`
                    : `经端到端加密直连 ${active.hostName} 本机引擎。`
                  : "切换到「电脑」需要先绑定并保持电脑端在线。"
              : undefined
          }
          topSlot={
            queuedSends.length > 0 || chatImages.length > 0 || chatFiles.length > 0 ? (
              <View style={styles.topSlotStack}>
                {queuedSends.length > 0 ? (
                  <View
                    style={[
                      styles.queueBox,
                      {
                        backgroundColor: theme.mode === "dark" ? theme.bgHover : theme.bgSubtle,
                        borderColor: theme.border
                      }
                    ]}
                  >
                    {queuedSends.map((item, index) => (
                      <View key={item.id} style={styles.queueRow}>
                        <Text style={[styles.queueIndex, { color: theme.textTertiary }]}>{index + 1}</Text>
                        <Text style={[styles.queueText, { color: theme.text }]} numberOfLines={1}>
                          {queuedChatSendLabel(item)}
                        </Text>
                        <PressableScale
                          accessibilityLabel="移除等待中的消息"
                          onPress={() => updateQueue((queue) => removeChatSend(queue, item.id))}
                          scaleTo={pressScale.subtle}
                          style={styles.queueRemove}
                        >
                          <X size={11} color={theme.textSecondary} strokeWidth={2.5} />
                        </PressableScale>
                      </View>
                    ))}
                    <Text style={[styles.queueHint, { color: theme.textTertiary }]}>
                      本轮回复结束后自动发送
                    </Text>
                  </View>
                ) : null}
                {chatImages.length > 0 || chatFiles.length > 0 ? (
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.thumbStrip}>
                {chatImages.map((img) => (
                  <View key={img.localId} style={[styles.thumbWrap, { borderColor: theme.border }]}>
                    <Image source={{ uri: img.uri }} style={styles.thumbImg} />
                    <PressableScale
                      accessibilityLabel="移除图片"
                      onPress={() => setChatImages((prev) => prev.filter((item) => item.localId !== img.localId))}
                      style={styles.thumbRemove}
                    >
                      <X size={11} color="#ffffff" strokeWidth={2.5} />
                    </PressableScale>
                  </View>
                ))}
                {chatFiles.map((file) => (
                  <View
                    key={file.localId}
                    style={[
                      styles.fileChip,
                      {
                        backgroundColor: theme.mode === "dark" ? theme.bgHover : theme.bgSubtle,
                        borderColor: theme.border
                      }
                    ]}
                  >
                    <FileText size={16} color={theme.textSecondary} strokeWidth={1.9} />
                    <View style={styles.fileChipMeta}>
                      <Text style={[styles.fileChipName, { color: theme.text }]} numberOfLines={1}>
                        {file.name}
                      </Text>
                      <Text style={[styles.fileChipSize, { color: theme.textTertiary }]} numberOfLines={1}>
                        {formatFileSize(file.size)}
                      </Text>
                    </View>
                    <PressableScale
                      accessibilityLabel={`移除文件 ${file.name}`}
                      onPress={() => setChatFiles((prev) => prev.filter((item) => item.localId !== file.localId))}
                      style={[styles.fileChipRemove, { backgroundColor: theme.border }]}
                    >
                      <X size={11} color={theme.text} strokeWidth={2.5} />
                    </PressableScale>
                  </View>
                ))}
              </ScrollView>
                ) : null}
              </View>
            ) : undefined
          }
          bottomSlot={
            toolsOpen ? (
              <ComposerAttachTray
                onCamera={() => void handlePickCamera()}
                onLibrary={() => void handlePickLibrary()}
                onFile={() => void handlePickFiles()}
              />
            ) : undefined
          }
          leftSlot={
            <>
              <View style={[styles.targetSegment, { backgroundColor: theme.mode === "dark" ? theme.bgHover : theme.bgSubtle, borderColor: theme.border }]}>
                <PressableScale
                  accessibilityLabel="切换到本机"
                  onPress={() => {
                    void Haptics.selectionAsync();
                    setTarget("cloud");
                  }}
                  scaleTo={pressScale.subtle}
                  style={[
                    styles.targetBtn,
                    target === "cloud" && { backgroundColor: theme.bgElevated }
                  ]}
                >
                  <Smartphone
                    size={13}
                    color={target === "cloud" ? theme.text : theme.textTertiary}
                    strokeWidth={2}
                  />
                  <Text
                    style={[
                      styles.targetText,
                      { color: target === "cloud" ? theme.text : theme.textTertiary }
                    ]}
                  >
                    本机
                  </Text>
                </PressableScale>

                <PressableScale
                  accessibilityLabel="切换到电脑端"
                  onPress={() => {
                    void Haptics.selectionAsync();
                    if (!active) {
                      router.push("/pair");
                      return;
                    }
                    setTarget("desktop");
                  }}
                  scaleTo={pressScale.subtle}
                  style={[
                    styles.targetBtn,
                    target === "desktop" && { backgroundColor: theme.bgElevated }
                  ]}
                >
                  <Laptop
                    size={13}
                    color={target === "desktop" ? theme.text : theme.textTertiary}
                    strokeWidth={2}
                  />
                  <Text
                    style={[
                      styles.targetText,
                      { color: target === "desktop" ? theme.text : theme.textTertiary }
                    ]}
                    numberOfLines={1}
                  >
                    电脑
                  </Text>
                  {active ? (
                    <StatusDot color={peerOnline ? theme.green : theme.textTertiary} size={6} />
                  ) : null}
                </PressableScale>
              </View>

              {target === "cloud" ? null : active ? (
                <PressableScale
                  accessibilityLabel="配置电脑执行模式与工作区"
                  onPress={() => setDesktopPickerOpen(true)}
                  scaleTo={pressScale.subtle}
                  style={[styles.contextChip, { backgroundColor: theme.mode === "dark" ? theme.bgHover : theme.bgSubtle, borderColor: theme.border }]}
                >
                  <Text style={[styles.contextChipText, { color: theme.textSecondary }]} numberOfLines={1}>
                    {desktopMode === "task"
                      ? basename(desktopWorkspace || projects[0]?.path || "选择项目")
                      : "对话"}
                  </Text>
                  <ChevronDown size={12} color={theme.textTertiary} />
                </PressableScale>
              ) : (
                <PressableScale
                  accessibilityLabel="绑定电脑端"
                  onPress={() => router.push("/pair")}
                  scaleTo={pressScale.subtle}
                  style={[styles.contextChip, { backgroundColor: theme.blueBg, borderColor: theme.blueBg }]}
                >
                  <Text style={[styles.contextChipText, { color: theme.blue }]}>去绑定</Text>
                </PressableScale>
              )}
            </>
          }
        />
      </KeyboardAvoidingView>

      {/* 右上角更多菜单 */}
      <Sheet visible={moreOpen} onClose={() => setMoreOpen(false)} title="更多">
        <View style={styles.sheetBody}>
          <ListRow
            icon={ListChecks}
            title="派发远程桌面任务"
            subtitle={active ? active.hostName : "需先配对桌面端"}
            chevron
            onPress={() => {
              setMoreOpen(false);
              setTimeout(() => {
                if (!active) router.push("/pair");
                else setNewTaskOpen(true);
              }, 260);
            }}
          />
          <ListRow
            icon={MessageSquare}
            title="全部对话历史"
            subtitle={`共 ${conversations.length} 个云端会话`}
            chevron
            hideBorder
            onPress={() => {
              setMoreOpen(false);
              router.push("/chats");
            }}
          />
        </View>
      </Sheet>

      {/* 电脑目标配置抽屉（执行任务 / 桌面对话 + 项目工作区） */}
      <Sheet visible={desktopPickerOpen} onClose={() => setDesktopPickerOpen(false)} title={active?.hostName ?? "我的电脑"}>
        <ScrollView contentContainerStyle={styles.sheetBody}>
          <SectionLabel style={{ marginTop: 0 }}>指令模式</SectionLabel>
          <FilterChips
            options={[
              { value: "task" as const, label: "执行桌面任务" },
              { value: "chat" as const, label: "桌面对话" }
            ]}
            value={desktopMode}
            onChange={(mode) => {
              setDesktopMode(mode);
              if (mode === "chat") setDesktopPickerOpen(false);
            }}
          />
          <Text style={[styles.sheetSub, { color: theme.textTertiary }]}>
            {desktopMode === "task"
              ? "在所选项目目录直接派发 Agent 任务，读写文件与跑命令均受审批保护。"
              : "直接与桌面端本机模型流式对话，不创建任务工作流。"}
          </Text>

          {desktopMode === "task" ? (
            <>
              <SectionLabel>项目工作区</SectionLabel>
              {projects.length === 0 ? (
                <Text style={[styles.sheetSub, { color: theme.textTertiary }]}>桌面端暂未登记项目目录</Text>
              ) : (
                projects.map((project, idx) => {
                  const selected = project.path === desktopWorkspace;
                  return (
                    <ListRow
                      key={project.path}
                      icon={Folder}
                      title={project.name}
                      subtitle={project.path}
                      hideBorder={idx === projects.length - 1}
                      right={selected ? <Check size={17} color={theme.text} strokeWidth={2.3} /> : undefined}
                      onPress={() => {
                        setDesktopWorkspace(project.path);
                        setDesktopPickerOpen(false);
                      }}
                    />
                  );
                })
              )}
            </>
          ) : null}

          {capabilities.includes("remote.computer.v1") ? (
            <Button
              label="打开实时桌面画面"
              icon={Monitor}
              variant="secondary"
              onPress={() => {
                setDesktopPickerOpen(false);
                router.push("/computer");
              }}
            />
          ) : null}
        </ScrollView>
      </Sheet>

      <ApprovalSheet visible={approvalSheetOpen} onClose={() => setApprovalSheetOpen(false)} />
      <NewTaskSheet visible={newTaskOpen} onClose={() => setNewTaskOpen(false)} />
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  center: { flex: 1, alignItems: "center", justifyContent: "center" },
  bannerWrap: { paddingHorizontal: spacing.l, paddingBottom: spacing.xs },
  homeContent: {
    paddingHorizontal: spacing.l,
    paddingTop: spacing.l,
    paddingBottom: spacing.xl
  },
  greeting: {
    alignItems: "center",
    gap: 6,
    paddingVertical: spacing.l
  },
  greetingTitle: {
    fontSize: 26,
    lineHeight: 32,
    fontWeight: "700",
    letterSpacing: -0.4
  },
  greetingSub: {
    ...typeScale.headline,
    fontWeight: "400"
  },
  hairline: {
    height: StyleSheet.hairlineWidth,
    marginTop: spacing.s
  },
  devicePanel: {
    borderRadius: radius.l,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.m,
    marginVertical: spacing.s,
    gap: spacing.m
  },
  devicePanelHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between"
  },
  devicePanelTitle: {
    ...typeScale.footnote,
    fontWeight: "600",
    flex: 1
  },
  deviceActions: {
    flexDirection: "row",
    gap: spacing.s
  },
  deviceActionBtn: {
    flex: 1,
    height: 36,
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center"
  },
  deviceActionText: {
    ...typeScale.caption,
    fontWeight: "600"
  },
  chatContent: {
    paddingHorizontal: spacing.l,
    paddingTop: spacing.s,
    paddingBottom: spacing.xl,
    gap: spacing.l
  },
  attachmentList: {
    gap: spacing.xs,
    marginTop: spacing.xs
  },
  fileAttachment: {
    ...typeScale.caption,
    textDecorationLine: "underline"
  },
  loadOlder: {
    alignSelf: "center",
    marginBottom: spacing.s
  },
  userRow: {
    alignItems: "flex-end"
  },
  userBubble: {
    maxWidth: "82%",
    borderRadius: 20,
    paddingHorizontal: spacing.m + 4,
    paddingVertical: spacing.m - 1
  },
  userText: {
    ...typeScale.body,
    lineHeight: 22
  },
  assistantBlock: {
    gap: spacing.s
  },
  answerWrap: {
    gap: 2
  },
  errorCard: {
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.m,
    paddingVertical: spacing.s + 2,
    gap: spacing.s
  },
  errorCardBody: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: spacing.s
  },
  errorCardIcon: {
    marginTop: 2
  },
  errorCardText: {
    ...typeScale.footnote,
    flex: 1,
    lineHeight: 19
  },
  errorRetryBtn: {
    alignSelf: "flex-start",
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth
  },
  errorRetryText: {
    fontSize: 12,
    fontWeight: "600"
  },
  msgActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.xs,
    marginTop: 2
  },
  msgActionBtn: {
    width: 34,
    height: 34,
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center"
  },
  sheetBody: {
    paddingHorizontal: spacing.l,
    paddingBottom: spacing.l,
    gap: spacing.m
  },
  sheetSub: {
    ...typeScale.footnote,
    marginTop: -spacing.xs
  },
  targetSegment: {
    flexDirection: "row",
    alignItems: "center",
    padding: 2,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 2
  },
  targetBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 9,
    height: 28,
    borderRadius: radius.pill
  },
  targetText: {
    fontSize: 12,
    fontWeight: "600"
  },
  contextChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    height: 32,
    flexShrink: 1,
    minWidth: 0,
    paddingHorizontal: 9,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth
  },
  contextChipText: {
    fontSize: 12,
    fontWeight: "500",
    flexShrink: 1
  },
  topSlotStack: {
    gap: spacing.s
  },
  queueBox: {
    gap: 4,
    paddingVertical: 6,
    paddingHorizontal: 8,
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth
  },
  queueRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6
  },
  queueIndex: {
    ...typeScale.caption,
    fontWeight: "700",
    width: 12
  },
  queueText: {
    ...typeScale.footnote,
    fontWeight: "500",
    flex: 1
  },
  queueRemove: {
    padding: 2
  },
  queueHint: {
    ...typeScale.caption,
    fontWeight: "400"
  },
  thumbStrip: {
    flexDirection: "row",
    gap: spacing.s,
    paddingBottom: 2
  },
  thumbWrap: {
    width: 58,
    height: 58,
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden"
  },
  thumbImg: {
    width: "100%",
    height: "100%"
  },
  thumbRemove: {
    position: "absolute",
    top: 3,
    right: 3,
    width: 18,
    height: 18,
    borderRadius: radius.pill,
    backgroundColor: "rgba(0,0,0,0.68)",
    alignItems: "center",
    justifyContent: "center"
  },
  bubbleImages: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    marginBottom: 6
  },
  bubbleThumb: {
    width: 96,
    height: 96,
    borderRadius: radius.m
  },
  fileChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    height: 58,
    maxWidth: 196,
    paddingHorizontal: 10,
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth
  },
  fileChipMeta: {
    flex: 1,
    minWidth: 0,
    gap: 2
  },
  fileChipName: {
    fontSize: 12,
    fontWeight: "600"
  },
  fileChipSize: {
    fontSize: 11
  },
  fileChipRemove: {
    width: 18,
    height: 18,
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center"
  },
  bubbleFiles: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    marginBottom: 6
  },
  bubbleFileChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    maxWidth: 200,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: radius.s,
    borderWidth: StyleSheet.hairlineWidth
  },
  bubbleFileName: {
    fontSize: 12,
    fontWeight: "500",
    flexShrink: 1
  }
});
