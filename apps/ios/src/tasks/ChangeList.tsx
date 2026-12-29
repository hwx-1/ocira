import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Animated, FlatList, StyleSheet, Text, View } from "react-native";
import {
  ChevronRight, ChevronsDownUp, ChevronsUpDown,
  FileCode2, FileMinus2, FilePlus2, FileSymlink, MoreHorizontal
} from "lucide-react-native";
import { Appear, Button, PressableScale, useReducedMotion } from "@/components/ui";
import { useTheme } from "@/theme/ThemeProvider";
import { monoFont } from "@/theme/tokens";
import type { CodeLine, readFilePatch, Review, ReviewFile } from "./change-review";

type Patch = Awaited<ReturnType<typeof readFilePatch>>;
type Body = { patch: Patch } | { error: string };
type Item =
  | { kind: "header"; file: ReviewFile; expanded: boolean }
  | { kind: "line"; key: string; line: CodeLine; width: number }
  | { kind: "info"; key: string; text: string; retry?: ReviewFile };

function diffColors(dark: boolean) {
  return dark
    ? { plus: "#83D9A9", minus: "#FFA99F", added: "#0D2A1C", removed: "#331817" }
    : { plus: "#137044", minus: "#B1372B", added: "#E5F7ED", removed: "#FFEBE8" };
}

function Stats({ additions = 0, deletions = 0, large }: { additions?: number; deletions?: number; large?: boolean }) {
  const { theme } = useTheme();
  const { plus, minus } = diffColors(theme.mode === "dark");
  if (!additions && !deletions) return null;
  return <View accessible accessibilityLabel={'新增 ' + additions + ' 行，删除 ' + deletions + ' 行'} style={styles.stats}>
    {additions > 0 && <Text style={[styles.number, { color: plus, fontSize: large ? 15 : 13 }]}>+{additions}</Text>}
    {deletions > 0 && <Text style={[styles.number, { color: minus, fontSize: large ? 15 : 13 }]}>−{deletions}</Text>}
  </View>;
}

function FileRow({ file, expanded, onPress }: { file: ReviewFile; expanded: boolean; onPress: () => void }) {
  const { theme } = useTheme();
  const split = file.path.lastIndexOf("/");
  const added = file.untracked || /[A?]/.test(file.status);
  const deleted = file.status.includes("D");
  const Icon = file.oldPath ? FileSymlink : added ? FilePlus2 : deleted ? FileMinus2 : FileCode2;
  const reduced = useReducedMotion();
  const angle = useRef(new Animated.Value(expanded ? 1 : 0)).current;
  useEffect(() => {
    const toValue = expanded ? 1 : 0;
    if (reduced) { angle.setValue(toValue); return; }
    const turn = Animated.timing(angle, { toValue, duration: 175, useNativeDriver: true });
    turn.start();
    return () => turn.stop();
  }, [angle, expanded, reduced]);
  const status = file.conflict ? "冲突" : file.oldPath ? "原路径 " + file.oldPath : added ? "新增" : deleted ? "删除" : "";
  const detail = [split >= 0 && file.path.slice(0, split), status, file.binary && "二进制"].filter(Boolean).join(" · ");
  return <PressableScale accessibilityLabel={file.path + (status ? "，" + status : "")}
    accessibilityState={{ expanded }} onPress={onPress} scaleTo={0.99}
    style={pressed => [styles.file, { backgroundColor: pressed ? theme.bgSubtle : theme.bg, borderColor: theme.border }]}>
    <Icon size={20} strokeWidth={1.7} color={theme.textSecondary} />
    <View style={styles.name}>
      <Text style={[styles.filename, { color: theme.text }]} numberOfLines={expanded ? undefined : 1}
        ellipsizeMode="middle">{file.path.slice(split + 1)}</Text>
      {!!detail && <Text style={[styles.path, { color: theme.textTertiary }]} numberOfLines={expanded ? undefined : 1}
        ellipsizeMode="middle">{detail}</Text>}
    </View>
    <Stats additions={file.additions} deletions={file.deletions} />
    <Animated.View style={{ transform: [{ rotate: angle.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "90deg"] }) }] }}>
      <ChevronRight color={theme.textTertiary} size={17} strokeWidth={1.9} />
    </Animated.View>
  </PressableScale>;
}

