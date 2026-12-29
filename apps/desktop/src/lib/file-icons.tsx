import type { GitTone } from "./git-status";
export { gitTone, gitStatusLabel, type GitTone } from "./git-status";
import {
  Braces, Brackets, CodeXml, Cog, Database, FileArchive, FileCode2, FileImage, FileLock2, FileText,
  Film, Folder, FolderOpen, GitBranch, Hash, Music, Palette, Settings2, SquareTerminal, Table2, Text, type LucideIcon
} from "lucide-react";

/** Icons use their language palette independently of the theme's action/link color. */
const symbols = {
  folder: [Folder, "folder"], open: [FolderOpen, "folder"],
  json: [Braces, "gold"], markup: [CodeXml, "orange"], css: [Hash, "purple"], scss: [Hash, "pink"],
  config: [Settings2, "steel"], git: [GitBranch, "orange"], lock: [FileLock2, "gold"],
  image: [FileImage, "purple"], svg: [Palette, "pink"], archive: [FileArchive, "gold"],
  sql: [Database, "blue"], table: [Table2, "green"], terminal: [SquareTerminal, "green"],
  rust: [Cog, "orange"], ruby: [FileCode2, "red"], kotlin: [FileCode2, "purple"],
  swift: [FileCode2, "orange"], java: [FileCode2, "orange"], go: [FileCode2, "cyan"],
  c: [FileCode2, "blue"], svelte: [Brackets, "orange"], php: [FileCode2, "purple"],
  pdf: [FileText, "red"], audio: [Music, "pink"], video: [Film, "purple"], text: [Text, "steel"],
  file: [FileText, "default"]
} as const satisfies Record<string, [LucideIcon, string]>;

type FileKind = keyof typeof symbols | "react" | "typescript" | "javascript" | "vue" | "python" | "test" | "markdown";
const byExtension: Record<string, FileKind> = {
  tsx: "react", jsx: "react", ts: "typescript", mts: "typescript", cts: "typescript", js: "javascript",
  mjs: "javascript", cjs: "javascript", vue: "vue", svelte: "svelte", py: "python", pyw: "python", pyi: "python",
  html: "markup", htm: "markup", xml: "markup", astro: "markup", css: "css", scss: "scss", sass: "scss", less: "css",
  json: "json", jsonc: "json", json5: "json", yaml: "config", yml: "config", toml: "config", ini: "config",
  md: "markdown", mdx: "markdown", markdown: "markdown", txt: "text", rst: "text", lock: "lock", sum: "lock",
  jpg: "image", jpeg: "image", png: "image", webp: "image", gif: "image", ico: "image", icns: "image",
  avif: "image", svg: "svg", mp3: "audio", wav: "audio", mov: "video", mp4: "video",
  csv: "table", xls: "table", xlsx: "table", pdf: "pdf", zip: "archive", gz: "archive", tar: "archive",
  db: "sql", sql: "sql", sqlite: "sql", sqlite3: "sql", sh: "terminal", bash: "terminal", zsh: "terminal", ps1: "terminal",
  rs: "rust", rb: "ruby", go: "go", php: "php", kt: "kotlin", swift: "swift", java: "java",
  c: "c", cc: "c", cpp: "c", h: "c", hpp: "c", cs: "c"
};

