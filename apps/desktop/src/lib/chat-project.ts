/** The current editor project selects a scope only for a new conversation. */
export function outgoingChatProject(activeSession: string | null, selected?: string): string | undefined {
  return activeSession ? undefined : selected?.trim() || undefined;
}

/** Exact registered absolute paths are normally supplied by project.list.
 * Ignore trailing separators without lowercasing case-sensitive project names. */
const comparablePath = (value: string) => value.trim().replace(/[\\/]+$/, "");

export function chatProjectMismatch(bound: string | null | undefined, requested?: string | null): boolean {
  return typeof bound === "string" && !!requested && comparablePath(bound) !== comparablePath(requested);
}
