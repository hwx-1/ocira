// Public Bot API. File access, recall and prompt assembly have independent implementations.
export { botsRoot, defaultBotDirectory, resolveBotDirectory } from "./bot-directory.js";
export { assertNoSecretInMemory } from "../memory/privacy.js";
export type { BotMetaFile, EnsureBotFilesOptions } from "./bot/files.js";
export { BOT_FILE_MAX_BYTES, ensureBotFiles, readBotMetadata, readBotFile, saveBotFile } from "./bot/files.js";
export { listBotSkills, saveBotSkill, deleteBotSkill } from "./bot/skills.js";
export { listBotMemoryTopics, readBotMemoryTopic, saveBotMemoryTopic, deleteBotMemoryTopic, appendBotMemory } from "./bot/memory-topics.js";
export { BOT_EVENT_MAX_CHARS, composeBotPrompt, composeBotTaskInput, buildExternalEventBlock } from "./bot/prompt.js";
export { loadBotPrompt, loadGroupBotRole } from "./bot/role-loader.js";
export { describeProjectWorkspace } from "./bot/workspace.js";
export { buildBotPackageBundle, parseBotPackageBundle } from "./bot/package.js";
