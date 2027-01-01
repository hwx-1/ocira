import { revisionProject } from "../testing/revision-project.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { launch, permissionModel } from "../testing/stdio-daemon.js";

// Only the model is scripted. Both invocations, their approvals, the edit,
// the Git transaction, and the stored terminal event come from the daemon.
it.skipIf(process.platform !== "darwin").each(["foreground", "unpolled job", "filtered job"])(
  "settles a failed check (%s) followed by a formatter and test on the final Git tree", async mode => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ocira-revision-")));
    const workspace = path.join(root, "repository");
    const home = path.join(root, "state");
    fs.mkdirSync(home);
    const { git, base } = revisionProject(workspace, home);
    const filtered = mode === "filtered job";
    const commands = [
      "ls -ld node_modules && npm run lint 2>&1",
      "npm run lint -- --fix && node --test \\\n  proof.test.mjs 2>&1"
    ].map(command => filtered ? command + " | tail -30" : command);
    const model = "revision-checks";
    let index = 0;
    let proceed!: () => void;
    const firstExit = new Promise<void>(resolve => { proceed = resolve; });
    const background = mode !== "foreground";
    const { relay, connect } = permissionModel(model, async () => {
      // The host sees the exit. The agent never calls job.status or job.output.
      if (index === 1 && background) await firstExit;
      const command = commands[index++];
      if (command) return { name: "pty_execCommand", arguments: JSON.stringify({ command, background: background && index === 1 }) };
    }, () => "已修复 report.md 的格式，并运行了测试。");
    const app = launch(home, "single");
    try {
      await connect(app);
      await app.rpc("settings.update", { patch: { sandbox: { networkMode: "off" }, approval: { policy: "always" } } });
      const { taskId } = await app.rpc("task.start", { workspace, isolation: "worktree", preferredModelId: model, strict: true,
        prompt: "修复 report.md 的格式问题并测试。" });
      let cursor = 0;
      for (const command of commands) {
        const approval = await app.wait(taskId, "approval.required", "pty.execCommand", cursor);
        expect(approval).toMatchObject({ payload: { command: filtered ? "set -o pipefail; " + command : command } });
        cursor = app.cursor();
        await app.rpc("approval.resolve", { approvalId: approval.approvalId, approved: true });
        if (background && command === commands[0]) {
          expect(await app.wait(taskId, "job.finished")).toMatchObject({ status: "failed", exitCode: 1 });
          proceed();
        }
      }
      await app.wait(taskId, "task.finished");
      const replay = (await app.rpc("task.events", { taskId })).events;
      const finish = replay.at(-1).event;
      expect(finish).toMatchObject({ type: "task.finished", status: "completed", delivery: "task_branch", checks: [
        { status: "failed", superseded: true, exitCode: 1, digest: expect.any(String) },
        { status: "passed", exitCode: 0, digest: expect.any(String) }
      ] });
      expect(Boolean(finish.checks[0].jobId)).toBe(background);
      expect(finish.checks[0].digest).not.toBe(finish.checks[1].digest);
      expect(JSON.stringify(finish.checks)).not.toContain("proof.test.mjs");
      expect(finish.commitSha).not.toBe(base);
      expect(git("diff", "--name-only", base, finish.commitSha)).toBe("report.md");
      expect(git("rev-parse", "HEAD")).toBe(base);
      expect(fs.readFileSync(path.join(workspace, "report.md"), "utf8")).toBe("    report  \n");
    } finally {
      proceed();
      await app.stop();
      relay.closeAllConnections();
      relay.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

it.skipIf(process.platform !== "darwin").each([0, 1])(
  "returns a local background check's real exit to the model and preserves the same receipt at settlement (exit %i)",
  async exitCode => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ocira-job-")));
    const workspace = path.join(root, "ordinary");
    const home = path.join(root, "state");
    fs.mkdirSync(workspace);
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(workspace, "proof.test.mjs"), [
      'import test from "node:test";',
      'test("receipt proof", () => {',
      exitCode ? '  throw new Error("deliberate failure");' : '  console.log("checked");',
      '});'
    ].join("\n"));
    const command = "node --test proof.test.mjs";
    const model = "job-check";
    let requests = 0;
    let observed: { jobId: string; output: string; exitCode: number; status: string } | undefined;
    const { relay, connect } = permissionModel(model, async last => {
      if (++requests === 1) return { name: "pty_execCommand", arguments: JSON.stringify({ command, background: true }) };
      if (last.role === "tool") observed = JSON.parse(last.content);
    }, () => observed?.exitCode === undefined ? "等待进程退出。" : "已执行完毕，退出码 " + observed.exitCode + "。");
    const app = launch(home);
    try {
      await connect(app);
      await app.rpc("settings.update", { patch: { sandbox: { networkMode: "off" }, approval: { policy: "always" } } });
      const { taskId } = await app.rpc("task.start", {
        workspace, preferredModelId: model, autoWorkflow: true, strict: true,
        prompt: "执行 node --test proof.test.mjs，报告实际退出码。"
      });
      const approval = await app.wait(taskId, "approval.required");
      expect(approval).toMatchObject({ actionType: "pty.execCommand", payload: { command } });
      await app.rpc("approval.resolve", { approvalId: approval.approvalId, approved: true });
      await app.wait(taskId, "task.finished");
      const events = (await app.rpc("task.events", { taskId })).events.map((row: { event: unknown }) => row.event);
      expect(events.filter((event: { type: string }) => event.type === "approval.required")).toHaveLength(1);
      expect(requests).toBe(2);
      const status = exitCode ? "failed" : "completed";
      expect(observed).toMatchObject({ status, jobId: expect.any(String), exitCode, output: expect.stringContaining("receipt proof") });
      expect(events.at(-1)).toMatchObject({ type: "task.finished", status, finalAnswer: expect.stringContaining("退出码 " + exitCode),
        checks: [{ status: exitCode ? "failed" : "passed", jobId: observed!.jobId, exitCode, digest: expect.any(String) }]
      });
    } finally {
      await app.stop();
      relay.closeAllConnections();
      relay.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30_000
);
