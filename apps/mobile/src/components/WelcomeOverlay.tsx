import { Component, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Animated, AppState, BackHandler, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { createWelcomeClock, WELCOME_LOAD_LIMIT } from "../lib/welcome-transition";
import { useTheme } from "../theme/ThemeProvider";
import { useMotionPreference } from "./ui";

type Artwork = typeof import("./WelcomeScreen").WelcomeScreen;

// A broken native drawing must not take the session or navigation tree down with it.
class ArtworkBoundary extends Component<{ children: ReactNode; onError: () => void }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() { this.props.onError(); }
  render() { return this.state.failed ? null : this.props.children; }
}

function isForeground(state = AppState.currentState) {
  // RN can report null or unknown while starting; only a known interruption pauses the clock.
  return state !== "background" && state !== "inactive";
}

/** Only this shell mounts during login redirection; the router never suspends. */
export function WelcomeOverlay({ running, onFinish }: { running: boolean; onFinish: () => void }) {
  const { theme } = useTheme();
  const dark = theme.mode === "dark";
  const insets = useSafeAreaInsets();
  const preference = useMotionPreference();
  const [foreground, setForeground] = useState(isForeground);
  const [Artwork, setArtwork] = useState<Artwork | null>(null);
  const [laidOut, setLaidOut] = useState(false);
  const [fallback, setFallback] = useState(false);
  const [clock] = useState(createWelcomeClock);
  const [time] = useState(() => new Animated.Value(0));
  const finished = useRef(false);
  const finish = useRef(onFinish);
  finish.current = onFinish;
  const complete = useCallback(() => {
    if (finished.current) return;
    finished.current = true;
    finish.current();
  }, []);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => setForeground(isForeground(state)));
    setForeground(isForeground());
    return () => subscription.remove();
  }, []);

  // Android system Back dismisses the overlay instead of closing the app or popping a route behind it.
  useEffect(() => {
    if (Platform.OS !== "android") return;
    const back = BackHandler.addEventListener("hardwareBackPress", () => { complete(); return true; });
    return () => back.remove();
  }, [complete]);

  // Native Metro may include the module in the binary; defer its evaluation and SVG setup.
  useEffect(() => {
    let live = true;
    void import("./WelcomeScreen").then(({ WelcomeScreen }) => {
      if (live) setArtwork(() => WelcomeScreen);
    }).catch(() => { if (live) setFallback(true); });
    return () => { live = false; };
  }, []);

  const ready = running && laidOut && preference !== null;
  useEffect(() => {
    if (!foreground || ready || fallback) return;
    const timeout = setTimeout(() => setFallback(true), WELCOME_LOAD_LIMIT);
    return () => clearTimeout(timeout);
  }, [foreground, ready, fallback]);

  // Once the static version is visible, do not erase it if the preference changes again.
  const [staticShown, setStaticShown] = useState(false);
  const reduced = fallback || staticShown || preference === true;
  useEffect(() => {
    if (!foreground || (!ready && !fallback)) return;
    if (reduced) setStaticShown(true);
    return clock.play(reduced, (ms) => time.setValue(ms), complete);
  }, [foreground, ready, fallback, reduced, clock, time, complete]);

  return (
    <View accessibilityViewIsModal style={[StyleSheet.absoluteFill, styles.screen, { backgroundColor: dark ? "#111216" : "#faf9f5" }]}>
      {fallback ? (
        <Text accessibilityRole="header" style={[styles.fallback, { color: theme.text }]}>{"welcome\nto\norica"}</Text>
      ) : Artwork && preference !== null ? (
        <ArtworkBoundary onError={() => setFallback(true)}>
          <Artwork time={time} reduced={reduced} onReady={() => setLaidOut(true)} />
        </ArtworkBoundary>
      ) : null}
      <Pressable
        accessibilityRole="button" accessibilityLabel="跳过欢迎动画"
        onPress={complete}
        style={[styles.skip, { bottom: insets.bottom + 12 }]}
      >
        <Text style={[styles.skipLabel, { color: dark ? "#b5afbf" : "#635968" }]}>跳过</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { alignItems: "center", justifyContent: "center", zIndex: 20, elevation: 12 },
  fallback: { fontSize: 32, fontWeight: "500", textAlign: "center" },
  skip: { position: "absolute", minWidth: 64, minHeight: 44, alignItems: "center", justifyContent: "center" },
  skipLabel: { fontSize: 13, fontWeight: "500" }
});
