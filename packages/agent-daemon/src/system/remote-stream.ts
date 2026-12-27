import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { RemoteSubscribeResult } from "@myagent/protocol-sdk";
import { hostCapabilities } from "./remote-capabilities.js";

/**
 * 远控事件流「续订 + ack」：
 * - 客户端 remote.subscribe 拿到 streamToken（绑定 pairingId / taskId / epoch，进程内密钥签名）；
 * - 断线重连后用 resume { streamToken, lastSeq } 续订，宿主从 lastSeq 之后继续实时推送；
 * - 客户端 remote.ack 推进游标；未确认事件超过窗口时宿主暂停实时推送并下发 remote.stream_gap，
 *   客户端用 task.events { sinceSeq } 补拉后再 ack 恢复。
 *
 * 密钥与 token 都是进程内状态：宿主重启后旧 token 失效，客户端重新订阅即可（历史事件仍在 SQLite 回放缓冲里）。
 */

const MAX_UNACKED_EVENTS = 2000;
const TOKEN_MAC_LENGTH = 32;

interface Subscription {
  streamToken: string;
  pairingId: string;
  taskId: string | null;
  epoch: number;
  lastAckedSeq: number;
  lastSentSeq: number;
  paused: boolean;
  gapTo: number;
  withheldTo: number;
  unacked: number[];
}

export interface StreamSink {
  send(data: string): void;
}

class RemoteStreamRegistry {
  private readonly secret = randomBytes(32);
  private epochCounter = 0;
  private readonly byToken = new Map<string, Subscription>();
  private readonly byPairing = new Map<string, Subscription>();

  private macFor(pairingId: string, taskId: string | null, epoch: number): Buffer {
    return createHmac("sha256", this.secret).update(`${pairingId}|${taskId ?? ""}|${epoch}`).digest();
  }

  private tokenFor(pairingId: string, taskId: string | null, epoch: number): string {
    const epochBytes = Buffer.alloc(4);
    epochBytes.writeUInt32BE(epoch);
    return Buffer.concat([epochBytes, this.macFor(pairingId, taskId, epoch)]).toString("base64url");
  }

  private verifyToken(token: string, subscription: Subscription): boolean {
    const raw = Buffer.from(token, "base64url");
    if (raw.length !== 4 + TOKEN_MAC_LENGTH) return false;
    const epoch = raw.readUInt32BE(0);
    if (epoch !== subscription.epoch) return false;
    return timingSafeEqual(raw.subarray(4), this.macFor(subscription.pairingId, subscription.taskId, epoch));
  }

  /** 新建订阅：实时流从当前 headSeq 之后开始（历史由客户端用 task.events 补拉） */
  public mint(pairingId: string, taskId: string | null, headSeq: number): RemoteSubscribeResult {
    this.dropPairing(pairingId);
    this.epochCounter += 1;
    const epoch = this.epochCounter;
    const streamToken = this.tokenFor(pairingId, taskId, epoch);
    const subscription: Subscription = {
      streamToken,
      pairingId,
      taskId,
      epoch,
      lastAckedSeq: headSeq,
      lastSentSeq: headSeq,
      paused: false,
      gapTo: 0, withheldTo: 0, unacked: []
    };
    this.byToken.set(streamToken, subscription);
    this.byPairing.set(pairingId, subscription);
    return {
      streamToken,
      epoch,
      resumedFromSeq: headSeq,
      headSeq,
      capabilities: hostCapabilities()
    };
  }

