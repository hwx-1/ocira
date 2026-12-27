import { z } from "zod";
import { BOT_AVATAR_ID_LIMIT } from "./bot-avatars.js";
import { ReasoningEffortSchema } from "./model-pool.js";

// A portable identity is deliberately narrower than a manual BotPackageBundle.
// Do not add machine configuration, permission grants, memories or triggers here.
export const CloudBotIdSchema = z.string().regex(/^bot_[A-Za-z0-9_-]{1,44}$/);
const version = z.string().regex(/^[a-f0-9]{64}$/);
const file = z.string().max(65536).refine((text) => {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    bytes += code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4;
  }
  return bytes <= 65536;
}, "Bot 文件超过 64 KiB");
const skill = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  content: file
}).strict();

export const CloudBotProfileSchema = z.object({
  format: z.literal(1),
  name: z.string().min(1).max(40).refine((name) => !!name.trim()),
  avatar: z.string().max(BOT_AVATAR_ID_LIMIT),
  persona: z.string().max(2000),
  templateId: z.string().max(128).nullable(),
  accentColor: z.string().max(24).nullable(),
  expertId: z.string().max(128).nullable(),
  preferredModelId: z.string().max(256).nullable(),
  reasoningEffort: ReasoningEffortSchema,
  enabled: z.boolean(),
  soul: file,
  skills: z.array(skill).max(32).refine((skills) =>
    new Set(skills.map((s) => s.id.toLowerCase())).size === skills.length)
}).strict().refine((profile) => !JSON.stringify(profile).includes("\\u0000"), "Bot 配置含无效字符");
export type CloudBotProfile = z.infer<typeof CloudBotProfileSchema>;

export const CloudBotWriteSchema = z.object({
  baseVersion: version.nullable(),
  profile: CloudBotProfileSchema
}).strict();
export const CloudBotManifestSchema = z.object({
  userId: z.string().min(1),
  // A null version is a permanent deletion marker, never a request to upload.
  bots: z.array(z.object({ id: CloudBotIdSchema, version: version.nullable() }))
});
export const CloudBotDownloadSchema = z.object({
  id: CloudBotIdSchema, version, profile: CloudBotProfileSchema
});

export interface BotSyncStatus {
  phase: "local" | "syncing" | "synced" | "partial" | "offline";
  issues: Array<{ id: string; reason: "unbound" | "conflict" | "removed" | "invalid" | "failed" }>;
}
