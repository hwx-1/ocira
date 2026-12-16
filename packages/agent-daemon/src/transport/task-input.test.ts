import { once } from "node:events";
import { createServer } from "node:http";
import { expect, test } from "vitest";
import { TaskInputSchema } from "@myagent/protocol-sdk";
import { startIsolatedDaemon } from "../testing/isolated-daemon.js";

test("user.ask survives event replay; only the matching answer resumes once and late cancel cannot stop the next round", async () => {
  const app = await startIsolatedDaemon({ env: { MYAGENT_ORCHESTRATOR_MODE: "single", BOT_WEBHOOK_ENABLED: "0" } });
  const bodies: { messages: { role: string; content: string }[]; tools: { function: { name: string } }[] }[] = [];
  let release: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  const relay = createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions") {
      res.writeHead(200, { "content-type": "application/json" }).end('{"data":[]}');
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    bodies.push(body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const emit = (delta: object, finish_reason: string | null) => {
      const choices = [{ index: 0, delta, finish_reason }];
      res.write("data: " + JSON.stringify({ id: "s", object: "chat.completion.chunk", created: 1, model: "fixture", choices }) + "\n\n");
    };
    emit({ role: "assistant" }, null);
    if (bodies.length === 3) await pause;
    if (bodies.length === 1 || bodies.length === 3) {
      emit({ tool_calls: [{ id: "ask", index: 0, type: "function", function: {
        name: "user_ask", arguments: JSON.stringify({ summary: "周报", questions: [
          { question: "展示方式？", options: ["表格", "列表"] }, { question: "标题？" }
        ] })
      } }] }, null);
      emit({}, "tool_calls");
    } else {
      emit({ content: "本周进度已整理为列表。" }, null);
      emit({}, "stop");
    }
    res.end("data: [DONE]\n\n");
  });
  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");
  try {
    const { rpc } = app;
    const baseUrl = "http://127.0.0.1:" + (relay.address() as { port: number }).port + "/v1";
    const model = "fixture";
    await rpc("models.createLogicalModel", { id: model, displayName: "Fixture", capabilities: ["tool_use", "coding"] });
    await rpc("models.addEndpoint", { logicalModelId: model, providerType: "openai-compatible",
      baseUrl, actualModelName: model, apiKey: "fixture-key" });
    const start = () => rpc<{ taskId: string }>("task.start", {
      workspace: app.workspace, isolation: "local", prompt: "请先询问周报展示方式", preferredModelId: model, strict: true
    });
    const read = async (taskId: string) =>
      (await rpc<{events: {event: Record<string, unknown>}[]}>("task.events", { taskId })).events.map(r => r.event);
    async function waitFor(taskId: string, count: number) {
      for (let i = 0; i < 100; i++) {
        const ended = (await read(taskId)).filter(e => e.type === "task.finished");
        if (ended.length >= count) return ended[count - 1];
        await new Promise(r => setTimeout(r, 60));
      }
      throw Error("No terminal event: " + JSON.stringify((await read(taskId)).slice(-3)));
    }
    const { taskId } = await start();
    const finish = await waitFor(taskId, 1);
    expect(finish.status, JSON.stringify((await read(taskId)).slice(-4))).toBe("waiting_input");
    expect(bodies[0].tools.some(t => t.function.name === "user_ask")).toBe(true);
    const input = TaskInputSchema.parse(finish.input);
    const inputKey = { requestId: input.requestId, round: input.round };
    const inputReply = { ...inputKey, answers: [{ choice: 1 }, { text: "本周进度" }] };
    await expect(rpc("task.followUp", { taskId, inputReply, prompt: "not allowed" })).rejects.toThrow();
    await expect(rpc("task.followUp", { taskId, inputReply: { ...inputReply, round: 2 } })).rejects.toThrow();
    await expect(rpc("task.followUp", { taskId, inputReply: { ...inputReply, answers: [{ choice: 8 }] } })).rejects.toThrow();
    const pair = await Promise.allSettled([rpc("task.followUp", { taskId, inputReply }), rpc("task.followUp", { taskId, inputReply })]);
    expect(pair.map(p => p.status).sort(), JSON.stringify(pair)).toEqual(["fulfilled", "rejected"]);
    await expect(rpc("task.cancel", { taskId, inputKey })).rejects.toThrow();
    expect((await waitFor(taskId, 2)).status).toBe("completed");
    expect((await read(taskId)).filter(e => e.type === "task.follow_up")).toHaveLength(1);
    expect(JSON.stringify(bodies[1].messages)).toContain("本周进度");
    expect(JSON.stringify(bodies[1].messages)).toContain("选择第 2 项");
    const second = await start();
    await expect(rpc("task.followUp", { taskId: second.taskId, prompt: "等确认后再继续", preferredModelId: model }))
      .resolves.toMatchObject({ queued: true });
    release!();
    const another = TaskInputSchema.parse((await waitFor(second.taskId, 1)).input);
    const getQueue = () => rpc<{ items: unknown[] }>("task.followUp.list", { taskId: second.taskId });
    expect((await getQueue()).items).toHaveLength(1);
    await expect(rpc("task.followUp", { taskId: second.taskId, inputReply })).rejects.toThrow();
    await expect(rpc("task.cancel", { taskId: second.taskId,
      inputKey: { round: another.round, requestId: another.requestId } })).resolves.toMatchObject({ cancelled: true });
    expect((await waitFor(second.taskId, 2)).status).toBe("cancelled");
    expect((await getQueue()).items).toHaveLength(0);
    expect(bodies).toHaveLength(3);
  } finally {
    release!();
    relay.close();
    await app.stop();
  }
}, 30_000);
