import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Animated, StyleSheet, Text, View } from "react-native";
import { ChevronDown, ChevronUp, Sparkles } from "lucide-react-native";
import { useTheme } from "../theme/ThemeProvider";
import { pressScale, radius, spacing, typeScale } from "../theme/tokens";
import { PressableScale } from "./ui";

/**
 * DeepSeek 风格可折叠「深度思考」过程卡片：
 * - 思考中自动展开并实时计时；
 * - 思考结束后显示总耗时，支持随时点击折叠/展开。
 */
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
  const [expanded, setExpanded] = useState(true);
  const [liveSec, setLiveSec] = useState(0);
  const startedAtRef = useRef<number | null>(null);

  useEffect(() => {
    if (!active) {
      startedAtRef.current = null;
      return;
    }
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
      ? `正在深度思考 ${liveSec}s`
      : "正在深度思考…"
    : finishedSec
      ? `已深度思考（用时 ${finishedSec} 秒）`
      : "已深度思考";

  return (
    <View style={styles.wrap}>
      <PressableScale
        accessibilityLabel={expanded ? "收起思考过程" : "展开思考过程"}
        disabled={!hasBody}
        onPress={() => setExpanded((prev) => !prev)}
        scaleTo={pressScale.subtle}
        style={[
          styles.pill,
          {
            backgroundColor: theme.bgSubtle,
            borderColor: theme.border
          }
        ]}
      >
        {active ? (
          <ActivityIndicator size="small" color={theme.textSecondary} style={styles.spinner} />
        ) : (
          <Sparkles size={13} color={theme.textSecondary} strokeWidth={2} />
        )}
        <Text style={[styles.pillText, { color: theme.textSecondary }]}>{label}</Text>
        {hasBody ? (
          expanded ? (
            <ChevronUp size={14} color={theme.textTertiary} strokeWidth={2} />
          ) : (
            <ChevronDown size={14} color={theme.textTertiary} strokeWidth={2} />
          )
        ) : null}
      </PressableScale>

      {hasBody && expanded ? (
        <View style={styles.bodyRow}>
          <View style={[styles.guideBar, { backgroundColor: theme.borderStrong }]} />
          <Text style={[styles.bodyText, { color: theme.textSecondary }]} selectable>
            {trimmed}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

/** 回应打字机末尾闪烁光标 */
export function TypewriterCursor() {
  const { theme } = useTheme();
  const opacity = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, { toValue: 0.15, duration: 420, useNativeDriver: true }),
        Animated.timing(opacity, { toValue: 1, duration: 420, useNativeDriver: true })
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [opacity]);

  return (
    <Animated.View
      style={[
        styles.cursor,
        {
          backgroundColor: theme.textSecondary,
          opacity
        }
      ]}
    />
  );
}

const styles = StyleSheet.create({
  wrap: {
    gap: spacing.s
  },
  pill: {
    alignSelf: "flex-start",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth
  },
  spinner: {
    transform: [{ scale: 0.72 }]
  },
  pillText: {
    ...typeScale.footnote,
    fontWeight: "500"
  },
  bodyRow: {
    flexDirection: "row",
    gap: 10,
    paddingLeft: 4
  },
  guideBar: {
    width: 2,
    borderRadius: 1,
    marginVertical: 2
  },
  bodyText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 20
  },
  cursor: {
    width: 7,
    height: 15,
    borderRadius: 2,
    marginTop: 2
  }
});
