import { ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { ChartNoAxesColumn, ChevronRight, Moon, Pencil, Sun, SunMoon } from "lucide-react-native";
import * as Haptics from "expo-haptics";
import { Alerts, Computer, Notes, Privacy } from "@/components/OciraIcons";
import { ProfileOrbit } from "@/components/OciraArt";
import { Appear, Banner, PressableScale, type IconComponent } from "@/components/ui";
import { useTheme } from "@/theme/ThemeProvider";
import { typeScale } from "@/theme/tokens";
import type { SettingsProps } from "./SettingsOverview";

function Cell({ icon: Icon, tint, label, value, color, sub, last, action }: {
  icon: IconComponent; tint: string; label: string; value?: string; color?: string;
  sub?: string; last?: boolean; action: () => void;
}) {
  const { theme } = useTheme();
  const { width, fontScale } = useWindowDimensions();
  const stack = width / fontScale < 350;
  return <PressableScale onPress={action} scaleTo={.99}
    accessibilityLabel={[label, sub, value].filter(Boolean).join("，")}
    style={pressed => [styles.cell, { backgroundColor: pressed ? theme.bgHover : theme.bgElevated }]}>
    <View style={[styles.icon, { backgroundColor: tint }]}><Icon color="white" size={19} strokeWidth={2} /></View>
    <View style={[styles.contents, !last && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.border }]}>
      <View style={[styles.copy, !stack && styles.line]}>
        <View style={!stack && styles.flex}>
          <Text style={[styles.name, { color: theme.text }]}>{label}</Text>
          {sub && <Text style={[typeScale.footnote, { color: theme.textSecondary }]} numberOfLines={1}>{sub}</Text>}
        </View>
        {value && <Text style={[typeScale.callout, !stack && styles.value, { color: color ?? theme.textSecondary }]}>{value}</Text>}
      </View>
      <ChevronRight size={17} color={theme.textTertiary} />
    </View>
  </PressableScale>;
}

const modes = [
  { id: "light", label: "浅色", Icon: Sun },
  { id: "dark", label: "深色", Icon: Moon },
  { id: "system", label: "跟随系统", Icon: SunMoon }
] as const;

export function SettingsOverview({ displayName, accountLabel, version, notice, dismissNotice,
  tapVersion, show, host, deviceStatus, deviceColor, pushSummary, openDevices, openMemories }: SettingsProps) {
  const { theme, preference, setPreference } = useTheme();
  const { width, fontScale } = useWindowDimensions();
  const art = Math.min(Math.round(width * .39), 166);
  const small = width / fontScale < 330;
  return <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
    <Appear style={[styles.account, { backgroundColor: theme.mode === "light" ? "#5049D2" : "#39347F" }]}>
      {!small && <View style={styles.orbit} pointerEvents="none"><ProfileOrbit width={art} /></View>}
      <PressableScale accessibilityLabel={[displayName, accountLabel, "修改昵称"].join("，")} onPress={() => show("profile")}
        style={[styles.identity, { paddingRight: small ? 18 : art }]}>
        <View style={styles.line}>
          <Text numberOfLines={1} style={styles.display}>{displayName}</Text>
          <Pencil size={15} color="white" />
        </View>
        {accountLabel && accountLabel !== displayName ? <Text numberOfLines={1} ellipsizeMode="middle" style={styles.email}>{accountLabel}</Text> : null}
      </PressableScale>
      <PressableScale accessibilityLabel="用量与套餐" onPress={() => show("usage")} containerStyle={styles.target} style={styles.usage}>
        <ChartNoAxesColumn size={16} color="#423AB0" strokeWidth={2.4} />
        <Text style={styles.usageLabel}>用量与套餐</Text>
        <ChevronRight size={15} color="#423AB0" />
      </PressableScale>
    </Appear>
    {notice && <Banner text={notice} tone="green" onDismiss={dismissNotice} />}
    <Appear delay={55} style={styles.section}>
      <Text accessibilityRole="header" style={[styles.heading, { color: theme.textSecondary }]}>外观</Text>
      <View accessibilityRole="radiogroup" accessibilityLabel="外观" style={[styles.modes, { backgroundColor: theme.bgElevated }]}>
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
      </View>
    </Appear>
    <Appear delay={90} style={styles.section}>
      <Text accessibilityRole="header" style={[styles.heading, { color: theme.textSecondary }]}>设备与通知</Text>
      <View style={styles.group}>
        <Cell label="桌面连接" icon={Computer} tint="#5C54DC" sub={host} value={deviceStatus} color={deviceColor} action={openDevices} />
        <Cell label="推送通知" icon={Alerts} tint="#E75A42" value={pushSummary} action={() => show("notifications")} last />
      </View>
    </Appear>
    <Appear delay={130} style={styles.section}>
      <Text accessibilityRole="header" style={[styles.heading, { color: theme.textSecondary }]}>隐私与数据</Text>
      <View style={styles.group}>
        <Cell label="记忆管理" icon={Notes} tint="#11886E" action={openMemories} />
        <Cell label="账号与数据" icon={Privacy} tint="#3371CE" action={() => show("account")} last />
      </View>
    </Appear>
    <PressableScale accessibilityLabel={"Ocira " + version} accessibilityHint="连续点击七次可打开自建网关设置"
      onPress={tapVersion} style={styles.version}>
      <Text style={[typeScale.caption, { color: theme.textTertiary }]}>Ocira {version}</Text>
    </PressableScale>
  </ScrollView>;
}

