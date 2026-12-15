import Constants from "expo-constants";
import * as Haptics from "expo-haptics";
import { useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, ScrollView, StyleSheet, Switch, Text, View } from "react-native";
import {
  Brain,
  Laptop,
  LogIn,
  LogOut,
  Menu,
  Pencil,
  QrCode,
  RefreshCw,
  Trash2
} from "lucide-react-native";
import {
  CircleButton,
  FilterChips,
  ListRow,
  SectionLabel,
  TopBar
} from "@/components/ChatChrome";
import { Appear, Banner, Button, Field, Pill, PressableScale, Screen, Sheet } from "@/components/ui";
import { formatRelativeTime } from "@/lib/format";
import type { ChatBillingOverview } from "@/lib/types";
import { useDrawer } from "@/state/drawer";
import { useRemote } from "@/state/remote";
import { useSession } from "@/state/session";
import { useTheme, type ThemePreference } from "@/theme/ThemeProvider";
import { pressScale, radius, spacing, typeScale } from "@/theme/tokens";

const APPEARANCE_OPTIONS: Array<{ value: ThemePreference; label: string }> = [
  { value: "system", label: "跟随系统" },
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" }
];

const GATEWAY_UNLOCK_TAPS = 7;

function formatMetric(value: number | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? value.toLocaleString("zh-CN") : "—";
}

function StatColumn({ label, value, showBorder }: { label: string; value: string; showBorder?: boolean }) {
  const { theme } = useTheme();
  return (
    <View
      style={[
        styles.statCol,
        showBorder && { borderLeftWidth: StyleSheet.hairlineWidth, borderLeftColor: theme.border }
      ]}
    >
      <Text
        style={[styles.statValue, { color: theme.text }]}
        numberOfLines={1}
        adjustsFontSizeToFit
        minimumFontScale={0.7}
      >
        {value}
      </Text>
      <Text style={[styles.statLabel, { color: theme.textTertiary }]}>{label}</Text>
    </View>
  );
}

