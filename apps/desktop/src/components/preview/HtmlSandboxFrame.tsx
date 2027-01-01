import React, { useEffect, useId, useMemo, useState } from "react";
import { AlertTriangle, ChevronDown, ChevronUp, Loader2, Sparkles, X } from "lucide-react";
import { openSmartUrl } from "../../lib/browser";
import { daemonRpc } from "../../lib/daemon-rpc";
import type { PreviewViewport } from "../../lib/preview-types";
import {
  buildHtmlSandboxDoc,
  inlineLocalHtmlAssets,
  parsePreviewBridgeMessage
} from "../../lib/prototype-sandbox";
import type { FsReadResult } from "../../lib/workspace-types";

export interface SandboxRuntimeIssue {
  level: "error" | "warn";
  message: string;
  line?: number;
  col?: number;
}

interface HtmlSandboxFrameProps {
  html: string;
  title?: string;
  /** 若源 HTML 来自工作区文件，自动内联同级/子目录本地 CSS、JS 与 SVG 资源 */
  filePath?: string;
  theme?: "light" | "dark";
  viewport?: PreviewViewport;
  reloadNonce?: number;
  /** 内嵌在对话气泡里时自动适配内容高度（限制上下界，避免过高撑爆消息流） */
  autoHeight?: boolean;
  minHeight?: number;
  maxHeight?: number;
  /** 点击「发给 AI 修复」时把运行报错回传给工作区任务输入框 */
  onFixErrors?: (summary: string) => void;
}

const VIEWPORT_WIDTH: Record<PreviewViewport, string | undefined> = {
  responsive: undefined,
  desktop: "1280px",
  tablet: "768px",
  mobile: "390px"
};

/**
 * 隔离沙箱 HTML 交互原型视图：
 * - `sandbox="allow-scripts allow-forms allow-modals"`，严禁 `allow-same-origin`，
 *   确保原型脚本无法触碰主窗口 DOM、存储与 Tauri IPC；
 * - 实时捕获原型运行时报错与 console.error，支持一键发回给 Agent 修复；
 * - 工作区 HTML 自动内联本地相对 CSS / JS / SVG 资源。
 */
