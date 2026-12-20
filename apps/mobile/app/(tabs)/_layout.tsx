import { Tabs } from "expo-router/js-tabs";
import { ListChecks, MessageCircle, Settings2, Users } from "lucide-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useRemote } from "@/state/remote";
import { useTheme } from "@/theme/ThemeProvider";
import { StyleSheet, View } from "react-native";
import type { IconComponent } from "@/components/ui";

function TabIcon({ icon: Icon, focused }: { icon: IconComponent; focused: boolean }) {
  const { theme } = useTheme();
  return (
    <View style={styles.icon}>
      <Icon size={21} color={focused ? theme.text : theme.textSecondary} strokeWidth={focused ? 2.4 : 1.75} />
    </View>
  );
}

export default function TabsLayout() {
  const { theme } = useTheme();
  const { approvals } = useRemote();
  const insets = useSafeAreaInsets();
  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: theme.text,
        tabBarInactiveTintColor: theme.textSecondary,
        tabBarHideOnKeyboard: true,
        tabBarLabelStyle: { fontSize: 11, fontWeight: "600" },
        tabBarStyle: {
          backgroundColor: theme.bg,
          borderTopColor: theme.border,
          borderTopWidth: StyleSheet.hairlineWidth,
          height: 56 + insets.bottom,
          paddingTop: 4,
          paddingBottom: insets.bottom
        },
        tabBarBadgeStyle: {
          backgroundColor: theme.accent,
          color: theme.accentContrast,
          fontSize: 10,
          fontWeight: "700"
        },
        sceneStyle: { backgroundColor: theme.bg }
      }}
    >
      <Tabs.Screen name="index" options={{
        title: "对话",
        tabBarIcon: ({ focused }) => <TabIcon icon={MessageCircle} focused={focused} />
      }} />
      <Tabs.Screen name="tasks" options={{
        title: "任务",
        tabBarIcon: ({ focused }) => <TabIcon icon={ListChecks} focused={focused} />,
        tabBarBadge: approvals.length > 99 ? "99+" : approvals.length || undefined
      }} />
      <Tabs.Screen name="groups" options={{
        title: "群聊",
        tabBarIcon: ({ focused }) => <TabIcon icon={Users} focused={focused} />
      }} />
      {/* Retain terminal deep links and return navigation without a top-level tab. */}
      <Tabs.Screen name="terminals" options={{ href: null }} />
      <Tabs.Screen name="settings" options={{
        title: "设置",
        tabBarIcon: ({ focused }) => <TabIcon icon={Settings2} focused={focused} />
      }} />
    </Tabs>
  );
}

const styles = StyleSheet.create({
  icon: { width: 44, height: 26, alignItems: "center", justifyContent: "center" }
});
