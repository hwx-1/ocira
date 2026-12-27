import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, FlatList, Platform, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useRouter } from "expo-router";
import { Folder, RefreshCw, Search, Users, X } from "lucide-react-native";
import type { MobileBotInfo, MobileGroupInfo } from "@/lib/types";
import { BotAvatar } from "@/components/BotAvatar";
import { ConnectionArt } from "@/components/OciraArt";
import { CircleButton, PageHeader } from "@/components/ChatChrome";
import { Banner, EmptyState, PressableScale, Screen, StatusDot } from "@/components/ui";
import { groupParticipants } from "@/lib/mobile-search";
import { filterGroups, groupAccess } from "@/groups/group-chat";
import { formatRelativeTime } from "@/lib/format";
import { useDrawer } from "@/state/drawer";
import { useRemote } from "@/state/remote";
import { useGroupBots } from "@/groups/useGroupBots";
import { useTheme } from "@/theme/ThemeProvider";
import { monoFont, pressScale, radius, spacing, typeScale } from "@/theme/tokens";

const ios = Platform.OS === "ios";

function baseName(filePath: string): string {
  const parts = filePath.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}

export default function MobileGroupsScreen() {
  const { theme } = useTheme();
  const router = useRouter();
  const { openDrawer } = useDrawer();
  const { active, peerOnline, capabilities, state, request, subscribeEvents } = useRemote();
  const readable = peerOnline && groupAccess(capabilities).read;
  const generation = useRef(0);
  const [groups, setGroups] = useState<MobileGroupInfo[]>([]);
  const { bots, refreshBots } = useGroupBots();
  const [query, setQuery] = useState("");
  const [member, setMember] = useState<string | null>(null);
  const people = useMemo(() => ios ? groupParticipants(groups, bots) : [], [groups, bots]);
  const selected = people.some(bot => bot.id === member) ? member : null;
  const matching = useMemo(() => {
    const rows = filterGroups(groups, bots, query);
    return selected ? rows.filter(group => group.memberIds.includes(selected)) : rows;
  }, [bots, groups, query, selected]);
  useEffect(() => { setMember(null); }, [active?.pairingId]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!readable) return;
    const ticket = ++generation.current;
    setLoading(true);
    setError(null);
    try {
      const [groupList] = await Promise.all([
        request<MobileGroupInfo[]>("group.list"),
        refreshBots()
      ]);
      if (ticket !== generation.current) return;
      setGroups(Array.isArray(groupList) ? groupList : []);
    } catch (err) {
      if (ticket !== generation.current) return;
      setGroups([]);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (ticket === generation.current) setLoading(false);
    }
  }, [readable, request, refreshBots]);

  useEffect(() => {
    setGroups([]);
    setError(null);
    setLoading(false);
    if (readable) void load();
    return () => { generation.current++; };
  }, [active?.pairingId, readable, load]);

  useEffect(() => {
    return subscribeEvents((ev) => {
      if (ev.type === "group.updated" || ev.type === "group.message" || String(ev.type) === "group.messagesChanged") {
        void load();
      }
    });
  }, [subscribeEvents, load]);

  return (
    <Screen>
      <PageHeader title="群聊" onMenu={openDrawer}
        right={readable && <CircleButton icon={RefreshCw} label="刷新群聊列表" disabled={loading} onPress={() => void load()} />}>
        {active && (
          <View style={[styles.statusPill, { backgroundColor: peerOnline ? theme.greenBg : theme.bgSubtle }]}>
            <StatusDot color={peerOnline ? theme.green : theme.textTertiary} pulse={peerOnline} size={6} />
            <Text style={[styles.statusPillText, { color: peerOnline ? theme.green : theme.textSecondary }]}>
              {peerOnline ? `${groups.length} 个群聊` : "电脑离线"}
            </Text>
          </View>
        )}
      </PageHeader>

      {!active ? (
        <ScrollView contentContainerStyle={styles.emptyContainer}>
          <EmptyState icon={Users} artwork={<ConnectionArt team />}
            title="和你的 Bot 团队一起工作"
            subtitle="连接电脑后，在群里讨论方案、分配任务，也能随时确认团队的提议。"
            actionLabel="去配对电脑"
            onAction={() => router.push("/pair")} />
        </ScrollView>
      ) : !peerOnline ? (
        <View style={styles.bannerWrap}>
          <Banner
            tone="amber"
            text={state === "connecting" ? "正在连接电脑…" : "电脑已离线。打开电脑上的 Ocira，恢复连接后即可继续群聊。"}
          />
        </View>
      ) : !readable ? (
        <View style={styles.bannerWrap}>
          <Banner tone="amber" text="电脑尚未开放群聊。请更新桌面端，并在连接权限中允许查看群聊。" />
        </View>
      ) : (
        <>
        <View style={[styles.search, { backgroundColor: theme.bgSubtle }]}>
          <Search color={theme.textSecondary} size={17} />
          <TextInput accessibilityLabel="搜索群聊、项目或成员" placeholder="搜索群聊、项目或成员"
            placeholderTextColor={theme.textTertiary} style={[styles.searchInput, { color: theme.text }]}
            value={query} onChangeText={setQuery} autoCorrect={false} returnKeyType="search" />
          {query.length > 0 && <CircleButton label="清空搜索" icon={X} onPress={() => setQuery("")} />}
        </View>
        {ios && people.length > 1 && (
          <ScrollView horizontal accessibilityLabel="按成员筛选" keyboardShouldPersistTaps="handled"
            style={styles.members} contentContainerStyle={styles.memberList} showsHorizontalScrollIndicator={false}>
            {[null, ...people].map(person => {
              const id = person?.id ?? null;
              const checked = id === selected;
              return <PressableScale key={id ?? "__all__"} accessibilityLabel={person ? "筛选成员，" + person.name : "全部成员"}
                accessibilityState={{ selected: checked }} onPress={() => setMember(checked ? null : id)} style={styles.person}>
                <View style={[styles.thumb, { borderColor: checked ? theme.accent : "transparent" }]}>
                  {person ? <BotAvatar avatar={person.avatar} size={42} style={styles.round} /> :
                    <View style={[styles.everyone, { backgroundColor: checked ? theme.accentSoft : theme.bgElevated }]}>
                      <Users size={22} color={checked ? theme.accent : theme.textSecondary} />
                    </View>}
                </View>
                <Text style={[styles.who, { color: checked ? theme.accent : theme.textSecondary }]} numberOfLines={1}>
                  {person?.name ?? "全部"}
                </Text>
              </PressableScale>;
            })}
          </ScrollView>
        )}
        <FlatList
          automaticallyAdjustKeyboardInsets={ios}
          keyboardDismissMode={ios ? "interactive" : "on-drag"} keyboardShouldPersistTaps="handled"
          data={matching}
          keyExtractor={(item) => item.id}
          contentContainerStyle={matching.length === 0 ? styles.emptyContainer : styles.list}
          showsVerticalScrollIndicator={false}
          refreshControl={<RefreshControl refreshing={loading} onRefresh={() => void load()} tintColor={theme.textSecondary} />}
          ListHeaderComponent={
            ios && !error && matching.length ? <Text accessibilityRole="header" style={[styles.listHeading, { color: theme.textSecondary }]}>
              {selected || query ? "筛选结果" : "最近活跃"} · {matching.length}
            </Text> : error ? (
              <View style={styles.errorWrap}>
                <Banner tone="red" text={`加载群聊失败：${error}`} />
              </View>
            ) : undefined
          }
          ListEmptyComponent={
            loading ? (
              <ActivityIndicator color={theme.textSecondary} style={{ marginTop: 40 }} />
            ) : (
              <EmptyState
                icon={Users}
                artwork={query ? undefined : <ConnectionArt team />}
                actionLabel={query || selected ? "清空搜索" : undefined}
                onAction={() => { setQuery(""); setMember(null); }}
                title={query || selected ? "没有找到匹配的群聊" : "暂无群聊"}
                subtitle={query ? "换个关键词试试。" : "在桌面端新建群聊后，会自动同步到这里。"}
              />
            )
          }
          renderItem={({ item, index }) => {
            const members = item.memberIds
              .map((memberId: string) => bots[memberId])
              .filter((bot): bot is MobileBotInfo => Boolean(bot))
              .slice(0, 4);
            const memberPreview = members.map(bot => bot.name).join(" · ");
            const isLast = index === matching.length - 1;

            return (
              <PressableScale
                scaleTo={pressScale.subtle}
                onPress={() => router.push({ pathname: "/group/[id]", params: { id: item.id } })}
                style={(pressed) => [styles.row, ios && [styles.iosRow, { backgroundColor: theme.bgElevated }], pressed && { backgroundColor: theme.bgSubtle }]}
              >
                {/* 2x2 Bot Mosaic Avatar */}
                <View style={[styles.mosaic, { backgroundColor: theme.bgElevated, borderColor: theme.border }]}>
                  {members.length ? members.map(bot => (
                    <BotAvatar key={bot.id} avatar={bot.avatar} size={members.length === 1 ? 42 : 20} />
                  )) : <Users size={22} color={theme.textTertiary} />}
                </View>

                <View
                  style={[
                    styles.rowBody,
                    !ios && !isLast && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.border }
                  ]}
                >
                  <View style={styles.rowTop}>
                    <Text style={[styles.title, { color: theme.text }]} numberOfLines={1}>
                      {item.name}
                    </Text>
                    <Text style={[styles.time, { color: theme.textTertiary }]}>
                      {formatRelativeTime(item.updatedAt)}
                    </Text>
                  </View>

                  {memberPreview ? (
                    <Text style={[styles.preview, { color: theme.textSecondary }]} numberOfLines={1}>
                      {memberPreview}
                    </Text>
                  ) : null}

                  <View style={styles.metaRow}>
                    <Folder size={11.5} color={theme.textTertiary} strokeWidth={1.9} />
                    <Text style={[styles.repoText, { color: theme.textTertiary }]} numberOfLines={1}>
                      {item.projectName ?? baseName(item.projectPath ?? "")}
                    </Text>
                    <Text style={[styles.metaDot, { color: theme.textTertiary }]}>
                      · {item.memberIds.length} 位成员
                    </Text>
                  </View>
                </View>
              </PressableScale>
            );
          }}
        />
        </>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  search: { flexDirection: "row", alignItems: "center", minHeight: 44, borderRadius: 13, marginHorizontal: spacing.l,
    marginVertical: spacing.s, gap: 8, paddingHorizontal: spacing.m },
  searchInput: { flex: 1, ...typeScale.callout, minHeight: 44 },
  statusPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    height: 26,
    paddingHorizontal: 9,
    borderRadius: radius.pill
  },
  statusPillText: {
    fontSize: 11.5,
    fontWeight: "600",
    fontVariant: ["tabular-nums"]
  },
  bannerWrap: { padding: spacing.l },
  errorWrap: { paddingHorizontal: spacing.l, paddingTop: spacing.m },
  emptyContainer: { flexGrow: 1, justifyContent: "center" },
  members: { flexGrow: 0, flexShrink: 0 },
  memberList: { paddingHorizontal: 12, paddingVertical: 6, gap: 7 },
  person: { width: 65, alignItems: "center", gap: 4 },
  thumb: { padding: 2, borderRadius: 25, borderWidth: 2 },
  round: { borderRadius: 21 },
  everyone: { width: 42, height: 42, borderRadius: 21, alignItems: "center", justifyContent: "center" },
  who: { ...typeScale.caption, fontWeight: "600" },
  iosRow: { borderRadius: 21, borderCurve: "continuous", marginHorizontal: 16, marginBottom: 10 },
  listHeading: { ...typeScale.callout, fontWeight: "600", marginLeft: 20, marginTop: 12, marginBottom: 9 },
  list: { paddingBottom: spacing.xxl },
  row: {
    flexDirection: "row",
    alignItems: "flex-start",
    paddingLeft: spacing.l,
    paddingRight: spacing.l,
    gap: spacing.m
  },
  mosaic: {
    width: 54,
    height: 54,
    borderRadius: 17,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 4,
    marginTop: 14,
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 2,
    alignContent: "center",
    justifyContent: "center"
  },
  rowBody: {
    flex: 1,
    minWidth: 0,
    paddingVertical: 14,
    gap: 4
  },
  rowTop: {
    flexDirection: "row",
    alignItems: "baseline",
    justifyContent: "space-between",
    gap: spacing.s
  },
  title: {
    ...typeScale.body,
    fontWeight: "600",
    flex: 1
  },
  time: {
    ...typeScale.caption,
    fontWeight: "400",
    fontVariant: ["tabular-nums"]
  },
  preview: {
    ...typeScale.footnote
  },
  metaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    marginTop: 2
  },
  repoText: {
    fontFamily: monoFont,
    fontSize: 11.5,
    flexShrink: 1
  },
  metaDot: {
    ...typeScale.caption,
    fontWeight: "400"
  },
  soulBadge: {
    marginLeft: "auto",
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 5,
    borderWidth: StyleSheet.hairlineWidth
  },
  soulText: {
    fontSize: 10,
    fontWeight: "600"
  }
});