export function HtmlSandboxFrame({
  html,
  title = "HTML 原型预览",
  filePath,
  theme = "light",
  viewport = "responsive",
  reloadNonce = 0,
  autoHeight = false,
  minHeight = 260,
  maxHeight = 560,
  onFixErrors
}: HtmlSandboxFrameProps) {
  const reactId = useId();
  const previewId = useMemo(() => `pv_${reactId.replace(/[^a-zA-Z0-9]/g, "")}_${reloadNonce}`, [reactId, reloadNonce]);
  const [resolvedHtml, setResolvedHtml] = useState(html);
  const [inlining, setInlining] = useState(false);
  const [issues, setIssues] = useState<SandboxRuntimeIssue[]>([]);
  const [issuesExpanded, setIssuesExpanded] = useState(false);
  const [measuredHeight, setMeasuredHeight] = useState<number>(minHeight);

  // 工作区 HTML 文件：解析并内联相对 CSS / JS / SVG，避免 opaque origin 下外链静默失效
  useEffect(() => {
    let alive = true;
    if (!filePath) {
      setResolvedHtml(html);
      setInlining(false);
      return;
    }
    const needsInline = /<(?:link|script|img)\b[^>]+(?:href|src)\s*=/i.test(html);
    if (!needsInline) {
      setResolvedHtml(html);
      setInlining(false);
      return;
    }
    setInlining(true);
    void inlineLocalHtmlAssets(html, filePath, async (absPath) => {
      try {
        const res = await daemonRpc.request<FsReadResult>("fs.read", { path: absPath });
        return { content: res.content, binary: res.binary };
      } catch {
        return null;
      }
    }).then((next) => {
      if (!alive) return;
      setResolvedHtml(next);
      setInlining(false);
    });
    return () => {
      alive = false;
    };
  }, [html, filePath]);

  const srcDoc = useMemo(
    () => buildHtmlSandboxDoc(resolvedHtml, { previewId, theme, autoHeight }),
    [resolvedHtml, previewId, theme, autoHeight]
  );

  // 每次源码或重载变化清空旧报错
  useEffect(() => {
    setIssues([]);
    setIssuesExpanded(false);
  }, [srcDoc]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const msg = parsePreviewBridgeMessage(event.data, previewId);
      if (!msg) return;
      if (msg.type === "height" && autoHeight) {
        setMeasuredHeight(Math.max(minHeight, Math.min(maxHeight, Math.ceil(msg.height + 16))));
      } else if (msg.type === "link") {
        void openSmartUrl(msg.href).catch(() => window.open(msg.href, "_blank"));
      } else if (msg.type === "error") {
        setIssues((prev) =>
          prev.length >= 20 ? prev : [...prev, { level: "error", message: msg.message, line: msg.line, col: msg.col }]
        );
      } else if (msg.type === "console" && msg.level === "error") {
        setIssues((prev) => (prev.length >= 20 ? prev : [...prev, { level: "error", message: msg.message }]));
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [previewId, autoHeight, minHeight, maxHeight]);

  const frameWidth = VIEWPORT_WIDTH[viewport];
  const constrained = Boolean(frameWidth);
  const errorCount = issues.filter((item) => item.level === "error").length;

  const formatErrorSummary = () =>
    issues
      .slice(0, 8)
      .map((item, idx) => `${idx + 1}. ${item.message}${item.line ? ` (line ${item.line})` : ""}`)
      .join("\n");

  return (
    <div className={`flex w-full min-w-0 flex-col ${autoHeight ? "" : "h-full min-h-0"}`}>
      <div
        className={`relative flex min-h-0 w-full flex-1 justify-center overflow-auto ${
          constrained ? "bg-subtle/70 p-4" : "bg-white"
        }`}
      >
        {inlining && (
          <div className="pointer-events-none absolute top-2 right-2 z-10 inline-flex items-center gap-1 rounded-full bg-surface/90 px-2 py-0.5 text-[11px] text-fg-muted shadow-sm">
            <Loader2 size={11} className="animate-spin" />
            加载本地样式与脚本…
          </div>
        )}
        <div
          className={`flex min-h-0 flex-col overflow-hidden bg-white ${
            constrained ? "rounded-xl border border-line shadow-lg" : "w-full"
          }`}
          style={{
            width: frameWidth ?? "100%",
            maxWidth: "100%",
            height: autoHeight ? `${measuredHeight}px` : "100%"
          }}
        >
          <iframe
            key={previewId}
            title={title}
            srcDoc={srcDoc}
            sandbox="allow-scripts allow-forms allow-modals"
            referrerPolicy="no-referrer"
            className="h-full w-full flex-1 border-0 bg-white"
          />
        </div>
      </div>

      {errorCount > 0 && (
        <div className="shrink-0 border-t border-red/25 bg-red-bg/80 px-3 py-1.5 text-xs text-red">
          <div className="flex items-center gap-2">
            <AlertTriangle size={13} className="shrink-0" />
            <button
              type="button"
              className="flex min-w-0 flex-1 items-center gap-1.5 text-left font-medium hover:underline"
              onClick={() => setIssuesExpanded((v) => !v)}
            >
              <span className="truncate">原型运行检测到 {errorCount} 处错误：{issues[0].message}</span>
              {issuesExpanded ? <ChevronDown size={13} className="shrink-0" /> : <ChevronUp size={13} className="shrink-0" />}
            </button>
            {onFixErrors && (
              <button
                type="button"
                className="oc-button oc-button--compact shrink-0 gap-1 rounded-md bg-surface/80 px-2 py-0.5 text-[11px] text-fg hover:bg-surface"
                onClick={() => onFixErrors(formatErrorSummary())}
              >
                <Sparkles size={11} />
                发给 AI 修复
              </button>
            )}
            <button
              type="button"
              aria-label="忽略错误提示"
              className="rounded p-0.5 text-red/70 hover:bg-red/10 hover:text-red"
              onClick={() => setIssues([])}
            >
              <X size={12} />
            </button>
          </div>
          {issuesExpanded && (
            <ul className="mt-1.5 max-h-28 space-y-1 overflow-y-auto border-t border-red/15 pt-1.5 font-code text-[11px] leading-relaxed">
              {issues.map((item, idx) => (
                <li key={idx} className="break-all">
                  {item.message}
                  {item.line ? <span className="ml-1 opacity-75">L{item.line}{item.col ? `:${item.col}` : ""}</span> : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
