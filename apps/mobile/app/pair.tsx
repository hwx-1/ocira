import Constants from "expo-constants";
import * as Clipboard from "expo-clipboard";
import { CameraView, useCameraPermissions } from "expo-camera";
import { useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Animated, Easing, ScrollView, StyleSheet, Text, View } from "react-native";
import { Camera, ClipboardPaste, Link, Lock, QrCode } from "lucide-react-native";
import { TopBar } from "@/components/ChatChrome";
import { Appear, Banner, Button, Card, Field, IconTile, Screen, SectionTitle } from "@/components/ui";
import { matchesPairingGateway } from "@/lib/pairing-gateway";
import { claimPairing, parsePairingLink } from "@/lib/remote-client";
import { useRemote } from "@/state/remote";
import { useSession } from "@/state/session";
import { useTheme } from "@/theme/ThemeProvider";
import { radius, spacing, typeScale } from "@/theme/tokens";

function deviceName(): string {
  const name = Constants.deviceName;
  return typeof name === "string" && name.trim() ? name.trim().slice(0, 64) : "iPhone";
}

const STEPS = [
  "在桌面端「设置 → 连接 → 远程操作」生成配对码",
  "用手机扫描二维码，或把配对链接粘贴到下方",
  "配对成功后即可在手机上派发任务、处理审批"
];

/** 扫码取景框：四角定位 + 上下往返的扫描线 */
function ScanFrame() {
  const { theme } = useTheme();
  const value = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(value, { toValue: 1, duration: 1800, easing: Easing.inOut(Easing.quad), useNativeDriver: true }),
        Animated.timing(value, { toValue: 0, duration: 1800, easing: Easing.inOut(Easing.quad), useNativeDriver: true })
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [value]);

  const corner = (position: "tl" | "tr" | "bl" | "br") => [
    styles.corner,
    position.includes("t") ? { top: 0, borderTopWidth: 3 } : { bottom: 0, borderBottomWidth: 3 },
    position.includes("l") ? { left: 0, borderLeftWidth: 3 } : { right: 0, borderRightWidth: 3 },
    { borderColor: "#ffffff" }
  ];

  return (
    <View style={styles.frame} pointerEvents="none">
      <Animated.View
        style={[
          styles.scanLine,
          {
            backgroundColor: theme.mode === "dark" ? "#ececec" : "#ffffff",
            transform: [{ translateY: value.interpolate({ inputRange: [0, 1], outputRange: [8, 190] }) }]
          }
        ]}
      />
      <View style={corner("tl")} />
      <View style={corner("tr")} />
      <View style={corner("bl")} />
      <View style={corner("br")} />
    </View>
  );
}

