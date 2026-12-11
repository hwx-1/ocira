import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyTarballIntegrity } from "./npm.js";

describe("npm 包完整性", () => {
  it("接受匹配的 sha512，拒绝被替换的 tarball，缺失摘要时失败", () => {
    const buffer = Buffer.from("package-fixture");
    const integrity = `sha512-${createHash("sha512").update(buffer).digest("base64")}`;
    expect(() => verifyTarballIntegrity(buffer, { tarball: "https://example.invalid/a.tgz", integrity })).not.toThrow();
    expect(() => verifyTarballIntegrity(Buffer.from("tampered"), { tarball: "", integrity })).toThrow(/integrity/);
    expect(() => verifyTarballIntegrity(buffer, { tarball: "" })).toThrow(/缺少/);
  });
});
