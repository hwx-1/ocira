import { StyleSheet, Text, View } from "react-native";
import { Check } from "lucide-react-native";
import { useTheme } from "@/theme/ThemeProvider";
import { darkTheme, lightTheme, radius, spacing, typeScale, type Theme } from "@/theme/tokens";
import { PressableScale } from "../components/ui";

const options = [
  { value: "light", label: "白色" },
  { value: "dark", label: "黑色" },
  { value: "system", label: "跟随系统" }
] as const;

// Both halves of the system preview use the same layout at the full tile width.
function ChatPreview({ palette }: { palette: Theme }) {
  return (
    <View style={[styles.preview, { backgroundColor: palette.bgElevated }]}>
      <View style={styles.header}>
        <View style={[styles.line, { width: 11, backgroundColor: palette.textSecondary }]} />
        <View style={[styles.dot, { backgroundColor: palette.textSecondary }]} />
      </View>
      <View style={[styles.bubble, { backgroundColor: palette.accent }]} />
      <View style={styles.reply}>
        <View style={[styles.avatar, { backgroundColor: palette.coral }]} />
        <View style={styles.copy}>
          <View style={[styles.line, { width: "94%", backgroundColor: palette.textSecondary }]} />
          <View style={[styles.line, { width: "64%", backgroundColor: palette.textTertiary }]} />
        </View>
      </View>
      <View style={[styles.composer, { backgroundColor: palette.bgHover }]} />
    </View>
  );
}

export function AppearancePicker() {
  const { theme, preference, setPreference } = useTheme();
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel="外观" style={styles.options}>
      {options.map(({ value, label }) => {
        const checked = value === preference;
        return (
          <PressableScale
            key={value}
            accessibilityRole="radio"
            accessibilityState={{ checked }}
            accessibilityLabel={label}
            containerStyle={styles.option}
            style={styles.choice}
            onPress={() => { if (!checked) setPreference(value); }}
          >
            <View style={[styles.frame, { borderColor: checked ? theme.accent : theme.borderStrong }]}>
              <ChatPreview palette={value === "dark" ? darkTheme : lightTheme} />
              {value === "system" ? (
                <View style={styles.half}>
                  <View style={styles.fullWidth}>
                    <ChatPreview palette={darkTheme} />
                  </View>
                </View>
              ) : null}
              {checked ? (
                <View style={[styles.tick, { backgroundColor: theme.accent, borderColor: theme.bg }]}>
                  <Check size={13} strokeWidth={3} color={theme.accentContrast} />
                </View>
              ) : null}
            </View>
            <Text style={[typeScale.callout, {
              color: checked ? theme.accent : theme.textSecondary, fontWeight: checked ? "700" : "500"
            }]}>{label}</Text>
          </PressableScale>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  options: { flexDirection: "row", gap: spacing.m },
  option: { flex: 1, minWidth: 0 },
  choice: { alignItems: "center", gap: spacing.s },
  frame: { width: "100%", borderRadius: radius.m, borderWidth: 2, padding: 2 },
  preview: { borderRadius: radius.s, height: 68, paddingHorizontal: "10%", justifyContent: "space-evenly" },
  header: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  dot: { width: 4, height: 4, borderRadius: 2 },
  bubble: { width: "51%", height: 10, borderRadius: 6, borderBottomRightRadius: 2, alignSelf: "flex-end" },
  reply: { flexDirection: "row", gap: 5, alignItems: "center" },
  avatar: { width: 10, height: 10, borderRadius: 5 },
  copy: { width: "64%", gap: 4 },
  line: { height: 3, borderRadius: 2 },
  composer: { height: 7, borderRadius: 4 },
  half: { position: "absolute", top: 2, bottom: 2, right: 2, left: "50%", overflow: "hidden" },
  fullWidth: { width: "200%", alignSelf: "flex-end" },
  tick: {
    position: "absolute", bottom: 3, right: 3, width: 22, height: 22, borderRadius: radius.pill,
    alignItems: "center", justifyContent: "center", borderWidth: 2
  }
});
