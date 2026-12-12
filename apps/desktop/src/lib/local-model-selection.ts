import {
  buildLocalModelIds,
  type LocalAgentInfo,
  type LocalDiscoveredModel,
  type TaskModelOption
} from "@myagent/protocol-sdk";

/** CLI 默认项跟随本机配置，具体型号则始终使用该型号的通道，不能借用同应用的另一个 ID。 */
export function buildPendingLocal(
  agent: LocalAgentInfo,
  model?: LocalDiscoveredModel,
  taskModels?: TaskModelOption[] | null
) {
  const importMode = model?.baseUrl || agent.importMode === "openai-local" ? "openai-local" : "local-cli";
  const modelId = model?.id ?? (importMode === "openai-local" ? agent.defaultModel : undefined);
  const ids = buildLocalModelIds(agent.kind, modelId);
  const shortApp = agent.label.split("（")[0].trim();
  const displayName = ids.actualModelName === "default"
    ? `${shortApp}（本机默认）`
    : `${shortApp} · ${model?.label || ids.actualModelName}`;
  const scanImported = model ? Boolean(model.imported) : Boolean(agent.importedEndpointIds?.includes(ids.endpointId));
  const candidateLogicalId = (scanImported && model?.logicalModelId) || ids.logicalModelId;
  const matchingTaskModels = taskModels?.filter(
    (tm) =>
      tm.source === "local" &&
      (tm.logicalModelId === ids.logicalModelId || tm.logicalModelId === candidateLogicalId) &&
      tm.actualModelName === ids.actualModelName
  );
  const enabledMatch = matchingTaskModels?.find((tm) => tm.enabled);
  const disabled = Boolean(matchingTaskModels?.length && !enabledMatch);
  const imported = enabledMatch ? true : taskModels ? false : scanImported;
  const logicalModelId = enabledMatch?.logicalModelId || (imported ? candidateLogicalId : ids.logicalModelId);
  return {
    agent,
    logicalModelId,
    displayName,
    imported,
    disabled,
    input: {
      kind: agent.kind,
      importMode,
      binPath: agent.binPath,
      baseUrl: model?.baseUrl || agent.baseUrl,
      model: ids.actualModelName,
      displayName
    }
  };
}

export type PendingLocalSelection = ReturnType<typeof buildPendingLocal>;
