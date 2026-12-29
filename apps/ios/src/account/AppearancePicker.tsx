import { StyleSheet, Text, View } from "react-native";
import * as Haptics from "expo-haptics";
import { PressableScale } from "@/components/ui";
import { useTheme } from "@/theme/ThemeProvider";
import { typeScale } from "@/theme/tokens";

const modes = [
  ["system", "跟随系统"], ["light", "白色"], ["dark", "黑色"]
] as const;

export function AppearancePicker() {
  const { theme, preference, setPreference } = useTheme();
  return <View accessibilityRole="radiogroup" accessibilityLabel="外观" style={styles.modes}>
    {modes.map(([id, label]) => {
      const active = preference === id;
      return <PressableScale key={id} accessibilityRole="radio" accessibilityLabel={label}
        accessibilityState={{ checked: active }} containerStyle={styles.flex}
        onPress={() => {
          if (active) return;
          void Haptics.selectionAsync().catch(() => undefined);
          setPreference(id);
        }}
        style={styles.mode}>
        <View style={[styles.disc, { backgroundColor: id === "system" ? theme.text : id === "dark" ? "#000" : "#FFF", borderColor: theme.textTertiary }]}>
          {id === "system" && <View style={[styles.half, { backgroundColor: theme.bg }]} />}
        </View>
        <Text style={[typeScale.callout, { color: active ? theme.text : theme.textSecondary, fontWeight: active ? "600" : "400" }]}>{label}</Text>
      <View style={{ backgroundColor: active ? theme.text : "transparent", height: 2.5, width: 28, borderRadius: 2 }} />
      </PressableScale>;
    })}
  </View>;
}
const styles = StyleSheet.create({
  modes: { flexDirection: "row", marginBottom: 15 },
  flex: { flex: 1 },
  mode: { minHeight: 90, paddingTop: 9, gap: 9, alignItems: "center", justifyContent: "center" },
  disc: { width: 30, height: 30, borderRadius: 15, borderWidth: 1, justifyContent: "center", alignItems: "center" },
  half: { width: 17, height: 17, borderRadius: 9 }
});
