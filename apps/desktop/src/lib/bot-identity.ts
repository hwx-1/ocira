import type { BotExpertSelection, BotTemplate, ExpertConfig, UpdateBotInput } from "@myagent/protocol-sdk";

type ExpertList = ReadonlyArray<Pick<ExpertConfig, "id" | "enabled">>;

export function selectBotExpert(expertId: string | null): BotExpertSelection {
  return { expertBinding: expertId ? "manual" : "none", expertId, legacyExpertId: null };
}

export function canBindBotExpert(expertId: string | null, experts: ExpertList): boolean {
  return expertId === null || experts.some((expert) => expert.id === expertId && expert.enabled);
}

/** Only an explicit manual selection is active. An unavailable import stays recoverable. */
export function readBotExpert(source: Partial<BotExpertSelection>, importExperts?: ExpertList): BotExpertSelection {
  if (source.expertBinding === "none") return selectBotExpert(null);
  const id = typeof source.expertId === "string" ? source.expertId.trim() : "";
  if (source.expertBinding === "manual" && id && (!importExperts || canBindBotExpert(id, importExperts))) {
    return selectBotExpert(id);
  }
  const legacyId = typeof source.legacyExpertId === "string" ? source.legacyExpertId.trim() : "";
  return legacyId || id
    ? { expertBinding: "legacy", expertId: null, legacyExpertId: legacyId || id }
    : selectBotExpert(null);
}

/** Undefined means untouched. Explicit null can also dismiss an inactive legacy binding. */
export function botExpertPatch(bot: BotExpertSelection, choice?: string | null): Pick<UpdateBotInput, "expertId"> {
  const current = readBotExpert(bot);
  if (choice === undefined || (current.expertBinding !== "legacy" && current.expertId === choice)) return {};
  return { expertId: choice };
}

type TemplateRole = Pick<BotTemplate, "line" | "watches" | "does" | "reports">;

export function initialBotRole(template: TemplateRole | null): string {
  return template ? [template.line, template.watches, template.does, template.reports].filter(Boolean).join("\n") : "";
}

export function botRoleInput(template: TemplateRole | null, text: string) {
  const persona = text.trim();
  if (!template) return { persona };
  if (persona !== initialBotRole(template).trim()) {
    // Keep the template ID for skills and automation drafts, but suppress its role defaults.
    return { persona, watches: "", does: "", reports: "" };
  }
  const { line, watches, does, reports } = template;
  return { persona: line, watches, does, reports };
}
