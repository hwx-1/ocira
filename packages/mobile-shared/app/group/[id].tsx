import { useGroupRoom } from "@/groups/useGroupRoom";
import { KeyboardViewport } from "@/navigation/KeyboardViewport";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { useEffect, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  View
} from "react-native";
import { useLocalSearchParams, useRouter } from "expo-router";
import { insertGroupMention } from "@/groups/group-chat";
import { ArrowDown, AtSign } from "lucide-react-native";
import { Team } from "@/components/OciraIcons";
import { BotAvatar } from "@/components/BotAvatar";
import { GroupComposer } from "@/groups/GroupComposer";
import { GroupDecision } from "@/groups/GroupDecision";
import { CircleButton, SectionLabel, TopBar } from "@/components/ChatChrome";
import { Markdown } from "@/components/Markdown";
import { Banner, PressableScale, Screen, Sheet, StatusDot } from "@/components/ui";
import { formatRelativeTime } from "@/lib/format";
import { useRemote } from "@/state/remote";
import { useTheme } from "@/theme/ThemeProvider";
import { radius, spacing, typeScale } from "@/theme/tokens";

const statusLabels: Record<string, string> = {
  running: "执行中", queued: "排队中", awaiting_approval: "待审批", waiting_input: "等待回答",
  failed: "失败", cancelled: "已取消", interrupted: "已中断", completed: "已完成", idle: "空闲"
};

export default function MobileGroupRoomScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const groupId = typeof id === "string" ? id : "";
  const { active } = useRemote();
  return <GroupRoom key={JSON.stringify([active?.pairingId, groupId])} groupId={groupId} />;
}

