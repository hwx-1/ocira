import React, { useMemo, useState } from "react";
import { RotateCcw, ZoomIn, ZoomOut } from "lucide-react";
import { buildSvgDataUrl } from "../../lib/prototype-sandbox";

type Backdrop = "checker" | "light" | "dark";

interface SvgPreviewViewProps {
  source: string;
  title?: string;
  compact?: boolean;
}

const BACKDROP_STYLE: Record<Backdrop, React.CSSProperties> = {
  checker: {
    backgroundImage:
      "linear-gradient(45deg, rgba(128,128,128,0.12) 25%, transparent 25%), linear-gradient(-45deg, rgba(128,128,128,0.12) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, rgba(128,128,128,0.12) 75%), linear-gradient(-45deg, transparent 75%, rgba(128,128,128,0.12) 75%)",
    backgroundSize: "16px 16px",
    backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0"
  },
  light: { backgroundColor: "#ffffff" },
  dark: { backgroundColor: "#18181b" }
};

/**
 * 安全 SVG 矢量预览：严格使用 `<img>` + UTF-8 Base64 data URL 渲染，
 * 避免原始 `<svg>` 中的内联脚本或事件处理器进入应用 DOM。
 */
export function SvgPreviewView({ source, title = "SVG 预览", compact = false }: SvgPreviewViewProps) {
  const [zoom, setZoom] = useState(1);
  const [backdrop, setBackdrop] = useState<Backdrop>("checker");
  const dataUrl = useMemo(() => buildSvgDataUrl(source), [source]);

  if (!dataUrl) {
    return <div className="flex h-full items-center justify-center p-6 text-xs text-fg-muted">SVG 内容为空</div>;
  }

  return (
    <div className={`flex w-full min-w-0 flex-col ${compact ? "" : "h-full min-h-0"}`}>
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line/70 bg-subtle/40 px-3 py-1.5 text-[11px] text-fg-muted">
        <div className="flex items-center gap-1">
          {(["checker", "light", "dark"] as const).map((bg) => (
            <button
              key={bg}
              type="button"
              onClick={() => setBackdrop(bg)}
              className={`rounded-md px-2 py-0.5 transition-colors ${
                backdrop === bg ? "bg-active font-medium text-fg" : "hover:bg-hover hover:text-fg"
              }`}
            >
              {bg === "checker" ? "透明底" : bg === "light" ? "浅底" : "深底"}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            title="缩小"
            className="rounded p-1 hover:bg-hover hover:text-fg disabled:opacity-40"
            disabled={zoom <= 0.4}
            onClick={() => setZoom((z) => Math.max(0.4, Math.round((z - 0.2) * 10) / 10))}
          >
            <ZoomOut size={12} />
          </button>
          <span className="w-10 text-center font-code tabular-nums">{Math.round(zoom * 100)}%</span>
          <button
            type="button"
            title="放大"
            className="rounded p-1 hover:bg-hover hover:text-fg disabled:opacity-40"
            disabled={zoom >= 2.6}
            onClick={() => setZoom((z) => Math.min(2.6, Math.round((z + 0.2) * 10) / 10))}
          >
            <ZoomIn size={12} />
          </button>
          {zoom !== 1 && (
            <button type="button" title="重置缩放" className="rounded p-1 hover:bg-hover hover:text-fg" onClick={() => setZoom(1)}>
              <RotateCcw size={12} />
            </button>
          )}
        </div>
      </div>

      <div
        className={`flex min-h-0 flex-1 items-center justify-center overflow-auto p-6 ${compact ? "max-h-[420px]" : ""}`}
        style={BACKDROP_STYLE[backdrop]}
      >
        <img
          src={dataUrl}
          alt={title}
          className="max-w-none object-contain transition-transform duration-150"
          style={{
            transform: `scale(${zoom})`,
            transformOrigin: "center center",
            maxHeight: compact ? "360px" : "none"
          }}
        />
      </div>
    </div>
  );
}
