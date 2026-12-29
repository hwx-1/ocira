import * as Haptics from "expo-haptics";
import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ActivityIndicator, AppState, Image, Pressable, ScrollView, StyleSheet, Text, View,
  useWindowDimensions
} from "react-native";
import {
  ArrowDown, ArrowUp, Camera, Keyboard, Pause, Play, Power,
  RefreshCw, ShieldCheck, ZoomIn
} from "lucide-react-native";
import { ApprovalCard } from "@/tasks/ApprovalCard";
import { CircleButton, FilterChips, SectionLabel, TopBar } from "@/components/ChatChrome";
import { Appear, Banner, Button, Field, PressableScale, Screen, Sheet, StatusDot } from "@/components/ui";
import { screenPointToDesktop } from "@/remote/screen-coordinates";
import type {
  RemoteComputerSessionInfo,
  RemoteComputerSessionMode,
  RemoteScreenshotResult
} from "@/lib/types";
import { useRemote } from "@/state/remote";
import { useTheme } from "@/theme/ThemeProvider";
import { SpotArt } from "@/components/SpotArt";
import { ConnectionArt } from "@/components/OciraArt";
import { radius, spacing, typeScale } from "@/theme/tokens";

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
type Panel = "authorization" | "keyboard" | "send" | "end" | "fps";
type FrameRate = 1 | 2 | 3;

function formatRemaining(expiresAt?: number): string {
  if (!expiresAt) return "";
  const sec = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
  return [Math.floor(sec / 60), sec % 60].map((part) => String(part).padStart(2, "0")).join(":");
}

