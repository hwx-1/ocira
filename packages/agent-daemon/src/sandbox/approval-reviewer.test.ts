import { EngineSettingsSchema } from "@myagent/protocol-sdk";
import { expect, it } from "vitest";
import { reviewLocalApproval } from "./approval-reviewer.js";

const settings = EngineSettingsSchema.parse({ approval: { reviewer: "codex-guardian", policy: "by-risk" } });
const request = { actionType: "fs.writeFile", trustedDesktop: true, requiresHuman: false, externalOutput: false,
  target: "docs/releases/notes.md", newTextBytes: 1024 };
it("opts in only for a small new project text file under docs", () => {
  expect(reviewLocalApproval(settings, request)).toBe(true);
  expect(reviewLocalApproval(EngineSettingsSchema.parse({}), request)).toBe(false);
  for (const patch of [
    { trustedDesktop: false }, { requiresHuman: true }, { externalOutput: true },
    { actionType: "mcp.tool" }, { actionType: "pty.execCommand" }, { target: "docs/run.sh" },
    { target: "docs/../notes.md" }, { target: "docs/.secrets/notes.md" },
    { target: "/tmp/docs/notes.md" }, { newTextBytes: undefined }, { newTextBytes: 16_385 }
  ]) expect(reviewLocalApproval(settings, { ...request, ...patch })).toBe(false);
  for (const policy of ["always", "never", "workspace-auto", "local-auto"] as const) {
    expect(reviewLocalApproval(EngineSettingsSchema.parse({ approval: { reviewer: "codex-guardian", policy } }), request)).toBe(false);
  }
});

it("does not overwrite a file created after the review decision", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { vi } = await import("vitest");
  const { engineSettings } = await import("../system/settings.js");
  const { createWorkspaceTools } = await import("./fs-safe.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-review-race-"));
  const policy = vi.spyOn(engineSettings, "get").mockReturnValue(settings);
  try {
    fs.mkdirSync(path.join(root, "docs"));
    const target = path.join(root, "docs", "notes.md");
    const tools = createWorkspaceTools(root, "test", async () => {
      fs.writeFileSync(target, "");
      return { approved: true, reviewedNewFile: true };
    });
    const output = await tools["fs.writeFile"].execute!({ filePath: "docs/notes.md", newContent: "must not overwrite", reason: "fixture" },
      { toolCallId: "test", messages: [] });
    expect(output).toMatchObject({ status: "conflict" });
    expect(fs.readFileSync(target, "utf8")).toBe("");
  } finally { policy.mockRestore(); fs.rmSync(root, { recursive: true, force: true }); }
});

it("requires a network-disabled, isolated, literal inspection request for terminal review", () => {
  const config = EngineSettingsSchema.parse({ sandbox: { allowNetwork: false }, approval: { reviewer: "codex-guardian", policy: "by-risk" } });
  const command = { ...request, actionType: "pty.execCommand", confinedTerminal: true, command: "/usr/bin/wc -l -- src/main.ts" };
  expect(reviewLocalApproval(config, command)).toBe(true);
  for (const patch of [
    { confinedTerminal: false }, { requiresHuman: true }, { trustedDesktop: false },
    ...["/usr/bin/wc -l ../private.txt", "/usr/bin/stat .env", "/usr/bin/stat docs/a.md; pwd",
      "stat docs/a.md", "/usr/bin/stat /tmp/a.md", "/usr/bin/wc -l 'docs/a.md'", "/usr/bin/stat docs/a.md\n"].map(command => ({ command }))
  ]) expect(reviewLocalApproval(config, { ...command, ...patch })).toBe(false);
  expect(reviewLocalApproval(settings, command)).toBe(false);
});
