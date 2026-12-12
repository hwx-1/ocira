import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  FlatList,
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
  Laptop,
  ListChecks,
  Menu,
  MessageSquare,
  Mic,
  MoreHorizontal,
  Paperclip,
  RefreshCw,
  Share2,
  ShieldCheck,
  SquarePen,
  ThumbsDown,
  ThumbsUp
} from "lucide-react-native";
import { ApprovalSheet } from "@/components/ApprovalSheet";
import {
  CircleButton,
  ListRow,
  PillComposer,
  PillGroup,
  SectionLabel,
  TopBar
} from "@/components/ChatChrome";
import { Markdown } from "@/components/Markdown";
import { NewTaskSheet } from "@/components/NewTaskSheet";
import { Appear, Banner, Button, PressableScale, Screen, Sheet, TypingDots } from "@/components/ui";
import { HistoryImage } from "@/components/HistoryImage";
// 历史消息分页与图片附件
import { formatRelativeTime, isTaskActive } from "@/lib/format";
import { prefs } from "@/lib/storage";
import type { ChatHistoryMessage, CloudAttachmentView, CloudModel } from "@/lib/types";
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
  modelId?: string;
  createdAt?: number;
  attachments?: CloudAttachmentView[];
}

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

function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === "AbortError" || /abort/i.test(err.message));
}

