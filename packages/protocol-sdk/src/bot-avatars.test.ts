import { describe, expect, it } from "vitest";
import { BOT_AVATAR_IDS, nextBotAvatar, normalizeBotAvatarId, readBotAvatarId } from "./bot-avatars.js";
import { extractBotActionProposals } from "./bots.js";
import { CloudBotProfileSchema } from "./cloud-bots.js";

const profile = {
  format: 1, name: "QA", templateId: null, persona: "", accentColor: null, expertId: null,
  preferredModelId: null, reasoningEffort: "default", enabled: true, soul: "", skills: []
};

describe("Ocira Bot portraits", () => {
  it("keeps the twelve template IDs portable and stable", () => {
    expect(new Set(BOT_AVATAR_IDS).size).toBe(12);
    const bots: { avatar: string }[] = [];
    for (const avatar of BOT_AVATAR_IDS) {
      expect(nextBotAvatar(bots)).toBe(avatar);
      expect(normalizeBotAvatarId(avatar)).toBe(avatar);
      expect(CloudBotProfileSchema.parse({ ...profile, avatar }).avatar).toBe(avatar);
      bots.push({ avatar });
    }
    expect(nextBotAvatar([...bots, { avatar: "cat" }])).toBe("shield");
    expect(nextBotAvatar(bots.filter(b => b.avatar !== "book"))).toBe("book");
  });

  it("maps legacy displays without losing stored IDs", () => {
    const inputs = ["rabbit", "fox", "frog", "duck", "octo", "bear", "sloth", "cat",
      "rabbit-3d", "fox-3d", "bogo-3d", "sloth-3d", "clawhauser-3d", "gazelle-3d",
      "bellwether-3d", "lionheart-3d", "bonnie-3d", "stu-3d", "🛡️", "🛠", "☀️", "🦉", "🤖"];
    expect(inputs.map(normalizeBotAvatarId)).toEqual([
      "target", "search", "flask", "rocket", "sparkles", "package", "book", "bot",
      "target", "search", "lock", "book", "wrench", "sun", "book", "shield", "bot",
      "package", "shield", "wrench", "sun", "shield", "bot"
    ]);
    for (const raw of [...inputs, "future-portrait"]) expect(readBotAvatarId(" " + raw + " ")).toBe(raw);
    for (const raw of [null, undefined, " ", "__proto__", "future-portrait"]) expect(normalizeBotAvatarId(raw)).toBe("bot");
  });

  it("uses the same ID limits for a proposed Bot, import and cloud sync", () => {
    const action = { type: "propose_bot", name: "QA", purpose: "检查", avatar: "clawhauser-3d" };
    const block = ["```myagent-bot-action", JSON.stringify(action), "```"].join("\n");
    expect(extractBotActionProposals(block).proposals[0]).toMatchObject(action);
    expect(readBotAvatarId(42)).toBeUndefined();
    expect(readBotAvatarId(" ")).toBeUndefined();
    expect(readBotAvatarId("x".repeat(23) + "🐰")).toBe("x".repeat(23));
    expect(readBotAvatarId("x".repeat(25))).toHaveLength(24);
    expect(CloudBotProfileSchema.safeParse({ ...profile, avatar: "x".repeat(25) }).success).toBe(false);
  });
});
