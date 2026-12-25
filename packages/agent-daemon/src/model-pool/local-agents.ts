import type { LocalAgentInfo, LocalAppImportMode, LocalDiscoveredModel, LocalScanResult } from "@myagent/protocol-sdk";
import type { ImportedEndpointRef, AgentSpec, ProbeResult } from "./local-agents/types.js";
import { HOME } from "./local-agents/platform.js";
import { AGENT_SPECS } from "./local-agents/catalog.js";
import { findBinary, findAppBundle } from "./local-agents/discovery.js";
import { readVersion, readMacAppVersion } from "./local-agents/system-io.js";
import { mergeDiscoveredModels } from "./local-agents/model-config.js";
import { probeClaudeAuth } from "./local-agents/claude.js";
import { probeCodexAuth } from "./local-agents/codex.js";
import { probeGeminiAuth } from "./local-agents/gemini.js";
import { probeTrae, probeDoubao, probeCursor, probeWindsurf } from "./local-agents/editor-settings.js";
import { findAntigravityAgentApi, probeAntigravity } from "./local-agents/antigravity.js";
import { probeOpenClaw } from "./local-agents/openclaw.js";
import { probeOpenCode, probeGenericAuth } from "./local-agents/cli-settings.js";
import { probeOllama, probeLmStudio } from "./local-agents/local-servers.js";

function matchImportedEndpoints(
  spec: AgentSpec,
  models: LocalDiscoveredModel[],
  importedEndpoints: ImportedEndpointRef[]
): { logicalModelId?: string; importedEndpointIds: string[] } {
  const appEndpoints = importedEndpoints.filter(
    (ep) =>
      ep.localAppKind === spec.kind ||
      ep.cliKind === spec.kind ||
      ep.logicalModelId === `local-${spec.kind}` ||
      ep.logicalModelId.startsWith(`local-${spec.kind}-`)
  );
  const importedEndpointIds = appEndpoints.map((ep) => ep.endpointId);
  const defaultLogicalId = `local-${spec.kind}`;
  // 默认通道和具体型号分别导入。只有逻辑模型、没有通道时仍需重新接入。
  const logicalModelId = appEndpoints.find((ep) => ep.logicalModelId === defaultLogicalId)?.logicalModelId;

  for (const model of models) {
    const matched = appEndpoints.find((ep) => ep.actualModelName === model.id);
    if (matched) {
      model.imported = true;
      model.logicalModelId = matched.logicalModelId;
      model.endpointId = matched.endpointId;
    }
  }

  return { logicalModelId, importedEndpointIds };
}

