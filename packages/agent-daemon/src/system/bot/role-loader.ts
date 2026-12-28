import type { RetrievalQuery } from "../../rag/hybrid.js";
import fs from "node:fs";
import path from "node:path";
import type { BotRow } from "../../db/sqlite.js";
import type { ContextSource } from "../../context/sources.js";
import { buildMemoryContext } from "../memory-context.js";
import { engineSettings } from "../settings.js";
import { formatBotMcpPrompt } from "../bot-mcp.js";
import { formatBotConnectorsPrompt } from "../bot-connectors.js";
import { BOT_FILE_MAX_BYTES, ensureBotFiles, readBotFileFromDirectory } from "./files.js";
import { readBotSkills } from "./skills.js";
import { orderSkills } from "../../skills/relevance.js";
import { fileMemoryOrEmpty, memoryFileGuard, relatedTopicIndex } from "./memory-recall.js";
import { composeBotPrompt } from "./prompt.js";

function roleSkills(directory: string, query?: string | RetrievalQuery) {
  return orderSkills(readBotSkills(directory), query, skill => skill.id + " " + skill.content.slice(0, 900));
}

export function loadBotPrompt(bot: BotRow, options: {
  projectPath?: string | null;
  memoryQuery?: string;
  search?: RetrievalQuery;
  projectMemoryOnly?: boolean;
  includeMemory?: boolean;
  includeStructuredMemory?: boolean;
  contextSources?: ContextSource[];
  instruction?: string;
  externalEvent?: string | null;
  groupContext?: string | null;
  conversationContext?: string;
} = {}): string {
  // Resolve and initialize the directory once, then still read every source fresh.
  const directory = ensureBotFiles(bot);
  const enableMemory = options.includeMemory !== false && !options.externalEvent
    && engineSettings.get().personalization.memoryEnabled;
  const includeFileMemory = enableMemory && !options.projectMemoryOnly;
  const query = options.memoryQuery ?? options.instruction;
  const search = options.search ?? query;
  const memory = includeFileMemory ? fileMemoryOrEmpty(() => readBotFileFromDirectory(bot.id, directory, "MEMORY.md").content) : "";
  const basePrompt = composeBotPrompt({
    ...options,
    bot,
    soul: readBotFileFromDirectory(bot.id, directory, "SOUL.md").content,
    memory,
    memoryCurrent: options.contextSources && memory ? memoryFileGuard(path.join(directory, "MEMORY.md"), memory) : undefined,
    skills: roleSkills(directory, search),
    memoryTopics: includeFileMemory ? relatedTopicIndex(directory, search, !!options.contextSources) : undefined,
    memoryContext: enableMemory && options.includeStructuredMemory !== false
      ? buildMemoryContext(options.projectPath ?? undefined, bot.id, query, { projectOnly: options.projectMemoryOnly })
      : ""
  });
  // Restored identities start without either machine-local configuration.
  const mcpSummary = fs.existsSync(path.join(directory, "mcp.json")) ? formatBotMcpPrompt(bot) : "";
  const connectorsSummary = fs.existsSync(path.join(directory, "connectors.json")) ? formatBotConnectorsPrompt(bot) : "";
  return [basePrompt, mcpSummary, connectorsSummary].filter(Boolean).join("\n\n");
}

/** Group turns pin the complete role, including boundaries at the end of SOUL.
 * Attached checklists are independent optional records, never partial files.
 * Explicit slash skills belong to the user's request and are not part of this list. */
export function loadGroupBotRole(bot: Pick<BotRow, "id" | "name" | "persona" | "directory">, query?: string | RetrievalQuery) {
  const directory = ensureBotFiles(bot);
  const soul = readBotFileFromDirectory(bot.id, directory, "SOUL.md").content.trim();
  const details: string[] = [];
  let remaining = BOT_FILE_MAX_BYTES;
  for (const skill of roleSkills(directory, query)) {
    const body = skill.content.trim();
    if (!body) continue;
    const block = `【Bot 专属技能 (skills/)：${skill.id}】\n${body}`;
    const bytes = Buffer.byteLength(block);
    if (bytes > remaining) continue;
    remaining -= bytes;
    details.push(block);
  }
  return {
    system: `【Bot：${bot.name}】\n\n【SOUL.md — 角色设定与职责】\n${soul}`,
    details
  };
}
