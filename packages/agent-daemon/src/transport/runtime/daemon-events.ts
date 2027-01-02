import { RemotePolicy } from "../../system/remote-policy.js";
import { WebSocket } from "ws";
import { daemonConfig } from "../../config.js";
import { daemonDb } from "../../db/sqlite.js";
import { timing, TurnTiming } from "../../context/turn-timing.js";
import { historySync } from "../../system/history-sync.js";
import { remoteManager } from "../../system/remote.js";
import { remoteStream } from "../../system/remote-stream.js";
import { SnapshotStore } from "../../system/remote-sync.js";
import { sweepBotReminders, canNotifyLive } from "../../system/bot-reminders.js";
import type { DaemonRuntime } from "./daemon-runtime.js";

export class DaemonEvents {
  constructor(private readonly services: Pick<DaemonRuntime,
    | "botRuns" | "connections" | "groupEvents" | "terminal" | "workers"
  >) {}

  /** 任务列表快照缓存（远控「快照 + 行增量」同步用） */
  taskSnapshots = new SnapshotStore();
  private rowsChangedTimer: NodeJS.Timeout | null = null;
  private pendingChangedIds = new Set<string>();
  private pendingRemovedIds = new Set<string>();

  private eventCountSincePrune = 0;

  /**
   * 任务级事件先落 SQLite 回放缓冲（附带全局 seq），再对在线客户端广播。
   * 客户端断线重连后可通过 task.events 按 seq 补拉错过的事件。
   * 鉴权启用后，事件只广播给已登录连接，防止未鉴权端窃取任务数据。
   */
  public broadcast(event: Record<string, unknown>, recordedSeq?: number) {
    // Memory invalidations are local and ephemeral. Never journal one as a
    // task event, even if the producer included a task ID.
    if (String(event.type).startsWith("memory.")) return this.emit(event);
    if (event.type === "dag.node_update" && event.chunkKind === "text" &&
        typeof event.outputChunk === "string" && event.outputChunk.trim()) {
      timing()?.mark("firstTextMs");
    }
    let outbound = event;
    if (typeof event.taskId === "string") {
      try {
        const seq = recordedSeq ?? daemonDb.appendTaskEvent(event.taskId, event);
        outbound = { ...event, seq };
        if (++this.eventCountSincePrune >= 500) {
          this.eventCountSincePrune = 0;
          daemonDb.pruneTaskEvents(daemonConfig.taskEventBufferSize);
        }
        historySync.poke();
      } catch (err) {
        // A delivery failure after COMMIT cannot invalidate the saved sequence.
        if (!recordedSeq && !("seq" in outbound) && /^(task\.finished|worktree\.committed|approval\.|plan\.review)/.test(String(event.type))) {
          throw err;
        }
        console.error(`[Daemon] 事件写入或同步失败: ${String(err)}`);
      }
      // 群聊任务：把执行事件聚合为群内进度/结果/审批消息与成员状态
      try {
        if (event.type !== "task.finished" && !(recordedSeq && event.type === "worktree.committed")) this.services.groupEvents.relayGroupEvent(event.taskId, outbound);
      } catch (err) {
        console.error(`[Daemon] 群事件聚合失败（不影响广播）: ${String(err)}`);
      }
      // Bot 自动化运行：审批等待/恢复与任务终态回写（内部幂等，旧终态不会被覆盖）
      try {
        if (event.type !== "task.finished" && !(recordedSeq && String(event.type).startsWith("approval."))) this.services.botRuns.botRuntime?.onTaskEvent(event.taskId, String(event.type ?? ""), {
          status: typeof event.status === "string" ? event.status : undefined,
          approvalId: typeof event.approvalId === "string" ? event.approvalId : undefined,
          approved: typeof event.approved === "boolean" ? event.approved : undefined
        });
      } catch (err) {
        console.error(`[Bots] 运行状态同步失败（不影响任务）: ${String(err)}`);
      }
      // worker 任务：关键状态跃迁同步 worker 状态（过程流不触发）
      try {
        this.services.workers.relayWorkerEvent(event.taskId, outbound);
      } catch (err) {
        console.error(`[Daemon] worker 状态同步失败（不影响广播）: ${String(err)}`);
      }
      // 远控列表同步：任务 / 工作树状态变化后合并提示一次，客户端据此拉一次增量
      const type = String(event.type ?? "");
      if (type.startsWith("task.") || type.startsWith("worktree.")) {
        this.scheduleRowsChanged(event.taskId, false);
      }
    }
    if (event.botReminder === true) {
      // Clients may refresh the task, but only the originating, still valid
      // decision may trigger a live cue. Replayed events never enqueue again.
      const audible = typeof event.taskId === "string" && recordedSeq && canNotifyLive(event.taskId, recordedSeq);
      this.emit({ ...outbound, botReminderSilent: !audible });
      sweepBotReminders();
      return;
    }
    this.emit(outbound);
    // 手机不在线时由宿主直接推一次（在线时手机自己弹本地通知，避免重复）
    const eventType = String(event.type ?? "");
    const eventPayload = event.payload as { externalOutput?: boolean; escalated?: boolean } | undefined;
    if ((eventType === "approval.required" && !event.desktopOnly && !eventPayload?.externalOutput && !eventPayload?.escalated)
      || eventType === "plan.review_required" || eventType === "task.finished") {
      void remoteManager.notifyEvent(event);
    }
  }

