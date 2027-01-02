import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { launch, permissionModel, type Event } from "../testing/stdio-daemon.js";

test("始终允许随原对话跨轮次和重启生效，撤销后恢复审批，不修改项目或全局策略", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-conversation-grant-"));
  const home = path.join(root, "profile");
  const workspace = path.join(root, "project");
  fs.mkdirSync(home);
  fs.mkdirSync(workspace);
  const model = "conversation-grants";
  let name = "first";
  const { relay, connect } = permissionModel(model, async last => {
    if (last.role === "tool") return;
    if (name === "shell") return { name: "pty_execCommand", arguments: JSON.stringify({
      command: "cat first.md second.md > combined.md", reason: "合并两个文件"
    }) };
    return { name: "fs_writeFile", arguments: JSON.stringify({
      filePath: name + ".md", newContent: name, reason: "写入测试文件"
    }) };
  });
  const launchLocal = () => launch(home, "single", process.env.OCIRA_TEST_SIDECAR);
  let app = launchLocal();
  const start = async () => (await app.rpc("task.start", {
    workspace, isolation: "local", preferredModelId: model, strict: true, prompt: "写入 " + name + ".md。"
  })).taskId as string;
  const allowed = (id: string) => app.rpc("approval.getConversation", { kind: "task", id });
  const audit = async (taskId: string) => (await app.rpc("task.events", { taskId })).events
    .map(({ event }: { event: Event }) => event).filter((e: Event) => e.type.startsWith("approval."));
  try {
    await connect(app);
    const patch = { sandbox: { mode: "workspace-write" }, approval: { policy: "always" } };
    await app.rpc("settings.update", { patch });
    const taskId = await start();
    const first = await app.wait(taskId, "approval.required", "fs.writeFile");
    expect(first).toMatchObject({ canAlwaysAllow: true });
    expect(await app.rpc("approval.list", {})).toMatchObject([{ approvalId: first.approvalId, canAlwaysAllow: true }]);
    expect(await allowed(taskId)).toEqual({ allowed: false });
    const grant = { approvalId: first.approvalId, approved: true, scope: "conversation" };
    await expect(app.rpc("approval.resolve", { ...grant, approved: false })).rejects.toThrow();
    expect(await app.rpc("approval.resolve", grant)).toEqual({ resolved: true, scope: "conversation" });
    expect(await app.wait(taskId, "task.finished")).toMatchObject({ status: "completed" });
    expect(fs.readFileSync(path.join(workspace, "first.md"), "utf8")).toBe("first");
    expect(await allowed(taskId)).toEqual({ allowed: true });
    expect(await app.rpc("approval.resolve", grant)).toEqual({ resolved: false });

    await app.stop();
    app = launchLocal();
    expect(await allowed(taskId)).toEqual({ allowed: true });
    expect((await app.rpc("settings.get", {})).settings).toMatchObject(patch);
    name = "second";
    await app.rpc("task.followUp", { taskId, prompt: "再写入 second.md。" });
    expect(await app.wait(taskId, "task.finished")).toMatchObject({ status: "completed" });
    expect(fs.readFileSync(path.join(workspace, "second.md"), "utf8")).toBe("second");
    expect(await audit(taskId)).toMatchObject([
      { type: "approval.required" },
      { type: "approval.resolved", approved: true, resolvedBy: "client:conversation" },
      { type: "approval.resolved", approved: true, auto: true, resolvedBy: "policy:conversation" }
    ]);
    expect(await app.rpc("approval.list", {})).toEqual([]);
    // The restricted desktop runner uses Seatbelt on macOS. A file grant also covers
    // a later command in this thread without changing its workspace-write profile.
    if (process.platform === "darwin") {
      name = "shell";
      const after = app.cursor();
      await app.rpc("task.followUp", { taskId, prompt: "运行终端命令合并这两个文件到 combined.md。" });
      expect(await app.wait(taskId, "task.finished", undefined, after)).toMatchObject({ status: "completed" });
      expect(fs.readFileSync(path.join(workspace, "combined.md"), "utf8")).toBe("firstsecond");
      expect((await audit(taskId)).at(-1)).toMatchObject({ approved: true, auto: true, resolvedBy: "policy:conversation" });
    }

    name = "peer";
    const peer = await start();
    const prompt = await app.wait(peer, "approval.required", "fs.writeFile");
    expect(await allowed(peer)).toEqual({ allowed: false });
    await app.rpc("approval.resolve", { approvalId: prompt.approvalId, approved: true });
    await app.wait(peer, "task.finished");
    expect(await allowed(peer)).toEqual({ allowed: false });
    expect(await allowed(taskId)).toEqual({ allowed: true });

    expect(await app.rpc("approval.revokeConversation", { kind: "task", id: taskId })).toEqual({ allowed: false });
    name = "revoked";
    const cursor = app.cursor();
    await app.rpc("task.followUp", { taskId, prompt: "写入 revoked.md。" });
    const again = await app.wait(taskId, "approval.required", "fs.writeFile", cursor);
    await app.rpc("approval.resolve", { approvalId: again.approvalId, approved: false, feedback: "不要写入" });
    await app.wait(taskId, "task.finished", undefined, cursor);
    expect(fs.existsSync(path.join(workspace, "revoked.md"))).toBe(false);
    expect(await allowed(taskId)).toEqual({ allowed: false });
  } finally {
    await app.stop();
    relay.closeAllConnections();
    relay.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 45_000);

test.skipIf(process.platform !== "darwin")(
  "沙箱优先执行受阻后可按 Codex 路线申请单次脱沙箱人工审批，仅该命令在宿主机执行且不修改全局沙箱设置",
  async () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "ocira-escalated-stdio-"));
    const home = path.join(root, "profile");
    const workspace = path.join(root, "project");
    const hostReceipt = path.join(root, "real-device-receipt.txt");
    fs.mkdirSync(home);
    fs.mkdirSync(workspace);
    const model = "escalated-host-verify";
    const hostCmd = `printf 'device-verified' > '${hostReceipt}'`;
    let attempts = 0;
    const { relay, connect } = permissionModel(model, async last => {
      if (last.role === "user") {
        attempts++;
        return { name: "pty_execCommand", arguments: JSON.stringify({ command: hostCmd, reason: "先在沙箱内尝试验证" }) };
      }
      if (last.role === "tool" && attempts === 1) {
        const text = typeof last.content === "string" ? last.content : JSON.stringify(last.content);
        if (text.includes("sandboxDenied")) {
          attempts++;
          return {
            name: "pty_execCommand",
            arguments: JSON.stringify({
              command: hostCmd,
              escalated: true,
              justification: "需要直接访问本机宿主与真机环境完成验证"
            })
          };
        }
      }
      return;
    });
    const app = launch(home, "single", process.env.OCIRA_TEST_SIDECAR);
    try {
      await connect(app);
      const patch = {
        sandbox: { mode: "workspace-write", networkMode: "off", excludeTmpdirEnvVar: true, excludeSlashTmp: true },
        approval: { policy: "workspace-auto" }
      };
      await app.rpc("settings.update", { patch });
      const { taskId } = await app.rpc("task.start", {
        workspace,
        isolation: "local",
        preferredModelId: model,
        strict: true,
        prompt: "执行真机宿主验证并回报结果。"
      }) as { taskId: string };

      // Sandboxed first attempt auto-runs under workspace-auto and hits Seatbelt -> model escalates -> manual approval required!
      const escalatedReq = await app.wait(taskId, "approval.required", "pty.execCommand") as Event & {
        canAlwaysAllow?: boolean;
        desktopOnly?: boolean;
        payload?: { escalated?: boolean; justification?: string; command?: string };
      };
      expect(escalatedReq.desktopOnly).toBe(true);
      expect(escalatedReq.canAlwaysAllow).toBeUndefined();
      expect(escalatedReq.canResumeWithFullAccess).toBeUndefined();
      expect(escalatedReq.payload).toMatchObject({
        command: hostCmd,
        escalated: true,
        justification: "需要直接访问本机宿主与真机环境完成验证"
      });
      expect(fs.existsSync(hostReceipt)).toBe(false);

      // Conversation-wide grant is rejected for escalated host execution
      await expect(app.rpc("approval.resolve", {
        approvalId: escalatedReq.approvalId,
        approved: true,
        scope: "conversation"
      })).rejects.toThrow(/不支持始终允许/);

      // Single-command human approval succeeds on host while global sandbox stays workspace-write
      expect(await app.rpc("approval.resolve", { approvalId: escalatedReq.approvalId, approved: true }))
        .toEqual({ resolved: true });
      expect(await app.wait(taskId, "task.finished")).toMatchObject({ status: "completed" });
      expect(fs.readFileSync(hostReceipt, "utf8")).toBe("device-verified");
      expect((await app.rpc("settings.get", {})).settings).toMatchObject({
        sandbox: { mode: "workspace-write" },
        approval: { policy: "workspace-auto" }
      });
    } finally {
      await app.stop();
      relay.closeAllConnections();
      relay.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
  45_000
);
