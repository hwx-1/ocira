import { ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { ChevronRight, History, MessageCircle } from "lucide-react-native";
import { Appear, PressableScale } from "@/components/ui";
import { formatRelativeTime } from "@/lib/format";
import { useTheme } from "@/theme/ThemeProvider";
import { typeScale } from "@/theme/tokens";
import { Flight, Sky } from "../components/Sky";
import type { ChatStartProps } from "@shared/src/chat/ChatStart";

export function ChatStart({ greeting, starters, onStart, recent, onResume, onHistory, editing, children }: ChatStartProps) {
  const { width, height, fontScale } = useWindowDimensions();
  const { theme } = useTheme();
  const compact = width < 360 || height < 740;
  const narrow = width / fontScale < 345;
  const stacked = width / fontScale < 300;
  const size = compact || narrow ? 98 : 136;
  return <ScrollView keyboardDismissMode="interactive" keyboardShouldPersistTaps="handled"
    contentContainerStyle={[styles.body, { gap: compact ? 11 : 15 }]} showsVerticalScrollIndicator={false}>
    {!editing && <View style={[styles.hero, { minHeight: compact ? 134 : 162 }]}>
      <Sky />
      {!stacked && <View style={styles.plane}><Flight size={size} /></View>}
      <View style={{ paddingRight: stacked ? 14 : size - 10, gap: 5 }}>
        <Text numberOfLines={1} style={[styles.greeting, { color: theme.textSecondary }]}>{greeting}</Text>
        <Text accessibilityRole="header" style={[styles.question, { color: theme.text, fontSize: narrow ? 24 : 27 }]}>
          今天想{"\n"}完成什么？
        </Text>
      </View>
    </View>}
    {starters.length > 0 && !editing && <Appear delay={60} style={[styles.shortcuts, stacked && styles.vertical]}>
      {starters.map(({ label, icon: Icon, draft, tone }) =>
        <PressableScale key={label} accessibilityLabel={label} accessibilityHint="填入草稿，编辑后再发送"
          onPress={() => onStart(draft)} containerStyle={!stacked && styles.flex}
          style={pressed => [styles.action, stacked && styles.wide, { backgroundColor: pressed ? theme.bgHover : theme.bgElevated }]}>
          <View style={[styles.stamp, { backgroundColor: tone === "amber" ? theme.amberBg : tone === "green" ? theme.greenBg : theme.accentSoft }]}>
            <Icon size={20} color={theme[tone]} strokeWidth={2} />
          </View>
          <Text style={[styles.label, { color: theme.text }]}>{label}</Text>
        </PressableScale>)}
    </Appear>}
    <Appear delay={100} style={[styles.device, { backgroundColor: theme.bgElevated }]}>{children}</Appear>
    {!editing && recent.length > 0 && <Appear delay={145}>
      <View style={styles.recent}>
        <Text accessibilityRole="header" style={[typeScale.headline, { color: theme.text }]}>最近对话</Text>
        <PressableScale accessibilityLabel="查看全部对话" onPress={onHistory} style={styles.all}>
          <Text style={[typeScale.callout, { color: theme.accent }]}>全部</Text>
          <ChevronRight color={theme.accent} size={15} />
        </PressableScale>
      </View>
      {recent.map((chat, index) => {
        const Icon = index ? History : MessageCircle;
        return <PressableScale key={chat.id} onPress={() => onResume(chat.id)}
          accessibilityLabel={"继续对话，" + (chat.title || chat.preview || "未命名对话")}
          style={pressed => [styles.thread, { borderTopColor: theme.border, borderTopWidth: index ? StyleSheet.hairlineWidth : 0,
            opacity: pressed ? .55 : 1 }]}>
          <Icon color={theme.textSecondary} size={17} />
          <Text numberOfLines={1} style={[styles.flex, styles.threadTitle, { color: theme.text }]}>{chat.title || chat.preview || "未命名对话"}</Text>
          <Text style={[typeScale.caption, { color: theme.textTertiary }]}>{formatRelativeTime(chat.updatedAt)}</Text>
        </PressableScale>;
      })}
    </Appear>}
  </ScrollView>;
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  body: { width: "100%", maxWidth: 620, alignSelf: "center", paddingHorizontal: 16, paddingBottom: 14, paddingTop: 6 },
  hero: { overflow: "hidden", borderRadius: 30, borderCurve: "continuous", paddingLeft: 20, paddingTop: 20, paddingBottom: 33, justifyContent: "center" },
  plane: { position: "absolute", right: 12, top: 9 },
  greeting: { fontSize: 15, lineHeight: 21, fontWeight: "500" },
  question: { fontWeight: "800", letterSpacing: -.8 },
  shortcuts: { flexDirection: "row", gap: 9 },
  vertical: { flexDirection: "column" },
  action: { alignItems: "center", gap: 6, paddingVertical: 11, borderRadius: 20, borderCurve: "continuous" },
  wide: { flexDirection: "row", paddingHorizontal: 14 },
  stamp: { height: 32, width: 32, alignItems: "center", justifyContent: "center", borderRadius: 11 },
  label: { ...typeScale.callout, fontWeight: "600" },
  device: { paddingHorizontal: 12, borderRadius: 22, borderCurve: "continuous" },
  recent: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingLeft: 4 },
  all: { minHeight: 44, minWidth: 52, flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 2 },
  thread: { minHeight: 45, flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 5 },
  threadTitle: { fontWeight: "500", fontSize: 15, lineHeight: 22 }
});
