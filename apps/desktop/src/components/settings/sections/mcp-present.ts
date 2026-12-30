import { figmaConnectionKind, type BotMcpServerConfig } from "@myagent/protocol-sdk";

/** RPC errors can contain headers, input arguments and provider responses. Never
 * interpolate the original string in a label, hover title or copied diagnostic. */
export function mcpIssue(error: unknown, en: boolean, server?: Pick<BotMcpServerConfig, "transport" | "url">) {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const status = /(?:HTTP(?:\/\d(?:\.\d)?)?|status(?: code)?)\s*[:=]?\s*([45]\d\d)\b/i.exec(raw)?.[1];
  const endpoint = figmaConnectionKind(server);
  const registration = /动态.{0,12}注册|dynamic.{0,20}regist|registration|\bDCR\b/i.test(raw);
  const code = status ? "HTTP " + status : undefined;
  const issue = (zh: string, english: string, hint: string, help: string, type: string) =>
    ({ title: en ? english : zh, hint: en ? help : hint, detail: [type, code].filter(Boolean).join(" · ") });
  if (/配置已变化|服务已移除|状态已变化|已配置此连接/.test(raw)) {
    return issue("配置已变化", "Configuration changed", "请刷新列表后重新选择服务。", "Refresh the list and select the service again.", "Configuration changed");
  }
  if (status === "429" || /rate.?limit|超出配额/i.test(raw)) return issue("请求过于频繁", "Rate limited",
    "请稍后重试，或检查服务配额。", "Wait before retrying or check your quota.", "Rate limit");
  if (endpoint === "figma-desktop") return issue("桌面端未连接", "Desktop unavailable",
    "请打开 Figma 桌面端并启用本地 MCP 服务。", "Open Figma Desktop and enable its local MCP server.", "Desktop MCP handshake");
  if (registration || status === "401" || status === "403" || /unauthori[sz]ed|forbidden|oauth|凭证|授权/i.test(raw)) {
    const remote = endpoint === "figma-remote";
    return issue(registration ? "自动授权失败" : "授权失败", registration ? "Automatic sign-in failed" : "Authorization failed",
      remote ? "请配置远程凭证，或通过 Figma 桌面端只读连接。" : "请检查凭证和服务权限后重试。",
      remote ? "Set up credentials or use Figma Desktop in read-only mode." : "Check your credentials and service permissions.",
      registration ? "OAuth · Dynamic client registration" : "Authorization");
  }
  if (/timeout|timed out|超时/i.test(raw)) return issue("连接超时", "Timed out",
    "请检查服务是否可用，再重新连接。", "Check that the service is available, then reconnect.", "MCP timeout");
  return issue("连接失败", "Connection failed", "请检查服务配置和网络连接。", "Check the service configuration and network.", "MCP connection");
}

export function mcpTargetLabel(server: Pick<BotMcpServerConfig, "transport" | "url" | "command">) {
  if (server.transport === "stdio") return server.command || "stdio";
  try {
    const url = new URL(server.url ?? "");
    return url.origin + (figmaConnectionKind(server) || url.pathname === "/mcp" ? url.pathname : "");
  } catch { return "HTTP"; }
}

export function mcpBlockerAction(reason: string, fullAccess: boolean, en: boolean) {
  if (reason === "never") return {
    route: "configuration", tab: "approval",
    action: en ? "Change approvals" : "调整审批策略",
    description: fullAccess
      ? en ? "Never ask blocks MCP. Choose Always ask to resume." : "「从不询问」会禁用 MCP。请改为「全部询问」后再连接。"
      : en ? "Never ask blocks MCP. Choose Always ask or By risk." : "「从不询问」会禁用 MCP。请改为「按风险」或「全部询问」。"
  } as const;
  if (reason === "offline") return {
    route: "general", tab: "execution",
    action: en ? "Network settings" : "查看网络设置",
    description: en ? "The network policy blocks MCP connections." : "当前网络策略不允许连接 MCP 服务。"
  } as const;
  return {
    route: "general", tab: "permissions", action: en ? "Review permissions" : "查看权限设置",
    description: reason === "read-only"
      ? en ? "Read-only mode blocks MCP connections." : "当前为只读模式，无法连接 MCP 服务。"
      : en ? "The current policy blocks MCP connections." : "当前权限策略不允许连接 MCP 服务。"
  } as const;
}
