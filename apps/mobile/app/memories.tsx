import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, FlatList, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Brain, RefreshCw, Trash2 } from "lucide-react-native";
import { CircleButton, TopBar } from "@/components/ChatChrome";
import { Banner, Button, EmptyState, PressableScale, Screen, Sheet, Toggle } from "@/components/ui";
import { formatRelativeTime } from "@/lib/format";
import type { ChatMemoryItem } from "@/lib/types";
import { useSession } from "@/state/session";
import { useTheme } from "@/theme/ThemeProvider";
import { pressScale, spacing, typeScale } from "@/theme/tokens";

type Deletion = { kind: "one"; memory: ChatMemoryItem } | { kind: "all" };

export default function MemoriesScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { api } = useSession();
  const [memories, setMemories] = useState<ChatMemoryItem[]>([]);
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [target, setTarget] = useState<Deletion | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const pending = useRef(false);

  // Read and write requests are serialized so an old refresh cannot put a
  // removed memory back on screen or undo a recently changed preference.
  const load = useCallback(async () => {
    if (pending.current) return;
    pending.current = true;
    setLoading(true);
    try {
      const result = await api.fetchMemories();
      setMemories(result.memories);
      setEnabled(result.memoryEnabled);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      pending.current = false;
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  const toggle = async (next: boolean) => {
    if (pending.current || enabled === null) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    setEnabled(next);
    try {
      setEnabled(await api.setMemoryEnabled(next));
    } catch (err) {
      setEnabled(enabled);
      setError(err instanceof Error ? err.message : String(err));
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
    setDeleteError(null);
  };

  const submitDelete = async () => {
    if (!confirming || !target || pending.current) return;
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
                <View style={styles.switchRow}>
                  <View style={styles.flex}>
                    <Text style={[styles.switchLabel, { color: theme.text }]}>自动记忆</Text>
                    <Text style={[styles.hint, { color: theme.textSecondary }]}>
                      {enabled ? "云端会提炼你的偏好，用于后续对话。" : "不再提炼或使用偏好，已有记忆仍会保留。"}
                    </Text>
                  </View>
                  <Toggle accessibilityLabel="自动记忆" value={enabled} disabled={blocked} onValueChange={(next) => void toggle(next)} />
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
        renderItem={({ item }) => (
          <View style={styles.memoryRow}>
            <View style={styles.flex}>
              <Text selectable style={[typeScale.body, { color: theme.text }]}>{item.content}</Text>
              <Text style={[styles.memoryMeta, { color: theme.textSecondary }]}>{formatRelativeTime(item.createdAt)}</Text>
            </View>
            <PressableScale
              accessibilityLabel={`删除记忆：${item.content}`}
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
            <EmptyState icon={Brain} title="还没有记忆" subtitle={enabled ? "记下的偏好会出现在这里。" : "开启自动记忆后，新偏好会出现在这里。"} />
          )
        }
      />
      <Sheet visible={confirming} dismissible={!busy} onClose={dismiss} title={clearAll ? "清空全部记忆？" : "删除这条记忆？"}>
        <ScrollView contentContainerStyle={styles.sheet}>
          {target?.kind === "one" ? <Text style={[typeScale.body, { color: theme.text }]}>{target.memory.content}</Text> : null}
          <Text style={[typeScale.callout, { color: theme.textSecondary }]}>
            {clearAll ? "所有已保存的记忆都将永久删除，" : "这条记忆将永久删除，"}对话历史不受影响。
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
        </ScrollView>
      </Sheet>
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: spacing.l, paddingTop: spacing.m },
  headerBlock: { gap: spacing.m },
  switchRow: { flexDirection: "row", alignItems: "center", gap: spacing.l },
  switchLabel: { ...typeScale.body, fontWeight: "600" },
  hint: { ...typeScale.footnote, marginTop: spacing.xs },
  listHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginTop: spacing.s },
  listTitle: { ...typeScale.footnote, fontWeight: "500" },
  memoryRow: { flexDirection: "row", alignItems: "flex-start", gap: spacing.m, paddingVertical: spacing.m },
  memoryMeta: { ...typeScale.caption, fontWeight: "400", marginTop: spacing.xs },
  clear: { minHeight: 44, justifyContent: "center", paddingHorizontal: spacing.xs },
  removeButton: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  loading: { paddingVertical: spacing.xl },
  sheet: { paddingHorizontal: spacing.l, paddingBottom: spacing.l, gap: spacing.m },
  actions: { flexDirection: "row", gap: spacing.s }
});
