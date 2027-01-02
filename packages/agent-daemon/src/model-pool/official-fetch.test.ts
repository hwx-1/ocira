import { describe, expect, it, vi } from "vitest";
import { createGeminiFetch } from "./official-fetch.js";
import { GeminiSignatureRejectedError, ModelRetryBudget } from "./model-retry.js";

const tools = [{ functionDeclarations: [{ name: "read_file", description: "read" }] }];

function sseResponse(frames: unknown[]) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
      }
      controller.close();
    }
  });
  return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

describe("createGeminiFetch", () => {
  it("restores thoughtSignature and functionCall.id even after context compaction shifts indices", async () => {
    const http = vi.fn()
      .mockResolvedValueOnce(Response.json({
        candidates: [{
          content: {
            role: "model",
            parts: [{ functionCall: { name: "read_file", args: { path: "a.ts" }, id: "call-1" }, thoughtSignature: "sig-1" }]
          }
        }]
      }))
      .mockResolvedValueOnce(Response.json({ candidates: [{ content: { role: "model", parts: [{ text: "done" }] } }] }));

    const wire = createGeminiFetch(http);
    const post = (contents: unknown[]) => wire("https://gemini.invalid/v1beta/models/gemini:generateContent", {
      method: "POST",
      body: JSON.stringify({ contents, tools })
    });

    await post([
      { role: "user", parts: [{ text: "old message 1" }] },
      { role: "model", parts: [{ text: "old reply 1" }] },
      { role: "user", parts: [{ text: "inspect a.ts" }] }
    ]);

    // Context compaction dropped the first two turns, shifting the model turn from index 3 to index 1.
    await post([
      { role: "user", parts: [{ text: "[summary] inspect a.ts" }] },
      { role: "model", parts: [{ functionCall: { name: "read_file", args: { path: "a.ts" } } }] },
      { role: "user", parts: [{ functionResponse: { name: "read_file", response: { content: "ok" } } }] }
    ]);

    const sent = JSON.parse(String(http.mock.calls[1][1].body));
    expect(sent.contents[1].parts).toEqual([
      { functionCall: { name: "read_file", args: { path: "a.ts" }, id: "call-1" }, thoughtSignature: "sig-1" }
    ]);
    expect(sent.contents[2].parts).toEqual([
      { functionResponse: { name: "read_file", id: "call-1", response: { content: "ok" } } }
    ]);
  });

  it("self-heals HTTP 400 Corrupted thought signature via ModelRetryBudget and preserves binary parts", async () => {
    const http = vi.fn()
      .mockResolvedValueOnce(Response.json({
        candidates: [{
          content: {
            role: "model",
            parts: [
              { text: "internal thought", thought: true, thoughtSignature: "sig-thought" },
              { functionCall: { name: "read_file", args: { path: "a.ts" }, id: "call-1" }, thoughtSignature: "sig-corrupt" }
            ]
          }
        }]
      }))
      .mockResolvedValueOnce(Response.json({
        error: { code: 400, message: "Corrupted thought signature." }
      }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({
        candidates: [{ content: { role: "model", parts: [{ text: "recovered answer" }] } }]
      }));

    const wire = createGeminiFetch(http);
    const post = (contents: unknown[]) => wire("https://gemini.invalid/v1beta/models/gemini:generateContent", {
      method: "POST",
      body: JSON.stringify({ contents, tools })
    });

    await post([{ role: "user", parts: [{ text: "inspect a.ts" }] }]);

    const onRetry = vi.fn();
    const nextContents = [
      { role: "user", parts: [{ text: "inspect a.ts" }] },
      { role: "model", parts: [{ functionCall: { name: "read_file", args: { path: "a.ts" } } }] },
      {
        role: "user",
        parts: [
          { functionResponse: { name: "read_file", response: { content: "export const x = 1;" } } },
          { inlineData: { mimeType: "image/png", data: "BASE64_IMAGE" } },
          { text: "continue" }
        ]
      }
    ];

    const res = await new ModelRetryBudget(undefined, onRetry).run(() => post(structuredClone(nextContents)));
    expect(res.status).toBe(200);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(http).toHaveBeenCalledTimes(3);

    const rejectedBody = String(http.mock.calls[1][1].body);
    expect(rejectedBody).toContain("sig-corrupt");

    const cleanBody = String(http.mock.calls[2][1].body);
    expect(cleanBody).not.toMatch(/thoughtSignature|sig-corrupt|sig-thought|functionCall|functionResponse|internal thought/);
    const cleanContents = JSON.parse(cleanBody).contents;
    expect(cleanContents[1].parts).toEqual([
      { text: expect.stringContaining('"name":"read_file"') }
    ]);
    expect(cleanContents[2].parts).toEqual([
      { text: expect.stringContaining("export const x = 1;") },
      { inlineData: { mimeType: "image/png", data: "BASE64_IMAGE" } },
      { text: "continue" }
    ]);
  });

  it("ignores echoed Corrupted thought signature text in unrelated 400 errors", async () => {
    const http = vi.fn()
      .mockResolvedValueOnce(Response.json({
        candidates: [{
          content: {
            role: "model",
            parts: [{ functionCall: { name: "read_file", args: { path: "a.ts" } }, thoughtSignature: "sig-1" }]
          }
        }]
      }))
      .mockResolvedValueOnce(Response.json({
        error: { message: "Invalid JSON schema" },
        request: { contents: [{ parts: [{ text: "Corrupted thought signature" }] }] }
      }, { status: 400 }));

    const wire = createGeminiFetch(http);
    const post = (contents: unknown[]) => wire("https://gemini.invalid/v1beta/models/gemini:generateContent", {
      method: "POST",
      body: JSON.stringify({ contents, tools })
    });
    await post([{ role: "user", parts: [{ text: "go" }] }]);
    const res = await post([
      { role: "user", parts: [{ text: "go" }] },
      { role: "model", parts: [{ functionCall: { name: "read_file", args: { path: "a.ts" } } }] },
      { role: "user", parts: [{ functionResponse: { name: "read_file", response: { ok: true } } }] }
    ]);
    expect(res.status).toBe(400);
  });

  it("commits SSE thoughtSignature only after clean stream completion", async () => {
    const encoder = new TextEncoder();
    const brokenStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({
          candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "read_file", args: { path: "x.ts" } }, thoughtSignature: "sig-aborted" }] } }]
        })}\n\n`));
        controller.error(new Error("socket reset"));
      }
    });

    const http = vi.fn()
      .mockResolvedValueOnce(new Response(brokenStream, { status: 200, headers: { "Content-Type": "text/event-stream" } }))
      .mockResolvedValueOnce(sseResponse([
        { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "read_file", args: { path: "x.ts" } }, thoughtSignature: "sig-complete" }] } }] }
      ]))
      .mockResolvedValueOnce(Response.json({ error: { message: "Corrupted thought signature." } }, { status: 400 }));

    const wire = createGeminiFetch(http);
    const post = (contents: unknown[]) => wire("https://gemini.invalid/v1beta/models/gemini:streamGenerateContent", {
      method: "POST",
      body: JSON.stringify({ contents, tools })
    });

    const aborted = await post([{ role: "user", parts: [{ text: "go" }] }]);
    await expect(aborted.text()).rejects.toThrow("socket reset");

    const completed = await post([{ role: "user", parts: [{ text: "go" }] }]);
    await completed.text();

    await expect(post([
      { role: "user", parts: [{ text: "go" }] },
      { role: "model", parts: [{ functionCall: { name: "read_file", args: { path: "x.ts" } } }] },
      { role: "user", parts: [{ functionResponse: { name: "read_file", response: { ok: true } } }] }
    ])).rejects.toBeInstanceOf(GeminiSignatureRejectedError);

    expect(String(http.mock.calls[2][1].body)).toContain("sig-complete");
    expect(String(http.mock.calls[2][1].body)).not.toContain("sig-aborted");
  });
});
