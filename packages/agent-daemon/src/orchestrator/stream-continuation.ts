import type { CoreMessage } from "ai";
import { inspectReceipt, receiptPreview } from "../context/tool-receipts.js";

const MAX_CAPTURED_TOOL_RESULT_CHARS = 36_000;

function boundToolResult(name: string, result: unknown): unknown {
  if (typeof result === "string" && result.length <= MAX_CAPTURED_TOOL_RESULT_CHARS) return result;
  try {
    // Preserve the receipt before the transport cap: later budget projection
    // cannot recover a lost exit code, approval, or pending user decision.
    const receipt = inspectReceipt(name, result);
    if (receipt.protected || receipt.raw.length <= MAX_CAPTURED_TOOL_RESULT_CHARS) return result;
    return receiptPreview(receipt, 28_000, false);
  } catch {
    return result;
  }
}

/** Reconstruct completed model/tool turns without ever executing a tool twice. */
export class StreamContinuationCapture {
  private text = "";
  private readonly calls = new Map<string, { type: "tool-call"; toolCallId: string; toolName: string; args: unknown }>();
  private readonly results = new Map<string, { type: "tool-result"; toolCallId: string; toolName: string; result: unknown }>();
  private duplicate = false;
  readonly messages: CoreMessage[] = [];
  lastText = "";
  lastStepHadTools = false;
  safe = true;

  addText(text: string) { this.text += text; }
  addCall(id: unknown, name: unknown, args: unknown) {
    if (typeof id !== "string" || !id || typeof name !== "string" || !name) { this.safe = false; return; }
    if (this.calls.has(id)) { this.duplicate = true; this.safe = false; return; }
    this.calls.set(id, { type: "tool-call", toolCallId: id, toolName: name, args });
  }

  /** Conversation history and the evidence ledger use exactly the same pairing. */
  addResult(id: unknown, name: unknown, result: unknown) {
    if (typeof id !== "string" || !id || typeof name !== "string" || !name) { this.safe = false; return; }
    if (this.results.has(id)) { this.duplicate = true; this.safe = false; return; }
    const call = this.calls.get(id);
    if (!call || call.toolName !== name) { this.safe = false; return; }
    this.results.set(id, { type: "tool-result", toolCallId: id, toolName: name, result: boundToolResult(name, result) });
    return this.safe ? call : undefined;
  }

  /** Only a format error permits a missing result to be marked unexecuted. */
  closeUnfinishedStep(unexecutedReason: string): CoreMessage[] {
    return this.drain(unexecutedReason);
  }

  finishStep(force = false, replacement?: string) {
    if (replacement !== undefined) this.text = replacement;
    if (!force && !this.text && !this.calls.size && !this.results.size) return;
    this.lastText = this.text;
    this.lastStepHadTools = this.calls.size > 0;
    this.messages.push(...this.drain());
  }

  private drain(unexecuted?: string): CoreMessage[] {
    const calls = [...this.calls.values()];
    // Live events follow completion order. Persist both normal and interrupted
    // steps in request order without filling gaps on a normal completion.
    const results = calls.flatMap(({ toolCallId, toolName }) => {
      const result = this.results.get(toolCallId);
      if (result) return [result];
      if (unexecuted === undefined) return [];
      return [{ type: "tool-result" as const, toolCallId, toolName, result: { isError: true, error: unexecuted } }];
    });
    if (calls.length !== results.length) this.safe = false;
    const messages: CoreMessage[] = [];
    if (!this.duplicate) {
      const content = [...(this.text ? [{ type: "text" as const, text: this.text }] : []), ...calls];
      if (content.length) messages.push({ role: "assistant", content });
      if (results.length) messages.push({ role: "tool", content: results });
    }
    this.text = "";
    this.calls.clear();
    this.results.clear();
    this.duplicate = false;
    return messages;
  }
}
