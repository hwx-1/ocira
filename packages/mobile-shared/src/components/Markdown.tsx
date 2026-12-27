import * as Clipboard from "expo-clipboard";
import { useMemo, useState } from "react";
import { Linking, ScrollView, StyleSheet, Text, View } from "react-native";
import { Check, Copy } from "lucide-react-native";
import { useTheme } from "../theme/ThemeProvider";
import { monoFont, pressScale, radius, spacing, typeScale } from "../theme/tokens";
import { PressableScale } from "./ui";

/**
 * 轻量 Markdown 渲染（对齐 ChatGPT iOS 阅读排版）：
 * 标题、段落、无序 / 有序列表、引用、表格、深色围栏代码块，
 * 行内支持 `code`、**粗体**、*斜体* 与可点击 [文本](链接)。
 */

type Block =
  | { type: "paragraph"; text: string }
  | { type: "heading"; level: number; text: string }
  | { type: "bullet"; items: string[] }
  | { type: "ordered"; items: string[] }
  | { type: "quote"; text: string }
  | { type: "table"; headers: string[]; rows: string[][] }
  | { type: "code"; lang: string; text: string };

function parseTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line);
}

function parseBlocks(content: string): Block[] {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  let bullets: string[] = [];
  let ordered: string[] = [];

  const flushParagraph = () => {
    if (paragraph.length > 0) {
      blocks.push({ type: "paragraph", text: paragraph.join("\n") });
      paragraph = [];
    }
  };
  const flushBullets = () => {
    if (bullets.length > 0) {
      blocks.push({ type: "bullet", items: bullets });
      bullets = [];
    }
  };
  const flushOrdered = () => {
    if (ordered.length > 0) {
      blocks.push({ type: "ordered", items: ordered });
      ordered = [];
    }
  };
  const flushAll = () => {
    flushParagraph();
    flushBullets();
    flushOrdered();
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.trimStart().startsWith("```")) {
      flushAll();
      const lang = line.trimStart().slice(3).trim();
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trimStart().startsWith("```")) {
        body.push(lines[i]);
        i += 1;
      }
      blocks.push({ type: "code", lang, text: body.join("\n") });
      continue;
    }

    if (!line.trim()) {
      flushAll();
      continue;
    }

    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      flushAll();
      const headers = parseTableRow(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        rows.push(parseTableRow(lines[i]));
        i += 1;
      }
      i -= 1;
      blocks.push({ type: "table", headers, rows });
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flushAll();
      blocks.push({ type: "heading", level: heading[1].length, text: heading[2].trim() });
      continue;
    }

    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      flushParagraph();
      flushOrdered();
      bullets.push(bullet[1]);
      continue;
    }

    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (numbered) {
      flushParagraph();
      flushBullets();
      ordered.push(numbered[1]);
      continue;
    }

    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote) {
      flushAll();
      blocks.push({ type: "quote", text: quote[1] });
      continue;
    }

    flushBullets();
    flushOrdered();
    paragraph.push(line);
  }
  flushAll();
  return blocks;
}

interface InlineToken {
  text: string;
  code?: boolean;
  bold?: boolean;
  italic?: boolean;
  link?: string;
}

const INLINE_PATTERN = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*\n]+\*)|(\[[^\]]+\]\([^)\s]+\))/g;

function parseInline(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  let last = 0;
  INLINE_PATTERN.lastIndex = 0;
  let match = INLINE_PATTERN.exec(text);
  while (match) {
    if (match.index > last) tokens.push({ text: text.slice(last, match.index) });
    const raw = match[0];
    if (raw.startsWith("`")) tokens.push({ text: raw.slice(1, -1), code: true });
    else if (raw.startsWith("**")) tokens.push({ text: raw.slice(2, -2), bold: true });
    else if (raw.startsWith("*")) tokens.push({ text: raw.slice(1, -1), italic: true });
    else {
      const linkMatch = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(raw);
      tokens.push({ text: linkMatch?.[1] ?? raw, link: linkMatch?.[2] });
    }
    last = match.index + raw.length;
    match = INLINE_PATTERN.exec(text);
  }
  if (last < text.length) tokens.push({ text: text.slice(last) });
  return tokens;
}

function CodeBlock({ lang, text }: { lang: string; text: string }) {
  const { theme } = useTheme();
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    await Clipboard.setStringAsync(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <View style={[styles.codeBlock, { backgroundColor: theme.terminal, borderColor: "rgba(255,255,255,0.08)" }]}>
      <View style={[styles.codeHeader, { backgroundColor: theme.terminalHeader }]}>
        <Text style={styles.codeLang}>{lang || "code"}</Text>
        <PressableScale accessibilityLabel="复制代码" onPress={() => void copy()} hitSlop={8} scaleTo={pressScale.strong}>
          {copied ? (
            <Check size={14} color="#34d399" strokeWidth={2.4} />
          ) : (
            <Copy size={14} color="#8c93a0" strokeWidth={2} />
          )}
        </PressableScale>
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.codeScrollBody}>
        <Text style={[styles.codeText, { color: theme.terminalText }]} selectable>
          {text}
        </Text>
      </ScrollView>
    </View>
  );
}

