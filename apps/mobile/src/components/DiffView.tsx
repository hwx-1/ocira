import { useMemo } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider";
import { monoFont, radius, spacing } from "../theme/tokens";

const MAX_LINES = 1200;

type LineKind = "meta" | "hunk" | "add" | "del" | "plain";

function classify(line: string): LineKind {
  if (line.startsWith("+++") || line.startsWith("---")) return "meta";
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return "plain";
}

/** 统一 diff 渲染（对齐设计稿深色代码块风格 #0d0d0d） */
export function DiffView({ diff }: { diff: string }) {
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
    <View style={[styles.container, { backgroundColor: theme.terminal }]}>
      <View style={styles.header}>
        <Text style={[styles.stat, { color: "#34d399" }]}>+{added}</Text>
        <Text style={[styles.stat, { color: "#f0756b" }]}>-{removed}</Text>
        <View style={styles.flex} />
        <Text style={styles.statMeta}>{lines.length} 行</Text>
      </View>
      <ScrollView style={styles.scroll} nestedScrollEnabled>
        <ScrollView horizontal showsHorizontalScrollIndicator>
          <View style={styles.codeBody}>
            {lines.map((line, index) => {
              const kind = classify(line);
              const color =
                kind === "add"
                  ? "#34d399"
                  : kind === "del"
                    ? "#f0756b"
                    : kind === "hunk"
                      ? "#7ab0f5"
                      : kind === "meta"
                        ? "#8e8e8e"
                        : theme.terminalText;
              return (
                <Text key={index} style={[styles.line, { color }]}>
                  {line || " "}
                </Text>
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
    borderRadius: radius.l,
    overflow: "hidden"
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.s,
    paddingHorizontal: spacing.m,
    paddingTop: spacing.s + 2,
    paddingBottom: spacing.xs
  },
  stat: { fontFamily: monoFont, fontSize: 11.5, fontWeight: "600" },
  statMeta: { fontSize: 11, color: "#8e8e8e" },
  scroll: { maxHeight: 360 },
  codeBody: { paddingHorizontal: spacing.m, paddingBottom: spacing.m },
  line: {
    fontFamily: monoFont,
    fontSize: 12,
    lineHeight: 19
  },
  empty: { fontSize: 13 },
  truncated: { fontSize: 11, color: "#8e8e8e", paddingHorizontal: spacing.m, paddingBottom: spacing.s }
});
