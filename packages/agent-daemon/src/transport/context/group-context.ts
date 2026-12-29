import type { CoreMessage } from "ai";
import { groupHandoffSnapshot, groupReferenceDetails, recentGroupDialogue } from "../../system/group-handoff.js";
import { daemonDb, groupProjectPaths, type BotRow } from "../../db/sqlite.js";
import { createTurnRetrieval } from "../../rag/turn.js";
import { captureGlobalMemory } from "../../system/memory-access.js";
import { buildScopedMemorySources } from "../../system/memory-context.js";
import { loadGroupBotRole } from "../../system/bot-store.js";
import { formatGroupSoulPrompt } from "../../system/group-soul.js";
import { buildDirectives } from "../../system/directives.js";
import { canSaveChatAssets } from "../../system/generated-assets.js";
import { engineSettings } from "../../system/settings.js";
import { browserRequest } from "../../intent/browser.js";
import { CHAT_ASSET_RULE, CHAT_INLINE_RULE, GROUP_CHAT_SYSTEM_PROMPT } from "./chat-prompts.js";

interface GroupTurn {
  groupId: string;
  threadId?: string;
  projectPath: string;
  replyToId: number;
  userContent: string;
  replyQuote?: string;
  skillsPrompt?: string;
  direction?: string;
}

/** All responders see the same conversation, including on retries. */
export function snapshotGroupTurn(options: GroupTurn) {
  const references = groupReferenceDetails(options.groupId, options.projectPath, options.replyToId);
  const userPrompt = [options.replyQuote, options.userContent].filter(Boolean).join("\n\n");
  const groupNames = new Map(daemonDb.listBots().map((bot) => [bot.id, bot.name]));
  const snapshot = groupHandoffSnapshot(options.groupId, options.replyToId);
  const dialogue = recentGroupDialogue(options.groupId, options.replyToId, 128, options.threadId);
  const groupHistory: CoreMessage[] = dialogue.messages.map((message): CoreMessage => {
    const author = message.sender === "user" ? "用户" : groupNames.get(message.botId ?? "") ?? "系统";
    const body = message.kind === "result" && typeof message.meta?.result === "string" ? message.meta.result
      : message.kind === "result" && typeof message.meta?.error === "string" ? `执行失败：${message.meta.error}` : message.content;
    return { role: message.sender === "user" ? "user" : "assistant", content: `【${author}】${body}` };
  });
  const groupHandoff = {
    // A single version and source cutoff for every responder and retry of this turn.
    core: snapshot.core + (dialogue.gap ? "\n部分较旧的群消息未包含；依据不足时请用户引用原文。" : ""),
    historyLength: groupHistory.length
  };
  return { groupHistory, userPrompt, groupHandoff, references };
}

export function buildGroupReply(
  options: GroupTurn,
  freshBot: BotRow,
  snapshot: ReturnType<typeof snapshotGroupTurn>
) {
  const { groupHistory, userPrompt, groupHandoff, references } = snapshot;
  const lookup = !options.direction && browserRequest(options.userContent).lookup;
  const rosterNames = lookup ? [] : daemonDb
    .listGroupMembers(options.groupId)
    .map((id) => daemonDb.getBot(id))
    .filter((member): member is BotRow => Boolean(member && member.enabled))
    .map((member) => member.name);
  const rosterHint = rosterNames.length > 0 ? `当前群内可并行派活的启用成员：${rosterNames.join("、")}。` : "";
  const roleDirective = `【并发群聊分工提醒】你是群内成员「${freshBot.name}」。${rosterHint}请严格基于你的身份与职责视角并发作答，聚焦你最擅长的部分，不要机械复读其他成员的视角。`;
  const saveAssets = !options.direction && !lookup && Boolean(options.projectPath) && canSaveChatAssets(engineSettings.get().sandbox);
  const retrieval = createTurnRetrieval({
    audience: "project", projectPath: options.projectPath, query: options.userContent
  }, {
    canReadMemory: captureGlobalMemory(),
    memory: buildScopedMemorySources
  });
  const role = loadGroupBotRole(freshBot, retrieval.compiled());
  const group = daemonDb.getGroup(options.groupId);
  const groupSoulBlock = formatGroupSoulPrompt(group?.group_soul);
  const linkedProjects = group ? groupProjectPaths(group) : [];
  const multiProjectHint = linkedProjects.length > 1
    ? `【本群关联项目】主项目：${linkedProjects[0]}；附加关联项目：${linkedProjects.slice(1).join("、")}。`
    : undefined;
  const contextSources = retrieval.assemble();
  const discussion = lookup
    ? "你在群聊中回答用户问题，以自己的身份回复，保持简短，不要代替他人发言。"
    : GROUP_CHAT_SYSTEM_PROMPT;
  const system = [
    role.system,
    groupSoulBlock,
    multiProjectHint,
    options.direction || lookup ? undefined : roleDirective,
    options.skillsPrompt,
    options.direction ?? discussion,
    lookup ? undefined : saveAssets ? CHAT_ASSET_RULE : CHAT_INLINE_RULE,
    buildDirectives()
  ]
    .filter(Boolean)
    .join("\n\n");

  const messages: CoreMessage[] = [...groupHistory, { role: "user", content: userPrompt }];
  return {
    system, contextSources, messages, saveAssets,
    groupHandoff: { ...groupHandoff, details: [...role.details, ...references] }
  };
}
