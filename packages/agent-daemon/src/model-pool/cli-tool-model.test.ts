import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { ModelPoolGateway } from "./gateway.js";
import { StreamContinuationCapture } from "../orchestrator/stream-continuation.js";
import type { CoreMessage } from "ai";

const script = [
  "#!/usr/bin/env node",
  'const fs = require("node:fs");',
  'const input = fs.readFileSync(0, "utf8");',
  'const agy = process.argv.includes("--print-timeout");',
  'const args = process.argv.slice(2);',
  'const latest = input.split("\\n").find(line => /^\\[\\{"role":"tool",/.test(line));',
  'const stage = Boolean(latest && latest.includes("file safely saved"));',
  'fs.appendFileSync(__filename + ".log", JSON.stringify({cwd: process.cwd(), args, stage}) + "\\n");',
  'const token = /"ocira_tool_request":"([^"]+)"/.exec(input)?.[1];',
  'const action = JSON.stringify({ ocira_tool_request: input.includes("STALE") ? "old" : token,',
  '  name: input.includes("FORBIDDEN") ? "pty_execCommand" : "fs_writeFile",',
  '  arguments: { filePath: input.includes("OUTSIDE") ? "../x" : "docs/a.md", newContent: "artifact" } });',
  'const text = stage ? "done" : input.includes("EXAMPLE") ? "Example " + action : action;',
  'if (input.includes("DISCONNECT")) { console.error("ECONNRESET"); process.exit(1); }',
  'if (agy) console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",response:text}}));',
  'else { console.log(JSON.stringify({ type:"item.completed",item:{type:"agent_message",text}}));',
  '  console.log(JSON.stringify({type:"turn.completed"})); }'
].join("\n");

function fixture(kind: "codex" | "antigravity", prompt: string) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cli-tools-")));
  const file = path.join(cwd, kind === "codex" ? "codex" : "agy");
  fs.writeFileSync(file, script, { mode: 0o700 });
  const pool = new ModelPoolGateway();
  const id = "cli-test-" + kind;
  pool.registerLogicalModel({ id, displayName: kind, capabilities: ["coding"], contextWindow: 16_384, fallbackIds: [] });
  pool.registerEndpoint({ endpointId: id, logicalModelId: id, providerType: "local-cli", actualModelName: "fixture",
    extraConfig: { cliKind: kind, cliPath: file }, apiKey: "", weight: 1, enabled: true, circuitOpenUntil: 0, consecutiveFailures: 0 });
  const messages: CoreMessage[] = [{ role: "user", content: prompt }];
  const execute = vi.fn(async () => ({ status: "applied", message: "file safely saved" }));
  const reads = () => fs.readFileSync(file + ".log", "utf8").trim().split("\n").map(line => JSON.parse(line));
  const run = async (hostCliTools = true) => {
    const capture = new StreamContinuationCapture();
    const stream = pool.streamWithFallback({
      traceId: "t", expertId: "bot", preferredModelId: id, endpointId: id, strict: true, source: "local",
      hostCliTools, cwd, allowWrite: false, ephemeral: false, getCliSessionId: () => "stale-thread",
      system: "scope", messages, contextManagedSteps: true,
      tools: { fs_writeFile: { parameters: z.object({ filePath: z.literal("docs/a.md"), newContent: z.string() }), execute } }
    });
    for await (const part of stream.fullStream) {
      if (part.type === "error") throw part.error;
      if (part.type === "tool-call") capture.addCall(part.toolCallId, part.toolName, part.args);
      if (part.type === "tool-result") capture.addResult(part.toolCallId, part.toolName, part.result);
      if (part.type === "text-delta") capture.addText(part.textDelta!);
    }
    capture.finishStep();
    messages.push(...capture.messages);
    return capture.lastText;
  };
  return { cwd, execute, run, reads, cleanup: () => fs.rmSync(cwd, { recursive: true, force: true }) };
}

it.skipIf(process.platform === "win32").each(["codex", "antigravity"] as const)(
  "routes a scoped %s request through the real SDK and passes the host receipt to the next call", async kind => {
    const { run, reads, execute, cwd, cleanup } = fixture(kind, "SAVE");
    try {
      await run();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(await run()).toBe("done");
      expect(execute).toHaveBeenCalledTimes(1);
      const calls = reads();
      expect(calls.map(c => c.stage)).toEqual([false, true]);
      for (const call of calls) {
        expect(call.cwd).not.toBe(cwd);
        expect(fs.existsSync(call.cwd)).toBe(false);
        expect(call.args).toContain("--sandbox");
        expect(call.args).not.toContain("stale-thread");
        if (kind === "codex") expect(call.args).toContain("read-only");
      }
    } finally { cleanup(); }
  }
);

it.skipIf(process.platform === "win32").each(["STALE", "FORBIDDEN", "OUTSIDE", "EXAMPLE", "DISCONNECT", "UNMANAGED"])(
  "never executes a local model proposal outside the host contract (%s)", async mode => {
    const { run, execute, reads, cleanup } = fixture("codex", mode);
    try {
      if (mode === "EXAMPLE") expect(await run()).toContain("Example");
      else await expect(run(mode !== "UNMANAGED")).rejects.toThrow();
      expect(execute).not.toHaveBeenCalled();
      if (mode !== "UNMANAGED") expect(reads()).toHaveLength(1);
    } finally { cleanup(); }
  }
);
