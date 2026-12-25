import { wasTaskHistoryProjected } from "./history-projection.js";
import type { ContextMessage, ContextBudgetBreakdown } from "./types.js";
import { imageParts } from "./message-provenance.js";

/** Conservative text approximation plus a coarse image reserve; not a model tokenizer. */
export function serializeWithoutImages(value: unknown): { json: string; images: number } {
  let images = 0;
  const json = JSON.stringify(value, (key, v) => {
    if (v && typeof v === "object") {
      const parts = imageParts(v);
      if (parts) return { role: "user", content: parts };
    }
    const binary = v instanceof Uint8Array || Buffer.isBuffer(v) || (v && typeof v === "object" && v.type === "Buffer" && Array.isArray(v.data));
    if (binary || (key === "image" && (typeof v === "string" || v instanceof URL))) {
      images++;
      return "[图片/二进制附件：仅保留占位信息]";
    }
    return v;
  }) ?? "";
  return { json, images };
}
const NON_ASCII = /[^\u0000-\u007f]/u;
type TokenUnits = { ascii: number; other: number; images: number };
function estimateUnits(value: unknown): TokenUnits {
  const { json, images } = serializeWithoutImages(value);
  // Exactly preserve code-point counts (including surrogate pairs) without
  // allocating one iterator value / temporary string per character.
  if (!NON_ASCII.test(json)) return { ascii: json.length, other: 0, images };
  let ascii = 0; let other = 0;
  for (let i = 0; i < json.length; i++) {
    const unit = json.charCodeAt(i);
    if (unit < 128) { ascii++; continue; }
    other++;
    if ((unit & 0xfc00) === 0xd800 && (json.charCodeAt(i + 1) & 0xfc00) === 0xdc00) i++;
  }
  return { ascii, other, images };
}

function tokensFor({ ascii, other, images }: TokenUnits): number {
  return Math.ceil(ascii / 3 + other * 1.2 + images * 1024);
}

export function estimateContextTokens(value: unknown): number {
  return tokensFor(estimateUnits(value));
}

// Every candidate in one compaction uses exactly the same system and tool
// schemas. Measure that JSON prefix once, without sharing values across turns.
// The extra ASCII separators reconstruct [system,tools,messages] exactly.
// Only per-attempt units are retained; there is no cross-turn memoization.
export function measureWindow<T extends ContextMessage>(system: string, tools: unknown) {
  const header = estimateUnits([system, tools]);
  const parts = new WeakMap<T, TokenUnits>();
  const tokens = (messages: T[]) => {
    const total = { ...header, ascii: header.ascii + 3 + Math.max(0, messages.length - 1) };
    for (const message of messages) {
      const units = unitsFor(message);
      total.ascii += units.ascii;
      total.other += units.other;
      total.images += units.images;
    }
    return tokensFor(total);
  };
  const unitsFor = (message: T) => {
    let units = parts.get(message);
    if (!units) {
      units = estimateUnits(message);
      parts.set(message, units);
    }
    return units;
  };
  return {
    tokens,
    breakdown(messages: T[], total: number): ContextBudgetBreakdown {
      const systemTokens = estimateContextTokens(system);
      const toolsTokens = tools === undefined ? 0 : estimateContextTokens(tools);
      // Account for framing once in the message bucket so the displayed split
      // adds up to the same measurement used by hard admission.
      return { systemTokens, toolsTokens, messageTokens: total - systemTokens - toolsTokens,
        projectedAssistantMessages: messages.filter(wasTaskHistoryProjected).length };
    },
    hasAttachment: (message: T) => unitsFor(message).images > 0
  };
}

export function measureContextRequest<T extends ContextMessage>(system: string, tools: unknown, messages: T[]) {
  const measure = measureWindow<T>(system, tools);
  const estimatedTokens = measure.tokens(messages);
  return { estimatedTokens, breakdown: measure.breakdown(messages, estimatedTokens) };
}
