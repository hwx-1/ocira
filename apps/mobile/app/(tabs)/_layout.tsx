import { Tabs } from "expo-router/js-tabs";
import { useEffect, useRef } from "react";
import { Animated, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ListChecks, MessageSquare, Settings, Terminal } from "lucide-react-native";
import { useRemote } from "@/state/remote";
import { useTheme } from "@/theme/ThemeProvider";
import { radius, spacing } from "@/theme/tokens";
import type { IconComponent } from "@/components/ui";

/** Tab 图标：选中时图标被一层胶囊底色托起，并带一次弹簧缩放 */
function TabIcon({ icon: Icon, focused }: { icon: IconComponent; focused: boolean }) {
  const { theme } = useTheme();
  const progress = useRef(new Animated.Value(focused ? 1 : 0)).current;

  useEffect(() => {
    Animated.spring(progress, {
      toValue: focused ? 1 : 0,
      useNativeDriver: true,
      speed: 26,
      bounciness: 10
    }).start();
  }, [focused, progress]);

  // 卸载时停掉还在跑的弹簧，避免原生动画节点继续向 JS 推送（会刷警告）
  useEffect(() => () => progress.stopAnimation(), [progress]);

  return (
    <View style={styles.tabIcon}>
      <Animated.View
        style={[
          styles.tabPill,
          {
            backgroundColor: theme.accentSoft,
            opacity: progress,
            transform: [{ scale: progress.interpolate({ inputRange: [0, 1], outputRange: [0.5, 1] }) }]
          }
        ]}
      />
      <Animated.View
        style={{ transform: [{ scale: progress.interpolate({ inputRange: [0, 1], outputRange: [1, 1.08] }) }] }}
      >
        <Icon size={22} color={focused ? theme.text : theme.textTertiary} strokeWidth={focused ? 2.2 : 1.8} />
      </Animated.View>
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
        tabBarInactiveTintColor: theme.textTertiary,
        tabBarStyle: {
          backgroundColor: theme.bg,
          borderTopColor: theme.border,
          borderTopWidth: StyleSheet.hairlineWidth,
          height: 62 + insets.bottom,
          paddingTop: 6,
          paddingBottom: insets.bottom
        },
        tabBarItemStyle: { paddingVertical: 2 },
        tabBarLabelStyle: { fontSize: 11, fontWeight: "600", marginTop: 2 },
        tabBarBadgeStyle: {
          backgroundColor: theme.red,
          color: "#ffffff",
          fontSize: 10,
          fontWeight: "700",
          minWidth: 17,
          height: 17,
          lineHeight: 14
        },
        sceneStyle: { backgroundColor: theme.bg }
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: "对话",
          tabBarIcon: ({ focused }) => <TabIcon icon={MessageSquare} focused={focused} />
        }}
      />
      <Tabs.Screen
        name="tasks"
        options={{
          title: "任务",
          tabBarIcon: ({ focused }) => <TabIcon icon={ListChecks} focused={focused} />,
          tabBarBadge: approvals.length > 0 ? approvals.length : undefined
        }}
      />
      <Tabs.Screen
        name="terminals"
        options={{
          title: "终端",
          tabBarIcon: ({ focused }) => <TabIcon icon={Terminal} focused={focused} />
        }}
      />
      <Tabs.Screen
        name="settings"
        options={{
          title: "设置",
          tabBarIcon: ({ focused }) => <TabIcon icon={Settings} focused={focused} />
        }}
      />
    </Tabs>
  );
}

const styles = StyleSheet.create({
  tabIcon: {
    width: 52,
    height: 30,
    alignItems: "center",
    justifyContent: "center"
  },
  tabPill: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    borderRadius: radius.pill,
    marginHorizontal: spacing.xs
  }
});
