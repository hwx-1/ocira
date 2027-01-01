import { KeyboardViewport, useTailLayout } from "@/navigation/KeyboardViewport";
import { useSheetExit } from "@/navigation/useSheetExit";
import { ChatStart } from "@/chat/ChatStart";
import { randomUUID } from "expo-crypto";
import { buildDesktopChatParams } from "@/chat/desktop-chat-message";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef } from "react";
import {
  ActivityIndicator,
  FlatList,
  Image,
  Keyboard,
  Platform,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View
} from "react-native";
import {
  ArrowDown,
  CodeXml,
  Lightbulb,
  Cloud,
  Cpu,
  Check,
  ChevronDown,
  CircleAlert,
  Copy,
  FileEdit,
  FileText,
  Folder,
  Laptop,
  ListChecks,
  Search,
  Monitor,
  MoreHorizontal,
  RefreshCw,
  Share2,
  Terminal,
  X
} from "lucide-react-native";
import { Orbit, Wordmark } from "@/components/OciraArt";
import { Compose, Computer, Inbox, Jobs, Notes, Scan, Talk } from "@/components/OciraIcons";
import { ApprovalSheet } from "@/tasks/ApprovalSheet";
import {
  CircleButton,
  ComposerAttachTray,
  ListRow,
  PillComposer,
  PillGroup,
  TopBar
} from "@/components/ChatChrome";
import { FloatingApprovalDock } from "@/tasks/FloatingApprovalDock";
import { Markdown } from "@/components/Markdown";
import { ModelIcon } from "@/components/ModelIcon";
import { NewTaskSheet } from "@/tasks/NewTaskSheet";
import { ThinkingBlock, TypewriterCursor } from "@/components/ThinkingBlock";
import { HistoryImage } from "@/chat/HistoryImage";
import { Appear, Banner, Button, Field, PressableScale, Screen, Sheet, StatusDot, useReducedMotion } from "@/components/ui";
import { ensureUploadedImages, type PickedImage } from "@/media/attachments";
import {
  canFlushChatQueue,
  createQueuedChatSend,
  enqueueChatSend,
  queuedChatSendLabel,
  removeChatSend,
  takeNextChatSend,
  type QueuedChatSend
} from "@/chat/chat-queue";
import { basename, isTaskActive } from "@/lib/format";
import { prefs } from "@/lib/storage";
import { splitThinkContent, takeTypewriterStep } from "@/chat/stream-text";
import type { ChatHistoryMessage, CloudAttachmentView, CloudModel } from "@/lib/types";
import { useVoiceInput } from "@/media/use-voice-input";
import { composeMessageWithFiles, formatFileSize } from "@/media/voice-text";
import {
  captureImageFromCamera,
  pickFilesFromDevice,
  pickImagesFromLibrary,
  type PickedFile
} from "@/media/voice";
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

