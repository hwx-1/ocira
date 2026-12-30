/** mock.html only. Mutations affect these in-memory rows, never a local repository. */
import type { GitCommitTargetPlan, GitOperationPlan, GitPlanIntent } from "@myagent/protocol-sdk";
import { createMockCollabStatus, createMockCommitPlan, createMockMergePlan, createMockPushPlan } from "../components/git/git-collab-model";
const paths = ["src/navigation/routes.ts", "src/components/MobileMenu.tsx", "src/navigation/routes.test.ts"];
const examples = [
  ["export const routes = [", '  { path: "/", page: Home },', '-  { path: "/feed", page: Feed },',
    '-  { path: "/user", page: User },', '+  { path: "/feed", page: Activity },', '+  { path: "/profile", page: Profile },',
    "+  {", '+    path: "/mobile",', "+    page: MobileHome,", "+  },", "] as const", "", "export function getRoute(path: string) {",
    "  return routes.find(r => r.path === path)", "}"],
  ["export function MobileMenu() {", "  return (", "-    <Menu>", '-      <Item href="/" />', "-    </Menu>",
    "+    <Menu compact>", '+      <Item href="/mobile" />', '+      <Item href="/feed" />', '+      <Item href="/profile" />', "+    </Menu>", "  )", "}"],
  ['+import { getRoute } from "./routes"', "+", '+test("mobile entry", () => {', '+  expect(getRoute("/mobile")).toBeDefined()', "+})"]
];
const revisions = ["8db35a1", "c35c382", "a06d1cb"].map(sha => sha.padEnd(40, "0"));
const index = new Map<string, { staged: Set<string>; deleted: Set<string> }>();
const clean = new URLSearchParams(window.location.search).has("cleanGit");

const plans = new Map<string, GitOperationPlan>();
let sequence = 0;
let pullRequestCreated = false;
const mockQuery = new URLSearchParams(window.location.search);
const simulatedApproval = "git_preview_ticket";

function remember(plan: GitOperationPlan) {
  plan.planId = "preview-" + ++sequence;
  plan.planFingerprint = "preview-fingerprint-" + sequence;
  plans.set(plan.planId, plan);
  return plan;
}

function reviewContents(i: number) {
  const lines = examples[i].map(l => /^[+-]/.test(l) ? l : " " + l);
  const before = lines.filter(l => l[0] !== "+").map(l => l.slice(1));
  const after = lines.filter(l => l[0] !== "-").map(l => l.slice(1));
  const start = [14, 21, 1][i];
  const prefix = Array.from({ length: start - 1 }, (_, n) => "// navigation · " + (n + 1));
  const text = (value: string[]) => value.length ? [...prefix, ...value].join("\n") + "\n" : "";
  return { lines, before, after, start, prefix, oldText: text(before), newText: text(after) };
}

/** Opening a reviewed file in the editor should show the same text as its diff. */
export const mockReviewFiles = paths.map((path, i) => ({ path, content: reviewContents(i).newText }));

