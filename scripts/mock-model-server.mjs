#!/usr/bin/env node
/**
 * mock-model-server.mjs — 确定性联调用 OpenAI-compatible Mock 模型服务
 *
 * 用途：在没有云端 API Key / 本机 Ollama 的环境里，端到端验证
 * 「专家节点工具调用 → 风险审批挂起 → 手机放行 → 沙箱执行」链路。
 * 规划器仍走真实本机 CLI（local-codex），Mock 只接管带平台工具的专家节点。
 *
 * 行为：
 * - 请求含 fs.writeFile 工具且尚无工具结果 → 返回一次 fs.writeFile 工具调用
 *   （创建 approval-test.txt，触发 medium 风险审批，payload 带 unifiedDiff）
 * - 请求已含工具结果 → 返回总结文本，节点正常收尾
 * - 其余请求 → 简短文本
 *
 * 启动：node scripts/mock-model-server.mjs   （监听 127.0.0.1:9700）
 * 注册：见 scripts/ios-e2e-setup.mjs 或 README「联调」章节
 */
import http from "node:http";

const PORT = 9700;
let toolCallCount = 0;

function decide(body) {
  const messages = body.messages ?? [];
  const hasToolResult = messages.some((m) => m.role === "tool");
  const tools = body.tools ?? [];
  const hasWriteTool = tools.some((t) => t.function?.name === "fs.writeFile");

  if (!hasToolResult && hasWriteTool) {
    toolCallCount += 1;
    // 每次工具调用写不同文件与内容：避免重复任务/工作树应用时产生 git 冲突
    const filePath = `approval-test-${toolCallCount}.txt`;
    const content = `ok v${toolCallCount}\n`;
    return {
      kind: "tool",
      toolCall: {
        id: `call_mock_write_${toolCallCount}`,
        name: "fs.writeFile",
        arguments: JSON.stringify({
          filePath,
          newContent: content,
          reason: "端到端联调：创建审批测试文件"
        })
      }
    };
  }
  return { kind: "text", text: hasToolResult ? "已完成：文件已按审批结果写入。" : "好的，收到。" };
}

function chunk(delta, finish = null) {
  return {
    id: "chatcmpl-mock",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: "mock-coder",
    choices: [{ index: 0, delta, finish_reason: finish }]
  };
}

const server = http.createServer((req, res) => {
  if (req.method === "GET" && req.url.startsWith("/v1/models")) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "mock-coder", object: "model" }] }));
    return;
  }
  if (req.method !== "POST" || !req.url.startsWith("/v1/chat/completions")) {
    res.writeHead(404); res.end(); return;
  }
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    let body;
    try { body = JSON.parse(raw); } catch { res.writeHead(400); res.end(); return; }
    const decision = decide(body);
    console.log(`[mock] ${new Date().toISOString()} tools=${(body.tools ?? []).length} → ${decision.kind}`);

    if (body.stream) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive"
      });
      const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      if (decision.kind === "tool") {
        const tc = decision.toolCall;
        // 分两帧发 arguments，贴近真实流式工具调用
        const half = Math.ceil(tc.arguments.length / 2);
        send(chunk({ role: "assistant", tool_calls: [{ index: 0, id: tc.id, type: "function", function: { name: tc.name, arguments: tc.arguments.slice(0, half) } }] }));
        send(chunk({ tool_calls: [{ index: 0, function: { arguments: tc.arguments.slice(half) } }] }));
        send(chunk({}, "tool_calls"));
      } else {
        for (const piece of decision.text.match(/.{1,6}/gs) ?? []) {
          send(chunk({ role: "assistant", content: piece }));
        }
        send(chunk({}, "stop"));
      }
      send({ id: "chatcmpl-mock", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: "mock-coder", choices: [], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } });
      res.write("data: [DONE]\n\n");
      res.end();
    } else {
      const message = decision.kind === "tool"
        ? { role: "assistant", content: null, tool_calls: [{ id: decision.toolCall.id, type: "function", function: { name: decision.toolCall.name, arguments: decision.toolCall.arguments } }] }
        : { role: "assistant", content: decision.text };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        id: "chatcmpl-mock", object: "chat.completion", created: Math.floor(Date.now() / 1000), model: "mock-coder",
        choices: [{ index: 0, message, finish_reason: decision.kind === "tool" ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }
      }));
    }
  });
});

server.listen(PORT, "127.0.0.1", () => console.log(`[mock-model-server] listening http://127.0.0.1:${PORT}/v1`));