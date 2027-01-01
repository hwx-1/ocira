import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Camera,
  Code2,
  Columns2,
  Download,
  Eye,
  FileCode2,
  FileText,
  FolderPlus,
  Loader2,
  MessageSquarePlus,
  Monitor,
  RefreshCw,
  Save,
  Send,
  Smartphone,
  Tablet,
  X
} from "lucide-react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { dispatchBrowserAnnotation } from "../../lib/browser";
import { daemonRpc } from "../../lib/daemon-rpc";
import {
  defaultExtensionForKind,
  detectFilePreviewKind,
  isVisualPreviewKind,
  previewKindLabel,
  type PreviewViewport,
  type PreviewViewMode
} from "../../lib/preview-types";
import { utf8ToBase64 } from "../../lib/prototype-sandbox";
import { baseName, joinPath, type FsReadResult } from "../../lib/workspace-types";
import { usePreviewStore } from "../../store/preview";
import { CopyButton } from "../thread/Markdown";
import { HighlightedSourceView } from "./HighlightedSourceView";
import { UnifiedPreviewBody } from "./UnifiedPreviewBody";

interface PreviewPaneProps {
  visible: boolean;
  connected: boolean;
  projectPath?: string;
  onOpenInFiles?: (filePath: string) => void;
  /** 可选：用于静态预览/测试时提供快照，不传则订阅全局 usePreviewStore */
  initialSnapshot?: {
    items: import("../../lib/preview-types").PreviewTarget[];
    activeId: string | null;
  };
}

function readTheme(): "light" | "dark" {
  if (typeof document !== "undefined" && document.documentElement.dataset.theme === "dark") return "dark";
  return "light";
}

/**
 * 右侧工作面板「预览」画布（对齐 Cursor Preview / Canvas 体验）：
 * - 统一承载会话交付文档、工作区 Markdown / HTML / SVG / Mermaid / CSV 与对话原型代码块；
 * - 支持「预览 / 分屏 / 源码」三态切换、多端视口（自适应 / 桌面 / 平板 / 手机）、磁盘热更新；
 * - 支持直接向当前对话发送「批注修改」与 HTML 原型报错「发给 AI 修复」，形成生成→预览→迭代闭环；
 * - 支持将对话里的临时原型一键保存到当前项目或导出本地文件。
 */