export function mockReview(method: string, params: Record<string, unknown>) {
  const repoRoot = String(params.cwd || "/Users/dev/projects/fitness-tracker");
  const branch = repoRoot.endsWith("worker_fe01") ? "myagent/task_fe01" : repoRoot.endsWith("codex-ui") ? "codex/ui-polish" : "main";
  const state = index.get(repoRoot) ?? { staged: new Set([paths[2]]), deleted: new Set<string>() };
  index.set(repoRoot, state);
  const scope = method === "worktree.fileDiff" ? "base" : String(params.scope ?? "working");
  const snapshot = ["turn", "branch", "commit", "base"].includes(scope);
  const history = createMockCollabStatus();
  if (method === "collab.status" || method === "collab.branches" || method === "collab.plan") {
    const status = JSON.parse(JSON.stringify(history).replaceAll("/Users/dev/ocira", repoRoot)) as typeof history;
    status.repo.name = repoRoot.split("/").pop() || "ocira";
    for (const wt of status.worktrees) {
      const current = index.get(wt.worktreePath);
      if (!current || wt.access !== "ok") continue;
      const visible = paths.filter(p => !current.deleted.has(p));
      wt.counts.staged = visible.filter(p => current.staged.has(p)).length;
      wt.counts.untracked = visible.includes(paths[2]) && !current.staged.has(paths[2]) ? 1 : 0;
      wt.counts.unstaged = visible.length - wt.counts.staged - wt.counts.untracked;
    }
    if (method === "collab.plan") {
      const intent = params.intent as GitPlanIntent;
      const targets = (intent.targets ?? []).map<GitCommitTargetPlan>(selector => {
        const wt = status.worktrees.find(row => row.worktreePath === selector.worktreePath && row.branch === selector.branch);
        if (!wt || !wt.branch || !wt.headSha) throw Error("工作树已变化");
        const local = index.get(wt.worktreePath) ?? { staged: new Set([paths[2]]), deleted: new Set<string>() };
        index.set(wt.worktreePath, local);
        const files = paths.filter(p => !local.deleted.has(p)).map<GitCommitTargetPlan["files"][number]>(path => {
          const lines = examples[paths.indexOf(path)];
          const group = local.staged.has(path) ? "staged" : path === paths[2] ? "untracked" : "modified";
          return { path, group, selected: group !== "untracked" || !!intent.includeUntracked,
            additions: lines.filter(l => l.startsWith("+")).length, deletions: lines.filter(l => l.startsWith("-")).length };
        });
        return { targetKey: "mock-" + wt.branch, worktreePath: wt.worktreePath, branch: wt.branch, source: wt.source,
          headSha: wt.headSha, indexDigest: "preview", files, fingerprint: "plan-" + wt.branch,
          snapshotFingerprint: JSON.stringify([files, !!selector.message && mockQuery.has("stalePlan")]),
          message: selector.message, requiresSecondConfirm: false };
      });
      return remember(createMockCommitPlan({ repo: status.repo, targets, message: undefined, excludes: [], requiresSecondConfirm: false }));
    }
    if (clean) {
      status.worktrees = status.worktrees.slice(0, 3);
      for (const wt of status.worktrees) {
        wt.counts = { staged: 0, unstaged: 0, untracked: 0, conflict: 0, committed: 0, unpushed: 0, behind: 0 };
        wt.busy = false;
      }
      for (const b of status.branches) b.ahead = 0;
      status.summary = { worktrees: 3, branches: status.branches.length, pendingTracked: 0, conflicts: 0, unpushedBranches: 0, inaccessible: 0 };
    }
    return method === "collab.status" ? status : { branches: status.branches, checkedAt: status.checkedAt, repoId: status.repo.repoId };
  }
  if (method === "git.mergePlan") return remember(createMockMergePlan({
    sourceBranch: String(params.sourceBranch), targetBranch: String(params.targetBranch),
    targetProtected: params.targetBranch === "main", requiresSecondConfirm: params.targetBranch === "main"
  }, { excludes: [] }));
  if (method === "git.pushPlan") return remember(createMockPushPlan({
    localBranch: String(params.branch), remoteBranch: String(params.branch), targetProtected: params.branch === "main",
    requiresSecondConfirm: true, setUpstream: !!params.setUpstream, createsRemoteBranch: true, remoteExists: false, beforeRemoteSha: null
  }, { excludes: [] }));
  if (method === "git.commitMessage") {
    const message = (params.paths as string[]).includes(paths[2]) ? "更新移动端导航并补充路由测试" : "更新移动端导航";
    return new Promise(resolve => setTimeout(() => resolve({ message }), 400));
  }
  if (method === "git.approvalCancel") return { cancelled: true };
  if (method === "git.commitExecute" || method === "git.pushExecute" || method === "git.mergeExecute") {
    const plan = plans.get(String(params.planId));
    if (!plan || plan.planFingerprint !== params.planFingerprint) throw Error("预检已失效");
    if ((plan.requiresSecondConfirm || method === "git.pushExecute") && params.approvalId !== simulatedApproval) {
      return { ok: false, error: { code: "APPROVAL_REQUIRED", message: "请在本机确认", detail: { approvalId: simulatedApproval } } };
    }
    const rows = plan.targets.map(t => {
      const selected = (params.targets as {targetKey: string; paths: string[]}[] | undefined)?.find(r => r.targetKey === t.targetKey);
      if ("files" in t && "worktreePath" in t) {
        if (!selected || !t.message) throw Error("缺少所选文件或说明");
        for (const path of selected.paths) index.get(t.worktreePath)?.deleted.add(path);
      }
      return { targetKey: t.targetKey, status: "done", retryable: false, files: selected?.paths.length,
        branch: "branch" in t ? t.branch : "localBranch" in t ? t.localBranch : t.targetBranch,
        beforeSha: revisions[1], afterSha: revisions[0], pushedCommits: "localBranch" in t ? t.commits.length : undefined };
    });
    plans.delete(plan.planId);
    return { operationId: "preview", planId: plan.planId, action: plan.action, state: "done",
      targets: rows, startedAt: plan.createdAt, finishedAt: Date.now() };
  }
  if (method === "git.reviewTargets") return {
    branch, upstream: "origin/main",
    branches: ["main", "origin/main", "origin/feat/mobile-search", "origin/fix/app-login-filter"].map((name, i) =>
      ({ name, ref: (i ? "refs/remotes/" : "refs/heads/") + name, remote: !!i, sha: revisions[i % 3] })),
    commits: ["修复登录后页面重定向", "更新移动端导航配置", "统一表单校验提示"].map((subject, i) =>
      ({ sha: revisions[i], timestamp: Date.now() - (i + 1) * 3600_000, subject }))
  };
  if (method === "git.prStatus" && mockQuery.has("prPreview")) return {
    available: true, preview: { branch, head: revisions[0], autoMerge: false, version: "preview" },
    pr: pullRequestCreated ? { number: 18, title: "优化移动端导航", state: "OPEN", url: "https://example.com/demo/pull/18" } : null,
    checks: [], reviewComments: [], comments: [], failing: 0
  };
  if (method === "git.prDraft") return { title: "优化移动端导航", base: branch === "main" ? "develop" : "main", body: "补充路由测试。" };
  if (method === "git.prCreate") {
    if (params.expectedVersion !== "preview" || mockQuery.has("stalePr")) throw Error("分支已改变，请重新核对后创建 PR。");
    pullRequestCreated = true;
    return { number: 18, url: "https://example.com/demo/pull/18" };
  }
  if (method === "git.prStatus") return { available: false, reason: "预览模式未安装 gh CLI", pr: null, checks: [], reviewComments: [], comments: [], failing: 0 };
  const affected = Array.isArray(params.paths) ? params.paths.map(String) : paths;
  for (const p of affected) {
    if (method === "git.stage") state.staged.add(p);
    if (method === "git.unstage") state.staged.delete(p);
    if (method === "git.discard") {
      if (params.expectedVersion !== p + ":" + state.staged.has(p)) throw Error("文件已改变");
      state.deleted.add(p);
    }
  }
  const files = paths.map((path, i) => {
    const staged = !snapshot && state.staged.has(path);
    const untracked = !snapshot && i === 2 && !staged;
    return { path, status: staged ? "M " : untracked ? "??" : " M", staged, unstaged: !staged && !untracked, untracked,
      additions: examples[i].filter(l => l.startsWith("+")).length, deletions: examples[i].filter(l => l.startsWith("-")).length };
  }).filter((f, i) => snapshot ? (scope === "turn" ? i === 0 : scope === "commit" ? i === revisions.indexOf(String(params.headRef)) : i !== 2) :
    !clean && !state.deleted.has(f.path) && (scope === "staged" ? f.staged : scope === "unstaged" ? !f.staged : true));
  const status = { repoRoot, branch, dirty: !!files.length, files, remoteUrl: "https://github.com/example/demo.git", ahead: 2, behind: 0 };
  if (method === "git.status") return status;
  if (method === "git.changes") return {
    repoRoot, branch, scope, files, totalAdditions: files.reduce((n, f) => n + f.additions, 0),
    totalDeletions: files.reduce((n, f) => n + f.deletions, 0), generatedAt: Date.now(),
    headRef: scope === "branch" ? revisions[0] : params.headRef, baseRef: scope === "branch" ? revisions[1] : params.baseRef,
    turnId: scope === "turn" ? "mock-review" : undefined
  };
  if (method === "git.stage" || method === "git.unstage" || method === "git.discard") return { ok: true, affected, status };
  const i = Math.max(0, paths.indexOf(String(params.path)));
  const { lines, before, after, start, prefix, oldText, newText } = reviewContents(i);
  return { repoRoot, scope, path: paths[i], discardVersion: scope === "working" ? paths[i] + ":" + state.staged.has(paths[i]) : undefined, status: " M", oldText, newText,
    patch: "@@ -" + start + "," + before.length + " +" + start + "," + after.length + " @@\n" + lines.join("\n") + "\n",
    binary: false, truncated: false, additions: lines.length - before.length, deletions: lines.length - after.length,
    oldLineCount: prefix.length + before.length, newLineCount: prefix.length + after.length };
}
