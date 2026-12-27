import {
  COMMAND_CONFLICT, RpcError, commandContracts, commandPolicy, isCommand,
  RemoteAckParamsSchema, RemoteSubscribeParamsSchema, RemoteUnsubscribeParamsSchema
} from "@myagent/protocol-sdk";
import { commandDigest, commandReceipt, type Admission } from "../../db/command-receipts.js";
import { admissions } from "../../db/offline-inbox.js";
import { daemonDb } from "../../db/sqlite.js";
import { namedAgentOwner } from "../named-agent-runtime.js";
import type { RpcHandler } from "./context.js";

const streamInputs = new Map<string, { parse(input: unknown): Record<string, unknown> }>([
  ["remote.subscribe", RemoteSubscribeParamsSchema] as const,
  ["remote.ack", RemoteAckParamsSchema] as const,
  ["remote.unsubscribe", RemoteUnsubscribeParamsSchema] as const
] as const);
type Result = Record<string, unknown>;
const pending = new Map<string, { fingerprint: string; promise: Promise<Result> }>();

/** The request key belongs to a business operation, never to a socket or JSON-RPC frame.
 * In-flight sharing is only an optimization. The unique SQLite insert is the commit fence. */
export function withContract(method: string, handle: RpcHandler): RpcHandler {
  if (!isCommand(method)) {
    const input = streamInputs.get(method);
    return input ? context => handle({ ...context, params: input.parse(context.params) }) : handle;
  }
  const contract = commandContracts[method];
  const policy = commandPolicy[method];
  return async context => {
    const offline = admissions.has(context.ws);
    if ((context.remote && !policy.remote) || (offline && !policy.offline)) {
      throw new RpcError(-32601, "当前来源未开放该操作");
    }
    const params = contract.input.parse(context.params);
    const { requestId } = params;
    const check = (result: unknown): Result => {
      const parsed = contract.result.safeParse(result);
      if (!parsed.success) throw new RpcError(-32603, "服务端返回了无效的受理结果", { requestId });
      return parsed.data;
    };
    // Group sends already have an atomic receipt keyed by group and request.
    // Offline admission is bound to the mailbox, never to an untrusted requestId.
    if (!requestId || offline || policy.receipt === "group") {
      return handle({ ...context, params, reply: value => context.reply(check(value)) });
    }

    const scope = () => commandDigest([namedAgentOwner(), context.clientOwner(), context.remote ? "remote" :
      context.stdio ? "stdio" : "ws", context.pairingId, method, requestId]);
    const key = scope();
    const fingerprint = commandDigest(params);
    const receipt = commandReceipt(daemonDb.db, key);
    const conflict = () => new RpcError(COMMAND_CONFLICT, "同一 requestId 不能用于不同的请求内容", { requestId });
    const read = (): Result | undefined => {
      const row = receipt.read();
      if (!row) return;
      if (row.fingerprint !== fingerprint) throw conflict();
      return check(row.result);
    };
    const active = pending.get(key);
    if (active && active.fingerprint !== fingerprint) throw conflict();
    const existing = active ? await active.promise : read();
    if (existing) {
      if (scope() !== key) throw new RpcError(-32603, "账号已切换，请刷新");
      return context.reply({ ...existing, duplicated: true, phase: "accepted" });
    }

    const admission: Admission = {
      requestKey: key,
      accept(result) {
        if (scope() !== key) throw new Error("受理账号已变化");
        receipt.save(fingerprint, check(result));
      }
    };
    const run = async () => {
      let result: Result | undefined;
      try {
        await handle({ ...context, params, admission, reply: value => { result = check(value); } });
        if (!result) throw new RpcError(-32603, "未收到受理结果", { requestId });
        return result;
      } catch (error) {
        // A lost race rolls back all writes in the losing transaction. If a
        // post-commit notification failed, return the already accepted identity.
        const saved = scope() === key && read();
        if (saved) return { ...saved, duplicated: true, phase: "accepted" };
        throw error;
      }
    };
    const promise = run();
    pending.set(key, { fingerprint, promise });
    try { context.reply(await promise); }
    finally { pending.delete(key); }
  };
}
