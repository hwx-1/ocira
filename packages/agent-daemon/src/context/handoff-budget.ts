import { ContextBudgetError, type ContextMessage } from "./types.js";
import { estimateContextTokens } from "./measurement.js";

/** Host-only request sidecar. Never inferred from model output, RPC text or markup.
 * The core and each detail are already framed by their respective owners as data.
 * Only old, explicitly marked public discussion turns are optional. */
export interface GroupHandoff {
  readonly core: string;
  readonly details?: readonly string[];
  readonly historyLength?: number;
}

export class HandoffBudgetError extends ContextBudgetError {
  constructor(message: string, estimatedTokens?: number, contextWindow?: number) {
    super(message, estimatedTokens, contextWindow);
    this.name = "HandoffBudgetError";
  }
}

export function handoffWindow(declared?: number): number {
  // Plugins can omit this value. Unknown must not mean infinite.
  return declared && Number.isSafeInteger(declared) && declared > 0 ? declared : 8192;
}

export interface HandoffRoute {
  window?: number;
  /** Provider IPC caps the system string independently of the context window. */
  maxSystemChars?: number;
  /** Some local CLIs use argv, whose byte limit is far shorter than the model window. */
  maxPromptBytes?: number;
  /** A CLI has no Ocira tool loop/summary adapter to safely compact tool history. */
  opaqueCli?: boolean;
}

const omission = "【上下文范围】较早的群消息未全部载入；缺少依据时请核对原文，不要猜测。";
const append = (system: string, block: string) => !block ? system : !system ? block : system + "\n\n" + block;

// The SDK wraps public text in typed parts on the second and later tool steps.
// Never allow an image, reasoning block or tool call into the optional prefix.
function publicText(message: ContextMessage) {
  if ((message.role !== "user" && message.role !== "assistant") || message.toolCallId || message.toolCalls?.length) return false;
  const { content } = message;
  return typeof content === "string" || Array.isArray(content) && content.length > 0 &&
    content.every(part => part?.type === "text" && typeof part.text === "string");
}

/** Slice only the request's optional history and independently framed supplementary
 * records. A route must take the entire pinned core, or decline before any RPC.
 * All candidates are rebuilt from the same immutable logical request. */
export function budgetGroupHandoff<T extends ContextMessage>(
  handoff: GroupHandoff,
  route: HandoffRoute,
  system: string,
  messages: T[],
  toolsDescription: unknown
) {
  const contextWindow = handoffWindow(route.window);
  // The same 80% ceiling used in compactContext reserves space for generation.
  // Allow for protocol framing/role labels and tokenizer estimation noise too.
  const limit = Math.floor(contextWindow * 0.8) - 64;
  const maxBytes = route.maxPromptBytes ?? Infinity;
  const maxSystem = route.maxSystemChars ?? Infinity;
  const history = handoff.historyLength ?? 0;
  if (!Number.isSafeInteger(history) || history < 0 || history >= messages.length ||
      (handoff.historyLength !== undefined && messages[history].role !== "user")) {
    throw new HandoffBudgetError("群聊交接历史边界无效，未发送请求。");
  }
  const pinned = append(system, handoff.core);
  const required = messages.slice(history);
  const size = (msg: T) => estimateContextTokens(msg) + 4;
  const bytes = (msg: T) => maxBytes === Infinity ? 0 : Buffer.byteLength(JSON.stringify(msg)) + 12;
  const byteCost = (s: string) => maxBytes === Infinity ? 0 : Buffer.byteLength(s);
  const header = estimateContextTokens([pinned, toolsDescription]) + 4;
  const requiredTokens = required.reduce((n, message) => n + size(message), header);
  const fail = () => new HandoffBudgetError(
    `当前模型无法完整容纳角色、交接、工具与当前请求（必需内容约 ${requiredTokens} tokens，窗口 ${contextWindow} tokens）。未截断关键约定，请确认模型窗口设置、减少附加内容或换用更大窗口的模型。`,
    requiredTokens, contextWindow
  );
  const requiredBytes = required.reduce((n, message) => n + bytes(message), byteCost(pinned));
  // For real DAG tool histories leave pruning, paired tool calls, attachments and
  // summaries to compactContext, never treat them as disposable group discussion.
  const compactable = !route.opaqueCli && handoff.historyLength === undefined && required.length > 1;
  if (pinned.length > maxSystem || requiredBytes > maxBytes || header >= limit ||
      (!compactable && (requiredTokens > limit || required.length >= 1800))) throw fail();
  if (compactable && (requiredTokens > limit || required.length >= 1800)) {
    return { system: pinned, messages, contextWindow, omitted: 0, includedDetails: 0 };
  }

  // Newest complete public turns first. Never drop half a user/assistant exchange.
  // Read the prefix backwards and stop at the first boundary that won't fit.
  let start = history;
  let tokens = requiredTokens;
  let transport = requiredBytes;
  while (start > 0) {
    let i = start;
    let next = tokens;
    let wire = transport;
    do {
      const m = messages[--i];
      if (!publicText(m)) {
        throw new HandoffBudgetError("群聊交接只允许将公开文本列为可选历史。");
      }
      next += size(m);
      wire += bytes(m);
      if (next > limit || wire > maxBytes || messages.length - i >= 1800) break;
    } while (i > 0 && messages[i].role !== "user");
    if (next > limit || wire > maxBytes || messages.length - i >= 1800 ||
        (i > 0 && (next + estimateContextTokens(omission) + 4 > limit ||
          wire + byteCost(omission) + 2 > maxBytes))) break;
    tokens = next;
    transport = wire;
    start = i;
  }
  let output = pinned;
  if (start > 0) {
    output = append(output, omission);
    tokens += estimateContextTokens(omission) + 4;
    transport += byteCost(omission) + 2;
    if (output.length > maxSystem || tokens > limit || transport > maxBytes) throw fail();
  }
  let includedDetails = 0;
  for (const detail of handoff.details ?? []) {
    if (!detail || output.length + detail.length + 2 > maxSystem) continue;
    const next = tokens + estimateContextTokens(detail) + 4;
    const wire = transport + byteCost(detail) + 2;
    if (next > limit || wire > maxBytes) continue;
    output = append(output, detail);
    includedDetails++;
    tokens = next;
    transport = wire;
  }
  return { system: output, messages: start ? messages.slice(start) : messages, contextWindow, omitted: start, includedDetails };
}