  /** 续订：token 必须属于本配对且签名有效；lastSeq 是客户端已拥有的最大 seq */
  public resume(pairingId: string, streamToken: string, lastSeq: number, headSeq: number): RemoteSubscribeResult | null {
    const subscription = this.byToken.get(streamToken);
    if (!subscription || subscription.pairingId !== pairingId) return null;
    if (!this.verifyToken(streamToken, subscription)) return null;
    if (!Number.isSafeInteger(lastSeq) || lastSeq < 0) return null;
    subscription.lastAckedSeq = Math.min(headSeq, Math.max(subscription.lastAckedSeq, lastSeq));
    subscription.lastSentSeq = headSeq;
    subscription.unacked = [];
    subscription.withheldTo = headSeq;
    subscription.paused = false;
    subscription.gapTo = 0;
    return {
      streamToken,
      epoch: subscription.epoch,
      resumedFromSeq: subscription.lastAckedSeq,
      headSeq,
      capabilities: hostCapabilities()
    };
  }

  public ack(streamToken: string, seq: number, pairingId?: string, headSeq?: number): { streamToken: string; lastAckedSeq: number; catchUpTo?: number } | null {
    const subscription = this.byToken.get(streamToken);
    if (!subscription || (pairingId !== undefined && subscription.pairingId !== pairingId)) return null;
    if (!Number.isSafeInteger(seq) || seq < 0 || seq > Math.max(headSeq ?? 0, subscription.lastSentSeq)) return null;
    // Hold this high-water mark across lost ACK responses. The second ACK must
    // still report withheld events even when the first one unpaused delivery.
    const catchUpTo = subscription.withheldTo;
    subscription.unacked = subscription.unacked.filter(sent => sent > seq);
    subscription.lastAckedSeq = Math.max(subscription.lastAckedSeq, seq);
    if (subscription.paused && subscription.lastAckedSeq >= subscription.gapTo) {
      subscription.paused = false;
      subscription.gapTo = 0;
    }
    // Include the last event withheld while a short page was in flight. Never ACK it on the client's behalf.
    return { streamToken, lastAckedSeq: subscription.lastAckedSeq,
      ...(catchUpTo > subscription.lastAckedSeq ? { catchUpTo } : {}) };
  }

  public unsubscribe(streamToken: string, pairingId?: string): boolean {
    const subscription = this.byToken.get(streamToken);
    if (!subscription || (pairingId !== undefined && pairingId !== subscription.pairingId)) return false;
    this.byToken.delete(streamToken);
    if (this.byPairing.get(subscription.pairingId)?.streamToken === streamToken) {
      this.byPairing.delete(subscription.pairingId);
    }
    return true;
  }

  public dropPairing(pairingId: string): void {
    const subscription = this.byPairing.get(pairingId);
    if (!subscription) return;
    this.byPairing.delete(pairingId);
    this.byToken.delete(subscription.streamToken);
  }

  /**
   * 投递一条 daemon.event：未订阅的连接照常直发；
   * 已订阅的连接按 ack 窗口背压，超窗时改发 remote.stream_gap 并暂停实时推送。
   */
  public deliver(pairingId: string, sink: StreamSink, payload: string, seq: number | undefined, taskId?: string): void {
    const subscription = this.byPairing.get(pairingId);
    if (subscription?.taskId && taskId !== subscription.taskId && (taskId || seq !== undefined)) return;
    if (!subscription || seq === undefined) {
      sink.send(payload);
      return;
    }
    subscription.lastSentSeq = Math.max(subscription.lastSentSeq, seq);
    if (subscription.paused) {
      subscription.withheldTo = subscription.lastSentSeq;
      return;
    }
    // seq is global and can be sparse after filtering or recall. Count actual sends.
    if (subscription.unacked.length >= MAX_UNACKED_EVENTS) {
      subscription.withheldTo = subscription.lastSentSeq;
      subscription.paused = true;
      subscription.gapTo = subscription.lastSentSeq;
      sink.send(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "daemon.event",
          params: {
            type: "remote.stream_gap",
            streamToken: subscription.streamToken,
            fromSeq: subscription.lastAckedSeq + 1,
            toSeq: subscription.gapTo
          }
        })
      );
      return;
    }
    if (seq > subscription.lastAckedSeq) subscription.unacked.push(seq);
    sink.send(payload);
  }
}

export const remoteStream = new RemoteStreamRegistry();
