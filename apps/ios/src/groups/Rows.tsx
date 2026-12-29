import { StyleSheet, Text, TextInput, View } from "react-native";
import { Check, ChevronRight, Search, UsersRound } from "lucide-react-native";
import { BotAvatar } from "@/components/BotAvatar";
import { PressableScale } from "@/components/ui";
import type { MobileBotInfo } from "@/lib/types";
import { useTheme } from "@/theme/ThemeProvider";

export const layout = StyleSheet.create({
  fill: { flex: 1, minHeight: 0 },
  row: { flexDirection: "row", alignItems: "center", gap: 10 },
  icon: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  content: { paddingHorizontal: 20, paddingBottom: 18 },
  label: { fontWeight: "600", fontSize: 14, lineHeight: 21 },
  title: { fontWeight: "600", fontSize: 17, lineHeight: 24 },
  text: { fontSize: 16, lineHeight: 24 },
  caption: { fontSize: 13, lineHeight: 19 },
  footer: { paddingHorizontal: 20, paddingVertical: 12 }
});

export function SearchField({ query, change, placeholder }: {
  query: string; change: (text: string) => void; placeholder: string;
}) {
  const { theme } = useTheme();
  return <View style={[layout.row, { height: 44, backgroundColor: theme.bgSubtle, borderRadius: 14, paddingHorizontal: 14 }]}>
    <Search size={18} color={theme.textTertiary} />
    <TextInput accessibilityLabel={placeholder} placeholder={placeholder} returnKeyType="search" clearButtonMode="while-editing"
      value={query} onChangeText={change} placeholderTextColor={theme.textTertiary} autoCapitalize="none" autoCorrect={false}
      selectionColor={theme.text} style={{ flex: 1, color: theme.text, height: 44, fontSize: 15 }} />
  </View>;
}

export function Caption({ title, action, onPress }: { title: string; action?: string; onPress?: () => void }) {
  const { theme } = useTheme();
  return <View style={[layout.row, { minHeight: 44, marginTop: 8 }]}>
    <Text style={[layout.label, layout.fill, { color: theme.textSecondary }]}>{title}</Text>
    {action && <PressableScale onPress={onPress} style={{ justifyContent: "center", minHeight: 44 }}>
      <Text style={[layout.label, { color: theme.text }]}>{action}</Text></PressableScale>}
  </View>;
}

export function Faces({ ids, bots, unread }: { ids: string[]; bots: Record<string, MobileBotInfo>; unread?: boolean }) {
  const { theme } = useTheme();
  return <View style={{ width: 53, height: 50, justifyContent: "center" }}>
    {ids.length ? <BotAvatar avatar={bots[ids[0]]?.avatar} size={ids.length === 1 ? 46 : 39} style={{ borderRadius: 24 }} />
      : <UsersRound size={28} color={theme.text} />}
    {ids.length > 1 && <BotAvatar avatar={bots[ids[1]]?.avatar} size={34}
      style={{ borderRadius: 18, position: "absolute", left: 16, bottom: -1, borderWidth: 2, borderColor: theme.bg }} />}
    {unread && <View accessibilityLabel="有新消息" style={{ position: "absolute", top: 4, right: 2, width: 8, height: 8, borderRadius: 4, backgroundColor: theme.text }} />}
  </View>;
}

export function MemberRow({ bot, name, info, onPress, selected, disabled }: {
  bot?: MobileBotInfo; name?: string; info?: string; onPress?: () => void; selected?: boolean; disabled?: boolean;
}) {
  const { theme } = useTheme();
  return <PressableScale disabled={!onPress || disabled} accessibilityState={{ selected, disabled }}
    onPress={onPress} style={[layout.row, { gap: 14, minHeight: 64 }]}>
    <BotAvatar avatar={bot?.avatar} size={38} />
    <View style={[layout.fill, layout.row, { borderBottomColor: theme.border, borderBottomWidth: StyleSheet.hairlineWidth, minHeight: 64 }]}>
      <Text numberOfLines={1} style={[layout.fill, layout.title, { color: disabled ? theme.textTertiary : theme.text }]}>{name || bot?.name || "成员"}</Text>
      {info && <Text style={[layout.caption, { color: theme.textSecondary }]}>{info}</Text>}
      {selected ? <Check size={20} color={theme.text} /> : selected == null && onPress && !disabled ? <ChevronRight size={17} color={theme.textTertiary} /> : null}
    </View>
  </PressableScale>;
}
