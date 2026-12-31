import React, { useMemo, useState } from "react";
import { AlertCircle, Download, RotateCcw, ZoomIn, ZoomOut } from "lucide-react";
import { renderMermaidSvg, type MermaidTheme } from "../../lib/mermaid-render";
import { buildSvgDataUrl } from "../../lib/prototype-sandbox";

interface MermaidViewProps {
  source: string;
  theme?: MermaidTheme;
  compact?: boolean;
}

/**
 * 离线 Mermaid 图表视图：
 * 通过零依赖渲染器生成纯矢量 SVG，并以安全 `<img>` data URL 呈现，支持缩放与导出 SVG。
 */
export function MermaidView({ source, theme = "light", compact = false }: MermaidViewProps) {
  const [zoom, setZoom] = useState(1);
  const result = useMemo(() => renderMermaidSvg(source, theme), [source, theme]);
  const svgUrl = useMemo(() => (result.ok ? buildSvgDataUrl(result.svg) : ""), [result]);

  const downloadSvg = () => {
    if (!result.ok) return;
    const blob = new Blob([result.svg], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `diagram-${result.diagramType}.svg`;
    document.body.append(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 15_000);
  };

  if (!result.ok) {
    return (
      <div className="flex flex-col gap-2.5 p-4 text-xs">
        <div className="flex items-center gap-2 rounded-lg border border-amber-border bg-amber-bg px-3 py-2 text-amber">
          <AlertCircle size={14} className="shrink-0" />
          <span>{result.error}</span>
        </div>
        <pre className="m-0 overflow-x-auto rounded-xl border border-line/70 bg-subtle p-3.5 font-code text-[12px] leading-relaxed text-fg">
          <code>{source}</code>
        </pre>
      </div>
    );
  }

  return (
    <div className={`flex w-full min-w-0 flex-col ${compact ? "" : "h-full min-h-0"}`}>
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line/60 bg-subtle/40 px-3 py-1.5 text-[11px] text-fg-muted">
        <span className="font-code text-fg-faint">mermaid · {result.diagramType}</span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            title="缩小"
            className="rounded p-1 hover:bg-hover hover:text-fg disabled:opacity-40"
            disabled={zoom <= 0.5}
            onClick={() => setZoom((z) => Math.max(0.5, Math.round((z - 0.15) * 100) / 100))}
          >
            <ZoomOut size={12} />
          </button>
          <span className="w-10 text-center font-code tabular-nums">{Math.round(zoom * 100)}%</span>
          <button
            type="button"
            title="放大"
            className="rounded p-1 hover:bg-hover hover:text-fg disabled:opacity-40"
            disabled={zoom >= 2.2}
            onClick={() => setZoom((z) => Math.min(2.2, Math.round((z + 0.15) * 100) / 100))}
          >
            <ZoomIn size={12} />
          </button>
          {zoom !== 1 && (
            <button type="button" title="重置缩放" className="rounded p-1 hover:bg-hover hover:text-fg" onClick={() => setZoom(1)}>
              <RotateCcw size={12} />
            </button>
          )}
          <button
            type="button"
            title="下载 SVG 矢量图"
            className="ml-1 inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-hover hover:text-fg"
            onClick={downloadSvg}
          >
            <Download size={11} />
            SVG
          </button>
        </div>
      </div>

      <div className={`flex min-h-0 flex-1 items-start justify-center overflow-auto p-4 ${compact ? "max-h-[440px]" : ""}`}>
        <img
          src={svgUrl}
          alt={`Mermaid ${result.diagramType}`}
          width={Math.round(result.width * zoom)}
          height={Math.round(result.height * zoom)}
          className="h-auto max-w-none select-none"
          style={{ width: `${Math.round(result.width * zoom)}px` }}
        />
      </div>
    </div>
  );
}