/** 「我的」页面（对齐设计稿 12-profile） */
export default function ProfileScreen() {
  const router = useRouter();
  const { theme, preference, setPreference } = useTheme();
  const { openDrawer } = useDrawer();
  const { session, logout, api } = useSession();
  const { pairings, active, peerOnline, protocol, connect, forget, pushState, enablePush } = useRemote();

  const [versionTaps, setVersionTaps] = useState(0);
  const [gatewayOpen, setGatewayOpen] = useState(false);
  const [gatewayDraft, setGatewayDraft] = useState("");
  const [gatewayError, setGatewayError] = useState<string | null>(null);
  const [savingGateway, setSavingGateway] = useState(false);
  const [overview, setOverview] = useState<ChatBillingOverview | null>(null);
  const [devicesOpen, setDevicesOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [displayNameDraft, setDisplayNameDraft] = useState("");
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);
  const overviewRequestRef = useRef(0);

  const version = Constants.expoConfig?.version ?? "0.1.0";
  const user = session?.user;
  const displayName = user?.displayName || user?.email.split("@")[0] || "未登录";
  const avatarInitial = (displayName || "O").charAt(0).toUpperCase();

  const loadOverview = useCallback(async () => {
    const requestId = ++overviewRequestRef.current;
    if (!session) {
      setOverview(null);
      return;
    }
    try {
      const result = await api.fetchBillingOverview();
      if (requestId === overviewRequestRef.current) setOverview(result);
    } catch {
      if (requestId === overviewRequestRef.current) setOverview(null);
    }
  }, [api, session]);

  useEffect(() => {
    setOverview(null);
    void loadOverview();
    return () => {
      overviewRequestRef.current += 1;
    };
  }, [loadOverview]);

  const openProfileEditor = () => {
    setDisplayNameDraft(user?.displayName ?? "");
    setProfileError(null);
    setProfileOpen(true);
  };

  const handleSaveDisplayName = async () => {
    const nextName = displayNameDraft.trim();
    if (!nextName) {
      setProfileError("昵称不能为空");
      return;
    }
    if (Array.from(nextName).length > 64) {
      setProfileError("昵称不能超过 64 个字符");
      return;
    }
    setSavingProfile(true);
    setProfileError(null);
    try {
      await api.updateDisplayName(nextName);
      setProfileOpen(false);
    } catch (err) {
      // 保留输入与抽屉，便于直接修改后重试。
      setProfileError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingProfile(false);
    }
  };

  const handleClearChatData = () => {
    Alert.alert("清空云端对话数据？", "将永久删除全部会话、消息与记忆，此操作无法撤销。", [
      { text: "取消", style: "cancel" },
      {
        text: "清空",
        style: "destructive",
        onPress: () => {
          void api.clearChatData().catch((err: unknown) => {
            Alert.alert("清空失败", err instanceof Error ? err.message : String(err));
          });
        }
      }
    ]);
  };

  const handleLogout = () => {
    Alert.alert("退出登录？", "退出后本机会话与远控配对都会清除，确定退出吗？", [
      { text: "取消", style: "cancel" },
      { text: "退出登录", style: "destructive", onPress: () => void logout() }
    ]);
  };

  const handleForget = (pairingId: string, hostName: string) => {
    Alert.alert("移除这台设备？", `本机保存的「${hostName}」配对凭证会立即删除，之后需要重新扫码配对。`, [
      { text: "取消", style: "cancel" },
      { text: "移除", style: "destructive", onPress: () => void forget(pairingId) }
    ]);
  };

  const handleVersionTap = () => {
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
    try {
      if (!(await api.setServerUrl(gatewayDraft))) {
        setGatewayError("服务器地址需要以 http:// 或 https:// 开头");
        return;
      }
      setGatewayOpen(false);
    } catch (error) {
      setGatewayError(error instanceof Error ? error.message : "无法切换服务器");
    } finally {
      setSavingGateway(false);
    }
  };

  const pushEnabled = pushState.permission === "granted";
  const pushSummary = pushEnabled
    ? pushState.remote
      ? "在线与离线通知均已开启"
      : "在线通知已开启 · 离线推送未配置"
    : pushState.permission === "denied"
      ? "系统通知权限被拒"
      : "点击开启待审批与任务完成通知";

  const deviceSummary = active
    ? `${active.hostName} · ${peerOnline ? `端到端加密 v${protocol}` : "离线"}`
    : pairings.length > 0
      ? `${pairings.length} 台已配对 · 点击连接`
      : "暂无已配对设备";

  return (
    <Screen>
      <TopBar
        left={<CircleButton icon={Menu} label="打开历史与菜单" onPress={openDrawer} />}
        title="我的"
        right={
          user ? (
            <CircleButton icon={RefreshCw} label="刷新用量" onPress={() => void loadOverview()} />
          ) : undefined
        }
      />

      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        <Appear>
          <View style={[styles.profileHead, { borderBottomColor: theme.border }]}>
            <View style={[styles.avatar, { backgroundColor: theme.accent }]}>
              <Text style={[styles.avatarText, { color: theme.accentContrast }]}>{avatarInitial}</Text>
            </View>
            <View style={styles.profileCopy}>
              <Text style={[styles.profileName, { color: theme.text }]} numberOfLines={1}>
                {displayName}
              </Text>
              <Text style={[styles.profileEmail, { color: theme.textTertiary }]} numberOfLines={1}>
                {user?.email ?? "登录后同步对话、记忆与用量"}
              </Text>
            </View>
            {user ? (
              <Pill label={overview?.plan.name ?? "账号"} tone="neutral" />
            ) : (
              <Button label="登录" size="sm" icon={LogIn} onPress={() => router.push("/login")} />
            )}
          </View>

          {user ? (
            <View style={[styles.statsRow, { borderBottomColor: theme.border }]}>
              <StatColumn label="剩余算力点" value={formatMetric(overview?.balance)} />
              <StatColumn label="近 30 天请求" value={formatMetric(overview?.usage30d.requests)} showBorder />
              <StatColumn label="30 天消耗" value={formatMetric(overview?.usage30d.credits)} showBorder />
            </View>
          ) : null}

          <SectionLabel>账号资料</SectionLabel>
          <ListRow
            icon={Pencil}
            title="修改昵称"
            subtitle={user?.displayName || "设置在云端账号中显示的名称"}
            chevron
            onPress={user ? openProfileEditor : undefined}
          />

          <SectionLabel>对话与设备</SectionLabel>
          <ListRow
            icon={Brain}
            title="记忆管理"
            subtitle="查看、删除长期偏好或开关自动记忆"
            chevron
            onPress={() => router.push("/memories")}
          />
          <ListRow
            title="推送通知"
            subtitle={pushSummary}
            right={
              <Switch
                value={pushEnabled}
                onValueChange={() => {
                  if (!active) {
                    Alert.alert("推送通知", "连接桌面端后即可开启并注册通知权限。");
                    return;
                  }
                  void enablePush();
                }}
              />
            }
          />
          <ListRow
            icon={Laptop}
            title="已配对设备"
            subtitle={deviceSummary}
            chevron
            hideBorder
            onPress={() => setDevicesOpen(true)}
          />

          <SectionLabel>外观</SectionLabel>
          <FilterChips options={APPEARANCE_OPTIONS} value={preference} onChange={setPreference} />

          <SectionLabel>数据与账号</SectionLabel>
          <ListRow
            icon={Trash2}
            destructive
            title="清空云端对话数据"
            subtitle="删除全部会话、消息与记忆，不可恢复"
            chevron
            onPress={user ? handleClearChatData : undefined}
          />
          {user ? (
            <ListRow
              icon={LogOut}
              destructive
              title="退出登录"
              chevron
              hideBorder
              onPress={handleLogout}
            />
          ) : null}

          <PressableScale onPress={handleVersionTap} scaleTo={pressScale.subtle} style={styles.footerVersion}>
            <Text style={[styles.footerText, { color: theme.textTertiary }]}>
              ocira mobile {version} · 连续点击版本号 7 次打开网关设置
            </Text>
          </PressableScale>
        </Appear>
      </ScrollView>

      {/* 昵称编辑 */}
      <Sheet visible={profileOpen} onClose={() => setProfileOpen(false)} title="修改昵称">
        <View style={styles.sheetBody}>
          {profileError ? <Banner text={profileError} tone="red" /> : null}
          <Field
            label="显示名称"
            value={displayNameDraft}
            onChangeText={setDisplayNameDraft}
            placeholder="输入 1–64 个字符"
            maxLength={64}
            autoFocus
            autoCapitalize="words"
            onSubmitEditing={() => void handleSaveDisplayName()}
          />
          <Button
            label="保存昵称"
            loading={savingProfile}
            disabled={!displayNameDraft.trim() || savingProfile}
            onPress={() => void handleSaveDisplayName()}
          />
        </View>
      </Sheet>

      {/* 已配对设备抽屉 */}
      <Sheet visible={devicesOpen} onClose={() => setDevicesOpen(false)} title="已配对设备">
        <ScrollView contentContainerStyle={styles.sheetBody}>
          <ListRow
            icon={QrCode}
            title="配对新的桌面端"
            subtitle="扫码或粘贴配对链接"
            chevron
            onPress={() => {
              setDevicesOpen(false);
              router.push("/pair");
            }}
          />
          {pairings.length === 0 ? (
            <Text style={[styles.emptyHint, { color: theme.textTertiary }]}>
              还没有配对任何桌面端。
            </Text>
          ) : (
            pairings.map((pairing, idx) => {
              const isActive = pairing.pairingId === active?.pairingId;
              return (
                <ListRow
                  key={pairing.pairingId}
                  icon={Laptop}
                  iconColor={isActive ? theme.green : theme.textSecondary}
                  title={pairing.hostName}
                  subtitle={`${pairing.platform} · 配对于 ${formatRelativeTime(pairing.pairedAt)}`}
                  hideBorder={idx === pairings.length - 1}
                  right={
                    <View style={styles.deviceBtns}>
                      {!isActive ? (
                        <Button
                          label="连接"
                          size="sm"
                          variant="secondary"
                          onPress={() => {
                            connect(pairing);
                            setDevicesOpen(false);
                          }}
                        />
                      ) : (
                        <Pill label="当前" tone="green" dot />
                      )}
                      <Button
                        label="移除"
                        size="sm"
                        variant="ghost"
                        onPress={() => handleForget(pairing.pairingId, pairing.hostName)}
                      />
                    </View>
                  }
                />
              );
            })
          )}
        </ScrollView>
      </Sheet>

      {/* 自建网关抽屉（版本号连点 7 次解锁） */}
      <Sheet visible={gatewayOpen} onClose={() => setGatewayOpen(false)} title="自建网关设置">
        <View style={styles.sheetBody}>
          <Field
            label="服务器地址"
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
            loading={savingGateway}
            onPress={() => void handleSaveGateway()}
          />
        </View>
      </Sheet>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: {
    paddingHorizontal: spacing.l,
    paddingBottom: spacing.xxl
  },
  profileHead: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.m,
    paddingVertical: spacing.m,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  avatar: {
    width: 48,
    height: 48,
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center"
  },
  avatarText: {
    fontSize: 20,
    fontWeight: "700"
  },
  profileCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2
  },
  profileName: {
    ...typeScale.headline
  },
  profileEmail: {
    ...typeScale.footnote
  },
  statsRow: {
    flexDirection: "row",
    paddingVertical: spacing.l,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  statCol: {
    flex: 1,
    alignItems: "center",
    gap: 4,
    paddingHorizontal: spacing.xs
  },
  statValue: {
    fontSize: 21,
    lineHeight: 26,
    fontWeight: "700",
    fontVariant: ["tabular-nums"]
  },
  statLabel: {
    ...typeScale.caption,
    fontWeight: "400"
  },
  footerVersion: {
    paddingVertical: spacing.xl,
    alignItems: "center"
  },
  footerText: {
    ...typeScale.caption,
    fontWeight: "400"
  },
  sheetBody: {
    paddingHorizontal: spacing.l,
    paddingBottom: spacing.xl,
    gap: spacing.m
  },
  emptyHint: {
    ...typeScale.footnote,
    textAlign: "center",
    paddingVertical: spacing.l
  },
  deviceBtns: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.xs
  }
});
