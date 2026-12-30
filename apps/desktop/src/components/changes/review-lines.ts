import type { GitFileDiffResult } from "@myagent/protocol-sdk";
import { exceedsDiffBudget, parseUnifiedDiff, type ParsedDiffLine } from "../../lib/unified-diff";

export type Line = ParsedDiffLine & { gap?: { start: number; count: number } };
export interface Match { path: string; row: number; offset: number }

function normalize(line: string) { return line.replace(/\s+/gu, ""); }
function collapseWhitespace(lines: ParsedDiffLine[]) {
  const result: ParsedDiffLine[] = [];
  for (let i = 0; i < lines.length;) {
    if (lines[i].kind !== "del") { result.push(lines[i++]); continue; }
    const start = i;
    while (lines[i]?.kind === "del") i++;
    const mid = i;
    while (lines[i]?.kind === "add") i++;
    if (mid - start === i - mid && lines.slice(start, mid).every((l, j) => normalize(l.text) === normalize(lines[mid + j].text))) {
      for (let j = mid; j < i; j++) result.push({ ...lines[j], kind: "ctx", oldLine: lines[start + j - mid].oldLine });
    } else {
      for (let j = start; j < i; j++) result.push(lines[j]);
    }
  }
  return result;
}

export function reviewLines(file: GitFileDiffResult, ignoreWhitespace: boolean): Line[] {
  if (file.binary || file.truncated || exceedsDiffBudget(file.patch)) return [];
  const original = parseUnifiedDiff(file.patch)[0]?.lines ?? [];
  const lines = ignoreWhitespace ? collapseWhitespace(original) : original;
  const result: Line[] = [];
  let next = 1;
  function gap(end: number) {
    if (end > next) result.push({ kind: "meta", text: "", oldLine: null, newLine: null, gap: { start: next, count: end - next } });
  }
  for (const line of lines) {
    const header = line.kind === "meta" && /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line.text);
    if (header) {
      const start = Number(header[1]) + Number(header[2] === "0");
      gap(start);
      next = start;
    } else {
      result.push(line);
      if (line.newLine !== null) next = line.newLine + 1;
    }
  }
  if (result.length) gap(file.newLineCount + 1);
  return result;
}

export function findMatches(path: string, lines: Line[], query: string, limit = 1000) {
  const results: Match[] = [];
  if (!query) return results;
  const q = query.toLowerCase();
  for (let row = 0; row < lines.length && results.length < limit; row++) {
    if (lines[row].kind === "meta") continue;
    const text = lines[row].text.toLowerCase();
    for (let offset = text.indexOf(q); offset !== -1 && results.length < limit; offset = text.indexOf(q, offset + q.length)) {
      results.push({ path, row, offset });
    }
  }
  return results;
}
