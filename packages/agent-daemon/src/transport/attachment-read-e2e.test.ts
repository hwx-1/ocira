import { once } from "node:events";
import { createServer } from "node:http";
import { WebSocket } from "ws";
import { expect, test } from "vitest";
import { startIsolatedDaemon } from "../testing/isolated-daemon.js";

test("本机上传的 GBK 文本与长文档可在任务与对话中无损解析并通过 attachment_read 分页读取中段内容", async () => {
  const app = await startIsolatedDaemon({ env: { MYAGENT_ORCHESTRATOR_MODE: "single", BOT_WEBHOOK_ENABLED: "0" } });
  const observedTools: string[][] = [];
  const observedPrompts: string[] = [];
  const readResults: string[] = [];
  let targetAttachmentId = "";

  const model = createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions") return void res.end('{"data":[]}');
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as {
      tools?: Array<{ function: { name: string } }>;
      messages: Array<{ role: string; content: unknown }>;
    };
    const toolNames = body.tools?.map((t) => t.function.name) ?? [];
    observedTools.push(toolNames);
    const serialized = JSON.stringify(body.messages);
    observedPrompts.push(serialized);

    const toolMessage = [...body.messages].reverse().find((m) => m.role === "tool");
    if (toolMessage) readResults.push(typeof toolMessage.content === "string" ? toolMessage.content : JSON.stringify(toolMessage.content));

    res.writeHead(200, { "content-type": "text/event-stream" });
    const emit = (delta: object, finish_reason: string | null = null) => {
      res.write("data: " + JSON.stringify({
        id: "s", object: "chat.completion.chunk", model: "fixture", created: 1,
        choices: [{ index: 0, delta, finish_reason }]
      }) + "\n\n");
    };
    emit({ role: "assistant" });
    if (!toolMessage && toolNames.includes("attachment_read")) {
      emit({
        tool_calls: [{
          id: `call_read_${observedTools.length}`,
          index: 0,
          type: "function",
          function: {
            name: "attachment_read",
            arguments: JSON.stringify({ attachmentId: targetAttachmentId, offset: 3_000, limit: 4_000 })
          }
        }]
      });
      emit({}, "tool_calls");
    } else {
      emit({ content: "已完成附件完整核验。" });
      emit({}, "stop");
    }
    res.end("data: [DONE]\n\n");
  });

  try {
    model.listen(0, "127.0.0.1");
    await once(model, "listening");
    const { rpc } = app;
    const route = { preferredModelId: "fixture", strict: true };
    await rpc("models.createLogicalModel", {
      id: "fixture", displayName: "Fixture", capabilities: ["tool_use", "coding", "fast"], contextWindow: 8_192
    });
    await rpc("models.addEndpoint", {
      logicalModelId: "fixture", providerType: "openai-compatible",
      baseUrl: "http://127.0.0.1:" + (model.address() as { port: number }).port + "/v1",
      actualModelName: "fixture", apiKey: "fixture-key"
    });

    // 1. Upload a GB18030/GBK Chinese CSV file ("编号,标题\r\n1,虚拟试衣")
    const gbkBytes = Buffer.from([
      0xb1, 0xe0, 0xba, 0xc5, 0x2c, 0xb1, 0xea, 0xcc, 0xe2, 0x0d, 0x0a,
      0x31, 0x2c, 0xd0, 0xe9, 0xc4, 0xe2, 0xca, 0xd4, 0xd2, 0xc2
    ]);
    const gbkUploaded = await rpc<{ id: string }>("attachment.upload", {
      name: "清单.csv",
      mimeType: "text/csv; charset=gbk",
      data: `data:text/csv;charset=gbk;base64,${gbkBytes.toString("base64")}`
    });

    // 2. Upload a long UTF-8 document whose middle marker exceeds the 8k inline budget.
    const middleMarker = "MIDDLE_MARKER_CNKI_REF_007_EXACT_MATCH";
    const longDoc = `${"开头说明。".repeat(700)}\n${middleMarker}\n${"结尾总结。".repeat(700)}`;
    const longUploaded = await rpc<{ id: string }>("attachment.upload", {
      name: "长文献.txt",
      data: `data:;base64,${Buffer.from(longDoc, "utf8").toString("base64")}`
    });
    targetAttachmentId = longUploaded.id;

    // Verify Chat path: accepts GBK + long doc on 8k model without WindowAdmissionError, exposes attachment_read, and retrieves middleMarker.
    const chatReply = await new Promise<{ done: boolean }>((resolve, reject) => {
      const socket = new WebSocket("ws://127.0.0.1:" + app.port);
      const timer = setTimeout(() => reject(new Error("聊天未完成")), 15_000);
      socket.once("close", () => clearTimeout(timer));
      socket.once("error", reject);
      socket.on("message", (raw) => {
        const { error, params } = JSON.parse(String(raw));
        if (error || params?.type === "chat.error") reject(new Error((error ?? params).message));
        if (params?.type === "chat.done") resolve({ done: true });
      });
      socket.once("open", () => socket.send(JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "chat.send",
        params: {
          messages: [{ role: "user", content: "核对两个附件的全部内容" }],
          attachmentIds: [gbkUploaded.id, longUploaded.id],
          ...route
        }
      })));
    });
    expect(chatReply.done).toBe(true);
    expect(observedPrompts[0]).toContain("虚拟试衣");
    expect(observedTools[0]).toContain("attachment_read");
    expect(readResults[0]).toContain(middleMarker);

    // Verify Task path: exposes attachment_read to DAG node and retrieves middleMarker without WindowAdmissionError.
    const beforeReadCount = readResults.length;
    const { taskId } = await rpc<{ taskId: string }>("task.start", {
      workspace: app.workspace,
      isolation: "local",
      prompt: "核对附件中的全部文献内容，只汇报结论不改文件",
      attachmentIds: [gbkUploaded.id, longUploaded.id],
      ...route
    });
    for (let attempt = 0; attempt < 150; attempt++) {
      const result = await rpc<{ events: Array<{ event: { type: string; status?: string } }> }>("task.events", { taskId });
      const finish = result.events.map((row) => row.event).find((event) => event.type === "task.finished");
      if (finish) {
        expect(finish.status).toBe("completed");
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    expect(readResults.length).toBeGreaterThan(beforeReadCount);
    expect(readResults.at(-1)).toContain(middleMarker);
  } finally {
    model.close();
    model.closeAllConnections();
    await app.stop();
  }
}, 45_000);
