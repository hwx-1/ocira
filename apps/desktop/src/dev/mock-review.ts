/** mock.html only. Mutations affect these in-memory rows, never a local repository. */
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

export function mockReview(method: string, params: Record<string, unknown>) {
  const repoRoot = String(params.cwd || "/Users/dev/projects/fitness-tracker");
  const branch = "main";
  const state = index.get(repoRoot) ?? { staged: new Set([paths[2]]), deleted: new Set<string>() };
  index.set(repoRoot, state);
  const scope = method === "worktree.fileDiff" ? "base" : String(params.scope ?? "working");
  const snapshot = ["turn", "branch", "commit", "base"].includes(scope);
  const history = createMockCollabStatus();
  if (method === "collab.status" || method === "collab.branches") {
    const status = JSON.parse(JSON.stringify(history).replaceAll("/Users/dev/ocira", repoRoot)) as typeof history;
    status.repo.name = repoRoot.split("/").pop() || "ocira";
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
  if (method === "collab.plan") return createMockCommitPlan();
  if (method === "git.mergePlan") return createMockMergePlan();
  if (method === "git.pushPlan") return createMockPushPlan();
  if (method === "git.reviewTargets") return {
    branch, upstream: "origin/main",
    branches: ["main", "origin/main", "origin/feat/mobile-search", "origin/fix/app-login-filter"].map((name, i) =>
      ({ name, ref: (i ? "refs/remotes/" : "refs/heads/") + name, remote: !!i, sha: revisions[i % 3] })),
    commits: ["修复登录后页面重定向", "更新移动端导航配置", "统一表单校验提示"].map((subject, i) =>
      ({ sha: revisions[i], timestamp: Date.now() - (i + 1) * 3600_000, subject }))
  };
  if (method === "git.prStatus") return { available: false, reason: "预览模式未安装 gh CLI", pr: null, checks: [], reviewComments: [], comments: [], failing: 0 };
  const affected = Array.isArray(params.paths) ? params.paths.map(String) : paths;
  for (const p of affected) {
    if (method === "git.stage") state.staged.add(p);
    if (method === "git.unstage") state.staged.delete(p);
    if (method === "git.discard") state.deleted.add(p);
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
  const lines = examples[i].map(l => /^[+-]/.test(l) ? l : " " + l);
  const before = lines.filter(l => l[0] !== "+").map(l => l.slice(1));
  const after = lines.filter(l => l[0] !== "-").map(l => l.slice(1));
  const start = [14, 21, 1][i];
  const prefix = Array.from({ length: start - 1 }, (_, i) => "// navigation · " + (i + 1));
  const text = (value: string[]) => value.length ? [...prefix, ...value].join("\n") + "\n" : "";
  return { repoRoot, scope, path: paths[i], status: " M", oldText: text(before), newText: text(after),
    patch: "@@ -" + start + "," + before.length + " +" + start + "," + after.length + " @@\n" + lines.join("\n") + "\n",
    binary: false, truncated: false, additions: lines.length - before.length, deletions: lines.length - after.length,
    oldLineCount: prefix.length + before.length, newLineCount: prefix.length + after.length };
}
