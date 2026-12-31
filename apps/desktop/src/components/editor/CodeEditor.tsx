import React, { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import type * as MonacoTypes from "monaco-editor";
import { acquireModel, languageOf, monaco, stashViewState, takeViewState, type EditorTheme } from "../../lib/monaco-setup";
import type { EditorSelection } from "../../lib/editor-ai";
import { usePrefs } from "../../hooks/usePrefs";
import { monacoTypography } from "../../lib/prefs";

export interface CodeEditorHandle {
  /** 外部重载：全量替换但保留撤销栈 */
  setValue: (value: string) => void;
  getValue: () => string;
  /** 当前选区；无选区（或光标为空）时返回 null */
  getSelection: () => EditorSelection | null;
  focus: () => void;
  layout: () => void;
}

interface CodeEditorProps {
  path: string;
  /** 磁盘内容：仅在首次建 model 时使用，不会覆盖未保存草稿 */
  content: string;
  readOnly?: boolean;
  theme: EditorTheme;
  /** 只通知"内容变了"，不传全文：避免每敲一个键都让父组件重渲染整棵树 */
  onChange: () => void;
  /** 可选：仅在开启实时分屏预览时触发（防抖后回传当前缓冲区全文） */
  onContentChange?: (value: string) => void;
  onSave: (value: string) => void;
  onCursor: (pos: { line: number; column: number }) => void;
}

const BASE_OPTIONS: MonacoTypes.editor.IStandaloneEditorConstructionOptions = {
  automaticLayout: true,
  minimap: { enabled: true, renderCharacters: false, maxColumn: 90, showSlider: "mouseover" },
  scrollBeyondLastLine: false,
  smoothScrolling: true,
  cursorBlinking: "smooth",
  cursorSmoothCaretAnimation: "on",
  renderLineHighlight: "line",
  padding: { top: 10, bottom: 12 },
  tabSize: 2,
  insertSpaces: true,
  wordWrap: "off",
  scrollbar: { verticalScrollbarSize: 9, horizontalScrollbarSize: 9, useShadows: false },
  overviewRulerBorder: false,
  hideCursorInOverviewRuler: true,
  bracketPairColorization: { enabled: true },
  guides: { indentation: true, bracketPairs: true },
  fixedOverflowWidgets: true,
  contextmenu: true,
  quickSuggestions: { other: true, comments: false, strings: true },
  suggestOnTriggerCharacters: true
};

/** Monaco 编辑器壳：一个实例 + 每文件一个 model（切换标签保住撤销栈与光标位置） */
export const CodeEditor = forwardRef<CodeEditorHandle, CodeEditorProps>(function CodeEditor(props, ref) {
  const { path, content, readOnly = false, theme, onChange, onContentChange, onSave, onCursor } = props;
  const { prefs } = usePrefs();
  const { fontFamily, fontSize, hostZoom } = monacoTypography(prefs);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<MonacoTypes.editor.IStandaloneCodeEditor | null>(null);
  const activePathRef = useRef<string | null>(null);
  const replacing = useRef(false);
  const contentRef = useRef(content);
  const previewTimerRef = useRef<number | undefined>(undefined);
  const callbacksRef = useRef({ onChange, onContentChange, onSave, onCursor });
  contentRef.current = content;
  callbacksRef.current = { onChange, onContentChange, onSave, onCursor };

  useImperativeHandle(
    ref,
    () => ({
      setValue(value: string) {
        const editor = editorRef.current;
        const model = editor?.getModel();
        if (!editor || !model || model.getValue() === value) return;
        replacing.current = true;
        try {
          editor.executeEdits("external", [{ range: model.getFullModelRange(), text: value, forceMoveMarkers: true }]);
          editor.pushUndoStop();
        } finally {
          replacing.current = false;
        }
      },
      getValue() {
        return editorRef.current?.getValue() ?? "";
      },
      getSelection() {
        const editor = editorRef.current;
        const model = editor?.getModel();
        const range = editor?.getSelection();
        if (!editor || !model || !range || range.isEmpty()) return null;
        return {
          text: model.getValueInRange(range),
          startLine: range.startLineNumber,
          endLine: range.endLineNumber
        };
      },
      focus() {
        editorRef.current?.focus();
      },
      layout() {
        editorRef.current?.layout();
      }
    }),
    []
  );

  // 实例只建一次：后续切换文件只是换 model
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const editor = monaco.editor.create(host, { ...BASE_OPTIONS, readOnly, theme });
    editorRef.current = editor;
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      callbacksRef.current.onSave(editor.getValue());
    });
    const contentSub = editor.onDidChangeModelContent(() => {
      if (!replacing.current) {
        callbacksRef.current.onChange();
        if (callbacksRef.current.onContentChange) {
          window.clearTimeout(previewTimerRef.current);
          previewTimerRef.current = window.setTimeout(() => {
            callbacksRef.current.onContentChange?.(editor.getValue());
          }, 160);
        }
      }
    });
    const cursorSub = editor.onDidChangeCursorPosition((e) =>
      callbacksRef.current.onCursor({ line: e.position.lineNumber, column: e.position.column })
    );
    return () => {
      window.clearTimeout(previewTimerRef.current);
      contentSub.dispose();
      cursorSub.dispose();
      editor.dispose();
      editorRef.current = null;
      activePathRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 切换文件：换 model + 还原该文件上次的光标/滚动位置
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const previous = activePathRef.current;
    if (previous && previous !== path) stashViewState(previous, editor.saveViewState());
    const model = acquireModel(path, contentRef.current);
    if (editor.getModel() !== model) editor.setModel(model);
    const state = takeViewState(path);
    if (state) editor.restoreViewState(state);
    activePathRef.current = path;
  }, [path]);

  useEffect(() => {
    editorRef.current?.updateOptions({ readOnly });
  }, [readOnly]);

  useEffect(() => {
    editorRef.current?.updateOptions({ fontFamily, fontSize, lineHeight: Math.round(fontSize * 1.6) });
  }, [fontFamily, fontSize]);

  useEffect(() => {
    monaco.editor.setTheme(theme);
  }, [theme]);

  return <div ref={hostRef} className="code-editor-host" style={{ zoom: hostZoom }} data-language={languageOf(path)} />;
});
