import type { AgentLoopInput } from "./contracts.js";
import { describeToolCall } from "./progress.js";
import { isReadOnlyTool } from "./receipts.js";
import type { StreamObserver } from "./stream.js";

/** Translate execution observations to desktop events. Keep timers out of model replay. */
export function nodeReporter({ taskId, node, expert, broadcast }:
  Pick<AgentLoopInput, "taskId" | "node" | "broadcast"> & { expert: Pick<AgentLoopInput["expert"], "id"> }): StreamObserver {
  const emit = (fields: Record<string, unknown>) => broadcast({
    type: "dag.node_update", taskId, nodeId: node.id, expertId: expert.id,
    title: node.title, status: "running", ...fields
  });
  let pending = "";
  let timer: NodeJS.Timeout | undefined;
  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (!pending) return;
    const outputChunk = pending;
    pending = "";
    emit({ chunkKind: "text", outputChunk });
  };
  return {
    flush,
    text(text, first) {
      pending += text;
      if (first || pending.length >= 256) flush();
      else timer ??= setTimeout(flush, 50);
    },
    thinking() { flush(); emit({ thinkingChunk: "正在推理…" }); },
    replace(removeChars, text) { flush(); emit({ textCorrection: { removeChars, text } }); },
    call(name, args, id) {
      if (!isReadOnlyTool(name)) {
        node.mayHaveSideEffects = true;
        (node.pendingEffects ??= new Set()).add(id ?? "");
      }
      flush();
      emit({ phase: describeToolCall(name, args), ...(id ? { toolCallId: id } : {}), timestamp: Date.now() });
    },
    result(toolCallId, receipt) {
      flush();
      if (receipt) {
        if (toolCallId) node.pendingEffects?.delete(toolCallId);
        node.toolLedger?.push(receipt);
      }
      if (toolCallId) emit({
        toolCallId, timestamp: Date.now(),
        toolStatus: receipt?.status === "ok" || receipt?.status === "pending" ? "completed" : "failed"
      });
    }
  };
}
