import { StyleSheet, Text, View } from "react-native";
import { Moon, Sun, SunMoon } from "lucide-react-native";
import * as Haptics from "expo-haptics";
import { PressableScale } from "@/components/ui";
import { useTheme } from "@/theme/ThemeProvider";
import { typeScale } from "@/theme/tokens";

const modes = [
  { id: "light", label: "白色", Icon: Sun },
  { id: "dark", label: "黑色", Icon: Moon },
  { id: "system", label: "跟随系统", Icon: SunMoon }
] as const;

export function AppearancePicker() {
  const { theme, preference, setPreference } = useTheme();
  return <View accessibilityRole="radiogroup" accessibilityLabel="外观" style={[styles.modes, { backgroundColor: theme.bgElevated }]}>
    {modes.map(({ id, label, Icon }) => {
      const active = preference === id;
      const color = active ? theme.accent : theme.textSecondary;
      return <PressableScale key={id} accessibilityRole="radio" accessibilityLabel={label}
        accessibilityState={{ checked: active }} containerStyle={styles.flex}
        onPress={() => {
          if (active) return;
          void Haptics.selectionAsync().catch(() => undefined);
          setPreference(id);
        }}
        style={[styles.mode, active && { backgroundColor: theme.accentSoft }]}>
        <Icon color={color} strokeWidth={1.9} size={22} />
        <Text style={[styles.modeLabel, { color }]}>{label}</Text>
      </PressableScale>;
    })}
  </View>;
}

const styles = StyleSheet.create({
  flex: { flex: 1, minWidth: 0 },
  modes: { flexDirection: "row", padding: 5, borderRadius: 22, borderCurve: "continuous" },
  mode: { alignItems: "center", justifyContent: "center", gap: 5, minHeight: 62, paddingVertical: 6, borderRadius: 17 },
  modeLabel: { ...typeScale.footnote, fontWeight: "600", textAlign: "center" },
});
