import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";

/** 远控方法白名单与项目范围负向测试；不建立真实中继连接。 */
test("remote scope enforces dispatch, approvals and projects", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-remote-scope-"));
  process.env.MYAGENT_HOME = home;
  process.env.DAEMON_DB_PATH = path.join(home, "scope.db");
  const { remoteManager } = await import("./remote.js");
  const { engineSettings } = await import("./settings.js");
  const { daemonDb } = await import("../db/sqlite.js");
  const check = (method: string, params: Record<string, unknown> = {}) =>
    (remoteManager as unknown as { checkScope: (m: string, p: Record<string, unknown>) => string | null }).checkScope(method, params);

  const project = path.join(home, "allowed");
  const other = path.join(home, "other");
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(other, { recursive: true });
  daemonDb.createTask({ id: "allowed_task", prompt: "x", workspacePath: project });
  daemonDb.createTask({ id: "other_task", prompt: "x", workspacePath: other });
  daemonDb.createApproval({ id: "approval_allowed", taskId: "allowed_task", actionType: "fs.writeFile", summary: "x", payload: {} });
  daemonDb.createApproval({ id: "approval_other", taskId: "other_task", actionType: "fs.writeFile", summary: "x", payload: {} });

  engineSettings.update({
    remote: { enabled: true, allowDispatch: true, allowApprovals: true, allowTerminal: false, allowedProjects: [project] }
  });

  assert.equal(check("task.list"), null);
  for (const method of ["task.events", "task.followUp.list", "worktree.diff", "remote.subscribe", "job.list", "usage.stats"]) {
    assert.equal(check(method, { taskId: "allowed_task" }), null);
    assert.match(check(method, { taskId: "other_task" }) ?? "", /不在远程开放范围/);
  }
  for (const method of ["git.status", "git.changes", "git.fileDiff", "git.diff", "worktree.list"]) {
    assert.match(check(method, { cwd: other }) ?? "", /不在远程开放范围/);
  }
  daemonDb.db.prepare("UPDATE tasks SET extra_roots=? WHERE id='allowed_task'").run("broken");
  assert.match(check("task.events", { taskId: "allowed_task" }) ?? "", /附加目录/);
  daemonDb.db.prepare("UPDATE tasks SET extra_roots=? WHERE id='allowed_task'").run(JSON.stringify([other]));
  assert.match(check("approval.resolve", { approvalId: "approval_allowed" }) ?? "", /不在远程开放范围/);
  daemonDb.db.prepare("UPDATE tasks SET extra_roots=NULL WHERE id='allowed_task'").run();
  assert.equal(check("task.rename", { taskId: "allowed_task" }), null);
  assert.match(check("task.rename", { taskId: "other_task" }) ?? "", /不在远程开放范围/);
  assert.match(check("task.followUp.delete", { taskId: "other_task", followUpId: 1 }) ?? "", /不在远程开放范围/);
  assert.match(check("worktree.apply", { taskId: "other_task" }) ?? "", /不在远程开放范围/);
  assert.match(check("task.start", { workspace: path.join(project, "..", "other") }) ?? "", /不在远程开放范围/);
  assert.match(check("task.start", { workspace: project, extraRoots: [other] }) ?? "", /不在远程开放范围/);
  assert.match(check("task.enqueue", { workspace: other }) ?? "", /不在远程开放范围/);
  assert.equal(check("task.enqueue", { workspace: project }), null);

  for (const method of ["task.start", "task.enqueue"]) {
    assert.match(check(method, {}) ?? "", /无法确定任务所属工作区/);
    assert.match(check(method, { workspace: "  " }) ?? "", /无法确定任务所属工作区/);
  }

  // 白名单内的 symlink 指向范围外时，按 realpath 拒绝；不存在的目录也不猜测放行。
  const linked = path.join(project, "linked-outside");
  fs.symlinkSync(other, linked, process.platform === "win32" ? "junction" : "dir");
  assert.match(check("task.start", { workspace: linked }) ?? "", /不在远程开放范围/);
  assert.match(check("task.start", { workspace: project, extraRoots: [linked] }) ?? "", /不在远程开放范围/);
  assert.match(check("task.start", { workspace: path.join(project, "missing") }) ?? "", /不存在|无法解析/);
  assert.equal(check("approval.resolve", { approvalId: "approval_allowed" }), null);
  assert.match(check("approval.resolve", { approvalId: "approval_allowed", approved: true, scope: "conversation" }) ?? "", /本机桌面端/);
  assert.match(check("approval.revokeConversation", { kind: "task", id: "allowed_task" }) ?? "", /未开放/);
  assert.match(check("approval.resolve", { approvalId: "approval_other" }) ?? "", /不在远程开放范围/);
  assert.match(check("approval.resolve", { approvalId: "missing" }) ?? "", /不存在|失效/);
  assert.match(check("task.rename", { taskId: "missing_task" }) ?? "", /不存在|失效|范围/);
  assert.equal(check("attachment.upload", {}), null);
  // 远程对话：纯文本对话不写盘照常放行，带 projectPath 时素材落盘目录必须在开放项目内。
  assert.equal(check("chat.send", {}), null);
  for (const method of ["chat.send", "task.start", "task.enqueue", "task.followUp"]) {
    assert.match(check(method, { taskId: "allowed_task", workspace: project, skillIds: ["local"] }) ?? "", /Skill/);
  }
  assert.equal(check("chat.send", { projectPath: project }), null);
  assert.match(check("chat.send", { projectPath: other }) ?? "", /不在远程开放范围/);
  for (const operation of ["export", "preview", "import", "list", "read", "delete"]) {
    assert.match(check(`project.conversations.${operation}`, { projectPath: project }) ?? "", /未开放/);
  }
  for (const operation of ["preview", "apply", "deviceResult", "undo", "receipts", "review", "dismiss", "scan", "import"]) {
    assert.match(check(`migration.${operation}`) ?? "", /未开放/);
  }
  assert.match(check("task.followUp", {}) ?? "", /工作区|taskId/);
  assert.match(check("settings.update", { patch: {} }) ?? "", /未开放/);
  assert.match(check("fs.readBatch", { paths: [path.join(project, "x")] }) ?? "", /未开放/);
  assert.match(check("fs.write", { path: path.join(project, "x") }) ?? "", /未开放/);
  assert.match(check("computer.remoteClick", { x: 1, y: 1 }) ?? "", /整机/);
  assert.match(check("terminal.list") ?? "", /终端/);

  engineSettings.update({ remote: { allowDispatch: false, allowApprovals: false } });
  assert.match(check("task.start", { workspace: project }) ?? "", /下发/);
  assert.match(check("attachment.upload", {}) ?? "", /下发/);
  assert.match(check("task.archive", { taskId: "allowed_task" }) ?? "", /下发/);
  assert.match(check("approval.resolve", {}) ?? "", /审批/);
  assert.match(check("computer.remoteScreenshot", {}) ?? "", /审批/);

  // 范围内停止类操作始终保留，避免手机无法终止跑偏任务。
  assert.equal(check("task.cancel", { taskId: "allowed_task" }), null);
  assert.match(check("task.cancel", { taskId: "other_task" }) ?? "", /不在远程开放范围/);
});
