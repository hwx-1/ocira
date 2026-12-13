import type { CoreMessage } from "ai";

/** Reconstruct completed model/tool turns without ever executing a tool twice. */
export class StreamContinuationCapture {
  private text = "";
  private calls: Array<{ type: "tool-call"; toolCallId: string; toolName: string; args: unknown }> = [];
  private results: Array<{ type: "tool-result"; toolCallId: string; toolName: string; result: unknown }> = [];
  readonly messages: CoreMessage[] = [];
  lastText = "";
  lastStepHadTools = false;
  safe = true;

  addText(text: string) { this.text += text; }
  addCall(id: unknown, name: unknown, args: unknown) {
    if (typeof id !== "string" || typeof name !== "string") { this.safe = false; return; }
    this.calls.push({ type: "tool-call", toolCallId: id, toolName: name, args });
  }
  addResult(id: unknown, name: unknown, result: unknown) {
    if (typeof id !== "string" || typeof name !== "string") { this.safe = false; return; }
    this.results.push({ type: "tool-result", toolCallId: id, toolName: name, result });
  }
  finishStep(force = false) {
    if (!this.text && !this.calls.length && !this.results.length) {
      if (force) { this.lastText = ""; this.lastStepHadTools = false; }
      return;
    }
    this.lastText = this.text;
    this.lastStepHadTools = this.calls.length > 0;
    const calls = this.calls;
    const results = this.results;
    const ids = new Set(calls.map((call) => call.toolCallId));
    if (ids.size !== calls.length || results.length !== calls.length ||
        results.some((result) => !ids.has(result.toolCallId) || calls.find((call) => call.toolCallId === result.toolCallId)?.toolName !== result.toolName) ||
        new Set(results.map((result) => result.toolCallId)).size !== results.length) this.safe = false;
    const content = [
      ...(this.text ? [{ type: "text" as const, text: this.text }] : []),
      ...calls
    ];
    if (content.length) this.messages.push({ role: "assistant", content });
    if (results.length) this.messages.push({ role: "tool", content: results });
    this.text = "";
    this.calls = [];
    this.results = [];
  }
}
