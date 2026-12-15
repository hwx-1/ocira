import { describe, expect, it, vi } from "vitest";
import { MAX_EXPERT_PACKAGE_BYTES, readExpertPackage, serializeExpertPackage } from "./expert-package";

function file(name: string, content: string, size = new TextEncoder().encode(content).length) {
  return { name, size, text: vi.fn(async () => content) };
}

describe("expert packages", () => {
  const one = { fileName: "alpha.md", content: "---\nid: alpha\n---\n保留 **正文**" };
  it("round-trips multi-expert JSON and single Markdown without altering text", async () => {
    const records = [one, { fileName: "beta.md", content: "multi\nline" }];
    const packed = serializeExpertPackage(records);
    expect(packed.fileName.endsWith(".json")).toBe(true);
    expect(await readExpertPackage([file(packed.fileName, packed.content)])).toEqual(records);
    expect(serializeExpertPackage([one])).toEqual({ ...one, mime: "text/markdown" });
  });
  it("rejects unsupported JSON, unsafe names and object-shaped content", async () => {
    await expect(readExpertPackage([file("bad.json", '{"files":[]}')])).rejects.toThrow();
    await expect(readExpertPackage([file("bad.json", JSON.stringify({
      format: "myagent-experts", version: 1, files: [{ ...one, fileName: "../other.md" }]
    }))])).rejects.toThrow();
    await expect(readExpertPackage([file("bad.json", JSON.stringify({
      format: "myagent-experts", version: 1, files: [{ ...one, content: { tool: "danger" } }]
    }))])).rejects.toThrow();
  });
  it("checks actual UTF-8 bytes and refuses oversized files before reading", async () => {
    const tooBig = file("oversized.md", "x", MAX_EXPERT_PACKAGE_BYTES + 1);
    await expect(readExpertPackage([tooBig])).rejects.toThrow();
    expect(tooBig.text).not.toHaveBeenCalled();
    await expect(readExpertPackage([file("unicode.md", "界".repeat(180_000), 400)])).rejects.toThrow();
  });
});
