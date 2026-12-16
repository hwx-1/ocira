import { requireHttpsGateway } from "@/lib/cloud-api";
import Constants from "expo-constants";
import * as Haptics from "expo-haptics";
import { useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, ScrollView, StyleSheet, Text, View } from "react-native";
import {
  Bell, Brain, ChartNoAxesColumn, Check, Laptop, LogOut, Menu, Moon,
  Pencil, QrCode, RefreshCw, Smartphone, Sun, Trash2
} from "lucide-react-native";
import { CircleButton, ListRow, SectionLabel, TopBar } from "@/components/ChatChrome";
import { Appear, Banner, Button, Field, IconButton, PressableScale, Screen, Sheet } from "@/components/ui";
import { formatRelativeTime } from "@/lib/format";
import { openPushSettings, readPushPermission, type PushPermission } from "@/lib/push";
import type { ChatBillingOverview } from "@/lib/types";
import { useChat } from "@/state/chat";
import { useDrawer } from "@/state/drawer";
import { useRemote } from "@/state/remote";
import { useSession } from "@/state/session";
import { useTheme, type ThemePreference } from "@/theme/ThemeProvider";
import { pressScale, radius, spacing, typeScale } from "@/theme/tokens";

const APPEARANCE_OPTIONS = [
  { value: "system", label: "跟随系统", icon: Smartphone },
  { value: "light", label: "浅色", icon: Sun },
  { value: "dark", label: "深色", icon: Moon }
] as const;
const GATEWAY_UNLOCK_TAPS = 7;
const TITLES = {
  profile: "修改昵称",
  usage: "用量与套餐",
  devices: "已配对设备",
  forget: "移除设备？",
  notifications: "推送通知",
  appearance: "外观",
  clear: "清空云端对话数据？",
  logout: "退出登录？",
  gateway: "自建网关"
} as const;
type Panel = keyof typeof TITLES;

function formatMetric(value: number | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? value.toLocaleString("zh-CN") : "—";
}

