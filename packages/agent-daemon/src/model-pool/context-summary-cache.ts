import { createHash } from "node:crypto";

/**
 * One checkpoint per scoped history. No raw history, attachment, tool result,
 * credential or prompt is kept here. The summary itself is sensitive too:
 * never persist/log it, expire even on an idle desktop, and cap memory.
 */
interface Checkpoint {
  end: number;
  prefixHash: string;
  summary: string;
}

export function contextDigest(value: unknown): string {
  // Hash original data, NOT serializeWithoutImages: replacing a picture must
  // invalidate the checkpoint even though both become the same placeholder.
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export interface SummaryAccess {
  read(): Checkpoint | undefined;
  publish(value: Checkpoint): void;
}

export class ContextSummaryCache {
  private readonly entries = new Map<string, { value: Checkpoint; expiry: NodeJS.Timeout }>();
  private generation = 0;

  constructor(private readonly capacity = 64, private readonly ttlMs = 15 * 60_000) {}

  clear() {
    for (const { expiry } of this.entries.values()) clearTimeout(expiry);
    this.entries.clear();
    this.generation++; // Also fence stale writers currently awaiting a summary request.
  }

  private remove(key: string) {
    const existing = this.entries.get(key);
    if (!existing) return;
    clearTimeout(existing.expiry);
    this.entries.delete(key);
  }

  forHistory(scope: unknown): SummaryAccess {
    const key = contextDigest(scope);
    const generation = this.generation;
    return {
      read: () => {
        if (generation !== this.generation) return;
        const item = this.entries.get(key);
        if (!item) return;
        this.entries.delete(key);
        this.entries.set(key, item);
        return item.value;
      },
      publish: (value) => {
        if (generation !== this.generation || this.capacity < 1 || value.summary.length > 16_384) return;
        this.remove(key);
        if (this.entries.size >= this.capacity) this.remove(this.entries.keys().next().value!);
        const expiry = setTimeout(() => this.entries.delete(key), this.ttlMs);
        expiry.unref();
        this.entries.set(key, { value, expiry });
      }
    };
  }
}

export type SummaryScope = {
  cache: ContextSummaryCache;
  identity: readonly unknown[];
};
