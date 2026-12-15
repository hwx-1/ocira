import { useRef, useState } from "react";
import { SPEED_PRESETS, type EngineSettings, type ModelPoolSnapshot } from "@myagent/protocol-sdk";

/** Single-flight writes: each settings RPC replaces the full daemon snapshot. */
export function useRuntimeSettingsWrite(available: boolean) {
  const active = useRef(false);
  const [state, setState] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });
  const run = async (write: () => Promise<unknown>): Promise<boolean> => {
    if (!available || active.current) return false;
    active.current = true;
    setState({ busy: true, error: null });
    try {
      await write();
      setState({ busy: false, error: null });
      return true;
    } catch (error) {
      setState({ busy: false, error: error instanceof Error ? error.message : String(error) });
      return false;
    } finally {
      active.current = false;
    }
  };
  return { ...state, blocked: !available || state.busy, run };
}

export function executionPreset({ speed, maxConcurrentTasks, maxNodesPerTask }: EngineSettings["execution"]) {
  const preset = SPEED_PRESETS[speed];
  return preset.maxConcurrentTasks === maxConcurrentTasks && preset.maxNodesPerTask === maxNodesPerTask ? speed : undefined;
}

export interface VisibilityRow { id: string; name: string; legacyIds: string[]; missing?: true }

/** The daemon excludes hidden routes from taskModels; logicalModels and
 * endpoints remain usable for reconstructing them. Keep orphans recoverable too. */
export function visibilityRows(snap: ModelPoolSnapshot, hiddenIds: string[]): VisibilityRow[] {
  const rows = new Map<string, VisibilityRow>();
  function include(id: string, name: string) {
    if (!rows.has(id)) rows.set(id, { id, name, legacyIds: [`pending:${id}`] });
    return rows.get(id)!;
  }
  for (const model of snap.logicalModels) include(model.id, model.displayName);
  for (const model of snap.taskModels ?? []) {
    const row = include(model.logicalModelId ?? model.id, model.displayName);
    if (model.id !== row.id && !row.legacyIds.includes(model.id)) row.legacyIds.push(model.id);
  }
  for (const ep of snap.endpoints) {
    const row = include(ep.logicalModelId, ep.actualModelName);
    if (ep.endpointId !== row.id && !row.legacyIds.includes(ep.endpointId)) row.legacyIds.push(ep.endpointId);
  }
  const knownIds = new Set([...rows.values()].flatMap(({ id, legacyIds }) => [id, ...legacyIds]));
  for (const id of hiddenIds) if (!knownIds.has(id)) rows.set(id, { id, name: id, legacyIds: [], missing: true });
  return [...rows.values()];
}

export type VisibilityState = "visible" | "partial" | "hidden";

export function visibilityState(row: VisibilityRow, ids: string[]): VisibilityState {
  if (ids.includes(row.id)) return "hidden";
  return row.legacyIds.some((id) => ids.includes(id)) ? "partial" : "visible";
}

export function updateVisibility(row: VisibilityRow, ids: string[], visible: boolean): string[] {
  const next = ids.filter((entry) => entry !== row.id && !row.legacyIds.includes(entry));
  if (!visible) next.push(row.id);
  return next;
}
