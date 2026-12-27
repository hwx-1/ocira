import { Tabs } from "expo-router/js-tabs";
import { Talk, Jobs, Team, Controls } from "@/components/OciraIcons";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { groupAccess } from "@/groups/group-chat";
import { useRemote } from "@/state/remote";
import { useTheme } from "@/theme/ThemeProvider";
import { StyleSheet, View } from "react-native";

function TabIcon({ icon: Icon, focused }: { icon: typeof Talk; focused: boolean }) {
  const { theme } = useTheme();
  return (
    <View style={[styles.icon, focused && { backgroundColor: theme.accentSoft }]}>
      <Icon size={23} color={focused ? theme.accent : theme.textSecondary} strokeWidth={focused ? 2.05 : 1.75} />
    </View>
  );
}

export default function TabsLayout() {
  const { theme } = useTheme();
  const { approvals, peerOnline, capabilities } = useRemote();
  const insets = useSafeAreaInsets();
  const pending = approvals.filter(item => !item.status || item.status === "pending").length;
  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: theme.accent,
        tabBarInactiveTintColor: theme.textSecondary,
        tabBarLabelPosition: "below-icon",
        tabBarHideOnKeyboard: true,
        tabBarIconStyle: { width: 52, height: 30 },
        tabBarLabelStyle: { fontSize: 11.5, lineHeight: 17, fontWeight: "600", marginTop: 3 },
        tabBarStyle: {
          backgroundColor: theme.bgGlass,
          borderTopColor: theme.border,
          borderTopWidth: StyleSheet.hairlineWidth,
          height: 65 + insets.bottom,
          paddingTop: 6,
          paddingBottom: insets.bottom + 5
        },
        tabBarBadgeStyle: {
          backgroundColor: theme.red,
          color: theme.mode === "dark" ? theme.bg : "#ffffff",
          fontSize: 10,
          fontWeight: "700"
        },
        sceneStyle: { backgroundColor: theme.bg }
      }}
    >
      <Tabs.Screen name="index" options={{
        title: "对话",
        tabBarIcon: ({ focused }) => <TabIcon icon={Talk} focused={focused} />
      }} />
      <Tabs.Screen name="tasks" options={{
        title: "任务",
        tabBarIcon: ({ focused }) => <TabIcon icon={Jobs} focused={focused} />,
        tabBarBadge: pending > 99 ? "99+" : pending || undefined
      }} />
      <Tabs.Screen name="groups" options={{
        title: "群聊",
        href: peerOnline && groupAccess(capabilities).read ? undefined : null,
        tabBarIcon: ({ focused }) => <TabIcon icon={Team} focused={focused} />
      }} />
      {/* Retain terminal deep links and return navigation without a top-level tab. */}
      <Tabs.Screen name="terminals" options={{ href: null }} />
      <Tabs.Screen name="settings" options={{
        title: "设置",
        tabBarIcon: ({ focused }) => <TabIcon icon={Controls} focused={focused} />
      }} />
    </Tabs>
  );
}

const styles = StyleSheet.create({
  icon: { width: 52, height: 30, borderRadius: 17, alignItems: "center", justifyContent: "center" }
});