export function fileKind(path: string): FileKind {
  const name = path.split(/[\\/]/).pop()?.toLowerCase() ?? "";
  if (/^(dockerfile|makefile|procfile|\.env|\.dockerignore|\.editorconfig)(\.|$)/.test(name)) return "config";
  if (/^\.git(ignore|attributes|modules)$/.test(name)) return "git";
  if (/^(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/.test(name)) return "lock";
  if (/\.(test|spec|e2e)\.([mc]?[jt]sx?|vue|svelte)$|^test_.*\.py$|_test\.(py|go)$/.test(name)) return "test";
  const ext = name.slice(name.lastIndexOf(".") + 1);
  return name.includes(".") && Object.hasOwn(byExtension, ext) ? byExtension[ext] : "file";
}

const languageMarks = {
  react: <g fill="none" stroke="currentColor" strokeWidth="1.8">
    <circle cx="12" cy="12" r="2" fill="currentColor" stroke="none" />
    {[0, 60, 120].map(angle => <ellipse key={angle} cx="12" cy="12" rx="11" ry="4.3" transform={"rotate(" + angle + " 12 12)"} />)}
  </g>,
  test: <g strokeLinejoin="round" strokeLinecap="round" fill="none" stroke="currentColor" strokeWidth="2.2">
    <path d="M8 2h8m-6 1v5.5L3.5 19A2 2 0 0 0 5.2 22h13.6a2 2 0 0 0 1.7-3L14 8.5V3" />
    <path d="m9 16 2 2 4-4" />
  </g>,
  vue: <><path fill="#37AF83" d="M0 2h5l7 12L19 2h5L12 23Z" /><path fill="#425B78" d="M5 2h4.5L12 6.5 14.5 2H19l-7 12Z" /></>,
  python: <><path fill="currentColor" d="M6 3Q12-1 18 3v5q0 3-3 3H8q-4 0-4 5v2Q-1 15 1.5 8H12V7H6Z" />
    <path fill="#F0BB32" d="M18 21q-6 4-12 0v-5q0-3 3-3h7q4 0 4-5V6q5 3 2.5 10H12v1h6Z" />
    <circle fill="#fff" cx="9" cy="4.4" r="1.2" /><circle fill="#fff" cx="15" cy="19.6" r="1.2" /></>,
  markdown: <g fill="currentColor"><path d="M1 5h4l3 5 3-5h4v14h-3v-9l-4 6-4-6v9H1Zm17 0h3v8h3l-4.5 6-4.5-6h3Z" /></g>,
  typescript: <><rect x="1" y="1" width="22" height="22" rx="3" fill="#3178C6" />
    <path d="M4 10h8M8 10v10m12-9q-1.5-2-4-1c-3.2 2 .6 4 2 4.5 4 1.3 2.4 6-1.7 5.3-1-.2-1.8-.8-2.3-1.5" fill="none" stroke="white" strokeWidth="2.2" /></>,
  javascript: <><rect x="1" y="1" width="22" height="22" rx="3" fill="#F2CD43" />
    <path d="M10 9v8c0 4-5 3.7-6 .7M20 11q-1.5-2-4-1c-3.2 2 .6 4 2 4.5 4 1.3 2.4 6-1.7 5.3-1-.2-1.8-.8-2.3-1.5" fill="none" stroke="#292615" strokeWidth="2.2" /></>
};

export function FileTypeIcon({ name, isDir, open, size = 16 }: { name: string; isDir?: boolean; open?: boolean; size?: number }) {
  const kind = isDir ? (open ? "open" : "folder") : fileKind(name);
  const props = { className: "oc-file-icon", "aria-hidden": true, "data-file-kind": kind };
  if (kind in languageMarks) {
    return <svg {...props} viewBox="0 0 24 24" width={size} height={size} data-color={kind}>
      {languageMarks[kind as keyof typeof languageMarks]}
    </svg>;
  }
  const [Icon, color] = symbols[kind as keyof typeof symbols];
  return <Icon {...props} size={size} data-color={color} strokeWidth={1.9} />;
}

export function ChangeCounts({ additions, deletions, aligned = false }: {
  additions: number; deletions: number; aligned?: boolean;
}) {
  return <span className="oc-change-counts" data-aligned={aligned || undefined}>
    <span data-diff="add">+{additions}</span>
    <span data-diff="del">−{deletions}</span>
  </span>;
}

export const GIT_TEXT_CLASS: Record<GitTone, string> = {
  added: "oc-git-added",
  untracked: "oc-git-added",
  modified: "oc-git-modified",
  deleted: "oc-git-deleted",
  renamed: "oc-git-renamed",
  conflict: "oc-git-conflict"
};
