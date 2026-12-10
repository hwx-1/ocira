import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState, type ElementRef } from "react";
import { KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import * as Haptics from "expo-haptics";
import { RefreshCw, Send } from "lucide-react-native";
import { Banner, Button, Header, IconButton, Pill, PressableScale, Screen, StatusDot } from "@/components/ui";
import { basename, stripAnsi } from "@/lib/format";
import type { TerminalAttachResult, TerminalInputLease } from "@/lib/types";
import { useRemote } from "@/state/remote";
import { useTheme } from "@/theme/ThemeProvider";
import { monoFont, pressScale, radius, spacing, typeScale } from "@/theme/tokens";

const MAX_BUFFER = 200 * 1024;
const QUICK_KEYS: Array<{ label: string; data: string }> = [
  { label: "Esc", data: "\u001b" },
  { label: "Tab", data: "\t" },
  { label: "Ctrl-C", data: "\u0003" },
  { label: "Enter", data: "\r" }
];

/** 终端镜像：只读输出 + 输入租约（同一时刻只允许一端写入） */
export default function TerminalMirrorScreen() {
  const router = useRouter();
  const { theme } = useTheme();
  const params = useLocalSearchParams<{ id?: string | string[] }>();
  const terminalId = Array.isArray(params.id) ? params.id[0] : params.id ?? "";
  const { request, subscribeEvents, peerOnline } = useRemote();

  const [output, setOutput] = useState("");
  const [info, setInfo] = useState<TerminalAttachResult["info"] | null>(null);
  const [exited, setExited] = useState(false);
  const [lease, setLease] = useState<TerminalInputLease | null>(null);
  const [input, setInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const scrollRef = useRef<ElementRef<typeof ScrollView>>(null);

  const attach = useCallback(async () => {
    if (!peerOnline || !terminalId) return;
    setBusy(true);
    try {
      const result = await request<TerminalAttachResult>("terminal.attach", { terminalId });
      setInfo(result.info);
      setOutput(stripAnsi(result.snapshot ?? ""));
      setExited(false);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [peerOnline, request, terminalId]);

  useEffect(() => {
    void attach();
  }, [attach]);

  useEffect(
    () =>
      subscribeEvents((event) => {
        if (String(event.terminalId ?? "") !== terminalId) return;
        if (event.type === "terminal.output") {
          const data = stripAnsi(String(event.data ?? ""));
          setOutput((prev) => (prev + data).slice(-MAX_BUFFER));
        } else if (event.type === "terminal.exit") {
          setExited(true);
          setLease(null);
        }
      }),
    [subscribeEvents, terminalId]
  );

  useEffect(() => {
    scrollRef.current?.scrollToEnd({ animated: false });
  }, [output]);

  const claim = async () => {
    try {
      const result = await request<TerminalInputLease>("terminal.claimInput", { terminalId, clientId: "iPhone" });
      setLease(result);
      setError(result.granted ? null : `输入权被「${result.holder ?? "其他设备"}」占用`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const release = async () => {
    try {
      await request("terminal.releaseInput", { terminalId });
      setLease(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const send = async (data: string) => {
    if (!data) return;
    try {
      await request("terminal.input", { terminalId, data });
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setLease(null);
    }
  };

  const canWrite = Boolean(lease?.granted) && !exited;

  return (
    <Screen>
      <Header
        title={info ? basename(info.cwd) : "终端镜像"}
        subtitle={info ? `${info.shell} · ${info.cols}×${info.rows} · pid ${info.pid}` : terminalId}
        onBack={() => router.back()}
        right={
          <IconButton icon={RefreshCw} label="重新挂载" onPress={() => void attach()} disabled={busy || !peerOnline} variant="soft" />
        }
      />

      <KeyboardAvoidingView
        style={styles.body}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        keyboardVerticalOffset={88}
      >
        {error ? <Banner text={error} tone="red" onDismiss={() => setError(null)} /> : null}
        {!peerOnline ? <Banner text="桌面端离线，镜像已暂停。" tone="amber" /> : null}

        <View style={[styles.leaseBar, { backgroundColor: theme.bgSubtle, borderColor: theme.border }]}>
          <StatusDot color={exited ? theme.textTertiary : theme.green} pulse={!exited} size={7} />
          <Pill label={exited ? "已退出" : "运行中"} tone={exited ? "neutral" : "green"} />
          {lease?.granted ? (
            <Pill label="持有输入权" tone="blue" />
          ) : (
            <Pill label={lease?.holder ? `输入权：${lease.holder}` : "只读"} tone="neutral" />
          )}
          <View style={styles.flex} />
          {lease?.granted ? (
            <Button label="释放" size="sm" variant="ghost" onPress={() => void release()} />
          ) : (
            <Button
              label="申请输入权"
              size="sm"
              variant="secondary"
              onPress={() => void claim()}
              disabled={!peerOnline || exited}
            />
          )}
        </View>

        <View style={[styles.terminal, { backgroundColor: theme.bgSidebar, borderColor: theme.border }]}>
          <View style={[styles.terminalBar, { borderBottomColor: theme.border }]}>
            <View style={[styles.windowDot, { backgroundColor: theme.red }]} />
            <View style={[styles.windowDot, { backgroundColor: theme.amber }]} />
            <View style={[styles.windowDot, { backgroundColor: theme.green }]} />
            <View style={styles.flex} />
            <Text style={[styles.terminalBarText, { color: theme.textTertiary }]} numberOfLines={1}>
              {info ? basename(info.cwd) : terminalId}
            </Text>
          </View>
          <ScrollView ref={scrollRef} contentContainerStyle={styles.outputContent}>
            <ScrollView horizontal showsHorizontalScrollIndicator={false}>
              <Text style={[styles.output, { color: theme.text }]}>{output || "（暂无输出）"}</Text>
            </ScrollView>
          </ScrollView>
        </View>

        <View style={styles.quickRow}>
          {QUICK_KEYS.map((key) => (
            <PressableScale
              key={key.label}
              accessibilityLabel={key.label}
              disabled={!canWrite}
              onPress={() => void send(key.data)}
              scaleTo={pressScale.strong}
              haptic={Haptics.ImpactFeedbackStyle.Light}
              containerStyle={styles.keycapContainer}
              style={[
                styles.keycap,
                {
                  backgroundColor: theme.bgSubtle,
                  borderColor: theme.borderStrong,
                  opacity: canWrite ? 1 : 0.4
                }
              ]}
            >
              <Text style={[styles.keycapText, { color: theme.text }]}>{key.label}</Text>
            </PressableScale>
          ))}
        </View>

        <View style={styles.inputRow}>
          <TextInput
            value={input}
            onChangeText={setInput}
            editable={canWrite}
            placeholder={canWrite ? "输入内容，回车发送" : "先申请输入权才能写入"}
            placeholderTextColor={theme.textTertiary}
            autoCapitalize="none"
            autoCorrect={false}
            onSubmitEditing={() => {
              const text = input;
              setInput("");
              void send(`${text}\r`);
            }}
            style={[
              styles.input,
              {
                color: theme.text,
                backgroundColor: theme.bg,
                borderColor: theme.borderStrong,
                opacity: canWrite ? 1 : 0.5
              }
            ]}
          />
          <PressableScale
            accessibilityLabel="发送"
            disabled={!canWrite || !input}
            onPress={() => {
              const text = input;
              setInput("");
              void send(`${text}\r`);
            }}
            scaleTo={pressScale.strong}
            haptic={Haptics.ImpactFeedbackStyle.Light}
            style={[styles.sendButton, { backgroundColor: theme.accent, opacity: canWrite && input ? 1 : 0.3 }]}
          >
            <Send size={17} color={theme.accentContrast} strokeWidth={2.2} />
          </PressableScale>
        </View>
      </KeyboardAvoidingView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  body: { flex: 1, paddingHorizontal: spacing.l, paddingTop: spacing.m, paddingBottom: spacing.l, gap: spacing.s },
  leaseBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s,
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.m,
    paddingVertical: spacing.s
  },
  terminal: {
    flex: 1,
    borderRadius: radius.l,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden"
  },
  terminalBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: spacing.m,
    paddingVertical: spacing.s,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  windowDot: { width: 10, height: 10, borderRadius: radius.pill },
  terminalBarText: { ...typeScale.caption, fontWeight: "400" },
  outputContent: { padding: spacing.m },
  output: { fontFamily: monoFont, fontSize: 12, lineHeight: 17 },
  quickRow: { flexDirection: "row", gap: spacing.s },
  keycapContainer: { flex: 1 },
  keycap: {
    height: 38,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radius.s,
    borderWidth: StyleSheet.hairlineWidth
  },
  keycapText: { fontFamily: monoFont, fontSize: 12, fontWeight: "600" },
  inputRow: { flexDirection: "row", alignItems: "center", gap: spacing.s },
  input: {
    flex: 1,
    height: 46,
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.m,
    fontSize: 15
  },
  sendButton: {
    width: 46,
    height: 46,
    borderRadius: radius.m,
    alignItems: "center",
    justifyContent: "center"
  }
});
