import * as Haptics from "expo-haptics";
import { useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Dimensions,
  Image,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View
} from "react-native";
import {
  ArrowDown,
  ArrowUp,
  Camera,
  Keyboard,
  MousePointerClick,
  Pause,
  Play,
  Power,
  RefreshCw,
  ShieldCheck,
  ZoomIn
} from "lucide-react-native";
import { ApprovalCard } from "@/components/ApprovalCard";
import { CircleButton, FilterChips, SectionLabel, TopBar } from "@/components/ChatChrome";
import { Banner, Button, Card, Pill, PressableScale, Screen, StatusDot } from "@/components/ui";
import { screenPointToDesktop } from "@/lib/screen-coordinates";
import type {
  RemoteComputerSessionInfo,
  RemoteComputerSessionMode,
  RemoteScreenshotResult
} from "@/lib/types";
import { useRemote } from "@/state/remote";
import { useTheme } from "@/theme/ThemeProvider";
import { pressScale, radius, spacing, typeScale } from "@/theme/tokens";

const QUICK_KEYS = [
  { label: "Esc", value: "escape" },
  { label: "Tab", value: "tab" },
  { label: "Return", value: "return" },
  { label: "Space", value: "space" },
  { label: "⌘C", value: "cmd+c" },
  { label: "⌘V", value: "cmd+v" },
  { label: "⌘Z", value: "cmd+z" },
  { label: "⌘Tab", value: "cmd+tab" }
];

type ClickGesture = "left" | "double" | "right";
type DurationOption = "5" | "15" | "30";

