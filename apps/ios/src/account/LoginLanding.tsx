import { type ReactNode, useState } from "react";
import { ScrollView, StyleSheet, Text, TextInput, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { DeskScene, Wordmark } from "@/components/OciraArt";
import { Appear } from "@/components/ui";
import { useTheme } from "@/theme/ThemeProvider";
import { Sky } from "../components/Sky";
import type { CodeProps } from "@shared/src/account/LoginLanding";

export function LoginLanding({ children, footer }: { children: ReactNode; footer: ReactNode }) {
  const { theme } = useTheme();
  const { width, height, fontScale } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const usable = height - insets.top - insets.bottom;
  const short = usable < 655 || fontScale > 1.25;
  const artwork = Math.min(width - 30, short ? 188 : 375, usable * .46);
  return <>
    <View pointerEvents="none" style={{ position: "absolute", left: 0, right: 0, top: -insets.top, height: height * .57 }}>
      <Sky horizon={false} />
    </View>
    <ScrollView contentContainerStyle={[styles.page, { paddingTop: short ? 4 : 14, paddingBottom: Math.max(5, insets.bottom) }]}
      showsVerticalScrollIndicator={false} contentInsetAdjustmentBehavior="never">
      <Wordmark width={short ? 82 : 100} />
      <View style={[styles.main, { gap: short ? 12 : 23 }]}>
        <View style={styles.art}>
          <DeskScene width={artwork} animate />
          <Appear offset={9} style={styles.copy}>
            <Text accessibilityRole="header" style={[styles.title, { color: theme.text, fontSize: short ? 26 : 32 }]}>
              把电脑装进口袋
            </Text>
            <Text style={[styles.detail, { color: theme.textSecondary }]}>继续对话、派发任务、随时查看进度</Text>
          </Appear>
        </View>
        <Appear offset={15} delay={95}>{children}</Appear>
      </View>
      {footer}
    </ScrollView>
  </>;
}

/** One native input owns focus, paste and QuickType. The six cells draw its value. */
export function VerificationCode({ label, code, onChange, busy, error, onSubmit }: CodeProps) {
  const { theme } = useTheme();
  const [focused, setFocused] = useState(false);
  return <View style={{ gap: 6 }}>
    <View>
      <View pointerEvents="none" accessibilityElementsHidden style={styles.digits}>
        {Array.from({ length: 6 }, (_, i) => {
          const current = focused && code.length === i;
          return <View key={i} style={[styles.cell, {
            backgroundColor: code[i] ? theme.accentSoft : theme.bgSubtle,
            borderColor: error ? theme.red : current ? theme.accent : "transparent"
          }]}>
            {code[i] ? <Appear key={code[i]} offset={4}>
              <Text maxFontSizeMultiplier={1.45} style={[styles.number, { color: theme.text }]}>{code[i]}</Text>
            </Appear> : current ? <View style={[styles.caret, { backgroundColor: theme.accent }]} /> : null}
          </View>;
        })}
      </View>
      <TextInput accessibilityLabel={label} textContentType="oneTimeCode" autoComplete="one-time-code"
        keyboardType="number-pad" returnKeyType="go" autoFocus caretHidden autoCorrect={false}
        selection={{ start: code.length, end: code.length }}
        style={[StyleSheet.absoluteFill, { color: "transparent", fontSize: 20 }]}
        onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
        editable={!busy} value={code} onChangeText={onChange} onSubmitEditing={onSubmit} />
    </View>
    {error && <Text accessibilityRole="alert" style={{ color: theme.red }}>{error}</Text>}
  </View>;
}

const styles = StyleSheet.create({
  page: { flexGrow: 1, alignItems: "center", paddingHorizontal: 22 },
  main: { flexGrow: 1, width: "100%", maxWidth: 415, justifyContent: "space-evenly", paddingVertical: 6 },
  art: { alignItems: "center", gap: 7 },
  copy: { gap: 8, alignItems: "center" },
  title: { textAlign: "center", fontWeight: "800", letterSpacing: -.9 },
  detail: { textAlign: "center", fontSize: 15, lineHeight: 22 },
  digits: { flexDirection: "row", gap: 7 },
  cell: { flex: 1, minHeight: 56, alignItems: "center", justifyContent: "center", borderRadius: 14, borderCurve: "continuous", borderWidth: 1.6 },
  number: { fontSize: 25, fontWeight: "600", fontVariant: ["tabular-nums"] },
  caret: { width: 2, height: 24, borderRadius: 1 }
});
