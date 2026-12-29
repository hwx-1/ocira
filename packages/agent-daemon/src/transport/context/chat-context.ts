import path from "node:path";
import { createHash } from "node:crypto";
import type { ChatSendInput } from "@myagent/protocol-sdk";
import { daemonDb, type BotRow } from "../../db/sqlite.js";
import { expertRegistry } from "../../experts/loader.js";
import { modelPool } from "../../model-pool/gateway.js";
import type { TaskModelSelection } from "../../orchestrator/dag-engine.js";
import type { createDocumentOutput } from "../../documents/document-tools.js";
import type { DocumentPlan } from "../../documents/document-intent.js";
import type { ProjectGuidanceStore } from "../../system/project-guidance.js";
import { requireSummonedSkillsPrompt, type LocalSkillScanOptions } from "../../skills/local-skills.js";
import { createTurnRetrieval } from "../../rag/turn.js";
import { buildScopedMemorySources } from "../../system/memory-context.js";
import type { ContextSource } from "../../context/sources.js";
import { loadBotPrompt, readBotMetadata } from "../../system/bot-store.js";
import { buildBotFirstRunRules, findBotTemplate } from "../../system/bot-templates.js";
import { buildDirectives } from "../../system/directives.js";
import { canSaveChatAssets } from "../../system/generated-assets.js";
import { captureChatRead } from "../../system/thread-memory.js";
import { historySync } from "../../system/history-sync.js";
import { engineSettings } from "../../system/settings.js";
import { browserRequest } from "../../intent/browser.js";
import { BOT_CHAT_SYSTEM_PROMPT, CHAT_ASSET_RULE, CHAT_INLINE_RULE, CHAT_SYSTEM_PROMPT } from "./chat-prompts.js";

interface ChatTurn {
  input: ChatSendInput;
  sessionId: string;
  existing?: ReturnType<typeof daemonDb.getChatSession>;
  bot?: BotRow;
  summonedBot?: BotRow;
  lastText: string;
  sessionProject?: string | null;
  incomingProject?: string;
  remote: boolean;
  isFirstRunKickoff: boolean;
  owner(): string | undefined;
  projectGuidance: ProjectGuidanceStore;
  skillOptions(extra: { workspacePath?: string; bot?: BotRow }): LocalSkillScanOptions;
}

