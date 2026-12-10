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

/** 统一 diff 渲染：新增 / 删除 / hunk 头分别着色，带变更统计，超长 diff 截断并提示 */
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
    <View style={[styles.container, { borderColor: theme.border, backgroundColor: theme.bg }]}>
      <View style={[styles.header, { borderBottomColor: theme.border, backgroundColor: theme.bgSubtle }]}>
        <Text style={[styles.stat, { color: theme.green }]}>+{added}</Text>
        <Text style={[styles.stat, { color: theme.red }]}>-{removed}</Text>
        <View style={styles.flex} />
        <Text style={[styles.statMeta, { color: theme.textTertiary }]}>{lines.length} 行</Text>
      </View>
      <ScrollView style={styles.scroll} nestedScrollEnabled>
        <ScrollView horizontal showsHorizontalScrollIndicator>
          <View>
            {lines.map((line, index) => {
              const kind = classify(line);
              const background =
                kind === "add"
                  ? theme.greenBg
                  : kind === "del"
                    ? theme.redBg
                    : kind === "hunk"
                      ? theme.bgActive
                      : "transparent";
              const color =
                kind === "add"
                  ? theme.green
                  : kind === "del"
                    ? theme.red
                    : kind === "hunk"
                      ? theme.blue
                      : kind === "meta"
                        ? theme.textTertiary
                        : theme.textSecondary;
              const stripe =
                kind === "add" ? theme.green : kind === "del" ? theme.red : "transparent";
              return (
                <View
                  key={index}
                  style={[styles.row, { backgroundColor: background, borderLeftColor: stripe }]}
                >
                  <Text style={[styles.line, { color }]}>{line || " "}</Text>
                </View>
              );
            })}
          </View>
        </ScrollView>
      </ScrollView>
      {truncated ? (
        <Text style={[styles.truncated, { color: theme.textTertiary }]}>仅显示前 {MAX_LINES} 行</Text>
      ) : null}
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
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  stat: { fontFamily: monoFont, fontSize: 11.5, fontWeight: "600" },
  statMeta: { fontSize: 11 },
  scroll: { maxHeight: 380 },
  row: {
    flexDirection: "row",
    alignItems: "flex-start",
    borderLeftWidth: 2,
    paddingLeft: spacing.s
  },
  line: {
    fontFamily: monoFont,
    fontSize: 11.5,
    lineHeight: 18,
    paddingRight: spacing.m
  },
  empty: { fontSize: 12 },
  truncated: { fontSize: 11, paddingHorizontal: spacing.m, paddingVertical: 6 }
});
