import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import type { GitTurnOutcome } from "@myagent/protocol-sdk";
import { testGit } from "../testing/revision-project.js";
import { launch, permissionModel, type Event } from "../testing/stdio-daemon.js";

type Approval = { approvalId: string; actionType: string; taskId: string; payload: {
  planId: string; chatSessionId?: string; message?: string; targets: { paths?: string[] }[];
  details: { branch?: string; localBranch?: string; localSha?: string; remote?: string; commits?: { sha: string }[] }[];
} };

// Separate the daemon's scratch directory from the registered project. All
// repositories, including the bare remote, live under this test's own root.
async function fixture(run: (f: ReturnType<typeof project>) => Promise<void>) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ocira-git-turn-")));
  try {
    const f = project(root);
    try {
      await f.app.rpc("project.add", { path: f.workspace });
      await run(f);
    } finally { await f.app.stop(); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

function project(root: string) {
  const home = path.join(root, "profile"), workspace = path.join(root, "project");
  const remote = path.join(root, "remote.git");
  for (const dir of [home, workspace]) fs.mkdirSync(dir);
  const git = testGit(workspace, home);
  const write = (file: string, content: string) => fs.writeFileSync(path.join(workspace, file), content);
  git("init", "-qb", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "git-test@example.invalid");
  write("app.txt", "before\n");
  git("add", "app.txt");
  git("commit", "-qm", "initial");
  const base = git("rev-parse", "HEAD");
  git("clone", "--quiet", "--bare", workspace, remote);
  git("remote", "add", "origin", remote);
  const remoteHead = (branch = "main") => testGit(remote, home)("rev-parse", "refs/heads/" + branch);
  const app = launch(home, "single", process.env.OCIRA_TEST_SIDECAR, 70_000, home);
  const approvals = async (): Promise<Approval[]> => app.rpc("approval.list", {});
  const resolve = async (a: Approval, approved = true) => {
    expect(await app.rpc("approval.resolve", { approvalId: a.approvalId, approved })).toEqual({ resolved: true });
    return "执行已审批计划 " + a.payload.planId;
  };
  const pending = async (action: string, reply: string) => {
    const items = await approvals();
    expect(items, reply).toHaveLength(1);
    expect(items[0].actionType).toBe("git." + action);
    expect(JSON.stringify(items[0].payload)).not.toContain("secondConfirmToken");
    expect(reply).toContain("执行已审批计划 " + items[0].payload.planId);
    expect(reply).not.toMatch(/secondConfirmToken|approvalId/);
    return items[0];
  };
  const chat = () => {
    let sessionId: string | undefined;
    return async (content: string, outcome?: GitTurnOutcome) => {
      const result = await app.chat({ sessionId, projectPath: sessionId ? undefined : workspace, committedTurnV1: true,
        messages: [{ role: "user", content }] });
      sessionId = result.sessionId;
      if (outcome) expect(result.gitOutcome).toBe(outcome);
      return (await app.rpc("chat.history", { sessionId })).messages.at(-1).content as string;
    };
  };
  const follow = async (taskId: string, prompt: string, outcome?: GitTurnOutcome) => {
    const after = app.cursor();
    await app.rpc("task.followUp", { taskId, prompt });
    return finish(taskId, after, outcome);
  };
  const finish = async (id: string, after: number, outcome?: GitTurnOutcome) => {
    const event = await app.wait(id, "task.finished", undefined, after) as Event & { finalAnswer: string };
    expect(event, JSON.stringify(event)).toMatchObject({ status: "completed" });
    if (outcome) expect(event).toMatchObject({ gitOutcome: outcome });
    return event.finalAnswer;
  };
  return { workspace, git, home, base, write, remoteHead, app, chat, follow, finish, pending, approvals, resolve };
}

it("聊天按实际提交重新规划推送，每一步单独审批，回放不重复提交", () =>
  fixture(async ({ write, git, base, remoteHead, chat, pending, resolve, approvals }) => {
    git("branch", "other");
    write("app.txt", "after\n");
    write("new file.txt", "new\n");
    write(".env", "excluded\n");
    const send = chat();
    const commit = await pending("commit", await send("提交推送代码含未跟踪：fix: 修复界面", "approval"));
    expect(commit.taskId).toMatch(/^git:/);
    expect(commit.payload.chatSessionId).toMatch(/^cs_/);
    expect(commit.payload.message).toBe("fix: 修复界面");
    expect(commit.payload.targets[0].paths).toEqual(["app.txt", "new file.txt"]);
    const cmd = await resolve(commit);
    expect(git("rev-parse", "HEAD")).toBe(base);
    expect(await chat()(cmd, "blocked")).toContain("PLAN_EXPIRED");
    const push = await pending("push", await send(cmd, "approval"));
    const sha = git("rev-parse", "HEAD");
    expect(sha).not.toBe(base);
    expect(git("log", "-1", "--format=%s")).toBe("fix: 修复界面");
    expect(git("ls-tree", "-r", "--name-only", "HEAD")).toBe("app.txt\nnew file.txt");
    expect(push.payload.details[0]).toMatchObject({ localBranch: "main", localSha: sha, remote: "origin" });
    expect(remoteHead()).toBe(base);
    expect(await send(cmd)).not.toContain("执行已审批计划");
    expect(await approvals()).toHaveLength(1);
    const execute = await resolve(push);
    expect(remoteHead()).toBe(base);
    expect(await send(execute, "executed")).toContain("已推送");
    expect(remoteHead()).toBe(sha);
    expect(git("rev-list", "--count", "main")).toBe("2");
    expect(git("rev-parse", "other")).toBe(base);
    expect(await approvals()).toEqual([]);
  }), 75_000);

it("项目任务完成该轮后可以继续执行，拒绝和快照变动都不能推送", () =>
  fixture(async ({ app, workspace, write, git, base, finish, follow, pending, resolve, remoteHead, approvals }) => {
    write("app.txt", "edit\n");
    write("untracked.txt", "omit\n");
    const prompt = "提交推送到远端将所有修改";
    const { taskId } = await app.rpc("task.start", { workspace, isolation: "local", autoWorkflow: true, prompt,
      modelChoice: { mode: "auto" } });
    const first = await pending("commit", await finish(taskId, 0, "approval"));
    expect((await app.rpc("task.get", { taskId })).gitOutcome).toBe("approval");
    expect(first.taskId).toBe(taskId);
    expect(first.payload.targets[0].paths).toEqual(["app.txt"]);
    expect(await follow(taskId, await resolve(first, false), "blocked")).toContain("APPROVAL_REQUIRED");
    const stale = await pending("commit", await follow(taskId, prompt));
    write("app.txt", "updated again\n");
    expect(await follow(taskId, await resolve(stale))).toContain("PLAN_STALE");
    expect(git("rev-parse", "HEAD")).toBe(base);
    const commit = await pending("commit", await follow(taskId, prompt));
    const push = await pending("push", await follow(taskId, await resolve(commit), "approval"));
    const sha = git("rev-parse", "HEAD");
    expect(sha).not.toBe(base);
    expect(git("ls-tree", "-r", "--name-only", "HEAD")).toBe("app.txt");
    expect(await follow(taskId, await resolve(push, false))).toContain("APPROVAL_REQUIRED");
    expect(remoteHead()).toBe(base);
    const retry = await pending("push", await follow(taskId, "推送代码"));
    expect(await follow(taskId, await resolve(retry), "executed")).toContain("已推送");
    expect((await app.rpc("task.list", {})).find((row: {id: string}) => row.id === taskId)?.gitOutcome).toBe("executed");
    expect(remoteHead()).toBe(sha);
    expect(await follow(taskId, "推送到远端", "reported")).toContain("无需推送");
    expect(await approvals()).toEqual([]);
  }), 75_000);

it("新建 Git 任务不依赖模型或空工作树，后续开发仍沿用隔离设置", () =>
  fixture(async ({ app, write, workspace, git, pending, resolve, base, remoteHead, finish, follow, approvals }) => {
    write("app.txt", "project change\n");
    const { taskId } = await app.rpc("task.start", { workspace, isolation: "worktree", autoWorkflow: true,
      modelChoice: { mode: "auto" }, prompt: "帮我提交并推送到远端" });
    const commit = await pending("commit", await finish(taskId, 0));
    expect(commit.payload.details[0].branch).toBe("main");
    const push = await pending("push", await follow(taskId, await resolve(commit)));
    expect(remoteHead()).toBe(base);
    expect(await follow(taskId, await resolve(push))).toContain("已推送");
    expect(remoteHead()).toBe(git("rev-parse", "main"));
    expect(git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
    expect(await approvals()).toEqual([]);
    await expect(app.rpc("task.followUp", { taskId, prompt: "写一个文档" })).rejects.toThrow(/没有可用的模型/);
    const model = "after-git";
    const { relay, connect } = permissionModel(model, async last => last.role === "tool" ? undefined : {
      name: "fs_writeFile", arguments: JSON.stringify({ filePath: "isolated.txt", newContent: "change", reason: "创建文件" })
    });
    try {
      await connect(app);
      await app.rpc("settings.update", { patch: { approval: { policy: "always" } } });
      const after = app.cursor();
      await app.rpc("task.followUp", { taskId, prompt: "写入 isolated.txt。", preferredModelId: model, strict: true });
      const edit = await app.wait(taskId, "approval.required", "fs.writeFile", after);
      await app.rpc("approval.resolve", { approvalId: edit.approvalId, approved: true });
      await finish(taskId, after);
      const task = await app.rpc("task.get", { taskId });
      expect(task.worktreeState).toBe("active");
      expect(fs.existsSync(path.join(task.worktreePath, "isolated.txt"))).toBe(true);
      expect(fs.existsSync(path.join(workspace, "isolated.txt"))).toBe(false);
    } finally { relay.close(); }
  }), 75_000);

it("只有未跟踪文件、只读策略或分支切换时不越权，先前的提交可单独申请推送", () =>
  fixture(async ({ app, write, chat, git, base, remoteHead, pending, resolve, approvals }) => {
    const send = chat();
    write("new.txt", "pending\n");
    expect(await send("提交并推送")).toContain("含未跟踪");
    expect(await approvals()).toEqual([]);
    await app.rpc("settings.update", { patch: { sandbox: { mode: "read-only" } } });
    expect(await send("提交并推送含未跟踪")).toContain("UNSUPPORTED_BY_SOURCE");
    await app.rpc("settings.update", { patch: { sandbox: { mode: "workspace-write" } } });
    const commit = await pending("commit", await send("提交代码含未跟踪"));
    expect(await send(await resolve(commit))).toContain("已提交");
    expect(remoteHead()).toBe(base);
    const push = await pending("push", await send("提交并推送"));
    git("checkout", "-qb", "switched");
    expect(await send(await resolve(push))).toContain("PLAN_STALE");
    expect(remoteHead()).toBe(base);
    expect(await approvals()).toEqual([]);
  }), 75_000);

it("没有远端时保留提交；重试使用同名上游，审批后远端更新则拒绝覆盖", () =>
  fixture(async ({ write, workspace, home, chat, git, base, remoteHead, pending, resolve, approvals }) => {
    const send = chat();
    const repo = git("remote", "get-url", "origin");
    git("remote", "remove", "origin");
    write("app.txt", "keep local\n");
    const commit = await pending("commit", await send("提交并推送", "approval"));
    const result = await send(await resolve(commit), "blocked");
    expect(result).toMatch(/已提交 main.*\n未推送。REMOTE_NOT_FOUND/);
    const sha = git("rev-parse", "main");
    expect(sha).not.toBe(base);
    expect(remoteHead()).toBe(base);
    git("remote", "add", "team", repo);
    git("fetch", "-q", "team", "main");
    git("branch", "--set-upstream-to=team/main", "main");
    // A linked dependency folder alone does not require another commit.
    fs.symlinkSync(home, path.join(workspace, "node_modules"), "dir");
    const push = await pending("push", await send("提交推送代码", "approval"));
    expect(push.payload.details[0]).toMatchObject({ localBranch: "main", localSha: sha, remote: "team" });
    const cmd = await resolve(push);
    const other = git("commit-tree", base + "^{tree}", "-p", base, "-m", "concurrent");
    git("push", "-q", "team", other + ":refs/heads/main");
    expect(await send(cmd, "blocked")).toContain("PLAN_STALE");
    expect(await send("推送代码", "blocked")).toContain("PUSH_NOT_FAST_FORWARD");
    expect(remoteHead()).toBe(other);
    expect(git("rev-parse", "main")).toBe(sha);
    expect(git("rev-list", "--count", "main")).toBe("2");
    expect(await approvals()).toEqual([]);
  }), 75_000);

it("编辑同一轮不会复用旧审批；撤回已批准的指令后不可执行", () =>
  fixture(async ({ app, workspace, write, git, base, finish, follow, pending, resolve, remoteHead, approvals }) => {
    write("app.txt", "change\n");
    const { taskId } = await app.rpc("task.start", { workspace, isolation: "worktree", autoWorkflow: true,
      modelChoice: { mode: "auto" }, prompt: "提交推送代码：旧说明" });
    const previous = await pending("commit", await finish(taskId, 0, "approval"));
    const target = async () => ({ taskId, round: 1, expectedRound: 1,
      lastSeq: (await app.rpc("task.events", { taskId, tail: 1 })).events.at(-1).seq });
    const cursor = app.cursor();
    await app.rpc("task.editTurn", { ...await target(), prompt: "提交代码：新说明" });
    const replacement = await pending("commit", await finish(taskId, cursor, "approval"));
    expect(replacement.approvalId).not.toBe(previous.approvalId);
    expect(replacement.payload.message).toBe("新说明");
    expect(await app.rpc("approval.resolve", { approvalId: previous.approvalId, approved: true })).toEqual({ resolved: false });
    const cmd = await resolve(replacement);
    await app.rpc("task.recallTurn", await target());
    expect(await follow(taskId, cmd, "blocked")).toContain("PLAN_EXPIRED");
    expect(git("rev-parse", "HEAD")).toBe(base);
    expect(remoteHead()).toBe(base);
    expect(await approvals()).toEqual([]);
  }), 75_000);

it("运行中收到提交指令时排成独立一轮，不插入模型上下文，不自动提交", () =>
  fixture(async ({ app, workspace, git, base, finish, pending, resolve, follow, remoteHead }) => {
    const model = "queued-git";
    let requests = 0;
    const { relay, connect } = permissionModel(model, async last => {
      requests++;
      if (last.role !== "tool") return { name: "fs_writeFile", arguments: JSON.stringify({
        filePath: "app.txt", newContent: "workspace edit\n", reason: "更新内容"
      }) };
    });
    try {
      await connect(app);
      await app.rpc("settings.update", { patch: { approval: { policy: "always" }, followUp: { mode: "steer" } } });
      const { taskId } = await app.rpc("task.start", { workspace, isolation: "local", preferredModelId: model,
        strict: true, prompt: "修改 app.txt。" });
      const change = await app.wait(taskId, "approval.required", "fs.writeFile");
      expect(await app.rpc("task.followUp", { taskId, prompt: "提交代码：排队操作" })).toMatchObject({ queued: true, steered: false });
      const cursor = app.cursor();
      await app.rpc("approval.resolve", { approvalId: change.approvalId, approved: true });
      const commit = await pending("commit", await finish(taskId, cursor, "approval"));
      expect(commit.payload.message).toBe("排队操作");
      expect(git("rev-parse", "HEAD")).toBe(base);
      expect(await follow(taskId, await resolve(commit), "executed")).toContain("已提交");
      expect(git("show", "HEAD:app.txt")).toBe("workspace edit");
      expect(remoteHead()).toBe(base);
      expect(requests).toBe(2);
    } finally { relay.close(); }
  }), 75_000);

it("已隔离的任务仅可提交并推送它自己的工作树，主分支和其他修改保持不变", () =>
  fixture(async ({ app, home, workspace, write, git, finish, follow, pending, resolve, remoteHead }) => {
    write(".env.example", "DEMO=placeholder\n");
    git("add", ".env.example");
    git("commit", "-qm", "published example");
    git("push", "-q", "origin", "main");
    const base = git("rev-parse", "main");
    const model = "fixture-worktree";
    let requests = 0;
    const { relay, connect } = permissionModel(model, async last => {
      requests++;
      if (last.role !== "tool") return { name: "fs_writeFile", arguments: JSON.stringify({
        filePath: "created.txt", newContent: "initial task file", reason: "创建文件"
      }) };
    });
    try {
      await connect(app);
      await app.rpc("settings.update", { patch: { approval: { policy: "always" }, worktrees: { root: path.join(home, "..", "linked") } } });
      const { taskId } = await app.rpc("task.start", { workspace, isolation: "worktree", autoWorkflow: true,
        preferredModelId: model, strict: true, prompt: "写入 created.txt。" });
      const approval = await app.wait(taskId, "approval.required", "fs.writeFile");
      await app.rpc("approval.resolve", { approvalId: approval.approvalId, approved: true });
      await finish(taskId, 0);
      const task = await app.rpc("task.get", { taskId });
      expect(task.worktreeState).toBe("active");
      const { branchName: branch, worktreePath } = task;
      expect(branch).not.toBe("main");
      const count = requests;
      fs.writeFileSync(path.join(worktreePath, "app.txt"), "only task\n");
      write("app.txt", "unrelated edit\n");
      expect(await follow(taskId, "推送 main 到 origin")).toContain("UNSUPPORTED_BY_SOURCE");
      const commit = await pending("commit", await follow(taskId, "提交并推送"));
      expect(commit.payload.details[0].branch).toBe(branch);
      const push = await pending("push", await follow(taskId, await resolve(commit)));
      expect(push.payload.details[0].localBranch).toBe(branch);
      expect(push.payload.details[0].commits).toHaveLength(2);
      expect(await follow(taskId, await resolve(push))).toContain("已推送");
      expect(remoteHead(branch)).toBe(git("rev-parse", branch));
      expect(git("show", branch + ":app.txt")).toBe("only task");
      expect(remoteHead()).toBe(base);
      expect(git("rev-parse", "main")).toBe(base);
      expect(fs.readFileSync(path.join(workspace, "app.txt"), "utf8")).toBe("unrelated edit\n");
      expect(requests).toBe(count);
    } finally { relay.close(); }
  }), 75_000);