export function PreviewPane({ visible, connected, projectPath, onOpenInFiles, initialSnapshot }: PreviewPaneProps) {
  const storeItems = usePreviewStore((s) => s.items);
  const storeActiveId = usePreviewStore((s) => s.activeId);
  const items = initialSnapshot?.items ?? storeItems;
  const activeId = initialSnapshot ? initialSnapshot.activeId : storeActiveId;
  const modes = usePreviewStore((s) => s.modes);
  const viewports = usePreviewStore((s) => s.viewports);
  const tocOpen = usePreviewStore((s) => s.tocOpen);
  const setActive = usePreviewStore((s) => s.setActive);
  const closeItem = usePreviewStore((s) => s.closeItem);
  const setMode = usePreviewStore((s) => s.setMode);
  const setViewport = usePreviewStore((s) => s.setViewport);
  const setTocOpen = usePreviewStore((s) => s.setTocOpen);
  const updateContent = usePreviewStore((s) => s.updateContent);
  const markSaved = usePreviewStore((s) => s.markSaved);
  const openPreview = usePreviewStore((s) => s.openPreview);

  const [theme, setTheme] = useState<"light" | "dark">(readTheme);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveDialogOpen, setSaveDialogOpen] = useState(false);
  const [saveRelPath, setSaveRelPath] = useState("");
  const [annotateOpen, setAnnotateOpen] = useState(false);
  const [annotateText, setAnnotateText] = useState("");
  const [annotateBusy, setAnnotateBusy] = useState(false);
  const noticeTimer = useRef<number | undefined>(undefined);

  const active = items.find((item) => item.id === activeId) ?? items[0] ?? null;
  const activeMode: PreviewViewMode = active
    ? (modes[active.id] ?? (isVisualPreviewKind(active.kind) ? "preview" : "code"))
    : "preview";
  const activeViewport: PreviewViewport = active ? (viewports[active.id] ?? "responsive") : "responsive";

  const flash = useCallback((msg: string) => {
    window.clearTimeout(noticeTimer.current);
    setNotice(msg);
    noticeTimer.current = window.setTimeout(() => setNotice(null), 2600);
  }, []);

  useEffect(() => {
    return () => {
      window.clearTimeout(noticeTimer.current);
    };
  }, []);

  useEffect(() => {
    const sync = () => setTheme(readTheme());
    window.addEventListener("myagent:prefs-changed", sync);
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", sync);
    return () => {
      window.removeEventListener("myagent:prefs-changed", sync);
      mq.removeEventListener("change", sync);
    };
  }, []);

  // 工作区文件热更新：Agent 修改磁盘文件后，未处于本地脏草稿态的预览自动同步最新内容
  useEffect(() => {
    if (!connected) return;
    const off = daemonRpc.onEvent((ev) => {
      if (String(ev.type ?? "") !== "fs.changed") return;
      const changedPath = String(ev.path ?? "");
      if (!changedPath) return;
      const match = usePreviewStore
        .getState()
        .items.find((item) => item.source === "file" && item.filePath === changedPath && !item.dirty);
      if (!match) return;
      void daemonRpc
        .request<FsReadResult>("fs.read", { path: changedPath })
        .then((res) => {
          if (!res.binary) {
            usePreviewStore.getState().updateContent(match.id, res.content, { dirty: false, size: res.size });
          }
        })
        .catch(() => undefined);
    });
    return () => off();
  }, [connected]);

  const reloadFromDisk = useCallback(async () => {
    if (!active) return;
    if (active.source === "file" && active.filePath && connected) {
      try {
        const res = await daemonRpc.request<FsReadResult>("fs.read", { path: active.filePath });
        if (!res.binary) {
          updateContent(active.id, res.content, { dirty: false, size: res.size });
          flash("已从磁盘刷新最新内容");
        }
      } catch (err) {
        flash(err instanceof Error ? err.message : "刷新失败");
      }
    }
    setReloadNonce((n) => n + 1);
  }, [active, connected, updateContent, flash]);

  const openRelativePath = useCallback(
    async (absPath: string) => {
      if (!connected) return;
      const previewKind = detectFilePreviewKind(absPath);
      if (!previewKind) {
        onOpenInFiles?.(absPath);
        return;
      }
      try {
        const res = await daemonRpc.request<FsReadResult>("fs.read", { path: absPath });
        if (res.binary) {
          onOpenInFiles?.(absPath);
          return;
        }
        openPreview({
          title: baseName(absPath),
          kind: previewKind,
          content: res.content,
          source: "file",
          filePath: absPath,
          size: res.size,
          initialMode: "preview"
        });
      } catch (err) {
        flash(err instanceof Error ? err.message : "无法打开链接文件");
      }
    },
    [connected, onOpenInFiles, openPreview, flash]
  );

  const saveWorkspaceFile = useCallback(async () => {
    if (!active || active.source !== "file" || !active.filePath || !connected || saving) return;
    setSaving(true);
    try {
      const res = await daemonRpc.request<{ bytes: number }>("fs.write", {
        path: active.filePath,
        content: active.content
      });
      markSaved(active.id, active.content, res.bytes);
      flash(`已保存 ${baseName(active.filePath)}`);
    } catch (err) {
      flash(err instanceof Error ? err.message : "保存失败");
    } finally {
      setSaving(false);
    }
  }, [active, connected, saving, markSaved, flash]);

  const saveAsWorkspaceFile = useCallback(async () => {
    if (!active || !projectPath || !connected || !saveRelPath.trim() || saving) return;
    const rel = saveRelPath.trim().replace(/^[/\\]+/, "");
    const absPath = joinPath(projectPath, rel);
    setSaving(true);
    try {
      const res = await daemonRpc.request<{ bytes: number }>("fs.write", {
        path: absPath,
        content: active.content
      });
      setSaveDialogOpen(false);
      openPreview({
        title: baseName(absPath),
        kind: detectFilePreviewKind(absPath) ?? active.kind,
        content: active.content,
        source: "file",
        filePath: absPath,
        size: res.bytes,
        initialMode: activeMode
      });
      flash(`已写入项目：${rel}`);
    } catch (err) {
      flash(err instanceof Error ? err.message : "写入失败");
    } finally {
      setSaving(false);
    }
  }, [active, projectPath, connected, saveRelPath, saving, openPreview, activeMode, flash]);

  const downloadActive = useCallback(async () => {
    if (!active) return;
    const ext = defaultExtensionForKind(active.kind, active.language);
    const cleanTitle = active.title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim() || "preview";
    const fileName = cleanTitle.includes(".") ? cleanTitle : `${cleanTitle}.${ext}`;
    try {
      if (isTauri()) {
        const saved = await invoke<boolean>("save_attachment_download", {
          fileName,
          data: utf8ToBase64(active.content)
        });
        if (saved) flash(`已保存 ${fileName}`);
      } else {
        const blob = new Blob([active.content], { type: "application/octet-stream" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = fileName;
        document.body.append(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 20_000);
        flash(`已发起下载 ${fileName}`);
      }
    } catch (err) {
      flash(err instanceof Error ? err.message : "下载失败");
    }
  }, [active, flash]);

  const sendFeedback = useCallback(
    async (note: string, includeScreenshot = false) => {
      if (!active || !note.trim()) return;
      setAnnotateBusy(true);
      try {
        let screenshotDataUrl: string | undefined;
        if (includeScreenshot && connected) {
          try {
            const shot = await daemonRpc.request<{ dataUrl?: string }>("computer.testScreenshot", {});
            if (shot?.dataUrl) screenshotDataUrl = shot.dataUrl;
          } catch {
            // 未授权截图时静默降级为纯文本批注
          }
        }
        const targetLabel = active.filePath ? `${active.title} (${active.filePath})` : active.title;
        dispatchBrowserAnnotation({
          url: `preview://${targetLabel}`,
          note: note.trim(),
          screenshotDataUrl
        });
        setAnnotateText("");
        setAnnotateOpen(false);
        flash("批注已填入对话输入框");
      } finally {
        setAnnotateBusy(false);
      }
    },
    [active, connected, flash]
  );

  if (!active) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2.5 px-6 text-center text-xs text-fg-muted">
        <div className="flex size-10 items-center justify-center rounded-2xl bg-subtle text-fg-faint">
          <Eye size={18} />
        </div>
        <div className="text-[13px] font-medium text-fg">文档与原型预览画布</div>
        <p className="m-0 max-w-xs leading-relaxed text-fg-muted">
          点击对话中生成的 Markdown 文档、HTML 交互原型、SVG 矢量图、Mermaid 图表或代码块上的「预览」，即可在这里边看边改。
        </p>
      </div>
    );
  }

  const canVisual = isVisualPreviewKind(active.kind);
  const canEdit = active.source !== "artifact" && !active.readOnly;
  const editableSource = (
    <div className="flex h-full min-h-0 flex-col bg-surface">
      {canEdit ? (
        <textarea
          aria-label={`${active.title} 源码编辑`}
          value={active.content}
          spellCheck={false}
          onChange={(e) => updateContent(active.id, e.target.value, { dirty: true })}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
              e.preventDefault();
              void saveWorkspaceFile();
            }
          }}
          className="h-full min-h-0 w-full flex-1 resize-none border-0 bg-subtle/35 p-4 font-code text-[12px] leading-[1.68] text-fg outline-none"
        />
      ) : (
        <HighlightedSourceView source={active.content} language={active.language ?? active.kind} />
      )}
    </div>
  );

  const visualNode = (
    <UnifiedPreviewBody
      kind={active.kind}
      content={active.content}
      title={active.title}
      language={active.language}
      filePath={active.filePath}
      theme={theme}
      viewport={activeViewport}
      reloadNonce={reloadNonce}
      showToc={activeMode === "split" ? false : tocOpen}
      onToggleToc={setTocOpen}
      onOpenRelativePath={(p) => void openRelativePath(p)}
      onFixErrors={(summary) =>
        void sendFeedback(`请修复该原型预览中的运行时报错：\n${summary}`, false)
      }
      compact={activeMode === "split"}
    />
  );

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col bg-surface" data-preview-visible={visible || undefined}>
      {/* 多文档/原型标签栏 */}
      {items.length > 1 && (
        <div className="no-scrollbar flex h-8 shrink-0 items-center gap-1 overflow-x-auto border-b border-line/70 bg-subtle/30 px-2">
          {items.map((item) => {
            const selected = item.id === active.id;
            return (
              <div
                key={item.id}
                className={`group inline-flex max-w-[180px] shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[11px] transition-colors ${
                  selected ? "bg-active font-medium text-fg" : "text-fg-muted hover:bg-hover hover:text-fg"
                }`}
              >
                <button
                  type="button"
                  onClick={() => setActive(item.id)}
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                  title={item.filePath ?? item.title}
                >
                  {item.kind === "markdown" ? <FileText size={11} className="shrink-0" /> : <FileCode2 size={11} className="shrink-0" />}
                  <span className="truncate">{item.title}</span>
                  {item.dirty && <span className="size-1.5 shrink-0 rounded-full bg-amber" />}
                </button>
                <button
                  type="button"
                  aria-label={`关闭 ${item.title}`}
                  onClick={() => closeItem(item.id)}
                  className="rounded p-0.5 text-fg-faint opacity-0 hover:bg-hover hover:text-fg group-hover:opacity-100"
                >
                  <X size={10} />
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* 主操作工具条：模式切换 + 视口切换 + 保存/下载/批注 */}
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-line px-3 py-1.5 text-xs">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="truncate font-medium text-fg" title={active.filePath ?? active.title}>
            {active.title}
          </span>
          <span className="shrink-0 rounded-md bg-subtle px-1.5 py-0.5 text-[10.5px] text-fg-muted">
            {previewKindLabel(active.kind)}
          </span>
          {active.dirty && <span className="shrink-0 rounded bg-amber-bg px-1.5 py-0.5 text-[10.5px] text-amber">未保存</span>}
        </div>

        {/* 预览 / 分屏 / 源码 */}
        {canVisual && (
          <div role="tablist" aria-label="预览模式" className="inline-flex shrink-0 items-center rounded-lg bg-subtle p-0.5">
            {(
              [
                { id: "preview", label: "预览", Icon: Eye },
                { id: "split", label: "分屏", Icon: Columns2 },
                { id: "code", label: "源码", Icon: Code2 }
              ] as const
            ).map(({ id, label, Icon }) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={activeMode === id}
                onClick={() => setMode(active.id, id)}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] transition-colors ${
                  activeMode === id ? "bg-surface font-medium text-fg shadow-xs" : "text-fg-muted hover:text-fg"
                }`}
              >
                <Icon size={12} />
                {label}
              </button>
            ))}
          </div>
        )}

        {/* HTML 视口尺寸切换 */}
        {active.kind === "html" && activeMode !== "code" && (
          <div className="inline-flex shrink-0 items-center rounded-lg bg-subtle p-0.5" role="group" aria-label="视口尺寸">
            {(
              [
                { id: "responsive", label: "自适应", Icon: Columns2 },
                { id: "desktop", label: "桌面 1280px", Icon: Monitor },
                { id: "tablet", label: "平板 768px", Icon: Tablet },
                { id: "mobile", label: "手机 390px", Icon: Smartphone }
              ] as const
            ).map(({ id, label, Icon }) => (
              <button
                key={id}
                type="button"
                title={label}
                aria-pressed={activeViewport === id}
                onClick={() => setViewport(active.id, id)}
                className={`rounded-md p-1 transition-colors ${
                  activeViewport === id ? "bg-surface text-fg shadow-xs" : "text-fg-muted hover:text-fg"
                }`}
              >
                <Icon size={12} />
              </button>
            ))}
          </div>
        )}

        <div className="flex shrink-0 items-center gap-0.5">
          {(active.kind === "html" || active.source === "file") && (
            <button
              type="button"
              title="刷新预览"
              className="oc-button oc-button--icon oc-button--compact h-7 w-7"
              onClick={() => void reloadFromDisk()}
            >
              <RefreshCw size={12} />
            </button>
          )}
          <CopyButton text={active.content} className="h-7 px-1.5" title="复制源码" />
          <button
            type="button"
            title="批注并发送到对话让 AI 修改"
            aria-expanded={annotateOpen}
            className={`oc-button oc-button--compact h-7 gap-1 px-2 text-[11px] ${annotateOpen ? "bg-active text-fg" : ""}`}
            onClick={() => {
              setSaveDialogOpen(false);
              setAnnotateOpen((v) => !v);
            }}
          >
            <MessageSquarePlus size={12} />
            <span>批注</span>
          </button>

          {active.source === "file" && active.filePath && active.dirty && (
            <button
              type="button"
              disabled={saving || !connected}
              onClick={() => void saveWorkspaceFile()}
              className="oc-button oc-button--compact oc-button--primary h-7 gap-1 px-2 text-[11px]"
            >
              {saving ? <Loader2 size={11} className="animate-spin" /> : <Save size={11} />}
              保存
            </button>
          )}

          {active.source === "file" && active.filePath && onOpenInFiles && (
            <button
              type="button"
              title="在完整 Monaco 编辑器中打开"
              className="oc-button oc-button--compact h-7 gap-1 px-2 text-[11px]"
              onClick={() => onOpenInFiles(active.filePath!)}
            >
              <FileCode2 size={12} />
              编辑
            </button>
          )}

          {active.source !== "file" && projectPath && connected && (
            <button
              type="button"
              title="保存到当前项目目录"
              className={`oc-button oc-button--compact h-7 gap-1 px-2 text-[11px] ${saveDialogOpen ? "bg-active text-fg" : ""}`}
              onClick={() => {
                setAnnotateOpen(false);
                const ext = defaultExtensionForKind(active.kind, active.language);
                const stem = active.title.replace(/[\\/:*?"<>|\s]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "prototype";
                const defaultName = stem.includes(".") ? stem : `${stem}.${ext}`;
                setSaveRelPath(active.kind === "markdown" ? `docs/${defaultName}` : `prototypes/${defaultName}`);
                setSaveDialogOpen((v) => !v);
              }}
            >
              <FolderPlus size={12} />
              存到项目
            </button>
          )}

          <button
            type="button"
            title="导出到本地文件"
            className="oc-button oc-button--icon oc-button--compact h-7 w-7"
            onClick={() => void downloadActive()}
          >
            <Download size={12} />
          </button>
        </div>
      </div>

      {/* 写入项目路径条 */}
      {saveDialogOpen && projectPath && (
        <div className="flex shrink-0 items-center gap-2 border-b border-line bg-subtle/60 px-3 py-2 text-xs">
          <span className="shrink-0 text-fg-muted">写入相对路径</span>
          <input
            value={saveRelPath}
            onChange={(e) => setSaveRelPath(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void saveAsWorkspaceFile();
              if (e.key === "Escape") setSaveDialogOpen(false);
            }}
            placeholder="例如 docs/prd.md 或 prototypes/demo.html"
            className="oc-field min-w-0 flex-1 px-2 py-1 font-code text-xs"
            autoFocus
          />
          <button
            type="button"
            disabled={saving || !saveRelPath.trim()}
            onClick={() => void saveAsWorkspaceFile()}
            className="oc-button oc-button--compact oc-button--primary px-2.5"
          >
            {saving ? <Loader2 size={11} className="animate-spin" /> : "写入"}
          </button>
          <button type="button" className="oc-button oc-button--compact px-2" onClick={() => setSaveDialogOpen(false)}>
            取消
          </button>
        </div>
      )}

      {/* 批注修改条：直接把文档/原型修改意见送到对话输入框 */}
      {annotateOpen && (
        <div className="shrink-0 border-b border-line bg-subtle/60 px-3 py-2">
          <div className="mb-1.5 flex items-center justify-between text-[11px] text-fg-muted">
            <span className="truncate font-medium text-fg">针对「{active.title}」提出修改意见</span>
            <button type="button" className="rounded p-0.5 hover:bg-hover" onClick={() => setAnnotateOpen(false)}>
              <X size={12} />
            </button>
          </div>
          <div className="flex items-end gap-2">
            <textarea
              rows={2}
              autoFocus
              value={annotateText}
              onChange={(e) => setAnnotateText(e.target.value)}
              placeholder="例如：把顶栏改成深色玻璃质感，或在架构章节补充一个时序图…（⌘Enter 发送到输入框）"
              className="oc-field min-h-[44px] min-w-0 flex-1 resize-none px-2.5 py-1.5 text-xs"
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  void sendFeedback(annotateText, false);
                } else if (e.key === "Escape") {
                  setAnnotateOpen(false);
                }
              }}
            />
            <div className="flex shrink-0 flex-col gap-1">
              <button
                type="button"
                disabled={!annotateText.trim() || annotateBusy}
                onClick={() => void sendFeedback(annotateText, false)}
                className="oc-button oc-button--primary h-7 gap-1 px-2.5 text-[11px]"
              >
                {annotateBusy ? <Loader2 size={11} className="animate-spin" /> : <Send size={11} />}
                发送意见
              </button>
              <button
                type="button"
                disabled={!annotateText.trim() || annotateBusy || !connected}
                title="附带当前屏幕截图一并发给 AI"
                onClick={() => void sendFeedback(annotateText, true)}
                className="oc-button oc-button--compact h-6 gap-1 px-2 text-[10.5px] text-fg-muted"
              >
                <Camera size={10} />
                带截图
              </button>
            </div>
          </div>
        </div>
      )}

      {notice && (
        <div role="status" className="shrink-0 border-b border-line/60 bg-blue/10 px-3 py-1 text-[11px] text-blue">
          {notice}
        </div>
      )}

      {/* 内容主体 */}
      <div className="min-h-0 flex-1 overflow-hidden">
        {activeMode === "code" ? (
          editableSource
        ) : activeMode === "split" ? (
          <div className="flex h-full min-h-0 w-full flex-col sm:flex-row">
            <div className="min-h-0 min-w-0 flex-1 border-b border-line sm:border-r sm:border-b-0">{editableSource}</div>
            <div className="min-h-0 min-w-0 flex-1">{visualNode}</div>
          </div>
        ) : (
          visualNode
        )}
      </div>
    </div>
  );
}
