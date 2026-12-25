import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import { WebSocket } from "ws";
import { expect, test } from "vitest";
import { startIsolatedDaemon } from "../testing/isolated-daemon.js";

type FileInfo = { id: string; name: string; kind: string; round?: number; dataUrl?: string };
type Event = { type: string; status?: string; artifact?: FileInfo; finalAnswer?: string };

test("本机任务与聊天按场景保留文档、恢复真实链接并补齐格式，普通追问不继承生成权限", async () => {
  const app = await startIsolatedDaemon({ env: { MYAGENT_ORCHESTRATOR_MODE: "single", BOT_WEBHOOK_ENABLED: "0" } });
  const guide = {
    format: "md", title: "新人指南.md",
    sections: [
      { heading: "项目分工", paragraphs: ["| 项目 | 用途 |\n| --- | --- |\n| app | 客户端 |"] },
      { heading: "环境启动", paragraphs: ["运行 `pnpm dev`。"], bullets: ["检查首页"] }
    ]
  };
  const report = "# 项目报告\n\n## 当前进展\n\n已经完成接口联调。\n\n## 计划\n\n联调后进行回归测试。";
  const calls: string[][] = [];
  let links: string[] = [];
  const model = createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions") return void res.end('{"data":[]}');
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    calls.push(body.tools?.map((t: { function: { name: string } }) => t.function.name) ?? []);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const emit = (delta: object, finish_reason: string | null = null) => {
      res.write("data: " + JSON.stringify({ id: "s", object: "chat.completion.chunk", model: "fixture", created: 1,
        choices: [{ index: 0, delta, finish_reason }] }) + "\n\n");
    };
    emit({ role: "assistant" });
    if (calls.length === 1) {
      emit({ tool_calls: [{ id: "fixture-doc", index: 0, type: "function",
        function: { name: "create_document", arguments: JSON.stringify(guide) } }] });
      emit({}, "tool_calls");
    } else {
      if (calls.length === 2) links = JSON.stringify(body.messages).match(/artifact:att_[a-f\d-]+/g) ?? [];
      emit({ content: calls.length === 2 ? `查看[新人指南](${links[0]})。` : report });
      emit({}, "stop");
    }
    res.end("data: [DONE]\n\n");
  });

  try {
    model.listen(0, "127.0.0.1");
    await once(model, "listening");
    const { rpc } = app;
    const route = { preferredModelId: "fixture", strict: true };
    await rpc("models.createLogicalModel", { id: "fixture", displayName: "Fixture", capabilities: ["tool_use", "coding", "fast"] });
    await rpc("models.addEndpoint", { logicalModelId: "fixture", providerType: "openai-compatible",
      baseUrl: "http://127.0.0.1:" + (model.address() as { port: number }).port + "/v1", actualModelName: "fixture", apiKey: "fixture-key" });
    const { taskId } = await rpc<{ taskId: string }>("task.start", {
      workspace: app.workspace, isolation: "local", prompt: "梳理四个项目，整理一套新人上手指南，要合并版和分篇文件", ...route
    });
    async function waitForRound(round: number) {
      for (let attempt = 0; attempt < 150; attempt++) {
        const result = await rpc<{ events: { event: Event }[] }>("task.events", { taskId });
        const events = result.events.map(row => row.event);
        const finish = events.filter(event => event.type === "task.finished")[round - 1];
        if (finish) {
          expect(finish.status, JSON.stringify(events.slice(-4))).toBe("completed");
          return events;
        }
        await new Promise(resolve => setTimeout(resolve, 60));
      }
      throw new Error("任务未结束");
    }
    const events = await waitForRound(1);
    expect(calls[0]).toContain("create_document");
    const files = (await rpc<{ artifacts: FileInfo[] }>("task.artifacts", { taskId })).artifacts;
    expect(files.map(f => f.name)).toEqual(["新人指南.md", "01 · 项目分工.md", "02 · 环境启动.md"]);
    expect(links).toEqual(files.map(f => "artifact:" + f.id));
    expect(files.every(f => f.round === 1 && f.kind === "artifact")).toBe(true);
    expect(events.filter(e => e.type === "task.artifact_created").map(e => e.artifact?.id)).toEqual(files.map(f => f.id));
    expect(events.find(e => e.type === "task.final_answer")?.finalAnswer).toContain("artifact:" + files[0].id);

    async function bytesOf(files: FileInfo[]) {
      const response = await rpc<FileInfo[]>("attachment.get", { ids: files.map(f => f.id) });
      return response.map(f => Buffer.from(f.dataUrl!.split(",")[1], "base64"));
    }
    const [merged, first, second] = (await bytesOf(files)).map(b => b.toString());
    expect(merged).toContain("| app | 客户端 |");
    expect(merged).toContain("## 环境启动");
    expect(first).not.toContain("pnpm");
    expect(second).toContain("- 检查首页");

    await rpc("task.followUp", { taskId, prompt: "写一份可打印的项目报告", ...route });
    const secondEvents = await waitForRound(2);
    const allFiles = (await rpc<{ artifacts: FileInfo[] }>("task.artifacts", { taskId })).artifacts;
    expect(allFiles.slice(3), JSON.stringify([calls, secondEvents.filter(e => e.type === "task.final_answer")])).toMatchObject([{ round: 2, name: "项目报告.pdf" }]);
    await rpc("task.followUp", { taskId, prompt: "解释这份报告，只在聊天里回复，不要生成文件", ...route });
    await waitForRound(3);
    expect(calls.at(-1)).not.toContain("create_document");
    expect((await rpc<{ artifacts: FileInfo[] }>("task.artifacts", { taskId })).artifacts).toHaveLength(4);

    // Keep the initiating connection open until chat.done (a disconnect cancels streaming).
    function chat(content: string, preferredModelId: string) {
      const socket = new WebSocket("ws://127.0.0.1:" + app.port);
      return new Promise<{ sessionId: string; artifacts: FileInfo[] }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("聊天未完成")), 10_000);
        socket.once("close", () => clearTimeout(timer));
        socket.once("error", reject);
        socket.on("message", raw => {
          const { error, params } = JSON.parse(String(raw));
          if (error || params?.type === "chat.error") reject(new Error((error ?? params).message));
          if (params?.type === "chat.done") resolve(params);
        });
        socket.once("open", () => socket.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "chat.send", params: {
          messages: [{ role: "user", content }], preferredModelId, strict: true
        } })));
      }).finally(() => socket.close());
    }
    const { sessionId, artifacts: chatFiles } = await chat("生成一份项目报告，同时给我 PDF 和 Word", "fixture");
    expect(calls.at(-1)).toContain("create_document");
    const history = await rpc<{ messages: { artifacts: FileInfo[] }[] }>("chat.history", { sessionId });
    expect(chatFiles?.map(f => f.name), JSON.stringify(history)).toEqual(["项目报告.pdf", "项目报告.docx"]);
    expect(history.messages.at(-1)?.artifacts.map(f => f.id)).toEqual(chatFiles.map(f => f.id));
    const [pdf, docx] = await bytesOf(chatFiles);
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(docx.subarray(0, 2).toString()).toBe("PK");
    await rpc("models.createLogicalModel", { id: "text-only", displayName: "Text only", capabilities: ["fast"] });
    await rpc("models.addEndpoint", { logicalModelId: "text-only", providerType: "openai-compatible",
      baseUrl: "http://127.0.0.1:" + (model.address() as { port: number }).port + "/v1", actualModelName: "text-only", apiKey: "fixture-key" });
    const plain = await chat("请整理成一份 Markdown 文档", "text-only");
    expect(calls.at(-1)).not.toContain("create_document");
    expect(plain.artifacts.map(file => file.name)).toEqual(["项目报告.md"]);
    expect(fs.readdirSync(app.workspace)).toEqual([]);
  } finally {
    model.close();
    model.closeAllConnections();
    await app.stop();
  }
}, 45_000);
