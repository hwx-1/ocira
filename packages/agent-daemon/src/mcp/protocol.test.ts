import { describe, expect, it } from "vitest";
import { answerMcpRequest, initializeMcp, negotiateMcp, parseMcpMessage, parseMcpToolResult } from "./protocol.js";

describe("MCP client contract", () => {
  it("negotiates only implemented protocol versions for the chosen transport", () => {
    for (const protocolVersion of [initializeMcp().protocolVersion, "2025-06-18", "2025-03-26"]) {
      for (const transport of ["stdio", "http"] as const) expect(negotiateMcp({ protocolVersion }, transport)).toBe(protocolVersion);
    }
    expect(negotiateMcp({ protocolVersion: "2024-11-05" }, "stdio")).toBe("2024-11-05");
    for (const protocolVersion of ["2024-11-05", "unsupported", null, undefined]) {
      expect(() => negotiateMcp({ protocolVersion }, "http")).toThrow();
    }
  });
  it("does not grant server-initiated sampling, file roots, or elicitation", () => {
    for (const method of ["sampling/createMessage", "roots/list", "elicitation/create"]) {
      const msg = parseMcpMessage({ method, jsonrpc: "2.0", id: 5 });
      if (msg.kind !== "request") throw new Error("unexpected reply");
      expect(answerMcpRequest(msg)).toMatchObject({ id: 5, error: { code: -32601 } });
    }
    expect(() => parseMcpMessage({ jsonrpc: "2.0", id: 4, method: "ping", result: {} })).toThrow();
    expect(() => parseMcpMessage({ jsonrpc: "2.0", id: 4, error: {}, result: {} })).toThrow();
    expect(() => parseMcpMessage({ id: 4, result: {} })).toThrow();
  });
  it("accepts structured-only results while rejecting missing or invalid payloads", () => {
    expect(parseMcpToolResult({ structuredContent: { n: 2 } })).toEqual({ content: [], structuredContent: { n: 2 } });
    for (const bad of [{}, null, { isError: "false", content: [] }, { content: [null] }, { content: [{ type: "text" }] }]) {
      expect(() => parseMcpToolResult(bad)).toThrow();
    }
  });
});
