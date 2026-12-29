import { mobileDeviceName } from "@/remote/device-name";
import * as Clipboard from "expo-clipboard";
import { CameraView, useCameraPermissions } from "expo-camera";
import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Animated, AppState, Easing, Linking, ScrollView, StyleSheet, Text, View } from "react-native";
import { ConnectionArt } from "@/components/OciraArt";
import { Scan } from "@/components/OciraIcons";
import { ClipboardPaste, Link, Lock, Settings } from "lucide-react-native";
import { TopBar } from "@/components/ChatChrome";
import { Appear, Banner, Button, Field, Screen, Sheet, useReducedMotion } from "@/components/ui";
import { matchesPairingGateway } from "@/remote/pairing-gateway";
import { claimPairing, parsePairingLink } from "@/remote/remote-client";
import { useRemote } from "@/state/remote";
import { useSession } from "@/state/session";
import { useTheme } from "@/theme/ThemeProvider";
import { radius, spacing, typeScale } from "@/theme/tokens";


/** Keep the four static corners when the user prefers reduced motion. */
function ScanFrame() {
  const reduced = useReducedMotion();
  const value = useRef(new Animated.Value(0)).current;
  const [height, setHeight] = useState(0);

  useEffect(() => {
    if (reduced) return;
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(value, { toValue: 1, duration: 1650, easing: Easing.inOut(Easing.quad), useNativeDriver: true }),
        Animated.timing(value, { toValue: 0, duration: 1650, easing: Easing.inOut(Easing.quad), useNativeDriver: true })
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [reduced, value]);

  return (
    <View style={styles.frame} pointerEvents="none" onLayout={(event) => setHeight(event.nativeEvent.layout.height)}>
      {!reduced && height > 0 ? (
        <Animated.View style={[styles.scanLine, {
          transform: [{ translateY: value.interpolate({ inputRange: [0, 1], outputRange: [8, height - 10] }) }]
        }]} />
      ) : null}
      {(["tl", "tr", "bl", "br"] as const).map((key) => (
        <View key={key} style={[
          styles.corner,
          key.includes("t") ? { top: 0, borderTopWidth: 3 } : { bottom: 0, borderBottomWidth: 3 },
          key.includes("l") ? { left: 0, borderLeftWidth: 3 } : { right: 0, borderRightWidth: 3 }
        ]} />
      ))}
    </View>
  );
}

export default function PairScreen() {
  const router = useRouter();
  const { theme } = useTheme();
  const { api } = useSession();
  const [paired, setPaired] = useState<string>();
  const [cameraError, setCameraError] = useState(false);
  const { addPairing, active, peerOnline } = useRemote();
  const [permission, requestPermission, refreshPermission] = useCameraPermissions();
  const [manual, setManual] = useState(false);
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [requesting, setRequesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const claiming = useRef(false);
  const scanArmed = useRef(false);
  const screenActive = useRef(false);
  const pasteGeneration = useRef(0);

  const stopScan = useCallback(() => {
    scanArmed.current = false;
    setScanning(false);
  }, []);

  useFocusEffect(useCallback(() => {
    screenActive.current = true;
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "background") stopScan();
      if (next === "active") void refreshPermission().catch(() => undefined);
    });
    return () => {
      screenActive.current = false;
      stopScan();
      pasteGeneration.current += 1;
      subscription.remove();
    };
  }, [refreshPermission, stopScan]));

  const exit = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/");
  };

  const claim = async (raw: string) => {
    if (claiming.current || !screenActive.current) return;
    claiming.current = true;
    stopScan();
    pasteGeneration.current += 1;
    setBusy(true);
    setError(null);
    try {
      const relay = api.getServerUrl();
      let parsed: ReturnType<typeof parsePairingLink>;
      try {
        parsed = parsePairingLink(raw);
      } catch {
        parsed = null;
      }
      if (!parsed) throw new Error("无法识别配对链接。请重新扫码或粘贴完整链接。");
      if (!matchesPairingGateway(raw, parsed.relay, relay)) {
        throw new Error("手机与桌面端的服务器不一致，请核对设置后重试");
      }
      const userId = api.getSession()?.user.id;
      const current = () => userId && api.getSession()?.user.id === userId && api.getServerUrl() === relay;
      const accessToken = await api.validAccessToken();
      if (!current()) throw new Error("账号或服务器已变更，请重新配对");
      if (!screenActive.current) return;
      const record = await claimPairing({ ...parsed, relay, accessToken, clientName: mobileDeviceName() });
      if (!current()) throw new Error("账号或服务器已变更，请重新配对");
      await addPairing(record);
      setLink("");
      setManual(false);
      if (screenActive.current) {
        if (theme.monochrome) setPaired(record.hostName);
        else exit();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "配对失败，请重试");
    } finally {
      claiming.current = false;
      setBusy(false);
    }
  };

  const startScan = async () => {
    if (requesting || claiming.current) return;
    setRequesting(true);
    setError(null);
    try {
      const result = permission?.granted ? permission : await requestPermission();
      if (!result.granted) {
        if (theme.monochrome) setCameraError(true);
        else setError("没有相机权限。可以改用配对链接，或在系统设置中允许使用相机。");
        return;
      }
      if (!screenActive.current || AppState.currentState === "background") return;
      scanArmed.current = true;
      setScanning(true);
    } catch {
      setError("相机不可用，请改用配对链接");
    } finally {
      setRequesting(false);
    }
  };

  const pasteFromClipboard = async () => {
    const generation = ++pasteGeneration.current;
    try {
      const raw = await Clipboard.getStringAsync();
      // NEXT returns null on system PasteButton dismissal; an empty string
      // means the clipboard was actually read and contained no text.
      if (generation !== pasteGeneration.current || raw == null) return;
      const text = raw.trim();
      if (!text) {
        setError("剪贴板中没有文字，请复制桌面端生成的配对链接");
        return;
      }
      setLink(text);
      setError(null);
    } catch {
      if (generation === pasteGeneration.current) setError("无法读取剪贴板。请长按输入框，手动粘贴链接。");
    }
  };

  if (paired) return <Screen bottomInset>
    <TopBar title="完成配对" onBack={exit} />
    <Appear style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24, gap: 16 }}>
      <ConnectionArt width={172} />
      <Text style={[typeScale.title, { color: theme.text }]}>{active?.hostName === paired && peerOnline ? "已连接 " : "已配对 "}{paired}</Text>
      <Text style={[typeScale.callout, { color: theme.textSecondary }]}>电脑在线时会自动同步群聊和任务。</Text>
    </Appear>
    <View style={{ paddingHorizontal: 20, paddingBottom: 10 }}>
      <Button label="查看群聊" size="lg" onPress={() => router.replace("/(tabs)/groups")} />
      <Button label="完成" variant="ghost" onPress={exit} />
    </View>
  </Screen>;

  return (
    <Screen bottomInset>
      <TopBar title="配对桌面端" onBack={() => { if (!claiming.current) exit(); }} />
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Appear key={scanning ? "scan" : "intro"} style={styles.intro}>
          {scanning ? (
            <View style={styles.cameraBox}>
              <CameraView
                style={StyleSheet.absoluteFill}
                facing="back"
                barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
                onMountError={(event) => {
                  if (!scanArmed.current) return;
                  stopScan();
                  if (event?.message === "scan-cancelled") return;
                  setError("无法启动相机，请改用配对链接");
                }}
                onBarcodeScanned={({ data }) => {
                  if (scanArmed.current && data) void claim(data);
                }}
              />
              <ScanFrame />
            </View>
          ) : (
            <ConnectionArt width={222} />
          )}
          <Text accessibilityRole="header" style={[styles.title, { color: theme.text }]}>
            {scanning ? "将二维码放入框内" : "连接你的电脑"}
          </Text>
          {!scanning ? <View style={[styles.steps, { backgroundColor: theme.bgElevated, borderColor: theme.border }]}>
            {["在电脑上登录同一个 Ocira 账号", "打开「设置 → 连接 → 远程操作」", "生成配对码，用手机扫码"].map((step, index) => (
              <Appear key={step} delay={65 + 45 * index} offset={6} style={styles.step}>
                <View style={[styles.number, { backgroundColor: index === 2 ? theme.accent : theme.accentSoft }]}>
                  <Text style={[typeScale.footnote, { fontWeight: "700", color: index === 2 ? theme.accentContrast : theme.accent }]}>{index + 1}</Text>
                </View>
                <Text style={[typeScale.callout, { color: theme.text, flex: 1 }]}>{step}</Text>
              </Appear>
            ))}
          </View> : null}
        </Appear>
        <View style={styles.actions}>
          {!manual && error ? <Banner text={error} tone="red" onDismiss={() => setError(null)} /> : null}
          {scanning ? (
            <Button label="取消扫码" variant="secondary" onPress={stopScan} />
          ) : permission && !permission.granted && !permission.canAskAgain ? (
            <Button label="打开相机权限设置" icon={Settings} variant="secondary" disabled={busy}
              onPress={() => void Linking.openSettings().catch(() => setError("请前往系统设置，允许 Ocira 使用相机。"))} />
          ) : (
            <Button label={busy ? "正在配对…" : "扫码配对"} size="lg" icon={Scan}
              loading={requesting || busy} onPress={() => void startScan()} />
          )}
          <Button label="使用配对链接" icon={Link} variant="secondary" size="lg" disabled={busy || requesting}
            onPress={() => { stopScan(); setError(null); setManual(true); }} />
          <View style={styles.noteRow}>
            <Lock size={14} color={theme.textSecondary} strokeWidth={1.8} />
            <Text style={[styles.note, { color: theme.textSecondary }]}>配对码 5 分钟内有效，请勿分享给他人</Text>
          </View>
        </View>
      </ScrollView>
      <Sheet art="privacy" centered title="无法使用相机" visible={cameraError} onClose={() => setCameraError(false)}>
        <ScrollView contentContainerStyle={{ gap: 10, paddingHorizontal: 20, paddingBottom: 16 }}>
          <Text style={[typeScale.body, { color: theme.textSecondary }]}>请在系统设置中允许相机访问，或使用电脑上的一次性配对链接。</Text>
          <Button label="打开系统设置" onPress={() => { setCameraError(false); void Linking.openSettings().catch(() => setError("请前往系统设置，允许 Ocira 使用相机。")); }} />
          <Button label="取消" variant="ghost" onPress={() => setCameraError(false)} />
        </ScrollView>
      </Sheet>
      <Sheet art="device"
        visible={manual}
        dismissible={!busy}
        title="使用配对链接"
        onClose={() => {
          if (claiming.current) return;
          pasteGeneration.current += 1;
          setManual(false);
          setLink("");
          setError(null);
        }}
      >
        <ScrollView contentContainerStyle={styles.sheetBody} keyboardShouldPersistTaps="handled">
          <Field label="配对链接" icon={Link} placeholder="在此粘贴完整链接"
            value={link} secureTextEntry autoComplete="off" textContentType="none"
            editable={!busy} autoCapitalize="none" autoCorrect={false} spellCheck={false}
            onChangeText={(value) => { pasteGeneration.current += 1; setLink(value); setError(null); }}
            returnKeyType="done" onSubmitEditing={() => { if (link.trim()) void claim(link); }} />
          {error ? <Banner text={error} tone="red" /> : null}
          <Button label="从剪贴板粘贴" icon={ClipboardPaste} variant="ghost" onPress={() => void pasteFromClipboard()} disabled={busy} />
          <Button label={busy ? "正在配对…" : "确认配对"} loading={busy} disabled={!link.trim()} onPress={() => void claim(link)} />
        </ScrollView>
      </Sheet>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: {
    flexGrow: 1, alignSelf: "center", width: "100%", maxWidth: 510,
    paddingHorizontal: 20, paddingTop: spacing.s, paddingBottom: spacing.s, gap: 20
  },
  intro: { flexGrow: 1, alignItems: "center", justifyContent: "center", gap: spacing.l, paddingVertical: spacing.m },
  title: { ...typeScale.largeTitle, textAlign: "center" },
  steps: { width: "100%", gap: 15, marginTop: 6, borderWidth: 1, padding: spacing.l, borderRadius: radius.l },
  step: { flexDirection: "row", alignItems: "center", gap: spacing.m },
  number: { width: 26, height: 26, borderRadius: 13, alignItems: "center", justifyContent: "center" },
  actions: { gap: spacing.m, paddingBottom: spacing.l },
  cameraBox: {
    width: "100%", maxWidth: 340, aspectRatio: 1, borderRadius: radius.xl, overflow: "hidden",
    alignItems: "center", justifyContent: "center", backgroundColor: "#0b0d10"
  },
  frame: { width: "74%", aspectRatio: 1 },
  scanLine: { position: "absolute", top: 0, left: 10, right: 10, height: 2, borderRadius: 2, backgroundColor: "#ffffff", opacity: 0.85 },
  corner: { position: "absolute", width: 25, height: 25, borderRadius: 6, borderColor: "#ffffff" },
  noteRow: { flexDirection: "row", justifyContent: "center", alignItems: "center", gap: spacing.s, paddingTop: spacing.s },
  note: { ...typeScale.footnote, flexShrink: 1 },
  sheetBody: { paddingHorizontal: spacing.l, paddingBottom: spacing.l, gap: spacing.m }
});
