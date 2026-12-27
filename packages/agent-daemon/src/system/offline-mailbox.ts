import { createHash } from "node:crypto";
import {
  OfflineCommandViewSchema, type AckOfflineCommandInput, type OfflineCommandView
} from "@myagent/protocol-sdk";
import type { Admission } from "../db/command-receipts.js";
import { OfflineInbox, uncertainReceipt } from "../db/offline-inbox.js";
import { daemonDb } from "../db/sqlite.js";
import { daemonConfig } from "../config.js";
import { loadOrCreateHostKey, openOfflineCommand } from "./remote-e2ee.js";

export interface MailboxHost { cloudUrl: string; hostId: string; hostToken: string; account: string }
type Dispatch = (method: string, params: Record<string, unknown>, admission: Admission, pairingId: string | null) =>
  Promise<{ ok: true; result: Record<string, unknown> } | { ok: false; error: string; uncertain?: boolean }>;
export const emptyDrain = () => ({ processed: 0, completed: 0, rejected: 0, failed: 0, replayed: 0, pendingAcks: 0, conflicts: 0 });

function decode(cmd: OfflineCommandView) {
  if (!cmd.sealedEnvelope) return cmd.payload;
  const key = loadOrCreateHostKey(daemonConfig.homeDir);
  const raw = openOfflineCommand(key, cmd.sealedEnvelope, cmd.pairingId ?? undefined);
  if (!raw) return null;
  const parsed = JSON.parse(raw);
  if (parsed?.method !== cmd.actionType || !parsed.params || Array.isArray(parsed.params) ||
      typeof parsed.params !== "object") return null;
  return parsed.params as Record<string, unknown>;
}

/** Cloud delivery is at least once. Only a durable local receipt can end a delivery. */
export async function consumeMailbox(host: MailboxHost, isCurrent: () => boolean,
  deny: (method: string, params: Record<string, unknown>) => string | null,
  dispatch: Dispatch, request: typeof fetch) {
  const stats = emptyDrain();
  const scope = createHash("sha256").update(JSON.stringify([host.cloudUrl, host.account, host.hostId])).digest("hex");
  const inbox = new OfflineInbox(daemonDb.db, scope);
  const post = (path: string, body: unknown) => request(
    host.cloudUrl.replace(/\/$/, "") + "/v1/remote/host/offline-commands/" + path, {
      method: "POST", headers: { "Content-Type": "application/json", "x-host-token": host.hostToken },
      body: JSON.stringify(body), signal: AbortSignal.timeout(12_000)
    });
  const ack = async (id: string, body: AckOfflineCommandInput) => {
    try {
      const res = await post(encodeURIComponent(id) + "/ack", body);
      if (res.status === 409 || res.status === 410) {
        inbox.retryLater(id, true);
        stats.conflicts++;
        console.warn("[Remote] 离线回执与云端终态冲突，已保留待核对");
        return;
      }
      if (res.ok) {
        const payload = await res.json() as { command?: { id?: string; status?: string } };
        if (payload.command?.id === id && payload.command.status === body.status) {
          inbox.acknowledged(id);
          stats[body.status]++;
          return;
        }
      }
    } catch { /* A timeout is not an acknowledgement. */ }
    inbox.retryLater(id, false);
  };
  for (const saved of inbox.pending()) {
    if (!isCurrent()) break;
    await ack(saved.id, saved.body);
  }
  const seen = new Set<string>();
  // Claim each lease only when we can start it. Never spend a batch's lease on its first item.
  while (seen.size < 20 && isCurrent()) {
    const response = await post("pull", { limit: 1 });
    if (!response.ok) throw new Error("离线邮箱请求失败 HTTP " + response.status);
    const data = await response.json() as { commands?: unknown[] };
    const cmd = data.commands?.length ? OfflineCommandViewSchema.parse(data.commands[0]) : undefined;
    if (!cmd || seen.has(cmd.id) || !isCurrent()) break;
    if (cmd.hostId !== host.hostId || cmd.status !== "dispatched") throw new Error("离线指令宿主或派发状态不匹配");
    seen.add(cmd.id);
    stats.processed++;
    const claim = inbox.reserve(cmd);
    let body = claim.replay;
    if (body) stats.replayed++;
    if (!body) {
      let params;
      try { params = decode(cmd); } catch { params = null; }
      const reason = !params || (cmd.targetTaskId && params.taskId && cmd.targetTaskId !== params.taskId)
        ? "离线指令内容与派发信息不匹配" : deny(cmd.actionType, params);
      let outcome: AckOfflineCommandInput;
      if (reason || !params) {
        outcome = { status: "rejected", errorMessage: reason ?? "无效指令" };
      } else {
        try {
          const result = await dispatch(cmd.actionType, params, claim.admission!, cmd.pairingId);
          outcome = result.ok ? { status: "completed", result: result.result }
            : result.uncertain ? uncertainReceipt() : { status: "failed", errorMessage: result.error.slice(0, 2000) };
        } catch { outcome = uncertainReceipt(); }
      }
      body = claim.finish!(outcome);
    }
    if (isCurrent()) await ack(cmd.id, body);
  }
  stats.pendingAcks = inbox.countPending();
  return stats;
}
