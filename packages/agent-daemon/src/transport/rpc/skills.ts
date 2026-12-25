import os from "node:os";
import path from "node:path";
import { daemonConfig } from "../../config.js";
import { daemonDb, type BotRow } from "../../db/sqlite.js";
import { scopedSkillOptions, readLocalSkillByIdOrName, scanLocalSkills, type LocalSkillScanOptions } from "../../skills/local-skills.js";
import { resolveBotDirectory } from "../../system/bot-store.js";
import type { RpcRoutes } from "./context.js";

export class SkillRpc {
  localSkillScanOptions(extra?: { workspacePath?: string; bot?: BotRow }): LocalSkillScanOptions {
    const botSkillsDir = extra?.bot ? path.join(resolveBotDirectory(extra.bot), "skills") : undefined;
    return {
      home: os.homedir(),
      myagentHome: daemonConfig.homeDir,
      workspacePath: extra?.workspacePath,
      pluginRecords: daemonDb.pluginRegistry.list(),
      ...(botSkillsDir ? { botSkillsDir, botName: extra?.bot?.name } : {})
    };
  }

  parseSkillIds(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    const ids = [...new Set(raw.map((item) => String(item ?? "").trim()).filter(Boolean))];
    if (ids.length > 12) throw new Error("每次最多选择 12 项 Skill，请分开调用。");
    return ids;
  }

  readonly routes: RpcRoutes = {
    "skills.list": ({ params, reply }) => {
      const workspacePath = typeof params.workspace === "string" && params.workspace.trim()
        ? params.workspace.trim()
        : undefined;
      const bot = typeof params.botId === "string" && params.botId.trim()
        ? daemonDb.getBot(params.botId.trim()) ?? undefined
        : undefined;
      const skills = scanLocalSkills(scopedSkillOptions(this.localSkillScanOptions({ workspacePath, bot })));
      reply(skills);
    },
    "skills.read": ({ params, reply }) => {
      const workspacePath = typeof params.workspace === "string" && params.workspace.trim()
        ? params.workspace.trim()
        : undefined;
      const bot = typeof params.botId === "string" && params.botId.trim()
        ? daemonDb.getBot(params.botId.trim()) ?? undefined
        : undefined;
      const result = readLocalSkillByIdOrName(
        {
          id: typeof params.id === "string" ? params.id : undefined,
          name: typeof params.name === "string" ? params.name : undefined
        },
        scopedSkillOptions(this.localSkillScanOptions({ workspacePath, bot }))
      );
      reply(result);
    }
  };
}
