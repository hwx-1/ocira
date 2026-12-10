import { z } from "zod";
import { ModelCapabilitySchema } from "./model-pool.js";
export const SystemToolNameSchema = z.enum([
  "fs.readFile",
  "fs.writeFile",
  "fs.searchCode",
  "fs.listRoots",
  "git.diff",
  "git.status",
  "pty.execCommand",
  "job.status",
  "job.output",
  "job.kill",
  "task.spawn",
  "task.query",
  "worker.ask",
  "worker.message",
  "worker.inbox",
  "worker.wait",
  "computer.screenshot",
  "computer.click",
  "computer.type",
  "computer.keys",
  "computer.scroll"
]);
export type SystemToolName = z.infer<typeof SystemToolNameSchema>;
export const ExpertConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  modelPreference: z.object({
    tier: ModelCapabilitySchema.default("coding"),
    preferredModelId: z.string().optional(),
    temperature: z.number().min(0).max(2).default(0.2)
  }),
  allowedTools: z.array(SystemToolNameSchema).default([]),
  routingTriggers: z.array(z.string()).default([]),
  systemPrompt: z.string().min(1)
});
export type ExpertConfig = z.infer<typeof ExpertConfigSchema>;
