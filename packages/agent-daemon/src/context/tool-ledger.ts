import { inspectReceipt, type ToolReceipt } from "./tool-receipts.js";
import { type ContextMessage, type LedgerEntry, ContextBudgetError } from "./types.js";
import { projectionOf } from "./message-provenance.js";

export function text(value: unknown) { return typeof value === "string" ? value : JSON.stringify(value) ?? "null"; }
export type Receipts = Map<object, ToolReceipt>;

// Validate whole tool turns before *any* projection. Both protocol shapes can
// contain several calls at once, and IDs can be reused after a completed turn.
export function records(messages: ContextMessage[], receipts: Receipts = new Map()): LedgerEntry[] {
  const pending = new Map<string, { name: string; arguments: string }>();
  const ledger: LedgerEntry[] = [];
  const addCall = (id: string, name: string, args: string) => {
    if (!id || !name || pending.has(id)) throw new ContextBudgetError("工具调用 ID 无效或重复且结果尚未返回，无法安全压缩");
    pending.set(id, { name, arguments: args });
  };
  const addResult = (source: object, id: string, result: unknown, name?: unknown, isError?: boolean) => {
    const call = pending.get(id);
    if (!call || (name !== undefined && name !== call.name)) {
      throw new ContextBudgetError("上下文包含未配对的工具结果，无法安全压缩；未重放该调用");
    }
    const receipt = inspectReceipt(call.name, result, isError);
    receipts.set(source, receipt);
    ledger.push({
      id, name: call.name,
      arguments: receipt.protected ? call.arguments : call.arguments.slice(0, 500),
      result: receipt.protected ? receipt.raw : receipt.raw.slice(0, 800),
      ...(receipt.fields && { evidence: receipt.fields }),
      ...(receipt.protected && { pinned: true })
    });
    pending.delete(id);
  };
  for (const message of messages) {
    const prior = projectionOf(message);
    if (prior) for (const entry of prior.ledger) ledger.push(entry);
    for (const call of message.toolCalls ?? []) addCall(call.id, call.name, call.arguments);
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const part of message.content as Array<Record<string, unknown>>) {
        if (part.type === "tool-call" && typeof part.toolCallId === "string") addCall(part.toolCallId, String(part.toolName), text(part.args));
      }
    }
    if (message.role === "tool") {
      if (typeof message.toolCallId === "string") addResult(message, message.toolCallId, message.content);
      else if (Array.isArray(message.content)) {
        for (const part of message.content as Array<Record<string, unknown>>) {
          if (part.type !== "tool-result" || typeof part.toolCallId !== "string") {
            throw new ContextBudgetError("上下文包含未配对的工具结果，无法安全压缩");
          }
          addResult(part, part.toolCallId, part.result, part.toolName, part.isError === true);
        }
      } else throw new ContextBudgetError("上下文包含未配对的工具结果，无法安全压缩");
    }
  }
  if (pending.size) throw new ContextBudgetError("上下文包含尚未配对的工具调用，无法安全压缩；未重放该调用");
  return ledger;
}
