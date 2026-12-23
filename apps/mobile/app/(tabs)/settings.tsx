import { requireHttpsGateway } from "@/lib/cloud-api";
import Constants from "expo-constants";
import * as Haptics from "expo-haptics";
import { useRouter } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { AppState, ScrollView, StyleSheet, Text, View } from "react-native";
import {
  Bell,
  Brain,
  Check,
  Laptop,
  LogOut,
  Menu,
  Moon,
  Pencil,
  QrCode,
  Smartphone,
  Sun,
  Trash2
} from "lucide-react-native";
import { CircleButton, ListRow, SectionLabel, TopBar } from "@/components/ChatChrome";
import { Appear, Banner, Button, Field, PressableScale, Screen, Sheet, StatusDot } from "@/components/ui";
import { formatRelativeTime } from "@/lib/format";
import { userAccountLabel } from "@/lib/login-flow";
import { openPushSettings, readPushPermission, type PushPermission } from "@/lib/push";
import { useChat } from "@/state/chat";
import { useDrawer } from "@/state/drawer";
import { useRemote } from "@/state/remote";
import { useSession } from "@/state/session";
import { useTheme, type ThemePreference } from "@/theme/ThemeProvider";
import { monoFont, pressScale, radius, spacing, typeScale } from "@/theme/tokens";

const APPEARANCE_OPTIONS = [
  { value: "system", label: "跟随系统", icon: Smartphone },
  { value: "light", label: "浅色", icon: Sun },
  { value: "dark", label: "深色", icon: Moon }
] as const;

const GATEWAY_UNLOCK_TAPS = 7;

const TITLES = {
  profile: "修改昵称",
  devices: "已配对设备",
  forget: "移除设备？",
  notifications: "推送通知",
  appearance: "外观",
  clear: "清空云端对话数据？",
  logout: "退出登录？",
  gateway: "自建网关"
} as const;

type Panel = keyof typeof TITLES;

