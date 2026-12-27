/** Portable Bot identity. Clients bundle the artwork locally, never in a Bot profile or sync payload. */
export const BOT_AVATAR_ID_LIMIT = 24;
export const DEFAULT_BOT_AVATAR = "bot";
export const BOT_AVATAR_IDS = [
  "bot", "shield", "search", "lock", "flask", "rocket",
  "package", "book", "target", "sun", "wrench", "sparkles"
] as const;
export type BotAvatarId = (typeof BOT_AVATAR_IDS)[number];

// Keep old IDs on disk so older clients can still read them. Only resolve aliases for display.
const portraitIds = new Map<string, BotAvatarId>(BOT_AVATAR_IDS.map(id => [id, id]));
const aliases: Record<BotAvatarId, readonly string[]> = {
  bot: ["cat", "🤖", "bonnie-3d"],
  shield: ["🛡", "🦉", "lionheart-3d"],
  search: ["fox", "fox-3d", "🔍"],
  lock: ["bogo-3d", "🔒"],
  flask: ["frog", "🧪"],
  rocket: ["duck", "🐧", "🚀"],
  package: ["bear", "stu-3d", "📦"],
  book: ["sloth", "sloth-3d", "bellwether-3d", "🦥", "📚"],
  target: ["rabbit", "rabbit-3d", "🐰", "🎯"],
  sun: ["gazelle-3d", "☀"],
  wrench: ["clawhauser-3d", "🛠"],
  sparkles: ["octo", "🎨", "✨"]
};
for (const id of BOT_AVATAR_IDS) {
  for (const alias of aliases[id]) portraitIds.set(alias, id);
}

/** Bound wire values without replacing an unknown ID supplied by a newer client. */
export function readBotAvatarId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const id = value.trim().slice(0, BOT_AVATAR_ID_LIMIT);
  return id.replace(/[\uD800-\uDBFF]$/, "") || undefined;
}

export function normalizeBotAvatarId(value?: string | null): BotAvatarId {
  if (typeof value !== "string") return DEFAULT_BOT_AVATAR;
  return portraitIds.get(value.trim().replace(/[\uFE0E\uFE0F]/g, "")) ?? DEFAULT_BOT_AVATAR;
}

/** Choose an unused portrait first, then the least-used one. Count old aliases as visible. */
export function nextBotAvatar(bots: readonly { avatar: string }[]): BotAvatarId {
  const counts = new Map<BotAvatarId, number>();
  for (const bot of bots) {
    const id = normalizeBotAvatarId(bot.avatar);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return BOT_AVATAR_IDS.reduce((best, id) => (counts.get(id) ?? 0) < (counts.get(best) ?? 0) ? id : best);
}
