import type { BotFileKind } from "@myagent/protocol-sdk";

export const BOT_FILES = ["SOUL.md", "MEMORY.md"] as const;
export type FileEdits = Partial<Record<BotFileKind, string>>;

// A late save acknowledgement must not clear a newer edit. An empty string
// deliberately clears the file, while undefined returns to the live view.
export function updateBotFileDraft(
  edits: FileEdits = {}, file: BotFileKind, value: string | undefined, previous: string | undefined
): FileEdits {
  if (value === undefined && edits[file] !== previous) return edits;
  return { ...edits, [file]: value };
}
