import fs from "node:fs";
import type { GitReviewRange } from "@myagent/protocol-sdk";
import { daemonDb } from "../../db/sqlite.js";
import { historySync } from "../../system/history-sync.js";
import { readCheckpoint } from "../../system/task-checkpoint.js";
import { turnChanges, turnFileDiff } from "../../git/turn-review.js";
import {
  draftCommitMessage, draftPullRequest, gitChanges, gitCommit, gitDiffText, gitDiscard, gitFileDiff,
  gitPush, gitReviewTargets, gitStage, gitStatus, gitUnstage, prCreate, prStatus
} from "../../git/integration.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import { routeGroup, type RpcContext, type RpcRoutes } from "./context.js";

function reviewRange({ params, remote, localClient }: RpcContext): GitReviewRange {
  const scope = params.scope ?? "working";
  if (scope !== "working" && scope !== "staged" && scope !== "base") {
    if (scope !== "unstaged" && scope !== "turn" && scope !== "commit" && scope !== "branch") throw Error("未知的变更范围");
    if (remote || !localClient) throw Error("请在本机桌面端查看此范围");
  }
  return { scope, baseRef: typeof params.baseRef === "string" ? params.baseRef : undefined,
    headRef: typeof params.headRef === "string" ? params.headRef : undefined };
}

function completedTurn(ctx: RpcContext, cwd: string) {
  const owner = ctx.clientOwner();
  const taskId = String(ctx.params.taskId ?? "");
  const task = owner && daemonDb.getTask(taskId);
  if (!task || !owner || task.archivedAt != null || task.untrustedEvent || !historySync.canUseTask(taskId, task.createdAt)) {
    throw Error("无法查看该任务的本地快照");
  }
  const root = task.isolation === "worktree" ? task.worktreePath : task.workspacePath;
  const round = task.round - Number(task.status === "running" || task.status === "queued");
  const point = round > 0 ? readCheckpoint(taskId, round) : undefined;
  if (!root || !cwd || fs.realpathSync(root) !== fs.realpathSync(cwd) ||
      !point || point.status !== "completed" || daemonDb.getTaskRound(taskId, round)?.desktopOwner !== owner ||
      (ctx.params.turnId != null && ctx.params.turnId !== point.attemptId)) {
    throw Error("这一轮没有可用的本地快照，请切换到「未提交」查看当前工作区。");
  }
  return { cwd: fs.realpathSync(root), owner, taskId, turnId: point.attemptId };
}

export class GitRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "events">) {}

  readonly routes: RpcRoutes = {
    "git.status": ({ params, reply }) => {
      reply(gitStatus(String(params.cwd || "")));
    },
    "git.reviewTargets": ({ params, remote, localClient, reply }) => {
      if (remote || !localClient) throw Error("请在本机桌面端选择变更范围");
      reply(gitReviewTargets(String(params.cwd || "")));
    },
    ...routeGroup(["git.changes", "git.fileDiff"], async ctx => {
      const cwd = String(ctx.params.cwd || "");
      const path = String(ctx.params.path || "");
      const range = reviewRange(ctx);
      if (range.scope === "turn") {
        const identity = completedTurn(ctx, cwd);
        const result = ctx.method === "git.changes" ? await turnChanges(identity) : await turnFileDiff(identity, path);
        // A task can be rewound, replaced or signed out while Git is reading blobs.
        if (completedTurn(ctx, cwd).turnId !== identity.turnId || ctx.clientOwner() !== identity.owner) {
          throw Error("当前轮次已变化，请重新加载");
        }
        ctx.reply(result);
        return;
      }
      ctx.reply(ctx.method === "git.changes" ? gitChanges(cwd, range) : gitFileDiff(cwd, { ...range, path }));
    }),
    "git.diff": ({ params, reply }) => {
      reply({ diff: gitDiffText(String(params.cwd || "")) });
    },
    ...routeGroup(["git.stage", "git.unstage", "git.discard"], ({ method, params, reply }) => {
      const input = {
        paths: Array.isArray(params.paths) ? params.paths.map(String) : undefined,
        ...(params.expectedVersion !== undefined ? { expectedVersion: typeof params.expectedVersion === "string" ? params.expectedVersion : "" } : {}),
        all: params.all === true
      };
      const cwd = String(params.cwd || "");
      const result = method === "git.stage"
        ? gitStage(cwd, input)
        : method === "git.unstage"
          ? gitUnstage(cwd, input)
          : gitDiscard(cwd, input);
      this.services.events.broadcast({ type: "git.changed", cwd, kind: method.slice("git.".length) });
      reply(result);
    }),
    "git.commitMessage": async ({ params, reply, remote, localClient }) => {
      const paths = params.paths;
      if (paths !== undefined && (remote || !localClient || !Array.isArray(paths) || !paths.length || paths.some(p => typeof p !== "string"))) {
        throw Error("请在本机选择要生成说明的文件");
      }
      const res = await draftCommitMessage(String(params.cwd || ""), typeof params.modelId === "string" ? params.modelId : undefined, paths);
      reply(res);
    },
    "git.commit": ({ params, reply }) => {
      const res = gitCommit(String(params.cwd || ""), String(params.message || ""), { all: params.all !== false });
      this.services.events.broadcast({ type: "git.changed", cwd: String(params.cwd || ""), kind: "commit" });
      reply(res);
    },
    "git.push": ({ params, reply }) => {
      const res = gitPush(String(params.cwd || ""), {
        remote: typeof params.remote === "string" ? params.remote : undefined,
        branch: typeof params.branch === "string" ? params.branch : undefined,
        setUpstream: params.setUpstream !== false
      });
      reply(res);
    },
    "git.prDraft": async ({ params, reply }) => {
      const res = await draftPullRequest(String(params.cwd || ""), {
        base: typeof params.base === "string" ? params.base : undefined,
        modelId: typeof params.modelId === "string" ? params.modelId : undefined
      });
      reply(res);
    },
    "git.prStatus": ({ params, reply }) => {
      const res = prStatus(String(params.cwd || ""), params.pr ? Number(params.pr) : undefined);
      reply(res);
    },
    "git.prCreate": ({ params, reply }) => {
      const res = prCreate(String(params.cwd || ""), {
        title: String(params.title || ""),
        body: String(params.body || ""),
        base: typeof params.base === "string" ? params.base : undefined,
        draft: Boolean(params.draft),
        expectedVersion: params.expectedVersion === undefined ? undefined : String(params.expectedVersion)
      });
      reply(res);
    }
  };
}
