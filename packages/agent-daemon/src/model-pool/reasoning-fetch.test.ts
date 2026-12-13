import { describe, expect, it } from "vitest";
import { createCompatibleReasoningFetch } from "./reasoning-fetch.js";

describe("createCompatibleReasoningFetch", () => {
  it("记录 OpenAI 兼容流式接口返回的 reasoning_content，并在下一轮工具回传时自动补回", async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      sentBodies.push(body);
      if (sentBodies.length === 1) {
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "先读取 " } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "memory.ts" } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_ds_1", type: "function", function: { name: "fs_readFile", arguments: "{}" } }] } }] })}\n\n`,
          `data: [DONE]\n\n`
        ].join("");
        return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: "已完成" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { "Content-Type": "text/event-stream" } }
      );
    };

    const wrapped = createCompatibleReasoningFetch(mockFetch);
    const first = await wrapped("https://api.deepseek.com/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "deepseek-flash",
        stream: true,
        tools: [{ type: "function", function: { name: "fs_readFile" } }],
        messages: [{ role: "user", content: "读取文件" }]
      })
    });
    await first.text();

    await wrapped("https://api.deepseek.com/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "deepseek-flash",
        stream: true,
        tools: [{ type: "function", function: { name: "fs_readFile" } }],
        messages: [
          { role: "user", content: "读取文件" },
          { role: "assistant", content: null, tool_calls: [{ id: "call_ds_1", type: "function", function: { name: "fs_readFile", arguments: "{}" } }] },
          { role: "tool", tool_call_id: "call_ds_1", content: "ok" }
        ]
      })
    });

    const secondMessages = sentBodies[1].messages as Array<Record<string, unknown>>;
    expect(secondMessages[1].reasoning_content).toBe("先读取 memory.ts");
    expect(secondMessages[1].content).toBe("");
  });
});