export default function ProfileScreen() {
  const router = useRouter();
  const { theme, preference, setPreference } = useTheme();
  const { openDrawer } = useDrawer();
  const { session, logout, api } = useSession();
  const { open: openChat, refresh: refreshChats } = useChat();
  const {
    pairings, active, state, peerOnline, protocol, connect, disconnect, forget, pushState, enablePush
  } = useRemote();

  // Single modal owns all transient actions; confirmation replaces sheet contents instead of stacking.
  const [panel, setPanel] = useState<Panel | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [draft, setDraft] = useState("");
  const [forgetId, setForgetId] = useState("");
  const versionTaps = useRef({ count: 0, lastTap: 0 });
  const [permission, setPermission] = useState<PushPermission>(pushState.permission);

  const user = session?.user;
  const accountLabel = userAccountLabel(user);
  const displayName = user?.displayName || (user?.email ? user.email.split("@")[0] : accountLabel) || "Ocira";
  const version = Constants.expoConfig?.version ?? "0.1.0";
  const online = state === "connected" && peerOnline;
  const device = pairings.find((item) => item.pairingId === forgetId);
  const connecting = state === "connecting" || state === "handshaking" || state === "reconnecting";
  const connectionLabel = online ? `加密连接 v${protocol}` : connecting ? "连接中" : "离线";
  const appearance = APPEARANCE_OPTIONS.find((option) => option.value === preference) ?? APPEARANCE_OPTIONS[0];
  const pushSummary = permission === "granted"
    ? pushState.remote ? "在线和离线" : "已允许通知"
    : permission === "channel-blocked" ? "任务与审批通知已关闭"
    : permission === "denied" ? "系统已关闭通知" : "未开启";

  useEffect(() => {
    setPermission(pushState.permission);
    let revision = 0;
    const syncPermission = () => {
      const request = ++revision;
      void readPushPermission().then((result) => {
        if (request === revision) setPermission(result);
      }).catch(() => undefined);
    };
    syncPermission();
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "active") syncPermission();
    });
    return () => { revision++; subscription.remove(); };
  }, [pushState.permission]);

  const show = (next: Panel | null) => {
    if (savingRef.current) return;
    setError(null);
    if (next) setNotice(null);
    setPanel(next);
    setDraft(next === "profile" ? user?.displayName ?? "" : next === "gateway" ? api.getServerUrl() : "");
  };

  const chooseAppearance = (next: ThemePreference) => {
    setPreference(next);
    show(null);
  };

  const tapVersion = () => {
    const now = Date.now();
    const count = now - versionTaps.current.lastTap < 1200 ? versionTaps.current.count + 1 : 1;
    versionTaps.current = { count, lastTap: now };
    if (count >= GATEWAY_UNLOCK_TAPS) {
      versionTaps.current.count = 0;
      show("gateway");
    } else if (count >= 4) void Haptics.selectionAsync().catch(() => undefined);
  };

  const submit = async () => {
    if (!panel || savingRef.current || !user) return;
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      switch (panel) {
        case "profile": {
          const name = draft.trim();
          if (!name) throw new Error("请输入昵称");
          if (Array.from(name).length > 64) throw new Error("昵称不能超过 64 个字符");
          await api.updateDisplayName(name);
          break;
        }
        case "gateway":
          if (!await api.setServerUrl(draft)) {
            throw new Error(requireHttpsGateway ? "请输入有效的 HTTPS 服务器地址" : "请输入有效的 HTTP 或 HTTPS 服务器地址");
          }
          break;
        case "forget":
          if (!device) throw new Error("这台设备已不在配对列表中");
          await forget(device.pairingId);
          setPanel("devices");
          return;
        case "clear":
          await api.clearChatData();
          openChat(null);
          void Promise.all([refreshChats(), refreshChats(true)]);
          setNotice("云端对话、消息与记忆已清空");
          break;
        case "logout":
          await logout();
          break;
        case "notifications":
          if (permission === "undetermined" || (permission === "granted" && pushState.permission !== "granted")) {
            await enablePush();
            return;
          }
          await openPushSettings(permission);
          return;
        default:
          return;
      }
      setDraft("");
      setPanel(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "操作失败，请重试");
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const confirmation = panel === "forget"
    ? { action: "确认移除", message: `移除「${device?.hostName ?? "此设备"}」后，本机的配对凭证会删除。再次连接需要重新配对。` }
    : panel === "clear"
      ? { action: "永久清空", message: "所有云端会话、消息和长期记忆都将永久删除。此操作无法撤销。" }
      : panel === "logout"
        ? { action: "退出登录", message: "本机的登录信息和远程配对凭证会被清除。下次登录后需要重新配对设备。" }
        : null;

  if (!user) return <Screen><View /></Screen>;

  return (
    <Screen>
      <TopBar left={<CircleButton icon={Menu} label="打开历史与菜单" onPress={openDrawer} />} title="设置" />
      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        <Appear style={styles.stack}>
          {/* Personal Profile Card */}
          <PressableScale
            accessibilityLabel={`${displayName}，${accountLabel}，修改昵称`}
            onPress={() => show("profile")}
            scaleTo={pressScale.subtle}
            style={[styles.profileCard, { backgroundColor: theme.bgSubtle, borderColor: theme.border }]}
          >
            <View style={[styles.avatar, { backgroundColor: theme.accent }]}>
              <Text style={[styles.initial, { color: theme.accentContrast }]}>
                {Array.from(displayName)[0]?.toUpperCase()}
              </Text>
            </View>
            <View style={styles.profileCopy}>
              <Text style={[typeScale.headline, { color: theme.text }]} numberOfLines={1}>{displayName}</Text>
              <Text style={[typeScale.footnote, { color: theme.textSecondary }]} numberOfLines={1}>{accountLabel}</Text>
            </View>
            <View style={[styles.editBadge, { backgroundColor: theme.bgHover }]}>
              <Pencil size={15} color={theme.textSecondary} strokeWidth={1.9} />
            </View>
          </PressableScale>

          {notice ? <Banner tone="green" text={notice} onDismiss={() => setNotice(null)} /> : null}

          {/* Section 1: Desktop Connection */}
          <View style={styles.groupBlock}>
            <SectionLabel style={styles.groupLabel}>桌面连接</SectionLabel>
            <View style={[styles.groupCard, { backgroundColor: theme.bgSubtle, borderColor: theme.border }]}>
              {active ? (
                <ListRow
                  dotColor={online ? theme.green : connecting ? theme.amber : theme.textTertiary}
                  dotPulse={online}
                  title={active.hostName}
                  subtitle={`${active.platform} · ${online ? "已连接" : connecting ? "连接中" : "离线"}`}
                  hideBorder={false}
                  right={
                    online ? (
                      <View style={[styles.protoBadge, { backgroundColor: theme.greenBg }]}>
                        <Text style={[styles.protoText, { color: theme.green }]}>E2EE v{protocol}</Text>
                      </View>
                    ) : undefined
                  }
                  onPress={() => show("devices")}
                />
              ) : null}
              {pairings.length > 0 ? (
                <ListRow
                  icon={Laptop}
                  title="管理已配对设备"
                  time={`${pairings.length} 台`}
                  hideBorder={false}
                  chevron
                  accessibilityLabel={`管理已配对设备，${pairings.length} 台`}
                  onPress={() => show("devices")}
                />
              ) : null}
              <ListRow
                icon={QrCode}
                title={pairings.length > 0 ? "扫码配对新的桌面端" : "扫码配对桌面端"}
                subtitle={pairings.length === 0 ? "连接电脑以远程派发任务和处理审批" : undefined}
                hideBorder
                chevron
                onPress={() => router.push("/pair")}
              />
            </View>
          </View>

          {/* Section 2: Preferences & Experience */}
          <View style={styles.groupBlock}>
            <SectionLabel style={styles.groupLabel}>偏好与体验</SectionLabel>
            <View style={[styles.groupCard, { backgroundColor: theme.bgSubtle, borderColor: theme.border }]}>
              <ListRow
                icon={appearance.icon}
                title="外观"
                time={appearance.label}
                hideBorder={false}
                chevron
                accessibilityLabel={`外观，${appearance.label}`}
                onPress={() => show("appearance")}
              />
              <ListRow
                icon={Bell}
                title="推送通知"
                time={pushSummary}
                hideBorder
                chevron
                accessibilityLabel={`推送通知，${pushSummary}`}
                onPress={() => show("notifications")}
              />
            </View>
          </View>

          {/* Section 3: Data & Privacy */}
          <View style={styles.groupBlock}>
            <SectionLabel style={styles.groupLabel}>数据与隐私</SectionLabel>
            <View style={[styles.groupCard, { backgroundColor: theme.bgSubtle, borderColor: theme.border }]}>
              <ListRow
                icon={Brain}
                title="记忆管理"
                hideBorder={false}
                chevron
                onPress={() => router.push("/memories")}
              />
              <ListRow
                icon={Trash2}
                title="清空云端对话数据"
                hideBorder
                chevron
                onPress={() => show("clear")}
              />
            </View>
          </View>

          {/* Isolated Destructive Card */}
          <View style={[styles.groupCard, styles.dangerBlock, { backgroundColor: theme.bgSubtle, borderColor: theme.border }]}>
            <ListRow
              icon={LogOut}
              title="退出登录"
              hideBorder
              destructive
              onPress={() => show("logout")}
            />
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

      <Sheet
        visible={panel !== null}
        dismissible={!saving}
        onClose={() => show(null)}
        title={panel ? TITLES[panel] : ""}
      >
        <ScrollView key={panel} contentContainerStyle={styles.sheetBody} keyboardShouldPersistTaps="handled">
          {error ? <Banner text={error} tone="red" onDismiss={() => setError(null)} /> : null}
          {panel === "profile" ? (
            <>
              <Field
                label="显示名称"
                value={draft}
                autoFocus
                editable={!saving}
                maxLength={128}
                onChangeText={(value) => { setDraft(value); setError(null); }}
                placeholder="输入 1–64 个字符"
                returnKeyType="done"
                onSubmitEditing={() => void submit()}
              />
              <Button label="保存昵称" loading={saving} disabled={!draft.trim()} onPress={() => void submit()} />
            </>
          ) : null}
          {panel === "gateway" ? (
            <>
              <Field
                label="服务器地址"
                value={draft}
                editable={!saving}
                autoCapitalize="none"
                autoCorrect={false}
                onChangeText={(value) => { setDraft(value); setError(null); }}
                keyboardType="url"
                placeholder="https://gateway.example.com"
              />
              <Text style={[typeScale.footnote, { color: theme.textSecondary }]}>
                切换网关会退出当前账号并清空本机配对。请只使用你信任的服务器。
              </Text>
              <Button
                label="切换并重新登录"
                loading={saving}
                disabled={!draft.trim() || draft.trim() === api.getServerUrl()}
                onPress={() => void submit()}
              />
            </>
          ) : null}
          {panel === "appearance" ? APPEARANCE_OPTIONS.map((option) => (
            <ListRow
              key={option.value}
              title={option.label}
              icon={option.icon}
              hideBorder
              selected={preference === option.value}
              right={preference === option.value ? <Check size={19} color={theme.text} /> : undefined}
              onPress={() => chooseAppearance(option.value)}
            />
          )) : null}
          {panel === "notifications" ? (
            <>
              <Text style={[typeScale.body, { color: theme.text }]}>
                {permission === "channel-blocked" ? "系统已关闭「任务与审批」通知渠道。请在系统设置中重新开启，才能收到任务进度和审批提醒。" :
                  permission === "denied" ? "通知权限已关闭。请在系统设置中允许 Ocira 发送通知。" :
                  permission === "granted" ? pushState.remote ? "可以接收在线与离线通知。" : "系统允许发送通知。离线提醒还需要桌面端连接和推送配置。" :
                  "收到待审批请求或任务结束时，Ocira 可以通知你。"}
              </Text>
              {permission === "granted" && pushState.remoteMessage ? (
                <Text style={[typeScale.footnote, { color: theme.textSecondary }]}>{pushState.remoteMessage}</Text>
              ) : null}
              {!active && permission !== "denied" && permission !== "channel-blocked" ? (
                <Button
                  label={pairings.length ? "选择桌面端" : "配对桌面端"}
                  icon={Laptop}
                  onPress={() => {
                    show(pairings.length ? "devices" : null);
                    if (!pairings.length) router.push("/pair");
                  }}
                />
              ) : (
                <Button
                  label={
                    permission === "channel-blocked" ? "打开任务与审批通知设置" :
                    permission === "undetermined" ? "允许通知" :
                    permission === "granted" && pushState.permission !== "granted" ? "更新通知权限" : "打开系统设置"
                  }
                  icon={Bell}
                  loading={saving}
                  onPress={() => void submit()}
                />
              )}
            </>
          ) : null}
          {panel === "devices" ? (
            <>
              {pairings.map((pairing) => {
                const isActive = pairing.pairingId === active?.pairingId;
                return (
                  <View
                    key={pairing.pairingId}
                    style={[styles.deviceCard, { backgroundColor: theme.bgSubtle, borderColor: theme.border }]}
                  >
                    <View style={styles.deviceHead}>
                      <StatusDot
                        color={isActive && online ? theme.green : isActive && connecting ? theme.amber : theme.textTertiary}
                        pulse={isActive && online}
                        size={8}
                      />
                      <View style={styles.profileCopy}>
                        <Text style={[typeScale.body, { color: theme.text, fontWeight: "600" }]} numberOfLines={1}>
                          {pairing.hostName}
                        </Text>
                        <Text style={[typeScale.caption, { color: theme.textSecondary }]} numberOfLines={1}>
                          {pairing.platform} · {isActive ? connectionLabel : `配对于 ${formatRelativeTime(pairing.pairedAt)}`}
                        </Text>
                      </View>
                    </View>
                    <View style={styles.deviceActions}>
                      {isActive && online ? (
                        <Button
                          label="断开连接"
                          size="sm"
                          variant="secondary"
                          accessibilityLabel={`断开 ${pairing.hostName}`}
                          onPress={disconnect}
                          style={styles.flex}
                        />
                      ) : (
                        <Button
                          label={isActive ? (connecting ? "连接中" : "重新连接") : "连接"}
                          size="sm"
                          disabled={isActive && connecting}
                          variant="secondary"
                          accessibilityLabel={`连接 ${pairing.hostName}`}
                          onPress={() => connect(pairing)}
                          style={styles.flex}
                        />
                      )}
                      <Button
                        label="移除"
                        size="sm"
                        variant="ghost"
                        accessibilityLabel={`移除 ${pairing.hostName}`}
                        onPress={() => { setForgetId(pairing.pairingId); show("forget"); }}
                      />
                    </View>
                  </View>
                );
              })}
              <Button label="配对新的桌面端" icon={QrCode} onPress={() => { show(null); router.push("/pair"); }} />
            </>
          ) : null}
          {confirmation ? (
            <>
              <Text style={[typeScale.body, { color: theme.text }]}>{confirmation.message}</Text>
              <Button label={confirmation.action} variant="danger" loading={saving} onPress={() => void submit()} />
              <Button label="取消" disabled={saving} variant="ghost" onPress={() => show(panel === "forget" ? "devices" : null)} />
            </>
          ) : null}
        </ScrollView>
      </Sheet>
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: {
    width: "100%",
    maxWidth: 640,
    alignSelf: "center",
    paddingHorizontal: spacing.l,
    paddingTop: spacing.s,
    paddingBottom: spacing.xxl
  },
  stack: { gap: spacing.m },
  profileCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.m,
    padding: spacing.l,
    borderRadius: radius.l,
    borderWidth: StyleSheet.hairlineWidth
  },
  avatar: {
    width: 50,
    height: 50,
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center"
  },
  initial: { fontSize: 21, fontWeight: "600" },
  profileCopy: { flex: 1, minWidth: 0, gap: 2 },
  editBadge: {
    width: 34,
    height: 34,
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center"
  },
  groupBlock: { gap: spacing.xs },
  groupLabel: { marginTop: spacing.xs, marginBottom: 2, paddingHorizontal: 4 },
  groupCard: {
    borderRadius: radius.l,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.m,
    overflow: "hidden"
  },
  protoBadge: {
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: radius.xs
  },
  protoText: {
    fontFamily: monoFont,
    fontSize: 11,
    fontWeight: "600"
  },
  dangerBlock: {
    marginTop: spacing.xs
  },
  version: { paddingVertical: spacing.l, alignItems: "center" },
  sheetBody: { paddingHorizontal: spacing.l, paddingBottom: spacing.l, gap: spacing.m },
  deviceCard: {
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.m,
    gap: spacing.m
  },
  deviceHead: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.m
  },
  deviceActions: {
    flexDirection: "row",
    gap: spacing.s,
    alignItems: "center"
  }
});