function Line({ line, width }: { line: CodeLine; width: number }) {
  const { theme } = useTheme();
  if (line.kind === "gap" || line.kind === "note") {
    return <View style={[styles.context, { backgroundColor: theme.bgSubtle }]}>
      <MoreHorizontal size={16} color={theme.textTertiary} />
      <Text selectable style={[styles.code, { color: theme.textSecondary }]}>{line.text}</Text>
    </View>;
  }
  const palette = diffColors(theme.mode === "dark");
  const plus = line.kind === "added", minus = line.kind === "removed";
  const mark = plus ? "+" : minus ? "−" : "";
  const color = plus ? palette.plus : minus ? palette.minus : theme.textTertiary;
  const backgroundColor = plus ? palette.added : minus ? palette.removed : theme.bg;
  return <View style={[styles.line, { backgroundColor }]}>
    <Text maxFontSizeMultiplier={1.15} style={[styles.gutter, { color, width }]}>{line.before}</Text>
    <Text maxFontSizeMultiplier={1.15} style={[styles.gutter, { color, width }]}>{line.after}</Text>
    <Text style={[styles.mark, { color }]}>{mark}</Text>
    <Text selectable style={[styles.code, { color: theme.text }]}>{line.text || " "}</Text>
  </View>;
}

function appendBody(items: Item[], file: ReviewFile, body?: Body) {
  const key = file.path;
  if (!body) {
    items.push({ kind: "info", key, text: "" });
    return;
  }
  if ("error" in body) {
    items.push({ kind: "info", key, text: body.error, retry: file });
    return;
  }
  const { rows, binary, truncated } = body.patch;
  const largest = rows.reduce((max, row) => Math.max(max, row.before ?? 0, row.after ?? 0), 99);
  const width = 7 + 8 * String(largest).length;
  rows.forEach((line, index) => items.push({ kind: "line", key: key + ":" + index, line, width }));
  if (binary || truncated || !rows.length) {
    const text = binary ? "二进制文件，不支持逐行预览" : truncated ? "文件较大，请在电脑上查看完整内容"
      : file.oldPath ? "仅路径变更" : "没有可预览的文本差异";
    items.push({ kind: "info", key, text });
  }
}

