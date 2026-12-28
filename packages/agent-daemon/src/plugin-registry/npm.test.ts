import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { registrySearchText, verifyTarballIntegrity } from "./npm.js";

describe("npm 包完整性", () => {
  it("接受匹配的 sha512，拒绝被替换的 tarball，缺失摘要时失败", () => {
    const buffer = Buffer.from("package-fixture");
    const integrity = `sha512-${createHash("sha512").update(buffer).digest("base64")}`;
    expect(() => verifyTarballIntegrity(buffer, { tarball: "https://example.invalid/a.tgz", integrity })).not.toThrow();
    expect(() => verifyTarballIntegrity(buffer, { tarball: "", integrity: integrity + "-extra" })).toThrow(/integrity/);
    expect(() => verifyTarballIntegrity(Buffer.from("tampered"), { tarball: "", integrity })).toThrow(/integrity/);
    expect(() => verifyTarballIntegrity(buffer, { tarball: "" })).toThrow(/缺少/);
  });
});

it("允许包名与简短关键词，拒绝把配置文本转发给 npm", () => {
  for (const q of ["@scope/package", "文档 工具", "mcp server"]) expect(registrySearchText(q)).toBe(q);
  for (const q of ["token=private", "Bearer private", "unknown --token private", "unknown://host"]) {
    expect(() => registrySearchText(q)).toThrow();
  }
});
