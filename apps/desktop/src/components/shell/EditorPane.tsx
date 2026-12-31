import React, { useCallback, useEffect, useRef, useState } from "react";
import { Code2, Columns2, Eye, Loader2, Save } from "lucide-react";
import { daemonRpc } from "../../lib/daemon-rpc";
import { currentTheme, type EditorTheme } from "../../lib/monaco-setup";
import { detectFilePreviewKind, type PreviewViewMode } from "../../lib/preview-types";
import { baseName, type FsReadResult } from "../../lib/workspace-types";
import { CodeEditor, type CodeEditorHandle } from "../editor/CodeEditor";
import { UnifiedPreviewBody } from "../preview/UnifiedPreviewBody";

interface EditorPaneProps {
  paneId: string;
  filePath?: string;
  visible: boolean;
}

/** 编辑器 pane：Monaco + 引擎 fs.read / fs.write（与编辑器视图同一套读写通道） */
export function EditorPane({ filePath }: EditorPaneProps) {
  const editorRef = useRef<CodeEditorHandle | null>(null);
  const [theme, setTheme] = useState<EditorTheme>(() => currentTheme());
  const [state, setState] = useState<{ loading: boolean; error: string | null; content: string; binary: boolean }>({
    loading: Boolean(filePath),
    error: null,
    content: "",
    binary: false
  });
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const previewKind = filePath ? detectFilePreviewKind(filePath) : null;
  const [viewMode, setViewMode] = useState<PreviewViewMode>(() => (previewKind ? "split" : "code"));
  const [liveContent, setLiveContent] = useState("");

  // 主题跟随外壳（设置页切换 / 系统深浅色）
  useEffect(() => {
    const onPrefs = () => setTheme(currentTheme());
    window.addEventListener("myagent:prefs-changed", onPrefs);
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", onPrefs);
    return () => {
      window.removeEventListener("myagent:prefs-changed", onPrefs);
      mq.removeEventListener("change", onPrefs);
    };
  }, []);

  useEffect(() => {
    if (!filePath) {
      setState({ loading: false, error: null, content: "", binary: false });
      return;
    }
    let alive = true;
    setState({ loading: true, error: null, content: "", binary: false });
    setDirty(false);
    setNotice(null);
    setViewMode(detectFilePreviewKind(filePath) ? "split" : "code");
    daemonRpc
      .request<FsReadResult>("fs.read", { path: filePath })
      .then((res) => {
        if (!alive) return;
        if (res.truncated) {
          setState({ loading: false, error: "文件超出编辑上限，请在外部编辑器中打开。", content: "", binary: false });
          return;
        }
        setState({ loading: false, error: null, content: res.content, binary: res.binary });
        setLiveContent(res.content);
      })
      .catch((err: unknown) => {
        if (!alive) return;
        setState({ loading: false, error: err instanceof Error ? err.message : String(err), content: "", binary: false });
      });
    return () => {
      alive = false;
    };
  }, [filePath]);

  const save = useCallback(
    async (value: string) => {
      if (!filePath || saving) return;
      setSaving(true);
      setNotice(null);
      try {
        await daemonRpc.request("fs.write", { path: filePath, content: value });
        setDirty(false);
        setNotice("已保存");
      } catch (err) {
        setNotice(err instanceof Error ? err.message : String(err));
      } finally {
        setSaving(false);
      }
    },
    [filePath, saving]
  );

  if (!filePath) {
    return (
      <div className="flex h-full items-center justify-center px-4 text-center text-xs text-fg-muted">
        在「编辑器」里打开文件后，点工具栏的「在分屏中打开」把文件送到这里。
      </div>
    );
  }
  if (state.loading) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-xs text-fg-muted">
        <Loader2 size={14} className="animate-spin" />
        正在读取 {filePath}…
      </div>
    );
  }
  if (state.error) {
    return <div className="flex h-full items-center justify-center px-4 text-xs text-red">{state.error}</div>;
  }
  if (state.binary) {
    return <div className="flex h-full items-center justify-center px-4 text-xs text-fg-muted">二进制文件不支持编辑</div>;
  }

  return (
    <div className="flex h-full w-full min-h-0 flex-col">
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-line px-2 text-[11px] text-fg-muted">
        <span className="min-w-0 flex-1 truncate" title={filePath}>
          {filePath}
        </span>
        {previewKind && (
          <div role="tablist" aria-label="分屏文件视图" className="inline-flex shrink-0 items-center rounded-md bg-subtle p-0.5">
            {(
              [
                { id: "code", label: "源码", Icon: Code2 },
                { id: "split", label: "分屏", Icon: Columns2 },
                { id: "preview", label: "预览", Icon: Eye }
              ] as const
            ).map(({ id, label, Icon }) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={viewMode === id}
                onClick={() => {
                  const latest = editorRef.current?.getValue();
                  if (typeof latest === "string") setLiveContent(latest);
                  setViewMode(id);
                  if (id !== "preview") requestAnimationFrame(() => editorRef.current?.layout());
                }}
                className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] transition-colors ${
                  viewMode === id ? "bg-surface font-medium text-fg shadow-xs" : "text-fg-muted hover:text-fg"
                }`}
              >
                <Icon size={11} />
                {label}
              </button>
            ))}
          </div>
        )}
        {dirty && <span className="text-amber">未保存</span>}
        {notice && <span className="text-fg-faint">{notice}</span>}
        <button
          type="button"
          className="flex items-center gap-1 rounded px-2 py-0.5 text-xs text-fg hover:bg-hover disabled:opacity-50"
          onClick={() => void save(editorRef.current?.getValue() ?? state.content)}
          disabled={saving || !dirty}
        >
          {saving ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />}
          保存
        </button>
      </div>
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div
          className={`min-h-0 min-w-0 flex-1 ${viewMode === "split" && previewKind ? "border-r border-line" : ""}`}
          hidden={Boolean(previewKind && viewMode === "preview")}
        >
          <CodeEditor
            ref={editorRef}
            path={filePath}
            content={state.content}
            theme={theme}
            onChange={() => setDirty(true)}
            onContentChange={previewKind && viewMode !== "code" ? setLiveContent : undefined}
            onSave={(value) => void save(value)}
            onCursor={() => undefined}
          />
        </div>
        {previewKind && viewMode !== "code" && (
          <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
            <UnifiedPreviewBody
              kind={previewKind}
              content={liveContent || state.content}
              title={baseName(filePath)}
              filePath={filePath}
              theme={theme === "myagent-dark" ? "dark" : "light"}
              compact={viewMode === "split"}
            />
          </div>
        )}
      </div>
    </div>
  );
}
