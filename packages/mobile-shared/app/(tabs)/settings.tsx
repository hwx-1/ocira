import { useSheetExit } from "@/navigation/useSheetExit";
import { requireHttpsGateway } from "@/network/cloud-api";
import { retainPairingsOnLogout } from "@/remote/pairings";
import Constants from "expo-constants";
import * as Haptics from "expo-haptics";
import { useRouter } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { AppState, ScrollView, StyleSheet, Text, View } from "react-native";
import {
  Bell,
  Laptop, Search, Lock, Monitor, Wifi, UsersRound, ShieldCheck, Send,
  LogOut,
  Trash2
} from "lucide-react-native";
import { SettingsOverview } from "@/account/SettingsOverview";
import { Scan } from "@/components/OciraIcons";
import type { ChatBillingOverview } from "@/lib/types";
import { CircleButton, ListRow, PageHeader } from "@/components/ChatChrome";
import { Banner, Button, Field, Screen, Sheet, StatusDot } from "@/components/ui";
import { formatRelativeTime } from "@/lib/format";
import { userAccountLabel } from "@/account/login-flow";
import { notifyLocal, openPushSettings, readPushPermission, type PushPermission } from "@/notifications/push";
import { useChat } from "@/state/chat";
import { useDrawer } from "@/state/drawer";
import { useRemote } from "@/state/remote";
import { useSession } from "@/state/session";
import { useTheme } from "@/theme/ThemeProvider";
import { radius, spacing, typeScale } from "@/theme/tokens";

const GATEWAY_UNLOCK_TAPS = 7;

const TITLES = {
  search: "搜索设置", device: "设备详情", access: "当前连接权限", disconnect: "断开连接？", permission: "允许通知", groupAlerts: "群聊通知",
  profile: "修改昵称",
  usage: "用量与套餐",
  devices: "已配对设备",
  forget: "移除设备？",
  notifications: "推送通知",
  account: "账号与数据",
  clear: "清空云端对话数据？",
  logout: "退出登录？",
  gateway: "自建网关"
} as const;

type Panel = keyof typeof TITLES;
const PANEL_ART = {
  search: "account", device: "device", access: "privacy", disconnect: "warning", permission: "alert", groupAlerts: "team",
  profile: "edit", usage: "usage", devices: "device", forget: "warning", notifications: "alert",
  account: "account", clear: "warning", logout: "warning", gateway: "privacy"
} as const;