export default function ComputerScreenPage() {
  const router = useRouter();
  const { theme } = useTheme();
  const { height } = useWindowDimensions();
  const { active, request, subscribeEvents, peerOnline, capabilities, approvals, resolveApproval } = useRemote();
  const [shot, setShot] = useState<RemoteScreenshotResult | null>(null);
  const [session, setSession] = useState<RemoteComputerSessionInfo>({ active: false });
  const [remainingText, setRemainingText] = useState("");
  const [selectedMode, setSelectedMode] = useState<RemoteComputerSessionMode>("view");
  const [selectedDuration, setSelectedDuration] = useState<DurationOption>("15");
  const [keyIntent, setKeyIntent] = useState<{ method: string; params: Record<string, string>; label: string }>();
  const [fps, setFps] = useState<FrameRate>(2);
  const [gesture, setGesture] = useState<ClickGesture>("left");
  const [zoom, setZoom] = useState<1 | 1.5 | 2>(1);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [streamWarning, setStreamWarning] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [lastAction, setLastAction] = useState<string | null>(null);
  const [tapRipple, setTapRipple] = useState<{ x: number; y: number } | null>(null);
  const [viewport, setViewport] = useState(0);
  const [foreground, setForeground] = useState(AppState.currentState !== "background");
  const [focused, setFocused] = useState(false);

  const frameSize = useRef({ width: 0, height: 0 });
  const lastTouch = useRef<{ x: number; y: number } | null>(null);
  const rippleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeRequest = useRef(false);
  const generation = useRef(0);
  const liveId = useRef<string | undefined>(undefined);
  const paused = useRef(false);
  const currentFps = useRef<FrameRate>(2);

  const supported = capabilities.includes("remote.computer.v1");
  const liveSupported = capabilities.includes("remote.computer.live.v1");
  const ready = Boolean(active && peerOnline && supported && focused && foreground);
  const canControl = ready && (!session.active || (session.mode === "control" && session.streaming && !streamWarning));
  const computerApprovals = approvals.filter((approval) => approval.actionType.startsWith("computer."));

  useFocusEffect(useCallback(() => {
    setFocused(true);
    setForeground(AppState.currentState !== "background");
    const subscription = AppState.addEventListener("change", (next) => setForeground(next === "active"));
    return () => { subscription.remove(); setFocused(false); };
  }, []));

  const clearScreen = useCallback(() => {
    liveId.current = undefined;
    setSession({ active: false });
    setPanel(null);
    setKeyIntent(undefined);
    setShot(null);
    setText("");
    setStreamWarning(null);
    setTapRipple(null);
    if (rippleTimer.current) clearTimeout(rippleTimer.current);
  }, []);

  const syncSession = useCallback((next: RemoteComputerSessionInfo) => {
    if (!next.active || (next.expiresAt && next.expiresAt <= Date.now())) {
      clearScreen();
      return;
    }
    liveId.current = next.sessionId;
    setSession(next);
  }, [clearScreen]);

  useEffect(() => {
    if (!session.active || !session.expiresAt) {
      setRemainingText("");
      return;
    }
    const expiresAt = session.expiresAt;
    const update = () => {
      setRemainingText(formatRemaining(expiresAt));
      if (Date.now() >= expiresAt) {
        clearScreen();
        setLastAction("授权已到期，画面已关闭");
      }
    };
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [clearScreen, session.active, session.expiresAt]);

  const setStream = useCallback(async (start: boolean, rate = currentFps.current) => {
    const info = await request<RemoteComputerSessionInfo>(
      start ? "computer.streamStart" : "computer.streamStop",
      start ? { fps: rate, maxEdge: 1024, quality: 55 } : {}
    );
    return info;
  }, [request]);

  useEffect(() => {
    paused.current = false;
    setGesture("left");
    setZoom(1);
  }, [active?.pairingId]);

  // Stop transmitting offscreen and invalidate delayed responses on device changes.
  // The FPS control is intentionally not an effect dependency: a change must not
  // stop a just-started stream or resume one the user explicitly paused.
  // Reset the capture epoch before controls on the newly focused screen accept taps.
  useLayoutEffect(() => {
    const epoch = ++generation.current;
    clearScreen();
    setBusy(null);
    activeRequest.current = false;
    setError(null);
    setLastAction(null);
    if (ready && liveSupported) {
      void request<RemoteComputerSessionInfo>("computer.sessionStatus", {}).then(async (info) => {
        if (epoch !== generation.current || !info.active) return;
        syncSession(info);
        if (!info.streaming && !paused.current && liveId.current) {
          const started = await setStream(true);
          if (epoch === generation.current && liveId.current === info.sessionId) syncSession(started);
        }
      }).catch((err: unknown) => {
        if (epoch === generation.current) setError(err instanceof Error ? err.message : "无法获取桌面授权状态");
      });
    }
    return () => {
      ++generation.current;
      if (rippleTimer.current) clearTimeout(rippleTimer.current);
      if (ready && liveSupported) void request("computer.streamStop", {}).catch(() => undefined);
    };
  }, [active?.pairingId, clearScreen, liveSupported, ready, request, setStream, syncSession]);

  useEffect(() => {
    if (!ready || !liveSupported) return;
    return subscribeEvents((event, opts) => {
      if (opts?.replay || !liveId.current || (event.sessionId && event.sessionId !== liveId.current)) return;
      if (event.type === "computer.frame" && !paused.current && event.dataUrl) {
        setStreamWarning(null);
        setShot({
          dataUrl: String(event.dataUrl),
          width: Number(event.width ?? 0),
          height: Number(event.height ?? 0),
          logicalWidth: Number(event.logicalWidth ?? 0),
          logicalHeight: Number(event.logicalHeight ?? 0),
          frontApp: String(event.frontApp ?? ""),
          capturedAt: Number(event.capturedAt ?? Date.now())
        });
      } else if (event.type === "computer.stream_error") {
        setStreamWarning(String(event.message ?? "当前窗口未授权或截屏暂不可用"));
        setPanel(null);
      } else if (event.type === "computer.session_ended") {
        clearScreen();
        setLastAction(event.reason === "expired" ? "授权已到期，画面已关闭" : "桌面授权已结束");
      }
    });
  }, [clearScreen, liveSupported, ready, subscribeEvents]);

  // Serialize touch, key and stream actions, including taps in the same render.
  const run = async (label: string, operation: (current: () => boolean) => Promise<void>) => {
    if (!ready || activeRequest.current) return;
    const epoch = generation.current;
    const current = () => epoch === generation.current;
    activeRequest.current = true;
    setBusy(label);
    setError(null);
    setLastAction(null);
    try {
      await operation(current);
    } catch (err) {
      if (current()) setError(err instanceof Error ? err.message : "操作失败，请重试");
    } finally {
      if (current()) {
        activeRequest.current = false;
        setBusy(null);
      }
    }
  };

  const startSession = () => {
    setPanel(null);
    void run("申请会话授权", async (current) => {
      const info = await request<RemoteComputerSessionInfo>("computer.sessionStart", {
        mode: selectedMode, durationMinutes: Number(selectedDuration)
      });
      if (!current()) return;
      setShot(null);
      syncSession(info);
      if (!info.active || !liveId.current) return;
      paused.current = false;
      const started = await setStream(true);
      if (current() && liveId.current === info.sessionId) syncSession(started);
    });
  };

  const stopSession = () => void run("结束授权", async (current) => {
    await request("computer.sessionStop", {});
    if (!current()) return;
    clearScreen();
    setLastAction("桌面授权已结束");
  });

  const toggleStream = () => void run(session.streaming ? "暂停画面" : "继续画面", async (current) => {
    const start = !session.streaming;
    const next = await setStream(start);
    if (!current() || liveId.current !== session.sessionId) return;
    paused.current = !start;
    syncSession(next);
    setStreamWarning(null);
    if (start) setShot(null);
  });

  const changeFps = (next: FrameRate) => void run("调整帧率", async (current) => {
    if (session.active && session.streaming) {
      const info = await setStream(true, next);
      if (!current() || liveId.current !== session.sessionId) return;
      syncSession(info);
    }
    currentFps.current = next;
    setFps(next);
  });

  const act = (method: string, params: Record<string, unknown>, label: string) => {
    const capture = method === "computer.remoteScreenshot";
    if (!capture && (!canControl || !shot)) return;
    if (session.active && session.expiresAt && Date.now() >= session.expiresAt) return;
    void run(label, async (current) => {
      const result = await request<RemoteScreenshotResult & { executed?: boolean }>(method, {
        ...params, reason: `手机远程${label}`
      });
      if (!current() || (session.active && liveId.current !== session.sessionId)) return;
      if (capture) {
        if (!result.dataUrl) throw new Error("桌面没有返回画面，请重试");
        setShot(result);
        setLastAction("已更新截图");
      } else {
        if (result.executed === false) throw new Error("桌面未执行本次操作");
        if (method === "computer.remoteType") setText("");
        setLastAction(session.active ? `已执行：${label}` : `${label}已执行，请刷新截图查看结果`);
      }
    });
  };

  const onTap = (x: number, y: number) => {
    if (!shot || busy || !canControl) return;
    const point = screenPointToDesktop({ x, y }, frameSize.current, shot);
    if (!point) {
      setError("请点击画面内部，留白区域不会发送点击");
      return;
    }
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
    setTapRipple({ x, y });
    if (rippleTimer.current) clearTimeout(rippleTimer.current);
    rippleTimer.current = setTimeout(() => setTapRipple(null), 420);
    const button = gesture === "right" ? "right" : "left";
    const clicks = gesture === "double" ? 2 : 1;
    const label = gesture === "right" ? "右键" : gesture === "double" ? "双击" : "单击";
    act("computer.remoteClick", { ...point, button, clicks }, label);
  };

  const keyAction = (method: string, params: Record<string, string>, label: string) => {
    if (!theme.monochrome) { act(method, params, label); return; }
    setKeyIntent({ method, params, label });
    setPanel("send");
  };
  const screenshot = () => act("computer.remoteScreenshot", {}, "截图");
  const waitingForDesktop = Boolean(busy) && !session.active;
  const offline = !active ? "还没有选择桌面端" : !peerOnline ? "桌面端离线" : !supported ? "当前桌面端不支持远程画面" : null;
  const frameWidth = Math.max(1, viewport * zoom);
  const frameHeight = shot && shot.width > 0 && shot.height > 0
    ? Math.min(height * 0.68, Math.max(150, frameWidth * shot.height / shot.width)) : 240;

  return (
    <Screen bottomInset>
      <TopBar
        subtitle={shot && active ? active.hostName : undefined}
        title={shot?.frontApp || "电脑屏幕"}
        onBack={() => router.canGoBack() ? router.back() : router.replace("/")}
        right={ready && shot ? <CircleButton icon={RefreshCw} label="刷新截图" onPress={screenshot} disabled={Boolean(busy)} /> : undefined}
      />
      <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
        {!panel && error ? <Banner text={error} tone="red" onDismiss={() => setError(null)} /> : null}
        {streamWarning ? <Banner text={`实时画面暂不可用：${streamWarning}`} tone="amber" /> : null}
        {offline ? (
          <Appear style={styles.empty}>
            <ConnectionArt width={180} />
            <Text style={[typeScale.headline, { color: theme.text }]}>{offline}</Text>
            <Text style={[styles.centeredHint, { color: theme.textSecondary }]}>
              {!active ? "先在已配对设备中选择一台电脑。" : !peerOnline ? "请检查桌面端是否已启动并联网。" : "请先更新桌面端。"}
            </Text>
            <Button label="管理设备" variant="secondary" onPress={() => router.replace("/(tabs)/settings")} />
          </Appear>
        ) : null}

        {ready && session.active ? (
          <View style={[styles.hudCard, { backgroundColor: theme.accentSoft, borderColor: theme.border }, theme.monochrome && { borderWidth: 0, backgroundColor: theme.bg, padding: 0 }]}>
            <View style={styles.status}>
              <StatusDot color={session.streaming && !streamWarning ? theme.green : theme.amber} pulse={Boolean(session.streaming && !streamWarning)} />
              <Text style={[styles.statusText, { color: theme.text }]}>
                {session.mode === "control" ? "查看并操控" : "仅查看"} · {session.streaming ? "实时" : "已暂停"}
              </Text>
              {remainingText ? (
                <View style={[styles.timerPill, { backgroundColor: theme.accentSoft }]}>
                  <Text style={[styles.timerText, { color: theme.accent }]}>{remainingText}</Text>
                </View>
              ) : null}
              <Button icon={Power} label="结束" size="sm" variant="danger" onPress={() => theme.monochrome ? setPanel("end") : stopSession()} disabled={Boolean(busy)} />
            </View>
            <View style={styles.row}>
              <Button label={session.streaming ? "暂停画面" : "继续画面"} size="sm" variant="secondary"
                icon={session.streaming ? Pause : Play} onPress={toggleStream} disabled={Boolean(busy)} />
              <Button label={`${fps} fps`} size="sm" accessibilityLabel={`帧率每秒 ${fps} 帧，切换帧率`}
                variant="secondary" onPress={() => theme.monochrome ? setPanel("fps") : changeFps(fps === 2 ? 1 : 2)} disabled={Boolean(busy)} />
            </View>
          </View>
        ) : null}

        {ready && !shot && !session.active ? (
          <Appear style={styles.empty}>
            <SpotArt kind="device" size={184} />
            <Text style={[typeScale.title, { color: theme.text }]} accessibilityRole="header">{active?.hostName}</Text>
            <Text style={[styles.centeredHint, { color: theme.textSecondary }]}>
              {liveSupported ? "申请实时画面，或只查看当前截图。需要在桌面端确认。" : "当前版本支持单次截图，后续操作需要逐次确认。"}
            </Text>
          </Appear>
        ) : null}
        {ready && !session.active ? (
          <View style={styles.controls}>
            {liveSupported ? <Button label="申请实时画面" icon={ShieldCheck}
              disabled={Boolean(busy)} onPress={() => { setError(null); setPanel("authorization"); }} /> : null}
            {!shot ? <Button label="请求单次截图" variant={liveSupported ? "ghost" : "primary"}
              icon={Camera} disabled={Boolean(busy)} onPress={screenshot} /> : null}
          </View>
        ) : null}

        {busy && !panel ? (
          <View style={styles.status} accessibilityLiveRegion="polite">
            <ActivityIndicator size="small" color={theme.textSecondary} />
            <Text style={[typeScale.callout, { color: theme.textSecondary }]}>
              {waitingForDesktop ? `等待桌面确认：${busy}` : `${busy}…`}
            </Text>
          </View>
        ) : null}

        {ready && shot ? (
          <View style={styles.controls} onLayout={(event) => setViewport(event.nativeEvent.layout.width)}>
            <ScrollView horizontal scrollEnabled={zoom > 1} showsHorizontalScrollIndicator={false}
              onScrollBeginDrag={() => { lastTouch.current = null; }} bounces={false}>
              <Pressable
                accessibilityRole="image"
                accessibilityLabel={canControl ? "桌面画面，轻点发送鼠标点击，拖动仅移动画面" : "桌面画面，仅查看"}
                disabled={!canControl || Boolean(busy)}
                style={[styles.frame, { width: frameWidth, height: frameHeight, backgroundColor: theme.terminal, borderColor: theme.borderStrong }]}
                onLayout={(event) => {
                  const { width, height } = event.nativeEvent.layout;
                  frameSize.current = { width, height };
                }}
                onTouchStart={({ nativeEvent }) => {
                  lastTouch.current = nativeEvent.touches.length === 1 ? { x: nativeEvent.pageX, y: nativeEvent.pageY } : null;
                }}
                onTouchMove={({ nativeEvent }) => {
                  const start = lastTouch.current;
                  if (start && (nativeEvent.touches.length !== 1 ||
                    Math.hypot(nativeEvent.pageX - start.x, nativeEvent.pageY - start.y) > 8)) lastTouch.current = null;
                }}
                onTouchCancel={() => { lastTouch.current = null; }}
                onPress={({ nativeEvent }) => {
                  if (!lastTouch.current) return;
                  lastTouch.current = null;
                  onTap(nativeEvent.locationX, nativeEvent.locationY);
                }}
              >
                <Image pointerEvents="none" source={{ uri: shot.dataUrl }} style={StyleSheet.absoluteFill}
                  resizeMode="contain" fadeDuration={0} />
                {tapRipple ? <View pointerEvents="none" style={[
                  styles.ripple, { left: tapRipple.x - 14, top: tapRipple.y - 14, borderColor: theme.blue, backgroundColor: theme.blueBg }
                ]} /> : null}
              </Pressable>
            </ScrollView>
            <View style={styles.row}>
              {canControl ? <FilterChips<ClickGesture> options={[
                { value: "left", label: "单击" }, { value: "double", label: "双击" }, { value: "right", label: "右键" }
              ]} value={gesture} onChange={setGesture} disabled={Boolean(busy)} /> : null}
              <PressableScale accessibilityLabel={`缩放画面，当前 ${zoom} 倍`}
                onPress={() => setZoom((value) => value === 1 ? 1.5 : value === 1.5 ? 2 : 1)}
                style={styles.zoom}>
                <ZoomIn size={18} color={theme.text} />
                <Text style={[typeScale.callout, { color: theme.text }]}>{zoom}×</Text>
              </PressableScale>
            </View>
            {canControl ? (
              <View style={styles.row}>
                <Button icon={Keyboard} label="键盘" variant="secondary" disabled={Boolean(busy)}
                  onPress={() => { setError(null); setPanel("keyboard"); }} />
                <CircleButton icon={ArrowUp} label="向上滚动" disabled={Boolean(busy)}
                  onPress={() => act("computer.remoteScroll", { direction: "up", amount: 5 }, "向上滚动")} />
                <CircleButton icon={ArrowDown} label="向下滚动" disabled={Boolean(busy)}
                  onPress={() => act("computer.remoteScroll", { direction: "down", amount: 5 }, "向下滚动")} />
              </View>
            ) : null}
            <Text style={[typeScale.caption, { color: theme.textSecondary }]}>
              画面 {shot.width}×{shot.height} · 桌面 {shot.logicalWidth}×{shot.logicalHeight}
            </Text>
          </View>
        ) : ready && session.active && session.streaming && !streamWarning ? (
          <Text style={[typeScale.body, { color: theme.textSecondary }]}>正在连接实时画面…</Text>
        ) : null}
        {lastAction && !panel ? <Text accessibilityLiveRegion="polite" style={[typeScale.footnote, { color: theme.textSecondary }]}>{lastAction}</Text> : null}

        {ready && computerApprovals.map((approval) => (
          <ApprovalCard
            key={approval.approvalId}
            approval={approval}
            busy={Boolean(busy)}
            onResolve={(approved, feedback) => void run("处理审批", async () => {
              await resolveApproval(approval.approvalId, approved, feedback);
            })}
          />
        ))}
      </ScrollView>

      <Sheet art="privacy" visible={panel === "authorization"} title="实时桌面授权" onClose={() => setPanel(null)}>
        <ScrollView contentContainerStyle={styles.sheetBody}>
          <View style={[styles.scope, { backgroundColor: selectedMode === "view" ? theme.accentSoft : theme.amberBg }]}>
            <Text style={[typeScale.headline, { color: theme.text }]}>{active?.hostName}</Text>
            <Text style={[typeScale.callout, { color: theme.textSecondary }]}>
            {selectedMode === "view"
              ? "仅可查看屏幕，不会向电脑发送点击或按键。"
              : "桌面端同意后，在授权期内可直接操作允许的应用，不再逐次确认。可随时结束授权。"}
          </Text>
          </View>
          <SectionLabel>权限范围</SectionLabel>
          <FilterChips<RemoteComputerSessionMode> options={[
            { value: "view", label: "仅查看" }, { value: "control", label: "查看并操控" }
          ]} value={selectedMode} onChange={setSelectedMode} />
          <SectionLabel>授权时长</SectionLabel>
          <FilterChips<DurationOption> options={[
            { value: "5", label: "5 分钟" }, { value: "15", label: "15 分钟" }, { value: "30", label: "30 分钟" }
          ]} value={selectedDuration} onChange={setSelectedDuration} />
          <Button label="向桌面端申请授权" icon={ShieldCheck} disabled={!ready || Boolean(busy)} onPress={startSession} />
        </ScrollView>
      </Sheet>

      <Sheet art="terminal" centered={panel === "send" || panel === "end"}
        visible={((panel === "keyboard" || panel === "send") && Boolean(canControl)) || ((panel === "end" || panel === "fps") && session.active)}
        title={panel === "send" ? "发送到电脑？" : panel === "end" ? "结束连接？" : panel === "fps" ? "画面设置" : "输入到电脑"}
        onClose={() => { setPanel(null); setKeyIntent(undefined); }}>
        {panel === "fps" ? <ScrollView contentContainerStyle={styles.sheetBody}>
          {([1, 2, 3] as const).map(rate => <Button key={rate} label={rate + " fps" + (rate === fps ? "  ✓" : "")} variant={rate === fps ? "secondary" : "ghost"}
            onPress={() => { setPanel(null); changeFps(rate); }} />)}
          <Button label="结束连接" variant="danger" onPress={() => setPanel("end")} />
        </ScrollView> : panel === "end" ? <ScrollView contentContainerStyle={styles.sheetBody}>
          <Text style={[typeScale.body, { color: theme.textSecondary }]}>将停止画面共享，并结束本次远程会话。</Text>
          <Button label="结束连接" variant="danger" onPress={() => { setPanel(null); stopSession(); }} />
          <Button label="取消" variant="ghost" onPress={() => setPanel(null)} />
        </ScrollView> : panel === "send" && keyIntent ? <ScrollView contentContainerStyle={styles.sheetBody}>
          <Text style={[typeScale.body, { color: theme.textSecondary }]}>将向「{active?.hostName}」发送{keyIntent.label}。请确认当前窗口和输入位置。</Text>
          <Button label="发送请求" onPress={() => { act(keyIntent.method, keyIntent.params, keyIntent.label); setKeyIntent(undefined); setPanel("keyboard"); }} disabled={Boolean(busy)} />
          <Button label="取消" variant="ghost" onPress={() => { setPanel("keyboard"); setKeyIntent(undefined); }} />
        </ScrollView> :
        <ScrollView contentContainerStyle={styles.sheetBody} keyboardShouldPersistTaps="handled">
          <Text style={[typeScale.footnote, { color: theme.textSecondary }]}>
            {session.active ? "将直接发送到电脑上当前聚焦的位置。" : "每次操作都需要桌面端确认。"}
          </Text>
          {error ? <Banner text={error} tone="red" onDismiss={() => setError(null)} /> : null}
          {lastAction ? <Text accessibilityLiveRegion="polite" style={[typeScale.footnote, { color: theme.textSecondary }]}>{lastAction}</Text> : null}
          <Field label="文本" value={text} editable={!busy} autoCorrect={false} autoCapitalize="none"
            placeholder="输入要发送的内容" onChangeText={setText} autoFocus />
          <Button label="发送文本" disabled={!text || Boolean(busy)} loading={busy === "输入文本"}
            onPress={() => keyAction("computer.remoteType", { text }, "输入文本")} />
          <View style={styles.keys}>
            {QUICK_KEYS.map((key) => (
              <Button key={key.value} label={key.label} variant="secondary" disabled={Boolean(busy)}
                onPress={() => keyAction("computer.remoteKeys", { keys: key.value }, `按键 ${key.label}`)} />
            ))}
          </View>
        </ScrollView>}
      </Sheet>
    </Screen>
  );
}

const styles = StyleSheet.create({
  body: { flexGrow: 1, width: "100%", alignSelf: "center", maxWidth: 880, paddingHorizontal: spacing.l, paddingBottom: spacing.xxl + spacing.xl, gap: spacing.l },
  scope: { borderRadius: radius.m, padding: spacing.m, gap: 6 },
  controls: { gap: spacing.m },
  hudCard: {
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.m,
    gap: spacing.s
  },
  status: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: spacing.s },
  statusText: { ...typeScale.footnote, fontWeight: "600", flex: 1 },
  timerPill: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: radius.pill
  },
  timerText: { fontSize: 11.5, fontWeight: "600", fontVariant: ["tabular-nums"] },
  row: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: spacing.s },
  empty: { flexGrow: 1, alignItems: "center", justifyContent: "center", gap: spacing.l, paddingVertical: spacing.xxl + spacing.l },
  centeredHint: { ...typeScale.body, textAlign: "center", maxWidth: 340 },
  frame: { overflow: "hidden", borderRadius: radius.m, borderWidth: 1 },
  ripple: { position: "absolute", width: 28, height: 28, borderRadius: 14, borderWidth: 2, opacity: 0.75 },
  zoom: { flexDirection: "row", alignItems: "center", minHeight: 44, minWidth: 58, gap: spacing.xs, justifyContent: "center" },
  keys: { flexDirection: "row", flexWrap: "wrap", gap: spacing.s },
  sheetBody: { paddingHorizontal: spacing.l, paddingBottom: spacing.l, gap: spacing.m }
});
