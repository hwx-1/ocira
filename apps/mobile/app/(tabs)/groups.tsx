import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, FlatList, RefreshControl, StyleSheet, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { BookText, ChevronRight, Users } from "lucide-react-native";
import type { MobileBotInfo, MobileGroupInfo } from "@/lib/types";
import { TopBar } from "@/components/ChatChrome";
import { Banner, EmptyState, PressableScale, Screen } from "@/components/ui";
import { formatRelativeTime } from "@/lib/format";
import { useRemote } from "@/state/remote";
import { useTheme } from "@/theme/ThemeProvider";
import { pressScale, spacing } from "@/theme/tokens";

function baseName(filePath: string): string {
  const parts = filePath.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}

export default function MobileGroupsScreen() {
  const { theme } = useTheme();
  const router = useRouter();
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

  return (
    <Screen>
      <TopBar title="群聊" />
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
          renderItem={({ item }) => {
            const memberNames = item.memberIds
              .map((memberId: string) => bots[memberId]?.name)
              .filter(Boolean)
              .slice(0, 4)
              .join(" · ");
            return (
              <PressableScale
                scaleTo={pressScale.subtle}
                onPress={() => router.push(`/group/${encodeURIComponent(item.id)}`)}
                style={[
                  styles.card,
                  { backgroundColor: theme.bgSubtle, borderColor: theme.border }
                ]}
              >
                <View style={styles.cardTop}>
                  <Text style={[styles.title, { color: theme.text }]} numberOfLines={1}>
                    {item.name}
                  </Text>
                  <Text style={[styles.time, { color: theme.textTertiary }]}>
                    {formatRelativeTime(item.updatedAt)}
                  </Text>
                  <ChevronRight size={15} color={theme.textTertiary} />
                </View>
                <View style={styles.metaRow}>
                  <Text style={[styles.meta, { color: theme.textSecondary }]} numberOfLines={1}>
                    {baseName(item.projectPath)} · {item.memberIds.length} 位 Bot
                  </Text>
                  {Boolean(item.groupSoul?.trim()) && (
                    <View style={[styles.soulBadge, { backgroundColor: theme.bgActive }]}>
                      <BookText size={10} color={theme.textSecondary} />
                      <Text style={[styles.soulText, { color: theme.textSecondary }]}>群规范</Text>
                    </View>
                  )}
                </View>
                {memberNames ? (
                  <Text style={[styles.members, { color: theme.textTertiary }]} numberOfLines={1}>
                    {memberNames}
                  </Text>
                ) : null}
              </PressableScale>
            );
          }}
        />
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  bannerWrap: { padding: spacing.l },
  errorWrap: { marginBottom: spacing.m },
  emptyContainer: { flexGrow: 1, justifyContent: "center" },
  list: { padding: spacing.l, gap: spacing.m },
  card: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 5
  },
  cardTop: { flexDirection: "row", alignItems: "center", gap: 6 },
  title: { flex: 1, fontSize: 15, fontWeight: "600" },
  time: { fontSize: 11 },
  metaRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  meta: { flex: 1, fontSize: 12 },
  soulBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 999
  },
  soulText: { fontSize: 10, fontWeight: "500" },
  members: { fontSize: 11 }
});
