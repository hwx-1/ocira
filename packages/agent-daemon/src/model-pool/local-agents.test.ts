import { describe, expect, it } from "vitest";
import { buildLocalModelIds } from "@myagent/protocol-sdk";
import {
  mergeDiscoveredModels,
  parseAntigravityTranscriptModels,
  parseClaudeSettingsModels,
  parseCodexConfigModels,
  parseOpenClawConfig,
  scanLocalAgents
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

  it("merges discovered and catalog models with default and origin precedence", () => {
    const merged = mergeDiscoveredModels(
      [
        { id: "gpt-5.4", origin: "config", isDefault: true },
        { id: "o3", origin: "service" }
      ],
      [
        { id: "gpt-5.4", label: "GPT-5.4" },
        { id: "o4-mini", label: "o4-mini" }
      ],
      "gpt-5.4"
    );
    expect(merged.map((m) => m.id)).toEqual(["gpt-5.4", "o3", "o4-mini"]);
    expect(merged[0]).toMatchObject({ id: "gpt-5.4", label: "GPT-5.4", origin: "config", isDefault: true });
    expect(merged[2]).toMatchObject({ id: "o4-mini", label: "o4-mini", origin: "catalog", isDefault: false });
  });

  it("parses Antigravity transcript events into real model IDs", () => {
    const transcript = [
      JSON.stringify({ type: "USER_INPUT", content: "你好" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-3.5-flash-lite", content: "hi" }),
      "{ 写了一半的行",
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-3.5-flash-lite", content: "again" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-3.8-flash-high", content: "done" })
    ].join("\n");
    expect(parseAntigravityTranscriptModels(transcript)).toEqual({
      models: ["gemini-3.5-flash-lite", "gemini-3.8-flash-high"],
      latest: "gemini-3.8-flash-high"
    });
    expect(parseAntigravityTranscriptModels("")).toEqual({ models: [] });
  });

  it("scans and includes Codex, Claude, Trae, Doubao, Antigravity, OpenClaw, and local services", async () => {
    const result = await scanLocalAgents();
    const kinds = new Set(result.agents.map((a) => a.kind));
    for (const expected of [
      "claude-code",
      "codex",
      "trae",
      "doubao",
      "antigravity",
      "openclaw",
      "cursor",
      "windsurf",
      "gemini-cli",
      "opencode",
      "ollama",
      "lm-studio"
    ]) {
      expect(kinds.has(expected)).toBe(true);
    }
  });
});
