import { useEffect, useMemo, useRef, useState } from "react";
import { AccessibilityInfo, Animated, Keyboard, PanResponder, Pressable, StyleSheet, Text, View } from "react-native";
import { Tabs, type BottomTabBarProps } from "expo-router/js-tabs";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import * as Haptics from "expo-haptics";
import { Controls, Jobs, Talk, Team } from "@/components/OciraIcons";
import { useReducedMotion } from "@/components/ui";
import { useDrawer } from "@/state/drawer";
import { groupAccess } from "@/groups/group-chat";
import { useRemote } from "@/state/remote";
import { useTheme } from "@/theme/ThemeProvider";
import { shadow } from "@/theme/tokens";

const allItems = [
  { name: "index", title: "对话", Icon: Talk },
  { name: "tasks", title: "任务", Icon: Jobs },
  { name: "groups", title: "群聊", Icon: Team },
  { name: "settings", title: "设置", Icon: Controls }
];

function useGlass() {
  const [opaque, setOpaque] = useState(true);
  useEffect(() => {
    if (!isLiquidGlassAvailable()) return;
    let initial = true;
    const change = AccessibilityInfo.addEventListener("reduceTransparencyChanged", value => {
      initial = false;
      setOpaque(value);
    });
    void AccessibilityInfo.isReduceTransparencyEnabled().then(value => {
      if (initial) setOpaque(value);
    }).catch(() => {});
    return () => { initial = false; change.remove(); };
  }, []);
  return !opaque;
}

function Dock({ state, descriptors, insets, emitter, navigateToTab }: BottomTabBarProps) {
  const { theme } = useTheme();
  const glass = useGlass();
  const { peerOnline, capabilities } = useRemote();
  const items = allItems.filter(item => item.name !== "groups" || (peerOnline && groupAccess(capabilities).read));
  const reduced = useReducedMotion();
  const [editing, setEditing] = useState(Keyboard.isVisible());
  const [width, setWidth] = useState(0);
  const active = items.findIndex(item => item.name === state.routes[state.index]?.name);
  const [x] = useState(() => new Animated.Value(0));
  const lastWidth = useRef(0);
  const itemWidth = width / items.length;

  useEffect(() => {
    const show = Keyboard.addListener("keyboardWillShow", () => setEditing(true));
    const hide = Keyboard.addListener("keyboardWillHide", () => setEditing(false));
    return () => { show.remove(); hide.remove(); };
  }, []);

  useEffect(() => {
    const next = Math.max(0, active) * itemWidth;
    if (reduced || lastWidth.current !== width || editing) {
      lastWidth.current = width;
      x.setValue(next);
      return;
    }
    const move = Animated.spring(x, { toValue: next, speed: 29, bounciness: 4, useNativeDriver: true });
    move.start();
    return () => move.stop();
  }, [active, editing, width, itemWidth, reduced, x]);

  // The terminal list is a destination with a back button and no dock.
  if (editing || state.routes[state.index]?.name === "terminals") return null;
  return <View style={[styles.safe, {
    paddingBottom: Math.max(8, insets.bottom - 12),
    paddingHorizontal: Math.max(15, insets.left, insets.right), backgroundColor: theme.bg
  }]}>
    <View style={[styles.frame, shadow("card", theme)]}>
      {glass
        ? <GlassView pointerEvents="none" colorScheme={theme.mode} glassEffectStyle="regular" style={[StyleSheet.absoluteFill, styles.shell]} />
        : <View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.shell, {
            borderWidth: StyleSheet.hairlineWidth, borderColor: theme.border, backgroundColor: theme.bgElevated
          }]} />}
      <View accessibilityRole="tablist" style={styles.row} onLayout={e => setWidth(e.nativeEvent.layout.width)}>
        {width > 0 && active >= 0 && <Animated.View pointerEvents="none" style={[styles.highlight, {
          backgroundColor: theme.accentSoft, width: itemWidth, transform: [{ translateX: x }]
        }]} />}
        {items.map(({ name, Icon, title }, i) => {
          const route = state.routes.find(r => r.name === name);
          if (!route) return null;
          const selected = i === active;
          const color = selected ? theme.accent : theme.textSecondary;
          const badge = descriptors[route.key].options.tabBarBadge;
          return <Pressable key={route.key} accessibilityRole="tab" accessibilityState={{ selected }}
            accessibilityLabel={badge ? title + "，" + badge + " 项待审批" : title}
            onLongPress={() => emitter.emit({ type: "tabLongPress", target: route.key })}
            onPress={() => {
              const event = emitter.emit({ type: "tabPress", target: route.key, canPreventDefault: true });
              if (selected || event.defaultPrevented) return;
              void Haptics.selectionAsync().catch(() => undefined);
              navigateToTab(route.key);
            }}
            style={({ pressed }) => [styles.item, { opacity: pressed ? .58 : 1 }]}>
            <View>
              <Icon size={23} color={color} detailColor={selected ? theme.accent : color} strokeWidth={selected ? 2.2 : 1.8} />
              {badge != null && <Text style={styles.badge}>{badge}</Text>}
            </View>
            <Text maxFontSizeMultiplier={1.45} numberOfLines={1} style={[styles.caption, { color }]}>{title}</Text>
          </Pressable>;
        })}
      </View>
    </View>
  </View>;
}

