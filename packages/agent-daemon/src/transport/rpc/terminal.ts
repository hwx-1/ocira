import { RemotePolicy } from "../../system/remote-policy.js";
import type { WebSocket } from "ws";
import { daemonDb } from "../../db/sqlite.js";
import { PtySandboxRunner } from "../../sandbox/pty-runner.js";
import { TerminalManager } from "../../terminal/sessions.js";
import { WorkerCliRuntime } from "../../workers/cli-runtime.js";
import { BackgroundJobManager } from "../../sandbox/background-jobs.js";
import { KeepAwake } from "../../system/keep-awake.js";
import { terminalLeases } from "../../system/terminal-lease.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import type { RpcRoutes } from "./context.js";

export class TerminalRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "connections" | "events" | "tasks">) {}

  /** 远控连接 -> 已 attach 的终端 id（只向该连接推送这些终端的输出） */
  readonly remoteTerminals = new WeakMap<WebSocket, Set<string>>();
  readonly keepAwake = new KeepAwake();
  readonly ptyRunner = new PtySandboxRunner(
    (taskId, chunk, instance) => {
      this.services.events.broadcast({
        type: "pty.stdout", taskId, chunk,
        ...(instance && { sandboxId: instance.id, toolCallId: instance.toolCallId })
      });
    },
    (req, signal, confined, guardianTerminal) =>
      this.services.tasks.approvals.requestApproval(req, signal, "shell", confined, undefined, guardianTerminal)
  );
  private readonly terminals = new TerminalManager(event => this.services.events.broadcast(event));
  cliRuntime = new WorkerCliRuntime(event => this.services.events.emit(event));

  // BackgroundJobManager 构造时恢复持久化任务，推迟到整个运行时装配完成后启动。
  jobManager!: BackgroundJobManager;

  start() {
    process.on("exit", () => this.terminals.closeAll());
    process.on("exit", () => this.cliRuntime.stopAll());
    // 后台长命令 job：与任务共用防休眠引用计数
    this.jobManager = new BackgroundJobManager(
      (event) => this.services.events.broadcast(event),
      (delta) => (delta > 0 ? this.keepAwake.acquire() : this.keepAwake.release()),
      (taskId, jobId) => {
        const active = this.services.tasks.state.activeTasks.get(taskId);
        if (!active?.checks || active.controller.signal.aborted) return;
        void active.checks.jobFinished(jobId).catch(() => {
          if (!active.controller.signal.aborted) console.warn("[Jobs] 后台退出取证中断，将在交付时重新核对");
        });
      }
    );
  }

  disconnect(ws: WebSocket, pairingId?: string) {
    if (pairingId) terminalLeases.releaseAll(pairingId);
    this.remoteTerminals.delete(ws);
    // ws 模式下最后一个客户端断开：交互式终端失去宿主，统一关闭避免遗留 PTY 子进程
    if (this.services.connections.transport === "ws" && this.services.connections.clients.size === 0) this.terminals.closeAll();
  }

  readonly routes: RpcRoutes = {
    "job.list": ({ params, remote, reply }) => {
      const limit = Number(params.limit || 50);
      const policy = remote ? new RemotePolicy() : undefined;
      reply(daemonDb.listJobs(params.taskId ? String(params.taskId) : undefined, limit,
        policy ? job => policy.job(job) : undefined));
    },
    "job.output": ({ params, reply }) => {
      const res = this.jobManager.output(String(params.jobId || ""), Number(params.offset || 0), Math.min(Number(params.maxBytes || 16000), 64000));
      reply(res);
    },
    "job.kill": ({ params, reply }) => {
      const res = this.jobManager.kill(String(params.jobId || ""));
      reply(res);
    },
    "terminal.create": ({ params, reply }) => {
      const info = this.terminals.create({
        cwd: typeof params.cwd === "string" ? params.cwd : undefined,
        cols: params.cols as number | undefined,
        rows: params.rows as number | undefined,
        shell: typeof params.shell === "string" ? params.shell : undefined
      });
      reply(info);
    },
    "terminal.input": ({ params, pairingId, reply, fail }) => {
      const terminalId = String(params.terminalId || "");
      if (pairingId) {
        // 远控写入必须持有输入租约（同一时刻只允许一端写）
        if (!terminalLeases.holds(terminalId, pairingId)) {
          fail({ code: -32001, message: "未持有该终端的输入租约，请先申请" });
          return;
        }
        terminalLeases.touch(terminalId, pairingId);
      }
      const ok = this.terminals.input(terminalId, String(params.data ?? ""));
      reply({ ok });
    },
    "terminal.resize": ({ params, reply }) => {
      const ok = this.terminals.resize(String(params.terminalId || ""), Number(params.cols), Number(params.rows));
      reply({ ok });
    },
    "terminal.close": ({ params, reply }) => {
      const ok = this.terminals.close(String(params.terminalId || ""));
      reply({ ok });
    },
    "terminal.list": ({ reply }) => {
      reply({ terminals: this.terminals.list() });
    },
    "terminal.attach": ({ params, ws, remote, reply }) => {
      // 远控镜像：挂上后宿主只把该终端的输出推给这条连接，并回放最近输出快照
      const terminalId = String(params.terminalId || "");
      const info = this.terminals.info(terminalId);
      if (!info) throw new Error(`终端不存在: ${terminalId}`);
      if (remote) {
        const attached = this.remoteTerminals.get(ws) ?? new Set<string>();
        attached.add(terminalId);
        this.remoteTerminals.set(ws, attached);
      }
      const replay = this.terminals.snapshot(terminalId);
      reply({
        terminalId,
        info,
        // 移动端旧契约继续使用字符串 snapshot；桌面端用 offset 精确去重。
        snapshot: replay?.snapshot ?? "",
        snapshotOffset: replay?.offset ?? 0,
        totalChars: replay?.totalChars ?? 0
      });
    },
    "terminal.detach": ({ params, ws, pairingId, reply }) => {
      const terminalId = String(params.terminalId || "");
      this.remoteTerminals.get(ws)?.delete(terminalId);
      if (pairingId) terminalLeases.release(terminalId, pairingId);
      reply({ detached: true });
    },
    "terminal.claimInput": ({ params, pairingId, reply }) => {
      if (!pairingId) throw new Error("仅远控连接可申请输入租约");
      const terminalId = String(params.terminalId || "");
      if (!this.terminals.info(terminalId)) throw new Error(`终端不存在: ${terminalId}`);
      const result = terminalLeases.claim(terminalId, pairingId, String(params.clientId || pairingId));
      reply(result);
    },
    "terminal.releaseInput": ({ params, pairingId, reply }) => {
      const released = pairingId ? terminalLeases.release(String(params.terminalId || ""), pairingId) : false;
      reply({ released });
    }
  };
}