function formatRemaining(expiresAt?: number): string {
  if (!expiresAt) return "";
  const sec = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/** 实时桌面画面 + 会话级授权（兼容旧宿主单步截图模式） */
export default function ComputerScreenPage() {
  const router = useRouter();
  const { theme } = useTheme();
  const { request, subscribeEvents, peerOnline, capabilities, approvals, resolveApproval } = useRemote();

  const [shot, setShot] = useState<RemoteScreenshotResult | null>(null);
  const [session, setSession] = useState<RemoteComputerSessionInfo>({ active: false });
  const [remainingText, setRemainingText] = useState("");
  const [selectedMode, setSelectedMode] = useState<RemoteComputerSessionMode>("control");
  const [selectedDuration, setSelectedDuration] = useState<DurationOption>("15");
  const [fps, setFps] = useState<1 | 2>(2);
  const [gesture, setGesture] = useState<ClickGesture>("left");
  const [zoom, setZoom] = useState<1 | 1.5 | 2>(1);

  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [streamWarning, setStreamWarning] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [lastAction, setLastAction] = useState<string | null>(null);
  const [tapRipple, setTapRipple] = useState<{ x: number; y: number } | null>(null);

  const frameSize = useRef({ width: 0, height: 0 });
  const mountedRef = useRef(true);

  const supported = capabilities.includes("remote.computer.v1");
  const liveSupported = capabilities.includes("remote.computer.live.v1");
  const computerApprovals = approvals.filter((approval) => approval.actionType.startsWith("computer."));

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!supported) setError("桌面端版本过低，暂不支持手机看屏与触控");
  }, [supported]);

  // 倒计时刷新
  useEffect(() => {
    if (!session.active || !session.expiresAt) {
      setRemainingText("");
      return;
    }
    const update = () => {
      const next = formatRemaining(session.expiresAt);
      setRemainingText(next);
      if (session.expiresAt && Date.now() >= session.expiresAt) {
        setSession({ active: false });
      }
    };
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [session.active, session.expiresAt]);

  const startLiveStream = useCallback(
    async (targetFps: number) => {
      try {
        const info = await request<RemoteComputerSessionInfo>("computer.streamStart", {
          fps: targetFps,
          maxEdge: 1024,
          quality: 55
        });
        if (mountedRef.current) {
          setSession(info);
          setStreamWarning(null);
        }
      } catch (err) {
        if (mountedRef.current) setError(err instanceof Error ? err.message : String(err));
      }
    },
    [request]
  );

  const stopLiveStream = useCallback(async () => {
    try {
      const info = await request<RemoteComputerSessionInfo>("computer.streamStop", {});
      if (mountedRef.current) setSession(info);
    } catch {
      // 页面离开或连接断开时忽略
    }
  }, [request]);

  // 进入页面查询会话状态；若已有未过期会话，自动恢复实时推流
  useEffect(() => {
    if (!peerOnline || !liveSupported) return;
    let cancelled = false;
    void request<RemoteComputerSessionInfo>("computer.sessionStatus", {})
      .then((info) => {
        if (cancelled) return;
        setSession(info);
        if (info.active && !info.streaming) {
          void startLiveStream(fps);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      void request("computer.streamStop", {}).catch(() => undefined);
    };
  }, [fps, liveSupported, peerOnline, request, startLiveStream]);

  // 订阅实时画面帧与会话结束事件
  useEffect(
    () =>
      subscribeEvents((event) => {
        if (event.type === "computer.frame") {
          setStreamWarning(null);
          setShot({
            dataUrl: String(event.dataUrl ?? ""),
            width: Number(event.width ?? 0),
            height: Number(event.height ?? 0),
            logicalWidth: Number(event.logicalWidth ?? 0),
            logicalHeight: Number(event.logicalHeight ?? 0),
            frontApp: String(event.frontApp ?? ""),
            capturedAt: Number(event.capturedAt ?? Date.now())
          });
        } else if (event.type === "computer.stream_error") {
          setStreamWarning(String(event.message ?? "当前窗口未授权或截屏暂不可用"));
        } else if (event.type === "computer.session_ended") {
          const reason = String(event.reason ?? "");
          setSession({ active: false });
          setLastAction(reason === "expired" ? "会话授权已到期，已自动停止" : "会话授权已结束");
        }
      }),
    [subscribeEvents]
  );

  const handleStartSession = async () => {
    setBusy("申请会话授权");
    setError(null);
    setStreamWarning(null);
    try {
      const info = await request<RemoteComputerSessionInfo>("computer.sessionStart", {
        mode: selectedMode,
        durationMinutes: Number(selectedDuration)
      });
      setSession(info);
      setLastAction("会话授权已开启");
      await startLiveStream(fps);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const handleStopSession = async () => {
    setBusy("结束会话");
    try {
      await request("computer.sessionStop", {});
      setSession({ active: false });
      setStreamWarning(null);
      setLastAction("已立即结束桌面授权");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const act = useCallback(
    async (method: string, params: Record<string, unknown>, label: string) => {
      setBusy(label);
      setError(null);
      try {
        const result = await request<RemoteScreenshotResult & { executed?: boolean }>(method, {
          ...params,
          reason: `手机远程${label}`
        });
        if (method === "computer.remoteScreenshot" && result.dataUrl) setShot(result);
        setLastAction(session.active ? `已执行：${label}` : `${label}已执行，请重新请求截图确认`);
        return result;
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        return null;
      } finally {
        setBusy(null);
      }
    },
    [request, session.active]
  );

  const canControl = !session.active || session.mode === "control";

  const onTap = (nativeX: number, nativeY: number) => {
    if (!shot || busy || !canControl) return;
    const point = screenPointToDesktop({ x: nativeX, y: nativeY }, frameSize.current, shot);
    if (!point) {
      setError("请点击画面内部，留白区域不会发送点击");
      return;
    }
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setTapRipple({ x: nativeX, y: nativeY });
    setTimeout(() => setTapRipple(null), 450);

    const button = gesture === "right" ? "right" : "left";
    const clicks = gesture === "double" ? 2 : 1;
    const label =
      gesture === "right"
        ? `右键 (${point.x}, ${point.y})`
        : gesture === "double"
          ? `双击 (${point.x}, ${point.y})`
          : `点击 (${point.x}, ${point.y})`;
    void act("computer.remoteClick", { ...point, button, clicks }, label);
  };

  const toggleZoom = () => {
    setZoom((z) => (z === 1 ? 1.5 : z === 1.5 ? 2 : 1));
  };

  const toggleFps = () => {
    const next: 1 | 2 = fps === 2 ? 1 : 2;
    setFps(next);
    if (session.active && session.streaming) {
      void startLiveStream(next);
    }
  };

  return (
    <Screen>
      <TopBar
        title={shot?.frontApp || "电脑屏幕"}
        onBack={() => router.back()}
        right={
          <CircleButton
            icon={RefreshCw}
            label="单步截图"
            onPress={() => void act("computer.remoteScreenshot", {}, "截图")}
            disabled={!peerOnline || Boolean(busy)}
          />
        }
      />

      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        keyboardVerticalOffset={80}
      >
        <ScrollView style={styles.flex} contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
          {!peerOnline ? <Banner text="桌面端离线，无法查看屏幕。" tone="amber" /> : null}
          {error ? <Banner text={error} tone="red" onDismiss={() => setError(null)} /> : null}
          {streamWarning ? <Banner text={`实时画面已暂停：${streamWarning}`} tone="amber" /> : null}

          {/* 会话级授权状态条 / 申请卡片 */}
          {liveSupported && peerOnline ? (
            session.active ? (
              <View style={[styles.sessionBar, { backgroundColor: theme.bgSubtle, borderColor: theme.border }]}>
                <View style={styles.sessionTop}>
                  <StatusDot color={session.streaming ? theme.green : theme.amber} pulse={Boolean(session.streaming)} size={8} />
                  <Text style={[styles.sessionTitle, { color: theme.text }]}>
                    {session.streaming ? "实时画面" : "画面已暂停"} · 剩余 {remainingText}
                  </Text>
                  <Pill label={session.mode === "control" ? "可操控" : "仅查看"} tone={session.mode === "control" ? "blue" : "neutral"} />
                </View>
                <View style={styles.sessionActions}>
                  <Button
                    label={session.streaming ? "暂停画面" : "继续画面"}
                    size="sm"
                    variant="secondary"
                    icon={session.streaming ? Pause : Play}
                    onPress={() => void (session.streaming ? stopLiveStream() : startLiveStream(fps))}
                  />
                  <Button label={`${fps} fps`} size="sm" variant="secondary" onPress={toggleFps} />
                  <Button
                    label="结束授权"
                    size="sm"
                    variant="danger"
                    icon={Power}
                    onPress={() => void handleStopSession()}
                    disabled={Boolean(busy)}
                  />
                </View>
              </View>
            ) : (
              <Card>
                <View style={styles.authHead}>
                  <ShieldCheck size={18} color={theme.text} strokeWidth={2} />
                  <Text style={[styles.authTitle, { color: theme.text }]}>开启实时桌面会话</Text>
                </View>
                <Text style={[styles.authDesc, { color: theme.textSecondary }]}>
                  桌面端确认一次后，在有效期内可连续观看实时画面并免逐次弹窗操控；随时可一键切断，且始终受桌面授权应用白名单保护。
                </Text>

                <SectionLabel style={styles.compactLabel}>授权范围</SectionLabel>
                <FilterChips
                  options={[
                    { value: "control" as const, label: "查看并操控" },
                    { value: "view" as const, label: "仅查看屏幕" }
                  ]}
                  value={selectedMode}
                  onChange={setSelectedMode}
                />

                <SectionLabel style={styles.compactLabel}>有效时长</SectionLabel>
                <FilterChips
                  options={[
                    { value: "5" as const, label: "5 分钟" },
                    { value: "15" as const, label: "15 分钟" },
                    { value: "30" as const, label: "30 分钟" }
                  ]}
                  value={selectedDuration}
                  onChange={setSelectedDuration}
                />

                <Button
                  label={busy === "申请会话授权" ? "等待桌面确认…" : "申请会话授权并开启实时画面"}
                  size="lg"
                  icon={Play}
                  loading={busy === "申请会话授权"}
                  disabled={!peerOnline || Boolean(busy)}
                  onPress={() => void handleStartSession()}
                />
              </Card>
            )
          ) : null}

          {computerApprovals.map((approval) => (
            <ApprovalCard
              key={approval.approvalId}
              approval={approval}
              busy={Boolean(busy)}
              onResolve={(approved, feedback) => {
                setError(null);
                void resolveApproval(approval.approvalId, approved, feedback).catch((err: unknown) => {
                  setError(err instanceof Error ? err.message : String(err));
                });
              }}
            />
          ))}

          {/* 实时 / 单步桌面画布 */}
          <ScrollView
            horizontal={zoom > 1}
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={zoom === 1 ? styles.canvasFull : undefined}
          >
            <View
              style={[
                styles.screenFrame,
                {
                  backgroundColor: theme.terminal,
                  borderColor: theme.border,
                  width: zoom === 1 ? "100%" : Dimensions.get("window").width * zoom
                }
              ]}
              onLayout={(event) => {
                frameSize.current = {
                  width: event.nativeEvent.layout.width,
                  height: event.nativeEvent.layout.height
                };
              }}
            >
              {shot?.dataUrl ? (
                <Image
                  source={{ uri: shot.dataUrl }}
                  style={styles.image}
                  resizeMode="contain"
                  fadeDuration={0}
                  accessible
                  accessibilityLabel="桌面实时画面，点击可发送鼠标点击"
                  onTouchEnd={(event) => {
                    const touch = event.nativeEvent;
                    onTap(touch.locationX, touch.locationY);
                  }}
                />
              ) : (
                <View style={styles.empty}>
                  <Camera size={32} color="#8e8e8e" strokeWidth={1.6} />
                  <Text style={styles.emptyTitle}>还没有屏幕画面</Text>
                  <Text style={styles.emptyHint}>
                    开启上方实时会话，或点右上角请求单步截图（需桌面端开启电脑操控并授权当前应用）
                  </Text>
                </View>
              )}

              {tapRipple ? (
                <View
                  pointerEvents="none"
                  style={[
                    styles.ripple,
                    { left: tapRipple.x - 14, top: tapRipple.y - 14 }
                  ]}
                />
              ) : null}

              {busy && !session.active ? (
                <View style={[styles.busyMask, { backgroundColor: theme.overlay }]}>
                  <Pill label={`等待桌面确认：${busy}`} tone="amber" />
                </View>
              ) : null}
            </View>
          </ScrollView>

          {/* 手势模式 + 缩放条 */}
          <View style={styles.gestureRow}>
            {canControl ? (
              <FilterChips
                options={[
                  { value: "left" as const, label: "单击" },
                  { value: "double" as const, label: "双击" },
                  { value: "right" as const, label: "右键" }
                ]}
                value={gesture}
                onChange={setGesture}
              />
            ) : (
              <Pill label="当前为仅查看模式" tone="neutral" />
            )}
            <PressableScale
              accessibilityLabel="缩放画面"
              onPress={toggleZoom}
              scaleTo={pressScale.subtle}
              style={[styles.zoomBtn, { backgroundColor: theme.bgSubtle, borderColor: theme.border }]}
            >
              <ZoomIn size={15} color={theme.text} />
              <Text style={[styles.zoomText, { color: theme.text }]}>{zoom}×</Text>
            </PressableScale>
          </View>

          {lastAction ? <Text style={[styles.result, { color: theme.green }]}>{lastAction}</Text> : null}

          {/* 触控与键盘操控面板 */}
          {canControl ? (
            <Card>
              <View style={styles.authHead}>
                <Keyboard size={16} color={theme.text} strokeWidth={2} />
                <Text style={[styles.authTitle, { color: theme.text }]}>键盘与滚动</Text>
              </View>

              <View style={styles.scrollRow}>
                <Button
                  label="向上滚动"
                  icon={ArrowUp}
                  size="sm"
                  variant="secondary"
                  disabled={!shot || Boolean(busy)}
                  onPress={() => void act("computer.remoteScroll", { direction: "up", amount: 5 }, "向上滚动")}
                  style={styles.flex}
                />
                <Button
                  label="向下滚动"
                  icon={ArrowDown}
                  size="sm"
                  variant="secondary"
                  disabled={!shot || Boolean(busy)}
                  onPress={() => void act("computer.remoteScroll", { direction: "down", amount: 5 }, "向下滚动")}
                  style={styles.flex}
                />
              </View>

              <View style={styles.inputRow}>
                <TextInput
                  value={text}
                  onChangeText={setText}
                  placeholder={session.active ? "输入到桌面焦点（会话已授权，即时发送）" : "输入到桌面焦点（需单步确认）"}
                  placeholderTextColor={theme.textTertiary}
                  style={[styles.input, { color: theme.text, backgroundColor: theme.bg, borderColor: theme.borderStrong }]}
                />
                <Button
                  label="发送"
                  icon={MousePointerClick}
                  disabled={!text || !shot || Boolean(busy)}
                  loading={busy === "输入文本"}
                  onPress={() => {
                    const value = text;
                    setText("");
                    void act("computer.remoteType", { text: value }, "输入文本");
                  }}
                />
              </View>

              <View style={styles.keyRow}>
                {QUICK_KEYS.map((key) => (
                  <Button
                    key={key.value}
                    label={key.label}
                    size="sm"
                    variant="secondary"
                    disabled={!shot || Boolean(busy)}
                    onPress={() => void act("computer.remoteKeys", { keys: key.value }, `按键 ${key.label}`)}
                  />
                ))}
              </View>

              <Text style={[styles.meta, { color: theme.textTertiary }]}>
                画面 {shot ? `${shot.width}×${shot.height}` : "—"} · 桌面逻辑 {shot ? `${shot.logicalWidth}×${shot.logicalHeight}` : "—"}
              </Text>
            </Card>
          ) : null}
        </ScrollView>
      </KeyboardAvoidingView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  body: { paddingHorizontal: spacing.l, paddingBottom: spacing.xxl, gap: spacing.m },
  sessionBar: {
    borderRadius: radius.l,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.m,
    gap: spacing.s
  },
  sessionTop: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s
  },
  sessionTitle: {
    ...typeScale.callout,
    fontWeight: "600",
    flex: 1,
    fontVariant: ["tabular-nums"]
  },
  sessionActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: spacing.s
  },
  authHead: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s
  },
  authTitle: {
    ...typeScale.callout,
    fontWeight: "600"
  },
  authDesc: {
    ...typeScale.footnote,
    lineHeight: 19
  },
  compactLabel: {
    marginTop: spacing.xs,
    marginBottom: 0
  },
  canvasFull: { width: "100%" },
  screenFrame: {
    minHeight: 240,
    height: Dimensions.get("window").height * 0.4,
    borderRadius: radius.l,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
    justifyContent: "center"
  },
  image: { width: "100%", height: "100%" },
  empty: { alignItems: "center", gap: spacing.s, padding: spacing.xl },
  emptyTitle: { ...typeScale.callout, fontWeight: "600", color: "#ececec" },
  emptyHint: { ...typeScale.caption, textAlign: "center", lineHeight: 18, color: "#8e8e8e" },
  ripple: {
    position: "absolute",
    width: 28,
    height: 28,
    borderRadius: 14,
    borderWidth: 2.5,
    borderColor: "#0a84ff",
    backgroundColor: "rgba(10,132,255,0.22)"
  },
  busyMask: { ...StyleSheet.absoluteFill, alignItems: "center", justifyContent: "center" },
  gestureRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: spacing.s
  },
  zoomBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    height: 36,
    paddingHorizontal: spacing.m,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth
  },
  zoomText: {
    ...typeScale.caption,
    fontWeight: "600",
    fontVariant: ["tabular-nums"]
  },
  result: { ...typeScale.caption, fontWeight: "500" },
  scrollRow: { flexDirection: "row", gap: spacing.s },
  inputRow: { flexDirection: "row", gap: spacing.s, alignItems: "center" },
  input: {
    flex: 1,
    height: 44,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.m,
    paddingHorizontal: spacing.m,
    fontSize: 14
  },
  keyRow: { flexDirection: "row", flexWrap: "wrap", gap: spacing.s },
  meta: { ...typeScale.caption, fontWeight: "400" }
});
