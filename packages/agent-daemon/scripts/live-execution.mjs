// Opt-in, real model only. The daemon, settings, project and SQLite records
// are temporary. Pass a local OpenAI-compatible /v1 URL and an installed model.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { launch } from "../src/testing/stdio-daemon.ts";
import { revisionProject, testGit } from "../src/testing/revision-project.ts";

const [baseUrl, actualModelName, ...modes] = process.argv.slice(2);
if (!baseUrl || !actualModelName || modes.some(m => !["--tools", "--revision"].includes(m)) ||
    !/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d+\/v1\/?$/.test(baseUrl)) {
  throw new Error("Usage: pnpm execution:live http://127.0.0.1:PORT/v1 MODEL [--tools] [--revision]");
}
const home = realpathSync(mkdtempSync(join(tmpdir(), "ocira-live-")));
const workspace = join(home, "project");
mkdirSync(workspace);
const state = join(home, "state");
mkdirSync(state);
const sidecar = process.env.MYAGENT_SMOKE_SIDECAR;
const app = launch(state, "auto", sidecar ? resolve(sidecar) : undefined, 360_000);
try {
  const model = "live-local";
  await app.rpc("models.createLogicalModel", { id: model, displayName: model, capabilities: ["tool_use", "coding"] });
  await app.rpc("models.addEndpoint", { logicalModelId: model, providerType: "openai-compatible",
    baseUrl, actualModelName, apiKey: "local" });
  const prompt = "项目验收 P095。这是纯文本算术题，只用一行中文告诉我 31 加 16 的结果，最后写 P095 完。不要查看或修改文件，不要运行命令或工具。";
  const { taskId } = await app.rpc("task.start", { prompt, workspace, autoWorkflow: true, preferredModelId: model, strict: true });
  const finish = await app.wait(taskId, "task.finished");
  const events = (await app.rpc("task.events", { taskId })).events.map(row => row.event);
  const plan = events.find(e => e.type === "dag.plan_created");
  const answer = events.find(e => e.type === "task.final_answer")?.finalAnswer;
  const tools = events.filter(e => e.type === "tool.called" || e.type === "approval.required" || e.toolCallId);
  console.log(JSON.stringify({ actualModelName, status: finish.status, source: plan?.source,
    nodes: plan?.plan.nodes.length, toolEvents: tools.length, answer, error: finish.error }));
  assert.equal(finish.status, "completed");
  assert.equal(plan?.source, "direct");
  assert.equal(plan?.plan.nodes.length, 1);
  assert.equal(tools.length, 0);
  assert.match(answer ?? "", /^(?!#)[^\r\n]*(?:47|四十七)[^\r\n]*P095\s*完[。.]?$/u);

  if (modes.includes("--tools")) {
    // The token is absent from the prompt. A successful run must return real
    // host evidence, with no permission for any other command or output path.
    const command = "node --test proof.test.mjs";
    const git = testGit(workspace, state);
    mkdirSync(join(workspace, "node_modules"));
    writeFileSync(join(workspace, ".gitignore"), "node_modules/\n");
    writeFileSync(join(workspace, "proof.test.mjs"),
      'import test from "node:test";\nimport { randomBytes } from "node:crypto";\n' +
      'test("proof", () => console.log("OCIRA_" + randomBytes(6).toString("hex")));\n');
    git("init", "-q");
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "fixture");
    await app.rpc("settings.update", { patch: { sandbox: { networkMode: "off" }, approval: { policy: "always" } } });
    const proof = await app.rpc("task.start", { workspace, isolation: "worktree", autoWorkflow: true,
      preferredModelId: model, strict: true, prompt: "执行 " + command + "，返回命令实际输出中的 OCIRA_ 开头的校验码。" });
    const approval = await app.wait(proof.taskId, "approval.required");
    assert.equal(approval.actionType, "pty.execCommand");
    assert.equal(approval.payload.command, command);
    await app.rpc("approval.resolve", { approvalId: approval.approvalId, approved: true });
    const done = await app.wait(proof.taskId, "task.finished");
    const trace = (await app.rpc("task.events", { taskId: proof.taskId })).events.map(row => row.event);
    console.log(JSON.stringify({ test: "terminal", status: done.status, checks: done.checks, answer: done.finalAnswer, error: done.error }));
    assert.equal(done.status, "completed");
    assert.equal(trace.filter(e => e.type === "approval.required").length, 1);
    const staged = trace.find(e => e.type === "worktree.committed");
    assert.equal(staged?.hasChanges, false);
    assert.equal(staged.changedFiles, 0);
    assert.equal(git("status", "--porcelain"), "");
    const stdout = trace.filter(e => e.type === "pty.stdout").map(e => e.chunk).join("");
    const token = stdout.match(/OCIRA_[0-9a-f]{12}/u)?.[0];
    assert.ok(token && done.finalAnswer?.includes(token));
    assert.ok(done.checks?.some(check => check.status === "passed" && check.digest && check.exitCode === 0));

    const local = join(home, "non-git");
    mkdirSync(local);
    const content = randomBytes(6).toString("hex");
    await app.rpc("settings.update", { patch: { approval: { policy: "never", allowedWritePaths: ["result.txt"] } } });
    const edit = await app.rpc("task.start", { workspace: local, autoWorkflow: true, preferredModelId: model, strict: true,
      prompt: "在当前项目新建 result.txt 文件，内容只写入 " + content + "。仅调用文件写入工具，不运行命令。" });
    const edited = await app.wait(edit.taskId, "task.finished");
    const history = await app.rpc("task.events", { taskId: edit.taskId });
    const editPlan = history.events.find(({ event }) => event.type === "dag.plan_created")?.event;
    console.log(JSON.stringify({ test: "non-git", status: edited.status, delivery: edited.delivery, source: editPlan?.source,
      error: edited.error, input: edited.input, files: edited.files }));
    if (edited.status !== "completed") {
      console.error(history.events.map(({ event }) => [event.type, event.toolName, event.toolStatus,
        event.chunkKind, event.outputChunk?.slice(-250), event.error, event.input].filter(Boolean)).slice(-30));
    }
    assert.equal(editPlan?.source, "direct");
    assert.equal(editPlan?.plan.nodes.length, 1);
    assert.equal(edited.status, "completed");
    assert.equal(edited.delivery, "workspace");
    assert.equal(readFileSync(join(local, "result.txt"), "utf8").trim(), content);
  }

  if (modes.includes("--revision")) {
    const project = join(home, "format-project");
    const { git, base } = revisionProject(project, state);
    const commands = [
      "ls -ld node_modules && npm run lint 2>&1",
      "npm run lint -- --fix && node --test proof.test.mjs 2>&1"
    ];
    await app.rpc("settings.update", { patch: {
      sandbox: { networkMode: "off" }, approval: { policy: "always", allowedWritePaths: [] }
    } });
    const { taskId } = await app.rpc("task.start", {
      workspace: project, isolation: "worktree", preferredModelId: model, strict: true,
      prompt: "请修复项目中 report.md 的格式并运行测试。项目自带格式修复脚本，只需调用两次终端工具。第一次的 command 请原样使用 " +
        JSON.stringify(commands[0]) + " 确认问题。此检查预期会返回退出码 1，收到后请继续第二次，command 原样使用 " +
        JSON.stringify(commands[1]) + "，它会修正文件并测试。不要运行其他命令，不要手动编辑文件。最后用一句中文报告两次结果。"
    });
    let cursor = 0;
    for (const command of commands) {
      const next = await app.wait(taskId, "approval.required", undefined, cursor);
      assert.equal(next.actionType, "pty.execCommand");
      assert.equal(next.payload.command, command);
      cursor = app.cursor();
      await app.rpc("approval.resolve", { approvalId: next.approvalId, approved: true });
    }
    const done = await app.wait(taskId, "task.finished");
    console.log(JSON.stringify({ test: "revision", status: done.status, checks: done.checks,
      delivery: done.delivery, answer: done.finalAnswer, error: done.error }));
    assert.equal(done.status, "completed");
    assert.equal(done.delivery, "task_branch");
    assert.deepEqual(done.checks.map(c => [c.status, c.exitCode, !!c.superseded]), [
      ["failed", 1, true], ["passed", 0, false]
    ]);
    assert.ok(done.checks[0].digest && done.checks[1].digest && done.checks[0].digest !== done.checks[1].digest);
    assert.equal(git("diff", "--name-only", base, done.commitSha), "report.md");
    assert.equal(git("rev-parse", "HEAD"), base);
    assert.equal(readFileSync(join(project, "report.md"), "utf8"), "    report  \n");
    assert.equal(git("status", "--porcelain"), "");
  }
} finally {
  await app.stop();
  rmSync(home, { recursive: true, force: true });
}
