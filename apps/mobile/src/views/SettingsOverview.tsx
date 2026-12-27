import { ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { ChartNoAxesColumn, ChevronRight, Pencil } from "lucide-react-native";
import { AppearancePicker } from "@/components/AppearancePicker";
import { ProfileOrbit } from "@/components/OciraArt";
import { Alerts, Computer, Notes, Privacy } from "@/components/OciraIcons";
import { Appear, Banner, PressableScale } from "@/components/ui";
import { useTheme } from "@/theme/ThemeProvider";
import { pressScale, radius, spacing, typeScale } from "@/theme/tokens";

export type SettingsProps = {
  displayName: string; accountLabel: string; version: string;
  notice: string | null; dismissNotice: () => void; tapVersion: () => void;
  show: (panel: "profile" | "usage" | "account" | "notifications") => void;
  host?: string; deviceStatus: string; deviceColor: string; pushSummary: string;
  openDevices: () => void; openMemories: () => void;
};

export function SettingsOverview({ displayName, accountLabel, version, notice, dismissNotice,
  tapVersion, show, host, deviceStatus, deviceColor, pushSummary, openDevices, openMemories }: SettingsProps) {
  const { theme } = useTheme();
  const { width, height, fontScale } = useWindowDimensions();
  const compact = height < 780;
  // Leave room for the usage button at larger accessibility text sizes.
  const cardWidth = Math.min(width, 640) - spacing.l * 2;
  const orbitWidth = Math.min(compact ? 150 : 184, Math.round(cardWidth * .46), cardWidth - 84 - 65 * fontScale);
  return (
    <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
      <Appear style={compact ? styles.compactStack : styles.stack}>
        <View style={[styles.account, compact && styles.compactAccount,
          { backgroundColor: theme.mode === "dark" ? "#373581" : "#514BDB" }]}>
          {orbitWidth >= 100 ? (
            <View pointerEvents="none" style={styles.orbit}>
              <ProfileOrbit width={orbitWidth} />
            </View>
          ) : null}
          <PressableScale
            accessibilityLabel={`${displayName}，${accountLabel}，修改昵称`}
            onPress={() => show("profile")}
            scaleTo={pressScale.subtle}
            style={[styles.identity, { paddingRight: orbitWidth >= 100 ? orbitWidth : 20 }]}
          >
            <View style={styles.nameLine}>
              <Text style={styles.name} numberOfLines={1}>{displayName}</Text>
              <Pencil size={15} color="#FFFFFF" />
            </View>
            {accountLabel && accountLabel !== displayName ? (
              <Text style={styles.accountLabel} numberOfLines={1} ellipsizeMode="middle">{accountLabel}</Text>
            ) : null}
          </PressableScale>
          <PressableScale
            accessibilityLabel="用量与套餐"
            containerStyle={styles.usageTarget}
            style={styles.usageButton}
            onPress={() => show("usage")}
          >
            <ChartNoAxesColumn size={16} strokeWidth={2.5} color="#413BB6" />
            <Text style={styles.usageLabel}>用量与套餐</Text>
            <ChevronRight size={15} color="#413BB6" />
          </PressableScale>
        </View>

        {notice ? <Banner tone="green" text={notice} onDismiss={() => dismissNotice()} /> : null}

        <View style={styles.section}>
          <Text accessibilityRole="header" style={[styles.heading, { color: theme.text }]}>外观</Text>
          <AppearancePicker />
        </View>

        <View style={styles.section}>
          <Text accessibilityRole="header" style={[styles.heading, { color: theme.text }]}>通用</Text>
          <View style={[styles.rows, { borderColor: theme.border, backgroundColor: theme.bgElevated }]}>
            <SettingsRow
              icon={Computer}
              color={theme.accent}
              background={theme.accentSoft}
              title="桌面连接"
              subtitle={host}
              status={deviceStatus}
              statusColor={deviceColor}
              onPress={openDevices}
            />
            <SettingsRow
              icon={Alerts}
              color={theme.amber}
              background={theme.amberBg}
              title="推送通知"
              status={pushSummary}
              onPress={() => show("notifications")}
            />
            <SettingsRow
              icon={Notes}
              color={theme.green}
              background={theme.greenBg}
              title="记忆管理"
              onPress={openMemories}
            />
            <SettingsRow
              icon={Privacy}
              color={theme.blue}
              background={theme.blueBg}
              title="账号与数据"
              onPress={() => show("account")}
              last
            />
          </View>
        </View>

        <PressableScale
          accessibilityLabel={`Ocira ${version}`}
          accessibilityHint="连续点击七次可打开自建网关设置"
          onPress={tapVersion}
          style={styles.version}
        >
          <Text style={[typeScale.caption, { color: theme.textTertiary }]}>Ocira {version}</Text>
        </PressableScale>
      </Appear>
    </ScrollView>
  );
}

function SettingsRow({ icon: Icon, color, background, title, subtitle, status, statusColor, onPress, last }: {
  icon: typeof Computer;
  color: string;
  background: string;
  title: string;
  subtitle?: string;
  status?: string;
  statusColor?: string;
  onPress: () => void;
  last?: boolean;
}) {
  const { theme } = useTheme();
  return (
    <PressableScale
      accessibilityLabel={[title, subtitle, status].filter(Boolean).join("，")}
      onPress={onPress}
      scaleTo={pressScale.subtle}
      style={pressed => [styles.row, pressed && { backgroundColor: theme.bgHover }]}
    >
      <View style={[styles.rowIcon, { backgroundColor: background }]}>
        <Icon size={22} color={color} />
      </View>
      <View style={[styles.rowContent, !last && { borderBottomColor: theme.border, borderBottomWidth: StyleSheet.hairlineWidth }]}>
        <View style={styles.profileCopy}>
          <Text style={[styles.rowTitle, { color: theme.text }]}>{title}</Text>
          {subtitle ? <Text style={[typeScale.footnote, { color: theme.textSecondary }]} numberOfLines={1}>{subtitle}</Text> : null}
        </View>
        {status ? <Text style={[styles.status, { color: statusColor ?? theme.textSecondary }]}>{status}</Text> : null}
        <ChevronRight size={17} strokeWidth={1.9} color={theme.textTertiary} />
      </View>
    </PressableScale>
  );
}

const styles = StyleSheet.create({
  profileCopy: { flex: 1, minWidth: 0, gap: 2 },
  content: {
    width: "100%",
    maxWidth: 640,
    alignSelf: "center",
    paddingHorizontal: spacing.l,
    paddingTop: spacing.s,
    paddingBottom: spacing.l
  },
  stack: { gap: 24 },
  compactStack: { gap: spacing.l },
  account: {
    paddingLeft: 20, paddingVertical: spacing.l, borderRadius: radius.xl,
    overflow: "hidden", gap: spacing.s, minHeight: 148, justifyContent: "center"
  },
  compactAccount: { minHeight: 128, paddingVertical: spacing.m, gap: spacing.xs },
  orbit: { position: "absolute", right: 0, top: 0, bottom: 0, justifyContent: "center" },
  identity: { gap: spacing.xs, minHeight: 52, justifyContent: "center" },
  nameLine: { flexDirection: "row", gap: spacing.s, alignItems: "center" },
  name: { ...typeScale.title, color: "#FFFFFF", flexShrink: 1 },
  accountLabel: { ...typeScale.callout, color: "#EBEAFF" },
  usageTarget: { alignSelf: "flex-start", minHeight: 44, justifyContent: "center", marginRight: 20 },
  usageButton: {
    borderRadius: radius.pill, paddingLeft: spacing.m, paddingRight: spacing.s, minHeight: 34,
    backgroundColor: "#FFFFFF", flexDirection: "row", alignItems: "center", gap: 6
  },
  usageLabel: { ...typeScale.footnote, fontWeight: "600", color: "#413BB6", flexShrink: 1 },
  section: { gap: spacing.m },
  heading: { ...typeScale.headline, paddingLeft: spacing.xs },
  rows: { borderRadius: radius.l, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  row: { flexDirection: "row", alignItems: "center", gap: spacing.m, paddingLeft: 14 },
  rowIcon: { width: 36, height: 36, borderRadius: 12, alignItems: "center", justifyContent: "center" },
  rowContent: {
    flex: 1, minHeight: 62, flexDirection: "row", alignItems: "center",
    paddingVertical: 10, gap: 6, paddingRight: spacing.m
  },
  rowTitle: { ...typeScale.body, fontWeight: "500" },
  status: { ...typeScale.footnote, maxWidth: "48%", textAlign: "right" },
  version: { minHeight: 44, justifyContent: "center", alignItems: "center" },
});
