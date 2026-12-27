import type { BotFileKind, BotFileView } from "@myagent/protocol-sdk";

const botFileKinds = ["SOUL.md", "MEMORY.md"] as const;
export type BotFileDrafts = Partial<Record<BotFileKind, { saved: string; text: string }>>;
export type BotFileChange = { type: "load" | "edit" | "saved"; content: string };

export function changedBotFiles(files: BotFileDrafts) {
  return botFileKinds.filter(file => files[file]?.text !== files[file]?.saved);
}

// Reopening a tab may finish a read after an edit. Never replace a draft
// with the previous disk version or clear edits made during a save.
export function updateBotFileDraft(files: BotFileDrafts, file: BotFileKind, change: BotFileChange): BotFileDrafts {
  const current = files[file];
  if (change.type === "edit") {
    return current ? { ...files, [file]: { ...current, text: change.content } } : files;
  }
  if (change.type === "load" && current && current.text !== current.saved) return files;
  const text = change.type === "saved" && current ? current.text : change.content;
  return { ...files, [file]: { saved: change.content, text } };
}

export async function persistBotFile(
  save: (botId: string, file: BotFileKind, content: string) => Promise<BotFileView>,
  botId: string, file: BotFileKind, content: string, mismatch: string
) {
  const result = await save(botId, file, content);
  if (result.botId !== botId || result.file !== file || result.content !== content) throw new Error(mismatch);
  return result;
}

// The identity blurb and SOUL are independent. Preview the saved file here,
// without copying the role into public metadata or exposing private memory.
export function savedRolePreview(soul?: string) {
  if (soul === undefined) return;
  const lines = soul.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const summary = lines.find(line => !line.startsWith("#")) ?? lines.find(line => !/^#+\s*SOUL(?:\s|$)/i.test(line));
  return summary?.replace(/^#+\s*/, "").slice(0, 140) ?? "";
}
