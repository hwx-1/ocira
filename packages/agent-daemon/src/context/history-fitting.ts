import { receiptPreview } from "./tool-receipts.js";
import { exposableTaskHistoryProseLength, projectTaskHistoryProse } from "./history-projection.js";
import { type ContextMessage, LIMIT_RATIO } from "./types.js";
import { estimateContextTokens, measureWindow } from "./measurement.js";
import type { Receipts } from "./tool-ledger.js";

export type Measurement<T extends ContextMessage> = ReturnType<typeof measureWindow<T>>;

export function fitTaskHistory<T extends ContextMessage>(messages: T[], measure: Measurement<T>, estimate: number, window: number) {
  const limit = window * LIMIT_RATIO;
  const longest = messages.reduce((max, message) => Math.max(max, exposableTaskHistoryProseLength(message)), 0);
  const preview = (chars: number) => {
    const projected = messages.map(message => projectTaskHistoryProse(message, chars));
    return { messages: projected, estimatedTokens: measure.tokens(projected) };
  };
  let best = { messages, estimatedTokens: estimate };
  if (longest < 192) return best;
  // The role and position are unchanged. Start with a small bounded excerpt
  // per reply, then give back head/tail text if this particular route has room.
  let low = 96;
  let high = Math.min(longest, Math.ceil(window * 3));
  const minimum = preview(low);
  if (minimum.estimatedTokens >= estimate) return best;
  best = minimum;
  if (best.estimatedTokens >= limit) return best;
  for (let i = 0; i < 10 && high - low > 1; i++) {
    const mid = Math.floor((low + high) / 2);
    const candidate = preview(mid);
    if (candidate.estimatedTokens <= window * 0.72) {
      best = candidate;
      low = mid;
    } else high = mid;
  }
  return best;
}

/** Keep calls and all identifiers verbatim; only project bulky result bodies.
 * First try older receipts alone, then water-fill the actual remaining budget
 * across recent results too. The exact same wire estimate gates every return. */
export function fitToolResults<T extends ContextMessage>(
  messages: T[], receipts: Receipts, tail: number, measure: Measurement<T>, window: number
) {
  if (!receipts.size || messages.length >= 1800) return;
  const eligible = new Map<object, number>();
  let longest = 0;
  for (const [source, receipt] of receipts) {
    if (receipt.protected || receipt.raw.length < 128) continue;
    eligible.set(source, estimateContextTokens("result" in source ? source.result : receipt.raw));
    longest = Math.max(longest, receipt.raw.length);
  }
  if (!eligible.size) return;
  const project = (chars: number, olderOnly = false) => {
    let changed = false;
    const next = messages.map((message, index) => {
      if (message.role !== "tool" || (olderOnly && index >= tail) || measure.hasAttachment(message)) return message;
      const preview = (source: object) => {
        const weight = eligible.get(source);
        const receipt = receipts.get(source);
        if (!weight || !receipt || receipt.raw.length <= chars) return;
        const value = receiptPreview(receipt, chars, index < tail);
        return estimateContextTokens(value) < weight ? value : undefined;
      };
      if (typeof message.content === "string") {
        const content = preview(message);
        if (content === undefined) return message;
        changed = true;
        return { ...message, content };
      }
      if (!Array.isArray(message.content)) return message;
      let projected = false;
      const content = message.content.map(part => {
        const result = preview(part);
        if (result === undefined) return part;
        projected = changed = true;
        return { ...part, result };
      });
      return projected ? { ...message, content } : message;
    });
    if (!changed) return;
    return { messages: next, compacted: true, estimatedTokens: measure.tokens(next) };
  };

  const limit = window * LIMIT_RATIO;
  const older = project(900, true);
  if (older && older.estimatedTokens < limit) return older;
  let low = 32;
  let high = Math.min(longest, Math.ceil(window * 3));
  let best = project(low);
  if (!best || best.estimatedTokens >= limit) return;
  // Aim below the trigger, but do not reject a valid 72–80% fit if the
  // system, tools, user turns and approval receipts take most of the window.
  for (let i = 0; i < 9 && high - low > 1; i++) {
    const mid = Math.floor((low + high) / 2);
    const candidate = project(mid);
    if (candidate && candidate.estimatedTokens < window * 0.72) {
      best = candidate;
      low = mid;
    } else high = mid;
  }
  return best;
}