  /** 合并 250ms 内的任务行变化，下发一条 remote.rows_changed（只是提示，权威仍是快照行） */
  scheduleRowsChanged(taskId?: string, removed = false) {
    if (taskId) (removed ? this.pendingRemovedIds : this.pendingChangedIds).add(taskId);
    if (this.rowsChangedTimer) return;
    this.rowsChangedTimer = setTimeout(() => {
      this.rowsChangedTimer = null;
      const changedIds = [...this.pendingChangedIds];
      const removedIds = [...this.pendingRemovedIds];
      this.pendingChangedIds.clear();
      this.pendingRemovedIds.clear();
      this.emit({
        type: "remote.rows_changed",
        scope: "active",
        snapshotId: this.taskSnapshots.latestId("active") ?? "",
        changedIds,
        removedIds
      });
    }, 250);
  }

  /** 仅广播不持久化（群消息/成员状态等已有独立持久化通道的事件） */
  emit(event: Record<string, unknown>) {
    if (String(event.type).startsWith("memory.")) {
      // Only a content-free invalidation can use the shared bus. Private
      // thread notices go directly to the authenticated caller in MemoryRpc.
      if (event.type === "memory.updated") {
        const { connections } = this.services;
        for (const client of connections.clients) {
          if (client.readyState === WebSocket.OPEN && connections.isAuthed(client)
              && connections.isStdio(client) && !connections.remotePairingIds.has(client)) {
            connections.sendTo(client, { type: "memory.updated" });
          }
        }
      }
      return;
    }
    // Local desktop controls must not appear on remote or plain WebSocket clients.
    const grant = event.type === "approval.required" && event.canAlwaysAllow === true;
    const shared = grant ? { ...event, canAlwaysAllow: undefined } : event;
    const payload = JSON.stringify({ jsonrpc: "2.0", method: "daemon.event", params: shared });
    const seq = typeof event.seq === "number" ? event.seq : undefined;
    const type = String(event.type ?? "");
    const terminalId = String(event.terminalId ?? "");
    const terminalEvent = type === "terminal.output" || type === "terminal.exit";
    let projection: Record<string, unknown> | undefined | null = null;
    for (const client of this.services.connections.clients) {
      if (client.readyState !== WebSocket.OPEN || !this.services.connections.isAuthed(client)) continue;
      const pairingId = this.services.connections.remotePairingIds.get(client);
      if (grant || type === "approval.conversationChanged") {
        if (!pairingId && this.services.connections.isStdio(client)) {
          this.services.connections.sendTo(client, event);
          continue;
        }
        if (!grant) continue;
      }
      const desktopComputer = type === "computer.action" || type === "approval.required" &&
        event.desktopOnly && (String(event.actionType).startsWith("computer.") || String(event.actionType).startsWith("git.") ||
          String(event.actionType) === "pty.execCommand");
      if (desktopComputer && (pairingId || !this.services.connections.isStdio(client))) continue;
      if (pairingId) {
        if (projection === null) projection = new RemotePolicy().event(shared);
        if (!projection) continue;
        // 远控只收到自己 attach 的终端输出，其他终端内容不外泄
        if (terminalEvent && !this.services.terminal.remoteTerminals.get(client)?.has(terminalId)) continue;
        const frame = projection === shared ? payload :
          JSON.stringify({ jsonrpc: "2.0", method: "daemon.event", params: projection });
        remoteStream.deliver(pairingId, client, frame, seq, typeof event.taskId === "string" ? event.taskId : undefined);
        continue;
      }
      client.send(payload);
    }
  }

  /** Ephemeral diagnostics. Never use emit/broadcast: those can sync or persist. */
  publishTiming(kind: "task" | "group", sample: TurnTiming, status: "done" | "cancelled" | "error" | "waiting") {
    try {
      for (const client of this.services.connections.clients) {
        if (this.services.connections.isStdio(client) && !this.services.connections.remotePairingIds.has(client) && this.services.connections.isAuthed(client)) {
          this.services.connections.sendTo(client, { type: "inference.timing", kind, status, timing: sample.snapshot() });
        }
      }
    } catch { /* A diagnostic must not turn successful work into a failed task. */ }
  }
}
