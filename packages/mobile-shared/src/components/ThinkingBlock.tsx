import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Animated, StyleSheet, Text, View } from "react-native";
import { ChevronDown, ChevronUp, Sparkles } from "lucide-react-native";
import { useTheme } from "../theme/ThemeProvider";
import { pressScale, radius, spacing, typeScale } from "../theme/tokens";
import { Appear, PressableScale, useReducedMotion } from "./ui";

/** 折叠后只显示进度，用户主动展开时才显示过程原文（对齐 Codex 思考折叠条）。 */
export function ThinkingBlock({
  content,
  active,
  durationMs
}: {
  content: string;
  /** 是否仍在思考阶段（含等待首字或思考流输出中） */
  active: boolean;
  /** 思考总耗时（毫秒） */
  durationMs?: number;
}) {
  const { theme } = useTheme();
  const [expanded, setExpanded] = useState(false);
  const [liveSec, setLiveSec] = useState(0);
  const startedAtRef = useRef<number | null>(null);

  useEffect(() => {
    if (!active) {
      startedAtRef.current = null;
      return;
    }
    setLiveSec(0);
    if (!startedAtRef.current) startedAtRef.current = Date.now();
    const timer = setInterval(() => {
      if (!startedAtRef.current) return;
      setLiveSec(Math.max(1, Math.round((Date.now() - startedAtRef.current) / 1000)));
    }, 500);
    return () => clearInterval(timer);
  }, [active]);

  const trimmed = content.trim();
  const hasBody = trimmed.length > 0;
  const finishedSec =
    durationMs && durationMs > 0 ? Math.max(1, Math.round(durationMs / 1000)) : undefined;

  const label = active
    ? liveSec > 0
      ? `正在思考 · ${liveSec} 秒`
      : "正在思考…"
    : finishedSec
      ? `思考用时 ${finishedSec} 秒`
      : "思考已完成";

  return (
    <View style={styles.wrap}>
      <PressableScale
        accessibilityLabel={label}
        accessibilityState={{ expanded, disabled: !hasBody }}
        accessibilityHint={hasBody ? (expanded ? "收起思考过程" : "展开思考过程") : undefined}
        disabled={!hasBody}
        onPress={() => setExpanded((prev) => !prev)}
        scaleTo={pressScale.subtle}
        style={styles.pill}
      >
        {active ? (
          <ActivityIndicator size="small" color={theme.thinkingAccent} style={styles.spinner} />
        ) : (
          <Sparkles size={13} color={theme.thinkingAccent} strokeWidth={2} />
        )}
        <Text style={[styles.pillText, { color: active ? theme.thinkingAccent : theme.textSecondary }]}>{label}</Text>
        {hasBody ? (
          expanded ? (
            <ChevronUp size={14} color={theme.textTertiary} strokeWidth={2} />
          ) : (
            <ChevronDown size={14} color={theme.textTertiary} strokeWidth={2} />
          )
        ) : null}
      </PressableScale>

      {hasBody && expanded ? (
        <Appear offset={4} style={[styles.bodyCard, { backgroundColor: theme.thinkingBg, borderLeftColor: theme.thinkingAccent }]}>
          <Text style={[styles.bodyText, { color: theme.textSecondary }]} selectable>
            {trimmed}
          </Text>
        </Appear>
      ) : null}
    </View>
  );
}

/** 回应打字机末尾柔和呼吸竖条光标 */
export function TypewriterCursor() {
  const { theme } = useTheme();
  const opacity = useRef(new Animated.Value(1)).current;
  const reduced = useReducedMotion();

  useEffect(() => {
    if (reduced) { opacity.setValue(1); return; }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, { toValue: 0.18, duration: 420, useNativeDriver: true }),
        Animated.timing(opacity, { toValue: 1, duration: 420, useNativeDriver: true })
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [opacity, reduced]);

  return (
    <Animated.View
      style={[
        styles.cursor,
        {
          backgroundColor: theme.text,
          opacity
        }
      ]}
    />
  );
}

const styles = StyleSheet.create({
  wrap: {
    gap: spacing.xs
  },
  pill: {
    alignSelf: "flex-start",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 36,
    paddingVertical: 4
  },
  spinner: {
    transform: [{ scale: 0.72 }]
  },
  pillText: {
    ...typeScale.footnote,
    fontWeight: "500",
    fontVariant: ["tabular-nums"]
  },
  bodyCard: {
    borderRadius: radius.s,
    borderLeftWidth: 2,
    paddingHorizontal: spacing.m,
    paddingVertical: spacing.s + 2
  },
  bodyText: {
    fontSize: 13,
    lineHeight: 20
  },
  cursor: {
    width: 2.5,
    height: 16,
    borderRadius: 2,
    marginTop: 2
  }
});
