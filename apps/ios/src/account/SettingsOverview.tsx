import { ScrollView, StyleSheet, Text, View } from "react-native";
import { Bell, ChartNoAxesColumn, ChevronRight, Laptop, Notebook, Pencil, ShieldCheck } from "lucide-react-native";
import { AppearancePicker } from "@/account/AppearancePicker";
import { Banner, PressableScale, type IconComponent } from "@/components/ui";
import { useTheme } from "@/theme/ThemeProvider";
import { typeScale } from "@/theme/tokens";
import type { SettingsProps } from "@shared/src/account/SettingsOverview";

function Cell({ icon: Icon, label, value, action }: {
  icon: IconComponent; label: string; value?: string; action: () => void;
}) {
  const { theme } = useTheme();
  return <PressableScale onPress={action} scaleTo={.99} accessibilityLabel={[label, value].filter(Boolean).join("，")}
    style={pressed => [styles.row, { backgroundColor: pressed ? theme.bgHover : theme.bg }]}>
    <Icon color={theme.text} size={21} strokeWidth={1.7} />
    <View style={[styles.line, { borderBottomColor: theme.border }]}>
      <Text style={[typeScale.body, { color: theme.text }]}>{label}</Text>
      <Text style={[styles.value, { color: theme.textTertiary }]} numberOfLines={2}>{value}</Text>
      <ChevronRight size={16} color={theme.textTertiary} />
    </View>
  </PressableScale>;
}

export function SettingsOverview({ displayName, accountLabel, version, notice, dismissNotice,
  tapVersion, show, host, deviceStatus, pushSummary, openDevices, openMemories }: SettingsProps) {
  const { theme } = useTheme();
  return <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
    <PressableScale accessibilityLabel={[displayName, accountLabel, "修改昵称"].join("，")} onPress={() => show("profile")}
      style={[styles.row, styles.identity]}>
      <View style={[styles.avatar, { backgroundColor: theme.text }]}>
        <Text style={[typeScale.title, { color: theme.bg }]}>{Array.from(displayName)[0]?.toUpperCase()}</Text>
      </View>
      <View style={{ flex: 1, gap: 3 }}>
        <Text numberOfLines={1} style={[typeScale.title, { color: theme.text }]}>{displayName}</Text>
        {accountLabel && accountLabel !== displayName ? <Text numberOfLines={1} ellipsizeMode="middle"
          style={[typeScale.callout, { color: theme.textSecondary }]}>{accountLabel}</Text> : null}
      </View>
      <Pencil size={17} color={theme.textSecondary} />
    </PressableScale>
    {notice && <Banner text={notice} tone="green" onDismiss={dismissNotice} />}
    <Text accessibilityRole="header" style={[styles.heading, { color: theme.textSecondary }]}>外观</Text>
    <AppearancePicker />
    <Cell label="桌面连接" icon={Laptop} value={host ? host + " · " + deviceStatus : deviceStatus} action={openDevices} />
    <Cell label="推送通知" icon={Bell} value={pushSummary} action={() => show("notifications")} />
    <Cell label="用量与套餐" icon={ChartNoAxesColumn} action={() => show("usage")} />
    <Cell label="记忆管理" icon={Notebook} action={openMemories} />
    <Cell label="账号与数据" icon={ShieldCheck} action={() => show("account")} />
    <PressableScale accessibilityLabel={"Ocira " + version} accessibilityHint="连续点击七次可打开自建网关设置"
      onPress={tapVersion} style={styles.version}>
      <Text style={[typeScale.footnote, { color: theme.textTertiary }]}>Ocira {version}</Text>
    </PressableScale>
  </ScrollView>;
}

const styles = StyleSheet.create({
  content: { width: "100%", maxWidth: 640, alignSelf: "center", paddingHorizontal: 21, paddingBottom: 20 },
  row: { flexDirection: "row", alignItems: "center", gap: 15 },
  identity: { paddingVertical: 22, paddingRight: 4 },
  avatar: { height: 55, width: 55, borderRadius: 28, alignItems: "center", justifyContent: "center" },
  heading: { ...typeScale.callout, fontWeight: "500", marginTop: 14, marginBottom: 4 },
  line: { flex: 1, flexDirection: "row", alignItems: "center", minHeight: 60, gap: 8,
    paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth },
  value: { flex: 1, ...typeScale.callout, textAlign: "right" },
  version: { minHeight: 64, alignItems: "center", justifyContent: "center" }
});
