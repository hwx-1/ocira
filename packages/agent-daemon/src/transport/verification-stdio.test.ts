import { once } from "node:events";
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { startIsolatedDaemon } from "../testing/isolated-daemon.js";
import { revisionProject } from "../testing/revision-project.js";

type Event = {
  type: string; nodeId?: string; status?: string; source?: string; failure?: { summary: string };
  plan?: { nodes: { isVerificationStep: boolean; verificationKind?: string; writePaths?: string[] }[] };
  payload?: { command?: string }; approvalId?: string; toolCallId?: string;
};

// Only model choices are scripted. Exercise a real Git diff with no filePath,
// the actual host tool catalog, approval, terminal, scheduler and SQLite replay.
it.each(["diff", "empty", ...(process.platform === "darwin" ? ["supplement"] as const : [])] as const)(
  "uses host evidence when a planner labels the summary as another test (%s)", async scenario => {
    const daemon = await startIsolatedDaemon({ transport: "stdio", executable: process.env.OCIRA_TEST_SIDECAR,
      env: { MYAGENT_ORCHESTRATOR_MODE: "auto", SANDBOX_MODE: "workspace-write" } });
    const model = "verification-test";
    const check = scenario === "supplement";
    const commands: string[] = [];
    const command = "node --test proof.test.mjs";
    const plan = { goalSummary: "检查并汇总", nodes: [
      { id: "review", title: check ? "运行项目测试" : "静态代码审查", expertId: "general-assistant",
        instruction: check ? "用 node --test proof.test.mjs 运行项目测试" : "逐行核对本次差异。", dependsOn: [],
        isVerificationStep: true, verificationKind: "code", writePaths: [] },
      { id: "report", title: "汇总结论", expertId: "general-assistant",
        instruction: check ? "汇总本次修改内容与测试结果，列出剩余风险。" : "归纳上一步的发现并给出建议。",
        dependsOn: ["review"], isVerificationStep: true, verificationKind: "code" }
    ] };
    let reviews = 0, reports = 0, sawDiff = false, sawExit = false;
    const catalogs: string[][] = [];
    const server = createServer(async (req, res) => {
      if (req.url !== "/v1/chat/completions") return void res.end('{"data":[]}');
      const chunks: Buffer[] = [];
      for await (const part of req) chunks.push(Buffer.from(part));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (!body.stream) {
        const name = body.tools?.[0]?.function.name;
        const message = name ? { role: "assistant", content: null, tool_calls: [{ id: "plan", type: "function",
          function: { name, arguments: JSON.stringify(plan) } }] } : { role: "assistant", content: JSON.stringify(plan) };
        res.setHeader("content-type", "application/json").end(JSON.stringify({ id: "plan", object: "chat.completion",
          created: 1, model, choices: [{ index: 0, message, finish_reason: name ? "tool_calls" : "stop" }] }));
        return;
      }
      const last = body.messages.at(-1);
      const report = JSON.stringify(body.messages).includes("【当前子任务目标】汇总结论");
      let call: { name: string; arguments: string } | undefined;
      if (report) reports++;
      else {
        catalogs.push((body.tools ?? []).map((t: { function: { name: string } }) => t.function.name));
        if (last.role === "tool") {
          sawDiff ||= last.content.includes("diff --git") && last.content.includes("+report");
          sawExit ||= /"exitCode":\s*0/.test(last.content);
        } else if (++reviews === 1 && !check) {
          call = { name: "git_diff", arguments: "{}" };
        } else if (check && reviews === 2) {
          commands.push(command);
          call = { name: "pty_execCommand", arguments: JSON.stringify({ command }) };
        }
      }
      const delta = call ? { tool_calls: [{ index: 0, id: "act", type: "function", function: call }] }
        : { content: report ? "汇总完成。" : check || !sawDiff ? "声称核验通过。\n[VERIFY_PASSED]" : "已审查差异，仅变更了缩进。" };
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const [part, reason] of [[{ role: "assistant" }, null], [delta, null], [{}, call ? "tool_calls" : "stop"]]) {
        res.write("data: " + JSON.stringify({ id: "s", model, created: 1, object: "chat.completion.chunk",
          choices: [{ index: 0, delta: part, finish_reason: reason }] }) + "\n\n");
      }
      res.end("data: [DONE]\n\n");
    });
    try {
      const { git } = revisionProject(daemon.workspace, daemon.home);
      if (scenario !== "empty") writeFileSync(join(daemon.workspace, "report.md"), "report\n");
      const initial = git("diff");
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const { port } = server.address() as { port: number };
      await daemon.rpc("models.createLogicalModel", { id: model, displayName: model, contextWindow: 32768,
        capabilities: ["tool_use", "coding", "reasoning"] });
      await daemon.rpc("models.addEndpoint", { logicalModelId: model, providerType: "openai-compatible",
        baseUrl: "http://127.0.0.1:" + port + "/v1", actualModelName: model, apiKey: "fixture" });
      await daemon.rpc("settings.update", { patch: { approval: { policy: "always" }, sandbox: { networkMode: "off" } } });
      const { taskId } = await daemon.rpc<{ taskId: string }>("task.start", { workspace: daemon.workspace, isolation: "local",
        prompt: check ? "分析项目变更并运行项目测试，然后汇总结果" : "只读核对图层和样式，然后给出报告",
        preferredModelId: model, autoWorkflow: true, strict: true });
      const decisions = new Set<string>();
      let events: Event[] = [];
      await expect.poll(async () => {
        events = (await daemon.rpc<{ events: { event: Event }[] }>("task.events", { taskId })).events.map(r => r.event);
        for (const e of events) {
          if (e.type !== "approval.required" || !e.approvalId || decisions.has(e.approvalId)) continue;
          decisions.add(e.approvalId);
          await daemon.rpc("approval.resolve", { approvalId: e.approvalId, approved: check && e.payload?.command === command });
        }
        return events.some(e => e.type === "task.finished");
      }, { timeout: 12_000 }).toBe(true);
      const end = events.find(e => e.type === "task.finished");
      expect(end?.status, JSON.stringify(end)).toBe(scenario === "empty" ? "failed" : "completed");
      if (scenario === "empty") expect(end?.failure?.summary).toContain("静态核查缺少");
      const graph = events.find(e => e.type === "dag.plan_created");
      expect(graph?.source).toBe("agent");
      expect(graph?.plan?.nodes[0]).toMatchObject({ isVerificationStep: true, verificationKind: check ? "code" : "static" });
      expect(graph?.plan?.nodes[1]).toMatchObject({ isVerificationStep: false, writePaths: [] });
      expect(reports).toBe(scenario === "empty" ? 0 : 1);
      expect(sawDiff).toBe(scenario === "diff");
      expect(sawExit).toBe(check);
      expect(commands).toEqual(check ? [command] : []);
      expect(decisions.size).toBe(check ? 1 : 0);
      if (!check) {
        expect(catalogs[0]).toContain("git_diff");
        expect(catalogs.flat()).not.toContain("pty_execCommand");
      }
      expect(git("diff")).toBe(initial);
    } finally {
      server.closeAllConnections();
      server.close();
      await daemon.stop();
    }
  }, 30_000);