async function detectAgent(
  spec: AgentSpec,
  importedEndpoints: ImportedEndpointRef[]
): Promise<LocalAgentInfo> {
  const cli = findBinary(spec);
  const binPath = cli ?? (spec.kind === "antigravity" ? findAntigravityAgentApi() : undefined);
  const appPath = findAppBundle(spec);

  const probePromise: Promise<ProbeResult> =
    spec.kind === "claude-code"
      ? probeClaudeAuth()
      : spec.kind === "codex"
        ? Promise.resolve(probeCodexAuth())
        : spec.kind === "gemini-cli"
          ? Promise.resolve(probeGeminiAuth())
          : spec.kind === "trae"
            ? Promise.resolve(probeTrae(appPath))
            : spec.kind === "doubao"
              ? Promise.resolve(probeDoubao())
              : spec.kind === "antigravity"
                ? probeAntigravity(cli, binPath)
                : spec.kind === "openclaw"
                  ? probeOpenClaw()
                  : spec.kind === "cursor"
                    ? Promise.resolve(probeCursor())
                    : spec.kind === "windsurf"
                      ? Promise.resolve(probeWindsurf())
                      : spec.kind === "opencode"
                        ? Promise.resolve(probeOpenCode())
                        : spec.kind === "ollama"
                          ? probeOllama()
                          : spec.kind === "lm-studio"
                            ? probeLmStudio()
                            : Promise.resolve(probeGenericAuth(spec));

  const [binVersion, appVersion, probe] = await Promise.all([
    binPath && spec.probeBinVersion ? readVersion(binPath) : Promise.resolve(undefined),
    appPath ? readMacAppVersion(appPath) : Promise.resolve(undefined),
    probePromise
  ]);

  let installed = Boolean(binPath || appPath);
  if ((spec.kind === "ollama" || spec.kind === "lm-studio") && probe.authStatus === "logged_in") {
    installed = true;
  }
  if (spec.kind === "openclaw" && probe.baseUrl) {
    installed = true;
  }

  // 决定最终 importMode 与 importable
  let importMode: LocalAppImportMode = probe.overrideImportMode ?? spec.importMode;
  let importable = false;
  if (importMode === "local-cli") {
    if (binPath) {
      importable = true;
    } else if (probe.baseUrl && probe.discoveredModels.some((m) => m.origin === "service")) {
      importMode = "openai-local";
      importable = true;
    } else {
      importable = false;
    }
  } else if (importMode === "openai-local") {
    importable = Boolean(probe.baseUrl && probe.discoveredModels.length > 0);
  }

  let authHint = probe.authHint;
  if (spec.kind === "ollama" && installed && probe.authStatus !== "logged_in") {
    authHint = "已安装但本地服务未启动（请先运行 ollama serve）";
  } else if (spec.kind === "lm-studio" && installed && probe.authStatus !== "logged_in") {
    authHint = "已安装但本地服务未开启（请在 LM Studio 开启 Local Server）";
  }

  const models = installed ? mergeDiscoveredModels(probe.discoveredModels, probe.defaultModel) : [];

  const { logicalModelId, importedEndpointIds } = matchImportedEndpoints(spec, models, importedEndpoints);

  const info: LocalAgentInfo = {
    kind: spec.kind,
    label: spec.label,
    category: spec.category,
    installed,
    binPath,
    appPath,
    version: binVersion || appVersion,
    authStatus: probe.authStatus,
    authHint,
    defaultModel: models.find((m) => m.isDefault)?.id,
    configPaths: probe.configPaths,
    importable,
    importMode,
    importHint: probe.overrideImportHint ?? spec.importHint,
    baseUrl: probe.baseUrl,
    models,
    logicalModelId,
    importedEndpointIds: importedEndpointIds.length > 0 ? importedEndpointIds : undefined
  };

  return info;
}

/** 全量扫描本机 AI 编辑器 / 桌面应用 / CLI / 本地模型服务 */
export async function scanLocalAgents(
  importedEndpoints: ImportedEndpointRef[] = []
): Promise<LocalScanResult> {
  const agents = await Promise.all(AGENT_SPECS.map((spec) => detectAgent(spec, importedEndpoints)));
  // 已安装且可导入优先排序，方便用户第一时间看到可导入应用
  agents.sort((a, b) => {
    if (a.installed !== b.installed) return a.installed ? -1 : 1;
    if (a.importable !== b.importable) return a.importable ? -1 : 1;
    return 0;
  });
  return {
    platform: process.platform,
    homeDir: HOME,
    scannedAt: Date.now(),
    agents
  };
}
export { buildLocalModelIds } from "@myagent/protocol-sdk";
export type { ImportedEndpointRef } from "./local-agents/types.js";
export { resolveImportedCodexPath } from "./local-agents/platform.js";
export { parseCodexConfigModels } from "./local-agents/model-config.js";
export { parseClaudeSettingsModels } from "./local-agents/model-config.js";
export { parseOpenClawConfig } from "./local-agents/model-config.js";
export { mergeDiscoveredModels } from "./local-agents/model-config.js";
export { parseAntigravityModels } from "./local-agents/antigravity.js";
export { validateAntigravityModel } from "./local-agents/antigravity.js";