function toChatMessage(message: ChatHistoryMessage): ChatMessage | null {
  if (message.role === "system") return null;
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
  const { active, peerOnline, protocol, tasks, approvals } = useRemote();

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [models, setModels] = useState<CloudModel[]>([]);
  const [modelId, setModelId] = useState("");
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasOlderMessages, setHasOlderMessages] = useState(false);
  const [olderCursor, setOlderCursor] = useState<string | null>(null);

  const [deviceExpanded, setDeviceExpanded] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [approvalSheetOpen, setApprovalSheetOpen] = useState(false);
  const [newTaskOpen, setNewTaskOpen] = useState(false);

  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [feedbackMap, setFeedbackMap] = useState<Record<string, "up" | "down">>({});

  const listRef = useRef<FlatList<ChatMessage>>(null);
  const abortRef = useRef<AbortController | null>(null);
  const requestSeqRef = useRef(0);
  const messageSeqRef = useRef(0);

  const displayName = session?.user.displayName || session?.user.email.split("@")[0] || "";
  const runningTasks = useMemo(() => tasks.filter((t) => isTaskActive(t.status)), [tasks]);
  const currentModel = useMemo(
    () => models.find((m) => m.id === modelId) ?? null,
    [models, modelId]
  );

  const loadModels = useCallback(async () => {
    try {
      const [list, saved] = await Promise.all([
        api.fetchModels(),
        prefs.get<string>(LAST_CHAT_MODEL_PREF, "")
      ]);
      setModels(list);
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
    requestSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setStreaming(false);
    setError(null);
    setHasOlderMessages(false);
    setOlderCursor(null);
    setLoadingOlder(false);

    if (openSeq === 0) return;
    if (!activeId) {
      setMessages([]);
      return;
    }
    let cancelled = false;
    setLoadingHistory(true);
    void api
      .fetchMessagePage(activeId, { limit: 100 })
      .then((page) => {
        if (cancelled) return;
        setMessages(page.messages.map(toChatMessage).filter((item): item is ChatMessage => item !== null));
        setHasOlderMessages(page.hasMore);
        setOlderCursor(page.nextCursor);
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

  const loadOlderMessages = useCallback(async () => {
    if (!activeId || !olderCursor || loadingOlder) return;
    const requestedId = activeId;
    const requestSeq = requestSeqRef.current;
    setLoadingOlder(true);
    try {
      const page = await api.fetchMessagePage(requestedId, { limit: 100, before: olderCursor });
      if (activeId !== requestedId || requestSeqRef.current !== requestSeq) return;
      const older = page.messages
        .map(toChatMessage)
        .filter((item): item is ChatMessage => item !== null);
      setMessages((current) => mergeMessagePages(older, current));
      setHasOlderMessages(page.hasMore);
      setOlderCursor(page.nextCursor);
    } catch (err) {
      if (activeId === requestedId) setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingOlder(false);
    }
  }, [activeId, api, loadingOlder, olderCursor]);

  useEffect(() => {
    if (messages.length === 0 || loadingOlder) return;
    const timer = setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 60);
    return () => clearTimeout(timer);
  }, [messages]);

  const selectModel = useCallback((id: string) => {
    setModelId(id);
    setModelPickerOpen(false);
    void prefs.set(LAST_CHAT_MODEL_PREF, id);
  }, []);

  const stop = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const startNew = useCallback(() => {
    requestSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setStreaming(false);
    setMessages([]);
    setInput("");
    setError(null);
    open(null);
  }, [open]);

  const sendText = useCallback(
    async (rawText: string) => {
      const text = rawText.trim();
      if (!text || streaming) return;
      if (!modelId) {
        setError("云端暂无可用模型，请稍后再试");
        return;
      }

      messageSeqRef.current += 1;
      const userMessage: ChatMessage = { id: `local-u-${messageSeqRef.current}`, role: "user", content: text };
      messageSeqRef.current += 1;
      const assistantId = `local-a-${messageSeqRef.current}`;

      setMessages((prev) => [
        ...prev,
        userMessage,
        { id: assistantId, role: "assistant", content: "", modelId }
      ]);
      setInput("");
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
          clientMessageId: userMessage.id,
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
    [activeId, api, bind, modelId, refreshConversations, streaming]
  );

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

  const handleVoiceHint = () => {
    Alert.alert("语音输入", "语音转文字即将接入，当前可先使用系统键盘听写或文字输入。");
  };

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

    return (
      <Appear offset={6} style={styles.assistantBlock}>
        {item.content ? <Markdown content={item.content} /> : null}
        {renderAttachments(item)}
        {!item.content && !(item.attachments?.length ?? 0) ? (
          <View style={styles.typingWrap}>
            <TypingDots color={theme.textTertiary} />
          </View>
        ) : null}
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
                      <PressableScale
                        onPress={() => setNewTaskOpen(true)}
                        scaleTo={pressScale.subtle}
                        style={[styles.deviceActionBtn, { backgroundColor: theme.bg, borderColor: theme.border }]}
                      >
                        <Text style={[styles.deviceActionText, { color: theme.text }]}>派发远程任务</Text>
                      </PressableScale>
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
                    subtitle={`${chat.deviceName || "云端"} · ${chat.messageCount ?? 0} 条消息`}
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
          placeholder="问点什么"
          streaming={streaming}
          canSend={Boolean(input.trim()) && !streaming && Boolean(modelId)}
          onSend={() => void sendText(input)}
          onStop={stop}
          onPressPlus={() => setToolsOpen(true)}
          onPressVoice={handleVoiceHint}
          footnote={!inConversation ? "ocira 可能会出错，重要操作请先确认。" : undefined}
        />
      </KeyboardAvoidingView>

      {/* + 添加内容与工具抽屉 */}
      <Sheet visible={toolsOpen} onClose={() => setToolsOpen(false)} title="添加内容">
        <View style={styles.sheetBody}>
          <Text style={[styles.sheetSub, { color: theme.textTertiary }]}>
            云端对话与远程任务使用不同的执行环境
          </Text>
          <View style={styles.toolsGrid}>
            {[
              {
                icon: Camera,
                label: "拍照",
                onPress: () => {
                  setToolsOpen(false);
                  Alert.alert("云端对话拍照", "云端对话图片附件即将支持；如需发图给桌面 Agent，请点「远程任务」。");
                }
              },
              {
                icon: Paperclip,
                label: "文件",
                onPress: () => {
                  setToolsOpen(false);
                  Alert.alert("文件附件", "云端对话文件上传即将支持；桌面端项目文件请通过「远程任务」操作。");
                }
              },
              {
                icon: Mic,
                label: "语音输入",
                onPress: () => {
                  setToolsOpen(false);
                  handleVoiceHint();
                }
              },
              {
                icon: ListChecks,
                label: "远程任务",
                onPress: () => {
                  setToolsOpen(false);
                  setNewTaskOpen(true);
                }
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

          {models.length > 0 ? (
            <PressableScale
              accessibilityLabel="切换模型"
              onPress={() => {
                setToolsOpen(false);
                setModelPickerOpen(true);
              }}
              scaleTo={pressScale.subtle}
              style={[styles.modelTrigger, { backgroundColor: theme.bgSubtle, borderColor: theme.border }]}
            >
              <Text style={[styles.modelTriggerLabel, { color: theme.textSecondary }]}>当前模型</Text>
              <View style={styles.modelTriggerRight}>
                <Text style={[styles.modelTriggerName, { color: theme.text }]} numberOfLines={1}>
                  {currentModel?.displayName ?? modelId}
                </Text>
                <ChevronDown size={16} color={theme.textSecondary} />
              </View>
            </PressableScale>
          ) : null}
        </View>
      </Sheet>

      {/* 模型切换抽屉 */}
      <Sheet visible={modelPickerOpen} onClose={() => setModelPickerOpen(false)} title="选择云端模型">
        <ScrollView contentContainerStyle={styles.sheetBody}>
          {models.map((m) => {
            const selected = m.id === modelId;
            return (
              <PressableScale
                key={m.id}
                disabled={!m.available}
                onPress={() => selectModel(m.id)}
                scaleTo={pressScale.subtle}
                style={[styles.modelRow, { borderBottomColor: theme.border, opacity: m.available ? 1 : 0.45 }]}
              >
                <View style={styles.flex}>
                  <Text style={[styles.modelName, { color: theme.text }]}>{m.displayName}</Text>
                  <Text style={[styles.modelMeta, { color: theme.textTertiary }]}>
                    {m.available ? m.id : "暂不可用"}
                  </Text>
                </View>
                {selected ? <Check size={18} color={theme.text} strokeWidth={2.4} /> : null}
              </PressableScale>
            );
          })}
        </ScrollView>
      </Sheet>

      {/* 右上角更多菜单 */}
      <Sheet visible={moreOpen} onClose={() => setMoreOpen(false)} title="更多">
        <View style={styles.sheetBody}>
          <ListRow
            icon={Brain}
            title="切换云端模型"
            subtitle={currentModel?.displayName ?? (modelId || "自动")}
            chevron
            onPress={() => {
              setMoreOpen(false);
              setModelPickerOpen(true);
            }}
          />
          <ListRow
            icon={ListChecks}
            title="派发远程桌面任务"
            subtitle={active ? active.hostName : "需先配对桌面端"}
            chevron
            onPress={() => {
              setMoreOpen(false);
              setNewTaskOpen(true);
            }}
          />
          <ListRow
            icon={MessageSquare}
            title="全部对话历史"
            subtitle={`已加载 ${conversations.length} 个云端会话`}
            chevron
            hideBorder
            onPress={() => {
              setMoreOpen(false);
              router.push("/chats");
            }}
          />
        </View>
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
  modelTrigger: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.m,
    paddingVertical: 12
  },
  modelTriggerLabel: {
    ...typeScale.footnote
  },
  modelTriggerRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    maxWidth: "65%"
  },
  modelTriggerName: {
    ...typeScale.callout,
    fontWeight: "600"
  },
  modelRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.m,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  modelName: {
    ...typeScale.body,
    fontWeight: "500"
  },
  modelMeta: {
    ...typeScale.caption,
    fontWeight: "400",
    marginTop: 2
  }
});