export function ChangeList({ review, read }: { review: Review; read: (file: ReviewFile) => Promise<Patch> }) {
  const { theme } = useTheme();
  const { files } = review;
  const first = files[0];
  const list = useRef<FlatList<Item>>(null);
  const reduced = useReducedMotion();
  const reveal = useRef<string | undefined>(undefined);
  const [open, setOpen] = useState(() => new Set([first.path]));
  const previous = useRef(open);
  const [bodies, setBodies] = useState(new Map<string, Body>());
  const pending = useRef(new Set<string>());
  const fetchFile = useCallback(async (file: ReviewFile) => {
    if (pending.current.has(file.path)) return;
    pending.current.add(file.path);
    let body: Body;
    try {
      body = { patch: await read(file) };
    } catch (error) {
      body = { error: error instanceof Error ? error.message : String(error) };
    } finally {
      pending.current.delete(file.path);
    }
    setBodies(map => new Map(map).set(file.path, body));
  }, [read]);

  useEffect(() => { void fetchFile(first); }, [fetchFile, first]);
  const items = useMemo(() => {
    const result: Item[] = [];
    for (const file of files) {
      const expanded = open.has(file.path);
      result.push({ kind: "header", file, expanded });
      if (expanded) appendBody(result, file, bodies.get(file.path));
    }
    return result;
  }, [files, open, bodies]);

  const totals = useMemo(() => files.reduce((acc, file) => ({
    additions: acc.additions + (file.additions ?? 0), deletions: acc.deletions + (file.deletions ?? 0)
  }), { additions: 0, deletions: 0 }), [files]);

  function toggle(file: ReviewFile) {
    const next = new Set(open);
    reveal.current = undefined;
    if (!next.delete(file.path)) {
      reveal.current = file.path;
      next.add(file.path);
      if (!bodies.has(file.path)) void fetchFile(file);
    }
    if (!next.size) previous.current = open;
    setOpen(next);
  }

  // Opening a file near the bottom should reveal its first lines above the fixed action bar.
  function revealFile() {
    const path = reveal.current;
    if (!path || !bodies.has(path)) return;
    reveal.current = undefined;
    const index = items.findIndex(item => item.kind === "header" && item.file.path === path);
    if (index >= 0) list.current?.scrollToIndex({ index, animated: !reduced, viewPosition: 0.08 });
  }

  const Fold = open.size ? ChevronsDownUp : ChevronsUpDown;
  const label = open.size ? "收起代码" : "展开代码";
  return <Appear style={styles.flex} offset={6}>
    <View style={styles.summary}>
      <Text style={[styles.count, { color: theme.text }]}>{files.length}{review.truncated ? "+" : ""} 个文件</Text>
      <Stats {...totals} large />
      <View style={styles.flex} />
      <PressableScale accessibilityLabel={label} onPress={() => {
        reveal.current = undefined;
        if (open.size) previous.current = open;
        setOpen(open.size ? new Set() : previous.current);
        list.current?.scrollToOffset({ offset: 0, animated: false });
      }} style={styles.fold}>
        <Fold size={16} color={theme.textSecondary} />
        <Text style={[styles.path, { color: theme.textSecondary }]}>{label}</Text>
      </PressableScale>
    </View>
    {review.truncated && <Text style={[styles.notice, { color: theme.textSecondary }]}>仅列出部分文件，请在电脑上核对完整变更。</Text>}
    <FlatList ref={list} style={styles.flex} data={items} windowSize={6} initialNumToRender={24}
      onContentSizeChange={revealFile} onScrollBeginDrag={() => { reveal.current = undefined; }}
      onScrollToIndexFailed={() => { reveal.current = undefined; }}
      contentContainerStyle={styles.list} keyExtractor={item => item.kind === "header" ? "file:" + item.file.path : item.kind + ":" + item.key}
      renderItem={({ item }) => {
        if (item.kind === "header") return <FileRow file={item.file} expanded={item.expanded} onPress={() => toggle(item.file)} />;
        if (item.kind === "line") return <Line line={item.line} width={item.width} />;
        const retry = item.retry;
        return <View style={styles.info}>
          {item.text ? <Text selectable style={[styles.notice, { color: theme.textSecondary }]}>{item.text}</Text>
            : <ActivityIndicator color={theme.textTertiary} />}
          {retry && <Button size="sm" label="重新读取" variant="ghost" onPress={() => void fetchFile(retry)} />}
        </View>;
      }} />
  </Appear>;
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  summary: { flexDirection: "row", alignItems: "center", paddingHorizontal: 20, paddingVertical: 5, gap: 10, flexWrap: "wrap" },
  count: { fontSize: 21, fontWeight: "700", letterSpacing: -.4 },
  stats: { flexDirection: "row", gap: 8, alignItems: "center" },
  number: { fontFamily: monoFont, fontWeight: "600", fontVariant: ["tabular-nums"] },
  fold: { minHeight: 44, gap: 4, flexDirection: "row", alignItems: "center" },
  list: { paddingBottom: 24 },
  file: { flexDirection: "row", alignItems: "center", paddingHorizontal: 20, minHeight: 61, paddingVertical: 13,
    gap: 11, borderTopWidth: StyleSheet.hairlineWidth },
  name: { flex: 1, gap: 3 },
  filename: { fontSize: 16, lineHeight: 21, fontWeight: "600" },
  path: { fontSize: 13, lineHeight: 17 },
  context: { flexDirection: "row", alignItems: "center", gap: 13, paddingHorizontal: 20, paddingVertical: 5 },
  line: { flexDirection: "row", alignItems: "flex-start", paddingLeft: 5, paddingRight: 12, paddingVertical: 1.5 },
  gutter: { fontFamily: monoFont, fontSize: 11, lineHeight: 21, textAlign: "right", fontVariant: ["tabular-nums"] },
  mark: { fontFamily: monoFont, textAlign: "center", width: 23, fontSize: 13, lineHeight: 21, fontWeight: "600" },
  code: { flex: 1, fontFamily: monoFont, fontSize: 12.5, lineHeight: 21 },
  info: { alignItems: "center", paddingVertical: 15 },
  notice: { fontSize: 13, lineHeight: 20, paddingHorizontal: 20, paddingBottom: 8 }
});
