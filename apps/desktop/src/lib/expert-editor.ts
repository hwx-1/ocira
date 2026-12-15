import type { ExpertCapability, ExpertConfig, ExpertDomain, ExpertInvocationMode, ExpertSaveParams } from "@myagent/protocol-sdk";

type ModelPreference = NonNullable<ExpertSaveParams["modelPreference"]>;
export interface ExpertDraft {
  id: string;
  name: string;
  description: string;
  domain: ExpertDomain;
  skillsText: string;
  verificationText: string;
  invocationMode: ExpertInvocationMode;
  capabilities: ExpertCapability[];
  systemPrompt: string;
  tier: ModelPreference["tier"];
  temperature: string;
  preferredModelId: string;
}

export type ExpertFilters = {
  query: string;
  domain: "all" | ExpertDomain;
  source: "all" | ExpertConfig["source"];
  state: "all" | "enabled" | "disabled";
};

export const DEFAULT_EXPERT_FILTERS: ExpertFilters = { query: "", domain: "all", source: "all", state: "all" };

export function expertDraft(expert?: ExpertConfig): ExpertDraft {
  return {
    id: expert?.id ?? "",
    name: expert?.name ?? "",
    description: expert?.description ?? "",
    domain: expert?.domain ?? "engineering",
    skillsText: expert?.skills.join(", ") ?? "",
    verificationText: expert?.verification.join("\n") ?? "",
    invocationMode: expert?.invocationMode ?? "manual",
    capabilities: expert ? [...expert.capabilities] : ["read"],
    systemPrompt: expert?.systemPrompt ?? "",
    tier: expert?.modelPreference?.tier ?? "coding",
    temperature: String(expert?.modelPreference?.temperature ?? 0.2),
    preferredModelId: expert?.modelPreference?.preferredModelId ?? ""
  };
}

const normalized = (text: string) => text.normalize("NFKC").toLocaleLowerCase();
export function filterExpertLibrary(experts: readonly ExpertConfig[], filters: ExpertFilters): ExpertConfig[] {
  const terms = normalized(filters.query.trim()).split(/\s+/).filter(Boolean);
  return experts.filter(expert => {
    if (filters.domain !== "all" && expert.domain !== filters.domain) return false;
    if (filters.source !== "all" && expert.source !== filters.source) return false;
    if (filters.state !== "all" && expert.enabled !== (filters.state === "enabled")) return false;
    if (!terms.length) return true;
    const text = normalized([expert.id, expert.name, expert.description, expert.domain, expert.pluginId, ...expert.skills].join(" "));
    return terms.every(term => text.includes(term));
  });
}

export function nextExpertId(visible: readonly ExpertConfig[], selected: string | null): string | null {
  return visible.some(expert => expert.id === selected) ? selected : visible[0]?.id ?? null;
}

export function selectExpertByOffset(ids: readonly string[], id: string, key: string): string | undefined {
  const index = ids.indexOf(id);
  if (index < 0) return undefined;
  if (key === "Home") return ids[0];
  if (key === "End") return ids.at(-1);
  if (key === "ArrowDown") return ids[Math.min(index + 1, ids.length - 1)];
  if (key === "ArrowUp") return ids[Math.max(0, index - 1)];
}

function splitList(value: string, delimiter: RegExp): string[] {
  return value.split(delimiter).map(item => item.trim()).filter(Boolean);
}

const sameCapabilities = (left: ExpertCapability[], right: ExpertCapability[]) =>
  left.length === right.length && left.every(value => right.includes(value));

export type ExpertSaveIssue = "id" | "idDuplicate" | "name" | "prompt" | "skills" | "verification" | "temperature" | "description";

export function expertSaveInput(
  draft: ExpertDraft, original: ExpertConfig | undefined, knownIds: ReadonlySet<string>
): { input: ExpertSaveParams & { createOnly: boolean } } | { issue: ExpertSaveIssue } {
  const id = original?.id ?? draft.id.trim();
  const name = draft.name.trim();
  const description = draft.description.trim();
  const systemPrompt = draft.systemPrompt.trim();
  const skills = [...new Set(splitList(draft.skillsText, /[\n,，]/))];
  const verification = splitList(draft.verificationText, /\n/);
  const temperature = Number(draft.temperature);
  if (!id || (!original && (id.length > 80 || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id)))) return { issue: "id" };
  if (!original && knownIds.has(id)) return { issue: "idDuplicate" };
  if (!name || name.length > 80) return { issue: "name" };
  if (!systemPrompt || systemPrompt.length > 50_000) return { issue: "prompt" };
  if (description.length > 1_000) return { issue: "description" };
  if (skills.length > 40 || skills.some(skill => skill.length > 80)) return { issue: "skills" };
  if (verification.length > 30 || verification.some(item => item.length > 300)) return { issue: "verification" };
  if (!draft.temperature.trim() || !Number.isFinite(temperature) || temperature < 0 || temperature > 2) return { issue: "temperature" };
  return { input: {
    id, name, description, systemPrompt, skills, verification, domain: draft.domain,
    invocationMode: draft.invocationMode, createOnly: !original,
    // Legacy experts may declare only one tool within an inferred capability.
    // Omitting identical capabilities preserves their exact on-disk tool list.
    ...(!original || !sameCapabilities(draft.capabilities, original.capabilities) ? { capabilities: draft.capabilities } : {}),
    modelPreference: { tier: draft.tier, temperature, preferredModelId: draft.preferredModelId.trim() || undefined }
  } };
}
