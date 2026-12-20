import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View
} from "react-native";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ArrowLeft, Check, Mail, Send, ShieldAlert, Zap } from "lucide-react-native";
import type {
  MobileBotInfo,
  MobileDecisionGateOption,
  MobileDecisionGateView,
  MobileGroupInfo,
  MobileGroupMemberStatus,
  MobileGroupMessageView
} from "@/lib/types";
import { Banner, Screen } from "@/components/ui";
import { formatRelativeTime } from "@/lib/format";
import { useRemote } from "@/state/remote";
import { useTheme } from "@/theme/ThemeProvider";
import { spacing } from "@/theme/tokens";

export default function MobileGroupRoomScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const groupId = typeof id === "string" ? decodeURIComponent(id) : "";
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { peerOnline, request, subscribeEvents } = useRemote();

  const [group, setGroup] = useState<MobileGroupInfo | null>(null);
  const [bots, setBots] = useState<Record<string, MobileBotInfo>>({});
  const [messages, setMessages] = useState<MobileGroupMessageView[]>([]);
  const [statuses, setStatuses] = useState<MobileGroupMemberStatus[]>([]);
  const [gates, setGates] = useState<MobileDecisionGateView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [dispatchMode, setDispatchMode] = useState<"chat" | "task">("chat");
  const [sending, setSending] = useState(false);
  const [resolvingGateId, setResolvingGateId] = useState<string | null>(null);
  const listRef = useRef<FlatList<MobileGroupMessageView>>(null);

  const load = useCallback(async () => {
    if (!groupId || !peerOnline) return;
    setError(null);
    try {
      const [groupList, botList, msgRes, memberRes, gateRes] = await Promise.all([
        request<MobileGroupInfo[]>("group.list"),
        request<MobileBotInfo[]>("bot.list"),
        request<{ messages: MobileGroupMessageView[] }>("group.messages", { groupId, limit: 200 }),
        request<MobileGroupMemberStatus[]>("group.members", { groupId }),
        request<{ gates: MobileDecisionGateView[] }>("group.gate.list", { groupId }).catch(() => ({ gates: [] }))
      ]);
      const found = (Array.isArray(groupList) ? groupList : []).find((g) => g.id === groupId) ?? null;
      setGroup(found);
      const map: Record<string, MobileBotInfo> = {};
      for (const b of Array.isArray(botList) ? botList : []) map[b.id] = b;
      setBots(map);
      setMessages(Array.isArray(msgRes?.messages) ? msgRes.messages : []);
      setStatuses(Array.isArray(memberRes) ? memberRes : []);
      setGates(Array.isArray(gateRes?.gates) ? gateRes.gates : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [groupId, peerOnline, request]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    return subscribeEvents((ev) => {
      const evRecord = ev as unknown as Record<string, unknown>;
      if (evRecord.groupId !== groupId) return;
      if (ev.type === "group.message" && evRecord.message) {
        const incoming = evRecord.message as MobileGroupMessageView;
        setMessages((prev) => (prev.some((m) => m.id === incoming.id) ? prev : [...prev, incoming]));
      } else if (ev.type === "group.member_status") {
        const botId = String(evRecord.botId ?? "");
        const status = String(evRecord.status ?? "idle");
        const taskId = typeof evRecord.taskId === "string" ? evRecord.taskId : null;
        setStatuses((prev) => {
          const nextItem: MobileGroupMemberStatus = { botId, taskId, status, updatedAt: Date.now() };
          return prev.some((s) => s.botId === botId)
            ? prev.map((s) => (s.botId === botId ? nextItem : s))
            : [...prev, nextItem];
        });
      } else if (ev.type === "group.gate.updated" && evRecord.gate) {
        const gate = evRecord.gate as MobileDecisionGateView;
        setGates((prev) =>
          prev.some((g) => g.id === gate.id) ? prev.map((g) => (g.id === gate.id ? gate : g)) : [gate, ...prev]
        );
      }
    });
  }, [groupId, subscribeEvents]);

  const visibleMessages = useMemo(
    () => messages.filter((m) => m.kind !== "progress"),
    [messages]
  );

  const pendingGates = useMemo(
    () => gates.filter((g) => g.status === "pending"),
    [gates]
  );

  const handleSend = async () => {
    const content = draft.trim();
    if (!content || sending || !peerOnline) return;
    setSending(true);
    setError(null);
    try {
      await request("group.send", {
        groupId,
        content,
        mode: dispatchMode
      });
      setDraft("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const handleResolveGate = async (gateId: string, status: "resolved" | "rejected", selectedOption?: string) => {
    if (resolvingGateId) return;
    setResolvingGateId(gateId);
    setError(null);
    try {
      const res = await request<{ gate: MobileDecisionGateView }>("group.gate.resolve", {
        gateId,
        status,
        selectedOption
      });
      if (res?.gate) {
        setGates((prev) => prev.map((g) => (g.id === res.gate.id ? res.gate : g)));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setResolvingGateId(null);
    }
  };

  return (
    <Screen>
      <View style={[styles.header, { borderBottomColor: theme.border }]}>
        <Pressable onPress={() => router.back()} style={styles.backBtn} accessibilityLabel="返回">
          <ArrowLeft size={20} color={theme.text} />
        </Pressable>
        <View style={styles.headerMid}>
          <Text style={[styles.headerTitle, { color: theme.text }]} numberOfLines={1}>
            {group?.name || "群聊"}
          </Text>
          <Text style={[styles.headerSub, { color: theme.textTertiary }]} numberOfLines={1}>
            {group ? `${group.memberIds.length} 位 Bot` : ""}
            {statuses.some((s) => s.status === "running") ? " · 协作执行中" : ""}
          </Text>
        </View>
      </View>

      {error ? (
        <View style={styles.padSm}>
          <Banner tone="red" text={error} />
        </View>
      ) : null}

      {pendingGates.length > 0 && (
        <View style={[styles.gatesBox, { borderBottomColor: theme.border, backgroundColor: theme.amberBg }]}>
          {pendingGates.slice(0, 2).map((gate) => (
            <View key={gate.id} style={[styles.gateCard, { backgroundColor: theme.bg, borderColor: theme.amberBorder }]}>
              <View style={styles.gateHeader}>
                <ShieldAlert size={14} color={theme.amber} />
                <Text style={[styles.gateBadge, { color: theme.amber }]}>决策门待拍板</Text>
              </View>
              <Text style={[styles.gateQuestion, { color: theme.text }]}>{gate.question}</Text>
              <View style={styles.gateActions}>
                {gate.options.map((opt: MobileDecisionGateOption) => (
                  <Pressable
                    key={opt.key}
                    disabled={resolvingGateId === gate.id}
                    onPress={() => void handleResolveGate(gate.id, "resolved", opt.key)}
                    style={[styles.gateOptBtn, { backgroundColor: theme.accent }]}
                  >
                    <Check size={12} color={theme.accentContrast} />
                    <Text style={[styles.gateOptText, { color: theme.accentContrast }]} numberOfLines={1}>
                      {opt.key}. {opt.label}
                    </Text>
                  </Pressable>
                ))}
                <Pressable
                  disabled={resolvingGateId === gate.id}
                  onPress={() => void handleResolveGate(gate.id, "rejected")}
                  style={[styles.gateRejectBtn, { borderColor: theme.border }]}
                >
                  <Text style={[styles.gateRejectText, { color: theme.red }]}>驳回</Text>
                </Pressable>
              </View>
            </View>
          ))}
        </View>
      )}

      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
        {loading ? (
          <View style={styles.center}>
            <ActivityIndicator color={theme.textSecondary} />
          </View>
        ) : (
          <FlatList
            ref={listRef}
            data={visibleMessages}
            keyExtractor={(item) => String(item.id)}
            contentContainerStyle={styles.msgList}
            onContentSizeChange={() => listRef.current?.scrollToEnd({ animated: false })}
            renderItem={({ item }) => {
              const isUser = item.sender === "user";
              const bot = item.botId ? bots[item.botId] : undefined;
              const author = isUser ? "我" : bot?.name ?? "系统";
              if (item.kind === "collab") {
                return (
                  <View style={[styles.collabCard, { backgroundColor: theme.bgSubtle, borderColor: theme.border }]}>
                    <View style={styles.collabHead}>
                      <Mail size={12} color={theme.textSecondary} />
                      <Text style={[styles.collabAuthor, { color: theme.textSecondary }]}>Bot 间协作</Text>
                      <Text style={[styles.msgTime, { color: theme.textTertiary }]}>
                        {formatRelativeTime(item.createdAt)}
                      </Text>
                    </View>
                    <Text style={[styles.collabBody, { color: theme.text }]}>{item.content}</Text>
                  </View>
                );
              }
              return (
                <View style={[styles.msgRow, isUser ? styles.msgRowUser : styles.msgRowOther]}>
                  {!isUser && (
                    <Text style={[styles.authorLabel, { color: theme.textSecondary }]}>
                      {author} · {formatRelativeTime(item.createdAt)}
                    </Text>
                  )}
                  <View
                    style={[
                      styles.bubble,
                      isUser
                        ? { backgroundColor: theme.userBubble }
                        : { backgroundColor: theme.bgSubtle, borderColor: theme.border, borderWidth: StyleSheet.hairlineWidth }
                    ]}
                  >
                    <Text style={[styles.bubbleText, { color: isUser ? theme.userBubbleText : theme.text }]}>
                      {item.kind === "result" && typeof item.meta?.result === "string"
                        ? item.meta.result
                        : item.content}
                    </Text>
                  </View>
                </View>
              );
            }}
          />
        )}

        <View
          style={[
            styles.composer,
            {
              borderTopColor: theme.border,
              backgroundColor: theme.bg,
              paddingBottom: Math.max(10, insets.bottom)
            }
          ]}
        >
          <Pressable
            onPress={() => setDispatchMode((m) => (m === "chat" ? "task" : "chat"))}
            style={[
              styles.modePill,
              {
                backgroundColor: dispatchMode === "task" ? theme.accent : theme.bgSubtle,
                borderColor: theme.border
              }
            ]}
          >
            <Zap size={12} color={dispatchMode === "task" ? theme.accentContrast : theme.textSecondary} />
            <Text style={{ fontSize: 11, fontWeight: "600", color: dispatchMode === "task" ? theme.accentContrast : theme.textSecondary }}>
              {dispatchMode === "task" ? "开工" : "讨论"}
            </Text>
          </Pressable>
          <TextInput
            style={[styles.input, { backgroundColor: theme.bgSubtle, color: theme.text }]}
            placeholder={dispatchMode === "task" ? "直接派活（@ 指定 Bot）…" : "在群里讨论，形成结论后自动派活…"}
            placeholderTextColor={theme.textTertiary}
            value={draft}
            onChangeText={setDraft}
            multiline
            maxLength={4000}
          />
          <Pressable
            disabled={!draft.trim() || sending || !peerOnline}
            onPress={() => void handleSend()}
            style={[
              styles.sendBtn,
              { backgroundColor: theme.accent, opacity: !draft.trim() || sending || !peerOnline ? 0.45 : 1 }
            ]}
            accessibilityLabel="发送群消息"
          >
            {sending ? (
              <ActivityIndicator size="small" color={theme.accentContrast} />
            ) : (
              <Send size={15} color={theme.accentContrast} />
            )}
          </Pressable>
        </View>
      </KeyboardAvoidingView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  center: { flex: 1, alignItems: "center", justifyContent: "center" },
  padSm: { paddingHorizontal: spacing.m, paddingTop: spacing.s },
  header: {
    height: 52,
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8
  },
  backBtn: { width: 34, height: 34, alignItems: "center", justifyContent: "center" },
  headerMid: { flex: 1 },
  headerTitle: { fontSize: 16, fontWeight: "600" },
  headerSub: { fontSize: 11 },
  gatesBox: { padding: 10, borderBottomWidth: StyleSheet.hairlineWidth, gap: 8 },
  gateCard: { borderRadius: 12, borderWidth: 1, padding: 10, gap: 6 },
  gateHeader: { flexDirection: "row", alignItems: "center", gap: 6 },
  gateBadge: { fontSize: 11, fontWeight: "700" },
  gateQuestion: { fontSize: 13, fontWeight: "600", lineHeight: 18 },
  gateActions: { flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 2 },
  gateOptBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999
  },
  gateOptText: { fontSize: 12, fontWeight: "600" },
  gateRejectBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth
  },
  gateRejectText: { fontSize: 12, fontWeight: "500" },
  msgList: { padding: spacing.m, gap: 10 },
  msgRow: { maxWidth: "88%", gap: 3 },
  msgRowUser: { alignSelf: "flex-end" },
  msgRowOther: { alignSelf: "flex-start" },
  authorLabel: { fontSize: 11, marginLeft: 4 },
  bubble: { borderRadius: 16, paddingHorizontal: 12, paddingVertical: 8 },
  bubbleText: { fontSize: 14, lineHeight: 20 },
  collabCard: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 4
  },
  collabHead: { flexDirection: "row", alignItems: "center", gap: 6 },
  collabAuthor: { fontSize: 11, fontWeight: "600", flex: 1 },
  collabBody: { fontSize: 12.5, lineHeight: 18 },
  msgTime: { fontSize: 10 },
  composer: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: 8,
    paddingHorizontal: 12,
    paddingTop: 8,
    borderTopWidth: StyleSheet.hairlineWidth
  },
  modePill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    height: 36,
    paddingHorizontal: 10,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth
  },
  input: {
    flex: 1,
    minHeight: 36,
    maxHeight: 110,
    borderRadius: 18,
    paddingHorizontal: 12,
    paddingVertical: 8,
    fontSize: 14
  },
  sendBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center"
  }
});
