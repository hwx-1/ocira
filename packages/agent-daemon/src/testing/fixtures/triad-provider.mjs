import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

/**
 * 三来源（Skill + MCP + Provider）任务 smoke 专用 Provider。
 * 行为按工具结果步数脚本化：先读 Skill，再调 MCP 工具，最后输出可断言文本。
 * 需要的插件 ID 由同目录 triad-config.json 提供（扫描后才能确定，故不能写进 env）。
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const rl = readline.createInterface({ input: process.stdin });
const usage = { inputTokens: 11, outputTokens: 13 };

function send(message) {
  process.stdout.write(`${JSON.stringify({ protocol: 1, ...message })}\n`);
}

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(here, "triad-config.json"), "utf8"));
  } catch {
    return {};
  }
}

rl.on("line", (line) => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  if (!request.id) return;
  if (request.method === "provider.hello") {
    send({ jsonrpc: "2.0", id: request.id, result: { protocol: 1, ok: true } });
  } else if (request.method === "models.list") {
    send({
      id: request.id,
      result: { models: [{ id: "triad-model", displayName: "Triad Provider", capabilities: ["tool_use", "coding"] }] }
    });
  } else if (request.method === "provider.probe") {
    send({ id: request.id, result: { ok: true, latencyMs: 1, models: [] } });
  } else if (request.method === "generate.stream") {
    const params = request.params ?? {};
    const messages = params.messages ?? [];
    const tools = params.tools ?? [];
    const event = (payload) => send({ id: request.id, event: payload });
    if (String(params.system ?? "").includes("Orchestrator") || String(params.system ?? "").includes("Planner")) {
      // 主控规划调用（无工具）：只输出一张单节点计划，节点交给 triad-expert。
      // 规划提示词可能按有无自动路由专家切换 Orchestrator / Planner 两种人格。
      const plan = {
        goalSummary: "triad smoke",
        nodes: [{
          id: "step_1",
          title: "读取 Skill 并调用 MCP echo",
          expertId: "triad-expert",
          instruction: "读取 triad-skill 并调用 MCP echo 工具",
          dependsOn: [],
          isVerificationStep: false
        }]
      };
      event({ type: "text-delta", text: JSON.stringify(plan) });
    } else {
      const toolResults = messages.filter((message) => message.role === "tool");
      const config = readConfig();
      if (toolResults.length === 0) {
        event({
          type: "tool-call",
          id: "triad-skill-call",
          name: "skill_host_read",
          arguments: JSON.stringify({ pluginId: config.skillPluginId ?? "missing", name: config.skillName ?? "missing" })
        });
      } else if (toolResults.length === 1) {
        const mcpTool = tools.find((tool) => typeof tool.name === "string" && tool.name.startsWith("mcp_"));
        if (mcpTool) {
          event({ type: "tool-call", id: "triad-mcp-call", name: mcpTool.name, arguments: JSON.stringify({ text: "triad-mcp" }) });
        } else {
          const skillText = String(toolResults[0]?.content ?? "");
          const exposed = tools.some(tool => tool.name?.startsWith("skill_host_"));
          event({ type: "text-delta", text: `triad-ok skill=${skillText.includes(config.skillMarker ?? "__never__")} mcp=missing skillSchema=${exposed}` });
        }
      } else {
        const marker = config.skillMarker ?? "__never__";
        const skillSeen = toolResults.some((message) => String(message.content ?? "").includes(marker));
        const mcpSeen = toolResults.some((message) => String(message.content ?? "").includes("triad-mcp"));
        event({ type: "text-delta", text: `triad-ok skill=${skillSeen} mcp=${mcpSeen}` });
      }
    }
    event({ type: "usage", usage });
    event({ type: "finish", finishReason: "stop" });
    send({ id: request.id, result: { requestId: params.requestId, usage } });
  } else if (request.method === "generate.cancel") {
    send({ id: request.id, result: { cancelled: true } });
  } else if (request.method === "provider.shutdown") {
    send({ id: request.id, result: { ok: true } });
    setTimeout(() => process.exit(0), 10);
  } else {
    send({ id: request.id, error: { code: "UNKNOWN_METHOD", message: request.method } });
  }
});
