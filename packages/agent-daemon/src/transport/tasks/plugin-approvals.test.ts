import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-approvals-"));
let db: typeof import("../../db/sqlite.js").daemonDb;
let engineSettings: typeof import("../../system/settings.js").engineSettings;
let beginAttempt: typeof import("../../system/task-settlement.js").beginAttempt;
let pluginRuntime: typeof import("../../plugin-runtime/manager.js").pluginRuntime;
let ApprovalManager: typeof import("./approval-manager.js").ApprovalManager;
let PluginApprovals: typeof import("./plugin-approvals.js").PluginApprovals;

beforeAll(async () => {
  vi.stubEnv("MYAGENT_HOME", home);
  vi.stubEnv("DAEMON_DB_PATH", path.join(home, "local.db"));
  vi.stubEnv("EXPERTS_DIR", path.join(home, "experts"));
  ({ daemonDb: db } = await import("../../db/sqlite.js"));
  ({ engineSettings } = await import("../../system/settings.js"));
  ({ beginAttempt } = await import("../../system/task-settlement.js"));
  ({ pluginRuntime } = await import("../../plugin-runtime/manager.js"));
  ({ ApprovalManager } = await import("./approval-manager.js"));
  ({ PluginApprovals } = await import("./plugin-approvals.js"));
});

