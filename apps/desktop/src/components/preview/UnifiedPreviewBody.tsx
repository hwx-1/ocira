import React from "react";
import { isTsvSource, type PreviewKind, type PreviewViewport } from "../../lib/preview-types";
import { HighlightedSourceView } from "./HighlightedSourceView";
import { HtmlSandboxFrame } from "./HtmlSandboxFrame";
import { MarkdownDocumentView } from "./MarkdownDocumentView";
import { MermaidView } from "./MermaidView";
import { SvgPreviewView } from "./SvgPreviewView";
import { TablePreviewView } from "./TablePreviewView";

interface UnifiedPreviewBodyProps {
  kind: PreviewKind;
  content: string;
  title?: string;
  language?: string;
  filePath?: string;
  theme?: "light" | "dark";
  viewport?: PreviewViewport;
  reloadNonce?: number;
  showToc?: boolean;
  onToggleToc?: (open: boolean) => void;
  onOpenRelativePath?: (absPath: string) => void;
  onFixErrors?: (summary: string) => void;
  compact?: boolean;
}

/**
 * 统一内容预览主体：
 * 根据 PreviewKind 分发至 Markdown 阅读器、HTML 沙箱原型、SVG 矢量预览、
 * Mermaid 离线图表、CSV/TSV 表格或语法高亮源码视图。
 */
export function UnifiedPreviewBody({
  kind,
  content,
  title,
  language,
  filePath,
  theme = "light",
  viewport = "responsive",
  reloadNonce = 0,
  showToc,
  onToggleToc,
  onOpenRelativePath,
  onFixErrors,
  compact = false
}: UnifiedPreviewBodyProps) {
  switch (kind) {
    case "markdown":
      return (
        <MarkdownDocumentView
          content={content}
          filePath={filePath}
          theme={theme}
          showToc={showToc}
          onToggleToc={onToggleToc}
          onOpenRelativePath={onOpenRelativePath}
          compact={compact}
        />
      );
    case "html":
      return (
        <HtmlSandboxFrame
          html={content}
          title={title}
          filePath={filePath}
          theme={theme}
          viewport={viewport}
          reloadNonce={reloadNonce}
          onFixErrors={onFixErrors}
        />
      );
    case "svg":
      return <SvgPreviewView source={content} title={title} compact={compact} />;
    case "mermaid":
      return <MermaidView source={content} theme={theme} compact={compact} />;
    case "table":
      return (
        <TablePreviewView
          source={content}
          delimiter={isTsvSource(filePath ?? title, language, content) ? "\t" : ","}
          compact={compact}
        />
      );
    default:
      return <HighlightedSourceView source={content} language={language} />;
  }
}
