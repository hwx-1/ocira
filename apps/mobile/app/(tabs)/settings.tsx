import Constants from "expo-constants";
import * as Haptics from "expo-haptics";
import { useState } from "react";
import { Alert, ScrollView, StyleSheet, Text, View } from "react-native";
import { Bell, Info, Laptop, LogOut, Palette, User } from "lucide-react-native";
import {
  Appear,
  Button,
  Card,
  Field,
  Header,
  IconTile,
  KeyValue,
  Pill,
  PressableScale,
  Screen,
  SectionTitle,
  Segmented
} from "@/components/ui";
import { formatRelativeTime } from "@/lib/format";
import { useRemote } from "@/state/remote";
import { useSession } from "@/state/session";
import { useTheme, type ThemePreference } from "@/theme/ThemeProvider";
import { pressScale, radius, spacing, typeScale } from "@/theme/tokens";

const APPEARANCE_OPTIONS: Array<{ value: ThemePreference; label: string }> = [
  { value: "system", label: "跟随系统" },
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" }
];

/** 连点版本号多少次后放出「自建网关」入口 */
const GATEWAY_UNLOCK_TAPS = 7;

export default function SettingsScreen() {
  const { theme, preference, setPreference } = useTheme();
  const { session, logout, api } = useSession();
  const { pairings, active, connect, forget, pushState, enablePush } = useRemote();

  const [versionTaps, setVersionTaps] = useState(0);
  const [gatewayOpen, setGatewayOpen] = useState(false);
  const [gatewayDraft, setGatewayDraft] = useState("");
  const [gatewayError, setGatewayError] = useState<string | null>(null);
  const [savingGateway, setSavingGateway] = useState(false);

  const version = Constants.expoConfig?.version ?? "0.1.0";

  const handleLogout = () => {
    Alert.alert("退出登录", "退出后本机会话与远控配对都会清除，确定退出吗？", [
      { text: "取消", style: "cancel" },
      { text: "退出", style: "destructive", onPress: () => void logout() }
    ]);
  };

  const handleForget = (pairingId: string, hostName: string) => {
    Alert.alert("移除配对", `移除后本机将不再保存「${hostName}」的配对凭证。`, [
      { text: "取消", style: "cancel" },
      { text: "移除", style: "destructive", onPress: () => void forget(pairingId) }
    ]);
  };

  // 自建网关入口默认不展示：连点 7 次版本号才放出，避免普通用户看到
  const handleVersionTap = () => {
    if (gatewayOpen) return;
    const next = versionTaps + 1;
    if (next >= GATEWAY_UNLOCK_TAPS) {
      setVersionTaps(0);
      setGatewayDraft(api.getServerUrl());
      setGatewayError(null);
      setGatewayOpen(true);
      return;
    }
    setVersionTaps(next);
    if (next >= 4) void Haptics.selectionAsync();
  };

  const handleSaveGateway = async () => {
    setSavingGateway(true);
    const ok = await api.setServerUrl(gatewayDraft);
    setSavingGateway(false);
    if (!ok) {
      setGatewayError("服务器地址需要以 http:// 或 https:// 开头");
      return;
    }
    // 旧网关的会话与配对凭证整体作废，回到登录页重新登录新网关
    await logout();
  };

  return (
    <Screen>
      <Header title="设置" subtitle="账号、外观与已配对设备" />

      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Appear>
          <Card variant="plain">
            <View style={styles.accountRow}>
              <IconTile icon={User} tone="blue" size={44} />
              <View style={styles.flex}>
                <Text style={[styles.accountName, { color: theme.text }]} numberOfLines={1}>
                  {session?.user.displayName ?? "未登录"}
                </Text>
                <Text style={[styles.accountEmail, { color: theme.textTertiary }]} numberOfLines={1}>
                  {session?.user.email ?? "请先登录"}
                </Text>
              </View>
            </View>
            <Button label="退出登录" variant="danger" icon={LogOut} onPress={handleLogout} />
          </Card>
        </Appear>

        <Appear delay={60}>
          <Card>
            <SectionTitle icon={Palette}>外观</SectionTitle>
            <Segmented options={APPEARANCE_OPTIONS} value={preference} onChange={setPreference} />
            <Text style={[styles.hint, { color: theme.textTertiary }]}>
              跟随系统时，手机切换深色 / 浅色外观后界面会同步变化。
            </Text>
          </Card>
        </Appear>

        <Appear delay={120}>
          <Card>
            <SectionTitle icon={Bell}>推送通知</SectionTitle>
            <View style={styles.pushRow}>
              <Text style={[styles.pushLabel, { color: theme.text }]}>在线通知</Text>
              <Pill
                label={
                  pushState.permission === "granted"
                    ? "已开启"
                    : pushState.permission === "denied"
                      ? "权限被拒"
                      : "未开启"
                }
                tone={pushState.permission === "granted" ? "green" : "amber"}
                dot
              />
            </View>
            <Text style={[styles.hint, { color: theme.textTertiary }]}>
              app 在后台且与桌面端保持连接时，待审批与任务结束会通知你。
            </Text>
            <View style={[styles.divider, { backgroundColor: theme.border }]} />
            <View style={styles.pushRow}>
              <Text style={[styles.pushLabel, { color: theme.text }]}>离线推送</Text>
              <Pill label={pushState.remote ? "已启用" : "未启用"} tone={pushState.remote ? "green" : "neutral"} dot />
            </View>
            <Text style={[styles.hint, { color: theme.textTertiary }]}>
              {pushState.remote
                ? "桌面端会在手机离线时推送待审批与任务结束。"
                : pushState.remoteMessage ?? "需要 Apple 开发者账号与 APNs 凭证（付费）；未启用时只有在线通知。"}
            </Text>
            <Button
              label={pushState.permission === "granted" ? "重新检测" : "开启通知权限"}
              variant="secondary"
              onPress={() => void enablePush()}
              disabled={!active}
            />
          </Card>
        </Appear>

        <Appear delay={180}>
          <Card>
            <SectionTitle icon={Laptop}>已配对设备</SectionTitle>
            {pairings.length === 0 ? (
              <Text style={[styles.hint, { color: theme.textTertiary }]}>还没有配对任何桌面端</Text>
            ) : (
              pairings.map((pairing) => {
                const isActive = pairing.pairingId === active?.pairingId;
                return (
                  <View key={pairing.pairingId} style={[styles.pairingRow, { borderColor: theme.border }]}>
                    <IconTile icon={Laptop} tone={isActive ? "green" : "neutral"} size={36} />
                    <View style={styles.flex}>
                      <Text style={[styles.pairingName, { color: theme.text }]} numberOfLines={1}>
                        {pairing.hostName}
                      </Text>
                      <Text style={[styles.pairingMeta, { color: theme.textTertiary }]} numberOfLines={1}>
                        {pairing.platform} · 配对于 {formatRelativeTime(pairing.pairedAt)}
                      </Text>
                    </View>
                    {isActive ? <Pill label="当前" tone="green" dot /> : null}
                    {pairing.v === 2 && pairing.hostPublicKeyB64 ? (
                      <Pill label="v2" tone="green" />
                    ) : (
                      <Pill label="旧版" tone="amber" />
                    )}
                    {!isActive ? (
                      <Button label="连接" size="sm" variant="secondary" onPress={() => connect(pairing)} />
                    ) : null}
                    <Button
                      label="移除"
                      size="sm"
                      variant="ghost"
                      onPress={() => handleForget(pairing.pairingId, pairing.hostName)}
                    />
                  </View>
                );
              })
            )}
          </Card>
        </Appear>

        <Appear delay={240}>
          <Card>
            <SectionTitle icon={Info}>关于</SectionTitle>
            <PressableScale accessibilityLabel="版本" onPress={handleVersionTap} scaleTo={pressScale.subtle}>
              <KeyValue label="版本" value={version} />
            </PressableScale>
            <Text style={[styles.hint, { color: theme.textTertiary }]}>
              手机端只做对话与远程操作：读写本机文件、跑任务与审批都发生在桌面端，密钥与端到端配对密钥只保存在本机。
            </Text>
            {gatewayOpen ? (
              <>
                <Field
                  label="自建网关"
                  value={gatewayDraft}
                  onChangeText={setGatewayDraft}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  placeholder="https://gateway.example.com"
                  error={gatewayError}
                  hint="保存后会退出登录并清空本机配对，需要在新网关重新登录"
                />
                <Button
                  label="保存并重新登录"
                  variant="secondary"
                  loading={savingGateway}
                  onPress={() => void handleSaveGateway()}
                />
              </>
            ) : null}
          </Card>
        </Appear>
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: spacing.l, paddingBottom: spacing.xxl, gap: spacing.m },
  accountRow: { flexDirection: "row", alignItems: "center", gap: spacing.m },
  accountName: { ...typeScale.headline },
  accountEmail: { ...typeScale.footnote, marginTop: 2 },
  hint: { ...typeScale.caption, fontWeight: "400", lineHeight: 17 },
  pushRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: spacing.s },
  pushLabel: { ...typeScale.callout, fontWeight: "600" },
  divider: { height: StyleSheet.hairlineWidth },
  pairingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s,
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.m
  },
  pairingName: { ...typeScale.body, fontWeight: "600" },
  pairingMeta: { ...typeScale.caption, fontWeight: "400", marginTop: 2 }
});
