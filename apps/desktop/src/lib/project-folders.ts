import { belongsToRoot } from "./editor-refresh";

export function uniqueFolders(paths: readonly string[]) {
  return [...new Set(paths.map(p => p.trim()).filter(Boolean))];
}

/** The old preference was a bare array paired with the last saved primary. */
export function savedFolders(raw: string | null, lastPrimary: string) {
  try {
    const value = JSON.parse(raw ?? "null");
    const primary = Array.isArray(value) ? lastPrimary : value?.primary;
    const extra = Array.isArray(value) ? value : value?.extra;
    if (typeof primary === "string" && primary && Array.isArray(extra)) {
      return { primary, extra: uniqueFolders(extra.filter(p => typeof p === "string")).filter(p => p !== primary) };
    }
  } catch { /* Ignore a corrupt preference. */ }
  return { primary: "", extra: [] as string[] };
}

/** A tab keeps its own project even when the tree is showing another folder. */
export function fileRoot(path: string, roots: readonly string[]) {
  let match = "";
  for (const root of roots) {
    if (root.length > match.length && belongsToRoot(path, root)) match = root;
  }
  return match;
}

/** Use only as many parent segments as needed to distinguish duplicate names. */
export function pathLabels(paths: readonly string[]) {
  const parts = paths.map(p => p.replace(/[\\/]+$/, "").split(/[\\/]/));
  return paths.map((path, index) => {
    const segments = parts[index];
    for (let n = 1; n < segments.length; n++) {
      const label = segments.slice(-n).join("/");
      if (label && !parts.some((other, i) => i !== index && other.slice(-n).join("/") === label)) return label;
    }
    return path;
  });
}
