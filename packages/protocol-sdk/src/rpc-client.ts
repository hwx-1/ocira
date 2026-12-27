// Dependency-free so the native mobile bundle uses exactly the same error semantics.
export const commandPolicy = {
  "task.start": { remote: true, offline: true, receipt: "transaction" },
  "task.followUp": { remote: true, offline: true, receipt: "transaction" },
  "chat.send": { remote: true, offline: false, receipt: "transaction" },
  "group.send": { remote: true, offline: false, receipt: "group" }
} as const;
export type CommandMethod = keyof typeof commandPolicy;
export function isCommand(method: string): method is CommandMethod {
  return Object.prototype.hasOwnProperty.call(commandPolicy, method);
}

export function commandParams(method: string, input: object | undefined, nextId: () => string) {
  const params: Record<string, unknown> = { ...input };
  if (isCommand(method) && params.requestId === undefined) params.requestId = nextId();
  return params;
}

// These requests are repeatable. The recovery loop, rather than the long
// human-approval timeout, owns retries for a missing stream response.
export function remoteRequestTimeout(method: string, fallback: number) {
  if (method === "remote.ack" || method === "remote.subscribe") return 8000;
  if (method === "task.events") return 20000;
  return fallback;
}

export type RpcAcceptance = "not_sent" | "rejected" | "unknown" | "accepted";
export type RpcFailure = {
  code: number;
  message: string;
  source?: "daemon" | "transport" | "relay";
  acceptance?: RpcAcceptance;
  retryable?: boolean;
  requestId?: string;
  data?: unknown;
};
export const COMMAND_CONFLICT = -32041;

export class RpcError extends Error {
  readonly name = "RpcError";
  readonly source: NonNullable<RpcFailure["source"]>;
  readonly acceptance: RpcAcceptance;
  readonly retryable: boolean;
  readonly requestId?: string;
  readonly data?: unknown;

  constructor(readonly code: number, message: string, detail: Partial<RpcFailure> = {}) {
    super(message);
    this.source = detail.source ?? "daemon";
    this.acceptance = detail.acceptance ?? (code === -32603 || code === -32000 ? "unknown" : "rejected");
    this.retryable = detail.retryable ?? (this.acceptance === "not_sent");
    this.requestId = detail.requestId;
    this.data = detail.data;
  }

  static from(value: unknown, requestId?: string) {
    const error = value && typeof value === "object" ? value as Partial<RpcFailure> : {};
    if (typeof error.code !== "number") return RpcError.transport(error.message ?? String(value), requestId);
    return new RpcError(error.code, error.message ?? "引擎调用失败", { ...error, requestId: error.requestId ?? requestId });
  }

  static transport(message: string, requestId?: string, sent = true) {
    return new RpcError(-32000, message, { source: "transport", requestId, acceptance: sent ? "unknown" : "not_sent" });
  }
}