/** Resolve the current turn without changing the session's project or persistent Bot binding. */
export function buildChatContext(turn: ChatTurn) {
  const { input, bot, summonedBot, lastText, sessionId, existing, sessionProject, incomingProject, isFirstRunKickoff } = turn;
  const activeBot = summonedBot ?? bot;
  // appendChatTurn persists the binding only on creation. A later path
  // hint or temporary mention must not widen an existing unbound session.
  const binding = existing?.groupId ? daemonDb.getGroup(existing.groupId)?.project_path
    : existing ? existing.projectPath : sessionProject;
  const project = binding && path.isAbsolute(binding) ? daemonDb.getProject(path.resolve(binding)) : undefined;
  const memoryProjectPath = project?.path;
  const usesOwnBotPrompt = bot && (!summonedBot || summonedBot.id === bot.id);
  const read = turn.remote ? () => false : captureChatRead(sessionId, turn.owner);
  const canReadMemory = () => read()
    && (!project || daemonDb.getProject(project.path)?.createdAt === project.createdAt)
    && (!usesOwnBotPrompt || Boolean(daemonDb.getBot(bot.id)?.enabled));
  const retrieval = createTurnRetrieval({
    audience: turn.remote ? "external" : existing?.groupId ? "project" : "private",
    projectPath: memoryProjectPath, botId: usesOwnBotPrompt ? bot.id : undefined, query: lastText,
    tracking: turn.remote ? undefined : { threadKind: "chat", threadId: sessionId }
  }, {
    canReadMemory,
    memory: buildScopedMemorySources
  });
  const guidance: ContextSource[] = [];
  const role: ContextSource[] = [];
  // Only an established binding (or the first turn's explicit project), never
  // a temporary @mention, pasted history or an extra root, selects the project.
  const guidanceProject = existing ? existing.projectPath : sessionProject;
  const guidanceOwner = guidanceProject && !turn.remote ? turn.owner() : undefined;
  if (guidanceOwner && guidanceProject && !existing?.groupId && !existing?.archivedAt) {
    guidance.push(...turn.projectGuidance.sources(guidanceOwner, guidanceProject, () =>
      turn.owner() === guidanceOwner && (!existing || historySync.canUseConversation(sessionId, existing.createdAt))));
  }
  // Configuration examples compete with native tool calls on factual questions.
  const lookup = activeBot && !turn.remote && !isFirstRunKickoff && browserRequest(lastText).lookup;
  const botAutomations = usesOwnBotPrompt && !lookup ? daemonDb.listBotAutomations(bot.id) : [];
  const botAutomationsSummary = bot && botAutomations.length > 0
    ? `【当前 Bot 的自动化任务清单（供提案引用）】\n${botAutomations.map((a) => `- id=${a.id} | 名称=${a.name} | 类型=${a.trigger_type}${a.schedule ? ` (${a.schedule})` : ""} | 状态=${a.enabled ? "已启用" : "已暂停"}`).join("\n")}`
    : "";
  const botFirstRunSystem = isFirstRunKickoff && usesOwnBotPrompt
    ? buildBotFirstRunRules({
        botName: bot.name,
        template: findBotTemplate(readBotMetadata(bot)?.templateId),
        hasProject: Boolean(bot.project_path),
        hasPausedAutomations: botAutomations.some((item) => !item.enabled)
      })
    : "";
  const selectedExpert = !activeBot && input.expertId ? expertRegistry.getExpert(input.expertId) : undefined;
  if (!activeBot && input.expertId && !selectedExpert) {
    throw new Error(`指定的专家不存在或已停用: ${input.expertId}`);
  }
  // 普通对话模式无代码执行工具，不注入【交付验收清单】，避免模型在纯问答里堆砌空洞的验收模板。
  const summonedSkillPrompt = input.skillIds?.some((id) => id.trim())
    ? requireSummonedSkillsPrompt(input.skillIds,
      turn.skillOptions({ workspacePath: memoryProjectPath ?? undefined, bot: activeBot })).prompt
    : "";
  // A temporary mention in a group inherits the same project-only scope as the bound Bot.
  const persona = activeBot && loadBotPrompt(activeBot, {
    ...retrieval.botOptions(), ...(!usesOwnBotPrompt && { includeMemory: false }), contextSources: role
  });
  const mention = summonedBot && !usesOwnBotPrompt
    ? `【本轮由用户通过 @ 召唤「${summonedBot.name}」${bot ? "协同" : ""}作答】` : "";
  const system = activeBot
    ? [persona, mention, ...(lookup ? [] : [botAutomationsSummary, BOT_CHAT_SYSTEM_PROMPT])]
    : [selectedExpert?.systemPrompt, CHAT_SYSTEM_PROMPT];
  const scopeNotice = existing?.groupId
    ? "【群内单聊】只和用户单独交流；此对话不会发到群里，不会自动派发任务，也不写入群项目文件。"
    : "";
  // 远程调用只使用已经通过项目范围检查的显式目录，不复用本机保存的路径。
  const assetProject = existing?.groupId ? undefined
    : turn.remote ? incomingProject : sessionProject ?? summonedBot?.project_path ?? undefined;
  const saveAssets = !lookup && Boolean(assetProject) && canSaveChatAssets(engineSettings.get().sandbox);
  const instructions = [
    ...system, scopeNotice, lookup ? "" : saveAssets ? CHAT_ASSET_RULE : CHAT_INLINE_RULE, summonedSkillPrompt, buildDirectives()
  ].filter(Boolean).join("\n\n");
  const contextSources = retrieval.assemble(guidance, role);
  return {
    activeBot, memoryProjectPath, selectedExpert, instructions, botFirstRunSystem, contextSources, assetProject, saveAssets,
    memoryReadGuard: canReadMemory, memoryProjectOnly: Boolean(existing?.groupId)
  };
}

export interface ChatStreamContext {
  activeBotId?: string;
  projectPath?: string;
  saveAssets: boolean;
  system: string;
  contextSources: readonly ContextSource[];
  botFirstRunSystem: string;
  documentPlan?: DocumentPlan;
  modelSelection?: TaskModelSelection;
}

export function chatPolicy(options: ChatStreamContext, remote: boolean) {
  const offerDocumentTool = options.documentPlan && modelPool.supportsChatTools(options.modelSelection);
  // Some native CLIs don't accept a new system prompt on resume. Rebuild
  // their conversation from Ocira history if scope/settings/recall changes,
  // instead of reusing a session that still contains a forgotten memory.
  // Hash the actual typed snapshot, not tags that can also appear in pasted text.
  const cliContext = "ocira-v3:" + createHash("sha256").update(JSON.stringify([
    options.activeBotId, options.projectPath ?? null, options.saveAssets, remote,
    options.system, options.contextSources, options.documentPlan ? [options.documentPlan, offerDocumentTool] : false
  ])).digest("hex") + ":";
  const currentSystem = [options.system, options.botFirstRunSystem].filter(Boolean).join("\n\n");
  return { cliContext, currentSystem, offerDocumentTool };
}

export function chatDocumentRule(toolOffered: boolean | undefined, documents?: ReturnType<typeof createDocumentOutput>) {
  return toolOffered ? documents?.rule : documents
    ? "请直接输出完整 Markdown 文档，用一级标题写文档名称，二级标题分章。本机会从最终正文生成文件，不要编造路径或下载链接。"
    : undefined;
}