const styles = StyleSheet.create({
  flex: { flex: 1, minWidth: 0 },
  content: { width: "100%", maxWidth: 640, alignSelf: "center", padding: 16, paddingTop: 6, gap: 19 },
  account: { borderRadius: 28, borderCurve: "continuous", paddingVertical: 15, paddingLeft: 19, minHeight: 143,
    overflow: "hidden", gap: 7, justifyContent: "center" },
  orbit: { position: "absolute", top: 0, bottom: 0, right: 2, justifyContent: "center" },
  identity: { minHeight: 48, justifyContent: "center", gap: 4 },
  line: { flexDirection: "row", alignItems: "center", gap: 7 },
  display: { ...typeScale.title, flexShrink: 1, color: "white" },
  email: { ...typeScale.callout, color: "#F2F2FF" },
  target: { alignSelf: "flex-start", minHeight: 44, justifyContent: "center" },
  usage: { backgroundColor: "white", borderRadius: 20, flexDirection: "row", gap: 6, paddingHorizontal: 11,
    minHeight: 34, paddingVertical: 4, alignItems: "center" },
  usageLabel: { color: "#423AB0", ...typeScale.footnote, fontWeight: "600" },
  section: { gap: 8 },
  heading: { ...typeScale.callout, fontWeight: "600", marginLeft: 9 },
  modes: { flexDirection: "row", padding: 5, borderRadius: 22, borderCurve: "continuous" },
  mode: { alignItems: "center", justifyContent: "center", gap: 5, minHeight: 62, paddingVertical: 6, borderRadius: 17 },
  modeLabel: { ...typeScale.footnote, fontWeight: "600", textAlign: "center" },
  group: { overflow: "hidden", borderRadius: 20, borderCurve: "continuous" },
  cell: { flexDirection: "row", alignItems: "center", paddingLeft: 14, gap: 11 },
  contents: { flex: 1, flexDirection: "row", alignItems: "center", minHeight: 56, gap: 5, paddingRight: 13, paddingVertical: 10 },
  copy: { flex: 1, gap: 4 },
  icon: { width: 31, height: 31, alignItems: "center", justifyContent: "center", borderRadius: 9, borderCurve: "continuous" },
  name: { ...typeScale.body, fontWeight: "500" },
  value: { maxWidth: "48%", textAlign: "right" },
  version: { minHeight: 44, alignItems: "center", justifyContent: "center" }
});
