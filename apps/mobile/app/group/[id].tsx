import * as Haptics from "expo-haptics";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  View
} from "react-native";
import { useLocalSearchParams, useRouter } from "expo-router";
import {
  BookText,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  MessageCircle,
  ShieldAlert,
  Users,
  Zap
} from "lucide-react-native";
import type {
  MobileBotInfo,
  MobileDecisionGateOption,
  MobileDecisionGateView,
  MobileGroupInfo,
  MobileGroupMemberStatus,
  MobileGroupMessageView
} from "@/lib/types";
import { CircleButton, PillComposer, SectionLabel, TopBar } from "@/components/ChatChrome";
import { Markdown } from "@/components/Markdown";
import { Banner, PressableScale, Screen, Sheet, StatusDot } from "@/components/ui";
import { formatRelativeTime } from "@/lib/format";
import { useRemote } from "@/state/remote";
import { useTheme } from "@/theme/ThemeProvider";
import { monoFont, pressScale, radius, shadow, spacing, typeScale } from "@/theme/tokens";

export default function MobileGroupRoomScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const groupId = typeof id === "string" ? decodeURIComponent(id) : "";
  const router = useRouter();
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
  const [gateExpanded, setGateExpanded] = useState(true);
  const [gateIndex, setGateIndex] = useState(0);
  const [membersOpen, setMembersOpen] = useState(false);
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

  useEffect(() => {
    if (gateIndex >= pendingGates.length && pendingGates.length > 0) {
      setGateIndex(pendingGates.length - 1);
    }
  }, [gateIndex, pendingGates.length]);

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
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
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

  const botTints = [
    { bg: theme.thinkingBg, fg: theme.thinkingAccent },
    { bg: theme.blueBg, fg: theme.blue },
    { bg: theme.greenBg, fg: theme.green },
    { bg: theme.amberBg, fg: theme.amber }
  ];

  const tintForBot = (botId?: string | null) => {
    const idx = botId && group ? Math.max(0, group.memberIds.indexOf(botId)) : 0;
    return botTints[idx % botTints.length];
  };

  const runningCount = statuses.filter((s) => s.status === "running").length;
  const activeGate = pendingGates[Math.min(gateIndex, Math.max(0, pendingGates.length - 1))];

  const headerMembers = (group?.memberIds ?? []).slice(0, 3);

  return (
    <Screen>
      <TopBar
        onBack={() => (router.canGoBack() ? router.back() : router.replace("/(tabs)/groups"))}
        bordered
        titleNode={
          <View style={styles.headerMid}>
            <Text style={[styles.headerTitle, { color: theme.text }]} numberOfLines={1}>
              {group?.name || "群聊"}
            </Text>
            <View style={styles.headerSubRow}>
              {headerMembers.length > 0 ? (
                <View style={styles.avatarStack}>
                  {headerMembers.map((memberId, idx) => {
                    const tint = botTints[idx % botTints.length];
                    const initial = Array.from(bots[memberId]?.name ?? "B")[0]?.toUpperCase() ?? "B";
                    return (
                      <View
                        key={memberId}
                        style={[
                          styles.miniAvatar,
                          idx > 0 && styles.miniAvatarOverlap,
                          { backgroundColor: tint.bg, borderColor: theme.bg }
                        ]}
                      >
                        <Text style={[styles.miniAvatarText, { color: tint.fg }]}>{initial}</Text>
                      </View>
                    );
                  })}
                </View>
              ) : null}
              <Text style={[styles.headerSub, { color: theme.textTertiary }]} numberOfLines={1}>
                {group ? `${group.memberIds.length} 位 Bot` : ""}
                {runningCount > 0 ? " · 协作中" : ""}
              </Text>
            </View>
          </View>
        }
        right={
          <CircleButton icon={Users} label="群成员与规范" onPress={() => setMembersOpen(true)} />
        }
      />

      {error ? (
        <View style={styles.padSm}>
          <Banner tone="red" text={error} onDismiss={() => setError(null)} />
        </View>
      ) : null}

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
            showsVerticalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            onContentSizeChange={() => listRef.current?.scrollToEnd({ animated: false })}
            renderItem={({ item }) => {
              const isUser = item.sender === "user";
              const bot = item.botId ? bots[item.botId] : undefined;
              const author = isUser ? "我" : bot?.name ?? "系统";
              const bodyText =
                item.kind === "result" && typeof item.meta?.result === "string"
                  ? item.meta.result
                  : item.content;

              if (item.kind === "collab") {
                return (
                  <View style={[styles.collabRail, { borderLeftColor: theme.thinkingAccent }]}>
                    <View style={styles.collabHead}>
                      <Text style={[styles.collabAuthor, { color: theme.thinkingAccent }]}>
                        Bot 间协作
                      </Text>
                      <Text style={[styles.msgTime, { color: theme.textTertiary }]}>
                        · {formatRelativeTime(item.createdAt)}
                      </Text>
                    </View>
                    <Text style={[styles.collabBody, { color: theme.textSecondary }]}>
                      {item.content}
                    </Text>
                  </View>
                );
              }

              if (isUser) {
                return (
                  <View style={styles.userRow}>
                    <View
                      style={[
                        styles.userBubble,
                        { backgroundColor: theme.userBubble, borderColor: theme.userBubbleBorder }
                      ]}
                    >
                      <Text style={[styles.userText, { color: theme.userBubbleText }]} selectable>
                        {bodyText}
                      </Text>
                    </View>
                  </View>
                );
              }

              // Editorial Borderless Bot Reply (No clunky bubble box!)
              const tint = tintForBot(item.botId);
              const initial = Array.from(author)[0]?.toUpperCase() ?? "B";
              return (
                <View style={styles.botBlock}>
                  <View style={styles.botHeader}>
                    <View style={[styles.botAvatar, { backgroundColor: tint.bg }]}>
                      <Text style={[styles.botAvatarText, { color: tint.fg }]}>{initial}</Text>
                    </View>
                    <Text style={[styles.botName, { color: theme.text }]}>{author}</Text>
                    <Text style={[styles.msgTime, { color: theme.textTertiary }]}>
                      {formatRelativeTime(item.createdAt)}
                    </Text>
                  </View>
                  <View style={styles.botBody}>
                    <Markdown content={bodyText} />
                  </View>
                </View>
              );
            }}
          />
        )}

        {/* Floating Decision Gate anchored directly above PillComposer, with A/B/C/D single horizontal row */}
        {activeGate ? (
          <View style={styles.gateDockWrap}>
            {!gateExpanded ? (
              <PressableScale
                accessibilityLabel={`${pendingGates.length} 项决策门待拍板，${activeGate.question}，点击展开`}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => undefined);
                  setGateExpanded(true);
                }}
                scaleTo={pressScale.subtle}
                style={[
                  styles.gateCollapsed,
                  shadow("floating", theme),
                  { backgroundColor: theme.bgElevated, borderColor: theme.amberBorder }
                ]}
              >
                <View style={[styles.gateRail, { backgroundColor: theme.amber }]} />
                <StatusDot color={theme.amber} pulse size={7} />
                <ShieldAlert size={14} color={theme.amber} strokeWidth={2.1} />
                <Text style={[styles.gateCollapsedText, { color: theme.text }]} numberOfLines={1}>
                  {pendingGates.length} 项待拍板 · {activeGate.question}
                </Text>
                <View style={styles.gateExpandChip}>
                  <Text style={[styles.gateExpandText, { color: theme.amber }]}>展开</Text>
                  <ChevronUp size={13} color={theme.amber} strokeWidth={2.2} />
                </View>
              </PressableScale>
            ) : (
              <View
                style={[
                  styles.gateCard,
                  shadow("floating", theme),
                  { backgroundColor: theme.bgElevated, borderColor: theme.amberBorder }
                ]}
              >
                <View style={[styles.gateRail, { backgroundColor: theme.amber }]} />

                <View style={styles.gateHeader}>
                  <ShieldAlert size={15} color={theme.amber} strokeWidth={2.1} />
                  <Text style={[styles.gateBadge, { color: theme.amber }]}>决策门待拍板</Text>

                  {pendingGates.length > 1 ? (
                    <View style={[styles.gatePager, { backgroundColor: theme.bgSubtle }]}>
                      <PressableScale
                        accessibilityLabel="上一项决策门"
                        onPress={() => setGateIndex((i) => (i - 1 + pendingGates.length) % pendingGates.length)}
                        hitSlop={6}
                        style={styles.gatePagerBtn}
                      >
                        <ChevronLeft size={12} color={theme.textSecondary} strokeWidth={2.2} />
                      </PressableScale>
                      <Text style={[styles.gatePagerText, { color: theme.textSecondary }]}>
                        {gateIndex + 1}/{pendingGates.length}
                      </Text>
                      <PressableScale
                        accessibilityLabel="下一项决策门"
                        onPress={() => setGateIndex((i) => (i + 1) % pendingGates.length)}
                        hitSlop={6}
                        style={styles.gatePagerBtn}
                      >
                        <ChevronRight size={12} color={theme.textSecondary} strokeWidth={2.2} />
                      </PressableScale>
                    </View>
                  ) : null}

                  <PressableScale
                    accessibilityLabel="驳回决策门"
                    disabled={resolvingGateId === activeGate.id}
                    onPress={() => void handleResolveGate(activeGate.id, "rejected")}
                    hitSlop={6}
                    scaleTo={pressScale.subtle}
                    style={styles.gateRejectHeaderBtn}
                  >
                    <Text style={[styles.gateRejectText, { color: theme.red }]}>驳回</Text>
                  </PressableScale>

                  <PressableScale
                    accessibilityLabel="收起决策门"
                    onPress={() => {
                      void Haptics.selectionAsync().catch(() => undefined);
                      setGateExpanded(false);
                    }}
                    hitSlop={8}
                    scaleTo={pressScale.strong}
                    style={[styles.gateCollapseBtn, { backgroundColor: theme.bgSubtle }]}
                  >
                    <ChevronDown size={14} color={theme.textSecondary} strokeWidth={2.2} />
                  </PressableScale>
                </View>

                <Text style={[styles.gateQuestion, { color: theme.text }]}>
                  {activeGate.question}
                </Text>

                {/* Complete A/B/C/D legend so long option labels never clip */}
                {activeGate.options.length > 0 ? (
                  <ScrollView
                    style={styles.legendScroll}
                    contentContainerStyle={[styles.legendBox, { backgroundColor: theme.bgSubtle }]}
                    nestedScrollEnabled
                    showsVerticalScrollIndicator={false}
                  >
                    {activeGate.options.map((opt: MobileDecisionGateOption) => (
                      <View key={`legend-${opt.key}`} style={styles.legendRow}>
                        <Text style={[styles.legendKey, { color: theme.amber }]}>{opt.key}.</Text>
                        <Text style={[styles.legendLabel, { color: theme.textSecondary }]}>{opt.label}</Text>
                      </View>
                    ))}
                  </ScrollView>
                ) : null}

                {/* Strictly Single Horizontal Row: A | B | C | D */}
                {activeGate.options.length <= 4 ? (
                  <View style={styles.gateOptionsRow}>
                    {activeGate.options.map((opt: MobileDecisionGateOption, idx) => {
                      const isPrimary = idx === 0;
                      const disabled = resolvingGateId === activeGate.id;
                      return (
                        <PressableScale
                          key={opt.key}
                          accessibilityLabel={`选择方案 ${opt.key}：${opt.label}`}
                          disabled={disabled}
                          onPress={() => void handleResolveGate(activeGate.id, "resolved", opt.key)}
                          scaleTo={pressScale.strong}
                          containerStyle={styles.flex}
                          style={[
                            styles.gateOptionTile,
                            {
                              backgroundColor: isPrimary ? theme.accent : theme.bgSubtle,
                              borderColor: isPrimary ? theme.accent : theme.borderStrong,
                              opacity: disabled ? 0.5 : 1
                            }
                          ]}
                        >
                          <Text
                            style={[
                              styles.gateOptionKey,
                              { color: isPrimary ? theme.accentContrast : theme.text }
                            ]}
                          >
                            {opt.key}
                          </Text>
                        </PressableScale>
                      );
                    })}
                  </View>
                ) : (
                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    contentContainerStyle={styles.gateOptionsScroll}
                  >
                    {activeGate.options.map((opt: MobileDecisionGateOption, idx) => {
                      const isPrimary = idx === 0;
                      const disabled = resolvingGateId === activeGate.id;
                      return (
                        <PressableScale
                          key={opt.key}
                          accessibilityLabel={`选择方案 ${opt.key}：${opt.label}`}
                          disabled={disabled}
                          onPress={() => void handleResolveGate(activeGate.id, "resolved", opt.key)}
                          scaleTo={pressScale.strong}
                          style={[
                            styles.gateOptionTileWide,
                            {
                              backgroundColor: isPrimary ? theme.accent : theme.bgSubtle,
                              borderColor: isPrimary ? theme.accent : theme.borderStrong,
                              opacity: disabled ? 0.5 : 1
                            }
                          ]}
                        >
                          <Text
                            style={[
                              styles.gateOptionKey,
                              { color: isPrimary ? theme.accentContrast : theme.text }
                            ]}
                          >
                            {opt.key}
                          </Text>
                        </PressableScale>
                      );
                    })}
                  </ScrollView>
                )}
              </View>
            )}
          </View>
        ) : null}

        <PillComposer
          value={draft}
          onChangeText={setDraft}
          placeholder={
            dispatchMode === "task"
              ? "直接派活（@ 指定 Bot）…"
              : "在群里讨论，形成结论后自动派活…"
          }
          disabled={!peerOnline || sending}
          canSend={Boolean(draft.trim()) && peerOnline && !sending}
          onSend={() => void handleSend()}
          leftSlot={
            <PressableScale
              accessibilityLabel={`当前模式：${dispatchMode === "task" ? "开工派活" : "群内讨论"}，点击切换`}
              onPress={() => {
                void Haptics.selectionAsync().catch(() => undefined);
                setDispatchMode((m) => (m === "chat" ? "task" : "chat"));
              }}
              scaleTo={pressScale.subtle}
              style={[
                styles.modePill,
                {
                  backgroundColor: dispatchMode === "task" ? theme.accent : theme.bgHover
                }
              ]}
            >
              {dispatchMode === "task" ? (
                <Zap size={13} color={theme.accentContrast} strokeWidth={2.2} />
              ) : (
                <MessageCircle size={13} color={theme.textSecondary} strokeWidth={2} />
              )}
              <Text
                style={[
                  styles.modeText,
                  { color: dispatchMode === "task" ? theme.accentContrast : theme.textSecondary }
                ]}
              >
                {dispatchMode === "task" ? "开工" : "讨论"}
              </Text>
            </PressableScale>
          }
        />
      </KeyboardAvoidingView>

      <Sheet visible={membersOpen} onClose={() => setMembersOpen(false)} title="群成员与规范">
        <ScrollView contentContainerStyle={styles.sheetBody}>
          <SectionLabel>{`群成员（${group?.memberIds.length ?? 0}）`}</SectionLabel>
          <View style={[styles.memberCard, { backgroundColor: theme.bgSubtle, borderColor: theme.border }]}>
            {(group?.memberIds ?? []).map((memberId, idx) => {
              const bot = bots[memberId];
              const memberStatus = statuses.find((s) => s.botId === memberId)?.status ?? "idle";
              const running = memberStatus === "running";
              const tint = botTints[idx % botTints.length];
              const initial = Array.from(bot?.name ?? "B")[0]?.toUpperCase() ?? "B";
              return (
                <View
                  key={memberId}
                  style={[
                    styles.memberRow,
                    idx < (group?.memberIds.length ?? 0) - 1 && {
                      borderBottomWidth: StyleSheet.hairlineWidth,
                      borderBottomColor: theme.border
                    }
                  ]}
                >
                  <View style={[styles.botAvatar, { backgroundColor: tint.bg }]}>
                    <Text style={[styles.botAvatarText, { color: tint.fg }]}>{initial}</Text>
                  </View>
                  <Text style={[styles.memberName, { color: theme.text }]} numberOfLines={1}>
                    {bot?.name ?? memberId}
                  </Text>
                  <StatusDot color={running ? theme.green : theme.textTertiary} pulse={running} size={7} />
                  <Text style={[styles.memberStatus, { color: running ? theme.green : theme.textTertiary }]}>
                    {running ? "执行中" : "空闲"}
                  </Text>
                </View>
              );
            })}
          </View>
          {group?.groupSoul?.trim() ? (
            <>
              <SectionLabel>群规范</SectionLabel>
              <View style={[styles.soulCard, { backgroundColor: theme.bgSubtle, borderColor: theme.border }]}>
                <View style={styles.soulHead}>
                  <BookText size={14} color={theme.textSecondary} />
                  <Text style={[styles.soulHeadText, { color: theme.textSecondary }]}>协作约定</Text>
                </View>
                <Text selectable style={[styles.soulBody, { color: theme.text }]}>
                  {group.groupSoul.trim()}
                </Text>
              </View>
            </>
          ) : null}
        </ScrollView>
      </Sheet>
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  center: { flex: 1, alignItems: "center", justifyContent: "center" },
  padSm: { paddingHorizontal: spacing.l, paddingTop: spacing.s },
  headerMid: { alignItems: "center", justifyContent: "center" },
  headerTitle: { ...typeScale.headline, fontWeight: "600" },
  headerSubRow: { flexDirection: "row", alignItems: "center", gap: 6, marginTop: 2 },
  avatarStack: { flexDirection: "row", alignItems: "center" },
  miniAvatar: {
    width: 15,
    height: 15,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center"
  },
  miniAvatarOverlap: { marginLeft: -4 },
  miniAvatarText: { fontSize: 8, fontWeight: "700" },
  headerSub: { ...typeScale.caption, fontWeight: "400" },
  msgList: { paddingHorizontal: spacing.l, paddingVertical: spacing.l, gap: spacing.l },
  userRow: { alignItems: "flex-end" },
  userBubble: {
    maxWidth: "84%",
    borderRadius: 18,
    borderBottomRightRadius: radius.xs,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.m + 2,
    paddingVertical: spacing.s + 2
  },
  userText: { ...typeScale.body, lineHeight: 22 },
  botBlock: { gap: spacing.xs + 2 },
  botHeader: { flexDirection: "row", alignItems: "center", gap: spacing.s },
  botAvatar: {
    width: 22,
    height: 22,
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center"
  },
  botAvatarText: { fontSize: 10.5, fontWeight: "700" },
  botName: { ...typeScale.footnote, fontWeight: "600" },
  botBody: { paddingLeft: 30 },
  collabRail: {
    marginLeft: 10,
    paddingLeft: spacing.m,
    borderLeftWidth: 1.5,
    gap: 2
  },
  collabHead: { flexDirection: "row", alignItems: "center", gap: 5 },
  collabAuthor: { fontSize: 11.5, fontWeight: "600" },
  collabBody: { ...typeScale.footnote, lineHeight: 19 },
  msgTime: { ...typeScale.caption, fontWeight: "400" },
  gateDockWrap: {
    paddingHorizontal: spacing.m,
    paddingTop: spacing.xs,
    paddingBottom: spacing.xs
  },
  gateCollapsed: {
    minHeight: 44,
    borderRadius: radius.m,
    borderWidth: 1,
    paddingLeft: spacing.m + 4,
    paddingRight: spacing.m,
    paddingVertical: spacing.s,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s,
    overflow: "hidden"
  },
  gateCollapsedText: { ...typeScale.footnote, fontWeight: "600", flex: 1 },
  gateExpandChip: { flexDirection: "row", alignItems: "center", gap: 2 },
  gateExpandText: { ...typeScale.caption, fontWeight: "600" },
  gateCard: {
    borderRadius: radius.l,
    borderWidth: 1,
    paddingLeft: spacing.m + 4,
    paddingRight: spacing.m,
    paddingVertical: spacing.m - 2,
    gap: spacing.s,
    overflow: "hidden"
  },
  gateRail: {
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
    width: 3
  },
  gateHeader: { flexDirection: "row", alignItems: "center", gap: 6 },
  gateBadge: { fontSize: 12, fontWeight: "700", flex: 1 },
  gatePager: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: radius.pill,
    paddingHorizontal: 4,
    height: 24,
    gap: 2
  },
  gatePagerBtn: { width: 20, height: 20, alignItems: "center", justifyContent: "center" },
  gatePagerText: { fontFamily: monoFont, fontSize: 10.5, fontWeight: "600", fontVariant: ["tabular-nums"] },
  gateRejectHeaderBtn: {
    paddingHorizontal: 8,
    height: 26,
    justifyContent: "center",
    alignItems: "center"
  },
  gateRejectText: { fontSize: 12, fontWeight: "600" },
  gateCollapseBtn: {
    width: 26,
    height: 26,
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center"
  },
  gateQuestion: { ...typeScale.callout, fontWeight: "600", lineHeight: 20 },
  legendScroll: { maxHeight: 112 },
  legendBox: {
    borderRadius: radius.s,
    paddingHorizontal: spacing.s + 2,
    paddingVertical: spacing.s,
    gap: 4
  },
  legendRow: { flexDirection: "row", alignItems: "flex-start", gap: 6 },
  legendKey: { fontFamily: monoFont, fontSize: 11.5, fontWeight: "700", minWidth: 16 },
  legendLabel: { ...typeScale.caption, fontWeight: "400", flex: 1, lineHeight: 16 },
  gateOptionsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingTop: 2
  },
  gateOptionsScroll: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingTop: 2
  },
  gateOptionTile: {
    height: 38,
    borderRadius: radius.s,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center"
  },
  gateOptionTileWide: {
    minWidth: 64,
    height: 38,
    paddingHorizontal: 14,
    borderRadius: radius.s,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center"
  },
  gateOptionKey: {
    fontFamily: monoFont,
    fontSize: 14,
    fontWeight: "700"
  },
  modePill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 32,
    paddingHorizontal: 11,
    borderRadius: radius.pill
  },
  modeText: {
    fontSize: 12,
    fontWeight: "600"
  },
  sheetBody: {
    paddingHorizontal: spacing.l,
    paddingBottom: spacing.xl,
    gap: spacing.s
  },
  memberCard: {
    borderRadius: radius.l,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.m,
    overflow: "hidden"
  },
  memberRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s + 2,
    minHeight: 48
  },
  memberName: { ...typeScale.callout, fontWeight: "500", flex: 1 },
  memberStatus: { ...typeScale.caption, fontWeight: "600" },
  soulCard: {
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.m,
    gap: spacing.s
  },
  soulHead: { flexDirection: "row", alignItems: "center", gap: 6 },
  soulHeadText: { ...typeScale.caption, fontWeight: "600" },
  soulBody: { ...typeScale.footnote, lineHeight: 20 }
});
