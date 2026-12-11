import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Image,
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
  Camera,
  Check,
  ChevronDown,
  Copy,
  FileEdit,
  Folder,
  Image as ImageIcon,
  Laptop,
  ListChecks,
  Menu,
  MessageSquare,
  Mic,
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
  FilterChips,
  ListRow,
  PillComposer,
  PillGroup,
  SectionLabel,
  TopBar
} from "@/components/ChatChrome";
import { Markdown } from "@/components/Markdown";
import { NewTaskSheet } from "@/components/NewTaskSheet";
import { Appear, Banner, Button, PressableScale, Screen, Sheet, StatusDot, TypingDots } from "@/components/ui";
import { ensureUploadedImages, type PickedImage } from "@/lib/attachments";
import { basename, formatRelativeTime, isTaskActive } from "@/lib/format";
import { prefs } from "@/lib/storage";
import type { ChatHistoryMessage } from "@/lib/types";
import { useVoiceInput } from "@/lib/use-voice-input";
import { captureImageFromCamera, pickImagesFromLibrary } from "@/lib/voice";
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
  images?: string[];
  modelId?: string;
}

const DEFAULT_MODEL_ID = "deepseek-v4.1-flash";
const LAST_CHAT_MODEL_PREF = "last-chat-model-id";

function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === "AbortError" || /abort/i.test(err.message));
}