export default function ProfileScreen() {
  const router = useRouter();
  const { theme } = useTheme();
  const { openDrawer } = useDrawer();
  const { session, logout, api } = useSession();
  const { open: openChat, refresh: refreshChats } = useChat();
  const {
    pairings, pairingWarning, retryPairings, active, state, peerOnline, protocol, capabilities, connect, disconnect, forget, pushState, enablePush
  } = useRemote();

  // Single modal owns all transient actions; confirmation replaces sheet contents instead of stacking.
  const [panel, setPanel] = useState<Panel | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [draft, setDraft] = useState("");
  const [testResult, setTestResult] = useState("");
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
  const hasDevices = pairings.length > 0;
  const deviceWarning = retainPairingsOnLogout ? pairingWarning : null;
  const deviceStatus = active ? (online ? "已连接" : connecting ? "连接中" : "离线")
    : hasDevices ? `${pairings.length} 台已配对` : deviceWarning ? "重试读取" : "扫码配对";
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

  const [usage, setUsage] = useState<ChatBillingOverview | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (panel !== "usage") return;
    let current = true;
    void api.fetchBillingOverview().then(data => {
      if (current) setUsage(data);
    }).catch(err => {
      if (current) setError(err instanceof Error ? err.message : "暂时无法读取用量");
    });
    return () => { current = false; };
  }, [api, panel, retry]);

  const show = (next: Panel | null) => {
    if (savingRef.current) return;
    setError(null);
    if (next) setNotice(null);
    setUsage(null);
    setPanel(next);
    setTestResult("");
    setDraft(next === "profile" ? user?.displayName ?? "" : next === "gateway" ? api.getServerUrl() : "");
  };

  const deviceExit = useSheetExit(() => show(null));
  const pair = () => deviceExit.leave(() => router.push("/pair"));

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
        case "permission":
          await openPushSettings(permission);
          setPanel("notifications");
          return;
        case "disconnect":
          if (device?.pairingId === active?.pairingId) disconnect();
          setPanel("devices");
          return;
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

  const currentDevice = !!device && device.pairingId === active?.pairingId;
  const parent: Partial<Record<Panel, Panel>> = {
    forget: theme.monochrome ? "device" : "devices", disconnect: "device", access: "device", device: "devices",
    groupAlerts: "notifications", permission: "notifications", clear: "account", logout: "account"
  };
  const previous = panel ? parent[panel] : undefined;
  const confirmation = panel === "disconnect" ? { action: "断开连接", message: "保留这台电脑的配对记录，稍后可以重新连接。" }
    : panel === "permission" ? { action: "打开系统设置", message: "请在系统设置中允许 Ocira 发送通知，以便及时处理审批。" }
    : panel === "forget"
    ? { action: "确认移除", message: `移除「${device?.hostName ?? "此设备"}」后，本机的配对凭证会删除。再次连接需要重新配对。` }
    : panel === "clear"
      ? { action: "永久清空", message: "所有云端会话、消息和长期记忆都将永久删除。此操作无法撤销。" }
      : panel === "logout"
        ? { action: "退出登录", message: retainPairingsOnLogout
          ? "将断开桌面连接，并在本机保留配对。用同一账号登录原网关后可恢复设备。"
          : "本机的登录信息和远程配对凭证会被清除。下次登录后需要重新配对设备。" }
        : null;

  if (!user) return <Screen><View /></Screen>;

  return (
    <Screen>
      <PageHeader title="设置" onMenu={openDrawer} right={theme.monochrome && <CircleButton icon={Search} label="搜索设置" onPress={() => show("search")} />} />
      <SettingsOverview displayName={displayName} accountLabel={accountLabel} version={version}
        notice={notice} dismissNotice={() => setNotice(null)} tapVersion={tapVersion} show={show}
        host={active?.hostName} deviceStatus={deviceStatus} pushSummary={pushSummary}
        deviceColor={online ? theme.green : connecting ? theme.amber : hasDevices ? theme.textSecondary : theme.accent}
        openDevices={() => hasDevices || deviceWarning ? show("devices") : router.push("/pair")}
        openMemories={() => router.push("/memories")} />

      <Sheet art={panel ? PANEL_ART[panel] : "account"} centered={!!confirmation} page={panel === "device" || panel === "search"}
        visible={panel !== null} onDismiss={deviceExit.onDismiss}
        onBack={previous ? () => show(previous) : undefined}
        dismissible={!saving}
        onClose={() => show(null)}
        title={panel === "device" && device ? device.hostName : panel ? TITLES[panel] : ""}
      >
        <ScrollView key={panel} contentContainerStyle={styles.sheetBody} keyboardShouldPersistTaps="handled">
          {error ? <Banner text={error} tone="red" onDismiss={() => setError(null)} /> : null}
          {panel === "search" && <>
            <Field placeholder="搜索设置" icon={Search} value={draft} onChangeText={setDraft} autoFocus clearButtonMode="while-editing" />
            {([
              ["修改昵称", () => show("profile")], ["外观 · 跟随系统、白色、黑色", () => show(null)],
              ["桌面连接", () => hasDevices ? show("devices") : pair()], ["推送通知", () => show("notifications")],
              ["群聊通知", () => show("groupAlerts")], ["用量与套餐", () => show("usage")],
              ["记忆管理", () => deviceExit.leave(() => router.push("/memories"))], ["账号与数据", () => show("account")],
              ["退出登录", () => show("logout")]
            ] as const).filter(([label]) => label.includes(draft.trim())).map(([title, onPress]) =>
              <ListRow key={title} title={title} onPress={onPress} chevron hideBorder={false} />)}
          </>}
          {panel === "device" && device && <>
            <ListRow title="设备类型" icon={Laptop} time={device.platform} hideBorder={false} />
            <ListRow title="当前状态" icon={Wifi} time={currentDevice ? connectionLabel : "未连接"} hideBorder={false} />
            <ListRow title="配对时间" icon={Lock} time={formatRelativeTime(device.pairedAt)} hideBorder={false} />
            {currentDevice && online ? <>
              <ListRow title="群聊权限" icon={UsersRound} chevron hideBorder={false} onPress={() => show("access")}
                time={capabilities.includes("remote.groups.send.v1") ? "可发送" : capabilities.includes("remote.groups.read.v1") ? "只读" : "未开放"} />
              <ListRow title="电脑屏幕" icon={Monitor} chevron onPress={() => deviceExit.leave(() => router.push("/computer"))} />
              <Button label="断开连接" variant="secondary" onPress={() => show("disconnect")} />
            </> : <Button label={currentDevice && connecting ? "连接中" : "连接设备"} disabled={currentDevice && connecting}
              onPress={() => connect(device)} />}
            <Button label="移除设备" variant="danger" onPress={() => show("forget")} />
          </>}
          {panel === "access" && <>
            {[["查看群聊","read"],["发送消息","send"],["处理决策","decide"],["管理群聊和计划","manage"]].map(([label,key]) =>
              <ListRow key={key} title={label} hideBorder={false} time={!currentDevice || !online ? "未连接" : capabilities.includes("remote.groups." + key + ".v1") ? "已允许" : "未开放"} />)}
            <Text style={[typeScale.footnote, { color: theme.textSecondary }]}>权限由电脑上的连接设置管理。修改后请重新连接。</Text>
          </>}
          {panel === "groupAlerts" && <>
            <Text style={[typeScale.body, { color: theme.textSecondary }]}>打开群资料中的「群通知」，可为每个群选择全部消息、仅提及我或静音。</Text>
            <Button label="选择群聊" onPress={() => deviceExit.leave(() => router.push("/(tabs)/groups"))} />
          </>}
          {panel === "usage" && (usage ? (
            <View>
              <View style={[styles.balance, { backgroundColor: theme.monochrome ? theme.bgSubtle : theme.mode === "dark" ? "#1A1A1A" : "#111111" }]}>
                <View style={styles.profileCopy}>
                  <Text style={[typeScale.footnote, { color: theme.monochrome ? theme.textSecondary : "#D4D4D8" }]}>剩余积分</Text>
                  <Text style={[typeScale.largeTitle, { color: theme.monochrome ? theme.text : "#FFF" }]}>{usage.balance.toLocaleString()}</Text>
                </View>
                <View style={styles.planName}>
                  <Text style={[typeScale.footnote, { color: theme.monochrome ? theme.textSecondary : "#D4D4D8" }]}>当前套餐</Text>
                  <Text style={[typeScale.headline, { color: theme.monochrome ? theme.text : "#FFDC78" }]}>{usage.plan.name}</Text>
                </View>
              </View>
              <ListRow title="近 30 天请求" time={usage.usage30d.requests.toLocaleString() + " 次"} hideBorder={false} />
              <ListRow title="近 30 天消耗" time={usage.usage30d.credits.toLocaleString() + " 积分"} />
            </View>
          ) : error ? (
            <Button variant="secondary" label="重新加载用量" onPress={() => { setError(null); setRetry(value => value + 1); }} />
          ) : <Text accessibilityLiveRegion="polite" style={[typeScale.body, { color: theme.textSecondary }]}>正在读取用量…</Text>)}
          {panel === "profile" ? (
            <>
              <Field
                label="显示名称"
                hint={`${Array.from(draft.trim()).length} / 64`}
                value={draft}
                autoFocus
                editable={!saving}
                maxLength={128}
                onChangeText={(value) => { setDraft(value); setError(null); }}
                placeholder="输入 1–64 个字符"
                returnKeyType="done"
                onSubmitEditing={() => void submit()}
              />
              <Button label="保存昵称" loading={saving} disabled={!draft.trim() || Array.from(draft.trim()).length > 64} onPress={() => void submit()} />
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
                {retainPairingsOnLogout
                  ? "切换网关会退出当前账号。已配对设备仅在原网关和原账号下可用。请只使用你信任的服务器。"
                  : "切换网关会退出当前账号并清空本机配对。请只使用你信任的服务器。"}
              </Text>
              <Button
                label="切换并重新登录"
                loading={saving}
                disabled={!draft.trim() || draft.trim() === api.getServerUrl()}
                onPress={() => void submit()}
              />
            </>
          ) : null}
          {panel === "account" ? (
            <View>
              <View style={[styles.plan, { backgroundColor: theme.bgSubtle }]}>
                <Text style={[typeScale.headline, { color: theme.text }]}>{displayName}</Text>
                {accountLabel && accountLabel !== displayName ? (
                  <Text selectable style={[typeScale.callout, { color: theme.textSecondary }]}>{accountLabel}</Text>
                ) : null}
              </View>
              <ListRow
                icon={LogOut}
                title="退出登录"
                subtitle={retainPairingsOnLogout ? "断开连接，保留本机的桌面配对" : "移除本机的登录信息和配对凭证"}
                chevron
                hideBorder={false}
                onPress={() => show("logout")}
              />
              <ListRow
                icon={Trash2}
                title="清空云端对话数据"
                subtitle="永久删除所有云端对话、消息和记忆"
                destructive
                chevron
                onPress={() => show("clear")}
              />
            </View>
          ) : null}
          {panel === "notifications" ? (
            <>
              <View style={[styles.notification, { backgroundColor: permission === "granted" ? theme.greenBg : theme.amberBg }]}>
                <StatusDot color={permission === "granted" ? theme.green : theme.amber} />
                <Text style={[typeScale.callout, { color: theme.text, fontWeight: "600", flex: 1 }]}>{pushSummary}</Text>
              </View>
              <Text style={[typeScale.callout, { color: theme.textSecondary }]}>
                {permission === "channel-blocked" ? "系统已关闭「任务与审批」通知渠道。请在系统设置中重新开启，才能收到任务进度和审批提醒。" :
                  permission === "denied" ? "通知权限已关闭。请在系统设置中允许 Ocira 发送通知。" :
                  permission === "granted" ? pushState.remote ? "可以接收在线与离线通知。" : "系统允许发送通知。离线提醒还需要桌面端连接和推送配置。" :
                  "收到待审批请求或任务结束时，Ocira 可以通知你。"}
              </Text>
              {permission === "granted" && pushState.remoteMessage ? (
                <Text style={[typeScale.footnote, { color: theme.textSecondary }]}>{pushState.remoteMessage}</Text>
              ) : null}
              {theme.monochrome && <>
                <ListRow title="系统通知权限" icon={ShieldCheck} time={pushSummary} chevron onPress={() => {
                  if (permission === "denied") show("permission"); else void submit();
                }} />
                <ListRow title="测试通知" icon={Send} onPress={async () => {
                  if (permission !== "granted") { if (permission === "undetermined") void submit(); else show("permission"); return; }
                  const ok = await notifyLocal("Ocira", "通知已开启，可以接收任务和审批提醒。");
                  setTestResult(ok ? "测试通知已发送" : "通知发送失败，请检查系统设置");
                }} />
                {!!testResult && <Text accessibilityLiveRegion="polite" style={[typeScale.footnote, { color: theme.textSecondary }]}>{testResult}</Text>}
                <ListRow title="群聊通知" icon={UsersRound} chevron onPress={() => show("groupAlerts")} />
              </>}
              {!active && permission !== "denied" && permission !== "channel-blocked" ? (
                <Button
                  label={pairings.length ? "选择桌面端" : "配对桌面端"}
                  icon={Laptop}
                  onPress={() => {
                    if (pairings.length) show("devices");
                    else pair();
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
              {deviceWarning ? (
                <>
                  <Banner text={deviceWarning} tone="amber" />
                  <Button label="重试读取配对" variant="secondary" onPress={retryPairings} />
                </>
              ) : null}
              {pairings.map((pairing) => {
                const isActive = pairing.pairingId === active?.pairingId;
                if (theme.monochrome) return <ListRow key={pairing.pairingId} title={pairing.hostName}
                  subtitle={pairing.platform + " · " + (isActive ? connectionLabel : formatRelativeTime(pairing.pairedAt))}
                  icon={Laptop} chevron hideBorder={false} onPress={() => { setForgetId(pairing.pairingId); show("device"); }} />;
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
              <Button label="配对新的桌面端" icon={Scan} onPress={pair} />
            </>
          ) : null}
          {confirmation ? (
            <>
              <Text style={[typeScale.callout, { textAlign: "center", lineHeight: 22, color: theme.textSecondary }]}>{confirmation.message}</Text>
              <Button label={confirmation.action} variant={panel === "permission" ? "primary" : "danger"} loading={saving} onPress={() => void submit()} />
              <Button label="取消" disabled={saving} variant="ghost" onPress={() => show(previous ?? null)} />
            </>
          ) : null}
        </ScrollView>
      </Sheet>
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  notification: { flexDirection: "row", alignItems: "center", gap: 10, padding: 14, borderRadius: radius.m },
  balance: { flexDirection: "row", gap: spacing.m, alignItems: "center", padding: 20, borderRadius: radius.l },
  planName: { maxWidth: "45%", alignItems: "flex-end", gap: 4 },
  plan: { padding: spacing.l, borderRadius: radius.l, gap: spacing.xs },
  profileCopy: { flex: 1, minWidth: 0, gap: 2 },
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
