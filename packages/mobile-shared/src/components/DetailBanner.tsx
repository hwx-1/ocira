import { StyleSheet, Text, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider";
import { radius, spacing, typeScale } from "../theme/tokens";
import { Appear } from "./ui";
import { SpotArt, type Spot } from "./SpotArt";

/** Header for pages with a persistent scope, such as a device or a cloud snapshot. */
export function DetailBanner({ art, title, detail, dark = false }: {
  art: Spot; title: string; detail: string; dark?: boolean;
}) {
  const { theme } = useTheme();
  if (theme.monochrome) return <View style={{ gap: 5, paddingVertical: 8 }}>
    <Text accessibilityRole="header" style={[typeScale.title, { color: theme.text }]}>{title}</Text>
    <Text style={[typeScale.callout, { color: theme.textSecondary }]}>{detail}</Text>
  </View>;
  return <Appear offset={8} style={[styles.wrap, { backgroundColor: dark ? theme.terminalHeader : theme.accentSoft }]}>
    <View style={styles.copy}>
      <Text accessibilityRole="header" style={[typeScale.headline, { color: dark ? theme.terminalText : theme.text }]}>{title}</Text>
      <Text style={[styles.detail, { color: dark ? "#D7D9F8" : theme.textSecondary }]}>{detail}</Text>
    </View>
    <Appear offset={-7} delay={65}><SpotArt kind={art} size={86} /></Appear>
  </Appear>;
}
const styles = StyleSheet.create({
  wrap: {
    flexDirection: "row", alignItems: "center", gap: 8, padding: spacing.l, paddingRight: spacing.m, borderRadius: radius.l
  },
  copy: { flex: 1, minWidth: 0, gap: 5 },
  detail: { ...typeScale.footnote, lineHeight: 20 }
});
