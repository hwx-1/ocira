import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { ArrowUpToLine, Pencil, Trash2 } from "lucide-react-native";
import type { QueuedFollowUp } from "../lib/types";
import { formatRelativeTime } from "../lib/format";
import { useTheme } from "../theme/ThemeProvider";
import { radius, spacing, typeScale } from "../theme/tokens";
import { Button, Field, IconButton } from "./ui";

export function FollowUpQueue({
  items,
  busy,
  disabled = false,
  onUpdate,
  onDelete,
  onPrioritize
}: {
  items: QueuedFollowUp[];
  busy?: boolean;
  /** 离线时保留队列内容，但禁止编辑、删除、置顶等写操作。 */
  disabled?: boolean;
  onUpdate: (id: number, prompt: string) => Promise<void>;
  onDelete: (id: number) => Promise<void>;
  onPrioritize: (id: number) => Promise<void>;
}) {
  const { theme } = useTheme();
  const [editingId, setEditingId] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  if (items.length === 0) return null;

  return (
    <View style={styles.container}>
      {items.map((item, index) => (
        <View key={item.id} style={[styles.row, { borderColor: theme.border, backgroundColor: theme.bg }]}>
          <Text style={[styles.position, { color: theme.textTertiary }]}>{index + 1}</Text>
          <View style={styles.flex}>
            {editingId === item.id ? (
              <Field value={draft} onChangeText={setDraft} multiline maxLength={4000} autoFocus />
            ) : (
              <Text style={[styles.prompt, { color: theme.text }]}>{item.prompt}</Text>
            )}
            <Text style={[styles.meta, { color: theme.textTertiary }]}>
              {formatRelativeTime(item.createdAt)}{item.attachmentIds.length > 0 ? ` · ${item.attachmentIds.length} 张图片` : ""}
            </Text>
            {editingId === item.id ? (
              <View style={styles.editActions}>
                <Button label="取消" size="sm" variant="ghost" onPress={() => setEditingId(null)} />
                <Button
                  label="保存"
                  size="sm"
                  disabled={!draft.trim() || busy || disabled}
                  onPress={async () => {
                    await onUpdate(item.id, draft.trim());
                    setEditingId(null);
                  }}
                />
              </View>
            ) : null}
          </View>
          {editingId !== item.id ? (
            <View style={styles.actions}>
              <IconButton
                icon={ArrowUpToLine}
                label="移到队首"
                size={15}
                disabled={busy || disabled || index === 0}
                onPress={() => void onPrioritize(item.id)}
              />
              <IconButton
                icon={Pencil}
                label="编辑追问"
                size={15}
                disabled={busy || disabled}
                onPress={() => {
                  setEditingId(item.id);
                  setDraft(item.prompt);
                }}
              />
              <IconButton icon={Trash2} label="删除追问" size={15} tone="red" disabled={busy || disabled} onPress={() => void onDelete(item.id)} />
            </View>
          ) : null}
        </View>
      ))}
      <Text style={[styles.hint, { color: theme.textTertiary }]}>置顶只调整后续执行顺序，不会打断当前正在运行的步骤。</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { gap: spacing.s },
  row: { flexDirection: "row", gap: spacing.s, borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.m, padding: spacing.m },
  position: { ...typeScale.caption, fontWeight: "700", width: 18 },
  flex: { flex: 1, gap: 4 },
  prompt: { ...typeScale.footnote, lineHeight: 19 },
  meta: { ...typeScale.caption, fontWeight: "400" },
  actions: { flexDirection: "row", alignItems: "flex-start" },
  editActions: { flexDirection: "row", justifyContent: "flex-end", gap: spacing.s },
  hint: { ...typeScale.caption, fontWeight: "400", lineHeight: 17 }
});
