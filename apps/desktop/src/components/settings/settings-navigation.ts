/** Pure settings routing/search. Current section is unchanged until selection. */
export interface SearchableSetting<Id extends string = string> {
  id: Id;
  label: string;
  aliases: readonly string[];
}

const normalize = (value: string) => value.normalize("NFKC").toLowerCase().trim();
const compact = (value: string) => normalize(value).replace(/[\s._/\\-]+/g, "");

export function findSettings<Id extends string>(
  definitions: readonly SearchableSetting<Id>[], query: string
): Id[] {
  const input = normalize(query);
  if (!input) return definitions.map(item => item.id);
  const terms = input.split(/[\s\u3000]+/u).filter(Boolean);
  const keyword = compact(input);
  const scores = definitions.flatMap(({ id, label, aliases }, order) => {
    const names = [id, label].map(normalize);
    const keys = aliases.map(normalize);
    const haystack = [...names, ...keys].join(" ");
    const simple = compact(haystack);
    if (!terms.every(term => haystack.includes(term)) && (!keyword || !simple.includes(keyword))) return [];
    const score = names.includes(input) ? 0
      : names.some(name => name.startsWith(input)) ? 1
      : keys.some(key => key === input || key.startsWith(input + " ")) ? 2
      : names.some(name => name.includes(input)) ? 3
      : 4;
    return [{ id, score, order }];
  });
  return scores.sort((a, b) => a.score - b.score || a.order - b.order).map(item => item.id);
}

/** Bounds (not rotation) keep the focused keyboard result predictable. */
export function moveSetting<Id extends string>(
  ids: readonly Id[], active: Id | null, key: string
): Id | undefined {
  if (key === "Home") return ids[0];
  if (key === "End") return ids.at(-1);
  const i = active === null ? -1 : ids.indexOf(active);
  if (key === "ArrowDown") return ids[Math.min(i + 1, ids.length - 1)];
  if (key === "ArrowUp") return ids[i < 0 ? ids.length - 1 : Math.max(i - 1, 0)];
}

export function resolveSettingRoute<Id extends string>(requested: unknown, allowed: readonly Id[], fallback: Id): Id {
  return typeof requested === "string" && allowed.includes(requested as Id) ? requested as Id : fallback;
}
