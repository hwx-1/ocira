import { ChangeCounts, FileTypeIcon, gitTone, GIT_TEXT_CLASS } from "../../lib/file-icons";
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Columns2,
  Copy,
  ExternalLink,
  FileWarning,
  Loader2,
  MessageSquarePlus,
  Rows2,
  ShieldCheck,
  Trash2,
  X
} from "lucide-react";
import type { GitFileDiffResult } from "@myagent/protocol-sdk";
import { languageOf, monaco, type EditorTheme } from "../../lib/monaco-setup";
import { exceedsDiffBudget, type ReviewNote } from "../../lib/unified-diff";
import { usePrefs } from "../../hooks/usePrefs";
import { monacoTypography } from "../../lib/prefs";

interface FileDiffViewerProps {
  data: GitFileDiffResult | null;
  loading: boolean;
  error: string | null;
  emptyText?: string;
  theme: EditorTheme;
  sideBySide: boolean;
  ignoreWhitespace?: boolean;
  wordWrap?: boolean;
  onToggleLayout?: () => void;
  notes: ReviewNote[];
  onAddNote: (note: ReviewNote) => void;
  onRemoveNote: (key: string) => void;
  onRetry?: () => void;
  onOpenFile?: (path: string) => void;
  onPreviousFile?: () => void;
  onNextFile?: () => void;
  hasPrevious?: boolean;
  hasNext?: boolean;
  reviewed?: boolean;
  onToggleReviewed?: () => void;
  disabled?: boolean;
}

interface Draft {
  side: "old" | "new";
  startLine: number;
  endLine: number;
}

const STATUS_LABEL: Record<string, string> = {
  M: "修改",
  A: "新增",
  D: "删除",
  R: "重命名",
  C: "复制",
  U: "冲突",
  "?": "未跟踪"
};

function statusOf(data: GitFileDiffResult): string {
  const raw = data.indexStatus && data.indexStatus !== " " ? data.indexStatus : data.worktreeStatus && data.worktreeStatus !== " " ? data.worktreeStatus : data.status;
  return raw?.replace(/\s/g, "").slice(0, 1) || "M";
}

function lineAt(data: GitFileDiffResult, side: "old" | "new", line: number): string {
  const text = side === "old" ? data.oldText : data.newText;
  return text.split("\n")[Math.max(0, line - 1)] ?? "";
}

