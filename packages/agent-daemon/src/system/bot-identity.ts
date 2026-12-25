import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import type { BotExpertSelection } from "@myagent/protocol-sdk";
import { daemonConfig } from "../config.js";
import type { BotRow } from "../db/sqlite.js";
import { cloudSession } from "./cloud-session.js";

export function botCloudOwner(): string | null {
  const { linked, cloudUrl, userId } = cloudSession.status();
  return linked && cloudUrl && userId
    ? createHash("sha256").update(JSON.stringify([cloudUrl, userId])).digest("hex")
    : null;
}

export interface BotMetaFile {
  id: string;
  name: string;
  templateId?: string | null;
  accentColor?: string | null;
}

export function botsRoot(): string {
  return path.join(daemonConfig.homeDir, "bots");
}

/** 迁移时也需要读取模板来源。只读已有的普通文件，不初始化目录或改写元数据。 */
export function readBotMetadata(row: Pick<BotRow, "id" | "directory">): BotMetaFile | null {
  try {
    const root = fs.realpathSync(botsRoot());
    const directory = fs.realpathSync(row.directory);
    if (!directory.startsWith(root + path.sep)) return null;
    const metaPath = path.join(directory, "bot.json");
    const stat = fs.lstatSync(metaPath);
    if (!stat.isFile() || stat.size > 64 * 1024) return null;
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as BotMetaFile;
    return meta && typeof meta === "object" ? meta : null;
  } catch {
    return null;
  }
}

// 仅记录旧版创建表单实际预选的值，不参与新建、运行时路由或按名称匹配。
const OLD_TEMPLATE_DEFAULTS = new Map([
  ["pr-review", "expert-code-reviewer"],
  ["bug-investigation", "expert-fullstack-coder"],
  ["security-check", "expert-security-auditor"],
  ["ci-triage", "expert-test-verifier"],
  ["release-notes", "expert-devops-engineer"],
  ["dependency-updates", "expert-devops-engineer"],
  ["docs-maintainer", "expert-tech-writer"],
  ["issue-triage", "expert-product-manager"],
  ["daily-briefing", "expert-project-manager"]
]);

/** 旧库没有选择来源。保守保留编辑过的记录、非默认选择及无法核实的首项兜底。 */
export function wasLegacyDefault(bot: BotRow): boolean {
  if (!bot.expert_id || bot.updated_at !== bot.created_at) return false;
  if (bot.expert_id === "expert-general-assistant") return true;
  const meta = readBotMetadata(bot);
  return meta?.id === bot.id && OLD_TEMPLATE_DEFAULTS.get(meta.templateId ?? "") === bot.expert_id;
}

export function botExpertSelection(bot: Pick<BotRow, "expert_id" | "legacy_expert_id">): BotExpertSelection {
  return {
    expertId: bot.expert_id || null,
    expertBinding: bot.expert_id ? "manual" : bot.legacy_expert_id ? "legacy" : "none",
    legacyExpertId: bot.legacy_expert_id ?? null
  };
}
