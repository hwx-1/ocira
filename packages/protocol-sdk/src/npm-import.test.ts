import { describe, expect, it } from "vitest";
import { parseNpmImport, reviewedStdioArgs } from "./npm-import.js";

describe("managed Node MCP imports", () => {
  it("extracts only npm identity and approved transport selectors", () => {
    expect(parseNpmImport("@scope/mcp@1.2.3")).toEqual({ packageName: "@scope/mcp", version: "1.2.3" });
    expect(parseNpmImport("npx -y @scope/mcp@beta --transport stdio")).toEqual({
      packageName: "@scope/mcp", version: "beta", mcpArgs: ["--transport", "stdio"]
    });
    expect(parseNpmImport("npm exec --yes -- mcp@^2")).toEqual({ packageName: "mcp", version: "^2", mcpArgs: [] });
    const server = { command: "npx", args: ["-y", "mcp@1.2.3", "--stdio"], type: "stdio" };
    for (const input of [server, { mcpServers: { demo: server } }, { servers: { demo: server } }]) {
      expect(parseNpmImport(JSON.stringify(input))).toEqual({ packageName: "mcp", version: "1.2.3", mcpArgs: ["--stdio"] });
    }
  });
  it("rejects commands, secret-bearing configs and unsupported inputs before resolution", () => {
    const server = { command: "npx", args: ["-y", "demo"] };
    for (const value of ["npx -y https://example.test/pkg", "npx -c node", "npx -y demo --port 1024", "npm install demo",
      "npx --yes demo && echo", "npx -y file:foo", "npx -y demo;exit", "npx -y demo --stdio /tmp", "npx -y demo \\",
      JSON.stringify({ ...server, env: { SECRET: "value" } }), JSON.stringify({ ...server, cwd: "/home" }),
      JSON.stringify({ mcpServers: { a: server, b: server } })]) {
      expect(() => parseNpmImport(value)).toThrow();
    }
    expect(() => parseNpmImport("abc@1", "2")).toThrow();
    for (const value of [["--eval", "42"], ["--transport=streamable-http"], ["--stdio", 1], [null], "--stdio"]) {
      expect(() => reviewedStdioArgs(value)).toThrow();
    }
  });
});
