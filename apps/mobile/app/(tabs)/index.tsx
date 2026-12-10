import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  FlatList,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View
} from "react-native";
import * as Haptics from "expo-haptics";
import { ArrowUp, Bot, Check, ChevronDown, Cpu, RefreshCw, Sparkles, Square, Trash } from "lucide-react-native";
import { Markdown } from "@/components/Markdown";
import {
  AppMark,
  Appear,
  Banner,
  Header,
  IconButton,
  IconTile,
  Pill,
  PressableScale,
  Screen,
  Sheet,
  TypingDots
} from "@/components/ui";
import { modelPriceText } from "@/lib/format";
import { prefs } from "@/lib/storage";
import type { ChatWireMessage, CloudModel } from "@/lib/types";
import { useSession } from "@/state/session";
import { useTheme } from "@/theme/ThemeProvider";
import { pressScale, radius, spacing, typeScale } from "@/theme/tokens";

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  modelId?: string;
}

const LAST_MODEL_PREF = "last-model-id";

const SUGGESTIONS = ["解释这段代码的作用", "把 README 改成中英双语", "给这个函数写单元测试"];

function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === "AbortError" || /abort/i.test(err.message));
}

export default function ChatScreen() {
  const { theme } = useTheme();
  const { api } = useSession();

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [models, setModels] = useState<CloudModel[]>([]);
  const [modelId, setModelId] = useState("");
  const [loadingModels, setLoadingModels] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [composerFocused, setComposerFocused] = useState(false);

  const listRef = useRef<FlatList<ChatMessage>>(null);
  const abortRef = useRef<AbortController | null>(null);
  const requestSeqRef = useRef(0);
  const messageSeqRef = useRef(0);

  const selectedModel = useMemo(() => models.find((model) => model.id === modelId) ?? null, [models, modelId]);

  const loadModels = useCallback(async () => {
    setLoadingModels(true);
    try {
      const list = await api.fetchModels();
      setModels(list);
      const saved = await prefs.get<string>(LAST_MODEL_PREF, "");
      setModelId((current) => {
        if (current && list.some((model) => model.id === current)) return current;
        if (saved && list.some((model) => model.id === saved)) return saved;
        return (list.find((model) => model.available) ?? list[0])?.id ?? "";
      });
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingModels(false);
    }
  }, [api]);

  useEffect(() => {
    void loadModels();
  }, [loadModels]);

  // 离开页面时立即放弃进行中的流
  useEffect(
    () => () => {
      requestSeqRef.current += 1;
      abortRef.current?.abort();
    },
    []
  );

  useEffect(() => {
    if (messages.length === 0) return;
    const timer = setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 60);
    return () => clearTimeout(timer);
  }, [messages]);

  const stop = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const clear = useCallback(() => {
    requestSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setStreaming(false);
    setMessages([]);
    setError(null);
  }, []);

  const send = useCallback(async () => {
    const text = input.trim();
    if (!text || streaming) return;
    if (!selectedModel) {
      setError("请先选择模型");
      return;
    }

    messageSeqRef.current += 1;
    const userMessage: ChatMessage = { id: `m-${messageSeqRef.current}`, role: "user", content: text };
    messageSeqRef.current += 1;
    const assistantId = `m-${messageSeqRef.current}`;
    const history: ChatWireMessage[] = [...messages, userMessage].map((message) => ({
      role: message.role,
      content: message.content
    }));

    setMessages((prev) => [
      ...prev,
      userMessage,
      { id: assistantId, role: "assistant", content: "", modelId: selectedModel.id }
    ]);
    setInput("");
    setError(null);

    const controller = new AbortController();
    abortRef.current = controller;
    requestSeqRef.current += 1;
    const requestId = requestSeqRef.current;
    setStreaming(true);

    try {
      await api.streamChat({
        model: selectedModel.id,
        messages: history,
        signal: controller.signal,
        onDelta: (delta) => {
          // 旧请求的收尾分片不覆盖新请求状态
          if (requestSeqRef.current !== requestId) return;
          setMessages((prev) =>
            prev.map((message) => (message.id === assistantId ? { ...message, content: message.content + delta } : message))
          );
        }
      });
    } catch (err) {
      if (requestSeqRef.current !== requestId) return;
      if (!isAbortError(err)) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (requestSeqRef.current === requestId) {
        setStreaming(false);
        abortRef.current = null;
      }
    }
  }, [api, input, messages, selectedModel, streaming]);

  const renderMessage = ({ item }: { item: ChatMessage }) => {
    const isUser = item.role === "user";
    if (isUser) {
      return (
        <Appear offset={8} style={styles.messageRowUser}>
          <View style={[styles.bubbleUser, { backgroundColor: theme.accent }]}>
            <Text style={[styles.userText, { color: theme.accentContrast }]}>{item.content}</Text>
          </View>
        </Appear>
      );
    }
    return (
      <Appear offset={8} style={styles.messageRowAssistant}>
        <IconTile icon={Bot} size={30} />
        <View
          style={[
            styles.bubbleAssistant,
            { backgroundColor: theme.bgBubble, borderColor: theme.border }
          ]}
        >
          {item.content ? (
            <Markdown content={item.content} />
          ) : (
            <View style={styles.pendingRow}>
              <TypingDots color={theme.textTertiary} />
              <Text style={[styles.pending, { color: theme.textTertiary }]}>正在生成</Text>
            </View>
          )}
        </View>
      </Appear>
    );
  };

  const canSend = Boolean(input.trim()) && Boolean(selectedModel) && !streaming;

  return (
    <Screen>
      <Header
        title="对话"
        subtitle={selectedModel ? selectedModel.displayName : "云网关模型"}
        right={
          <>
            {messages.length > 0 ? <IconButton icon={Trash} label="清空会话" onPress={clear} variant="soft" /> : null}
            <PressableScale
              accessibilityLabel="选择模型"
              onPress={() => setPickerOpen(true)}
              scaleTo={pressScale.strong}
              style={[styles.modelButton, { backgroundColor: theme.accentSoft }]}
            >
              <Cpu size={14} color={theme.textSecondary} strokeWidth={2} />
              <Text style={[styles.modelButtonText, { color: theme.text }]} numberOfLines={1}>
                {selectedModel ? selectedModel.displayName : "选择模型"}
              </Text>
              <ChevronDown size={14} color={theme.textSecondary} strokeWidth={2} />
            </PressableScale>
          </>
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
        keyboardVerticalOffset={88}
      >
        {messages.length === 0 ? (
          <View style={styles.flexCenter}>
            <Appear style={styles.welcome}>
              <AppMark size={52} />
              <Text style={[styles.welcomeTitle, { color: theme.text }]}>今天想做点什么？</Text>
              <Text style={[styles.welcomeSubtitle, { color: theme.textTertiary }]}>
                直接与云网关模型对话；需要读写本机文件、跑任务与审批时，用「任务」页远程操作桌面端。
              </Text>
              <View style={styles.suggestions}>
                {SUGGESTIONS.map((suggestion) => (
                  <PressableScale
                    key={suggestion}
                    accessibilityLabel={suggestion}
                    onPress={() => setInput(suggestion)}
                    style={[styles.suggestion, { borderColor: theme.border, backgroundColor: theme.bgSubtle }]}
                  >
                    <Sparkles size={13} color={theme.textTertiary} strokeWidth={2} />
                    <Text style={[styles.suggestionText, { color: theme.textSecondary }]}>{suggestion}</Text>
                  </PressableScale>
                ))}
              </View>
            </Appear>
          </View>
        ) : (
          <FlatList
            ref={listRef}
            data={messages}
            keyExtractor={(item) => item.id}
            renderItem={renderMessage}
            contentContainerStyle={styles.listContent}
            keyboardShouldPersistTaps="handled"
          />
        )}

        <View style={[styles.composer, { backgroundColor: theme.bg }]}>
          <View
            style={[
              styles.composerBox,
              {
                backgroundColor: theme.bgSubtle,
                borderColor: composerFocused ? theme.accent : theme.border,
                borderWidth: composerFocused ? 1.5 : StyleSheet.hairlineWidth
              }
            ]}
          >
            <TextInput
              value={input}
              onChangeText={setInput}
              placeholder="给模型发消息"
              placeholderTextColor={theme.textTertiary}
              multiline
              maxLength={4000}
              onFocus={() => setComposerFocused(true)}
              onBlur={() => setComposerFocused(false)}
              style={[styles.composerInput, { color: theme.text }]}
            />
          </View>
          {streaming ? (
            <PressableScale
              accessibilityLabel="停止生成"
              onPress={stop}
              scaleTo={pressScale.strong}
              style={[styles.sendButton, { backgroundColor: theme.redBg }]}
            >
              <Square size={15} color={theme.red} strokeWidth={2.4} />
            </PressableScale>
          ) : (
            <PressableScale
              accessibilityLabel="发送"
              disabled={!canSend}
              onPress={() => void send()}
              scaleTo={pressScale.strong}
              haptic={Haptics.ImpactFeedbackStyle.Light}
              style={[styles.sendButton, { backgroundColor: theme.accent, opacity: canSend ? 1 : 0.3 }]}
            >
              <ArrowUp size={18} color={theme.accentContrast} strokeWidth={2.4} />
            </PressableScale>
          )}
        </View>
      </KeyboardAvoidingView>

      <Sheet
        visible={pickerOpen}
        onClose={() => setPickerOpen(false)}
        title="选择模型"
        right={<IconButton icon={RefreshCw} label="刷新模型目录" onPress={() => void loadModels()} disabled={loadingModels} variant="soft" />}
      >
        <ScrollView contentContainerStyle={styles.modalList}>
          {models.map((model) => {
            const active = model.id === modelId;
            return (
              <PressableScale
                key={model.id}
                accessibilityLabel={model.displayName}
                disabled={!model.available}
                onPress={() => {
                  setModelId(model.id);
                  void prefs.set(LAST_MODEL_PREF, model.id);
                  setPickerOpen(false);
                }}
                scaleTo={pressScale.subtle}
                style={(pressed) => [
                  styles.modelRow,
                  {
                    backgroundColor: active ? theme.accentSoft : pressed ? theme.bgHover : "transparent",
                    borderColor: active ? theme.borderStrong : theme.border,
                    opacity: model.available ? 1 : 0.45
                  }
                ]}
              >
                <IconTile icon={Cpu} tone={active ? "blue" : "neutral"} size={34} />
                <View style={styles.flex}>
                  <Text style={[styles.modelName, { color: theme.text }]} numberOfLines={1}>
                    {model.displayName}
                  </Text>
                  <Text style={[styles.modelPrice, { color: theme.textTertiary }]} numberOfLines={1}>
                    {modelPriceText(model)}
                  </Text>
                </View>
                {!model.available ? <Pill label="暂不可用" tone="neutral" /> : null}
                {active ? <Check size={18} color={theme.text} strokeWidth={2.4} /> : null}
              </PressableScale>
            );
          })}
          {models.length === 0 ? (
            <Text style={[styles.modalEmpty, { color: theme.textTertiary }]}>
              {loadingModels ? "正在读取模型目录…" : "云网关暂未提供模型"}
            </Text>
          ) : null}
        </ScrollView>
      </Sheet>
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  flexCenter: { flex: 1, justifyContent: "center" },
  bannerWrap: { paddingHorizontal: spacing.l, paddingBottom: spacing.s },
  listContent: { paddingHorizontal: spacing.l, paddingVertical: spacing.m, gap: spacing.l },
  messageRowUser: { alignItems: "flex-end" },
  messageRowAssistant: { flexDirection: "row", alignItems: "flex-start", gap: spacing.s },
  bubbleUser: {
    maxWidth: "84%",
    borderRadius: radius.xl,
    borderBottomRightRadius: radius.xs,
    paddingHorizontal: spacing.m + 2,
    paddingVertical: spacing.s + 2
  },
  bubbleAssistant: {
    flex: 1,
    borderRadius: radius.xl,
    borderTopLeftRadius: radius.xs,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.m + 2,
    paddingVertical: spacing.m
  },
  userText: { ...typeScale.body },
  pendingRow: { flexDirection: "row", alignItems: "center", gap: spacing.s },
  pending: { ...typeScale.footnote },
  welcome: { alignItems: "center", gap: spacing.m, paddingHorizontal: spacing.xl, paddingBottom: spacing.xxl },
  welcomeTitle: { ...typeScale.title, marginTop: spacing.s },
  welcomeSubtitle: { ...typeScale.footnote, textAlign: "center", lineHeight: 19 },
  suggestions: { alignItems: "center", gap: spacing.s, marginTop: spacing.s },
  suggestion: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.m,
    paddingVertical: spacing.s
  },
  suggestionText: { ...typeScale.footnote },
  composer: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: spacing.s,
    paddingHorizontal: spacing.l,
    paddingTop: spacing.s,
    paddingBottom: spacing.m
  },
  composerBox: {
    flex: 1,
    borderRadius: radius.xl,
    paddingHorizontal: spacing.m,
    paddingVertical: 4
  },
  composerInput: {
    maxHeight: 120,
    minHeight: 38,
    fontSize: 15,
    lineHeight: 20,
    paddingVertical: spacing.s
  },
  sendButton: {
    width: 42,
    height: 42,
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center"
  },
  modelButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.xs,
    maxWidth: 170,
    height: 36,
    paddingHorizontal: spacing.m,
    borderRadius: radius.pill
  },
  modelButtonText: { fontSize: 13, fontWeight: "600", flexShrink: 1 },
  modalList: { paddingHorizontal: spacing.l, paddingVertical: spacing.s, gap: spacing.s },
  modelRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.m,
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.m
  },
  modelName: { ...typeScale.body, fontWeight: "600" },
  modelPrice: { ...typeScale.caption, fontWeight: "400", marginTop: 2 },
  modalEmpty: { ...typeScale.footnote, textAlign: "center", paddingVertical: spacing.xl }
});
