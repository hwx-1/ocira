import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, FlatList, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { DetailBanner } from "@/components/DetailBanner";
import { Notes } from "@/components/OciraIcons";
import { RefreshCw, Trash2 } from "lucide-react-native";
import { CircleButton, TopBar } from "@/components/ChatChrome";
import { Banner, Button, EmptyState, PressableScale, Screen, Sheet, Toggle } from "@/components/ui";
import { formatRelativeTime } from "@/lib/format";
import type { ChatMemoryItem, ChatMemoryPreferences } from "@/lib/types";
import { useSession } from "@/state/session";
import { useTheme } from "@/theme/ThemeProvider";
import { pressScale, radius, spacing, typeScale } from "@/theme/tokens";

type Deletion = { kind: "one"; memory: ChatMemoryItem } | { kind: "all" };

export default function MemoriesScreen() {
  const { api, session } = useSession();
  const owner = session?.user.id;
  if (!owner) return null;
  return <AccountMemories key={api.getServerUrl() + ":" + owner} owner={owner} />;
}

function AccountMemories({ owner }: { owner: string }) {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { api } = useSession();
  const [memories, setMemories] = useState<ChatMemoryItem[]>([]);
  const [preferences, setPreferences] = useState<ChatMemoryPreferences | null>(null);
  const enabled = preferences?.memoryEnabled ?? null;
  const automatic = preferences?.memoryAutoGenerate === true;
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [target, setTarget] = useState<Deletion | null>(null);
  const [detail, setDetail] = useState<ChatMemoryItem | null>(null);
  const [stopLearning, setStopLearning] = useState<"all" | "auto" | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const pending = useRef(false);

  // Read and write requests are serialized so an old refresh cannot put a
  // removed memory back on screen or undo a recently changed preference.
  const load = useCallback(async () => {
    if (pending.current || api.getSession()?.user.id !== owner) return;
    pending.current = true;
    setLoading(true);
    try {
      const result = await api.fetchMemories();
      setMemories(result.memories);
      setPreferences(result.preferences);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      pending.current = false;
      setLoading(false);
    }
  }, [api, owner]);

  useEffect(() => {
    void load();
  }, [load]);

  const toggle = async (useMemory: boolean, learn: boolean) => {
    if (pending.current || !preferences || api.getSession()?.user.id !== owner) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      setPreferences(await api.updateMemoryPreferences({
        memoryEnabled: useMemory,
        memoryAutoGenerate: useMemory && learn,
        memoryRevision: preferences.memoryRevision
      }));
    } catch (err) {
      setPreferences(null);
      setMemories([]);
      setError(err instanceof Error ? err.message : "未能确认最新设置，请刷新后重试。");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  const confirm = (next: Deletion) => {
    if (pending.current) return;
    setDeleteError(null);
    setTarget(next);
    setConfirming(true);
  };

  const dismiss = () => {
    if (pending.current) return;
    setConfirming(false);
    setDetail(null);
    setStopLearning(null);
    setDeleteError(null);
  };

  const submitDelete = async () => {
    if (!confirming || !target || pending.current || api.getSession()?.user.id !== owner) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    setDeleteError(null);
    try {
      if (target.kind === "one") {
        await api.deleteMemory(target.memory.id);
        setMemories((previous) => previous.filter((item) => item.id !== target.memory.id));
      } else {
        await api.clearMemories();
        setMemories([]);
      }
      setConfirming(false);
      setPreferences(null);
      pending.current = false;
      await load();
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : String(err));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  const blocked = busy || loading;
  const clearAll = target?.kind === "all";

  return (
    <Screen>
      <TopBar
        title="记忆管理"
        onBack={() => router.canGoBack() ? router.back() : router.replace("/(tabs)/settings")}
        right={<CircleButton icon={RefreshCw} label="刷新记忆" disabled={blocked} onPress={() => void load()} />}
      />
      <FlatList
        data={memories}
        keyExtractor={(item) => item.id}
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + spacing.xl }]}
        refreshControl={
          <RefreshControl
            refreshing={loading && enabled !== null}
            onRefresh={() => void load()}
            tintColor={theme.textSecondary}
          />
        }
        ListHeaderComponent={
          <View style={styles.headerBlock}>
            {error ? <Banner text={error} tone="red" onDismiss={enabled === null ? undefined : () => setError(null)} /> : null}
            {enabled !== null ? (
              <>
                <DetailBanner art="memory" title={enabled ? "云端记忆已开启" : "云端记忆已关闭"}
                  detail="手机与网页共享偏好。桌面端的本地记忆单独保存。" />
                <View style={[styles.prefCard, { backgroundColor: theme.bgElevated, borderColor: theme.border }, theme.monochrome && { borderWidth: 0, paddingHorizontal: 0, backgroundColor: theme.bg }]}>
                  <View style={[styles.switchRow, { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.border }]}>
                    <View style={styles.flex}>
                      <Text style={[styles.switchLabel, { color: theme.text }]}>使用云端记忆</Text>
                      <Text style={[styles.hint, { color: theme.textSecondary }]}>
                        关闭后会停止自动记忆，已有记录仍会保留。
                      </Text>
                    </View>
                    <Toggle accessibilityLabel="使用云端记忆" value={enabled} disabled={blocked}
                      onValueChange={next => theme.monochrome && !next ? setStopLearning("all") : void toggle(next, false)} />
                  </View>
                  <View style={styles.switchRow}>
                    <View style={styles.flex}>
                      <Text style={[styles.switchLabel, { color: theme.text }]}>自动记忆</Text>
                      <Text style={[styles.hint, { color: theme.textSecondary }]}>
                        从新完成的纯文字云端对话中提取长期偏好。
                      </Text>
                    </View>
                    <Toggle accessibilityLabel="自动记忆" value={automatic} disabled={blocked || !enabled}
                      onValueChange={next => theme.monochrome && !next ? setStopLearning("auto") : void toggle(true, next)} />
                  </View>
                </View>
                {memories.length > 0 ? (
                  <View style={styles.listHeader}>
                    <Text accessibilityRole="header" style={[styles.listTitle, { color: theme.textSecondary }]}>
                      已保存 {memories.length} 条
                    </Text>
                    <PressableScale
                      accessibilityLabel="清空全部记忆"
                      disabled={blocked}
                      onPress={() => confirm({ kind: "all" })}
                      style={styles.clear}
                    >
                      <Text style={[typeScale.callout, { color: theme.red, opacity: blocked ? 0.45 : 1 }]}>全部清空</Text>
                    </PressableScale>
                  </View>
                ) : null}
              </>
            ) : null}
          </View>
        }
        renderItem={({ item, index }) => (
          <View style={[styles.memoryRow, { backgroundColor: theme.bgElevated, borderColor: theme.border }, theme.monochrome && { borderWidth: 0, borderBottomWidth: StyleSheet.hairlineWidth, borderRadius: 0, paddingHorizontal: 0, backgroundColor: theme.bg }]}>
            <Notes size={19} color={theme.accent} />
            <PressableScale containerStyle={styles.flex} onPress={() => setDetail(item)} disabled={blocked}>
              <Text style={[typeScale.body, { color: theme.text }]} numberOfLines={theme.monochrome ? 2 : undefined}>{item.content}</Text>
              <Text style={[styles.memoryMeta, { color: theme.textTertiary }]}>{formatRelativeTime(item.createdAt)}</Text>
            </PressableScale>
            <PressableScale
              accessibilityLabel={`删除第 ${index + 1} 条记忆`}
              disabled={blocked}
              onPress={() => confirm({ kind: "one", memory: item })}
              scaleTo={pressScale.strong}
              style={styles.removeButton}
            >
              <Trash2 size={17} color={theme.textSecondary} strokeWidth={1.8} />
            </PressableScale>
          </View>
        )}
        ListEmptyComponent={
          loading ? <ActivityIndicator style={styles.loading} color={theme.textSecondary} /> : enabled === null ? (
            <Button label="重新加载" variant="ghost" onPress={() => void load()} />
          ) : (
            <EmptyState icon={Notes} title="还没有记忆" subtitle={automatic ? "记下的偏好会出现在这里。" : "开启自动记忆后，新偏好会出现在这里。"} />
          )
        }
      />
      <Sheet art={detail ? "memory" : "warning"} centered={!detail} visible={!!detail || !!stopLearning || confirming} dismissible={!busy} onClose={dismiss} title={detail ? "记忆详情" : stopLearning ? stopLearning === "auto" ? "关闭自动记忆？" : "关闭云端记忆？" : clearAll ? "清空全部记忆？" : "删除这条记忆？"}>
        <ScrollView contentContainerStyle={styles.sheet}>
          {detail ? <>
            <Text selectable style={[typeScale.body, { color: theme.text }]}>{detail.content}</Text>
            <Text style={[typeScale.footnote, { color: theme.textSecondary }]}>{formatRelativeTime(detail.createdAt)}</Text>
            <Button label="删除这条记忆" variant="danger" onPress={() => { confirm({ kind: "one", memory: detail }); setDetail(null); }} />
          </> : stopLearning ? <>
            <Text style={[typeScale.body, { color: theme.textSecondary }]}>停止从新对话中自动记录偏好，已有记忆会保留。</Text>
            <Button label="确认关闭" variant="danger" onPress={() => { void toggle(stopLearning === "auto", false); setStopLearning(null); }} />
            <Button label="取消" variant="ghost" onPress={dismiss} />
          </> : <>
          {target?.kind === "one" ? <Text style={[typeScale.body, { color: theme.text }]}>{target.memory.content}</Text> : null}
          <Text style={[typeScale.callout, { color: theme.textSecondary }]}>
            {clearAll ? "所有已保存的记忆都将永久删除，" : "这条记忆将永久删除，"}对话历史不受影响。保留内容指纹以防止相同内容被自动记回。
          </Text>
          {deleteError ? <Banner text={deleteError} tone="red" /> : null}
          <View style={styles.actions}>
            <Button label="取消" variant="ghost" disabled={busy} onPress={dismiss} style={styles.flex} />
            <Button
              label={clearAll ? "全部清空" : "删除"}
              variant="danger"
              loading={busy}
              onPress={() => void submitDelete()}
              style={styles.flex}
            />
          </View>
          </>}
        </ScrollView>
      </Sheet>
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: spacing.l, paddingTop: spacing.m, gap: spacing.s },
  headerBlock: { gap: spacing.m, marginBottom: spacing.xs },
  prefCard: {
    borderRadius: radius.l,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.l,
    overflow: "hidden"
  },
  switchRow: { flexDirection: "row", alignItems: "center", gap: spacing.l, paddingVertical: spacing.m },
  switchLabel: { ...typeScale.body, fontWeight: "600" },
  hint: { ...typeScale.footnote, marginTop: spacing.xs },
  listHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginTop: spacing.xs },
  listTitle: { ...typeScale.body, fontWeight: "600" },
  memoryRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.m,
    paddingLeft: spacing.l,
    paddingRight: spacing.s,
    paddingVertical: spacing.m,
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth
  },
  memoryMeta: { ...typeScale.caption, fontWeight: "400", marginTop: spacing.xs },
  clear: { minHeight: 44, justifyContent: "center", paddingHorizontal: spacing.xs },
  removeButton: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  loading: { paddingVertical: spacing.xl },
  sheet: { paddingHorizontal: spacing.l, paddingBottom: spacing.l, gap: spacing.m },
  actions: { flexDirection: "row", gap: spacing.s }
});
