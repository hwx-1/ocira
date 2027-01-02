import { expect, it } from "vitest";
import { summarizeDagError } from "./dag-failure.js";

it("classifies signed tool failures and never forwards provider payloads in the summary", () => {
  expect(summarizeDagError('{"message":"Corrupted thought signature.","secret":"private"}')).toBe("模型网关拒绝了工具调用的思考签名");
  expect(summarizeDagError("unavailable tool 'private'")).not.toContain("private");
  expect(summarizeDagError("unavailable tool 'fs_readFile'")).toContain("fs_readFile");
  expect(summarizeDagError("raw private payload")).not.toContain("private");
});

it("never misclassifies MCP or tool execution 401/403 errors as model credential failures", () => {
  const figmaDcrErr =
    "AI_ToolExecutionError: Error executing tool bot_mcp_connect: Figma 拒绝了动态 OAuth 注册（HTTP 403，服务端仅对白名单客户端开放）。";
  const mcpSummary = summarizeDagError(figmaDcrErr);
  expect(mcpSummary).toBe("MCP 服务尚未完成授权或被服务端拒绝，请在 MCP 设置中重新授权或切换连接方式");
  expect(mcpSummary).not.toContain("模型凭据");
  expect(mcpSummary).not.toContain("Figma");

  const toolAuthSummary = summarizeDagError("AI_ToolExecutionError: Error executing tool custom_api: HTTP 403 Forbidden secret-token");
  expect(toolAuthSummary).toBe("工具执行未获授权或权限不足，请检查对应服务凭据与权限");
  expect(toolAuthSummary).not.toContain("模型凭据");
  expect(toolAuthSummary).not.toContain("secret-token");

  // Genuine model gateway 401/403 errors still report model credential guidance.
  expect(summarizeDagError("APICallError: 401 Unauthorized invalid api key")).toBe("请求未获授权，请检查模型凭据或权限");
});
