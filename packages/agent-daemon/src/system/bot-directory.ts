import fs from "node:fs";
import path from "node:path";
import { daemonConfig } from "../config.js";
import type { BotRow } from "../db/sqlite.js";

export function botsRoot(): string {
  return path.join(daemonConfig.homeDir, "bots");
}

/** 名称只用于展示；目录由 bot id 派生，避免恶意名称、Unicode 或路径分隔符造成逃逸。 */
export function defaultBotDirectory(botId: string): string {
  const safeId = botId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48) || "bot";
  return path.join(botsRoot(), safeId);
}

export function isInside(parent: string, candidate: string): boolean {
  const rel = path.relative(parent, candidate);
  return rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel));
}

/** 返回经过真实路径约束的 Bot 目录；已存在的目录不得通过符号链接指向 Bots 根目录之外。 */
export function resolveBotDirectory(row: Pick<BotRow, "id" | "directory">): string {
  const root = path.resolve(botsRoot());
  const configured = row.directory ? path.resolve(row.directory) : defaultBotDirectory(row.id);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const realRoot = fs.realpathSync(root);
  fs.mkdirSync(configured, { recursive: true, mode: 0o700 });
  const realDirectory = fs.realpathSync(configured);
  if (!isInside(realRoot, realDirectory)) throw new Error("Bot 目录越出了允许的 Bots 根目录");
  return realDirectory;
}
