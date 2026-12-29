import type { CoreTool } from "ai";

// Host metadata survives the catalog's object-spread adapters. It is never
// part of JSON Schema, a provider response or a plugin's self-declared flags.
const parallel = Symbol("ocira.sandbox.parallel");
const MAX_OUTSTANDING = 16;
type BoundTool = CoreTool & { [parallel]?: (args: unknown) => boolean };

export function independentTool(tool: CoreTool, eligible: (args: unknown) => boolean): BoundTool {
  return { ...tool, [parallel]: eligible };
}

export interface ToolInvocation {
  id: string;
  name: string;
  args: unknown;
  tool?: CoreTool;
}

/** A non-parallel call is a barrier in both directions. Invoke only the
 * current catalog, never look up new tools mid-response. Each started call
 * settles before the next barrier or model turn, even on cancellation. */
export async function executeToolBatch<T>(
  calls: readonly ToolInvocation[],
  execute: (call: ToolInvocation) => Promise<T>,
  signal?: AbortSignal
): Promise<T[]> {
  const ordered: T[] = [];
  const canShare = (call: ToolInvocation) =>
    (call.tool as BoundTool | undefined)?.[parallel]?.(call.args) === true;
  let cursor = 0;
  while (cursor < calls.length) {
    signal?.throwIfAborted();
    const first = cursor;
    if (cursor + 1 === calls.length || !canShare(calls[cursor])) {
      ordered.push(await execute(calls[cursor++]));
      continue;
    }
    // Refill a bounded window as soon as any read returns. Claim each index
    // synchronously and recheck eligibility at dispatch, up to the next barrier.
    let stopped = false;
    async function consumeReads() {
      try {
        while (!stopped && cursor < calls.length) {
          signal?.throwIfAborted();
          if (cursor !== first && !canShare(calls[cursor])) {
            stopped = true;
            return;
          }
          const index = cursor++;
          ordered[index] = await execute(calls[index]);
        }
      } catch (error) {
        stopped = true;
        throw error;
      }
    }
    const workers: Promise<void>[] = [];
    while (!stopped && cursor < calls.length && workers.length < MAX_OUTSTANDING) workers.push(consumeReads());
    const settled = await Promise.allSettled(workers);
    for (const result of settled) if (result.status === "rejected") throw result.reason;
  }
  signal?.throwIfAborted();
  return ordered;
}