export default function PairScreen() {
  const router = useRouter();
  const { theme } = useTheme();
  const { api } = useSession();
  const { addPairing } = useRemote();
  const [permission, requestPermission] = useCameraPermissions();

  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const claimingRef = useRef(false);
  const scanArmed = useRef(false);

  const claim = useCallback(
    async (raw: string) => {
      if (claimingRef.current) return;
      claimingRef.current = true;
      scanArmed.current = false;
      setScanning(false);
      setBusy(true);
      setError(null);
      try {
        const relay = api.getServerUrl();
        const parsed = parsePairingLink(raw);
        if (!parsed) throw new Error("配对链接无效");
        if (!matchesPairingGateway(raw, parsed.relay, relay)) {
          throw new Error("手机与桌面端的服务器不一致，请核对设置后重试");
        }
        const userId = api.getSession()?.user.id;
        const current = () => userId && api.getSession()?.user.id === userId && api.getServerUrl() === relay;
        const accessToken = await api.validAccessToken();
        if (!current()) throw new Error("账号或服务器已变更，请重新配对");
        const record = await claimPairing({ ...parsed, relay, accessToken, clientName: deviceName() });
        if (!current()) throw new Error("账号或服务器已变更，请重新配对");
        await addPairing(record);
        router.replace("/");
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        setScanning(false);
      } finally {
        claimingRef.current = false;
        setBusy(false);
      }
    },
    [addPairing, api, router]
  );

  const startScan = async () => {
    try {
      if (!permission?.granted) {
        const result = await requestPermission();
        if (!result.granted) {
          setError("需要相机权限才能扫码，也可以直接粘贴配对链接");
          return;
        }
      }
      setError(null);
      scanArmed.current = true;
      setScanning(true);
    } catch {
      setError("相机不可用，请粘贴配对链接");
    }
  };

  const pasteFromClipboard = async () => {
    const text = await Clipboard.getStringAsync();
    if (!text.trim()) {
      setError("剪贴板里没有配对链接");
      return;
    }
    setLink(text);
    setError(null);
  };

  return (
    <Screen>
      <TopBar title="配对桌面端" onBack={() => router.back()} />

      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        {error ? <Banner text={error} tone="red" onDismiss={() => setError(null)} /> : null}

        <Appear>
          <Card variant="plain">
            <View style={styles.cardHead}>
              <IconTile icon={QrCode} tone="blue" size={36} />
              <View style={styles.flex}>
                <Text style={[styles.cardTitle, { color: theme.text }]}>扫码配对</Text>
                <Text style={[styles.cardSubtitle, { color: theme.textTertiary }]}>把桌面端二维码放进取景框</Text>
              </View>
            </View>

            {scanning ? (
              <View style={styles.cameraWrap}>
                <View style={styles.cameraBox}>
                  <CameraView
                    style={styles.camera}
                    facing="back"
                    barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
                    onMountError={() => {
                      scanArmed.current = false;
                      setScanning(false);
                      setError("无法启动相机，请粘贴配对链接");
                    }}
                    onBarcodeScanned={({ data }) => {
                      if (scanArmed.current && data) void claim(data);
                    }}
                  />
                  <View style={styles.frameOverlay}>
                    <ScanFrame />
                  </View>
                </View>
                <Button
                  label={busy ? "正在配对…" : "取消扫码"}
                  variant="secondary"
                  onPress={() => { scanArmed.current = false; setScanning(false); }}
                  disabled={busy}
                />
              </View>
            ) : (
              <>
                <Text style={[styles.hint, { color: theme.textSecondary }]}>
                  在桌面端「设置 → 连接 → 远程操作」生成配对码与二维码，用手机相机扫描即可。端到端密钥只存在于配对链接的 # 片段里，中继拿不到明文。
                </Text>
                <Button label="打开相机扫码" size="lg" icon={Camera} onPress={() => void startScan()} disabled={busy} />
              </>
            )}
          </Card>
        </Appear>

        <Appear delay={80}>
          <Card variant="plain">
            <SectionTitle icon={Link}>粘贴配对链接</SectionTitle>
            <Field
              icon={Link}
              value={link}
              onChangeText={setLink}
              placeholder="https://…/v1/remote/pair?code=XXXX#k=YYYY"
              multiline
              autoCapitalize="none"
              autoCorrect={false}
            />
            <View style={styles.actions}>
              <Button
                label="粘贴剪贴板"
                icon={ClipboardPaste}
                variant="secondary"
                onPress={() => void pasteFromClipboard()}
                disabled={busy}
                style={styles.action}
              />
              <Button
                label="配对"
                icon={Link}
                onPress={() => void claim(link)}
                loading={busy}
                disabled={!link.trim()}
                style={styles.action}
              />
            </View>
            <View style={styles.noteRow}>
              <Lock size={13} color={theme.textTertiary} strokeWidth={2} />
              <Text style={[styles.note, { color: theme.textTertiary }]}>
                配对码有效期 5 分钟，且必须使用与桌面端相同的云账号兑换。
              </Text>
            </View>
          </Card>
        </Appear>

        <Appear delay={160}>
          <Card variant="plain">
            <SectionTitle>配对步骤</SectionTitle>
            <View style={styles.steps}>
              {STEPS.map((step, index) => (
                <View key={step} style={styles.stepRow}>
                  <View style={[styles.stepIndex, { backgroundColor: theme.accentSoft }]}>
                    <Text style={[styles.stepIndexText, { color: theme.text }]}>{index + 1}</Text>
                  </View>
                  <Text style={[styles.stepText, { color: theme.textSecondary }]}>{step}</Text>
                </View>
              ))}
            </View>
          </Card>
        </Appear>
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: spacing.l, paddingTop: spacing.m, paddingBottom: spacing.xxl, gap: spacing.m },
  cardHead: { flexDirection: "row", alignItems: "center", gap: spacing.m },
  cardTitle: { ...typeScale.headline },
  cardSubtitle: { ...typeScale.caption, fontWeight: "400", marginTop: 2 },
  hint: { ...typeScale.footnote, lineHeight: 20 },
  cameraWrap: { gap: spacing.s },
  cameraBox: { height: 280, borderRadius: radius.l, overflow: "hidden", backgroundColor: "#000000" },
  camera: { flex: 1 },
  frameOverlay: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, alignItems: "center", justifyContent: "center" },
  frame: { width: 210, height: 210, justifyContent: "center" },
  corner: { position: "absolute", width: 26, height: 26, borderRadius: 6 },
  scanLine: { height: 2, borderRadius: 2, opacity: 0.85, marginHorizontal: 12 },
  actions: { flexDirection: "row", gap: spacing.s },
  action: { flex: 1 },
  noteRow: { flexDirection: "row", alignItems: "center", gap: spacing.xs },
  note: { flex: 1, ...typeScale.caption, fontWeight: "400", lineHeight: 16 },
  steps: { gap: spacing.m },
  stepRow: { flexDirection: "row", alignItems: "flex-start", gap: spacing.m },
  stepIndex: {
    width: 22,
    height: 22,
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center"
  },
  stepIndexText: { ...typeScale.caption, fontWeight: "700" },
  stepText: { flex: 1, ...typeScale.footnote, lineHeight: 19 }
});