export function Markdown({ content }: { content: string }) {
  const { theme } = useTheme();
  const blocks = useMemo(() => parseBlocks(content), [content]);

  const openLink = (url?: string) => {
    if (!url || !/^https?:\/\//i.test(url)) return;
    void Linking.openURL(url).catch(() => undefined);
  };

  const renderInline = (text: string) =>
    parseInline(text).map((token, index) => (
      <Text
        key={index}
        onPress={token.link ? () => openLink(token.link) : undefined}
        style={[
          token.code ? { fontFamily: monoFont, fontSize: 13.5, color: theme.text, backgroundColor: theme.bgSubtle } : null,
          token.bold ? styles.bold : null,
          token.italic ? styles.italic : null,
          token.link ? { color: theme.blue, textDecorationLine: "underline" } : null
        ]}
      >
        {token.text}
      </Text>
    ));

  return (
    <View style={styles.container}>
      {blocks.map((block, index) => {
        switch (block.type) {
          case "heading": {
            const size = block.level <= 1 ? 20 : block.level === 2 ? 18 : 16;
            return (
              <Text key={index} style={[styles.heading, { color: theme.text, fontSize: size }]} selectable>
                {renderInline(block.text)}
              </Text>
            );
          }
          case "code":
            return <CodeBlock key={index} lang={block.lang} text={block.text} />;
          case "table":
            return (
              <ScrollView key={index} horizontal showsHorizontalScrollIndicator={false}>
                <View style={[styles.table, { borderColor: theme.border }]}>
                  <View style={[styles.tableRow, { backgroundColor: theme.bgSubtle, borderBottomColor: theme.border }]}>
                    {block.headers.map((header, cellIndex) => (
                      <Text key={cellIndex} style={[styles.tableCell, styles.tableHeader, { color: theme.text }]}>
                        {renderInline(header)}
                      </Text>
                    ))}
                  </View>
                  {block.rows.map((row, rowIndex) => (
                    <View
                      key={rowIndex}
                      style={[
                        styles.tableRow,
                        rowIndex < block.rows.length - 1 ? { borderBottomColor: theme.border } : styles.tableRowLast
                      ]}
                    >
                      {block.headers.map((_, cellIndex) => (
                        <Text key={cellIndex} style={[styles.tableCell, { color: theme.textSecondary }]}>
                          {renderInline(row[cellIndex] ?? "")}
                        </Text>
                      ))}
                    </View>
                  ))}
                </View>
              </ScrollView>
            );
          case "bullet":
          case "ordered":
            return (
              <View key={index} style={styles.list}>
                {block.items.map((item, itemIndex) => (
                  <View key={itemIndex} style={styles.listItem}>
                    <Text style={[styles.listMarker, { color: theme.textTertiary }]}>
                      {block.type === "bullet" ? "•" : `${itemIndex + 1}.`}
                    </Text>
                    <Text style={[styles.body, { color: theme.text, flex: 1 }]}>{renderInline(item)}</Text>
                  </View>
                ))}
              </View>
            );
          case "quote":
            return (
              <View key={index} style={[styles.quote, { borderLeftColor: theme.borderStrong }]}>
                <Text style={[styles.body, { color: theme.textSecondary }]}>{renderInline(block.text)}</Text>
              </View>
            );
          default:
            return (
              <Text key={index} style={[styles.body, { color: theme.text }]}>
                {renderInline(block.text)}
              </Text>
            );
        }
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { gap: spacing.s },
  body: { ...typeScale.body },
  bold: { fontWeight: "700" },
  italic: { fontStyle: "italic" },
  heading: { fontWeight: "700", marginTop: spacing.xs },
  codeBlock: {
    borderRadius: radius.m,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden"
  },
  codeHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: spacing.m,
    paddingVertical: spacing.s
  },
  codeScrollBody: {
    paddingHorizontal: spacing.m,
    paddingVertical: spacing.m - 2
  },
  codeLang: { fontFamily: monoFont, fontSize: 11, fontWeight: "600", textTransform: "lowercase", color: "#8c93a0" },
  codeText: { fontFamily: monoFont, fontSize: 12.5, lineHeight: 19 },
  table: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.m,
    overflow: "hidden"
  },
  tableRow: {
    flexDirection: "row",
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  tableRowLast: {
    borderBottomWidth: 0
  },
  tableCell: {
    ...typeScale.footnote,
    minWidth: 96,
    maxWidth: 200,
    paddingHorizontal: spacing.m,
    paddingVertical: spacing.s
  },
  tableHeader: {
    fontWeight: "600"
  },
  list: { gap: spacing.xs },
  listItem: { flexDirection: "row", gap: spacing.s },
  listMarker: { ...typeScale.body, minWidth: 18 },
  quote: { borderLeftWidth: 3, paddingLeft: spacing.m }
});
