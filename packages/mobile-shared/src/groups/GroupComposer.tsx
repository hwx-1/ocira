import { useEffect, useRef, useState, type ComponentRef } from "react";
import { ActivityIndicator, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { BotAvatar } from "../components/BotAvatar";
import { Send, Talk } from "../components/OciraIcons";
import { AtSign, Zap } from "lucide-react-native";
import * as Haptics from "expo-haptics";
import { insertGroupMention } from "@/groups/group-chat";
import { useTheme } from "@/theme/ThemeProvider";
import { spacing, typeScale } from "@/theme/tokens";
import type { MobileBotInfo } from "@/lib/types";
import { Appear, PressableScale } from "../components/ui";

export function GroupComposer({ draft, onChange, mode, switchMode, sending, online, members, onSend }: {
  draft: string;
  onChange: (text: string) => void;
  mode: "task" | "chat";
  switchMode: () => void;
  sending: boolean;
  online: boolean;
  members: MobileBotInfo[];
  onSend: () => void;
}) {
  const { theme } = useTheme();
  const field = useRef<ComponentRef<typeof TextInput>>(null);
  const [picking, setPicking] = useState(false);
  const [focused, setFocused] = useState(false);
  const disabled = !online || sending;
  const task = mode === "task";
  const selection = useRef({ start: draft.length, end: draft.length });
  // Native TextInput and ArkWeb both support a selection prop. Release it
  // immediately after insertion so later taps and IME edits move freely.
  const [inserted, setInserted] = useState<{ start: number; end: number }>();
  useEffect(() => {
    if (!inserted) return;
    field.current?.focus();
    setInserted(undefined);
  }, [inserted]);
  const mention = (name: string) => {
    const { start, end } = selection.current;
    const { text, caret } = insertGroupMention(draft, name, start, end);
    if (text.length > 4000) return;
    onChange(text);
    setPicking(false);
    selection.current = { start: caret, end: caret };
    setInserted(selection.current);
  };
  return <View style={styles.wrap}>
    {picking && <Appear offset={14} style={[styles.choices, { backgroundColor: theme.bgElevated, borderColor: theme.border }]}>
      <ScrollView horizontal keyboardShouldPersistTaps="handled" showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.people}>
        {[{ id: "__all__", name: "all" }, ...members].map(bot =>
          <PressableScale key={bot.id} onPress={() => mention(bot.name)}
            disabled={disabled || insertGroupMention(draft, bot.name, selection.current.start, selection.current.end).text.length > 4000}
            style={[styles.person, { backgroundColor: theme.accentSoft }]}>
            {"avatar" in bot && <BotAvatar avatar={bot.avatar} size={20} />}
            <Text style={{ color: theme.accent }}>@{bot.id === "__all__" ? "所有人" : bot.name}</Text>
          </PressableScale>)}
      </ScrollView>
    </Appear>}
    <View style={[styles.row, { backgroundColor: theme.bgElevated, borderColor: focused ? theme.accent : theme.borderStrong }]}>
      <PressableScale accessibilityLabel="提及成员" accessibilityState={{ expanded: picking }}
        disabled={disabled || !members.length} onPress={() => setPicking(!picking)} style={styles.icon}>
        <AtSign size={19} color={picking ? theme.accent : theme.textSecondary} />
      </PressableScale>
      <TextInput ref={field} selection={inserted} accessibilityLabel="群消息" placeholder={task ? "描述任务…" : "发消息…"}
        onSelectionChange={event => { selection.current = event.nativeEvent.selection; }}
        value={draft} editable={!disabled} onChangeText={onChange} maxLength={4000} multiline
        onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
        placeholderTextColor={theme.textTertiary} style={[styles.field, { color: theme.text }]} />
      <PressableScale accessibilityLabel={task ? "切换为讨论" : "切换为立即开工"} disabled={disabled}
        onPress={() => { void Haptics.selectionAsync().catch(() => undefined); switchMode(); }}
        style={[styles.mode, { backgroundColor: task ? theme.amberBg : theme.accentSoft }]}>
        <Appear key={mode} offset={4} style={styles.modeCopy}>
        {task ? <Zap size={14} color={theme.amber} /> : <Talk size={16} color={theme.accent} />}
        <Text style={[styles.label, { color: task ? theme.amber : theme.accent }]}>{task ? "开工" : "讨论"}</Text>
        </Appear>
      </PressableScale>
      <PressableScale accessibilityLabel={task ? "派发任务" : "发送消息"} disabled={disabled || !draft.trim()}
        onPress={() => { setPicking(false); onSend(); }}
        style={[styles.icon, styles.send, { backgroundColor: theme.accent, opacity: disabled || !draft.trim() ? 0.5 : 1 }]}>
        {sending ? <ActivityIndicator size="small" color={theme.accentContrast} /> : <Send size={21} color={theme.accentContrast} />}
      </PressableScale>
    </View>
  </View>;
}

const styles = StyleSheet.create({
  wrap: { marginHorizontal: spacing.m, marginVertical: spacing.s },
  row: { flexDirection: "row", gap: 5, alignItems: "center", borderWidth: 1, borderRadius: 25, padding: 7 },
  field: { ...typeScale.body, flex: 1, minHeight: 42, maxHeight: 122, paddingVertical: 10, textAlignVertical: "center" },
  icon: { width: 40, height: 44, alignItems: "center", justifyContent: "center" },
  send: { width: 44, borderRadius: 22 },
  mode: { minHeight: 42, paddingHorizontal: 9, borderRadius: 21, flexDirection: "row", alignItems: "center", gap: 4 },
  label: { ...typeScale.footnote, fontWeight: "600" },
  choices: { padding: 7, marginBottom: 7, borderWidth: 1, borderRadius: 18 },
  modeCopy: { flexDirection: "row", alignItems: "center", gap: 4 },
  people: { gap: 8 },
  person: { minHeight: 42, flexDirection: "row", alignItems: "center", gap: 5, justifyContent: "center", paddingHorizontal: 12, borderRadius: 11 }
});
