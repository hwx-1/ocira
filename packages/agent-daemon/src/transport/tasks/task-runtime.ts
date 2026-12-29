import { CliTasks } from "./cli-tasks.js";
import { WorkerTasks } from "./worker-tasks.js";
import { TaskState } from "./task-state.js";
import { workflowRoutes } from "./task-workflow.js";
import { ApprovalManager } from "./approval-manager.js";
import { PluginApprovals } from "./plugin-approvals.js";
import { TaskContext } from "./task-context.js";
import { DagTools } from "./dag-tools.js";
import { DagScheduler } from "./dag-scheduler.js";
import { TaskPreparation } from "./task-preparation.js";
import { TaskLifecycle } from "./task-lifecycle.js";
import { TaskReceipts } from "./task-receipts.js";
import { TaskFollowUps } from "./task-follow-ups.js";
import { TaskWorktrees } from "./task-worktrees.js";
import { RunScheduler } from "./run-scheduler.js";
import { TaskCommands } from "./task-commands.js";
import { TaskQueries } from "./task-queries.js";
import { TaskDelegation } from "./task-delegation.js";
import { TaskQueue } from "./task-queue.js";
import type { TaskHost } from "./task-host.js";
import type { TaskHandler } from "./rpc.js";

/** One runtime per daemon. Constructors only wire dependencies, start() hooks run after wiring. */
export class TaskRuntime {
  readonly state: TaskState;
  readonly approvals: ApprovalManager;
  readonly plugins: PluginApprovals;
  readonly context: TaskContext;
  readonly tools: DagTools;
  readonly dag: DagScheduler;
  readonly preparation: TaskPreparation;
  readonly lifecycle: TaskLifecycle;
  readonly receipts: TaskReceipts;
  readonly followUps: TaskFollowUps;
  readonly worktrees: TaskWorktrees;
  readonly cli: CliTasks;
  readonly workers: WorkerTasks;
  readonly runs: RunScheduler;
  readonly commands: TaskCommands;
  readonly queries: TaskQueries;
  readonly delegation: TaskDelegation;
  readonly queue: TaskQueue;
  readonly routes: ReadonlyMap<string, TaskHandler>;

  ownerChanged(previousOwner: string) {
    this.dag.clearCollaborators();
    for (const active of this.state.activeTasks.values()) {
      if (active.delegationOwner === previousOwner) {
        active.delegation?.revokeSteering();
        active.workflow = undefined;
        active.localWorkspace = false;
        active.externalOutput = false;
      }
    }
  }

  constructor(host: TaskHost) {
    this.state = new TaskState();
    this.approvals = new ApprovalManager(host, this);
    this.plugins = new PluginApprovals(host, this);
    this.context = new TaskContext(host, this);
    this.tools = new DagTools(host, this);
    this.dag = new DagScheduler(host, this);
    this.preparation = new TaskPreparation(host, this);
    this.lifecycle = new TaskLifecycle(host, this);
    this.receipts = new TaskReceipts(host, this);
    this.followUps = new TaskFollowUps(host, this);
    this.worktrees = new TaskWorktrees(host, this);
    this.cli = new CliTasks(host, this);
    this.workers = new WorkerTasks(host, this);
    this.runs = new RunScheduler(host, this.workers);
    this.commands = new TaskCommands(host, this);
    this.queries = new TaskQueries(host, this);
    this.delegation = new TaskDelegation(host, this);
    this.queue = new TaskQueue(host, this);

    const routes = new Map<string, TaskHandler>();
    for (const service of [
      { routes: workflowRoutes(this.state) },
      this.approvals,
      this.lifecycle,
      this.followUps,
      this.worktrees,
      this.runs,
      this.commands,
      this.queries,
      this.delegation,
      this.queue
    ]) {
      for (const [method, handler] of Object.entries(service.routes)) {
        if (routes.has(method)) throw new Error("Duplicate task RPC " + method);
        routes.set(method, handler);
      }
    }
    this.routes = routes;
  }

  recover() {
    this.runs.recoverRunDependencies();
    this.queue.pumpQueue();
  }
}
