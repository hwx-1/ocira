import { compileRetrieval, scoreCandidate, type RetrievalQuery } from "../rag/hybrid.js";

/** Candidates already passed visibility checks. Pins stay first and equal scores
 * retain the catalog's priority and source ordering. Never search resource files. */
export function orderSkills<T extends { name: string; pinned?: boolean }>(
  skills: readonly T[], query: string | RetrievalQuery | undefined, description: (skill: T) => string
): readonly T[] {
  if (!query || skills.length < 2) return skills;
  const search = typeof query === "string" ? compileRetrieval(query) : query;
  if (!search.words.size && !search.signals.size && !search.text) return skills;
  return skills.map(skill => ({
    skill, score: 2 * scoreCandidate(skill.name.slice(0, 256), search) + scoreCandidate(description(skill).slice(0, 1000), search)
  })).sort((a, b) => Number(!!b.skill.pinned) - Number(!!a.skill.pinned) || b.score - a.score)
    .map(item => item.skill);
}
