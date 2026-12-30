import React, { useEffect, useState } from "react";
import { currentTheme } from "../../lib/monaco-setup";
import type { RepoChangesController } from "../../lib/useRepoChanges";
import type { ReviewNote } from "../../lib/unified-diff";
import { FileDiffViewer } from "./FileDiffViewer";
import { useFileDiff } from "./ReviewFile";
import type { DiffViewPrefs } from "./ReviewControls";

export function SplitReview({ c, notes, prefs, reviewed, disableComments, add, remove, toggle, onOpen, inline, select }: {
  c: RepoChangesController; notes: ReviewNote[]; prefs: DiffViewPrefs; reviewed: boolean;
  disableComments: boolean; add: (note: ReviewNote) => void; remove: (key: string) => void;
  toggle: () => void; onOpen?: (file: string) => void; inline: () => void; select: (path: string) => void;
}) {
  const [theme, setTheme] = useState(currentTheme);
  useEffect(() => {
    const change = () => setTheme(currentTheme());
    window.addEventListener("myagent:prefs-changed", change);
    return () => window.removeEventListener("myagent:prefs-changed", change);
  }, []);
  const { data, error, retry } = useFileDiff(c.readFile, c.selectedPath, c.active);
  const files = c.changes?.files ?? [];
  const idx = files.findIndex(f => f.path === c.selectedPath);
  return <FileDiffViewer data={data ?? null} loading={!data && !error} error={error ?? null}
    theme={theme} sideBySide ignoreWhitespace={prefs.ignoreWhitespace} wordWrap={prefs.wordWrap}
    notes={notes} onAddNote={add} onRemoveNote={remove} reviewed={reviewed} onToggleReviewed={toggle}
    onRetry={retry} onOpenFile={onOpen} onToggleLayout={inline} disabled={disableComments}
    hasPrevious={idx > 0} hasNext={idx >= 0 && idx < files.length - 1}
    onPreviousFile={() => { if (idx > 0) select(files[idx - 1].path); }}
    onNextFile={() => { if (idx >= 0 && idx < files.length - 1) select(files[idx + 1].path); }} />;
}
