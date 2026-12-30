import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import type { RpcContext } from "./context.js";

it("本机 RPC 绑定文件和说明，取消审批不推送，明确批准后仅向临时文件仓库执行一次", async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ocira-git-dialog-")));
  const cwd = path.join(home, "project");
  const remoteRoot = path.join(home, "local.git");
  fs.mkdirSync(cwd);
  vi.stubEnv("MYAGENT_HOME", home);
  vi.stubEnv("DAEMON_DB_PATH", path.join(home, "local.db"));
  vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(home, "no-user-config"));
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_ALLOW_PROTOCOL", "file");
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  let close = () => {};
  try {
    const { daemonDb } = await import("../../db/sqlite.js");
    close = () => { daemonDb.db.close(); };
    const { engineSettings } = await import("../../system/settings.js");
    const { createTestRuntime } = await import("../../testing/daemon-runtime.js");
    const settings = engineSettings.get();
    const fixture = { ...settings, git: { ...settings.git, allowTmpdir: true } };
    vi.spyOn(engineSettings, "get").mockReturnValue(fixture);
    const runtime = createTestRuntime();
    const routes = runtime.routes;
    const events = vi.spyOn(runtime.events, "broadcast");
    const socket = {} as WebSocket;
    async function call(name: string, params: RpcContext["params"]) {
      const reply = vi.fn();
      await routes.get(name)!({
        method: name as RpcContext["method"], params, ws: socket, remote: false, localClient: true, stdio: true,
        clientOwner: () => undefined, reply, fail: vi.fn(), notify: vi.fn()
      });
      expect(reply).toHaveBeenCalledOnce();
      return reply.mock.calls[0][0];
    }

    git("init", "-q", "-b", "main");
    git("config", "user.email", "test@example.invalid");
    git("config", "user.name", "Test");
    git("init", "--bare", "-q", remoteRoot);
    git("remote", "add", "origin", remoteRoot);
    fs.writeFileSync(path.join(cwd, "example.txt"), "initial");
    git("add", "example.txt");
    git("commit", "-q", "-m", "initial");
    fs.writeFileSync(path.join(cwd, "example.txt"), "approved local change");
    fs.writeFileSync(path.join(cwd, "scratch.txt"), "leave alone");
    daemonDb.addProject(cwd, "test");
    const target = { worktreePath: cwd, branch: "main" };
    const intent = { action: "commit", includeUntracked: true, targets: [target] };
    const preview = await call("collab.plan", { cwd, intent });
    expect(preview).toMatchObject({ ok: true, result: { action: "commit" } });
    const sealed = await call("collab.plan", { cwd, intent: { ...intent, targets: [{ ...target, message: "local change" }] } });
    expect(sealed.result.targets[0].snapshotFingerprint).toEqual(preview.result.targets[0].snapshotFingerprint);
    const commit = {
      planId: sealed.result.planId, planFingerprint: sealed.result.planFingerprint, origin: "desktop",
      targets: [{ targetKey: sealed.result.targets[0].targetKey, paths: ["example.txt"] }]
    };
    expect(await call("git.commitExecute", commit)).toMatchObject({ state: "done" });
    expect(await call("git.commitExecute", commit)).toMatchObject({ state: "done", replayed: true });
    expect(git("log", "-1", "--format=%s")).toBe("local change");
    expect(git("rev-list", "--count", "HEAD")).toBe("2");
    expect(git("status", "--porcelain")).toBe("?? scratch.txt");

    const { result: plan } = await call("git.pushPlan", { cwd, branch: "main", remote: "origin", setUpstream: true });
    const push = { origin: "desktop", planId: plan.planId, planFingerprint: plan.planFingerprint,
      targetKey: plan.targets[0].targetKey, confirmToken: plan.targets[0].secondConfirmToken };
    const pending = await call("git.pushExecute", push);
    expect(pending).toMatchObject({ ok: false, error: { code: "APPROVAL_REQUIRED" } });
    const id = pending.error.detail.approvalId;
    expect(id).toMatch(/^git_/);
    expect((await call("git.pushExecute", push)).error.detail.approvalId).toBe(id);
    expect(await call("git.approvalCancel", { approvalId: id })).toEqual({ cancelled: true });
    expect(events).toHaveBeenCalledWith(expect.objectContaining({ type: "approval.resolved", approvalId: id, approved: false }));
    expect(await call("git.pushExecute", { ...push, approvalId: id })).toMatchObject({ ok: false });
    expect(git("ls-remote", "--heads", "origin")).toBe("");
    const approvalId = (await call("git.pushExecute", push)).error.detail.approvalId;
    expect(approvalId).not.toBe(id);
    expect(await call("approval.resolve", { approvalId, approved: true })).toEqual({ resolved: true });
    expect(git("ls-remote", "--heads", "origin")).toBe("");
    const result = await call("git.pushExecute", { ...push, approvalId });
    expect(result).toMatchObject({ state: "done", targets: [{ status: "done", branch: "main", pushedCommits: 2 }] });
    expect(git("ls-remote", "--heads", "origin")).toBe(git("rev-parse", "HEAD") + "\trefs/heads/main");
    expect(await call("git.pushExecute", { ...push, approvalId })).toMatchObject({ replayed: true, operationId: result.operationId });
  } finally {
    vi.restoreAllMocks();
    close();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 45000);
