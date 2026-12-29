import { useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { ArrowUpToLine, ListOrdered, Pencil, Trash2 } from "lucide-react-native";
import { ListRow } from "@/components/ChatChrome";
import { Button, Field, IconButton, PressableScale, Sheet } from "@/components/ui";
import { formatRelativeTime } from "@/lib/format";
import type { QueuedFollowUp } from "@/lib/types";
import { useTheme } from "@/theme/ThemeProvider";
import type { FollowUpQueue as SharedQueue } from "@shared/src/tasks/FollowUpQueue";

export function FollowUpQueue({ items, busy, onUpdate, onDelete, onPrioritize }: Parameters<typeof SharedQueue>[0]) {
  const { theme } = useTheme();
  const [view, setView] = useState<"list" | "edit" | "delete">();
  const [id, setId] = useState<number>();
  const [draft, setDraft] = useState("");
  const item = items.find(row => row.id === id);
  const back = () => setView("list");
  const pick = (row: QueuedFollowUp, edit: boolean) => {
    setId(row.id);
    setDraft(row.prompt);
    setView(edit ? "edit" : "delete");
  };
  if (!items.length) return null;
  return <>
    <ListRow icon={ListOrdered} title={items[0].prompt} subtitle="查看和调整执行顺序" onPress={back} chevron />
    <Sheet art="edit" visible={!!view} onClose={() => setView(undefined)} centered={view === "delete"}
      title={view === "edit" ? "修改追问" : view === "delete" ? "删除这条追问？" : "排队中的追问"}
      onBack={view !== "list" ? back : undefined} dismissible={!busy}>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: 16, gap: 10 }}>
        {view === "list" ? items.map((row, index) => <View key={row.id}
          style={{ minHeight: 65, flexDirection: "row", alignItems: "center", borderBottomColor: theme.border, borderBottomWidth: .5 }}>
          <PressableScale disabled={busy} containerStyle={{ flex: 1 }} onPress={() => pick(row, true)} style={{ paddingVertical: 12, gap: 6 }}>
            <Text style={{ color: theme.text, fontSize: 16, lineHeight: 23 }} numberOfLines={3}>{row.prompt}</Text>
            <Text style={{ color: theme.textSecondary, fontSize: 13 }}>{formatRelativeTime(row.createdAt)}{row.attachmentIds.length > 0 ? " · " + row.attachmentIds.length + " 张图片" : ""}</Text>
          </PressableScale>
          {index > 0 && <IconButton icon={ArrowUpToLine} label="移到队首" disabled={busy} onPress={() => void onPrioritize(row.id)} />}
          <IconButton icon={Pencil} label="编辑追问" disabled={busy} onPress={() => pick(row, true)} />
          <IconButton icon={Trash2} label="删除追问" disabled={busy} onPress={() => pick(row, false)} />
        </View>) : !item ? <Button label="队列已更新，返回查看" variant="ghost" onPress={back} /> : view === "edit" ? <>
          <Field accessibilityLabel="编辑待执行追问" value={draft} onChangeText={setDraft} multiline maxLength={4000} autoFocus style={{ maxHeight: 150 }} />
          <Button label="保存" disabled={!draft.trim() || busy} onPress={async () => { await onUpdate(item.id, draft.trim()); back(); }} />
        </> : <>
          <Text style={{ color: theme.textSecondary, fontSize: 16, lineHeight: 24 }}>移出队列后，这条追问不会再执行。</Text>
          <Button label="删除追问" variant="danger" disabled={busy} onPress={async () => { await onDelete(item.id); back(); }} />
          <Button label="取消" variant="ghost" disabled={busy} onPress={back} />
        </>}
      </ScrollView>
    </Sheet>
  </>;
}
