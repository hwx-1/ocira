import * as Clipboard from "expo-clipboard";
import { useMemo, useState } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import { Check, Copy } from "lucide-react-native";
import { useTheme } from "../theme/ThemeProvider";
import { monoFont, pressScale, radius, spacing, typeScale } from "../theme/tokens";
import { PressableScale } from "./ui";

/**
 * 轻量 Markdown 渲染：标题、段落、无序 / 有序列表、引用、围栏代码块，
 * 行内支持 `code`、**粗体**、*斜体* 与 [文本](链接)（链接只渲染文本，不跳转）。
 */

type Block =
  | { type: "paragraph"; text: string }
  | { type: "heading"; level: number; text: string }
  | { type: "bullet"; items: string[] }
  | { type: "ordered"; items: string[] }
  | { type: "quote"; text: string }
  | { type: "code"; lang: string; text: string };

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
  link?: boolean;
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
    else tokens.push({ text: /\[([^\]]+)\]/.exec(raw)?.[1] ?? raw, link: true });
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
    <View style={[styles.codeBlock, { backgroundColor: theme.bg, borderColor: theme.border }]}>
      <View style={styles.codeHeader}>
        <Text style={[styles.codeLang, { color: theme.textTertiary }]}>{lang || "code"}</Text>
        <PressableScale accessibilityLabel="复制代码" onPress={() => void copy()} hitSlop={8} scaleTo={pressScale.strong}>
          {copied ? (
            <Check size={14} color={theme.green} strokeWidth={2.4} />
          ) : (
            <Copy size={14} color={theme.textTertiary} strokeWidth={2} />
          )}
        </PressableScale>
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false}>
        <Text style={[styles.codeText, { color: theme.text }]}>{text}</Text>
      </ScrollView>
    </View>
  );
}

export function Markdown({ content }: { content: string }) {
  const { theme } = useTheme();
  const blocks = useMemo(() => parseBlocks(content), [content]);

  const renderInline = (text: string) =>
    parseInline(text).map((token, index) => (
      <Text
        key={index}
        style={[
          token.code ? { fontFamily: monoFont, color: theme.text, backgroundColor: theme.bgActive } : null,
          token.bold ? styles.bold : null,
          token.italic ? styles.italic : null,
          token.link ? { color: theme.blue } : null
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
              <Text key={index} style={[styles.heading, { color: theme.text, fontSize: size }]}>
                {renderInline(block.text)}
              </Text>
            );
          }
          case "code":
            return <CodeBlock key={index} lang={block.lang} text={block.text} />;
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
    padding: spacing.m,
    gap: spacing.s
  },
  codeHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  codeLang: { fontSize: 11, fontWeight: "600", textTransform: "lowercase" },
  codeText: { fontFamily: monoFont, fontSize: 12.5, lineHeight: 19 },
  list: { gap: spacing.xs },
  listItem: { flexDirection: "row", gap: spacing.s },
  listMarker: { ...typeScale.body, minWidth: 18 },
  quote: { borderLeftWidth: 3, paddingLeft: spacing.m }
});
