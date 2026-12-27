import type { BotRow } from "../../db/sqlite.js";
import { modelPool } from "../../model-pool/gateway.js";

/** Share the platform's pending keychain restore. A slow directory must not
 * hold a turn indefinitely or silently switch a pinned model to another vendor. */
export async function prepareGroupModels(bots: BotRow[], signal?: AbortSignal) {
  signal?.throwIfAborted();
  const ids = bots.map(b => b.preferred_model_id ?? "");
  const pending: Promise<unknown>[] = [];
  if (ids.some(id => /^(?:evose-|platform-)/.test(id))) pending.push(modelPool.platform.restore());
  if (ids.some(id => id.startsWith("ep-cloud-"))) pending.push(modelPool.syncOfficialModels());
  if (!pending.length) return;
  let timer: NodeJS.Timeout | undefined;
  let stop!: () => void;
  try {
    await Promise.race([Promise.allSettled(pending), new Promise<void>(resolve => {
      stop = resolve;
      // A cold platform session first loads the organization, then the catalog.
      // Either GET may use the 15s transport timeout and retry. The surrounding
      // turn's abort signal and absolute deadline still apply while waiting.
      timer = setTimeout(resolve, 60_000);
      timer.unref?.();
      signal?.addEventListener("abort", stop, { once: true });
    })]);
    signal?.throwIfAborted();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}