/** Monaco 左右/行内 Diff + 行号/选区批注；同一文件只创建一次编辑器实例。 */
export function FileDiffViewer(props: FileDiffViewerProps) {
  const { prefs } = usePrefs();
  const { fontFamily, fontSize, hostZoom } = monacoTypography(prefs);
  const {
    data,
    loading,
    error,
    theme,
    sideBySide,
    ignoreWhitespace = false,
    wordWrap = false,
    onToggleLayout,
    notes,
    onAddNote,
    onRemoveNote
  } = props;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<monaco.editor.IStandaloneDiffEditor | null>(null);
  const originalSelection = useRef<{ startLine: number; endLine: number } | null>(null);
  const modifiedSelection = useRef<{ startLine: number; endLine: number } | null>(null);
  const activeDataRef = useRef<GitFileDiffResult | null>(data);
  activeDataRef.current = data;
  const disabledRef = useRef(props.disabled);
  disabledRef.current = props.disabled;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [comment, setComment] = useState("");
  const [copied, setCopied] = useState(false);
  const draftRef = useRef<Draft | null>(null);
  draftRef.current = draft;

  useEffect(() => {
    setDraft(null);
    setComment("");
    originalSelection.current = null;
    modifiedSelection.current = null;
  }, [data?.path, data?.scope]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const editor = monaco.editor.createDiffEditor(host, {
      automaticLayout: true,
      maxComputationTime: 1500,
      readOnly: true,
      renderSideBySide: sideBySide,
      useInlineViewWhenSpaceIsLimited: false,
      originalEditable: false,
      renderOverviewRuler: true,
      scrollBeyondLastLine: false,
      diffWordWrap: wordWrap ? "on" : "off",
      ignoreTrimWhitespace: ignoreWhitespace,
      renderLineHighlight: "all",
      glyphMargin: true,
      lineNumbersMinChars: 4,
      padding: { top: 8, bottom: 8 },
      hideUnchangedRegions: { enabled: true, contextLineCount: 3, minimumLineCount: 3, revealLineCount: 20 }
    });
    editorRef.current = editor;

    const bind = (target: "old" | "new", codeEditor: monaco.editor.IStandaloneCodeEditor) => {
      codeEditor.updateOptions({ glyphMargin: true });
      codeEditor.onMouseDown((event) => {
        if (disabledRef.current || !activeDataRef.current) return;
        const position = event.target.position;
        if (!position) return;
        const isLineArea =
          event.target.type === monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS ||
          event.target.type === monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN;
        if (!isLineArea) return;
        setDraft({ side: target, startLine: position.lineNumber, endLine: position.lineNumber });
        setComment("");
      });
      codeEditor.onDidChangeCursorSelection((event) => {
        const selection = event.selection;
        // 单击行号会把光标定位到该行；空选区也作为单行批注起点。
        const range = {
          startLine: Math.min(selection.startLineNumber, selection.endLineNumber),
          endLine: Math.max(selection.startLineNumber, selection.endLineNumber)
        };
        if (target === "old") originalSelection.current = range;
        else modifiedSelection.current = range;
      });
    };
    bind("old", editor.getOriginalEditor());
    bind("new", editor.getModifiedEditor());

    return () => {
      editor.setModel(null);
      editor.dispose();
      editorRef.current = null;
    };
    // 实例只建一次；data 通过 model effect 更新。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    editorRef.current?.updateOptions({ fontFamily, fontSize, lineHeight: Math.round(fontSize * 1.6) });
  }, [fontFamily, fontSize]);

  useEffect(() => {
    editorRef.current?.updateOptions({
      renderSideBySide: sideBySide,
      ignoreTrimWhitespace: ignoreWhitespace,
      diffWordWrap: wordWrap ? "on" : "off"
    });
  }, [sideBySide, ignoreWhitespace, wordWrap]);

  useEffect(() => {
    monaco.editor.setTheme(theme);
  }, [theme]);

  const oversized = useMemo(() => !!data && !data.binary && !data.truncated &&
    (exceedsDiffBudget(data.oldText) || exceedsDiffBudget(data.newText)), [data?.oldText, data?.newText, data?.binary, data?.truncated]);
  const unavailable = data?.binary || data?.truncated || oversized;
  const language = useMemo(() => languageOf(data?.path ?? ""), [data?.path]);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !data) return;
    if (unavailable) {
      editor.setModel(null);
      return;
    }
    const originalModel = monaco.editor.createModel(data.oldText, language);
    const modifiedModel = monaco.editor.createModel(data.newText, language);
    editor.setModel({ original: originalModel, modified: modifiedModel });
    return () => {
      if (editorRef.current === editor && editor.getModel()?.original === originalModel) editor.setModel(null);
      originalModel.dispose();
      modifiedModel.dispose();
    };
  }, [data?.path, data?.scope, data?.oldText, data?.newText, unavailable, language]);

  // 已有批注的行高亮 + 行首标记。
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !data || unavailable) return;
    const collections: monaco.editor.IEditorDecorationsCollection[] = [];
    for (const [side, codeEditor] of [["old", editor.getOriginalEditor()], ["new", editor.getModifiedEditor()]] as const) {
      const sideNotes = notes.filter((note) => note.file === data.path && note.side === side);
      const decorations = sideNotes.map((note) => ({
        range: new monaco.Range(note.line, 1, note.line, 1),
        options: {
          isWholeLine: true,
          className: "change-review-line",
          glyphMarginClassName: "change-review-glyph",
          glyphMarginHoverMessage: { value: note.text }
        }
      }));
      collections.push(codeEditor.createDecorationsCollection(decorations));
    }
    return () => collections.forEach((collection) => collection.clear());
  }, [notes, data?.path, data?.scope, data?.oldText, data?.newText, unavailable]);

  const copyPath = async () => {
    if (!data) return;
    try {
      await navigator.clipboard.writeText(data.path);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      /* 剪贴板权限不可用时不阻塞审阅 */
    }
  };

  const beginSelectionNote = () => {
    const editor = editorRef.current;
    const modified = editor?.getModifiedEditor();
    const original = editor?.getOriginalEditor();
    const pick = (codeEditor: monaco.editor.IStandaloneCodeEditor | undefined) => {
      const selection = codeEditor?.getSelection();
      const position = codeEditor?.getPosition();
      if (selection) {
        return {
          startLine: Math.min(selection.startLineNumber, selection.endLineNumber),
          endLine: Math.max(selection.startLineNumber, selection.endLineNumber)
        };
      }
      if (position) return { startLine: position.lineNumber, endLine: position.lineNumber };
      return null;
    };
    // 默认批注新侧；用户最近聚焦旧侧时 old 也会有光标，但优先有选区的一侧。
    const modifiedRange = pick(modified);
    const originalRange = pick(original);
    const oldHasSelection = originalRange && original?.getSelection()?.isEmpty() === false;
    const newHasSelection = modifiedRange && modified?.getSelection()?.isEmpty() === false;
    const side = oldHasSelection && !newHasSelection ? "old" : "new";
    const selection = side === "old" ? originalRange : modifiedRange ?? modifiedSelection.current ?? originalRange;
    if (!selection) return;
    setDraft({ side, ...selection });
    setComment("");
  };

  const submitNote = () => {
    if (!data || !draft || !comment.trim()) return;
    const line = draft.endLine;
    const key = `${data.path}:${draft.side}:${draft.startLine}-${line}`;
    const code = lineAt(data, draft.side, line);
    onAddNote({
      key,
      file: data.path,
      line: draft.startLine === draft.endLine ? draft.startLine : draft.endLine,
      side: draft.side,
      code: draft.startLine === draft.endLine ? code : `${draft.startLine}-${draft.endLine} 行选区`,
      text: comment.trim()
    });
    setDraft(null);
    setComment("");
  };

  const status = data ? statusOf(data) : "M";
  const fileNotes = data ? notes.filter((note) => note.file === data.path) : [];


  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-surface">
      <div className="flex h-11 shrink-0 items-center gap-1.5 border-b border-line px-3">
        <button
          type="button"
          className="oc-button oc-button--icon oc-button--compact h-[26px] w-[26px]"
          title="上一个文件"
          disabled={!props.hasPrevious || !props.onPreviousFile}
          onClick={props.onPreviousFile}
        >
          <ArrowLeft size={14} />
        </button>
        <button
          type="button"
          className="oc-button oc-button--icon oc-button--compact h-[26px] w-[26px]"
          title="下一个文件"
          disabled={!props.hasNext || !props.onNextFile}
          onClick={props.onNextFile}
        >
          <ArrowRight size={14} />
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <span className={`shrink-0 rounded px-1.5 py-0.5 font-code text-[10px] ${status === "D" ? "bg-red-bg text-red" : status === "A" || status === "?" ? "bg-green-bg text-green" : "bg-amber-bg text-amber"}`}>
              {STATUS_LABEL[status] ?? status}
            </span>
            {data?.path && <FileTypeIcon name={data.path} />}
            <span className={`truncate font-code text-[12px] ${data ? GIT_TEXT_CLASS[gitTone(status)] : "text-fg"}`} title={data?.path}>
              {data?.oldPath ? <span className="text-fg-faint">{data.oldPath} → </span> : null}
              {data?.path ?? "选择一个文件"}
            </span>
            {data && (
              <span className="flex shrink-0 items-center gap-1.5 font-code text-[11px]">
                <ChangeCounts additions={data.additions} deletions={data.deletions} />
              </span>
            )}
          </div>
        </div>
        {data && (
          <>
            <button type="button" className="oc-button oc-button--icon oc-button--compact h-[26px] w-[26px]" title="复制相对路径" onClick={() => void copyPath()}>
              {copied ? <Check size={14} className="text-green" /> : <Copy size={14} />}
            </button>
            {props.onOpenFile && (
              <button type="button" className="oc-button oc-button--icon oc-button--compact h-[26px] w-[26px]" title="在编辑器中打开完整文件" onClick={() => props.onOpenFile?.(data.path)}>
                <ExternalLink size={14} />
              </button>
            )}
            <button
              type="button"
              className="oc-button oc-button--icon oc-button--compact h-[26px] w-[26px]"
              title="为当前选中的行添加批注（也可点击左侧行号）"
              onClick={beginSelectionNote}
              disabled={props.disabled || unavailable}
            >
              <MessageSquarePlus size={14} />
            </button>
          </>
        )}
        {data && props.onToggleReviewed && (
          <button
            type="button"
            className="oc-button oc-button--icon oc-button--compact h-[26px] w-[26px]"
            aria-pressed={Boolean(props.reviewed)}
            aria-label="标为已审查"
            title={props.reviewed ? "已审查（点击撤销）" : "标为已审查"}
            onClick={props.onToggleReviewed}
          >
            <ShieldCheck size={14} aria-hidden="true" />
          </button>
        )}
        {onToggleLayout && (
          <button type="button" className="oc-button oc-button--icon oc-button--compact h-[26px] w-[26px]" title={sideBySide ? "切换为单栏视图" : "切换为双栏对比"} onClick={onToggleLayout}>
            {sideBySide ? <Rows2 size={14} /> : <Columns2 size={14} />}
          </button>
        )}
      </div>

      {fileNotes.length > 0 && (
        <div className="flex max-h-[92px] shrink-0 flex-col gap-1 overflow-y-auto bg-subtle/60 px-3 py-1.5">
          {fileNotes.map((note) => (
            <div key={note.key} className="group flex items-start gap-2 text-[11.5px]">
              <span className="shrink-0 rounded bg-amber-bg px-1.5 py-0.5 font-code text-[10px] text-amber">
                {note.side === "old" ? "旧" : "新"}:{note.line}
              </span>
              <span className="min-w-0 flex-1 break-words text-fg-muted">{note.text}</span>
              <button type="button" className="oc-button oc-button--icon oc-button--compact h-6 min-h-6 w-6 opacity-0 hover:text-red group-hover:opacity-100 group-focus-within:opacity-100" title="删除批注" onClick={() => onRemoveNote(note.key)}>
                <Trash2 size={12} />
              </button>
            </div>
          ))}
        </div>
      )}

      <div className="relative min-h-0 flex-1">
        {/* 始终挂载：首屏 data 尚未返回时也要让 Monaco 创建实例，否则 host 出现后不会重建 */}
        <div ref={hostRef} style={{ zoom: hostZoom }} className={data && !unavailable ? "absolute inset-0" : "hidden"} />
        {loading && (
          <div className="absolute top-2 right-3 z-10 flex items-center gap-1.5 oc-popover px-2.5 py-1 text-[11px] text-fg-muted">
            <Loader2 size={12} className="animate-spin" /> 正在读取差异…
          </div>
        )}
        {!data && !loading && !error && (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-xs text-fg-faint">
            <FileWarning size={28} strokeWidth={1.4} />
            {props.emptyText ?? "从文件树中选择一个变更文件查看差异。"}
          </div>
        )}
        {error && (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-xs text-red">
            {error}
            {props.onRetry && <button type="button" className="oc-button oc-button--subtle oc-button--compact px-2.5" onClick={props.onRetry}>重试</button>}
          </div>
        )}
        {data?.binary && (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-xs text-fg-muted">
            <FileWarning size={28} strokeWidth={1.4} /> 二进制文件不支持文本 Diff
          </div>
        )}
        {(data?.truncated || oversized) && !data?.binary && (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-8 text-center text-xs text-fg-muted">
            <FileWarning size={28} strokeWidth={1.4} />
            {oversized ? "文件行数或行长超出对比上限，已跳过完整预览。" : "文件超过 1 MiB，为保证流畅已跳过完整内容预览。"}
            <span className="text-fg-faint">可在编辑器中打开，或使用 Git 命令行查看。</span>
          </div>
        )}
      </div>

      {draft && data && (
        <div className="shrink-0 border-t border-amber-border bg-amber-bg/40 px-3 py-2">
          <div className="mb-1.5 flex items-center gap-2 text-[11px] text-amber">
            <MessageSquarePlus size={12} />
            <span className="font-code">
              {data.path}:{draft.startLine === draft.endLine ? draft.startLine : `${draft.startLine}-${draft.endLine}`}
              （{draft.side === "old" ? "旧版本" : "新版本"}）
            </span>
            <div className="flex-1" />
            <button type="button" className="rounded p-0.5 hover:bg-hover" onClick={() => setDraft(null)} title="取消批注"><X size={13} /></button>
          </div>
          <div className="flex items-center gap-2">
            <input
              autoFocus
              className="oc-field min-w-0 flex-1 px-2.5 py-1.5 text-xs"
              value={comment}
              onChange={(event) => setComment(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  submitNote();
                } else if (event.key === "Escape") setDraft(null);
              }}
              placeholder="写下修改意见，回车添加；提交审阅时会按 文件:行号 回灌给 Agent"
            />
            <button
              type="button"
              className="oc-button oc-button--primary shrink-0 px-3 text-xs"
              disabled={!comment.trim()}
              onClick={submitNote}
            >
              添加批注
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
