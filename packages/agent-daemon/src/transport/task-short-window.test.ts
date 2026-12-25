import fs from "node:fs";
import path from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import { expect, test } from "vitest";
import { startIsolatedDaemon } from "../testing/isolated-daemon.js";
import { estimateContextTokens } from "../model-pool/context-compaction.js";

type WireRequest = {
  model: string;
  messages: { role: string; content: string }[];
  tools: { function: { name: string } }[];
};

test("普通项目对话使用 8192 窗口时能先执行读取，再按需打开工具；短追问仍可发送", async () => {
  const app = await startIsolatedDaemon({ env: { MYAGENT_ORCHESTRATOR_MODE: "single", BOT_WEBHOOK_ENABLED: "0" } });
  fs.writeFileSync(path.join(app.workspace, "README.md"), "ordinary-task-sentinel\n");
  const requests: WireRequest[] = [];
  const relay = createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions") {
      res.writeHead(200, { "content-type": "application/json" }).end('{"data":[]}');
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    requests.push(JSON.parse(Buffer.concat(chunks).toString()) as WireRequest);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const emit = (delta: object, finish_reason: string | null) => {
      const choices = [{ index: 0, delta, finish_reason }];
      res.write("data: " + JSON.stringify({ id: "s", object: "chat.completion.chunk", created: 1, model: "fixture", choices }) + "\n\n");
    };
    const step = requests.length;
    const call = step === 1 ? { name: "tools_select", arguments: '{"profile":"terminal"}' }
      : step === 2 ? { name: "fs_readFile", arguments: '{"filePath":"README.md"}' }
      : step === 5 ? { name: "fs_readFiles", arguments: JSON.stringify({ files: [
        { filePath: "README.md" }, { filePath: "README.md", root: "second" }
      ] }) } : undefined;
    emit({ role: "assistant" }, null);
    if (call) {
      emit({ tool_calls: [{ id: "fixture-" + step, index: 0, type: "function", function: call }] }, null);
      emit({}, "tool_calls");
    } else {
      emit({ content: step === 3 ? "已核对 README，定位结果如下。".padEnd(3150, "测") : "已基于两次指令完成核对。" }, null);
      emit({}, "stop");
    }
    res.end("data: [DONE]\n\n");
  });
  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");

  try {
    const { rpc } = app;
    const model = "eight-k-ordinary-fixture";
    await rpc("models.createLogicalModel", { id: model, displayName: "Short fixture", contextWindow: 8192,
      capabilities: ["tool_use", "coding", "reasoning"] });
    await rpc("models.addEndpoint", { logicalModelId: model, providerType: "openai-compatible",
      baseUrl: "http://127.0.0.1:" + (relay.address() as {port: number}).port + "/v1",
      actualModelName: model, apiKey: "fixture-key" });
    const route = { preferredModelId: model, strict: true };
    let { taskId } = await rpc<{taskId: string}>("task.start", { workspace: app.workspace, isolation: "local",
      prompt: "查看 README 的配置", ...route });
    async function waitForRound(count: number) {
      let events: Record<string, unknown>[] = [];
      for (let i = 0; i < 100; i++) {
        const result = await rpc<{events: {event: Record<string, unknown>}[]}>("task.events", { taskId });
        events = result.events.map(row => row.event);
        const finishes = events.filter(event => event.type === "task.finished");
        if (finishes.length >= count) {
          expect(finishes[count - 1].status, JSON.stringify(events.slice(-4))).toBe("completed");
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 60));
      }
      throw new Error("未收到任务终态：" + JSON.stringify(events.slice(-4)));
    }

    await waitForRound(1);
    await rpc("task.followUp", { taskId, prompt: "定位失败原因，给出最小修复方案和复现步骤", ...route });
    await waitForRound(2);

    expect(requests).toHaveLength(4);
    const names = (index: number) => requests[index].tools.map(t => t.function.name);
    expect(names(0)).toEqual(expect.arrayContaining(["tools_select", "user_ask", "fs_readFile"]));
    expect(names(0)).not.toContain("pty_execCommand");
    expect(names(0)).not.toContain("skill_host_read");
    expect(names(0)).not.toContain("skill_host_readResource");
    expect(names(1)).toContain("pty_execCommand");
    expect(names(3)).not.toContain("agent_create");
    expect(names(3)).not.toContain("fs_editFile");
    expect(requests[2].messages.find(m => m.role === "tool" && m.content.includes("ordinary-task-sentinel"))).toBeDefined();
    expect(JSON.stringify(requests[3].messages)).toContain("定位失败原因，给出最小修复方案和复现步骤");
    // A fresh read-only task can read two projects in one tool call, even on a compact route.
    const second = path.join(app.home, "second");
    fs.mkdirSync(second);
    fs.writeFileSync(path.join(second, "README.md"), "other-project-sentinel");
    ({ taskId } = await rpc<{taskId: string}>("task.start", {
      workspace: app.workspace, isolation: "local", extraRoots: [second],
      prompt: "只读检查，跨项目同时读取两个 README.md，比较配置", ...route
    }));
    await waitForRound(1);
    expect(names(4)).toContain("fs_readFiles");
    expect(names(4)).not.toContain("fs_writeFile");
    const batch = requests[5].messages.find(m => m.role === "tool" && m.content.includes("other-project-sentinel"));
    expect(batch?.content).toContain("ordinary-task-sentinel");
    for (const request of requests) {
      expect(request.model).toBe(model);
      expect(estimateContextTokens([request.messages, request.tools])).toBeLessThan(6554);
    }
  } finally {
    relay.closeAllConnections();
    relay.close();
    await app.stop();
  }
}, 30_000);