const STARTERS = [
  { label: "梳理思路", icon: Lightbulb, tone: "amber", draft: "帮我梳理一下这个想法，列出关键问题和下一步行动。我的想法是" },
  { label: "总结文档", icon: Notes, tone: "green", draft: "请把以下内容整理成摘要，标明结论和待办事项。\n" },
  { label: "分析代码", icon: CodeXml, tone: "accent", draft: "解释这段代码的执行流程，指出可能出错的地方。\n" }
] as const;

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
  const reducedMotion = useReducedMotion();
  const { openDrawer } = useDrawer();
  const { activeId, openSeq, open, bind, conversations, refresh: refreshConversations } = useChat();
  const { active, peerOnline, protocol, tasks, approvals, projects, capabilities, request, subscribeEvents, startTask, uploadAttachment, resolveApproval } = useRemote();

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const inputRef = useRef<ComponentRef<typeof TextInput>>(null);
  const [input, setInput] = useState("");
  const [chatImages, setChatImages] = useState<PickedImage[]>([]);
  const [chatFiles, setChatFiles] = useState<PickedFile[]>([]);
  const [streaming, setStreaming] = useState(false);
  /** 对话进行中按回车/发送排队的消息，本轮回复结束（含用户手动停止）后立刻按 FIFO 发送 */
  const [queuedSends, setQueuedSends] = useState<QueuedChatSend[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [modelId, setModelId] = useState("");
  const [cloudModels, setCloudModels] = useState<CloudModel[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasOlderMessages, setHasOlderMessages] = useState(false);
  const historyRevision = useRef(0);
  const [historyRefresh, refreshHistory] = useState(0);
  const [olderCursor, setOlderCursor] = useState<string | null>(null);

  const [target, setTarget] = useState<"cloud" | "desktop">("cloud");
  const [desktopMode, setDesktopMode] = useState<"task" | "chat">("task");
  const [desktopWorkspace, setDesktopWorkspace] = useState("");
  const activeDevice = useRef(active?.pairingId);
  activeDevice.current = active?.pairingId;
  const [desktopSessionId, setDesktopSessionId] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [nested, setNested] = useState(false);
  const [panel, setPanel] = useState<"more" | "destination" | "project" | "model" | null>(null);
  const [showLatest, setShowLatest] = useState(false);
  const followTail = useRef(true);
  const trackingScroll = useRef(false);
  const pinToLatest = useCallback(() => {
    followTail.current = true;
    trackingScroll.current = false;
    setShowLatest(false);
  }, []);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [approvalSheetOpen, setApprovalSheetOpen] = useState(false);
  const [approvalBusy, setApprovalBusy] = useState(false);
  const [newTaskOpen, setNewTaskOpen] = useState(false);

  const [copiedId, setCopiedId] = useState<string | null>(null);


  const listRef = useRef<FlatList<ChatMessage>>(null);
  const tailLayout = useTailLayout(listRef, followTail, 80, setShowLatest);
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

  const displayName = session?.user.displayName || (session?.user.email ? session.user.email.split("@")[0] : session?.user.phone ?? "") || "";
  const runningTasks = useMemo(() => tasks.filter((t) => isTaskActive(t.status)), [tasks]);

  // The selected cloud model is separate from remote task models.
  const loadModels = useCallback(async () => {
    try {
      const [list, saved] = await Promise.all([
        api.fetchModels(),
        prefs.get<string>(LAST_CHAT_MODEL_PREF, "")
      ]);
      setCloudModels(list);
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
    if (desktopWorkspace && !projects.some((project) => project.path === desktopWorkspace)) setDesktopWorkspace("");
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
    pinToLatest();
    setPanel(null);
    setDesktopSessionId(null);
    if (activeIdRef.current) setTarget("cloud");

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
        historyRevision.current = page.historyRevision ?? 0;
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
        } else {
          conversationCacheRef.current.delete(targetId);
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
  }, [openSeq, historyRefresh, api, clearQueue, request, resetTypewriter, pinToLatest]);

  /** 加载更早消息：按 before 游标向前翻页并去重；切换会话后丢弃旧响应。 */
  const loadOlderMessages = useCallback(async () => {
    const requestedId = activeIdRef.current;
    if (!requestedId || !olderCursor || loadingOlder) return;
    const requestSeq = requestSeqRef.current;
    setLoadingOlder(true);
    try {
      const page = await api.fetchMessagePage(requestedId, { limit: 100, before: olderCursor });
      if (activeIdRef.current !== requestedId || requestSeqRef.current !== requestSeq) return;
      if ((page.historyRevision ?? 0) !== historyRevision.current) {
        conversationCacheRef.current.delete(requestedId);
        setMessages([]);
        refreshHistory(n => n + 1);
        return;
      }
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
      if (Platform.OS !== "ios" && followTail.current) listRef.current?.scrollToEnd({ animated: !reducedMotion });
    });
    const onHide = Keyboard.addListener(hideEvent, () => {
      setKeyboardOpen(false);
    });
    return () => {
      onShow.remove();
      onHide.remove();
    };
  }, [reducedMotion]);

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
      pinToLatest();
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
          const workspace = projects.some((project) => project.path === desktopWorkspace) ? desktopWorkspace : "";
          if (!workspace) {
            setPanel("project");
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
            if (activeDevice.current !== active.pairingId) throw new Error("已切换设备，请重新确认工作区。");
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
            projectPath: desktopWorkspace || undefined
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
      pinToLatest,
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
  const creatingTask = !queueingAllowed && streaming;
  const canSendDraft = hasDraft && !voice.listening && composerReady && !loadingHistory && !creatingTask;
  const routeLocked = streaming || loadingHistory || queuedSends.length > 0 || voice.listening;
  const currentModel = cloudModels.find((model) => model.id === modelId);
  const project = projects.find((item) => item.path === desktopWorkspace);
  const targetLabel = target === "cloud" ? "云端对话"
    : desktopMode === "chat" ? "电脑对话" : project ? `任务 · ${project.name || basename(project.path)}` : "选择项目";
  const title = activeId ? conversations.find((chat) => chat.id === activeId)?.title : undefined;
  const keyword = filter.trim().toLowerCase();
  const modelMatches = panel === "model" && keyword
    ? cloudModels.filter(item => (item.displayName || item.id).toLowerCase().includes(keyword)) : cloudModels;
  const projectMatches = panel === "project" && keyword
    ? projects.filter(item => (item.name + " " + item.path).toLowerCase().includes(keyword)) : projects;
  const menuExit = useSheetExit(() => setPanel(null));
  const showPanel = (name: "more" | "destination" | "model" | "project") => {
    Keyboard.dismiss();
    setToolsOpen(false);
    setFilter("");
    setNested(panel === "destination");
    setPanel(name);
  };

  // Never append a local desktop response to an existing cloud conversation (or vice versa).
  // Keep the draft and attachments; switching endpoints starts a clean thread before sending.
  const chooseDestination = (next: "cloud" | "chat" | "task", path = "") => {
    if (routeLocked) return;
    const crossing = (next === "cloud") !== (target === "cloud");
    if (crossing || (next !== "cloud" && (next !== desktopMode || path !== desktopWorkspace))) {
      setMessages([]);
      setDesktopSessionId(null);
      setHasOlderMessages(false);
      setOlderCursor(null);
      setError(null);
      open(null);
    }
    setTarget(next === "cloud" ? "cloud" : "desktop");
    if (next !== "cloud") {
      setDesktopMode(next);
      setDesktopWorkspace(path);
    }
    setPanel(null);
    void Haptics.selectionAsync();
  };

  /**
   * 输入区的唯一主按钮语义：空闲→发送；回复中→按钮变成停止键（点击才停止），
   * 此时按回车走这里入队，不会打断当前回复。
   */
  const handleComposerSend = useCallback(() => {
    if (!canSendDraft) return;
    setToolsOpen(false);
    if (streamingRef.current) {
      if (target === "desktop" && desktopMode === "chat") {
        try {
          buildDesktopChatParams(composeMessageWithFiles(input.trim(), chatFiles), chatImages, {
            sessionId: desktopSessionId, projectPath: desktopWorkspace || undefined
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
  }, [canSendDraft, chatFiles, chatImages, desktopMode, desktopSessionId, desktopWorkspace, input, queueDestination, sendText, target, updateQueue]);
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
          <View style={[styles.userBubble, { backgroundColor: theme.userBubble, borderColor: theme.userBubbleBorder }]}>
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
                  <View key={`${file.name}-${i}`} style={styles.bubbleFileChip}>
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
    const parsed = splitThinkContent(item.content);
    const combinedThinking = [item.thinking?.trim(), parsed.thinking].filter(Boolean).join("\n\n");
    const answerContent = parsed.content;
    const isThinkingNow =
      isGenerating && (parsed.inThinkTag || !answerContent);
    const showThinkingBlock = Boolean(combinedThinking) || isThinkingNow;

    return (
      <Appear offset={6} style={styles.assistantBlock}>
        <View style={styles.assistantName}>
          <Orbit size={25} />
          <Text style={[typeScale.callout, { color: theme.text, fontWeight: "600" }]}>Ocira</Text>
        </View>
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
          <View accessibilityRole="alert" style={styles.errorCard}>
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
                style={styles.errorRetryBtn}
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
              accessibilityLabel="重新生成"
              disabled={routeLocked}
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
        left={
          <View style={styles.homeMenu}>
            <CircleButton flat icon={Inbox} label="打开历史与菜单" onPress={openDrawer} />
          </View>
        }
        title={inConversation ? title || (target === "desktop" ? active?.hostName : "对话") : undefined}
        titleNode={inConversation ? undefined : <Wordmark width={78} />}
        right={
          <PillGroup>
            {[
              <CircleButton key="new" icon={Compose} label="新建对话" onPress={startNew} flat />,
              <CircleButton
                key="more"
                icon={MoreHorizontal}
                label="更多"
                onPress={() => showPanel("more")}
                flat
              />
            ]}
          </PillGroup>
        }
      />

      {error && error !== messages[messages.length - 1]?.error ? (
        <View style={styles.bannerWrap}>
          <Banner text={error} tone="red" onDismiss={() => setError(null)} />
        </View>
      ) : null}

      <KeyboardViewport style={styles.flex}>
        {loadingHistory ? (
          <View style={styles.center}>
            <ActivityIndicator color={theme.textTertiary} />
          </View>
        ) : !inConversation ? (
          <ChatStart greeting={greetingPrefix() + (displayName ? "，" + displayName : "")}
            starters={!input && !routeLocked && !toolsOpen && target === "cloud" ? STARTERS : []}
            onStart={draft => { setInput(current => current || draft); inputRef.current?.focus(); }}
            recent={!input && !hasDraft && !routeLocked && !toolsOpen && target === "cloud" ? conversations.slice(0, 2) : []}
            onResume={open} onHistory={() => router.push("/chats")} editing={keyboardOpen || toolsOpen}>
            {active ? (
              <>
                <ListRow icon={Computer} title={active.hostName}
                  subtitle={peerOnline ? `已连接 · 端到端加密 v${protocol}` : "已离线 · 查看上次同步的进度"}
                  hideBorder={runningTasks.length === 0 && !peerOnline}
                  right={<StatusDot color={peerOnline ? theme.green : theme.textTertiary} pulse={peerOnline} size={7} />}
                  onPress={() => showPanel("more")} />
                {runningTasks.length > 0 ? (
                  <ListRow icon={ListChecks} iconColor={theme.blue} title={`${runningTasks.length} 项任务进行中`}
                    subtitle={runningTasks[0].title || runningTasks[0].prompt}
                    hideBorder={!peerOnline}
                    chevron onPress={() => router.navigate("/(tabs)/tasks")} />
                ) : null}
                {peerOnline ? <ListRow icon={FileEdit} title="新建电脑任务" hideBorder chevron onPress={() => setNewTaskOpen(true)} /> : null}
              </>
            ) : (
              <ListRow icon={Computer} title="连接电脑" subtitle="扫码配对，远程派发任务和审批"
                right={<Scan size={24} color={theme.accent} />} onPress={() => router.push("/pair")} />
            )}
          </ChatStart>
        ) : (
          <View style={styles.flex}>
          <FlatList
            ref={listRef}
            maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
            keyboardDismissMode={Platform.OS === "ios" ? "interactive" : undefined}
            {...tailLayout}
            onScrollBeginDrag={() => { trackingScroll.current = true; tailLayout.onScrollBeginDrag(); }}
            onScroll={event => { if (trackingScroll.current) tailLayout.onScroll(event); }}
            scrollEventThrottle={64}
            onContentSizeChange={() => {
              if (followTail.current && !loadingOlder) listRef.current?.scrollToEnd({ animated: false });
            }}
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
                  onPress={() => { followTail.current = false; setShowLatest(true); void loadOlderMessages(); }}
                  style={styles.loadOlder}
                />
              ) : undefined
            }
          />
          {showLatest ? (
            <PressableScale accessibilityLabel="回到最新消息" containerStyle={styles.jumpWrap}
              style={[styles.jump, { backgroundColor: theme.bgActive }]}
              onPress={() => { pinToLatest(); listRef.current?.scrollToEnd({ animated: !reducedMotion }); }}>
              <ArrowDown size={19} color={theme.text} />
            </PressableScale>
          ) : null}
          </View>
        )}

        {approvals.length > 0 ? (
          <FloatingApprovalDock
            approvals={approvals}
            busy={approvalBusy}
            disabled={!peerOnline}
            onOpenAll={() => setApprovalSheetOpen(true)}
            onResolve={(approvalId, approved, feedback) => {
              const targetApproval = approvals.find((item) => item.approvalId === approvalId);
              if (!approved && targetApproval?.actionType === "plan.review" && !feedback?.trim()) {
                setApprovalSheetOpen(true);
                return;
              }
              setApprovalBusy(true);
              void resolveApproval(approvalId, approved, feedback)
                .catch((err) => setError(err instanceof Error ? err.message : String(err)))
                .finally(() => setApprovalBusy(false));
            }}
          />
        ) : null}

        <PillComposer
          inputRef={inputRef}
          value={input}
          onChangeText={setInput}
          placeholder={
            streaming && queueingAllowed
              ? "输入追问，发送后排队"
              : target === "cloud"
                ? "给 Ocira 发送消息"
                : !active
                  ? "请先绑定电脑端"
                  : desktopMode === "task"
                    ? `给 ${active.hostName} 下发任务指令…`
                    : `向 ${active.hostName} 本机模型提问…`
          }
          streaming={streaming && queueingAllowed}
          disabled={creatingTask || loadingHistory}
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
            creatingTask ? "正在派发任务…"
              : target === "desktop" && (!active || !peerOnline) ? "电脑已离线，重新连接后可发送。"
              : !keyboardOpen && target === "desktop" && desktopMode === "task" ? "直连本地项目目录，外部编辑器实时可见。需隔离分支请选「新建电脑任务」。"
              : undefined
          }
          topSlot={
            queuedSends.length > 0 || chatImages.length > 0 || chatFiles.length > 0 ? (
              <View style={styles.topSlotStack}>
                {queuedSends.length > 0 ? (
                  <ScrollView style={styles.queueBox} nestedScrollEnabled keyboardShouldPersistTaps="handled">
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
                  </ScrollView>
                ) : null}
                {chatImages.length > 0 || chatFiles.length > 0 ? (
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.thumbStrip}>
                {chatImages.map((img) => (
                  <View key={img.localId} style={styles.thumbWrap}>
                    <Image source={{ uri: img.uri }} style={styles.thumbImg} />
                    <PressableScale
                      accessibilityLabel="移除图片"
                      onPress={() => setChatImages((prev) => prev.filter((item) => item.localId !== img.localId))}
                      hitSlop={10}
                      containerStyle={styles.thumbRemoveWrap}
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
                      <Text style={[styles.fileChipSize, { color: theme.textSecondary }]} numberOfLines={1}>
                        {file.textContent?.trim() ? formatFileSize(file.size) : "仅发送文件名，无法读取内容"}
                      </Text>
                    </View>
                    <PressableScale
                      accessibilityLabel={`移除文件 ${file.name}`}
                      onPress={() => setChatFiles((prev) => prev.filter((item) => item.localId !== file.localId))}
                      hitSlop={10}
                      style={styles.fileChipRemove}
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
              <PressableScale
                accessibilityLabel={`发送到：${targetLabel}，${target === "cloud" ? currentModel?.displayName ?? "未选择模型" : active?.hostName ?? "未连接电脑"}`}
                accessibilityState={{ disabled: routeLocked, expanded: panel === "destination" }}
                disabled={routeLocked}
                onPress={() => showPanel("destination")}
                containerStyle={styles.targetWrap}
                style={[styles.contextChip, { backgroundColor: theme.accentSoft }]}
              >
                {target === "cloud" ? <Cloud size={15} color={theme.accent} /> : <Laptop size={15} color={theme.accent} />}
                <Text style={[styles.contextChipText, { color: theme.accent }]} numberOfLines={1}>{targetLabel}</Text>
                {!routeLocked ? <ChevronDown size={13} color={theme.accent} /> : null}
              </PressableScale>
              {target === "cloud" && !streaming ? (
                <PressableScale
                  accessibilityLabel={`切换云端模型，${currentModel?.displayName ?? "未选择模型"}`}
                  disabled={routeLocked}
                  onPress={() => showPanel("model")}
                  containerStyle={styles.modelWrap}
                  style={styles.modelButton}>
                  {currentModel ? (
                    <ModelIcon id={currentModel.id} displayName={currentModel.displayName} source="official" size={14} />
                  ) : null}
                  <Text style={[styles.modelLabel, { color: theme.textSecondary }]} numberOfLines={1}>
                    {currentModel?.displayName || "选模型"}
                  </Text>
                  {!routeLocked && <ChevronDown size={12} color={theme.textTertiary} />}
                </PressableScale>
              ) : null}
            </>
          }
        />
      </KeyboardViewport>

      <Sheet art={panel === "model" ? "model" : panel === "project" ? "folder" : panel === "more" ? "chat" : "send"} visible={panel !== null} onDismiss={menuExit.onDismiss} onClose={() => setPanel(null)}
        title={panel === "more" ? "更多" : panel === "project" ? "选择项目" : panel === "model" ? "云端模型" : "发送到"}
        onBack={nested ? () => showPanel("destination") : undefined}>
        <ScrollView key={panel} contentContainerStyle={styles.sheetBody} keyboardShouldPersistTaps="handled">
          {panel === "more" ? (
            <>
              <ListRow icon={Talk} title="对话历史" subtitle="搜索、归档和管理对话" chevron onPress={() => menuExit.leave(() => router.push("/chats"))} />
              <ListRow icon={Jobs} title="查看任务" subtitle="查看进度与验收结果" chevron onPress={() => menuExit.leave(() => router.navigate("/(tabs)/tasks"))} />
              {active ? (
                <>
                  <ListRow icon={Terminal} title="终端" subtitle={active.hostName} chevron
                    onPress={() => menuExit.leave(() => router.navigate("/(tabs)/terminals"))} />
                  {capabilities.includes("remote.computer.v1") ? (
                    <ListRow icon={Monitor} title="实时桌面" chevron onPress={() => menuExit.leave(() => router.push("/computer"))} />
                  ) : null}
                </>
              ) : (
                <ListRow icon={Computer} title="连接电脑" chevron onPress={() => menuExit.leave(() => router.push("/pair"))} />
              )}
            </>
          ) : panel === "model" ? (
            <>
              {cloudModels.length > 5 || filter ? <Field icon={Search} accessibilityLabel="搜索云端模型" value={filter}
                autoCapitalize="none" onChangeText={setFilter} placeholder="搜索模型名称" /> : null}
              {filter && !modelMatches.length ? <Text style={{ color: theme.textSecondary }}>没有匹配的模型</Text> : null}
              {modelMatches.map((model) => (
                <ListRow
                  key={model.id}
                  lead={<ModelIcon id={model.id} displayName={model.displayName} source="official" size={18} />}
                  title={model.displayName}
                  selected={model.id === modelId}
                  disabled={!model.available || routeLocked} subtitle={model.available ? undefined : "暂不可用"}
                  right={model.id === modelId ? <Check size={18} color={theme.text} /> : undefined}
                  onPress={() => {
                    setModelId(model.id);
                    void prefs.set(LAST_CHAT_MODEL_PREF, model.id);
                    chooseDestination("cloud");
                  }} />
              ))}
              {!cloudModels.some((model) => model.available) ? (
                <Button icon={RefreshCw} label="重新获取模型" variant="secondary" onPress={() => void loadModels()} />
              ) : null}
            </>
          ) : panel === "project" ? (
            <>
              <Text style={[styles.sheetSub, { color: theme.textSecondary }]}>
                {projects.length ? "快捷派发使用独立工作树，请选择 Git 仓库根目录。普通文件夹或需要计划审批时，请使用「新建电脑任务」。" : "请先在电脑端添加项目目录。"}
              </Text>
              {projects.length > 5 || filter ? <Field icon={Search} accessibilityLabel="搜索电脑项目" value={filter}
                autoCapitalize="none" onChangeText={setFilter} placeholder="搜索项目或路径" /> : null}
              {filter && !projectMatches.length ? <Text style={{ color: theme.textSecondary }}>没有匹配的项目</Text> : null}
              {projectMatches.map((item) => (
                <ListRow key={item.path} icon={Folder} title={item.name} subtitle={item.path}
                  selected={item.path === desktopWorkspace && target === "desktop" && desktopMode === "task"}
                  disabled={routeLocked || !active || !peerOnline}
                  right={item.path === desktopWorkspace && target === "desktop" && desktopMode === "task" ? <Check size={18} color={theme.text} /> : undefined}
                  onPress={() => chooseDestination("task", item.path)} />
              ))}
            </>
          ) : panel === "destination" ? (
            <>
              <ListRow icon={Cloud} title="云端对话" selected={target === "cloud"} disabled={routeLocked}
                right={target === "cloud" ? <Check size={18} color={theme.text} /> : undefined}
                onPress={() => chooseDestination("cloud")} />
              <ListRow
                icon={currentModel ? undefined : Cpu}
                lead={currentModel ? <ModelIcon id={currentModel.id} displayName={currentModel.displayName} source="official" size={18} /> : undefined}
                title="云端模型"
                subtitle={currentModel?.displayName ?? "选择可用模型"}
                chevron
                disabled={routeLocked}
                onPress={() => showPanel("model")}
              />
              {active ? (
                <>
                  <ListRow icon={Computer} title="电脑对话" subtitle={peerOnline ? active.hostName : "电脑已离线"}
                    selected={target === "desktop" && desktopMode === "chat"} disabled={routeLocked || !peerOnline}
                    right={target === "desktop" && desktopMode === "chat" ? <Check size={18} color={theme.text} /> : undefined}
                    onPress={() => chooseDestination("chat")} />
                  <ListRow icon={Folder} title="执行电脑任务" disabled={routeLocked || !peerOnline}
                    subtitle={peerOnline ? project?.path ?? "选择工作区" : "电脑已离线"} chevron onPress={() => showPanel("project")} />
                </>
              ) : (
                <ListRow icon={Computer} title="连接电脑" chevron onPress={() => menuExit.leave(() => router.push("/pair"))} />
              )}
              {inConversation ? <Text style={[styles.sheetSub, { color: theme.textSecondary }]}>切换发送位置会开启新对话，并保留当前草稿。</Text> : null}
            </>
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
  homeMenu: { width: 88 },
  assistantName: { flexDirection: "row", alignItems: "center", gap: 7 },
  modelWrap: { flex: 1, minWidth: 0 },
  modelButton: { minHeight: 42, gap: 5, flexDirection: "row", alignItems: "center" },
  modelLabel: { ...typeScale.caption, flexShrink: 1 },
  jumpWrap: { position: "absolute", bottom: spacing.s, alignSelf: "center" },
  jump: { width: 44, height: 44, borderRadius: radius.pill, alignItems: "center", justifyContent: "center" },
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
    fontWeight: "500"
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
    borderRadius: 18,
    borderBottomRightRadius: radius.xs,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.m + 2,
    paddingVertical: spacing.s + 2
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
    minHeight: 44,
    borderRadius: radius.pill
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
    width: 44,
    height: 44,
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center"
  },
  sheetBody: {
    paddingHorizontal: spacing.l,
    paddingBottom: spacing.l,
    gap: spacing.xs
  },
  sheetSub: {
    ...typeScale.footnote,
    marginTop: -spacing.xs
  },
  targetWrap: { maxWidth: "100%", minWidth: 0 },
  contextChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    minHeight: 38,
    paddingHorizontal: 9,
    borderRadius: radius.pill,
    minWidth: 0
  },
  contextChipText: { ...typeScale.caption, fontWeight: "600", flexShrink: 1 },
  topSlotStack: {
    gap: spacing.s
  },
  queueBox: { maxHeight: 110 },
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
  queueRemove: { width: 40, height: 40, alignItems: "center", justifyContent: "center" },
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
    overflow: "hidden"
  },
  thumbImg: {
    width: "100%",
    height: "100%"
  },
  thumbRemoveWrap: { position: "absolute", top: 3, right: 3 },
  thumbRemove: {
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
    borderRadius: radius.m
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
    borderRadius: radius.s
  },
  bubbleFileName: {
    fontSize: 12,
    fontWeight: "500",
    flexShrink: 1
  }
});