export default function ProfileScreen() {
  const router = useRouter();
  const { theme, preference, setPreference } = useTheme();
  const { openDrawer } = useDrawer();
  const { session, logout, api } = useSession();
  const { open: openChat, refresh: refreshChats } = useChat();
  const {
    pairings, active, state, peerOnline, protocol, connect, disconnect, forget, pushState, enablePush
  } = useRemote();

  // A single modal owns all transient actions. Drilling into a device confirmation
  // replaces the sheet contents instead of presenting another iOS modal on top.
  const [panel, setPanel] = useState<Panel | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [draft, setDraft] = useState("");
  const [forgetId, setForgetId] = useState("");
  const [overview, setOverview] = useState<ChatBillingOverview | null>(null);
  const [usageState, setUsageState] = useState<"loading" | "ready" | "error">("loading");
  const overviewRequest = useRef(0);
  const versionTaps = useRef({ count: 0, lastTap: 0 });
  const [permission, setPermission] = useState<PushPermission>(pushState.permission);

  const user = session?.user;
  const displayName = user?.displayName || user?.email.split("@")[0] || "Ocira";
  const version = Constants.expoConfig?.version ?? "0.1.0";
  const online = state === "connected" && peerOnline;
  const device = pairings.find((item) => item.pairingId === forgetId);
  const connecting = state === "connecting" || state === "handshaking" || state === "reconnecting";
  const connectionLabel = online ? `加密连接 v${protocol}` : connecting ? "连接中" : "离线";
  const deviceSummary = active
    ? `${active.hostName} · ${connectionLabel}`
    : pairings.length ? `${pairings.length} 台已配对` : "扫码或粘贴配对链接";
  const appearance = APPEARANCE_OPTIONS.find((option) => option.value === preference) ?? APPEARANCE_OPTIONS[0];
  const pushSummary = permission === "granted"
    ? pushState.remote ? "在线和离线" : "已允许通知"
    : permission === "channel-blocked" ? "任务与审批通知已关闭"
    : permission === "denied" ? "系统已关闭通知" : "未开启";

  const loadOverview = useCallback(async () => {
    const requestId = ++overviewRequest.current;
    if (!user?.id) return;
    setUsageState("loading");
    try {
      const result = await api.fetchBillingOverview();
      if (requestId !== overviewRequest.current) return;
      setOverview(result);
      setUsageState("ready");
    } catch {
      if (requestId === overviewRequest.current) setUsageState("error");
    }
  }, [api, user?.id]);

  useEffect(() => {
    setOverview(null);
    void loadOverview();
    return () => { overviewRequest.current += 1; };
  }, [loadOverview]);

  useEffect(() => {
    setPermission(pushState.permission);
    // Returning from the OS settings may change authorization without a reconnect.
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

  // Keep the existing advanced gateway gesture, but require consecutive taps.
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
          if (!await api.setServerUrl(draft)) throw new Error(requireHttpsGateway ? "请输入有效的 HTTPS 服务器地址" : "请输入有效的 HTTP 或 HTTPS 服务器地址");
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

  // The root navigator handles the signed-out route; don't render dead actions while it transitions.
  if (!user) return <Screen><View /></Screen>;

  return (
    <Screen>
      <TopBar left={<CircleButton icon={Menu} label="打开历史与菜单" onPress={openDrawer} />} title="设置" />
      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        <Appear>
          <PressableScale
            accessibilityLabel={`${displayName}，${user.email}，修改昵称`}
            onPress={() => show("profile")}
            scaleTo={pressScale.subtle}
            style={styles.profile}
          >
            <View style={[styles.avatar, { backgroundColor: theme.accent }]}>
              <Text style={[styles.initial, { color: theme.accentContrast }]}>
                {Array.from(displayName)[0]?.toUpperCase()}
              </Text>
            </View>
            <View style={styles.profileCopy}>
              <Text style={[typeScale.headline, { color: theme.text }]} numberOfLines={1}>{displayName}</Text>
              <Text style={[typeScale.footnote, { color: theme.textSecondary }]} numberOfLines={1}>{user.email}</Text>
            </View>
            <Pencil size={17} color={theme.textSecondary} strokeWidth={1.8} />
          </PressableScale>
          {notice ? <Banner tone="green" text={notice} onDismiss={() => setNotice(null)} /> : null}
          <SectionLabel>偏好与设备</SectionLabel>
          <ListRow icon={appearance.icon} title="外观" time={appearance.label} hideBorder chevron
            accessibilityLabel={`外观，${appearance.label}`} onPress={() => show("appearance")} />
          <ListRow icon={Bell} title="推送通知" time={pushSummary} hideBorder chevron
            accessibilityLabel={`推送通知，${pushSummary}`} onPress={() => show("notifications")} />
          <ListRow icon={Laptop} title="已配对设备" subtitle={deviceSummary} hideBorder chevron
            accessibilityLabel={`已配对设备，${deviceSummary}`} onPress={() => pairings.length ? show("devices") : router.push("/pair")} />
          <SectionLabel>账号与数据</SectionLabel>
          <ListRow icon={ChartNoAxesColumn} title="用量与套餐" hideBorder chevron
            subtitle={overview ? `${overview.plan.name} · 剩余 ${formatMetric(overview.balance)} 算力点` : undefined}
            onPress={() => show("usage")} />
          <ListRow icon={Brain} title="记忆管理" chevron hideBorder onPress={() => router.push("/memories")} />
          <ListRow icon={Trash2} title="清空云端对话数据" hideBorder chevron onPress={() => show("clear")} />
          <ListRow icon={LogOut} title="退出登录" hideBorder destructive onPress={() => show("logout")} />
          <PressableScale
            accessibilityLabel={`Ocira ${version}`}
            accessibilityHint="连续点击七次可打开自建网关设置"
            onPress={tapVersion}
            style={styles.version}
          >
            <Text style={[typeScale.caption, { color: theme.textSecondary }]}>Ocira {version}</Text>
          </PressableScale>
        </Appear>
      </ScrollView>

      <Sheet
        visible={panel !== null}
        dismissible={!saving}
        onClose={() => show(null)}
        title={panel ? TITLES[panel] : ""}
        right={panel === "usage" ? (
          <IconButton icon={RefreshCw} label="刷新用量" disabled={usageState === "loading"} onPress={() => void loadOverview()} />
        ) : undefined}
      >
        <ScrollView key={panel} contentContainerStyle={styles.sheetBody} keyboardShouldPersistTaps="handled">
          {error ? <Banner text={error} tone="red" onDismiss={() => setError(null)} /> : null}
          {panel === "profile" ? (
            <>
              <Field
                label="显示名称" value={draft} autoFocus editable={!saving} maxLength={128}
                onChangeText={(value) => { setDraft(value); setError(null); }}
                placeholder="输入 1–64 个字符" returnKeyType="done" onSubmitEditing={() => void submit()}
              />
              <Button label="保存昵称" loading={saving} disabled={!draft.trim()} onPress={() => void submit()} />
            </>
          ) : null}
          {panel === "gateway" ? (
            <>
              <Field
                label="服务器地址" value={draft} editable={!saving} autoCapitalize="none" autoCorrect={false}
                onChangeText={(value) => { setDraft(value); setError(null); }}
                keyboardType="url" placeholder="https://gateway.example.com"
              />
              <Text style={[typeScale.footnote, { color: theme.textSecondary }]}>
                切换网关会退出当前账号并清空本机配对。请只使用你信任的服务器。
              </Text>
              <Button label="切换并重新登录" loading={saving} disabled={!draft.trim() || draft.trim() === api.getServerUrl()}
                onPress={() => void submit()} />
            </>
          ) : null}
          {panel === "appearance" ? APPEARANCE_OPTIONS.map((option) => (
            <ListRow key={option.value} title={option.label} icon={option.icon} hideBorder
              selected={preference === option.value}
              right={preference === option.value ? <Check size={20} color={theme.text} /> : undefined}
              onPress={() => chooseAppearance(option.value)} />
          )) : null}
          {panel === "usage" ? (
            <>
              {usageState === "error" ? <Banner tone="amber" text="无法更新用量，请点击右上角重试。" /> : null}
              {usageState === "loading" ? <Text style={[typeScale.body, { color: theme.textSecondary }]}>正在更新用量…</Text> : null}
              {overview ? [
                ["当前套餐", overview.plan.name],
                ["剩余算力点", formatMetric(overview.balance)],
                ["近 30 天请求", formatMetric(overview.usage30d.requests)],
                ["近 30 天消耗", formatMetric(overview.usage30d.credits)]
              ].map(([label, value]) => (
                <View style={styles.metric} key={label}>
                  <Text style={[typeScale.callout, { color: theme.textSecondary }]}>{label}</Text>
                  <Text style={[styles.metricValue, { color: theme.text }]}>{value}</Text>
                </View>
              )) : null}
            </>
          ) : null}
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
                <Button label={pairings.length ? "选择桌面端" : "配对桌面端"} icon={Laptop}
                  onPress={() => {
                    show(pairings.length ? "devices" : null);
                    if (!pairings.length) router.push("/pair");
                  }} />
              ) : (
                <Button label={permission === "channel-blocked" ? "打开任务与审批通知设置" :
                  permission === "undetermined" ? "允许通知" :
                  permission === "granted" && pushState.permission !== "granted" ? "更新通知权限" : "打开系统设置"}
                  icon={Bell} loading={saving} onPress={() => void submit()} />
              )}
            </>
          ) : null}
          {panel === "devices" ? (
            <>
              {pairings.map((pairing) => {
                const isActive = pairing.pairingId === active?.pairingId;
                return (
                  <View key={pairing.pairingId} style={styles.device}>
                    <ListRow icon={Laptop} iconColor={isActive && online ? theme.green : theme.textSecondary}
                      title={pairing.hostName} hideBorder
                      subtitle={`${pairing.platform} · ${isActive ? connectionLabel : `配对于 ${formatRelativeTime(pairing.pairedAt)}`}`} />
                    <View style={styles.deviceActions}>
                      {isActive && online ? (
                        <Button label="断开连接" variant="secondary" accessibilityLabel={`断开 ${pairing.hostName}`} onPress={disconnect} />
                      ) : (
                        <Button label={isActive ? (connecting ? "连接中" : "重新连接") : "连接"}
                          disabled={isActive && connecting} variant="secondary"
                          accessibilityLabel={`连接 ${pairing.hostName}`}
                          onPress={() => connect(pairing)} />
                      )}
                      <Button label="移除" variant="ghost" accessibilityLabel={`移除 ${pairing.hostName}`}
                        onPress={() => { setForgetId(pairing.pairingId); show("forget"); }} />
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
  content: { width: "100%", maxWidth: 640, alignSelf: "center", paddingHorizontal: spacing.xl, paddingBottom: spacing.xxl },
  profile: { flexDirection: "row", alignItems: "center", gap: spacing.m, paddingVertical: spacing.l },
  avatar: { width: 50, height: 50, borderRadius: radius.pill, alignItems: "center", justifyContent: "center" },
  initial: { fontSize: 21, fontWeight: "600" },
  profileCopy: { flex: 1, minWidth: 0, gap: spacing.xs },
  version: { paddingVertical: spacing.xl, alignItems: "center" },
  sheetBody: { paddingHorizontal: spacing.l, paddingBottom: spacing.l, gap: spacing.m },
  metric: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: spacing.m, paddingVertical: spacing.s },
  metricValue: { ...typeScale.body, fontWeight: "600", flexShrink: 1, fontVariant: ["tabular-nums"] },
  device: { gap: spacing.xs },
  deviceActions: { flexDirection: "row", flexWrap: "wrap", gap: spacing.s, alignItems: "center" }
});
