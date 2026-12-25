import {
  draftCommitMessage, draftPullRequest, gitChanges, gitCommit, gitDiffText, gitDiscard, gitFileDiff,
  gitPush, gitStage, gitStatus, gitUnstage, prCreate, prStatus
} from "../../git/integration.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import { routeGroup, type RpcRoutes } from "./context.js";

export class GitRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "events">) {}

  readonly routes: RpcRoutes = {
    "git.status": ({ params, reply }) => {
      reply(gitStatus(String(params.cwd || "")));
    },
    "git.changes": ({ params, reply }) => {
      const scope = params.scope === "staged" || params.scope === "base" ? params.scope : "working";
      reply(gitChanges(String(params.cwd || ""), {
        scope,
        baseRef: typeof params.baseRef === "string" ? params.baseRef : undefined
      }));
    },
    "git.fileDiff": ({ params, reply }) => {
      const scope = params.scope === "staged" || params.scope === "base" ? params.scope : "working";
      reply(gitFileDiff(String(params.cwd || ""), {
        path: String(params.path || ""),
        scope,
        baseRef: typeof params.baseRef === "string" ? params.baseRef : undefined
      }));
    },
    "git.diff": ({ params, reply }) => {
      reply({ diff: gitDiffText(String(params.cwd || "")) });
    },
    ...routeGroup(["git.stage", "git.unstage", "git.discard"], ({ method, params, reply }) => {
      const input = {
        paths: Array.isArray(params.paths) ? params.paths.map(String) : undefined,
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
    "git.commitMessage": async ({ params, reply }) => {
      const res = await draftCommitMessage(String(params.cwd || ""), typeof params.modelId === "string" ? params.modelId : undefined);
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
        draft: Boolean(params.draft)
      });
      reply(res);
    }
  };
}
