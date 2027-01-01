import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it, expect } from "vitest";
import { prepareTaskExecution } from "../system/execution-preparation.js";
import { assertReady, captureFiles, evaluateFiles, inputGuidance } from "./evidence.js";

it.each([true, false])("resolves missing inputs as hints after checkout even for exact outputs (defer=%s)", async defer => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-inputs-"));
  try {
    fs.mkdirSync(path.join(root, "docs"));
    fs.writeFileSync(path.join(root, "docs/rfc.md"), "# Real input");
    const contract = { inputs: ["rfc.md", "docs/rfc.md", "docs"], outputs: ["result.md"] };
    let baseline: ReturnType<typeof captureFiles>;
    const prepared = await prepareTaskExecution({
      prompt: "检查并交付", executionRoot: root, defer,
      prepareEnvironment(cwd) {
        baseline = captureFiles(cwd, contract, true, () => "allowed", true);
        assertReady(baseline);
      },
      inputGuidance: () => inputGuidance(baseline),
      analyzeImages: async () => "图片", syncPlugins: async () => {}
    });
    if (defer) {
      expect(baseline).toBeUndefined();
      expect(prepared.prompt).not.toContain("rfc.md");
    }
    const prompt = defer ? (await prepared.beforeTools!(root))?.promptPrefix : prepared.prompt;
    expect(prompt).toContain("rfc.md");
    expect(prompt).toContain("图片");
    expect(baseline?.advisoryMissingInputs).toEqual(["rfc.md", "docs"]);
    expect(evaluateFiles([], baseline)).toMatchObject({ outcome: "failed", reason: "missing_output", missing: 1 });
    expect(captureFiles(root, contract, true, () => "blocked")?.issue).toBe("policy_denied");
    const analysis = captureFiles(root, { inputs: ["rfc.md"], outputs: [] }, false, () => "read-only");
    expect(() => assertReady(analysis)).not.toThrow();
    expect(analysis?.issue).toBeUndefined();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
