import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { ActivityIndicator, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { DetailBanner } from "@/components/DetailBanner";
import { ConnectionArt } from "@/components/OciraArt";
import { Computer } from "@/components/OciraIcons";
import { Lock, PlugZap, RefreshCw, Terminal } from "lucide-react-native";
import { CircleButton, ListRow, SectionLabel, TopBar } from "@/components/ChatChrome";
import { Banner, EmptyState, Screen } from "@/components/ui";
import { basename } from "@/lib/format";
import type { TerminalInfo } from "@/lib/types";
import { useRemote } from "@/state/remote";
import { useTheme } from "@/theme/ThemeProvider";
import { radius, spacing, typeScale } from "@/theme/tokens";

export default function TerminalsScreen() {
  const router = useRouter();
  const { theme } = useTheme();
  const { active, peerOnline, capabilities, request } = useRemote();
  const pairing = active?.pairingId;
  const supported = capabilities.includes("terminal.mirror.v1");
  const computerSupported = capabilities.includes("remote.computer.v1");
  const canList = Boolean(pairing && peerOnline && supported);
  const [terminals, setTerminals] = useState<TerminalInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const requestId = useRef(0);

  const load = useCallback(async () => {
    const seq = ++requestId.current;
    if (!canList) {
      setTerminals([]);
      setError(null);
      setRefreshing(false);
      return;
    }
    setRefreshing(true);
    try {
      const result = await request<{ terminals: TerminalInfo[] }>("terminal.list", {});
      if (seq !== requestId.current) return;
      setTerminals(result.terminals ?? []);
      setError(null);
    } catch (err) {
      if (seq === requestId.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === requestId.current) setRefreshing(false);
    }
  }, [canList, request]);

  // Returning from a mirror must not leave an exited session in the list.
  useFocusEffect(useCallback(() => {
    setTerminals([]);
    setError(null);
    void load();
    return () => { requestId.current += 1; };
  }, [load, pairing]));

  return (
    <Screen>
      <TopBar
        onBack={() => router.canGoBack() ? router.back() : router.replace("/(tabs)")}
        title="终端"
        right={canList ? <CircleButton icon={RefreshCw} label="刷新终端" onPress={() => void load()} disabled={refreshing} /> : undefined}
      />
      <ScrollView
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        refreshControl={canList ? (
          <RefreshControl refreshing={refreshing && terminals.length > 0} onRefresh={() => void load()} tintColor={theme.textSecondary} />
        ) : undefined}
      >
        {!active ? (
          <EmptyState
            icon={PlugZap} artwork={<ConnectionArt />}
            title="连接你的电脑"
            subtitle="配对后可以查看桌面端的终端和屏幕。"
            actionLabel="配对桌面端"
            onAction={() => router.push("/pair")}
          />
        ) : (
          <>
            <DetailBanner dark art="terminal" title={active.hostName}
              detail={peerOnline ? `端到端加密 · ${terminals.length} 个终端` : "离线 · 等待重新连接"} />
            {peerOnline && computerSupported ? (
              <View style={[styles.cardGroup, { backgroundColor: theme.bgElevated, borderColor: theme.border }, theme.monochrome && { borderWidth: 0, paddingHorizontal: 0, borderRadius: 0, backgroundColor: theme.bg }]}>
                <ListRow
                  icon={Computer}
                  iconColor={theme.blue}
                  title="查看电脑屏幕"
                  subtitle="点击与按键需在桌面端确认"
                  hideBorder
                  chevron
                  onPress={() => router.push("/computer")}
                />
              </View>
            ) : null}
            {!peerOnline ? (
              <EmptyState icon={Terminal} title="等待电脑上线" subtitle="重新连接后会自动刷新终端。" />
            ) : !supported ? (
              <EmptyState icon={Terminal} title="暂不支持终端镜像" subtitle="请将桌面端更新到支持镜像的版本。" />
            ) : (
              <>
                {error ? <Banner text={error} tone="red" onDismiss={() => setError(null)} /> : null}
                {terminals.length === 0 ? (
                  refreshing ? <ActivityIndicator color={theme.textSecondary} style={styles.loading} /> :
                  error ? null : <EmptyState icon={Terminal} title="暂无终端" subtitle="在电脑上打开一个交互终端，然后下拉刷新。" />
                ) : (
                  <>
                    <SectionLabel>正在运行</SectionLabel>
                    <View style={[styles.cardGroup, { backgroundColor: theme.bgElevated, borderColor: theme.border }, theme.monochrome && { borderWidth: 0, paddingHorizontal: 0, borderRadius: 0, backgroundColor: theme.bg }]}>
                      {terminals.map((terminal, idx) => (
                        <ListRow
                          key={terminal.terminalId}
                          icon={Terminal}
                          iconColor={theme.green}
                          title={basename(terminal.cwd.replace(/\\/g, "/"))}
                          subtitle={`${terminal.shell} · ${terminal.cols}×${terminal.rows} · PID ${terminal.pid}`}
                          chevron
                          hideBorder={idx === terminals.length - 1}
                          onPress={() => router.push({ pathname: "/terminal/[id]", params: { id: terminal.terminalId } })}
                        />
                      ))}
                    </View>
                    <View style={styles.note}>
                      <Lock size={14} color={theme.textSecondary} strokeWidth={1.9} />
                      <Text style={[styles.noteText, { color: theme.textSecondary }]}>打开后默认只读。需要发送命令时，可申请输入权。</Text>
                    </View>
                  </>
                )}
              </>
            )}
          </>
        )}
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: spacing.l, paddingTop: spacing.s, paddingBottom: spacing.xxl, gap: spacing.m },
  cardGroup: {
    borderRadius: radius.l,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.m,
    overflow: "hidden"
  },
  loading: { paddingVertical: spacing.xl },
  note: { flexDirection: "row", alignItems: "flex-start", gap: spacing.s, paddingHorizontal: 4 },
  noteText: { ...typeScale.footnote, flex: 1 }
});