afterAll(async () => {
  (await import("../../experts/loader.js")).expertRegistry.close();
  db?.db.close();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("PluginApprovals under never / interactive policies", () => {
  it("denies plugin MCP and process capability approvals via policy under never without hanging, and prompts desktop-only otherwise", async () => {
    const broadcasts: Array<Record<string, unknown>> = [];
    const activeTasks = new Map<string, any>();
    const host = {
      broadcast: (ev: Record<string, unknown>) => { broadcasts.push(ev); },
      emit: () => {},
      hasOnlineClients: () => true
    };
    const state = { activeTasks, delegatedSignals: new WeakMap(), pendingSubtasks: new Map() } as any;
    const approvals = new ApprovalManager(host, { state });
    const pendingApprovals = (approvals as unknown as { pendingApprovals: Map<string, { localOnly?: boolean }> }).pendingApprovals;
    new PluginApprovals(host, { approvals, state }).bind();

    const taskId = "plugin-approval-task";
    db.createTask({
      id: taskId,
      prompt: "run plugin mcp",
      workspacePath: home,
      status: "running",
      execution: { prompt: "run plugin mcp", rawPrompt: "run plugin mcp", attachmentIds: [], desktopOwner: "desktop" }
    });
    const controller = new AbortController();
    const attemptId = beginAttempt(taskId, 1);
    activeTasks.set(taskId, { controller, localWorkspace: true, attemptId, delegationOwner: "desktop" });

    const registeredSpy = vi.spyOn(pluginRuntime, "registeredMcpTools").mockReturnValue([
      {
        pluginId: "demo-plugin",
        serverName: "docs",
        name: "echo",
        qualifiedId: "mcp:demo:echo",
        modelFunctionName: "mcp_demo_echo",
        annotations: { readOnlyHint: true }
      } as any,
      {
        pluginId: "demo-plugin",
        serverName: "docs",
        name: "write_doc",
        qualifiedId: "mcp:demo:write_doc",
        modelFunctionName: "mcp_demo_write_doc",
        annotations: { readOnlyHint: false }
      } as any
    ]);

    try {
      // 1) never policy + mcpApproval = "ask" (default): both MCP tools and plugin IPC deny via policy:denied.
      for (const mode of ["workspace-write", "full-access"] as const) {
        broadcasts.length = 0;
        engineSettings.update({ sandbox: { mode, networkMode: "full" }, approval: { policy: "never", mcpApproval: "ask" } });

        const mcpDecision = await pluginRuntime.mcpApprovalHandler!({
          taskId, pluginId: "demo-plugin", serverName: "docs", toolName: "echo",
          args: { text: "hi" }, readOnly: true, round: 1, attemptId, nodeId: "n1", toolCallId: "tc1"
        });
        expect(mcpDecision).toMatchObject({ approved: false, reason: expect.stringContaining("从不询问") });
        expect(pendingApprovals.size).toBe(0);
        expect(broadcasts.some(e => e.type === "approval.required")).toBe(false);
        expect(broadcasts.some(e => e.type === "approval.resolved" && e.resolvedBy === "policy:denied")).toBe(true);

        broadcasts.length = 0;
        const ipcDecision = await pluginRuntime.processes.approvalHandler!({
          taskId, pluginId: "demo-plugin", permission: "network", summary: "fetch example", params: { url: "https://example.com" }
        });
        expect(ipcDecision).toBe(false);
        expect(pendingApprovals.size).toBe(0);
        expect(broadcasts.some(e => e.type === "approval.required")).toBe(false);
      }

      // 2) never policy + mcpApproval = "read-only": read-only MCP tool auto-allows, write MCP tool and IPC stay denied.
      engineSettings.update({ sandbox: { mode: "full-access", networkMode: "full" }, approval: { policy: "never", mcpApproval: "read-only" } });
      broadcasts.length = 0;
      const roDecision = await pluginRuntime.mcpApprovalHandler!({
        taskId, pluginId: "demo-plugin", serverName: "docs", toolName: "echo",
        args: { text: "ro" }, readOnly: true, round: 1, attemptId, nodeId: "n1", toolCallId: "tc-ro"
      });
      expect(roDecision).toBe(true);
      expect(broadcasts.some(e => e.type === "approval.resolved" && e.resolvedBy === "policy:mcp-auto")).toBe(true);
      const rwDenied = await pluginRuntime.mcpApprovalHandler!({
        taskId, pluginId: "demo-plugin", serverName: "docs", toolName: "write_doc",
        args: { text: "rw" }, readOnly: false, round: 1, attemptId, nodeId: "n1", toolCallId: "tc-rw"
      });
      expect(rwDenied).toMatchObject({ approved: false, reason: expect.stringContaining("从不询问") });

      // 3) never policy + mcpApproval = "auto": write MCP tool auto-allows, but plugin process IPC is NEVER exempted.
      engineSettings.update({ approval: { mcpApproval: "auto" } });
      const autoWrite = await pluginRuntime.mcpApprovalHandler!({
        taskId, pluginId: "demo-plugin", serverName: "docs", toolName: "write_doc",
        args: { text: "auto" }, readOnly: false, round: 1, attemptId, nodeId: "n1", toolCallId: "tc-auto"
      });
      expect(autoWrite).toBe(true);
      const autoIpc = await pluginRuntime.processes.approvalHandler!({
        taskId, pluginId: "demo-plugin", permission: "network", summary: "fetch example", params: { url: "https://example.com" }
      });
      expect(autoIpc).toBe(false);

      // 4) full-access + local-auto & workspace-write + by-risk under mcpApproval = "ask": prompts desktop-only human approval.
      for (const [mode, policy] of [["workspace-write", "by-risk"], ["full-access", "local-auto"]] as const) {
        broadcasts.length = 0;
        engineSettings.update({ sandbox: { mode, networkMode: "full" }, approval: { policy, mcpApproval: "ask" } });
        const pendingPromise = pluginRuntime.mcpApprovalHandler!({
          taskId, pluginId: "demo-plugin", serverName: "docs", toolName: "echo",
          args: { text: "ok" }, readOnly: true, round: 1, attemptId, nodeId: "n1", toolCallId: `tc-${policy}`
        });
        await vi.waitFor(() => expect(pendingApprovals.size).toBe(1));
        const [approvalId, pending] = [...pendingApprovals.entries()][0];
        expect(pending.localOnly).toBe(true);
        expect(approvals.resolveApproval(approvalId, true)).toBe(true);
        expect(await pendingPromise).toBe(true);
      }

      // 5) Granular MCP approval scopes ("server-readonly" / "tool") via approval.resolve RPC:
      //    desktop-only, enforces readOnlyMcp for server-readonly, and propagates scope to pluginRuntime!
      engineSettings.update({ sandbox: { mode: "workspace-write", networkMode: "full" }, approval: { policy: "by-risk", mcpApproval: "ask" } });
      const scopedPromise = pluginRuntime.mcpApprovalHandler!({
        taskId, pluginId: "demo-plugin", serverName: "docs", toolName: "echo",
        args: { text: "scoped" }, readOnly: true, round: 1, attemptId, nodeId: "n1", toolCallId: "tc-scoped"
      });
      await vi.waitFor(() => expect(pendingApprovals.size).toBe(1));
      const [scopedId] = [...pendingApprovals.keys()];
      // Remote caller MUST be rejected when requesting granular MCP scope.
      await expect(
        approvals.routes["approval.resolve"]!({
          method: "approval.resolve",
          params: { approvalId: scopedId, approved: true, scope: "server-readonly" },
          connection: {}, stdio: false, remote: true,
          clientOwner: () => "desktop", reply: () => {}
        } as never)
      ).rejects.toThrow(/桌面端/);
      let scopedReply: unknown;
      await approvals.routes["approval.resolve"]!({
        method: "approval.resolve",
        params: { approvalId: scopedId, approved: true, scope: "server-readonly" },
        connection: {}, stdio: true, remote: false,
        clientOwner: () => "desktop", reply: (v: unknown) => { scopedReply = v; }
      } as never);
      expect(scopedReply).toEqual({ resolved: true, scope: "server-readonly" });
      expect(await scopedPromise).toEqual({ approved: true, scope: "server-readonly" });

      // server-readonly MUST be rejected on a write MCP tool, while "tool" is allowed!
      const writePromise = pluginRuntime.mcpApprovalHandler!({
        taskId, pluginId: "demo-plugin", serverName: "docs", toolName: "write_doc",
        args: { text: "w" }, readOnly: false, round: 1, attemptId, nodeId: "n1", toolCallId: "tc-w-scoped"
      });
      await vi.waitFor(() => expect(pendingApprovals.size).toBe(1));
      const [writeId] = [...pendingApprovals.keys()];
      await expect(
        approvals.routes["approval.resolve"]!({
          method: "approval.resolve",
          params: { approvalId: writeId, approved: true, scope: "server-readonly" },
          connection: {}, stdio: true, remote: false,
          clientOwner: () => "desktop", reply: () => {}
        } as never)
      ).rejects.toThrow(/审批范围/);
      let writeReply: unknown;
      await approvals.routes["approval.resolve"]!({
        method: "approval.resolve",
        params: { approvalId: writeId, approved: true, scope: "tool" },
        connection: {}, stdio: true, remote: false,
        clientOwner: () => "desktop", reply: (v: unknown) => { writeReply = v; }
      } as never);
      expect(writeReply).toEqual({ resolved: true, scope: "tool" });
      expect(await writePromise).toEqual({ approved: true, scope: "tool" });

      // 6) Persistent SQLite MCP grants ("permanent-readonly" / "permanent-tool"):
      //    desktop-only, persisted to mcp_tool_grants, auto-allows subsequent invocations, and revocable immediately.
      const permPromise = pluginRuntime.mcpApprovalHandler!({
        taskId, pluginId: "demo-plugin", serverName: "docs", toolName: "echo",
        args: { text: "perm-1" }, readOnly: true, round: 1, attemptId, nodeId: "n1", toolCallId: "tc-perm-1"
      });
      await vi.waitFor(() => expect(pendingApprovals.size).toBe(1));
      const [permId] = [...pendingApprovals.keys()];
      // Remote caller MUST be rejected for permanent-readonly.
      await expect(
        approvals.routes["approval.resolve"]!({
          method: "approval.resolve",
          params: { approvalId: permId, approved: true, scope: "permanent-readonly" },
          connection: {}, stdio: false, remote: true,
          clientOwner: () => "desktop", reply: () => {}
        } as never)
      ).rejects.toThrow(/桌面端/);

      let permReply: unknown;
      await approvals.routes["approval.resolve"]!({
        method: "approval.resolve",
        params: { approvalId: permId, approved: true, scope: "permanent-readonly" },
        connection: {}, stdio: true, remote: false,
        clientOwner: () => "desktop", reply: (v: unknown) => { permReply = v; }
      } as never);
      expect(permReply).toEqual({ resolved: true, scope: "permanent-readonly" });
      expect(await permPromise).toEqual({ approved: true, scope: "permanent-readonly" });

      // Stored in SQLite and auto-allows subsequent read-only calls with ZERO new approval prompts!
      const rules = db.listMcpRules("desktop");
      expect(rules).toHaveLength(1);
      expect(rules[0]).toMatchObject({ serverKey: "demo-plugin", serverName: "docs", scopeKind: "server-readonly" });
      broadcasts.length = 0;
      const autoGranted = await pluginRuntime.mcpApprovalHandler!({
        taskId, pluginId: "demo-plugin", serverName: "docs", toolName: "echo",
        args: { text: "perm-2" }, readOnly: true, round: 1, attemptId, nodeId: "n1", toolCallId: "tc-perm-2"
      });
      expect(autoGranted).toBe(true);
      expect(pendingApprovals.size).toBe(0);
      expect(broadcasts.some(e => e.type === "approval.resolved" && e.resolvedBy === "policy:mcp-grant")).toBe(true);

      // Revoking immediately restores interactive approval!
      expect(db.revokeMcpRule(rules[0].id, "desktop")).toBe(true);
      expect(db.listMcpRules("desktop")).toHaveLength(0);
      const afterRevoke = pluginRuntime.mcpApprovalHandler!({
        taskId, pluginId: "demo-plugin", serverName: "docs", toolName: "echo",
        args: { text: "after-revoke" }, readOnly: true, round: 1, attemptId, nodeId: "n1", toolCallId: "tc-perm-3"
      });
      await vi.waitFor(() => expect(pendingApprovals.size).toBe(1));
      const [revokedPromptId] = [...pendingApprovals.keys()];
      expect(approvals.resolveApproval(revokedPromptId, false)).toBe(true);
      expect(await afterRevoke).toEqual({ approved: false });
    } finally {
      db.clearMcpRules("desktop");
      controller.abort();
      registeredSpy.mockRestore();
      engineSettings.reset("sandbox");
      engineSettings.reset("approval");
    }
  });
});
