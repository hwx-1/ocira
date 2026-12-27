import type { ReactNode } from "react";
import { ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { DeskScene, Wordmark } from "@/components/OciraArt";
import { Appear, Field } from "@/components/ui";
import { useTheme } from "@/theme/ThemeProvider";
import { spacing, typeScale } from "@/theme/tokens";

export function LoginLanding({ children, footer }: { children: ReactNode; footer: ReactNode }) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const compact = height - insets.top - insets.bottom < 670;
  const sceneWidth = Math.max(1, Math.min(width - 32, compact ? 186 : 360, height * 0.43));
  return (
    <ScrollView
      contentContainerStyle={[styles.page, { paddingBottom: Math.max(insets.bottom, compact ? 4 : spacing.l) }]}
      showsVerticalScrollIndicator={false}
    >
      <Wordmark width={compact ? 82 : 100} />
      <View style={[styles.main, compact && styles.compact]}>
        <View style={styles.identity}>
          <DeskScene width={sceneWidth} animate />
          <Text accessibilityRole="header" style={[styles.title, { color: theme.text }]}>把电脑装进口袋</Text>
          <Text style={[styles.subtitle, { color: theme.textSecondary }]}>随时继续对话、派发任务、查看进度</Text>
        </View>

        {children}
      </View>

      {footer}
    </ScrollView>
  );
}

export type CodeProps = {
  label: string; code: string; onChange: (value: string) => void;
  busy: boolean; error: string | null; onSubmit: () => void;
};

export function VerificationCode({ label, code, onChange, busy, error, onSubmit }: CodeProps) {
  const { theme } = useTheme();
  return <>
    <Field
      accessibilityLabel={label}
      autoFocus
      textContentType="oneTimeCode"
      autoComplete="one-time-code"
      keyboardType="number-pad"
      returnKeyType="go"
      autoCorrect={false}
      placeholder="••••••"
      value={code}
      editable={!busy}
      onChangeText={onChange}
      onSubmitEditing={onSubmit}
      error={error}
      style={styles.code}
    />
    <View style={styles.digits} pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {Array.from({ length: 6 }, (_, n) => (
        <View key={n} style={[styles.track, { backgroundColor: theme.bgHover }]}>
          {code.length > n && <Appear offset={2}><View style={[styles.digit, { backgroundColor: theme.accent }]} /></Appear>}
        </View>
      ))}
    </View>
  </>;
}

const styles = StyleSheet.create({
  page: { flexGrow: 1, alignItems: "center", paddingHorizontal: spacing.xl, paddingTop: 20 },
  main: { flexGrow: 1, width: "100%", maxWidth: 396, justifyContent: "space-evenly", gap: 30, paddingVertical: 24 },
  compact: { gap: 18, paddingVertical: 12 },
  identity: { alignItems: "center", gap: spacing.s },
  title: { ...typeScale.largeTitle, letterSpacing: -0.5, marginTop: spacing.s, textAlign: "center" },
  subtitle: { fontSize: 15, lineHeight: 22, textAlign: "center" },
  code: { textAlign: "center", letterSpacing: 9, fontSize: 24, fontVariant: ["tabular-nums"], minHeight: 62 },
  digits: { flexDirection: "row", gap: 6, marginTop: -5, paddingHorizontal: 8 },
  track: { flex: 1, height: 4, borderRadius: 2 },
  digit: { height: 4, borderRadius: 2 },
});
