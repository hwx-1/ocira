import React, { useMemo, useRef, useState } from "react";
import { BookOpen, List } from "lucide-react";
import { extractMarkdownHeadings } from "../../lib/preview-types";
import { ArtifactLinks, Markdown, MarkdownDocumentContext } from "../thread/Markdown";

interface MarkdownDocumentViewProps {
  content: string;
  filePath?: string;
  theme?: "light" | "dark";
  /** 是否显示目录侧边栏（当标题数量 >= 2 时生效） */
  showToc?: boolean;
  onToggleToc?: (open: boolean) => void;
  onOpenRelativePath?: (absPath: string) => void;
  /** 精简嵌入模式（例如分屏编辑器右半边）：更紧的内边距、不展示独立顶部统计条 */
  compact?: boolean;
}

/**
 * 面向文档阅读体验的 Markdown 浏览器：
 * - 自动提取标题大纲（跳过代码块内注释），支持侧边目录跳转；
 * - 支持相对图片解析、相对 Markdown/文件链接跳转、GitHub Callout 与离线 Mermaid 图表渲染；
 * - 阅读字数与预计耗时统计。
 */
export function MarkdownDocumentView({
  content,
  filePath,
  theme = "light",
  showToc,
  onToggleToc,
  onOpenRelativePath,
  compact = false
}: MarkdownDocumentViewProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [localTocOpen, setLocalTocOpen] = useState(!compact);
  const [activeHeading, setActiveHeading] = useState<string>("");
  const tocOpen = showToc ?? localTocOpen;
  const setToc = onToggleToc ?? setLocalTocOpen;

  const headings = useMemo(() => extractMarkdownHeadings(content), [content]);
  const hasToc = headings.length >= 2;
  const minLevel = useMemo(
    () => (headings.length ? Math.min(...headings.map((h) => h.level)) : 1),
    [headings]
  );

  const stats = useMemo(() => {
    const plain = content.replace(/```[\s\S]*?```/g, " ").replace(/[#>*`\-|[\]()]/g, " ");
    const cjk = (plain.match(/[\u4e00-\u9fff]/g) ?? []).length;
    const latinWords = (plain.replace(/[\u4e00-\u9fff]/g, " ").match(/[A-Za-z0-9_]+/g) ?? []).length;
    const total = cjk + latinWords;
    const minutes = Math.max(1, Math.ceil(total / 320));
    return { total, minutes };
  }, [content]);

  const docContext = useMemo(
    () => ({
      basePath: filePath,
      onOpenRelativePath,
      autoPreviewMermaid: true,
      theme
    }),
    [filePath, onOpenRelativePath, theme]
  );

  const jumpTo = (id: string) => {
    setActiveHeading(id);
    const container = scrollRef.current;
    if (!container) return;
    const target = container.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
    target?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col bg-surface">
      {!compact && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line/60 bg-subtle/40 px-4 py-1.5 text-[11px] text-fg-muted">
          <div className="flex items-center gap-2">
            <BookOpen size={12} className="text-fg-faint" />
            <span>约 {stats.total} 字 · 阅读约 {stats.minutes} 分钟</span>
            {headings.length > 0 && <span className="text-fg-faint">· {headings.length} 个章节</span>}
          </div>
          {hasToc && (
            <button
              type="button"
              onClick={() => setToc(!tocOpen)}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition-colors ${
                tocOpen ? "bg-active font-medium text-fg" : "hover:bg-hover hover:text-fg"
              }`}
            >
              <List size={12} />
              目录
            </button>
          )}
        </div>
      )}

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {hasToc && tocOpen && (
          <nav
            aria-label="文档目录"
            className="hidden w-52 shrink-0 overflow-y-auto border-r border-line/60 bg-subtle/25 px-2.5 py-3 lg:block"
          >
            <div className="mb-2 px-2 text-[10.5px] font-semibold tracking-wide text-fg-faint uppercase">目录大纲</div>
            <ul className="m-0 list-none space-y-0.5 p-0">
              {headings.map((h) => {
                const indent = Math.min(3, Math.max(0, h.level - minLevel));
                const active = activeHeading === h.id;
                return (
                  <li key={h.id}>
                    <button
                      type="button"
                      onClick={() => jumpTo(h.id)}
                      title={h.text}
                      style={{ paddingLeft: `${8 + indent * 11}px` }}
                      className={`block w-full truncate rounded-md py-1 pr-2 text-left text-[12px] transition-colors ${
                        active ? "bg-active font-medium text-fg" : "text-fg-muted hover:bg-hover hover:text-fg"
                      }`}
                    >
                      {h.text}
                    </button>
                  </li>
                );
              })}
            </ul>
          </nav>
        )}

        <div ref={scrollRef} className="min-h-0 min-w-0 flex-1 overflow-y-auto">
          <div className={`mx-auto w-full max-w-[780px] text-[14px] leading-[1.8] text-fg ${compact ? "px-5 py-4" : "px-6 py-6 sm:px-9"}`}>
            <ArtifactLinks.Provider value={null}>
              <MarkdownDocumentContext.Provider value={docContext}>
                <Markdown text={content} />
              </MarkdownDocumentContext.Provider>
            </ArtifactLinks.Provider>
          </div>
        </div>
      </div>
    </div>
  );
}
