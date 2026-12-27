import { useEffect, useState } from "react";
import type { TaskModelChoice, TaskModelOption } from "@myagent/protocol-sdk";

// Task pickers store physical route IDs, plain chat pickers store logical IDs.
// An empty string is an explicit Auto choice. Absence means inherit.
type Choices = ReadonlyMap<string, string>;

export function projectModelKey(path: string) {
  return "project:" + path.trim().replace(/(.+?)[\\/]+$/, "$1");
}

/** Only validate inherited defaults when the directory is available. An existing
 * conversation or a Bot may have an explicit, locked model selection. */
export function availableDefault(scope: "task" | "chat", saved: string, directory?: readonly TaskModelOption[] | null) {
  if (!saved || !directory) return saved;
  const found = directory.some(entry => entry.available && !entry.id.startsWith("pending:") &&
    (scope === "task" ? entry.id : entry.logicalModelId ?? entry.id) === saved);
  return found ? saved : "";
}

export function taskPickerChoice(choices: Choices, project: string, taskId: string | null, saved?: TaskModelChoice) {
  if (!taskId) return { modelId: choices.get(projectModelKey(project)) ?? "", changed: false };
  const draft = choices.get("task:" + taskId);
  return {
    modelId: draft ?? (saved?.mode === "manual" ? saved.modelId : ""),
    changed: draft !== undefined
  };
}

/** Display an inherited Bot route without sending it as an explicit override
 * on the next turn. Explicit Auto (empty string) takes precedence too. */
export function taskPickerDisplay(id: string, changed: boolean, pin?: string, models?: readonly TaskModelOption[] | null) {
  if (changed || id || !pin) return id;
  const exact = models?.find(model => model.id === pin);
  if (exact) return exact.id;
  const matching = models?.filter(model => model.logicalModelId === pin);
  return matching?.find(m => m.available)?.id ?? matching?.[0]?.id ?? pin;
}

export function readModelChoices(key: string): Choices {
  try {
    const entries: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (Array.isArray(entries)) return new Map(entries.filter(entry =>
      Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "string"));
  } catch { /* Storage may be unavailable in a restricted WebView. */ }
  return new Map();
}

export function withChoice(choices: Choices, key: string, id: string | null): Choices {
  const next = new Map(choices);
  next.delete(key);
  if (id !== null) next.set(key, id);
  return next;
}

/** Workspace is keyed by the authenticated owner and outlives page switches. */
export function useModelPreferences(owner: string | undefined, kind: "task" | "chat") {
  const key = owner && `myagent.desktop.modelChoices.v1.${kind}.${owner}`;
  const [choices, setChoices] = useState<Choices>(() => key ? readModelChoices(key) : new Map());
  useEffect(() => {
    if (!key) return;
    try { localStorage.setItem(key, JSON.stringify([...choices].slice(-256))); }
    catch { /* Keep the in-memory choices when storage is full. */ }
  }, [key, choices]);
  return [choices, setChoices] as const;
}
