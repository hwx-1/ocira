import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { commitWorktreeChanges, createWorktree, inspectWorktreeCommit, reviewWorktree, worktreeDiff } from "./git-worktree.js";
import { checkDeliveryTree, findGitIgnoredPaths } from "./worktree-transaction.js";
import { GroupAssignmentError, readGroupPlan } from "../system/group-plan.js";
import type { BotRow } from "../db/sqlite.js";

const settings = vi.hoisted(() => ({
  worktrees: { root: "" },
  git: { branchTemplate: "task/{taskId}" },
  plugins: { allowAll: true, allowed: [], blocked: [] }
}));
vi.mock("../system/settings.js", () => ({ engineSettings: { get: () => settings } }));
vi.mock("../experts/loader.js", () => ({ expertRegistry: { getExpert: () => undefined }, hasCapability: () => true }));

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ocira git ")));
const repo = path.join(root, "repo");
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const task = (id: string) => createWorktree(repo, id);
const head = (cwd: string) => git(cwd, "rev-parse", "HEAD");

beforeAll(() => {
  for (const role of ["AUTHOR", "COMMITTER"]) {
    vi.stubEnv(`GIT_${role}_NAME`, "Ocira Test");
    vi.stubEnv(`GIT_${role}_EMAIL`, "fixture@example.invalid");
  }
  fs.mkdirSync(path.join(repo, "sub"), { recursive: true });
  git(repo, "init", "-q");
  fs.writeFileSync(path.join(repo, "sub/file.txt"), "original\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "base");
}, 30_000);

afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

// Count only Git processes launched by the daemon. Git's own helper processes and
// wall-clock times vary across operating systems and filesystems.
function measure<T>(name: string, run: () => T) {
  const trace = path.join(root, name + ".jsonl");
  const previous = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = trace.replaceAll("\\", "/");
  try {
    const result = run();
    const commands = fs.readFileSync(trace, "utf8").trim().split("\n")
      .map(line => JSON.parse(line))
      .filter(event => event.event === "start" && !event.sid.includes("/"))
      .map(event => event.argv.slice(1).join(" "));
    expect(commands.length).toBeGreaterThan(0);
    return { result, commands };
  } finally {
    if (previous === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previous;
  }
}

it("resolves a nested project and the shared Git directory in one probe", () => {
  const { result: info, commands } = measure("create", () => createWorktree(path.join(repo, "sub"), "nested"));
  expect(path.resolve(info.repoRoot)).toBe(repo);
  expect(info.worktreePath).toBe(path.join(repo, ".git", "myagent-worktrees", "nested"));
  expect(info.baseRef).toBe(head(repo));
  expect(commands.length, commands.join("\n")).toBeLessThanOrEqual(2);
  const linked = createWorktree(path.join(info.worktreePath, "sub"), "linked");
  expect(path.dirname(linked.worktreePath)).toBe(path.dirname(info.worktreePath));
  expect(linked.baseRef).toBe(head(info.worktreePath));
}, 30_000);

it("keeps Tauri verification out of Vite's denied Git metadata without moving other tasks", () => {
  const native = path.join(root, "desktop project");
  const app = path.join(native, "apps", "desktop");
  fs.mkdirSync(path.join(app, "src-tauri"), { recursive: true });
  fs.writeFileSync(path.join(app, "src-tauri", "tauri.conf.json"), "{}");
  fs.writeFileSync(path.join(app, "vite.config.ts"), "export default {};");
  git(native, "init", "-q");
  git(native, "add", ".");
  git(native, "commit", "-qm", "base");
  const review = (id: string) => createWorktree(native, id, undefined, undefined, true);
  const first = review("native-review");
  const second = review("native-review-next");
  expect(first.worktreePath.split(path.sep)).not.toContain(".git");
  expect(path.dirname(first.worktreePath)).toBe(path.dirname(second.worktreePath));
  expect(head(first.worktreePath)).toBe(head(native));
  expect(createWorktree(native, "ordinary").worktreePath).toBe(path.join(native, ".git", "myagent-worktrees", "ordinary"));
  settings.worktrees.root = path.join(root, "explicit-review");
  try {
    expect(review("explicit").worktreePath).toBe(path.join(settings.worktrees.root, "explicit"));
  } finally { settings.worktrees.root = ""; }
}, 30_000);

it("preserves non-repo and unborn HEAD errors and honors the configured root", () => {
  const empty = path.join(root, "empty");
  fs.mkdirSync(empty);
  expect(() => createWorktree(empty, "no-git")).toThrow(/不是 Git 仓库/);
  git(empty, "init", "-q");
  expect(() => createWorktree(empty, "unborn")).toThrow(/初始提交/);
  settings.worktrees.root = path.join(root, "custom");
  try {
    expect(task("custom").worktreePath).toBe(path.join(settings.worktrees.root, "custom"));
  } finally {
    settings.worktrees.root = "";
  }
}, 30_000);

it.skipIf(process.platform === "win32")("区分 Git 工具链异常和非仓库，不把系统路径写进群聊", () => {
  const bin = path.join(root, "broken-git");
  fs.mkdirSync(bin);
  const previous = process.env.PATH;
  try {
    process.env.PATH = bin;
    expect(() => task("missing-git")).toThrow(/找不到 Git/);
    fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh
echo "xcrun: error: unable to load libxcrun (/private/secret)" >&2
exit 1
`, { mode: 0o700 });
    expect(() => task("wrong-arch")).toThrow(/^macOS 无法启动 Git[^/]*芯片匹配。$/);
  } finally {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  }
});

it("persists a clean revision and validates it without repeating the snapshot and diff", () => {
  const info = task("clean");
  const reviewed = reviewWorktree(info);
  const prepare = vi.fn(() => "operation");
  const { result, commands } = measure("settle", () =>
    commitWorktreeChanges(info, "empty", { id: "attempt", reviewed, prepare }));
  expect(prepare).toHaveBeenCalledExactlyOnceWith(reviewed, false);
  expect(result).toEqual({ commitSha: info.baseRef, hasChanges: false, changedFiles: 0, diffStat: "" });
  expect(inspectWorktreeCommit(info, reviewed, "operation")).toEqual(result);
  expect(commands.length, commands.join("\n")).toBeLessThanOrEqual(9);
}, 30_000);

it.each(["untracked", "staged", "branch", "commit"] as const)(
  "rejects %s drift while recording clean intent without overwriting the index", drift => {
    const info = task(drift);
    const cwd = info.worktreePath;
    const reviewed = reviewWorktree(info);
    const prepare = () => {
      if (drift === "branch") git(cwd, "checkout", "-qb", "another-branch");
      if (drift === "commit") git(cwd, "commit", "--allow-empty", "-qm", "unrelated", "-m", "Ocira-Operation: operation");
      if (drift === "untracked") fs.writeFileSync(path.join(cwd, "later.txt"), "after review\n");
      if (drift === "staged") {
        const file = path.join(cwd, "sub/file.txt");
        fs.writeFileSync(file, "keep staged\n");
        git(cwd, "add", "sub/file.txt");
        fs.writeFileSync(file, "original\n");
      }
      return "operation";
    };
    expect(() => commitWorktreeChanges(info, "empty", { id: "attempt", reviewed, prepare })).toThrow();
    expect(git(cwd, "diff", "--cached", "--name-only")).toBe(drift === "staged" ? "sub/file.txt" : "");
    if (drift === "untracked") expect(git(cwd, "status", "--porcelain")).toBe("?? later.txt");
    if (drift === "staged") expect(git(cwd, "show", ":sub/file.txt")).toBe("keep staged");
  }, 30_000
);

it.each(["content", "index", "branch", "untracked"] as const)(
  "does not stage an existing draft if %s changes during prepare", drift => {
    const info = task("draft-" + drift);
    const cwd = info.worktreePath;
    const file = path.join(cwd, "sub/file.txt");
    fs.writeFileSync(file, "reviewed draft\n");
    const reviewed = reviewWorktree(info);
    const prepare = () => {
      if (drift === "content") fs.writeFileSync(file, "later edit\n");
      if (drift === "branch") git(cwd, "checkout", "-qb", "draft-moved");
      if (drift === "untracked") fs.writeFileSync(path.join(cwd, "extra.txt"), "later file\n");
      if (drift === "index") {
        fs.writeFileSync(file, "preserve me\n");
        git(cwd, "add", "sub/file.txt");
        fs.writeFileSync(file, "reviewed draft\n");
      }
      return "operation";
    };
    expect(() => commitWorktreeChanges(info, "stale", { id: "attempt", reviewed, prepare })).toThrow();
    expect(head(cwd)).toBe(info.baseRef);
    expect(git(cwd, "show", ":sub/file.txt")).toBe(drift === "index" ? "preserve me" : "original");
    expect(git(cwd, "diff", "--cached", "--name-only")).toBe(drift === "index" ? "sub/file.txt" : "");
  }, 30_000
);

it("reports earlier commits when the current round has no new changes", () => {
  const info = task("prior");
  const file = path.join(info.worktreePath, "sub/file.txt");
  fs.writeFileSync(file, "changed\n");
  const first = commitWorktreeChanges(info, "first", { id: "one", prepare: () => "receipt-one" });
  expect(first).toMatchObject({ hasChanges: true, changedFiles: 1 });
  expect(first.commitSha).not.toBe(info.baseRef);
  const second = commitWorktreeChanges(info, "none", { id: "two", prepare: () => "two" });
  expect(second).toEqual(first);
  expect(second.diffStat).toContain("sub/file.txt");
}, 30_000);

it("batches ignore checks for a monorepo and links only ignored dependency directories", () => {
  const project = path.join(root, "monorepo");
  const packages = ["apps/frontend", "apps/backend", "packages/shared"];
  for (const folder of packages) {
    fs.mkdirSync(path.join(project, folder, "node_modules"), { recursive: true });
    fs.writeFileSync(path.join(project, folder, "entry.ts"), "export {};\n");
  }
  fs.writeFileSync(path.join(project, ".gitignore"), "/apps/*/node_modules/\n");
  git(project, "init", "-q");
  git(project, "add", ".");
  git(project, "commit", "-qm", "packages");
  // Creating directory symlinks may require extra privileges on Windows.
  const link = vi.spyOn(fs, "symlinkSync").mockImplementation(() => {});
  try {
    const { result, commands } = measure("ignore", () => createWorktree(project, "mono"));
    const linked = link.mock.calls.map(([, target]) => path.relative(result.worktreePath, String(target)));
    expect(linked.sort()).toEqual(["apps/backend", "apps/frontend"].map(dir => path.join(dir, "node_modules")));
    expect(commands.filter(command => command.startsWith("check-ignore"))).toHaveLength(1);
  } finally {
    link.mockRestore();
  }
}, 30_000);

it("commits draft changes manually without an attempt receipt and returns commitSha", () => {
  const info = task("manual-commit");
  fs.writeFileSync(path.join(info.worktreePath, "sub/file.txt"), "recovered draft\n");
  const res = commitWorktreeChanges(info, "myagent(manual-commit): recover draft");
  expect(res).toMatchObject({ hasChanges: true, changedFiles: 1 });
  expect(res.commitSha).toMatch(/^[a-f0-9]{40}$/);
  expect(res.commitSha).not.toBe(info.baseRef);
  expect(head(info.worktreePath)).toBe(res.commitSha);
}, 30_000);

it("self-heals stale worktree metadata via prune when recreating a removed worktree", () => {
  const stale = task("stale-meta");
  fs.rmSync(stale.worktreePath, { recursive: true, force: true });
  git(stale.repoRoot, "update-ref", "-d", `refs/heads/${stale.branch}`);
  const recreated = createWorktree(stale.repoRoot, "stale-meta");
  expect(fs.existsSync(recreated.worktreePath)).toBe(true);
  expect(recreated.branch).toBe(stale.branch);
}, 30_000);

it("commits cleanly when ignored node_modules symlinks exist in the worktree (no git add ignored-pathspec exit 1)", () => {
  const project = path.join(root, "node-symlink-repo");
  fs.mkdirSync(path.join(project, "node_modules/pkg"), { recursive: true });
  fs.mkdirSync(path.join(project, "src"), { recursive: true });
  fs.writeFileSync(path.join(project, ".gitignore"), "node_modules\nnode_modules/\n");
  fs.writeFileSync(path.join(project, "src/index.ts"), "export const v = 1;\n");
  fs.writeFileSync(path.join(project, "node_modules/pkg/index.js"), "module.exports = 1;\n");
  git(project, "init", "-q");
  git(project, "add", ".");
  git(project, "commit", "-qm", "init");

  const info = createWorktree(project, "with-nm-symlink");
  expect(git(project, "config", "--local", "--bool", "--default", "false", "extensions.worktreeConfig")).toBe("false");
  // Real worktree now contains symlinked ignored `node_modules`
  expect(fs.lstatSync(path.join(info.worktreePath, "node_modules")).isSymbolicLink()).toBe(true);

  fs.writeFileSync(path.join(info.worktreePath, "src/index.ts"), "export const v = 2;\n");
  fs.writeFileSync(path.join(info.worktreePath, "src/extra.ts"), "export const extra = true;\n");

  const reviewed = reviewWorktree(info);
  const committed = commitWorktreeChanges(info, "update src", {
    id: "attempt-nm",
    reviewed,
    prepare: () => "op-nm"
  });
  expect(committed.hasChanges).toBe(true);
  expect(committed.changedFiles).toBe(2);
  expect(committed.commitSha).toMatch(/^[a-f0-9]{40}$/);
  const committedFiles = git(info.worktreePath, "diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD").split("\n");
  expect(committedFiles.sort()).toEqual(["src/extra.ts", "src/index.ts"]);
}, 30_000);

it("settles read-only work with directory-only ignore rules without concealing other files or links", () => {
  const project = path.join(root, "directory rule");
  for (const dir of ["node_modules", "apps/测试 app/node_modules"]) {
    fs.mkdirSync(path.join(project, dir), { recursive: true });
  }
  fs.writeFileSync(path.join(project, ".gitignore"), "node_modules/\n");
  fs.writeFileSync(path.join(project, "apps/测试 app/app.ts"), "initial\n");
  git(project, "init", "-q");
  git(project, "add", ".");
  git(project, "commit", "-qm", "base");
  const info = createWorktree(project, "read-only-deps");
  const wt = info.worktreePath;
  expect(git(wt, "ls-files", "--others", "--exclude-standard")).toBe("");
  expect(git(wt, "status", "--porcelain")).toBe("");
  const gitDir = git(wt, "rev-parse", "--absolute-git-dir");
  const localExclude = path.join(gitDir, "info", "exclude");
  expect(git(wt, "config", "--path", "--get", "core.excludesFile")).toBe(localExclude);
  expect(fs.readFileSync(localExclude, "utf8")).toContain("/apps/测试 app/node_modules");
  expect(fs.readFileSync(path.join(project, ".git", "info", "exclude"), "utf8")).not.toContain("node_modules");
  expect(fs.readFileSync(path.join(project, ".gitignore"), "utf8")).toBe("node_modules/\n");
  expect(worktreeDiff(info)).toMatchObject({ hasChanges: false, changedFiles: 0, diff: "" });
  expect(commitWorktreeChanges(info, "analysis", {
    id: "read-only", prepare: (_, willCommit) => { expect(willCommit).toBe(false); return "analysis"; }
  })).toMatchObject({ commitSha: info.baseRef, hasChanges: false, changedFiles: 0 });
  fs.unlinkSync(path.join(wt, "node_modules"));
  fs.symlinkSync(root, path.join(wt, "node_modules"), "dir");
  expect(worktreeDiff(info)).toMatchObject({ hasChanges: true, changedFiles: 1 });
  expect(() => reviewWorktree(info)).toThrow(/软链/);
  fs.unlinkSync(path.join(wt, "node_modules"));
  fs.writeFileSync(path.join(wt, "node_modules"), "user data");
  fs.writeFileSync(path.join(wt, "draft.md"), "draft");
  fs.writeFileSync(path.join(wt, "apps/测试 app/app.ts"), "modified");
  expect(worktreeDiff(info).changedFiles).toBe(3);
  expect(head(wt)).toBe(info.baseRef);
}, 30_000);

it("binds literal excludes to one checkout, preserving inherited rules and sibling visibility", () => {
  const project = path.join(root, "private-excludes");
  const name = "apps/a[b]/node_modules";
  const custom = path.join(root, "ignore project");
  fs.mkdirSync(path.join(project, name), { recursive: true });
  fs.writeFileSync(path.join(project, ".gitignore"), "node_modules/\n");
  fs.writeFileSync(path.join(project, "apps/a[b]/source.ts"), "initial\n");
  fs.writeFileSync(custom, "*.cache");
  git(project, "init", "-q");
  git(project, "config", "--local", "core.excludesFile", custom);
  git(project, "add", ".");
  git(project, "commit", "-qm", "base");
  const sibling = path.join(root, "sibling");
  git(project, "worktree", "add", "-q", "--detach", sibling, "HEAD");
  const { worktreePath: wt } = createWorktree(project, "literal-private");
  expect(fs.lstatSync(path.join(wt, name)).isSymbolicLink()).toBe(true);
  fs.writeFileSync(path.join(wt, "test.cache"), "ignored");
  expect(git(wt, "status", "--porcelain")).toBe("");
  fs.mkdirSync(path.join(wt, "apps/ab"), { recursive: true });
  fs.writeFileSync(path.join(wt, "apps/ab/node_modules"), "unrelated");
  expect(git(wt, "ls-files", "--others", "--exclude-standard")).toBe("apps/ab/node_modules");
  fs.symlinkSync(path.join(project, name), path.join(sibling, name), "dir");
  expect(git(sibling, "ls-files", "--others", "--exclude-standard")).toBe(name);
  for (const dir of [project, sibling]) expect(git(dir, "config", "--get", "core.excludesFile")).toBe(custom);
  expect(fs.readFileSync(custom, "utf8")).toBe("*.cache");
}, 30_000);

it("leaves no phantom link ownership when dormant worktree overrides prevent a private exclude", () => {
  const project = path.join(root, "dormant");
  fs.mkdirSync(path.join(project, "node_modules"), { recursive: true });
  fs.writeFileSync(path.join(project, ".gitignore"), "node_modules/\n");
  git(project, "init", "-q");
  git(project, "add", ".");
  git(project, "commit", "-qm", "base");
  const dormant = path.join(project, ".git", "config.worktree");
  fs.writeFileSync(dormant, "[core]\n\tignorecase = true\n");
  const configPath = path.join(project, ".git", "config");
  const before = fs.readFileSync(configPath);
  const { worktreePath: wt } = createWorktree(project, "dormant");
  const metadata = path.join(git(wt, "rev-parse", "--absolute-git-dir"), "info");
  expect(fs.existsSync(path.join(wt, "node_modules"))).toBe(false);
  expect(fs.existsSync(path.join(metadata, "ocira-dependency-links.json"))).toBe(false);
  expect(fs.existsSync(path.join(metadata, "exclude"))).toBe(false);
  expect(fs.readFileSync(configPath)).toEqual(before);
  fs.writeFileSync(path.join(wt, "node_modules"), "user data");
  expect(git(wt, "status", "--porcelain")).toBe("?? node_modules");
}, 30_000);

it("excludes unignored node_modules directories without failing staging", () => {
  const info = task("unignored-nm");
  fs.mkdirSync(path.join(info.worktreePath, "node_modules/foo"), { recursive: true });
  fs.writeFileSync(path.join(info.worktreePath, "node_modules/foo/bar.js"), "ignored\n");
  fs.writeFileSync(path.join(info.worktreePath, "sub/file.txt"), "clean change\n");

  const committed = commitWorktreeChanges(info, "clean change", {
    id: "attempt-unignored-nm",
    prepare: () => "op-unignored-nm"
  });
  expect(committed.commitSha).toMatch(/^[a-f0-9]{40}$/);
  const committedFiles = git(info.worktreePath, "diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD").split("\n");
  expect(committedFiles).toEqual(["sub/file.txt"]);
}, 30_000);

it("starts a dependent worker with both verified branches, stopping cleanly on conflict", () => {
  const before = head(repo);
  const make = (name: string, file: string, content: string) => {
    const { worktreePath } = task(name);
    fs.writeFileSync(path.join(worktreePath, file), content);
    git(worktreePath, "add", file);
    git(worktreePath, "commit", "-qm", name);
    return head(worktreePath);
  };
  const a = make("lead-a", "a.txt", "A");
  const b = make("lead-b", "b.txt", "B");
  const c = make("lead-c", "a.txt", "conflict");
  const both = createWorktree(repo, "lead-join", undefined, [a, b]);
  expect(head(both.worktreePath)).toBe(both.baseRef);
  expect(git(both.worktreePath, "show", "HEAD:a.txt")).toBe("A");
  expect(git(both.worktreePath, "show", "HEAD:b.txt")).toBe("B");
  const next = createWorktree(repo, "lead-ancestor", undefined, [a, both.baseRef, b, a]);
  expect(next.baseRef).toBe(both.baseRef);
  expect(head(next.worktreePath)).toBe(both.baseRef);
  expect(() => createWorktree(repo, "lead-conflict", undefined, [a, c])).toThrow("无法合并");
  expect(() => createWorktree(repo, "lead-untrusted", undefined, ["HEAD"])).toThrow("无法合并");
  expect(head(repo)).toBe(before);
  expect(fs.existsSync(path.join(repo, "a.txt"))).toBe(false);
}, 30_000);

it("detects gitignored delivery outputs during planning and worktree tree verification", () => {
  const project = path.join(root, "ignored-delivery");
  fs.mkdirSync(path.join(project, "docs"), { recursive: true });
  fs.writeFileSync(path.join(project, ".gitignore"), "design/\n");
  fs.writeFileSync(path.join(project, "docs/prd.md"), "# PRD\n");
  git(project, "init", "-q");
  git(project, "add", ".");
  git(project, "commit", "-qm", "init");

  expect(findGitIgnoredPaths(project, ["design/spec.md", "docs/spec.md"])).toEqual(["design/spec.md"]);
  expect(findGitIgnoredPaths(root, ["design/spec.md"])).toEqual([]);

  const makeBot = (id: string, name: string): BotRow => ({
    id, name, avatar: "B", expert_id: "", legacy_expert_id: null, persona: "", preferred_model_id: null,
    agent_runner: "builtin", reasoning_effort: "default", directory: "", project_path: project,
    enabled: 1, approval_mode: "manual", created_by: "owner", created_at: 0, updated_at: 0
  });
  const lead = makeBot("lead", "总控");
  const designer = makeBot("designer", "设计师");
  const blockedPlan = '```dispatch\n' + JSON.stringify([
    { id: "d", botId: "designer", kind: "edit", goal: "输出设计文档", work: "编写设计规范", outputs: ["design/spec.md"], dependsOn: [] }
  ]) + "\n```";
  expect(() => readGroupPlan(blockedPlan, [lead, designer], lead, project)).toThrow(GroupAssignmentError);
  expect(() => readGroupPlan(blockedPlan, [lead, designer], lead, project)).toThrow(/\.gitignore/);

  const validPlan = '```dispatch\n' + JSON.stringify([
    { id: "d", botId: "designer", kind: "edit", goal: "输出设计文档", work: "编写设计规范", outputs: ["docs/spec.md"], dependsOn: [] }
  ]) + "\n```";
  expect(readGroupPlan(validPlan, [lead, designer], lead, project)).toMatchObject([
    { botId: "designer", kind: "edit", deliveryContract: { outputs: ["docs/spec.md"] } }
  ]);

  const info = createWorktree(project, "ignored-check");
  fs.mkdirSync(path.join(info.worktreePath, "design"), { recursive: true });
  fs.writeFileSync(path.join(info.worktreePath, "design/spec.md"), "# Spec\n");
  const snapshot = reviewWorktree(info);
  expect(checkDeliveryTree(info, snapshot.tree, ["design/spec.md"])).toEqual({
    outside: false,
    missing: 1,
    ignored: ["design/spec.md"]
  });
}, 30_000);