function GroupRoom({ groupId }: { groupId: string }) {
  const router = useRouter();
  const { theme } = useTheme();
  const { peerOnline, grants, readable, group, bots, statuses, loading, error, setError, draft, setDraft, dispatchMode, setDispatchMode, sending, resolvingGateId, follow, showLatest, listRef, tailLayout, load, visibleMessages, pendingGates, jumpToLatest, handleSend, handleResolveGate, setLoading } = useGroupRoom(groupId);
  const [membersOpen, setMembersOpen] = useState(false);
  useEffect(() => { setMembersOpen(false); }, [load]);
  const runningCount = statuses.filter((s) => s.status === "running").length;
  const members = (group?.memberIds ?? []).map(id => bots[id]).filter(bot => bot?.enabled);
  const headerMembers = (group?.memberIds ?? []).slice(0, 3);

  if (!readable) return <Screen bottomInset>
    <TopBar onBack={() => router.replace("/(tabs)")} title="群聊" />
    <Banner tone="amber" text={peerOnline ? "此电脑未开放群聊。请检查桌面端版本和连接权限。" : "电脑已离线，恢复连接后可继续。"} />
  </Screen>;

  return (
    <Screen bottomInset>
      <TopBar
        onBack={() => (router.canGoBack() ? router.back() : router.replace("/(tabs)/groups"))}
        bordered
        titleNode={
          <PressableScale onPress={() => setMembersOpen(true)} accessibilityLabel="查看群资料" style={styles.headerMid}>
            <Text style={[styles.headerTitle, { color: theme.text }]} numberOfLines={1}>
              {group?.name || "群聊"}
            </Text>
            <View style={styles.headerSubRow}>
              {headerMembers.length > 0 ? (
                <View style={styles.avatarStack}>
                  {headerMembers.map((memberId, idx) => (
                    <BotAvatar
                      key={memberId}
                      avatar={bots[memberId]?.avatar}
                      size={18}
                      style={[idx > 0 && styles.miniAvatarOverlap, { borderWidth: 1, borderColor: theme.bg }]}
                    />
                  ))}
                </View>
              ) : null}
              <Text style={[styles.headerSub, { color: theme.textTertiary }]} numberOfLines={1}>
                {group ? `${group.memberIds.length} 位 Bot` : ""}
                {runningCount > 0 ? " · 协作中" : ""}
              </Text>
            </View>
          </PressableScale>
        }
        right={
          <CircleButton icon={Team} label="群成员" onPress={() => setMembersOpen(true)} />
        }
      />

      {error && !group && !loading ? (
        <PressableScale onPress={() => { setLoading(true); void load(); }} style={styles.padSm}>
          <Text style={{ color: theme.accent }}>重新加载群聊</Text>
        </PressableScale>
      ) : null}
      {error ? (
        <View style={styles.padSm}>
          <Banner tone="red" text={error} onDismiss={group ? () => setError(null) : undefined} />
        </View>
      ) : null}

      <KeyboardViewport style={styles.flex} bottomInset>
        {pendingGates.length > 0 && <GroupDecision gates={pendingGates} busy={Boolean(resolvingGateId)}
          online={peerOnline} canDecide={grants.decide} error={error} resolve={async (...args) => { await handleResolveGate(...args); }} />}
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
            keyboardDismissMode={Platform.OS === "ios" ? "interactive" : undefined}
            style={styles.flex}
            ListEmptyComponent={<Text style={[styles.empty, { color: theme.textSecondary }]}>
              {grants.send ? "发一条消息，邀请群成员一起讨论。" : "暂无消息"}
            </Text>}
            {...tailLayout}
            scrollEventThrottle={64}
            onContentSizeChange={() => { if (follow.current) listRef.current?.scrollToEnd({ animated: false }); }}
            renderItem={({ item }) => {
              const isUser = item.sender === "user";
              const bot = item.botId ? bots[item.botId] : undefined;
              const author = isUser ? "我" : bot?.name ?? "系统";
              const bodyText =
                item.kind === "result" && typeof item.meta?.result === "string"
                  ? item.meta.result
                  : item.content;

              if (item.meta?.editState === "recalled") {
                return <Text style={[styles.msgTime, { textAlign: "center", color: theme.textTertiary }]}>消息已撤回</Text>;
              }
              const copy = bodyText.trim() ? <PressableScale accessibilityLabel="复制消息" onPress={async () => {
                try {
                  if (!await Clipboard.setStringAsync(bodyText)) throw new Error();
                  void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
                } catch { setError("复制失败，请长按选择文字"); }
              }} style={{ paddingVertical: 6, paddingHorizontal: 8 }}>
                <Text style={[styles.msgTime, { color: theme.textSecondary }]}>复制</Text>
              </PressableScale> : null;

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
                    {copy}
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
                    {copy}
                  </View>
                );
              }

              return (
                <View style={styles.botBlock}>
                  <View style={styles.botHeader}>
                    {item.botId ? <BotAvatar avatar={bot?.avatar} /> : (
                      <View style={[styles.systemAvatar, { backgroundColor: theme.thinkingBg }]}>
                        <Text style={[styles.systemAvatarText, { color: theme.thinkingAccent }]}>系</Text>
                      </View>
                    )}
                    <Text style={[styles.botName, { color: theme.text }]} numberOfLines={1}>{author}</Text>
                    {item.botId && item.botId === group?.coordinatorBotId &&
                      <Text style={[styles.lead, { backgroundColor: theme.blueBg, color: theme.blue }]}>总控</Text>}
                    <Text style={[styles.msgTime, { color: theme.textTertiary }]}>
                      {formatRelativeTime(item.createdAt)}
                    </Text>
                  </View>
                  <View style={[styles.botBody, { backgroundColor: theme.bgElevated, borderColor: theme.border }]}>
                    <Markdown content={bodyText} />
                    {copy}
                  </View>
                </View>
              );
            }}
          />
        )}

        {showLatest && <PressableScale accessibilityLabel="回到最新消息" onPress={jumpToLatest}
          containerStyle={{ alignSelf: "center" }} style={[styles.latest, { backgroundColor: theme.blueBg }]}>
          <ArrowDown size={15} color={theme.blue} /><Text style={{ color: theme.blue }}>最新消息</Text>
        </PressableScale>}
        {grants.send && group ? <GroupComposer draft={draft} onChange={setDraft} mode={dispatchMode} members={members}
          switchMode={() => setDispatchMode(mode => mode === "chat" ? "task" : "chat")}
          online={peerOnline} sending={sending} onSend={() => void handleSend()} /> :
          group ? <Banner tone="amber" text="此电脑只允许查看群聊。" /> : null}
      </KeyboardViewport>

      <Sheet art="team" visible={membersOpen} onClose={() => setMembersOpen(false)} title="群成员">
        <ScrollView contentContainerStyle={styles.sheetBody}>
          <SectionLabel>{`群成员（${group?.memberIds.length ?? 0}）`}</SectionLabel>
          <View style={[styles.memberCard, { backgroundColor: theme.bgSubtle, borderColor: theme.border }]}>
            {(group?.memberIds ?? []).map((memberId, idx) => {
              const bot = bots[memberId];
              const memberStatus = statuses.find((s) => s.botId === memberId)?.status ?? "idle";
              const running = memberStatus === "running";
              const tone = running ? theme.blue : memberStatus === "completed" ? theme.green :
                memberStatus === "failed" ? theme.red : ["awaiting_approval", "waiting_input"].includes(memberStatus)
                  ? theme.amber : theme.textTertiary;
              const mention = bot?.enabled && bot.name ? insertGroupMention(draft, bot.name, draft.length, draft.length) : null;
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
                  <BotAvatar avatar={bot?.avatar} />
                  <Text style={[styles.memberName, { color: theme.text }]} numberOfLines={1}>
                    {bot?.name ?? memberId}
                  </Text>
                  {memberId === group?.coordinatorBotId ? <Text style={[styles.lead, { color: theme.accent, backgroundColor: theme.accentSoft }]}>总控</Text> : null}
                  <StatusDot color={tone} pulse={running} size={7} />
                  <Text style={[styles.memberStatus, { color: tone }]}>
                    {statusLabels[memberStatus] ?? memberStatus}
                  </Text>
                  {mention && grants.send ? (
                    <PressableScale accessibilityLabel={`在群消息中提及${bot.name}`} disabled={sending || mention.text.length > 4000}
                      onPress={() => { setDraft(mention.text); setMembersOpen(false); }}
                      style={styles.mention}>
                      <AtSign size={18} color={sending || mention.text.length > 4000 ? theme.textTertiary : theme.accent} />
                    </PressableScale>
                  ) : null}
                </View>
              );
            })}
          </View>
        </ScrollView>
      </Sheet>
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  center: { flex: 1, alignItems: "center", justifyContent: "center" },
  padSm: { paddingHorizontal: spacing.l, paddingTop: spacing.s },
  headerMid: { alignItems: Platform.OS === "ios" ? "center" : "flex-start", minHeight: 46, justifyContent: "center" },
  headerTitle: { ...typeScale.headline, fontWeight: "600" },
  headerSubRow: { flexDirection: "row", alignItems: "center", gap: 6, marginTop: 2 },
  avatarStack: { flexDirection: "row", alignItems: "center" },
  miniAvatarOverlap: { marginLeft: -4 },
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
  systemAvatar: {
    width: 36,
    height: 36,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center"
  },
  systemAvatarText: { fontSize: 15, fontWeight: "700" },
  botName: { flexShrink: 1, ...typeScale.callout, fontWeight: "600" },
  botBody: { marginLeft: 42, borderWidth: 1, borderRadius: 18, borderTopLeftRadius: 4, paddingVertical: 10, paddingHorizontal: 14 },
  mention: { width: 44, minHeight: 44, alignItems: "center", justifyContent: "center" },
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
  empty: { ...typeScale.footnote, textAlign: "center", marginTop: 40 },
  lead: { ...typeScale.caption, borderRadius: 6, paddingHorizontal: 7, paddingVertical: 3, overflow: "hidden" },
  latest: { borderRadius: 20, gap: 6, flexDirection: "row", alignItems: "center", paddingHorizontal: 15, minHeight: 40 },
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
    gap: 6,
    minHeight: 62
  },
  memberName: { ...typeScale.callout, fontWeight: "600", flex: 1, minWidth: 0 },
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
