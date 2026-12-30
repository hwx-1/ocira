import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const protocolSrcDir = path.resolve(__dirname, "../../../packages/protocol-sdk/src");
const localProtocolEntry = pathToFileURL(path.join(protocolSrcDir, "git-collab.ts")).href;

// 在 git worktree 下将 @myagent/protocol-sdk 指向本工作树源码，避免指向主仓库旧 dist
if (typeof module.registerHooks === "function") {
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@myagent/protocol-sdk") {
        return { url: localProtocolEntry, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    }
  });
}

const {
  createMockRemoteCollabStatus,
  createRemoteGitCollabAdapter,
  formatRemoteFourPartError,
  hasLocalGitWriteIntent,
  remoteFilterWorktrees,
  remoteOrphanBranches,
  summarizeRemoteReceipt
} = await import("../src/components/remote/remote-git-collab-model.ts");

test("Web 远程适配器严格走冻结 collab.*/git.*Plan/Execute 方法且永不暴露 discardExecute", async () => {
  const calls = [];
  const adapter = createRemoteGitCollabAdapter({
    async request(method, params) {
      calls.push({ method, params });
      if (method === "collab.status") return { ok: true, result: createMockRemoteCollabStatus() };
      if (method === "git.pushPlan") {
        return {
          ok: true,
          result: {
            planId: "plan_p1",
            action: "push",
            repo: createMockRemoteCollabStatus().repo,
            createdAt: Date.now(),
            expiresAt: Date.now() + 600_000,
            targets: [],
            excludes: [],
            effects: { touchesWorktree: false, createsCommit: false, leavesMachine: true, reversible: true },
            requiresSecondConfirm: false
          }
        };
      }
      return { ok: true, result: {} };
    }
  });

  const status = await adapter.getStatus("/Users/dev/ocira");
  assert.equal(status.repo.repoId, "repo_remote_001");
  assert.equal(calls[0].method, "collab.status");

  await adapter.createPushPlan({ cwd: "/Users/dev/ocira", branch: "codex/remote-panel", setUpstream: true });
  assert.equal(calls[1].method, "git.pushPlan");

  // 远程适配器上物理不存在 executeDiscard
  assert.equal("executeDiscard" in adapter, false);
});

test("五类状态筛选、不可访问工作树与无工作树分支过滤正确", () => {
  const status = createMockRemoteCollabStatus();
  assert.equal(remoteFilterWorktrees(status.worktrees, "all").length, 3);
  assert.equal(remoteFilterWorktrees(status.worktrees, "dirty").length, 2);
  assert.equal(remoteFilterWorktrees(status.worktrees, "inaccessible").length, 1);
  assert.equal(remoteFilterWorktrees(status.worktrees, "inaccessible")[0].access, "missing");

  assert.equal(remoteOrphanBranches(status.branches, "all").length, 1);
  assert.equal(remoteOrphanBranches(status.branches, "unpushed").length, 1);
  assert.equal(remoteOrphanBranches(status.branches, "dirty").length, 0);
});

test("部分失败与断线待核实回执汇总正确，绝不把 uncertain 当成可静默重试", () => {
  const partial = summarizeRemoteReceipt({
    operationId: "op_1",
    planId: "plan_1",
    action: "commit",
    state: "failed",
    targets: [
      { targetKey: "t1", status: "done", retryable: false, branch: "main", afterSha: "1234567" },
      { targetKey: "t2", status: "failed", retryable: true, branch: "codex/remote-panel", error: { code: "HOOK_FAILED", message: "lint failed" } }
    ],
    startedAt: 1,
    finishedAt: 2
  });
  assert.equal(partial.partialFailure, true);
  assert.equal(partial.done, 1);
  assert.equal(partial.failed, 1);
  assert.equal(partial.retryable.length, 1);
  assert.equal(partial.canReconcile, false);

  const uncertain = summarizeRemoteReceipt({
    operationId: "op_2",
    planId: "plan_2",
    action: "push",
    state: "uncertain",
    targets: [{ targetKey: "t3", status: "uncertain", retryable: false, branch: "codex/remote-panel" }],
    startedAt: 1
  });
  assert.equal(uncertain.canReconcile, true);
  assert.equal(uncertain.retryable.length, 0);
});

test("四段式远程错误与云端对话本地 Git 写意图识别", () => {
  const disabled = formatRemoteFourPartError({ code: "REMOTE_WRITE_DISABLED", message: "" });
  assert.match(disabled.nextStep, /允许远程 Git 写操作/);

  const nonFf = formatRemoteFourPartError({ code: "PUSH_NOT_FAST_FORWARD", message: "" });
  assert.match(nonFf.sideEffect, /--force/);

  assert.equal(hasLocalGitWriteIntent("提交所有分支修改的代码"), true);
  assert.equal(hasLocalGitWriteIntent("把 Codex 分支合并到 main"), true);
  assert.equal(hasLocalGitWriteIntent("帮我写一段快排算法"), false);
});

test("静态安全守卫：CloudTaskHistoryPanel 严格只读且 RemoteGitCollabSection 不含丢弃写操作", () => {
  const historySrc = fs.readFileSync(path.resolve(__dirname, "../src/components/CloudTaskHistoryPanel.tsx"), "utf8");
  assert.equal(historySrc.includes("git.commitExecute"), false);
  assert.equal(historySrc.includes("git.mergeExecute"), false);
  assert.equal(historySrc.includes("git.pushExecute"), false);
  assert.equal(historySrc.includes("git.discardExecute"), false);
  assert.equal(historySrc.includes('"approval.resolve"'), false);
  assert.equal(historySrc.includes("'approval.resolve'"), false);

  const remoteGitSrc = fs.readFileSync(path.resolve(__dirname, "../src/components/remote/RemoteGitCollabSection.tsx"), "utf8");
  assert.equal(remoteGitSrc.includes("git.discardExecute"), false);
  assert.equal(remoteGitSrc.includes("executeDiscard"), false);
});
