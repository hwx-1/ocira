import { describe, expect, it } from "vitest";
import type { LocalAgentInfo, TaskModelOption } from "@myagent/protocol-sdk";
import { buildPendingLocal, localModelChoices, poolChoicesForBot } from "./local-model-selection";

const codex: LocalAgentInfo = {
  kind: "codex", label: "Codex（OpenAI）", installed: true, importable: true,
  authStatus: "logged_in", configPaths: [], binPath: "/opt/bin/codex", importMode: "local-cli",
  defaultModel: "gpt-6.3-astra", importedEndpointIds: ["ep-local-codex-gpt-6.3-astra"],
  logicalModelId: "local-codex-gpt-6.3-astra"
};

describe("Bot 本机模型选择与导入", () => {
  it("只列出 Antigravity 当前清单中的型号，展示名和传给 CLI 的 ID 分开", () => {
    const agent: LocalAgentInfo = {
      ...codex, kind: "antigravity", label: "Antigravity（Google AI 编辑器）", binPath: "/opt/bin/agy",
      models: [
        { id: "pro", origin: "catalog" },
        { id: "gemini-3.5-flash-lite", origin: "config" },
        { id: "claude-opus-5-5-low", label: "Claude Opus 5.5 (Low)", origin: "cli" }
      ]
    };
    const choices = localModelChoices(agent);
    expect(choices.map((m) => m.id)).toEqual(["claude-opus-5-5-low"]);
    expect(buildPendingLocal(agent, choices[0])).toMatchObject({
      displayName: "Antigravity · Claude Opus 5.5 (Low)",
      logicalModelId: "local-antigravity-claude-opus-5-5-low",
      input: { kind: "antigravity", model: "claude-opus-5-5-low", binPath: "/opt/bin/agy" }
    });
    expect(localModelChoices({ ...codex, models: [{ id: "o3", origin: "catalog" }] })).toEqual([]);
  });

  it("历史本机通道和待激活条目不混入 API Key 或官方分组", () => {
    const old: TaskModelOption = {
      id: "ep-local-antigravity-pro", logicalModelId: "local-antigravity-pro", displayName: "Pro",
      source: "local", actualModelName: "pro", capabilities: ["fast"], enabled: true, available: true
    };
    const pool = poolChoicesForBot([
      old,
      { ...old, id: "pending:unused", logicalModelId: "unused", source: "byok" },
      { ...old, id: "ep-personal", logicalModelId: "personal", source: "byok" },
      { ...old, id: "ep-official", logicalModelId: "official", source: "official" }
    ]);
    expect([...pool.keys()]).toEqual(["personal", "official"]);
  });

  it("已接入一个型号时，另一个型号不能沿用它的 ID", () => {
    const selected = buildPendingLocal(codex, { id: "gpt-6.2-sol", origin: "config" });
    expect(selected).toMatchObject({
      imported: false, logicalModelId: "local-codex-gpt-6.2-sol",
      input: { kind: "codex", model: "gpt-6.2-sol", importMode: "local-cli" }
    });
  });

  it("CLI 默认入口不把配置里的当前型号固定下来，也不复用其他已导入通道", () => {
    expect(buildPendingLocal(codex)).toMatchObject({
      imported: false, logicalModelId: "local-codex", input: { model: "default" }
    });
    expect(buildPendingLocal({ ...codex, importedEndpointIds: ["ep-local-codex"] }).imported).toBe(true);
  });

  it("选择具体型号时保留已匹配的通道，不重复导入", () => {
    expect(buildPendingLocal(codex, {
      id: "gpt-6.3-astra", label: "GPT-6.3-Astra", origin: "config", imported: true,
      logicalModelId: "local-codex-gpt-6.3-astra"
    })).toMatchObject({ imported: true, logicalModelId: "local-codex-gpt-6.3-astra", displayName: "Codex · GPT-6.3-Astra" });
  });

  it("本地 HTTP 服务保留原型号，逻辑 ID 和引擎使用相同的规范化规则", () => {
    const service: LocalAgentInfo = {
      ...codex, kind: "ollama", label: "Ollama", importMode: "openai-local", baseUrl: "http://localhost:11434/v1"
    };
    expect(buildPendingLocal(service, { id: "qwen2.5:7b", origin: "service" })).toMatchObject({
      logicalModelId: "local-ollama-qwen2.5-7b", input: { model: "qwen2.5:7b", importMode: "openai-local" }
    });
  });

  it("按最新模型池状态同步已接入、已停用与已移除的本机通道", () => {
    const enabledTaskModel: TaskModelOption = {
      id: "ep-local-codex-gpt-6.2-sol",
      logicalModelId: "local-codex-gpt-6.2-sol",
      displayName: "Codex · gpt-6.2-sol",
      actualModelName: "gpt-6.2-sol",
      source: "local",
      capabilities: ["reasoning", "coding", "fast"],
      enabled: true,
      available: true
    };
    expect(buildPendingLocal(codex, { id: "gpt-6.2-sol", origin: "config", imported: false }, [enabledTaskModel]))
      .toMatchObject({ imported: true, disabled: false, logicalModelId: "local-codex-gpt-6.2-sol" });

    const disabledTaskModel: TaskModelOption = {
      ...enabledTaskModel,
      id: "ep-local-codex-gpt-6.3-astra",
      logicalModelId: "local-codex-gpt-6.3-astra",
      actualModelName: "gpt-6.3-astra",
      enabled: false,
      available: false
    };
    expect(buildPendingLocal(codex, {
      id: "gpt-6.3-astra", origin: "config", imported: true, logicalModelId: "local-codex-gpt-6.3-astra"
    }, [disabledTaskModel])).toMatchObject({
      imported: false, disabled: true, logicalModelId: "local-codex-gpt-6.3-astra"
    });

    expect(buildPendingLocal(codex, {
      id: "gpt-6.3-astra", origin: "config", imported: true, logicalModelId: "local-codex-gpt-6.3-astra"
    }, [])).toMatchObject({
      imported: false, disabled: false, logicalModelId: "local-codex-gpt-6.3-astra"
    });
  });
});
