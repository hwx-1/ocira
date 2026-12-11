import { useCallback, useEffect, useState } from "react";
import { Alert, FlatList, StyleSheet, Switch, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { Brain, RefreshCw, Trash2 } from "lucide-react-native";
import { CircleButton, TopBar } from "@/components/ChatChrome";
import {
  Appear,
  Banner,
  Button,
  Card,
  EmptyState,
  IconTile,
  PressableScale,
  Screen,
  SectionTitle
} from "@/components/ui";
import { formatRelativeTime } from "@/lib/format";
import type { ChatMemoryItem } from "@/lib/types";
import { useSession } from "@/state/session";
import { useTheme } from "@/theme/ThemeProvider";
import { pressScale, radius, spacing, typeScale } from "@/theme/tokens";

/** 记忆管理：全局开关 + 条目列表（可单条删除 / 全部清空） */
export default function MemoriesScreen() {
  const router = useRouter();
  const { theme } = useTheme();
  const { api } = useSession();

  const [memories, setMemories] = useState<ChatMemoryItem[]>([]);
  const [enabled, setEnabled] = useState(true);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const result = await api.fetchMemories();
      setMemories(result.memories);
      setEnabled(result.memoryEnabled);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  const toggle = async (next: boolean) => {
    setBusy(true);
    setEnabled(next);
    try {
      setEnabled(await api.setMemoryEnabled(next));
    } catch (err) {
      setEnabled(!next);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const removeOne = (memory: ChatMemoryItem) => {
    Alert.alert("删除记忆", `「${memory.content}」将不再注入对话。`, [
      { text: "取消", style: "cancel" },
      {
        text: "删除",
        style: "destructive",
        onPress: () => {
          void api
            .deleteMemory(memory.id)
            .then(() => setMemories((prev) => prev.filter((item) => item.id !== memory.id)))
            .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
        }
      }
    ]);
  };

  const clearAll = () => {
    Alert.alert("清空全部记忆", "清空后模型将不再记得你的偏好，对话历史不受影响。", [
      { text: "取消", style: "cancel" },
      {
        text: "清空",
        style: "destructive",
        onPress: () => {
          void api
            .clearMemories()
            .then(() => setMemories([]))
            .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
        }
      }
    ]);
  };

  return (
    <Screen>
      <TopBar
        title="记忆管理"
        onBack={() => router.back()}
        right={<CircleButton icon={RefreshCw} label="刷新" onPress={() => void load()} />}
      />

      <FlatList
        data={memories}
        keyExtractor={(item) => item.id}
        contentContainerStyle={styles.content}
        ListHeaderComponent={
          <View style={styles.headerBlock}>
            {error ? <Banner text={error} tone="red" onDismiss={() => setError(null)} /> : null}
            <Appear>
              <Card>
                <SectionTitle icon={Brain}>自动记忆</SectionTitle>
                <View style={styles.switchRow}>
                  <Text style={[styles.switchLabel, { color: theme.text }]}>注入与提炼</Text>
                  <Switch
                    value={enabled}
                    onValueChange={(next) => void toggle(next)}
                    disabled={busy}
                    trackColor={{ true: theme.accent, false: theme.border }}
                  />
                </View>
                <Text style={[styles.hint, { color: theme.textTertiary }]}>
                  开启后，每 6 轮对话会由云端后台提炼一次偏好（使用最便宜的模型，不消耗你的额度），并在新对话中作为上下文注入。关闭后既不注入也不提炼。
                </Text>
              </Card>
            </Appear>
            <View style={styles.listHeader}>
              <Text style={[styles.listTitle, { color: theme.textSecondary }]}>
                已记住 {memories.length} 条
              </Text>
              {memories.length > 0 ? (
                <Button label="清空" size="sm" variant="ghost" onPress={clearAll} />
              ) : null}
            </View>
          </View>
        }
        renderItem={({ item }) => (
          <Appear offset={6}>
            <View style={[styles.memoryRow, { backgroundColor: theme.bg, borderColor: theme.border }]}>
              <IconTile icon={Brain} size={32} />
              <View style={styles.flex}>
                <Text style={[styles.memoryText, { color: theme.text }]}>{item.content}</Text>
                <Text style={[styles.memoryMeta, { color: theme.textTertiary }]}>
                  {formatRelativeTime(item.createdAt)}
                </Text>
              </View>
              <PressableScale
                accessibilityLabel="删除记忆"
                onPress={() => removeOne(item)}
                scaleTo={pressScale.strong}
                style={styles.removeButton}
              >
                <Trash2 size={16} color={theme.textTertiary} strokeWidth={2} />
              </PressableScale>
            </View>
          </Appear>
        )}
        ListEmptyComponent={
          loading ? (
            <View />
          ) : (
            <EmptyState
              icon={Brain}
              title="还没有记忆"
              subtitle="继续对话，模型会自动记住你的长期偏好；也可以随时在这里删除。"
            />
          )
        }
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: spacing.l, paddingVertical: spacing.m, gap: spacing.s },
  headerBlock: { gap: spacing.m, marginBottom: spacing.s },
  switchRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: spacing.m },
  switchLabel: { ...typeScale.callout, fontWeight: "600" },
  hint: { ...typeScale.caption, fontWeight: "400", lineHeight: 17 },
  listHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  listTitle: { ...typeScale.footnote, fontWeight: "600" },
  memoryRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.m,
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.m
  },
  memoryText: { ...typeScale.body, lineHeight: 20 },
  memoryMeta: { ...typeScale.caption, fontWeight: "400", marginTop: 2 },
  removeButton: { width: 32, height: 32, alignItems: "center", justifyContent: "center" }
});
