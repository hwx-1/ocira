import { ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { ArrowUpLeft, ChevronRight } from "lucide-react-native";
import { PressableScale } from "@/components/ui";
import { formatRelativeTime } from "@/lib/format";
import { useTheme } from "@/theme/ThemeProvider";
import { typeScale } from "@/theme/tokens";
import type { ChatStartProps } from "@shared/src/chat/ChatStart";
import { Flight } from "../components/Flight";

const maxWidth = 620;
const inset = 22;
const introGap = 16;

export function ChatStart({ greeting, starters, onStart, recent, onResume, onHistory, editing, children }: ChatStartProps) {
  const { height, width, fontScale } = useWindowDimensions();
  const { theme } = useTheme();
  const compact = height < 840 || width / fontScale < 350;
  const titleSize = compact ? 26 : 30;
  const available = Math.min(width, maxWidth) - 2 * inset - introGap;
  // Reserve the full second line for text, even with wider accessibility fonts.
  const planeSize = Math.min(compact ? 116 : 138, available - 5 * titleSize * fontScale);
  const showPlane = planeSize >= 80;
  const twoLines = showPlane && available - planeSize < 9 * titleSize * fontScale;
  return <ScrollView keyboardDismissMode="interactive" keyboardShouldPersistTaps="handled"
    contentContainerStyle={styles.body} showsVerticalScrollIndicator={false}>
    <View style={[styles.intro, { paddingVertical: compact ? 10 : 14 }, editing && styles.hidden]}>
      <View style={styles.introText}>
        <Text numberOfLines={1} style={[typeScale.body, { color: theme.textSecondary }]}>{greeting}</Text>
        <Text accessibilityRole="header" accessibilityLabel="今天想完成什么？"
          style={[styles.title, { color: theme.text, fontSize: titleSize, lineHeight: titleSize + 8 }]}>
          {twoLines ? "今天想\n完成什么？" : "今天想完成什么？"}
        </Text>
      </View>
      {showPlane && <Flight size={planeSize} />}
    </View>
    {!editing && starters.map(({ label, icon: Icon, draft }) =>
      <PressableScale key={label} accessibilityLabel={label} accessibilityHint="填入草稿，编辑后再发送"
        onPress={() => onStart(draft)} style={pressed => [styles.row, { opacity: pressed ? .5 : 1 }]}>
        <Icon size={19} color={theme.textSecondary} strokeWidth={1.75} />
        <Text style={[typeScale.body, { flex: 1, color: theme.text }]}>{label}</Text>
        <ArrowUpLeft size={17} color={theme.textTertiary} />
      </PressableScale>)}
    {!editing && recent.length > 0 && <View style={{ marginTop: compact ? 10 : 14 }}>
      <View style={[styles.row, { borderBottomColor: theme.border, borderBottomWidth: StyleSheet.hairlineWidth }]}>
        <Text accessibilityRole="header" style={[typeScale.callout, { color: theme.textSecondary, flex: 1 }]}>最近对话</Text>
        <PressableScale accessibilityLabel="查看全部对话" onPress={onHistory} style={styles.all}>
          <Text style={[typeScale.footnote, { color: theme.textTertiary }]}>全部</Text>
          <ChevronRight color={theme.textTertiary} size={14} />
        </PressableScale>
      </View>
      {recent.map(chat => <PressableScale key={chat.id} onPress={() => onResume(chat.id)}
        accessibilityLabel={"继续对话，" + (chat.title || chat.preview || "未命名对话")}
        style={pressed => [styles.row, { opacity: pressed ? .55 : 1 }]}>
        <Text numberOfLines={1} style={[typeScale.body, { flex: 1, color: theme.text }]}>{chat.title || chat.preview || "未命名对话"}</Text>
        <Text style={[typeScale.footnote, { color: theme.textTertiary }]}>{formatRelativeTime(chat.updatedAt)}</Text>
      </PressableScale>)}
    </View>}
    <View style={{ marginTop: editing ? 0 : 6 }}>{children}</View>
  </ScrollView>;
}
const styles = StyleSheet.create({
  body: { width: "100%", maxWidth, alignSelf: "center", paddingHorizontal: inset, paddingBottom: 12 },
  intro: { flexDirection: "row", alignItems: "center", gap: introGap },
  introText: { flex: 1, gap: 6 },
  hidden: { display: "none" },
  title: { fontWeight: "700", letterSpacing: -.9 },
  row: { flexDirection: "row", alignItems: "center", minHeight: 47, gap: 13, paddingVertical: 3 },
  all: { flexDirection: "row", alignItems: "center", justifyContent: "flex-end", minWidth: 58, minHeight: 44, gap: 3 }
});
