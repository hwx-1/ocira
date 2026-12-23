import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, FlatList, RefreshControl, StyleSheet, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { Folder, Menu, RefreshCw, Users } from "lucide-react-native";
import type { MobileBotInfo, MobileGroupInfo } from "@/lib/types";
import { CircleButton } from "@/components/ChatChrome";
import { Banner, EmptyState, PressableScale, Screen, StatusDot } from "@/components/ui";
import { formatRelativeTime } from "@/lib/format";
import { useDrawer } from "@/state/drawer";
import { useRemote } from "@/state/remote";
import { useTheme } from "@/theme/ThemeProvider";
import { monoFont, pressScale, radius, spacing, typeScale } from "@/theme/tokens";

function baseName(filePath: string): string {
  const parts = filePath.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}

export default function MobileGroupsScreen() {
  const { theme } = useTheme();
  const router = useRouter();
  const { openDrawer } = useDrawer();
  const { active, peerOnline, state, request, subscribeEvents } = useRemote();
  const [groups, setGroups] = useState<MobileGroupInfo[]>([]);
  const [bots, setBots] = useState<Record<string, MobileBotInfo>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!peerOnline) return;
    setLoading(true);
    setError(null);
    try {
      const [groupList, botList] = await Promise.all([
        request<MobileGroupInfo[]>("group.list"),
        request<MobileBotInfo[]>("bot.list")
      ]);
      setGroups(Array.isArray(groupList) ? groupList : []);
      const map: Record<string, MobileBotInfo> = {};
      for (const b of Array.isArray(botList) ? botList : []) map[b.id] = b;
      setBots(map);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [peerOnline, request]);

  useEffect(() => {
    if (peerOnline) void load();
  }, [peerOnline, load]);

  useEffect(() => {
    return subscribeEvents((ev) => {
      if (ev.type === "group.updated" || ev.type === "group.message") {
        void load();
      }
    });
  }, [subscribeEvents, load]);

  const botTints = [
    { bg: theme.thinkingBg, fg: theme.thinkingAccent },
    { bg: theme.blueBg, fg: theme.blue },
    { bg: theme.greenBg, fg: theme.green },
    { bg: theme.amberBg, fg: theme.amber }
  ];

  return (
    <Screen>
      {/* Editorial Swarm Inbox Header aligned with Tasks */}
      <View style={[styles.header, { backgroundColor: theme.bgGlass, borderBottomColor: theme.border }]}>
        <View style={styles.headerLeft}>
          <CircleButton icon={Menu} label="打开历史与菜单" onPress={openDrawer} />
          <Text accessibilityRole="header" style={[styles.headerTitle, { color: theme.text }]}>
            群聊
          </Text>
          {active ? (
            <View
              style={[
                styles.statusPill,
                { backgroundColor: peerOnline ? theme.greenBg : theme.bgSubtle }
              ]}
            >
              <StatusDot color={peerOnline ? theme.green : theme.textTertiary} pulse={peerOnline} size={6} />
              <Text style={[styles.statusPillText, { color: peerOnline ? theme.green : theme.textSecondary }]}>
                {peerOnline ? `${groups.length} 个协作室` : "桌面离线"}
              </Text>
            </View>
          ) : null}
        </View>
        {peerOnline ? (
          <CircleButton icon={RefreshCw} label="刷新群聊列表" disabled={loading} onPress={() => void load()} />
        ) : null}
      </View>

      {!active ? (
        <EmptyState
          icon={Users}
          title="尚未连接桌面引擎"
          subtitle="配对并连接本机桌面端后，即可在手机上实时查看多 Bot 群聊、拍板决策门并远程派活。"
          actionLabel="去配对电脑"
          onAction={() => router.push("/pair")}
        />
      ) : !peerOnline ? (
        <View style={styles.bannerWrap}>
          <Banner
            tone="amber"
            text={state === "connecting" ? "正在连接桌面引擎…" : "桌面引擎当前离线：群聊与多 Bot 协同需要本机桌面端保持在线。"}
          />
        </View>
      ) : (
        <FlatList
          data={groups}
          keyExtractor={(item) => item.id}
          contentContainerStyle={groups.length === 0 ? styles.emptyContainer : styles.list}
          showsVerticalScrollIndicator={false}
          refreshControl={<RefreshControl refreshing={loading} onRefresh={() => void load()} tintColor={theme.textSecondary} />}
          ListHeaderComponent={
            error ? (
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
                title="暂无群聊房间"
                subtitle="在桌面端新建多 Bot 群聊后，会自动同步显示在这里。"
              />
            )
          }
          renderItem={({ item, index }) => {
            const members = item.memberIds
              .map((memberId: string) => bots[memberId]?.name)
              .filter((name): name is string => Boolean(name));
            const initials = (members.length > 0 ? members : ["B"]).slice(0, 4).map((name) => Array.from(name)[0]?.toUpperCase() ?? "B");
            const memberPreview = members.slice(0, 4).join(" · ");
            const isLast = index === groups.length - 1;

            return (
              <PressableScale
                scaleTo={pressScale.subtle}
                onPress={() => router.push(`/group/${encodeURIComponent(item.id)}`)}
                style={(pressed) => [styles.row, pressed && { backgroundColor: theme.bgSubtle }]}
              >
                {/* 2x2 Bot Mosaic Avatar */}
                <View style={[styles.mosaic, { backgroundColor: theme.bgSubtle, borderColor: theme.border }]}>
                  {initials.map((ch, idx) => {
                    const tint = botTints[idx % botTints.length];
                    return (
                      <View
                        key={`${item.id}-m-${idx}`}
                        style={[
                          styles.mosaicTile,
                          initials.length === 1 && styles.mosaicTileSingle,
                          { backgroundColor: tint.bg }
                        ]}
                      >
                        <Text style={[styles.mosaicLetter, { color: tint.fg }]}>{ch}</Text>
                      </View>
                    );
                  })}
                </View>

                <View
                  style={[
                    styles.rowBody,
                    !isLast && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.border }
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
                      {baseName(item.projectPath)}
                    </Text>
                    <Text style={[styles.metaDot, { color: theme.textTertiary }]}>
                      · {item.memberIds.length} Bots
                    </Text>
                    {Boolean(item.groupSoul?.trim()) ? (
                      <View style={[styles.soulBadge, { borderColor: theme.borderStrong }]}>
                        <Text style={[styles.soulText, { color: theme.textSecondary }]}>规范</Text>
                      </View>
                    ) : null}
                  </View>
                </View>
              </PressableScale>
            );
          }}
        />
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingLeft: spacing.s,
    paddingRight: spacing.s,
    minHeight: 52,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: spacing.s
  },
  headerLeft: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s
  },
  headerTitle: {
    ...typeScale.title,
    letterSpacing: -0.5
  },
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
  list: { paddingBottom: spacing.xxl },
  row: {
    flexDirection: "row",
    alignItems: "flex-start",
    paddingLeft: spacing.l,
    paddingRight: spacing.l,
    gap: spacing.m
  },
  mosaic: {
    width: 44,
    height: 44,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 4,
    marginTop: 14,
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 2,
    alignContent: "center",
    justifyContent: "center"
  },
  mosaicTile: {
    width: 16,
    height: 16,
    borderRadius: 5,
    alignItems: "center",
    justifyContent: "center"
  },
  mosaicTileSingle: {
    width: 34,
    height: 34,
    borderRadius: 8
  },
  mosaicLetter: {
    fontSize: 9.5,
    fontWeight: "700"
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
