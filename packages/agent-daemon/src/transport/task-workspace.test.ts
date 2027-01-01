import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startIsolatedDaemon, type IsolatedDaemon } from "../testing/isolated-daemon.js";

let app: IsolatedDaemon;
let project: string;
let other: string;
let base: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: project, encoding: "utf8" }).trim();

beforeAll(async () => {
  app = await startIsolatedDaemon({ env: { BOT_WEBHOOK_ENABLED: "0" } });
  project = path.join(app.workspace, "project");
  other = path.join(app.workspace, "other");
  fs.mkdirSync(project);
  fs.mkdirSync(other);
  git("init", "-q");
  git("config", "user.name", "Ocira Test");
  git("config", "user.email", "test@invalid");
  git("commit", "--allow-empty", "-qm", "base");
  base = git("rev-parse", "HEAD");
  fs.writeFileSync(path.join(project, "draft.txt"), "local draft");
}, 30_000);

afterAll(async () => { await app?.stop(); });

type Task = { id: string; workspacePath: string; isolation: string; worktreePath?: string; extraRoots: string[] };
async function enqueue(params: Record<string, unknown>) {
  const { taskId } = await app.rpc<{ taskId: string }>("task.enqueue", { prompt: "test", claimMode: "manual", ...params });
  const rows = await app.rpc<Task[]>("task.list");
  return rows.find(task => task.id === taskId)!;
}

it("defaults Git projects to local for both start and enqueue, and supports explicit worktree isolation without touching local drafts", async () => {
  const defaultQueued = await enqueue({ workspace: project });
  expect(defaultQueued.isolation).toBe("local");
  expect(defaultQueued.worktreePath).toBeFalsy();
  const defaultStarted = await app.rpc<{ taskId: string }>("task.start", { workspace: project, prompt: "test" });
  expect(defaultStarted).toMatchObject({ isolation: "local", workspacePath: project });

  const queued = await enqueue({ workspace: project, isolation: "worktree" });
  expect(queued.isolation).toBe("worktree");
  expect(queued.worktreePath).toBeFalsy(); // created only on claim
  expect(await app.rpc("task.claim", { taskId: queued.id })).toMatchObject({ claimed: true });
  const claimed = (await app.rpc<Task[]>("task.list")).find(row => row.id === queued.id)!;
  expect(claimed.worktreePath).toBeTruthy();
  expect(fs.existsSync(path.join(claimed.worktreePath!, "draft.txt"))).toBe(false);
  const started = await app.rpc<{ taskId: string }>("task.start", { workspace: project, isolation: "worktree", prompt: "test" });
  expect(started).toMatchObject({ isolation: "worktree", workspacePath: project });
  const task = (await app.rpc<Task[]>("task.list")).find(row => row.id === started.taskId)!;
  expect(task.worktreePath).toBeTruthy();
  expect(task.worktreePath).not.toBe(claimed.worktreePath);
  expect(fs.existsSync(path.join(task.worktreePath!, "draft.txt"))).toBe(false);
  expect(git("rev-parse", "HEAD")).toBe(base);
  expect(git("status", "--porcelain")).toBe("?? draft.txt");
}, 30_000);

it("keeps explicit local and non-Git projects usable, rejects invalid choices", async () => {
  expect((await enqueue({ workspace: project, isolation: "local" })).isolation).toBe("local");
  expect((await enqueue({ workspace: other })).isolation).toBe("local");
  const nested = path.join(project, "nested");
  fs.mkdirSync(nested);
  expect(await enqueue({ workspace: nested })).toMatchObject({ workspacePath: nested, isolation: "local" });
  await expect(enqueue({ workspace: nested, isolation: "worktree" })).rejects.toThrow(/根目录/);
  expect(await enqueue({ workspace: nested, isolation: "local" })).toMatchObject({ workspacePath: nested, isolation: "local" });
  await expect(enqueue({ workspace: other, isolation: "worktree" })).rejects.toThrow(/Git/);
  await expect(enqueue({ workspace: project, isolation: "typo" })).rejects.toThrow(/isolation/);
  await expect(app.rpc("task.start", { workspace: project, isolation: "typo", prompt: "test" })).rejects.toThrow(/isolation/);
});

it("uses separate app-owned directories when no project was selected", async () => {
  const first = await enqueue({});
  const second = await enqueue({ workspace: "  " });
  const { taskId } = await app.rpc<{ taskId: string }>("task.start", { prompt: "test" });
  const started = (await app.rpc<Task[]>("task.list")).find(row => row.id === taskId)!;
  for (const task of [first, second, started]) {
    expect(task.workspacePath).toBe(path.join(app.home, "workspaces", task.id));
    expect(fs.statSync(task.workspacePath).isDirectory()).toBe(true);
    expect(task.isolation).toBe("local");
  }
  await expect(enqueue({ isolation: "worktree" })).rejects.toThrow(/Git/);
});

it("requires consent for direct access to extra roots and refuses aliases of the isolated project", async () => {
  const params = { workspace: project, isolation: "worktree", extraRoots: [other] };
  await expect(enqueue(params)).rejects.toThrow(/附加目录/);
  await expect(app.rpc("task.start", { ...params, prompt: "test" })).rejects.toThrow(/附加目录/);
  const allowed = { ...params, allowLocalExtraRoots: true };
  expect((await enqueue({ ...allowed, extraRoots: [other, other] })).extraRoots).toEqual([other]);
  const alias = path.join(app.workspace, "alias");
  fs.symlinkSync(project, alias, process.platform === "win32" ? "junction" : "dir");
  for (const root of [app.workspace, alias]) {
    await expect(enqueue({ ...allowed, extraRoots: [root] })).rejects.toThrow(/重叠/);
  }
  await expect(enqueue({ ...allowed, extraRoots: [null] })).rejects.toThrow(/extraRoots/);
});

it("reads multiple desktop files with per-path errors over the daemon RPC", async () => {
  // macOS places the isolated daemon's tmpdir under a restricted system directory.
  const folder = fs.mkdtempSync(path.join(os.homedir(), ".ocira-batch-"));
  try {
    const first = path.join(folder, "one.txt"), last = path.join(folder, "two.txt");
    fs.writeFileSync(first, "first");
    fs.writeFileSync(last, "last");
    const paths = [first, path.join(folder, "missing"), last];
    expect(await app.rpc("fs.readBatch", { paths })).toMatchObject([
      { content: "first" }, { error: expect.any(String) }, { content: "last" }
    ]);
    await expect(app.rpc("fs.readBatch", { paths: [] })).rejects.toThrow(/paths/);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
