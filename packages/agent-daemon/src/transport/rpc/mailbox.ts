import type { MailboxMessage } from "@myagent/protocol-sdk";
import { daemonDb, type MailboxMessageRow, type WorkerRow } from "../../db/sqlite.js";
import type { MailboxInput } from "../tasks/task-host.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import type { RpcRoutes } from "./context.js";

/** 邮箱唤醒语义：仅这三类消息驱动对方；status / worker_done / escalation 只留痕不唤醒 */
const WAKING_MAILBOX_TYPES = new Set(["question", "handoff", "dispatch"]);

/** 邮箱允许的消息类型（不做 decision_gate：审批复用现有三档流） */
const MAILBOX_TYPES = ["status", "question", "dispatch", "handoff", "worker_done", "escalation"] as const;

export class MailboxRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "events" | "tasks" | "workers">) {}

  mailboxView(row: MailboxMessageRow): MailboxMessage {
    return {
      id: row.id,
      workerId: row.worker_id,
      to: row.to_addr,
      type: row.type as MailboxMessage["type"],
      subject: row.subject,
      body: row.body,
      priority: row.priority,
      delivery: row.delivery === "immediate" ? "immediate" : "queue",
      replyTo: row.reply_to,
      requestId: row.request_id,
      state: row.state === "handled" ? "handled" : "pending",
      createdAt: row.created_at,
      handledAt: row.handled_at
    };
  }

  /** worker.ask 工具：向协调者提问（非阻塞，本轮继续；答复由协调者回复或追加指令） */
  askFromTask(taskId: string, question: string, subject?: string) {
    const task = daemonDb.getTask(taskId);
    const { messages } = this.sendMailbox({
      fromWorkerId: task?.workerId ?? null,
      to: "coordinator",
      type: "question",
      subject: subject ?? "worker 提问",
      body: question
    });
    return {
      messageId: messages[0]?.id ?? null,
      delivered: true,
      hint: "已投递到协调者邮箱；本轮不阻塞，等待答复后由协调者回复或追加指令"
    };
  }

  /** 邮箱收件人解析：coordinator | worker:<id> | @all | @idle | @worktree:<id> */
  private resolveMailboxRecipients(from: WorkerRow | null, to: string): { coordinator: boolean; workers: WorkerRow[] } {
    const addr = to.trim();
    if (addr === "coordinator") return { coordinator: true, workers: [] };
    const all = daemonDb.listWorkers({ includeReleased: false, limit: 500 });
    const scope = () => {
      const scoped = from?.run_id
        ? all.filter((w) => w.run_id === from.run_id)
        : from?.group_id
          ? all.filter((w) => w.group_id === from.group_id)
          : all;
      return scoped.filter((w) => w.id !== from?.id);
    };
    if (addr === "@all") return { coordinator: false, workers: scope() };
    if (addr === "@idle") {
      return {
        coordinator: false,
        workers: scope().filter((w) => {
          const view = this.services.workers.workerView(w);
          const busy = view.state === "running" || view.state === "queued" || view.state === "awaiting_approval";
          return !busy && view.queuedInstructions === 0;
        })
      };
    }
    if (addr.startsWith("@worktree:")) {
      const key = addr.slice("@worktree:".length).trim();
      return {
        coordinator: false,
        workers: all.filter((w) => w.id !== from?.id && (w.id === key || (w.worktree_path ?? "").endsWith(key)))
      };
    }
    if (addr.startsWith("worker:")) {
      const worker = daemonDb.getWorker(addr.slice("worker:".length).trim());
      if (!worker) throw new Error(`收件 worker 不存在: ${addr}`);
      if (worker.released_at) throw new Error(`收件 worker 已释放: ${addr}`);
      return { coordinator: false, workers: [worker] };
    }
    throw new Error(`无法解析收件地址: ${addr}`);
  }

  /**
   * 投递邮箱消息（完整语义）：
   * - 收件人按地址解析，群组地址一次投递多个收件人（每个收件人一行，便于按 worker 幂等与唤醒）
   * - 幂等键 = 收件地址 + requestId
   * - immediate 对忙 / 挂起 / 已释放的收件人直接拒发
   * - 唤醒：仅 question / handoff / dispatch 会把消息体作为指令入队（source = coordinator）
   */
  sendMailbox(input: MailboxInput): { messages: MailboxMessage[]; duplicated: boolean } {
    if (!(MAILBOX_TYPES as readonly string[]).includes(input.type)) {
      throw new Error(`非法邮箱类型: ${input.type}（允许：${MAILBOX_TYPES.join(" / ")}）`);
    }
    const from: WorkerRow | null = input.fromWorkerId ? (daemonDb.getWorker(input.fromWorkerId) ?? null) : null;
    if (input.fromWorkerId && !from) throw new Error(`发送方 worker 不存在: ${input.fromWorkerId}`);
    const delivery: "queue" | "immediate" = input.delivery === "immediate" ? "immediate" : "queue";
    const { coordinator, workers } = this.resolveMailboxRecipients(from, input.to);
    if (!coordinator && workers.length === 0) throw new Error(`没有匹配的收件人: ${input.to}`);

    const targets: { addr: string; worker: WorkerRow | null }[] = [];
    if (coordinator) targets.push({ addr: "coordinator", worker: null });
    for (const w of workers) targets.push({ addr: `worker:${w.id}`, worker: w });

    if (delivery === "immediate") {
      for (const t of targets) {
        if (!t.worker) continue;
        const view = this.services.workers.workerView(t.worker);
        if (view.state === "released") throw new Error(`immediate 投递被拒绝：${t.addr} 已释放`);
        if (view.state === "running" || view.state === "queued" || view.state === "awaiting_approval") {
          throw new Error(`immediate 投递被拒绝：${t.addr} 正在执行回合（忙 / 挂起），请改用 queue`);
        }
      }
    }

    const messages: MailboxMessage[] = [];
    let duplicated = false;
    for (const t of targets) {
      if (input.requestId) {
        const existing = daemonDb.findMailboxByRequestId(input.requestId, t.addr);
        if (existing) {
          duplicated = true;
          messages.push(this.mailboxView(existing));
          continue;
        }
      }
      const row = daemonDb.appendMailboxMessage({
        workerId: from?.id ?? null,
        to: t.addr,
        type: input.type,
        subject: input.subject ?? "",
        body: input.body ?? "",
        priority: input.priority ?? 0,
        delivery,
        requestId: input.requestId ?? null
      });
      const view = this.mailboxView(row);
      messages.push(view);
      this.services.events.emit({ type: "mailbox.message", message: view });
      if (t.worker && WAKING_MAILBOX_TYPES.has(input.type)) {
        const prompt = [`【邮箱·${input.type}】${input.subject ?? ""}`.trim(), input.body ?? ""].filter(Boolean).join("\n");
        const { instruction } = daemonDb.enqueueWorkerInstruction(t.worker.id, {
          prompt,
          source: "coordinator",
          // 幂等键绑定消息 id：同一条消息重复结算不会重复起轮
          requestId: `mail:${row.id}`,
          expertId: t.worker.bot_id ? (daemonDb.getBot(t.worker.bot_id)?.expert_id ?? null) : null
        });
        daemonDb.setWorkerFlags(t.worker.id, { paused: false });
        this.services.events.emit({
          type: "worker.instruction_queued",
          workerId: t.worker.id,
          instruction: this.services.workers.instructionView(instruction),
          position: daemonDb.countQueuedWorkerInstructions(t.worker.id)
        });
        this.services.workers.emitWorkerStatus(t.worker.id);
        void this.services.tasks.workers.continueWorkerInstructions(t.worker.id);
      }
    }
    return { messages, duplicated };
  }

  readonly routes: RpcRoutes = {
    "mailbox.send": ({ params, reply }) => {
      const result = this.sendMailbox({
        fromWorkerId: params.workerId ? String(params.workerId) : null,
        to: params.to ? String(params.to) : "coordinator",
        type: String(params.type || ""),
        subject: params.subject ? String(params.subject) : "",
        body: String(params.body || ""),
        priority: Number(params.priority || 0),
        delivery: params.delivery === "immediate" ? "immediate" : "queue",
        requestId: params.requestId ? String(params.requestId) : null
      });
      reply({ messages: result.messages, duplicated: result.duplicated });
    },
    "mailbox.check": ({ params, reply }) => {
      const messages = daemonDb.listMailboxMessages({
        to: params.to ? String(params.to) : "coordinator",
        workerId: params.workerId ? String(params.workerId) : undefined,
        pendingOnly: params.pendingOnly === true,
        limit: Number(params.limit || 200)
      });
      // 监控方只允许 peek：标记已处理只能通过 mailbox.reply（消费式 check 属于二期）
      reply({ messages: messages.map((r) => this.mailboxView(r)), ackSupported: false });
    },
    "mailbox.reply": ({ params, reply }) => {
      const original = daemonDb.getMailboxMessage(Number(params.id || 0));
      if (!original) throw new Error(`邮箱消息不存在: ${String(params.id || "")}`);
      const body = String(params.body || "").trim();
      if (!body) throw new Error("回复内容不能为空");
      daemonDb.markMailboxHandled(original.id);
      const message = daemonDb.appendMailboxMessage({
        workerId: null,
        to: original.worker_id ? `worker:${original.worker_id}` : "coordinator",
        type: "status",
        subject: `回复 #${original.id}`,
        body,
        replyTo: original.id
      });
      this.services.events.emit({ type: "mailbox.message", message: this.mailboxView(message) });
      reply({ replied: true, originalId: original.id, message: this.mailboxView(message) });
    },
    "mailbox.requestShow": ({ params, reply }) => {
      const requestId = String(params.requestId || "");
      if (!requestId) throw new Error("requestId 不能为空");
      const message = daemonDb.findMailboxByRequestId(requestId);
      if (message) {
        reply({ requestId, state: message.state === "handled" ? "completed" : "pending" });
        return;
      }
      const instruction = daemonDb.findWorkerInstructionByRequestId(requestId);
      if (instruction) {
        const done = ["done", "failed", "cancelled", "overridden"].includes(instruction.state);
        reply({ requestId, state: done ? "completed" : "pending" });
        return;
      }
      reply({ requestId, state: "absent" });
    }
  };
}
