import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ModelIcon, ProviderBrandIcon, resolveModelIconFamily } from "./ModelIcon";

describe("ModelIcon & 3-tier official transparent vector resolution", () => {
  it("resolves tier 1 model families from model IDs", () => {
    expect(resolveModelIconFamily({ name: "claude-sonnet-4-5" })).toBe("claude-code");
    expect(resolveModelIconFamily({ name: "gpt-5.4" })).toBe("codex");
    expect(resolveModelIconFamily({ name: "gemini-2.5-pro" })).toBe("gemini-cli");
    expect(resolveModelIconFamily({ name: "deepseek-reasoner" })).toBe("deepseek");
    expect(resolveModelIconFamily({ name: "grok-3-mini" })).toBe("grok");
    expect(resolveModelIconFamily({ name: "mistral-large-latest" })).toBe("mistral");
    expect(resolveModelIconFamily({ name: "meta-llama/llama-3.3-70b" })).toBe("llama");
    expect(resolveModelIconFamily({ name: "MiniMax-M1" })).toBe("minimax");
    expect(resolveModelIconFamily({ name: "hunyuan-turbo" })).toBe("hunyuan");
    expect(resolveModelIconFamily({ name: "ernie-4.5" })).toBe("wenxin");
    expect(resolveModelIconFamily({ name: "command-a" })).toBe("cohere");
    expect(resolveModelIconFamily({ name: "sonar-pro" })).toBe("perplexity");
  });

  it("falls back to tier 2 baseUrl host and providerType for custom-aliased models", () => {
    expect(resolveModelIconFamily({ name: "my-fast-alias", baseUrl: "https://openrouter.ai/api/v1", fallback: "byok" })).toBe("openrouter");
    expect(resolveModelIconFamily({ name: "corp-v1", baseUrl: "https://api.siliconflow.cn/v1", fallback: "byok" })).toBe("siliconflow");
    expect(resolveModelIconFamily({ name: "custom-model", baseUrl: "https://run.fluxlane.ai/v1", fallback: "byok" })).toBe("fluxlane");
    expect(resolveModelIconFamily({ name: "local-custom", baseUrl: "http://127.0.0.1:11434/v1", fallback: "byok" })).toBe("ollama");
    expect(resolveModelIconFamily({ name: "local-custom", baseUrl: "http://localhost:1234/v1", fallback: "byok" })).toBe("lm-studio");
    expect(resolveModelIconFamily({ name: "internal-alias", baseUrl: "https://private.corp.local/v1", providerType: "anthropic", fallback: "byok" })).toBe("claude-code");
    expect(resolveModelIconFamily({ name: "internal-alias", baseUrl: "https://private.corp.local/v1", providerType: "google", fallback: "byok" })).toBe("gemini-cli");
    expect(resolveModelIconFamily({ name: "internal-alias", baseUrl: "https://private.corp.local/v1", providerType: "openai-compatible", fallback: "byok" })).toBe("byok");
  });

  it("renders official transparent vector icons with no background badges and without leaking private baseUrl", () => {
    const html = renderToStaticMarkup(
      <ModelIcon name="internal-alias" baseUrl="https://openrouter.ai/api/v1/secret-path" fallback="byok" size={18} />
    );
    expect(html).toContain('data-model-icon="openrouter"');
    expect(html).toContain("<svg");
    expect(html).toContain("oc-provider-icon");
    expect(html).not.toContain("oc-provider-icon--dark-badge");
    expect(html).not.toContain("oc-provider-icon--invert");
    expect(html).not.toContain("rounded-[4px]");
    expect(html).not.toContain("<title>");
    expect(html).not.toContain("secret-path");
    expect(html).not.toContain("openrouter.ai");

    const ollamaHtml = renderToStaticMarkup(<ModelIcon name="ollama/qwen" size={16} />);
    expect(ollamaHtml).toContain('data-model-icon="qwen"');
    expect(ollamaHtml).toContain("<svg");

    const ollamaOnlyHtml = renderToStaticMarkup(<ModelIcon name="custom" baseUrl="http://127.0.0.1:11434/v1" size={16} />);
    expect(ollamaOnlyHtml).toContain('data-model-icon="ollama"');
    expect(ollamaOnlyHtml).toContain("<svg");
    expect(ollamaOnlyHtml).toContain('fill="currentColor"');
  });

  it("renders official transparent prototypes for all major models and local AI tools without rect backgrounds", () => {
    const ids = [
      "codex", "claude-code", "gemini-cli", "deepseek", "glm", "kimi-cli",
      "qwen", "doubao", "siliconflow", "openrouter", "groq", "ollama",
      "lm-studio", "cursor", "trae", "grok", "mistral", "minimax",
      "llama", "antigravity", "openclaw", "opencode", "windsurf"
    ];
    for (const id of ids) {
      const html = renderToStaticMarkup(<ProviderBrandIcon id={id} size={16} />);
      expect(html, `provider ${id} should render official svg`).toContain("<svg");
      expect(html, `provider ${id} should have no rect background`).not.toContain("<rect");
      expect(html, `provider ${id} should have no dark-badge`).not.toContain("oc-provider-icon--dark-badge");
      expect(html, `provider ${id} should have no tooltip title`).not.toContain("<title");
    }
  });
});