export default function AppTabs() {
  const { approvals } = useRemote();
  const { theme } = useTheme();
  const reduced = useReducedMotion();
  const { openDrawer } = useDrawer();
  // Scope the opening gesture to the tab root. A detail screen keeps UIKit's
  // back swipe and inner horizontal lists keep the rest of the screen.
  const edge = useMemo(() => PanResponder.create({
    onMoveShouldSetPanResponderCapture: (_, g) =>
      g.numberActiveTouches === 1 && g.x0 <= 21 && g.dx > 12 && g.dx > Math.abs(g.dy) * 1.6,
    onPanResponderRelease: (_, g) => {
      if (g.dx > 76 || (g.dx > 31 && g.vx > .75)) {
        Keyboard.dismiss();
        openDrawer();
      }
    }
  }), [openDrawer]);
  const count = approvals.filter(a => !a.status || a.status === "pending").length;
  return <View style={styles.content} {...edge.panHandlers}>
    <Tabs tabBar={props => <Dock {...props} />} backBehavior="history" screenOptions={{
      headerShown: false, animation: reduced ? "none" : "fade", sceneStyle: { backgroundColor: theme.bg }
    }}>
      {allItems.map(({ name, title }) => <Tabs.Screen key={name} name={name} options={{
        title, tabBarBadge: name === "tasks" && count ? count > 99 ? "99+" : count : undefined
      }} />)}
      <Tabs.Screen name="terminals" options={{ href: null }} />
    </Tabs>
  </View>;
}

const styles = StyleSheet.create({
  content: { flex: 1 },
  safe: { paddingTop: 5, alignItems: "center" },
  frame: { width: "100%", maxWidth: 490, padding: 5, borderRadius: 35 },
  shell: { borderRadius: 35, borderCurve: "continuous" },
  row: { flexDirection: "row", alignItems: "stretch" },
  highlight: { position: "absolute", top: 0, bottom: 0, left: 0, borderRadius: 29, borderCurve: "continuous" },
  item: { flex: 1, alignItems: "center", justifyContent: "center", gap: 2, minHeight: 51, paddingVertical: 4 },
  caption: { fontSize: 11, lineHeight: 15, fontWeight: "600" },
  badge: { position: "absolute", top: -4, left: 18, minWidth: 17, lineHeight: 17, borderRadius: 9,
    overflow: "hidden", backgroundColor: "#D93B34", color: "#FFF", textAlign: "center", fontSize: 11, fontWeight: "700", paddingHorizontal: 4 }
});
