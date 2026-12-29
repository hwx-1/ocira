import { KeyboardViewport, useTailLayout } from "@/navigation/KeyboardViewport";
import { mobileDeviceName } from "@/remote/device-name";
import { useSheetExit } from "@/navigation/useSheetExit";
import { Appear, Sheet } from "@/components/ui";
import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState, type ElementRef } from "react";
import { ActivityIndicator, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Haptics from "expo-haptics";
import { Send } from "@/components/OciraIcons";
import { Ellipsis, Lock, Monitor, RefreshCw, SquareTerminal, Unplug } from "lucide-react-native";
import { CircleButton, ListRow, TopBar } from "@/components/ChatChrome";
import { Banner, Button, PressableScale, Screen } from "@/components/ui";
import { basename, stripAnsi } from "@/lib/format";
import type { TerminalAttachResult, TerminalInputLease } from "@/lib/types";
import { useRemote } from "@/state/remote";
import { useTheme } from "@/theme/ThemeProvider";
import { monoFont, pressScale, radius, spacing, typeScale } from "@/theme/tokens";

const MAX_BUFFER = 200 * 1024;
// The desktop renews its 60s input lease on every acknowledged write.
const INPUT_IDLE_MS = 60_000;
const QUICK_KEYS = [
  { label: "Esc", data: "\u001b" },
  { label: "Tab", data: "\t" },
  { label: "Ctrl-C", data: "\u0003" },
  { label: "Enter", data: "\r" }
] as const;

export default function TerminalMirrorScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const params = useLocalSearchParams<{ id?: string | string[] }>();
  const terminalId = (Array.isArray(params.id) ? params.id[0] : params.id) ?? "";
  const { request, subscribeEvents, peerOnline, active } = useRemote();
  const pairingId = active?.pairingId;
  const [options, setOptions] = useState(false);
  const exit = useSheetExit(() => setOptions(false));
  const [output, setOutput] = useState("");
  const [info, setInfo] = useState<TerminalAttachResult["info"] | null>(null);
  const [exited, setExited] = useState(false);
  const [lease, setLease] = useState<TerminalInputLease | null>(null);
  const [input, setInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [changingLease, setChangingLease] = useState(false);
  const [sending, setSending] = useState(false);
  const pending = useRef(false);
  const generation = useRef(0);
  const scrollRef = useRef<ElementRef<typeof ScrollView>>(null);
  const followOutput = useRef(true);
  const tailLayout = useTailLayout(scrollRef, followOutput, 44);
  const connected = Boolean(peerOnline && pairingId && terminalId);
  const ready = Boolean(connected && info && !exited && !busy);
  const canWrite = ready && Boolean(lease?.granted);

  const attach = useCallback(async () => {
    if (!connected || pending.current) return;
    pending.current = true;
    const seq = generation.current;
    setBusy(true);
    try {
      const result = await request<TerminalAttachResult>("terminal.attach", { terminalId });
      if (seq !== generation.current) return;
      if (result.terminalId !== terminalId) throw new Error("终端信息已变化，请返回列表刷新。");
      setInfo(result.info);
      followOutput.current = true;
      setOutput(stripAnsi(result.snapshot ?? "").slice(-MAX_BUFFER));
      setExited(false);
      setError(null);
    } catch (err) {
      if (seq === generation.current) {
        setError(err instanceof Error ? err.message : String(err));
        setLease(null);
        setInfo(null);
      }
    } finally {
      if (seq === generation.current) {
        pending.current = false;
        setBusy(false);
      }
    }
  }, [connected, request, terminalId]);

  // Never carry a command or output into a different desktop or terminal.
  useEffect(() => {
    setInput("");
    setOutput("");
  }, [pairingId, terminalId]);

  useFocusEffect(useCallback(() => {
    const resetAccess = () => {
      generation.current += 1;
      pending.current = false;
      setBusy(false);
      setChangingLease(false);
      setSending(false);
      setLease(null);
    };
    resetAccess();
    setInfo(null);
    setExited(false);
    setError(null);
    if (!connected) return;
    const unsubscribe = subscribeEvents((event) => {
      if (String(event.terminalId ?? "") !== terminalId) return;
      if (event.type === "terminal.output") {
        const data = stripAnsi(String(event.data ?? ""));
        setOutput((prev) => (prev + data).slice(-MAX_BUFFER));
      } else if (event.type === "terminal.exit") {
        resetAccess();
        setExited(true);
      }
    });
    void attach();
    return () => {
      generation.current += 1;
      unsubscribe();
      // Detaching ends the stream and releases any active lease; it does not close the terminal.
      void request("terminal.detach", { terminalId }).catch(() => undefined);
    };
  }, [attach, connected, pairingId, request, subscribeEvents, terminalId]));

  useEffect(() => {
    if (!lease?.expiresAt) return;
    const timeout = setTimeout(() => setLease(null), Math.max(0, lease.expiresAt - Date.now()));
    return () => clearTimeout(timeout);
  }, [lease]);

  const changeLease = async () => {
    if (!ready || pending.current) return;
    const seq = generation.current;
    pending.current = true;
    setChangingLease(true);
    try {
      if (lease?.granted) {
        await request("terminal.releaseInput", { terminalId });
        if (seq === generation.current) setLease(null);
      } else {
        const result = await request<TerminalInputLease>("terminal.claimInput", { terminalId, clientId: mobileDeviceName() });
        if (seq === generation.current) setLease(result);
      }
      if (seq === generation.current) setError(null);
    } catch (err) {
      if (seq === generation.current) {
        setError(err instanceof Error ? err.message : String(err));
        setLease(null);
      }
    } finally {
      if (seq === generation.current) {
        pending.current = false;
        setChangingLease(false);
      }
    }
  };

  const send = async (data: string, draft?: string) => {
    if (!canWrite || !data || pending.current) return;
    const seq = generation.current;
    pending.current = true;
    setSending(true);
    try {
      const result = await request<{ ok: boolean }>("terminal.input", { terminalId, data });
      if (seq !== generation.current) return;
      if (!result?.ok) throw new Error("终端未接收输入，请检查终端状态。");
      setLease((current) => current?.granted ? { ...current, expiresAt: Date.now() + INPUT_IDLE_MS } : current);
      if (draft !== undefined) setInput((current) => current === draft ? "" : current);
      setError(null);
    } catch (err) {
      if (seq === generation.current) {
        setError(err instanceof Error ? err.message : String(err));
        setLease(null);
      }
    } finally {
      if (seq === generation.current) {
        pending.current = false;
        setSending(false);
      }
    }
  };
  const submit = () => {
    if (input) void send(`${input}\r`, input);
  };

  const status = !terminalId ? "终端地址无效" : !connected ? "电脑离线，镜像已暂停" : exited ? "终端已退出" :
    busy ? "正在连接…" : !info ? "未连接" : canWrite ? "可输入" :
    lease?.holder ? `只读 · ${lease.holder} 正在输入` : "只读";

  return (
    <Screen>
      <TopBar
        subtitle={info ? `${info.shell}   ·   ${info.cols} × ${info.rows}` : undefined}
        title={info ? basename(info.cwd.replace(/\\/g, "/")) : "终端镜像"}
        onBack={() => router.canGoBack() ? router.back() : router.replace("/(tabs)/terminals")}
        right={
          theme.monochrome ? <CircleButton icon={Ellipsis} label="终端操作" onPress={() => setOptions(true)} /> : <CircleButton
            icon={RefreshCw}
            label="重新连接终端"
            onPress={() => void attach()}
            disabled={busy || !connected || changingLease || sending}
          />
        }
      />
      <KeyboardViewport style={[styles.body, theme.monochrome && { margin: 0, borderRadius: 0 }]} bottomInset={!!theme.monochrome && canWrite}>
        {error ? <Banner text={error} tone="red" onDismiss={() => setError(null)} /> : null}
        <View style={[styles.leaseBar, { backgroundColor: theme.terminalHeader, borderBottomColor: theme.terminal }]}>
          {busy ? <ActivityIndicator color={theme.terminalText} /> :
            canWrite ? <SquareTerminal size={18} color="#68E0BD" /> : <Lock size={17} color={theme.terminalText} />}
          <Text accessibilityLiveRegion="polite" numberOfLines={2} style={[styles.status, { color: theme.terminalText }]}>
            {status}
          </Text>
          {ready ? (
            <Button
              label={canWrite ? "释放输入权" : "申请输入权"}
              size="sm"
              variant={canWrite ? "danger" : "secondary"}
              onPress={() => void changeLease()}
              loading={changingLease}
              disabled={sending}
            />
          ) : null}
        </View>
        <ScrollView
          style={[styles.terminal, { backgroundColor: theme.terminal }]}
          ref={scrollRef}
          contentContainerStyle={styles.outputContent}
          keyboardDismissMode={theme.monochrome ? "interactive" : "on-drag"}
          {...tailLayout}
          scrollEventThrottle={64}
          onContentSizeChange={() => {
            if (followOutput.current) scrollRef.current?.scrollToEnd({ animated: false });
          }}
        >
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <Text selectable style={[styles.output, { color: theme.terminalText }]}>{output || (ready ? "暂无输出" : "")}</Text>
          </ScrollView>
        </ScrollView>
        {canWrite ? (
          <Appear offset={18} style={[styles.controls, { backgroundColor: theme.bgElevated, borderTopColor: theme.border, paddingBottom: Math.max(insets.bottom, spacing.s) }]}>
            <View style={styles.quickRow}>
              {QUICK_KEYS.map((key) => (
                <PressableScale
                  key={key.label}
                  accessibilityLabel={key.label}
                  disabled={sending || changingLease}
                  onPress={() => void send(key.data)}
                  scaleTo={pressScale.strong}
                  haptic={Haptics.ImpactFeedbackStyle.Light}
                  containerStyle={styles.flex}
                  style={(pressed) => [
                    styles.keycap,
                    {
                      backgroundColor: pressed ? theme.bgHover : theme.bgSubtle,
                      borderColor: theme.borderStrong
                    }
                  ]}
                >
                  <Text style={[styles.keycapText, { color: theme.text }]}>{key.label}</Text>
                </PressableScale>
              ))}
            </View>
            <View style={[styles.inputRow, { backgroundColor: theme.bgSubtle, borderColor: theme.border }]}>
              <TextInput
                accessibilityLabel="终端输入"
                value={input}
                onChangeText={setInput}
                editable={!changingLease}
                placeholder="输入内容，回车发送"
                placeholderTextColor={theme.textSecondary}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="off"
                spellCheck={false}
                underlineColorAndroid="transparent"
                onSubmitEditing={submit}
                submitBehavior="submit"
                returnKeyType="send"
                style={[styles.input, { color: theme.text }]}
              />
              <PressableScale
                accessibilityLabel="发送到终端"
                disabled={sending || changingLease || !input}
                onPress={submit}
                scaleTo={pressScale.strong}
                haptic={Haptics.ImpactFeedbackStyle.Light}
                style={styles.sendButton}
              >
                {sending ? <ActivityIndicator color={theme.textSecondary} /> :
                  <Send size={21} color={input ? theme.accent : theme.textTertiary} strokeWidth={2.1} />}
              </PressableScale>
            </View>
          </Appear>
        ) : null}
      </KeyboardViewport>
      <Sheet art="terminal" title="终端操作" visible={options} onDismiss={exit.onDismiss} onClose={() => setOptions(false)}>
        <ScrollView contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: 16 }}>
          <ListRow title="刷新输出" icon={RefreshCw} hideBorder={false} disabled={busy || !connected || changingLease || sending}
            onPress={() => { setOptions(false); void attach(); }} />
          <ListRow title="查看电脑屏幕" icon={Monitor} hideBorder={false} chevron onPress={() => exit.leave(() => router.push("/computer"))} />
          <ListRow title="断开镜像" icon={Unplug} destructive onPress={() => exit.leave(() => router.canGoBack() ? router.back() : router.replace("/(tabs)/terminals"))} />
        </ScrollView>
      </Sheet>
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  body: { flex: 1, margin: spacing.s, marginBottom: 0, borderRadius: radius.l, overflow: "hidden" },
  leaseBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s,
    minHeight: 56,
    paddingHorizontal: spacing.m,
    paddingVertical: spacing.xs,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  status: { ...typeScale.footnote, flex: 1 },
  terminal: { flex: 1 },
  outputContent: { padding: spacing.l, paddingBottom: spacing.xxl },
  output: { fontFamily: monoFont, fontSize: 13.5, lineHeight: 21 },
  controls: {
    paddingHorizontal: spacing.s,
    paddingTop: spacing.s,
    gap: spacing.s,
    borderTopWidth: StyleSheet.hairlineWidth
  },
  quickRow: { flexDirection: "row", gap: 6 },
  keycap: {
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radius.xs + 2,
    borderWidth: StyleSheet.hairlineWidth
  },
  keycapText: { fontFamily: monoFont, fontSize: 12.5, fontWeight: "500" },
  inputRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s,
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth
  },
  input: { flex: 1, minHeight: 46, paddingLeft: spacing.m, fontSize: 15 },
  sendButton: { width: 44, height: 44, alignItems: "center", justifyContent: "center" }
});
