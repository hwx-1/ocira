import { expect, it, vi } from "vitest";
import { RpcError } from "@myagent/protocol-sdk";
import type { GitCommitTargetPlan, GitOperationPlan } from "@myagent/protocol-sdk";
import {
  createMockCommitPlan, createMockMergePlan, createMockPushPlan, executePreviewedCommit, outcomeUnknown,
  isCommitTarget, planFingerprintOf, type GitCollabClient
} from "./git-collab-model";
import { buildInitialFiles } from "./GitPlanDrawer";
import { approvalPrompt } from "./GitPlanOverlay";

function setup() {
  const plan = createMockCommitPlan({ message: undefined });
  const targets = plan.targets.filter(isCommitTarget);
  for (const t of targets) {
    t.snapshotFingerprint = "content-" + t.targetKey;
    t.files.forEach(f => { f.selected = true; });
  }
  const rows = targets.map((t,i) => ({ targetKey: t.targetKey, message: "text-" + i, paths: [t.files[0].path] }));
  const request = { plan, targets: rows };
  const bound: GitOperationPlan = {
    ...plan, planId: "fresh", planFingerprint: "both",
    targets: targets.map((t, i) => ({ ...t, message: rows[i].message, fingerprint: "new-" + i }))
  };
  const createPlan = vi.fn().mockResolvedValue(bound);
  const executeCommit = vi.fn().mockResolvedValue({ state: "done" });
  const client = { createPlan, executeCommit } as unknown as GitCollabClient;
  return { client, targets, createPlan, executeCommit, request, bound };
}

it("preselects only paths from the reviewed range, and new files always need an opt-in", () => {
  const { request: { plan }, targets: [t] } = setup();
  expect([...buildInitialFiles(plan)[t.targetKey]]).toEqual(t.files.slice(0,2).map(f=>f.path));
  expect([...buildInitialFiles(plan, [t.files[1].path, t.files[2].path])[t.targetKey]]).toEqual([t.files[1].path]);
  expect([...buildInitialFiles(plan, [])[t.targetKey]]).toEqual([]);
});

it("binds each message to its branch and sends the aggregate fingerprint and only checked paths", async () => {
  const { request, createPlan, executeCommit, client, targets } = setup();
  await executePreviewedCommit(client, "repo", request);
  expect(createPlan).toHaveBeenCalledWith({ cwd:"repo", intent:{
    action:"commit", includeUntracked:true,
    targets:targets.map((t,i) => ({ branch:t.branch,worktreePath:t.worktreePath,message:"text-"+i }))
  } });
  expect(executeCommit).toHaveBeenCalledWith({
    planId:"fresh",planFingerprint:"both",origin:"desktop",
    targets:request.targets.map(({targetKey,paths}) => ({targetKey,paths}))
  });
  expect(() => planFingerprintOf(request.plan)).toThrow("缺少完整");
});

it.each(["changed", "missing", "different repository", "rebound text", "another branch", "expired", "expired recheck"])("never executes a %s plan", async (why) => {
  const { request, bound, client, executeCommit } = setup();
  const t = bound.targets[0] as GitCommitTargetPlan;
  if (why === "changed") t.snapshotFingerprint = "edited";
  if (why === "missing") bound.targets.pop();
  if (why === "different repository") bound.repo = { ...bound.repo, repoId:"other" };
  if (why === "rebound text") t.message = "other";
  if (why === "another branch") t.branch = "other";
  if (why === "expired") request.plan.expiresAt = 0;
  if (why === "expired recheck") bound.expiresAt = 0;
  await expect(executePreviewedCommit(client,"repo",request)).rejects.toMatchObject({ code:"PLAN_STALE" });
  expect(executeCommit).not.toHaveBeenCalled();
});

it("requests only the exact second worktree and rejects paths not in its preview", async () => {
  const { request, bound, client, createPlan, executeCommit } = setup();
  request.targets.shift();
  bound.targets.shift();
  await executePreviewedCommit(client, "repo", request);
  expect(createPlan.mock.calls[0][0].intent.targets).toHaveLength(1);
  expect(executeCommit.mock.calls[0][0].targets[0].targetKey).toBe(request.targets[0].targetKey);
  request.targets[0].paths = ["unrelated"];
  await expect(executePreviewedCommit(client,"repo",request)).rejects.toMatchObject({code:"PLAN_STALE"});
  expect(executeCommit).toHaveBeenCalledTimes(1);
});

it("approval shows the actual remote, target and direction, never a generic fallback for an unknown action", () => {
  expect(approvalPrompt(createMockCommitPlan())).toBeNull();
  expect(approvalPrompt(createMockPushPlan({remote:"work",localBranch:"feat",remoteBranch:"feat"}))?.details).toContain("feat → work/feat");
  expect(approvalPrompt(createMockMergePlan({sourceBranch:"topic",targetBranch:"main"}))?.details).toContain("topic → main");
});

it("refreshing a stale plan keeps the reviewed subset and never opts in to new content", () => {
  const { request, targets } = setup();
  const [first, second] = targets;
  first.files.push({ path: "added-later.ts", group: "modified", selected: true });
  const subset = buildInitialFiles(request.plan, undefined, [request.targets[0]]);
  expect([...subset[first.targetKey]]).toEqual([first.files[0].path]);
  expect([...subset[second.targetKey]]).toEqual([]);
});

it("distinguishes a lost write response from a request rejected before being sent", () => {
  expect(outcomeUnknown(RpcError.transport("lost connection"))).toBe(true);
  expect(outcomeUnknown(RpcError.transport("offline", undefined, false))).toBe(false);
  expect(outcomeUnknown(new RpcError(-32602, "invalid params"))).toBe(false);
  expect(outcomeUnknown({ code: "PLAN_STALE" })).toBe(false);
});
