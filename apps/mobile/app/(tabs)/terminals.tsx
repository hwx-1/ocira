import { useRouter } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { ChevronRight, PlugZap, RefreshCw, Terminal } from "lucide-react-native";
import {
  Appear,
  Banner,
  Card,
  EmptyState,
  Header,
  IconButton,
  IconTile,
  Pill,
  PressableScale,
  Screen
} from "@/components/ui";
import { basename } from "@/lib/format";
import type { TerminalInfo } from "@/lib/types";
import { useRemote } from "@/state/remote";
import { useTheme } from "@/theme/ThemeProvider";
import { pressScale, spacing, typeScale } from "@/theme/tokens";

/** 桌面端交互终端列表：点进去做只读镜像（输入需先拿租约） */
export default function TerminalsScreen() {
  const router = useRouter();
  const { theme } = useTheme();
  const { active, peerOnline, capabilities, request } = useRemote();

  const [terminals, setTerminals] = useState<TerminalInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    if (!active || !peerOnline) {
      setTerminals([]);
      return;
    }
    try {
      const result = await request<{ terminals: TerminalInfo[] }>("terminal.list", {});
      setTerminals(result.terminals ?? []);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [active, peerOnline, request]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleRefresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const supported = capabilities.includes("terminal.mirror.v1");

  return (
    <Screen>
      <Header
        title="终端"
        subtitle={active ? `${active.hostName} · 已开启 ${terminals.length} 个` : "镜像桌面端的交互终端"}
        right={
          active ? (
            <IconButton icon={RefreshCw} label="刷新" onPress={() => void handleRefresh()} disabled={refreshing} variant="soft" />
          ) : null
        }
      />

      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={() => void handleRefresh()} tintColor={theme.textTertiary} />
        }
      >
        {error ? <Banner text={error} tone="red" onDismiss={() => setError(null)} /> : null}

        {!active ? (
          <EmptyState
            icon={PlugZap}
            title="尚未连接桌面端"
            subtitle="先在「任务」页配对并连接桌面端，再回来镜像终端。"
          />
        ) : !peerOnline ? (
          <EmptyState icon={Terminal} title="桌面端离线" subtitle="桌面端上线后会自动列出已开启的终端。" />
        ) : !supported ? (
          <Banner text="桌面端不支持终端镜像（缺少 terminal.mirror.v1 能力位）" tone="amber" />
        ) : terminals.length === 0 ? (
          <EmptyState
            icon={Terminal}
            title="桌面端没有打开的终端"
            subtitle="在桌面端开一个交互终端后，这里会出现并可以镜像。"
          />
        ) : (
          <Appear>
            <Card padded={false}>
              {terminals.map((terminal, index) => (
                <PressableScale
                  key={terminal.terminalId}
                  accessibilityLabel={`终端 ${basename(terminal.cwd)}`}
                  onPress={() => router.push({ pathname: "/terminal/[id]", params: { id: terminal.terminalId } })}
                  scaleTo={pressScale.subtle}
                  style={(pressed) => [
                    styles.row,
                    {
                      borderTopWidth: index === 0 ? 0 : StyleSheet.hairlineWidth,
                      borderTopColor: theme.border,
                      backgroundColor: pressed ? theme.bgHover : "transparent"
                    }
                  ]}
                >
                  <IconTile icon={Terminal} tone="green" size={36} />
                  <View style={styles.flex}>
                    <Text style={[styles.title, { color: theme.text }]} numberOfLines={1}>
                      {basename(terminal.cwd)}
                    </Text>
                    <Text style={[styles.meta, { color: theme.textTertiary }]} numberOfLines={1}>
                      {terminal.shell} · {terminal.cols}×{terminal.rows} · pid {terminal.pid}
                    </Text>
                  </View>
                  <Pill label="镜像" tone="blue" />
                  <ChevronRight size={18} color={theme.textTertiary} strokeWidth={2} />
                </PressableScale>
              ))}
            </Card>
          </Appear>
        )}
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: spacing.l, paddingBottom: spacing.xxl, gap: spacing.m },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.m,
    paddingHorizontal: spacing.l,
    paddingVertical: spacing.m
  },
  title: { ...typeScale.body, fontWeight: "600" },
  meta: { ...typeScale.caption, fontWeight: "400", marginTop: 2 }
});
