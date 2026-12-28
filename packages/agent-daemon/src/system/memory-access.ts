import { cloudSession, currentMemoryOwner } from "./cloud-session.js";
import { engineSettings } from "./settings.js";

export type MemoryGuard = () => boolean;
export const noMemory: MemoryGuard = () => false;

/** In-process capability for a single turn. Re-enabling a gate or signing
 * back into the same account never re-authorizes work accepted before it. */
export function captureGlobalMemory(explicit = false): MemoryGuard {
  const current = () => {
    const owner = currentMemoryOwner();
    if (!owner) return;
    const state = engineSettings.memoryState?.();
    const switches = state ?? engineSettings.get().personalization;
    if (!switches?.memoryEnabled || (explicit && !switches.memoryAutoGenerate)) return;
    return { owner, session: cloudSession.status().sessionId, readEpoch: state?.readEpoch, saveEpoch: explicit ? state?.saveEpoch : undefined };
  };
  try {
    const initial = current();
    if (!initial) return noMemory;
    return guardOnceRevoked(() => {
      const live = current();
      return !!live && live.owner === initial.owner && live.session === initial.session
        && live.readEpoch === initial.readEpoch && live.saveEpoch === initial.saveEpoch;
    });
  } catch {
    return noMemory;
  }
}

/** A transient failure drops the capability as well. Optional context
 * never becomes available again midway through a retry. */
export function guardOnceRevoked(check: MemoryGuard): MemoryGuard {
  let active = true;
  return () => {
    if (!active) return false;
    try { active = check(); } catch { active = false; }
    return active;
  };
}
