import type { ReactNode } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import type { CloudConversationSummary } from "@/lib/types";
import { useTheme } from "@/theme/ThemeProvider";
import { radius, spacing, typeScale } from "@/theme/tokens";
import { Orbit } from "@/components/OciraArt";
import { PressableScale, type IconComponent } from "@/components/ui";

export type ChatStartProps = {
  greeting: string;
  starters: ReadonlyArray<{ label: string; draft: string; icon: IconComponent; tone: "amber" | "green" | "accent" }>;
  recent: CloudConversationSummary[];
  onStart: (draft: string) => void;
  onResume: (id: string) => void;
  onHistory: () => void;
  editing: boolean;
  children: ReactNode;
};

export function ChatStart({ greeting, starters, onStart, children }: ChatStartProps) {
  const { theme } = useTheme();
  return (
    <ScrollView
      contentContainerStyle={styles.homeContent}
      keyboardShouldPersistTaps="handled"
      showsVerticalScrollIndicator={false}
    >
      <View style={styles.greeting}>
        <Orbit size={74} />
        <Text style={[styles.greetingSub, { color: theme.textSecondary }]} numberOfLines={1}>
          {greeting}
        </Text>
        <Text style={[styles.greetingTitle, { color: theme.text }]} accessibilityRole="header">
          今天想完成什么？
        </Text>
      </View>
      {starters.length > 0 ? (
        <View style={styles.starters}>
          {starters.map(({ label, draft, icon: Icon, tone }) => (
            <PressableScale key={label} accessibilityLabel={label} accessibilityHint="填入草稿，编辑后再发送"
              onPress={() => onStart(draft)}
              style={pressed => [styles.starter, { borderColor: theme.border, backgroundColor: pressed ? theme.bgHover : theme.bgElevated }]}>
              <Icon size={19} color={theme[tone]} strokeWidth={1.9} />
              <Text style={[styles.starterLabel, { color: theme.text }]}>{label}</Text>
            </PressableScale>
          ))}
        </View>
      ) : null}
      <View style={[styles.quickActionsCard, { backgroundColor: theme.bgSubtle }]}>
        {children}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  homeContent: {
    width: "100%", maxWidth: 620, alignSelf: "center", flexGrow: 1,
    justifyContent: "center", paddingHorizontal: spacing.l, paddingVertical: spacing.xl, gap: 26
  },
  greeting: { gap: 5, alignItems: "center" },
  greetingTitle: { ...typeScale.largeTitle, textAlign: "center", letterSpacing: -0.6 },
  greetingSub: { ...typeScale.body, marginTop: spacing.s },
  starters: { flexDirection: "row", justifyContent: "center", flexWrap: "wrap", gap: 6 },
  starter: {
    minHeight: 44, flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 7,
    borderRadius: radius.pill, borderWidth: 1
  },
  starterLabel: { ...typeScale.caption, fontWeight: "500" },
  quickActionsCard: { borderRadius: radius.l, paddingHorizontal: spacing.m },
});
