import { describe, expect, it } from "vitest";
import { buildLocalModelIds } from "@myagent/protocol-sdk";
import {
  mergeDiscoveredModels,
  parseAntigravityModels,
  parseClaudeSettingsModels,
  parseCodexConfigModels,
  parseOpenClawConfig
} from "./local-agents.js";

describe("local-agents parsers & discovery helpers", () => {
  it("generates stable deterministic IDs for default and named models", () => {
    expect(buildLocalModelIds("claude-code")).toEqual({
      logicalModelId: "local-claude-code",
      endpointId: "ep-local-claude-code",
      actualModelName: "default"
    });
    expect(buildLocalModelIds("claude-code", "default")).toEqual({
      logicalModelId: "local-claude-code",
      endpointId: "ep-local-claude-code",
      actualModelName: "default"
    });
    expect(buildLocalModelIds("ollama", "qwen2.5-coder:7b")).toEqual({
      logicalModelId: "local-ollama-qwen2.5-coder-7b",
      endpointId: "ep-local-ollama-qwen2.5-coder-7b",
      actualModelName: "qwen2.5-coder:7b"
    });
  });

  it("parses Codex config.toml default and profile models without leaking secrets", () => {
    const toml = `
model = "gpt-5.4"
model_reasoning_effort = "high"

[profiles.fast]
model = "o4-mini"

[profiles.code]
model = "gpt-5.3-codex"
`;
    const parsed = parseCodexConfigModels(toml);
    expect(parsed.defaultModel).toBe("gpt-5.4");
    expect(parsed.models).toEqual(["gpt-5.4", "o4-mini", "gpt-5.3-codex"]);
  });

  it("parses Claude settings.json models and ignores API keys", () => {
    const parsed = parseClaudeSettingsModels({
      model: "claude-sonnet-4-6",
      availableModels: ["claude-opus-4-6", "claude-sonnet-4-6"],
      env: {
        ANTHROPIC_API_KEY: "sk-ant-secret-must-never-appear",
        ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku-4-5"
      }
    });
    expect(parsed.defaultModel).toBe("claude-sonnet-4-6");
    expect(parsed.models).toEqual(["claude-sonnet-4-6", "claude-opus-4-6", "claude-haiku-4-5"]);
    expect(JSON.stringify(parsed)).not.toContain("sk-ant-secret");
  });

  it("parses OpenClaw config models, localhost baseUrl, and gateway port without leaking keys", () => {
    const parsed = parseOpenClawConfig({
      gateway: { port: 18789 },
      agents: {
        defaults: {
          model: {
            primary: "anthropic/claude-sonnet-4-6",
            fallbacks: ["openai/gpt-5.4"]
          }
        }
      },
      models: {
        providers: {
          anthropic: {
            apiKey: "sk-secret-key",
            models: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }]
          },
          localvllm: {
            baseUrl: "http://127.0.0.1:8000/v1",
            models: [{ id: "qwen3-coder", name: "Qwen3 Coder" }]
          }
        }
      }
    });
    expect(parsed.defaultModel).toBe("anthropic/claude-sonnet-4-6");
    expect(parsed.gatewayPort).toBe(18789);
    expect(parsed.hasProviderAuth).toBe(true);
    expect(parsed.models.map((m) => m.id)).toEqual([
      "anthropic/claude-sonnet-4-6",
      "openai/gpt-5.4",
      "localvllm/qwen3-coder"
    ]);
    expect(parsed.models.find((m) => m.id === "localvllm/qwen3-coder")?.baseUrl).toBe("http://127.0.0.1:8000/v1");
    expect(JSON.stringify(parsed)).not.toContain("sk-secret-key");
  });

  it("只合并实际发现的模型，相同 ID 优先用服务信息并保留配置的默认值", () => {
    const merged = mergeDiscoveredModels([
      { id: "model-a", origin: "config", label: "old" },
      { id: "model-a", origin: "service", label: "current", baseUrl: "http://localhost:1234/v1" },
      { id: "model-b", origin: "config" },
      { id: "suggestion", origin: "catalog" }
    ], "model-a");
    expect(merged.map((m) => m.id)).toEqual(["model-a", "model-b"]);
    expect(merged[0]).toMatchObject({ label: "current", origin: "service", isDefault: true, baseUrl: "http://localhost:1234/v1" });
  });

  it("保留 agy models 返回的完整型号和档位，忽略日志、别名提示、重复行及内部占位符", () => {
    const output = [
      "Fetching available models...",
      "ID\tName",
      "gemini-4-neon-high\tGemini 4 Neon (High)",
      "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
      "gemini-4-neon-high\tDuplicate",
      "MODEL_PLACEHOLDER_M526\tInternal",
      "pro | flash | flash_lite",
      "invalid entry\tBogus",
      "claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)"
    ].join("\r\n");
    expect(parseAntigravityModels(output)).toEqual([
      { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)", origin: "cli" },
      { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)", origin: "cli" },
      { id: "claude-opus-5-5-medium", label: "Claude Opus 5.5 (Medium)", origin: "cli" }
    ]);
    expect(parseAntigravityModels("Login required")).toEqual([]);
  });
});
