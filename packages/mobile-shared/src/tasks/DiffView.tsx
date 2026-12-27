import { useMemo } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider";
import { monoFont, radius, spacing } from "../theme/tokens";

const MAX_LINES = 1200;

type LineKind = "meta" | "hunk" | "add" | "del" | "plain";

function classify(line: string): LineKind {
  if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git") || line.startsWith("index ")) {
    return "meta";
  }
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return "plain";
}

function lineVisual(kind: LineKind, defaultText: string) {
  switch (kind) {
    case "add":
      return {
        color: "#a7f3d0",
        bg: "rgba(16,163,127,0.14)",
        rail: "#10a37f"
      };
    case "del":
      return {
        color: "#fecaca",
        bg: "rgba(239,68,68,0.15)",
        rail: "#ef4444"
      };
    case "hunk":
      return {
        color: "#93c5fd",
        bg: "rgba(59,130,246,0.12)",
        rail: "transparent"
      };
    case "meta":
      return {
        color: "#8c93a0",
        bg: "transparent",
        rail: "transparent"
      };
    default:
      return {
        color: defaultText,
        bg: "transparent",
        rail: "transparent"
      };
  }
}

/** Codex 风格统一 diff 渲染：深曜碳底 + 红绿整行底色晕染 + 2pt 左侧语义条 */
export function DiffView({ diff, maxHeight = 360 }: { diff: string; maxHeight?: number }) {
  const { theme } = useTheme();
  const { lines, truncated, added, removed } = useMemo(() => {
    const all = diff.replace(/\r\n/g, "\n").split("\n");
    const shown = all.slice(0, MAX_LINES);
    return {
      lines: shown,
      truncated: all.length > MAX_LINES,
      added: all.filter((line) => line.startsWith("+") && !line.startsWith("+++")).length,
      removed: all.filter((line) => line.startsWith("-") && !line.startsWith("---")).length
    };
  }, [diff]);

  if (!diff.trim()) {
    return <Text style={[styles.empty, { color: theme.textTertiary }]}>没有变更</Text>;
  }

  return (
    <View style={[styles.container, { backgroundColor: theme.terminal, borderColor: "rgba(255,255,255,0.08)" }]}>
      <View style={[styles.header, { backgroundColor: theme.terminalHeader }]}>
        <View style={[styles.statPill, { backgroundColor: "rgba(16,163,127,0.16)" }]}>
          <Text style={[styles.stat, { color: "#34d399" }]}>+{added}</Text>
        </View>
        <View style={[styles.statPill, { backgroundColor: "rgba(239,68,68,0.16)" }]}>
          <Text style={[styles.stat, { color: "#f87171" }]}>-{removed}</Text>
        </View>
        <View style={styles.flex} />
        <Text style={styles.statMeta}>{lines.length} 行</Text>
      </View>
      <ScrollView style={{ maxHeight }} nestedScrollEnabled>
        <ScrollView horizontal showsHorizontalScrollIndicator>
          <View style={styles.codeBody}>
            {lines.map((line, index) => {
              const kind = classify(line);
              const vis = lineVisual(kind, theme.terminalText);
              return (
                <View
                  key={index}
                  style={[
                    styles.lineRow,
                    {
                      backgroundColor: vis.bg,
                      borderLeftColor: vis.rail
                    }
                  ]}
                >
                  <Text style={[styles.line, { color: vis.color }]}>{line || " "}</Text>
                </View>
              );
            })}
          </View>
        </ScrollView>
      </ScrollView>
      {truncated ? <Text style={styles.truncated}>仅显示前 {MAX_LINES} 行</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  container: {
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden"
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s,
    paddingHorizontal: spacing.m,
    paddingVertical: spacing.s
  },
  statPill: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: radius.xs
  },
  stat: { fontFamily: monoFont, fontSize: 11.5, fontWeight: "600", fontVariant: ["tabular-nums"] },
  statMeta: { fontFamily: monoFont, fontSize: 11, color: "#8c93a0", fontVariant: ["tabular-nums"] },
  codeBody: { paddingVertical: spacing.s, minWidth: "100%" },
  lineRow: {
    paddingHorizontal: spacing.m,
    borderLeftWidth: 2
  },
  line: {
    fontFamily: monoFont,
    fontSize: 12,
    lineHeight: 20
  },
  empty: { fontSize: 13 },
  truncated: { fontSize: 11, color: "#8c93a0", paddingHorizontal: spacing.m, paddingBottom: spacing.s }
});
