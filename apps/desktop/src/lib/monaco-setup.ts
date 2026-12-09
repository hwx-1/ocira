/**
 * Monaco 本地打包与主题桥接。
 *
 * Tauri 外壳离线运行，不能用 CDN 版 Monaco：四个语言 worker 全部经 Vite `?worker` 打进产物，
 * 主题跟随 <html data-theme>，与外壳深浅色保持一致（避免白底编辑器嵌在深色壳里）。
 */
import * as monaco from "monaco-editor";
import EditorWorker from "monaco-editor/esm/vs/editor/editor.worker?worker";
import JsonWorker from "monaco-editor/esm/vs/language/json/json.worker?worker";
import CssWorker from "monaco-editor/esm/vs/language/css/css.worker?worker";
import HtmlWorker from "monaco-editor/esm/vs/language/html/html.worker?worker";
import TsWorker from "monaco-editor/esm/vs/language/typescript/ts.worker?worker";

export type EditorTheme = "myagent-light" | "myagent-dark";

interface MonacoEnvironment {
  getWorker(moduleId: string, label: string): Worker;
}

(self as unknown as { MonacoEnvironment: MonacoEnvironment }).MonacoEnvironment = {
  getWorker(_moduleId, label) {
    switch (label) {
      case "json":
        return new JsonWorker();
      case "css":
      case "scss":
      case "less":
        return new CssWorker();
      case "html":
      case "handlebars":
      case "razor":
        return new HtmlWorker();
      case "typescript":
      case "javascript":
        return new TsWorker();
      default:
        return new EditorWorker();
    }
  }
};

monaco.editor.defineTheme("myagent-light", {
  base: "vs",
  inherit: true,
  rules: [],
  colors: {
    "editor.background": "#ffffff",
    "editor.foreground": "#0d0d0d",
    "editor.lineHighlightBackground": "#f7f7f7",
    "editorLineNumber.foreground": "#b3b3b3",
    "editorLineNumber.activeForeground": "#5d5d5d",
    "editorIndentGuide.background1": "#f0f0f0",
    "editorIndentGuide.activeBackground1": "#dcdcdc",
    "editorWidget.background": "#ffffff",
    "editorWidget.border": "#e3e3e3",
    "editorSuggestWidget.background": "#ffffff",
    "editorHoverWidget.background": "#ffffff",
    "editor.selectionBackground": "#dbe9ff",
    "editor.inactiveSelectionBackground": "#eef3fb"
  }
});

monaco.editor.defineTheme("myagent-dark", {
  base: "vs-dark",
  inherit: true,
  rules: [],
  colors: {
    "editor.background": "#212121",
    "editor.foreground": "#ececec",
    "editor.lineHighlightBackground": "#282828",
    "editorLineNumber.foreground": "#6e6e6e",
    "editorLineNumber.activeForeground": "#c8c8c8",
    "editorIndentGuide.background1": "#2f2f2f",
    "editorIndentGuide.activeBackground1": "#4a4a4a",
    "editorWidget.background": "#262626",
    "editorWidget.border": "#3a3a3a",
    "editorSuggestWidget.background": "#262626",
    "editorHoverWidget.background": "#262626",
    "editor.selectionBackground": "#264f78",
    "editor.inactiveSelectionBackground": "#20344a"
  }
});

/** 缓存扩展名 → monaco language id（内建语言元数据在 editor.main 引入时已注册） */
let languageMap: Map<string, string> | null = null;

function buildLanguageMap(): Map<string, string> {
  const map = new Map<string, string>();
  for (const lang of monaco.languages.getLanguages()) {
    for (const ext of lang.extensions ?? []) map.set(ext.toLowerCase(), lang.id);
    for (const name of lang.filenames ?? []) map.set(name.toLowerCase(), lang.id);
  }
  return map;
}

/** 按文件名推断 Monaco 语言；未知扩展名退回纯文本 */
export function languageOf(path: string): string {
  languageMap ??= buildLanguageMap();
  const base = path.split(/[\\/]/).pop()?.toLowerCase() ?? "";
  const byName = languageMap.get(base);
  if (byName) return byName;
  const dot = base.lastIndexOf(".");
  if (dot >= 0) return languageMap.get(base.slice(dot)) ?? "plaintext";
  return "plaintext";
}

/** 语言 id → 状态栏展示名 */
export function languageLabel(language: string): string {
  switch (language) {
    case "typescript":
      return "TypeScript";
    case "javascript":
      return "JavaScript";
    case "json":
      return "JSON";
    case "markdown":
      return "Markdown";
    case "plaintext":
      return "纯文本";
    case "shell":
      return "Shell";
    case "yaml":
      return "YAML";
    default:
      return language.charAt(0).toUpperCase() + language.slice(1);
  }
}

export function currentTheme(): EditorTheme {
  return document.documentElement.dataset.theme === "dark" ? "myagent-dark" : "myagent-light";
}

/**
 * 每个打开过的文件一个 Monaco model：切换标签不丢撤销栈与语法状态。
 * 注意：已存在的 model 不会被磁盘内容覆盖——未保存的草稿必须留到下一次显式保存。
 */
const models = new Map<string, monaco.editor.ITextModel>();
const viewStates = new Map<string, monaco.editor.ICodeEditorViewState | null>();

export function acquireModel(path: string, content: string): monaco.editor.ITextModel {
  const existing = models.get(path);
  if (existing && !existing.isDisposed()) return existing;
  const uri = monaco.Uri.file(path);
  const model = monaco.editor.getModel(uri) ?? monaco.editor.createModel(content, languageOf(path), uri);
  models.set(path, model);
  return model;
}

export function releaseModel(path: string) {
  const model = models.get(path);
  if (model && !model.isDisposed()) model.dispose();
  models.delete(path);
  viewStates.delete(path);
}

/** 重命名：把旧 model 连同撤销栈一起搬到新路径（保留编辑历史） */
export function moveModel(from: string, to: string) {
  const model = models.get(from);
  if (!model) return;
  models.delete(from);
  releaseModel(to);
  models.set(to, model);
  const state = viewStates.get(from);
  if (state !== undefined) {
    viewStates.delete(from);
    viewStates.set(to, state);
  }
}

export function stashViewState(path: string, state: monaco.editor.ICodeEditorViewState | null) {
  viewStates.set(path, state);
}

export function takeViewState(path: string): monaco.editor.ICodeEditorViewState | null | undefined {
  return viewStates.get(path);
}

export { monaco };
