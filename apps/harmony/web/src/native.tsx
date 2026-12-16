import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import * as Web from "react-native-web";
import type { ViewProps } from "react-native";
import { invoke, listen } from "./bridge";
import { openBrowserAsync } from "./device";
import { scanInProgress } from "./media";

export * from "react-native-web";
export const Platform = { ...Web.Platform, OS: "harmony" };
export const Linking = { openSettings: () => invoke("settings.open"), openURL: openBrowserAsync };
export const Share = { share: ({ message }: { message: string }) => invoke("share", { message }) };

// The Stage window already excludes system bars. Do not double-pad the UI.
const insets = { top: 0, left: 0, bottom: 0, right: 0 };
export const useSafeAreaInsets = () => insets;
export function SafeAreaProvider({ children }: { children: ReactNode }) { return children; }
export function SafeAreaView({ edges, ...rest }: ViewProps & { edges: string[] }) {
  return <Web.View {...rest} />;
}

// Scan Kit may briefly obscure the ability. Do not stop the shared camera
// screen until the outstanding system scan returns.
const watchers = new Set<(state: string) => void>();
let nativeState = "active";
let state = Web.AppState.currentState as string;
function syncState() {
  const next = nativeState === "background" || Web.AppState.currentState === "background" ? "background" : "active";
  if (state === next) return;
  state = next;
  if (next === "background" && scanInProgress()) return;
  for (const watcher of watchers) watcher(next);
}
listen<string>("app.state", value => {
  nativeState = value;
  syncState();
});
Web.AppState.addEventListener("change", syncState);
export const AppState = {
  get currentState() { return state; },
  addEventListener(type: "change", listener: (state: string) => void) {
    watchers.add(listener);
    return { remove: () => { watchers.delete(listener); } };
  }
};

// RESIZE_CONTENT shrinks both viewports. Native IME visibility is therefore
// distinct from any *remaining* occlusion: returning the actual OS height to
// a sheet here would inset the already resized window twice.
function overlap() {
  const vv = window.visualViewport;
  const height = vv && vv.scale === 1 ? Math.round(innerHeight - vv.height - vv.offsetTop) : 0;
  return height > 72 ? height : 0;
}
const keyboardListeners = new Set<() => void>();
let nativeKeyboard = false;
let remaining = overlap();
let keyboardVisible = remaining > 0;
function updateKeyboard() {
  const height = overlap();
  const visible = nativeKeyboard || height > 0;
  if (keyboardVisible === visible && remaining === height) return;
  keyboardVisible = visible;
  remaining = height;
  for (const listener of keyboardListeners) listener();
}
listen<boolean>("keyboard.visible", visible => {
  nativeKeyboard = visible === true;
  updateKeyboard();
});
window.visualViewport?.addEventListener("resize", updateKeyboard);
window.visualViewport?.addEventListener("scroll", updateKeyboard);
window.addEventListener("resize", updateKeyboard);
function subscribeKeyboard(listener: () => void) {
  keyboardListeners.add(listener);
  return () => { keyboardListeners.delete(listener); };
}
export function useKeyboardVisible() {
  return useSyncExternalStore(subscribeKeyboard, () => keyboardVisible);
}
export const Keyboard = {
  ...Web.Keyboard,
  isVisible: () => keyboardVisible,
  metrics: () => keyboardVisible ? { height: remaining, screenY: innerHeight - remaining } : undefined,
  addListener(name: string, listener: (event: unknown) => void) {
    const remove = subscribeKeyboard(() => {
      if (name === (keyboardVisible ? "keyboardDidShow" : "keyboardDidHide")) {
        listener({ endCoordinates: Keyboard.metrics() });
      }
    });
    return { remove };
  }
};

// RN Web's stock RefreshControl ignores gestures. It is mounted as the
// first child of the scroll container for both FlatList and ScrollView.
export function RefreshControl({ refreshing, onRefresh, tintColor }: {
  refreshing: boolean; onRefresh: () => void; tintColor: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pull, setPull] = useState(0);
  const handler = useRef(onRefresh);
  handler.current = onRefresh;
  useEffect(() => {
    const list = ref.current?.parentElement;
    if (!list || refreshing) return;
    let start: Touch | undefined;
    let distance = 0;
    const begin = (e: TouchEvent) => {
      start = !list.scrollTop && e.touches.length === 1 ? e.touches[0] : undefined;
    };
    const cancel = () => { start = undefined; distance = 0; setPull(0); };
    const move = (e: TouchEvent) => {
      if (!start) return;
      const point = e.touches[0];
      const delta = point.clientY - start.clientY;
      if (list.scrollTop > 0 || delta < 0 || Math.abs(point.clientX - start.clientX) > delta || e.touches.length !== 1) {
        return cancel();
      }
      distance = Math.min(delta * 0.5, 58);
      if (distance > 3 && e.cancelable) e.preventDefault();
      setPull(distance);
    };
    const end = () => {
      if (distance >= 36) handler.current();
      cancel();
    };
    list.addEventListener("touchstart", begin, { passive: true });
    list.addEventListener("touchmove", move, { passive: false });
    list.addEventListener("touchend", end);
    list.addEventListener("touchcancel", cancel);
    return () => {
      list.removeEventListener("touchstart", begin);
      list.removeEventListener("touchmove", move);
      list.removeEventListener("touchend", end);
      list.removeEventListener("touchcancel", cancel);
    };
  }, [refreshing]);
  return <div ref={ref} style={{ height: refreshing ? 36 : pull, flexShrink: 0, overflow: "hidden", alignContent: "center" }}>
    {refreshing || pull > 0 ? <Web.ActivityIndicator color={tintColor} accessibilityLabel="刷新" /> : null}
  </div>;
}

// RNW dispatches DOM TouchEvent / MouseEvent here, not RN's responder event.
// Preserve the drag threshold in computer.tsx; never turn a scroll into a click.
function withPosition<T extends { nativeEvent: unknown; currentTarget: unknown }>(event: T): T {
  const native = event.nativeEvent as MouseEvent | TouchEvent;
  const touches = "touches" in native ? native.touches : undefined;
  const point = "touches" in native ? native.touches[0] : native;
  const rect = (event.currentTarget as Element).getBoundingClientRect();
  if (!point) return event;
  return Object.create(event, {
    nativeEvent: { value: {
      ...native, touches, pageX: point.pageX, pageY: point.pageY,
      locationX: point.clientX - rect.left, locationY: point.clientY - rect.top
    } }
  });
}
export function Pressable(props: React.ComponentProps<typeof Web.Pressable>) {
  const { onTouchStart, onTouchMove, onPress } = props;
  if (!onTouchStart || !onTouchMove || !onPress) return <Web.Pressable {...props} />;
  return <Web.Pressable {...props}
    onTouchStart={event => onTouchStart(withPosition(event))}
    onTouchMove={event => onTouchMove(withPosition(event))}
    onPress={event => onPress(withPosition(event))} />;
}
