import { useRouter } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { Laptop, Lock, Menu, Monitor, PlugZap, RefreshCw, Terminal } from "lucide-react-native";
import { CircleButton, ListRow, SectionLabel, TopBar } from "@/components/ChatChrome";
import { Appear, Banner, EmptyState, Screen } from "@/components/ui";
import { basename } from "@/lib/format";
import type { TerminalInfo } from "@/lib/types";
import { useDrawer } from "@/state/drawer";
import { useRemote } from "@/state/remote";
import { useTheme } from "@/theme/ThemeProvider";
import { spacing, typeScale } from "@/theme/tokens";

/** 桌面端交互终端列表：扁平化列表 + 电脑屏幕快捷入口 */
export default function TerminalsScreen() {
  const router = useRouter();
  const { theme } = useTheme();
  const { openDrawer } = useDrawer();
  const { active, peerOnline, protocol, capabilities, request } = useRemote();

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
  const computerSupported = capabilities.includes("remote.computer.v1");

  return (
    <Screen>
      <TopBar
        left={<CircleButton icon={Menu} label="打开历史与菜单" onPress={openDrawer} />}
        title="终端"
        right={
          active ? (
            <CircleButton
              icon={RefreshCw}
              label="刷新终端"
              onPress={() => void handleRefresh()}
              disabled={refreshing}
            />
          ) : undefined
        }
      />

      <ScrollView
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void handleRefresh()}
            tintColor={theme.textTertiary}
          />
        }
      >
        {error ? <Banner text={error} tone="red" onDismiss={() => setError(null)} /> : null}

        {!active ? (
          <EmptyState
            icon={PlugZap}
            title="尚未连接桌面端"
            subtitle="先配对并连接桌面端，再回来镜像交互终端或查看电脑屏幕。"
            actionLabel="去配对桌面端"
            onAction={() => router.push("/pair")}
          />
        ) : (
          <Appear>
            <ListRow
              icon={Laptop}
              iconColor={peerOnline ? theme.text : theme.textTertiary}
              title={active.hostName}
              subtitle={peerOnline ? `在线 · 端到端加密 v${protocol}` : "桌面端离线"}
            />

            {peerOnline && computerSupported ? (
              <ListRow
                icon={Monitor}
                iconColor={theme.blue}
                title="电脑屏幕与受控触控"
                subtitle="单步截图 · 每次点击与按键需桌面确认"
                chevron
                onPress={() => router.push("/computer")}
              />
            ) : null}

            {!peerOnline ? (
              <EmptyState icon={Terminal} title="桌面端离线" subtitle="桌面端上线后会自动列出已开启的终端。" />
            ) : !supported ? (
              <View style={styles.bannerGap}>
                <Banner text="桌面端不支持终端镜像（缺少 terminal.mirror.v1 能力位）" tone="amber" />
              </View>
            ) : (
              <>
                <SectionLabel>桌面端终端</SectionLabel>
                {terminals.length === 0 ? (
                  <EmptyState
                    icon={Terminal}
                    title="桌面端没有打开的终端"
                    subtitle="在桌面端开一个交互终端后，这里会出现并可以镜像。"
                  />
                ) : (
                  terminals.map((terminal, idx) => (
                    <ListRow
                      key={terminal.terminalId}
                      dotColor={theme.green}
                      dotPulse
                      title={basename(terminal.cwd)}
                      subtitle={`${terminal.shell} · ${terminal.cols}×${terminal.rows} · pid ${terminal.pid}`}
                      chevron
                      hideBorder={idx === terminals.length - 1}
                      onPress={() =>
                        router.push({ pathname: "/terminal/[id]", params: { id: terminal.terminalId } })
                      }
                    />
                  ))
                )}

                <View style={styles.noteRow}>
                  <Lock size={14} color={theme.textTertiary} strokeWidth={1.9} />
                  <Text style={[styles.noteText, { color: theme.textTertiary }]}>
                    未挂载的终端不会向手机投递输出。镜像默认只读，申请输入权后才能发送命令。
                  </Text>
                </View>
              </>
            )}
          </Appear>
        )}
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: spacing.l, paddingBottom: spacing.xxl },
  bannerGap: { marginTop: spacing.m },
  noteRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: spacing.s,
    marginTop: spacing.l,
    paddingHorizontal: 2
  },
  noteText: {
    ...typeScale.caption,
    fontWeight: "400",
    lineHeight: 18,
    flex: 1
  }
});
