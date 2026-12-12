import React from "react";
import {
  Braces,
  File,
  FileCode2,
  FileCog,
  FileImage,
  FileJson2,
  FileText,
  Folder,
  FolderOpen
} from "lucide-react";

/** 文件类型只影响图标与色彩；未知类型保持中性，避免整棵树过于花哨。 */
export function FileTypeIcon({ name, isDir, open, size = 13 }: { name: string; isDir?: boolean; open?: boolean; size?: number }) {
  if (isDir) return open ? <FolderOpen size={size} className="shrink-0 text-blue/80" /> : <Folder size={size} className="shrink-0 text-fg-faint" />;
  const lower = name.toLowerCase();
  let Icon = FileText;
  let tone = "text-fg-faint";
  if (/\.(tsx?|jsx?|mjs|cjs|vue|svelte)$/.test(lower)) {
    Icon = FileCode2;
    tone = lower.endsWith("x") ? "text-blue" : "text-amber";
  } else if (/\.(json|jsonc|json5|ya?ml|toml)$/.test(lower)) {
    Icon = FileJson2;
    tone = "text-amber";
  } else if (/\.(md|mdx|txt|rst)$/.test(lower)) {
    Icon = FileText;
    tone = "text-fg-muted";
  } else if (/\.(css|scss|less|html?|svg)$/.test(lower)) {
    Icon = Braces;
    tone = "text-blue";
  } else if (/\.(png|jpe?g|gif|webp|ico|icns)$/.test(lower)) {
    Icon = FileImage;
    tone = "text-green";
  } else if (/\.(rs|go|py|rb|java|kt|swift|c|cc|cpp|h|hpp|sh|zsh)$/.test(lower)) {
    Icon = FileCode2;
    tone = "text-green";
  } else if (/^(dockerfile|makefile|procfile|\.env|\.gitignore|\.dockerignore)/.test(lower)) {
    Icon = FileCog;
    tone = "text-fg-muted";
  } else if (/\.(lock|sum)$/.test(lower)) {
    Icon = File;
    tone = "text-fg-faint";
  }
  return <Icon size={size} className={`shrink-0 ${tone}`} />;
}

export type GitTone = "added" | "modified" | "deleted" | "renamed" | "conflict" | "untracked";

export function gitTone(status: string): GitTone {
  const value = status.slice(0, 2);
  if (value.includes("?") || value === "A " || value.includes("A")) return "added";
  if (value.includes("!") || value.includes("U") || value === "DD" || value === "AA") return "conflict";
  if (value.includes("D")) return "deleted";
  if (value.includes("R")) return "renamed";
  return "modified";
}

export const GIT_TEXT_CLASS: Record<GitTone, string> = {
  added: "text-green",
  untracked: "text-green",
  modified: "text-amber",
  deleted: "text-red",
  renamed: "text-blue",
  conflict: "text-red"
};

/** porcelain 两位码 → 文件树右侧短标记；未跟踪统一显示 U。 */
export function gitStatusLabel(status: string): string {
  if (status.includes("?")) return "U";
  if (status.includes("U")) return "!";
  if (status.includes("D")) return "D";
  if (status.includes("R")) return "R";
  if (status.includes("A")) return "A";
  return "M";
}