function toChatMessage(message: ChatHistoryMessage): ChatMessage | null {
  if (message.role === "system") return null;
  return {
    id: message.id,
    role: message.role,
    content: message.content,
    modelId: message.modelId ?? undefined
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
  const [streaming, setStreaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [modelId, setModelId] = useState("");
  const [loadingHistory, setLoadingHistory] = useState(false);

  const [target, setTarget] = useState<"cloud" | "desktop">("cloud");
  const [desktopMode, setDesktopMode] = useState<"task" | "chat">("task");
  const [desktopWorkspace, setDesktopWorkspace] = useState("");
  const [desktopSessionId, setDesktopSessionId] = useState<string | null>(null);
  const [desktopPickerOpen, setDesktopPickerOpen] = useState(false);

  const [deviceExpanded, setDeviceExpanded] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [approvalSheetOpen, setApprovalSheetOpen] = useState(false);
  const [newTaskOpen, setNewTaskOpen] = useState(false);

  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [feedbackMap, setFeedbackMap] = useState<Record<string, "up" | "down">>({});

  const listRef = useRef<FlatList<ChatMessage>>(null);
  const abortRef = useRef<AbortController | null>(null);
  const desktopChatIdRef = useRef<string | null>(null);
  const desktopAssistantIdRef = useRef<string | null>(null);
  const requestSeqRef = useRef(0);
  const messageSeqRef = useRef(0);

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

  // 订阅桌面端本机对话流（chat.delta / chat.done / chat.error）
  useEffect(
    () =>
      subscribeEvents((event) => {
        const activeChatId = desktopChatIdRef.current;
        if (!activeChatId || String(event.chatId ?? "") !== activeChatId) return;
        const assistantId = desktopAssistantIdRef.current;
        if (event.type === "chat.delta" && assistantId) {
          const delta = String(event.delta ?? "");
          if (!delta) return;
          setMessages((prev) =>
            prev.map((m) => (m.id === assistantId ? { ...m, content: m.content + delta } : m))
          );
        } else if (event.type === "chat.done") {
          desktopChatIdRef.current = null;
          desktopAssistantIdRef.current = null;
          setStreaming(false);
        } else if (event.type === "chat.error") {
          desktopChatIdRef.current = null;
          desktopAssistantIdRef.current = null;
          setStreaming(false);
          setError(String(event.message ?? "桌面对话失败"));
        }
      }),
    [subscribeEvents]
  );

  useEffect(() => {
    requestSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setStreaming(false);
    setError(null);

    if (openSeq === 0) return;
    if (!activeId) {
      setMessages([]);
      return;
    }
    let cancelled = false;
    setLoadingHistory(true);
    void api
      .fetchConversationMessages(activeId)
      .then((history) => {
        if (cancelled) return;
        setMessages(history.map(toChatMessage).filter((item): item is ChatMessage => item !== null));
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoadingHistory(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeId, openSeq, api]);

  useEffect(() => {
    if (messages.length === 0) return;
    const timer = setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 60);
    return () => clearTimeout(timer);
  }, [messages]);

  const stop = useCallback(() => {
    abortRef.current?.abort();
    if (desktopChatIdRef.current) {
      const chatId = desktopChatIdRef.current;
      desktopChatIdRef.current = null;
      desktopAssistantIdRef.current = null;
      setStreaming(false);
      void request("chat.cancel", { chatId }).catch(() => undefined);
    }
  }, [request]);

  const startNew = useCallback(() => {
    requestSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    if (desktopChatIdRef.current) {
      const chatId = desktopChatIdRef.current;
      desktopChatIdRef.current = null;
      desktopAssistantIdRef.current = null;
      void request("chat.cancel", { chatId }).catch(() => undefined);
    }
    setDesktopSessionId(null);
    setStreaming(false);
    setMessages([]);
    setInput("");
    setError(null);
    open(null);
  }, [open, request]);

  const sendText = useCallback(
    async (rawText: string, forceCloud = false) => {
      const text = rawText.trim();
      const attached = forceCloud ? [] : chatImages;
      if ((!text && attached.length === 0) || streaming) return;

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
              prompt: text || "请查看附带的图片",
              workspace,
              isolation: "local",
              attachmentIds
            });
            setInput("");
            setChatImages([]);
            router.push({ pathname: "/task/[id]", params: { id: result.taskId } });
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
          } finally {
            setStreaming(false);
          }
          return;
        }

        // 桌面对话模式：经 E2EE 直连桌面引擎 chat.send 流式回复
        messageSeqRef.current += 1;
        const userMessage: ChatMessage = {
          id: `desk-u-${messageSeqRef.current}`,
          role: "user",
          content: text,
          images: attached.map((img) => img.uri)
        };
        messageSeqRef.current += 1;
        const assistantId = `desk-a-${messageSeqRef.current}`;
        setMessages((prev) => [
          ...prev,
          userMessage,
          { id: assistantId, role: "assistant", content: "", modelId: active.hostName }
        ]);
        setInput("");
        setChatImages([]);
        setError(null);
        setStreaming(true);
        desktopAssistantIdRef.current = assistantId;
        try {
          const res = await request<{ chatId: string; sessionId: string }>("chat.send", {
            messages: [{ role: "user", content: text || "请查看图片" }],
            ...(desktopSessionId ? { sessionId: desktopSessionId } : {})
          });
          desktopChatIdRef.current = res.chatId;
          if (res.sessionId) setDesktopSessionId(res.sessionId);
        } catch (err) {
          desktopChatIdRef.current = null;
          desktopAssistantIdRef.current = null;
          setStreaming(false);
          setMessages((prev) => prev.filter((m) => !(m.id === assistantId && !m.content)));
          setError(err instanceof Error ? err.message : String(err));
        }
        return;
      }

      if (!modelId) {
        setError("云端暂无可用模型，请稍后再试");
        return;
      }

      messageSeqRef.current += 1;
      const userMessage: ChatMessage = {
        id: `local-u-${messageSeqRef.current}`,
        role: "user",
        content: text,
        images: attached.map((img) => img.uri)
      };
      messageSeqRef.current += 1;
      const assistantId = `local-a-${messageSeqRef.current}`;

      setMessages((prev) => [
        ...prev,
        userMessage,
        { id: assistantId, role: "assistant", content: "", modelId }
      ]);
      setInput("");
      setChatImages([]);
      setError(null);

      const controller = new AbortController();
      abortRef.current = controller;
      requestSeqRef.current += 1;
      const requestId = requestSeqRef.current;
      setStreaming(true);

      try {
        const result = await api.streamChat({
          model: modelId,
          conversationId: activeId,
          message: text,
          images: attached.map((img) => ({ mimeType: img.mimeType, data: img.base64 })),
          signal: controller.signal,
          onDelta: (delta) => {
            if (requestSeqRef.current !== requestId) return;
            setMessages((prev) =>
              prev.map((m) => (m.id === assistantId ? { ...m, content: m.content + delta } : m))
            );
          }
        });
        if (requestSeqRef.current !== requestId) return;
        if (result.conversationId && result.conversationId !== activeId) bind(result.conversationId);
        void refreshConversations();
      } catch (err) {
        if (requestSeqRef.current !== requestId) return;
        if (isAbortError(err)) {
          setMessages((prev) => prev.filter((m) => !(m.id === assistantId && !m.content)));
        } else {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (requestSeqRef.current === requestId) {
          setStreaming(false);
          abortRef.current = null;
        }
      }
    },
    [
      active,
      activeId,
      api,
      bind,
      chatImages,
      desktopMode,
      desktopSessionId,
      desktopWorkspace,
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

  /** 等底部抽屉 Modal 退出动画结束后再弹出原生选择器或下一个 Modal，避免 iOS 冲突导致无响应 */
  const runAfterToolsClose = useCallback((action: () => void) => {
    setToolsOpen(false);
    setTimeout(action, 260);
  }, []);

  const handlePickLibrary = useCallback(() => {
    runAfterToolsClose(() => {
      void (async () => {
        try {
          const picked = await pickImagesFromLibrary(chatImages.length);
          if (picked.length > 0) setChatImages((prev) => [...prev, ...picked]);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })();
    });
  }, [chatImages.length, runAfterToolsClose]);

  const handlePickCamera = useCallback(() => {
    runAfterToolsClose(() => {
      void (async () => {
        try {
          const photo = await captureImageFromCamera(chatImages.length);
          if (photo) setChatImages((prev) => [...prev, photo]);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })();
    });
  }, [chatImages.length, runAfterToolsClose]);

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
    for (let i = assistantIndex - 1; i >= 0; i--) {
      if (messages[i]?.role === "user") {
        void sendText(messages[i].content);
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
            {item.content ? (
              <Text style={[styles.userText, { color: theme.userBubbleText }]} selectable>
                {item.content}
              </Text>
            ) : null}
          </View>
        </Appear>
      );
    }

    const isLast = index === messages.length - 1;
    const isGenerating = streaming && isLast;
    const feedback = feedbackMap[item.id];

    return (
      <Appear offset={6} style={styles.assistantBlock}>
        {item.content ? (
          <Markdown content={item.content} />
        ) : (
          <View style={styles.typingWrap}>
            <TypingDots color={theme.textTertiary} />
          </View>
        )}
        {!isGenerating && item.content ? (
          <View style={styles.msgActions}>
            <PressableScale
              accessibilityLabel="复制回答"
              onPress={() => void handleCopy(item.id, item.content)}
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
              onPress={() => void handleShare(item.content)}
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
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        keyboardVerticalOffset={84}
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
          />
        )}

        <PillComposer
          value={input}
          onChangeText={setInput}
          placeholder={
            target === "cloud"
              ? "给 ocira 发送消息"
              : !active
                ? "请先绑定电脑端"
                : desktopMode === "task"
                  ? `给 ${active.hostName} 下发任务指令…`
                  : `向 ${active.hostName} 本机模型提问…`
          }
          streaming={streaming}
          canSend={
            (Boolean(input.trim()) || chatImages.length > 0) &&
            !streaming &&
            !voice.listening &&
            (target === "cloud" ? Boolean(modelId) : Boolean(active && peerOnline))
          }
          onSend={() => {
            if (voice.listening) voice.stop();
            void sendText(input);
          }}
          onStop={stop}
          onPressPlus={() => setToolsOpen(true)}
          onPressVoice={voice.toggle}
          voiceListening={voice.listening}
          voiceElapsedSec={voice.elapsedSec}
          voiceLevel={voice.level}
          onStopVoice={voice.stop}
          onCancelVoice={voice.cancel}
          footnote={
            !inConversation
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
            chatImages.length > 0 ? (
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
              </ScrollView>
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

      {/* + 添加内容与工具抽屉 */}
      <Sheet visible={toolsOpen} onClose={() => setToolsOpen(false)} title="添加内容">
        <View style={styles.sheetBody}>
          <Text style={[styles.sheetSub, { color: theme.textTertiary }]}>
            本机对话与电脑远程任务使用不同的执行环境
          </Text>
          <View style={styles.toolsGrid}>
            {[
              {
                icon: Camera,
                label: "拍照",
                onPress: handlePickCamera
              },
              {
                icon: ImageIcon,
                label: "相册图片",
                onPress: handlePickLibrary
              },
              {
                icon: Mic,
                label: "语音输入",
                onPress: () => runAfterToolsClose(() => void voice.start())
              },
              {
                icon: ListChecks,
                label: "远程任务",
                onPress: () =>
                  runAfterToolsClose(() => {
                    if (!active) router.push("/pair");
                    else setNewTaskOpen(true);
                  })
              }
            ].map((tool) => {
              const Icon = tool.icon;
              return (
                <PressableScale
                  key={tool.label}
                  accessibilityLabel={tool.label}
                  onPress={tool.onPress}
                  scaleTo={pressScale.strong}
                  style={[styles.toolTile, { backgroundColor: theme.bgSubtle }]}
                >
                  <Icon size={22} color={theme.text} strokeWidth={1.8} />
                  <Text style={[styles.toolLabel, { color: theme.text }]}>{tool.label}</Text>
                </PressableScale>
              );
            })}
          </View>
        </View>
      </Sheet>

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
  typingWrap: {
    paddingVertical: spacing.s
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
  toolsGrid: {
    flexDirection: "row",
    gap: spacing.s
  },
  toolTile: {
    flex: 1,
    aspectRatio: 1,
    borderRadius: radius.l,
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.s
  },
  toolLabel: {
    ...typeScale.caption,
    fontWeight: "500"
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
  }
});
