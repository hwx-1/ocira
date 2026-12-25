import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  CloudBotDownloadSchema, CloudBotIdSchema, CloudBotManifestSchema, CloudBotProfileSchema,
  type BotSyncStatus, type CloudBotProfile
} from "@myagent/protocol-sdk";
import { daemonDb, type BotRow, type DaemonDatabase } from "../db/sqlite.js";
import { botCloudOwner, readBotMetadata } from "./bot-identity.js";
import { botsRoot, defaultBotDirectory, ensureBotFiles, listBotSkills, readBotFile } from "./bot-store.js";
import { cloudSession } from "./cloud-session.js";
import { historySync } from "./history-sync.js";
import { sensitiveMemoryReason } from "../memory/privacy.js";

function profileVersion(profile: CloudBotProfile) {
  return createHash("sha256").update(JSON.stringify(profile)).digest("hex");
}

function portableProfile(bot: BotRow): CloudBotProfile {
  // Automatic uploads must not follow a redirected Bot home or skill tree.
  if (path.dirname(path.resolve(bot.directory)) !== path.resolve(botsRoot()) ||
      (fs.existsSync(bot.directory) && !fs.lstatSync(bot.directory).isDirectory())) {
    throw new Error("Bot 目录无效");
  }
  const soul = readBotFile(bot, "SOUL.md").content;
  const meta = readBotMetadata(bot);
  const skills = listBotSkills(bot, true).map(({ id, content }) => ({ id, content }))
    .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const profile = CloudBotProfileSchema.parse({
    format: 1, name: bot.name, avatar: bot.avatar, persona: bot.persona,
    templateId: meta?.templateId ?? null, accentColor: meta?.accentColor ?? null,
    expertId: bot.expert_id, preferredModelId: bot.preferred_model_id,
    reasoningEffort: bot.reasoning_effort ?? "default", enabled: !!bot.enabled, soul, skills
  });
  // Inspect free text before making any request containing profile content.
  const fields = [...Object.values(profile), ...skills.flatMap(s => [s.id, s.content])];
  for (const field of fields) {
    if (typeof field === "string" && (sensitiveMemoryReason(field) || field.includes(bot.directory) ||
        (bot.project_path && field.includes(bot.project_path)))) throw new Error("Bot 内容不适合自动备份");
  }
  return profile;
}

function restore(db: DaemonDatabase, id: string, version: string, profile: CloudBotProfile) {
  if (db.hasBotIdentity(id)) throw new Error("Bot 标识已占用");
  // Even when SQLite was reset the old directory may hold unrelated private
  // data. Always create a fresh directory, never merge with leftover files.
  fs.mkdirSync(botsRoot(), { recursive: true, mode: 0o700 });
  const directory = fs.mkdtempSync(defaultBotDirectory(id) + "-");
  const { name, avatar, expertId, persona, preferredModelId, reasoningEffort, enabled } = profile;
  const bot = { id, directory, name, avatar, persona, expertId, preferredModelId, reasoningEffort, enabled };
  try {
    ensureBotFiles(bot, {
      soulContent: profile.soul, templateId: profile.templateId, accentColor: profile.accentColor,
      skills: profile.skills.map(skill => ({ ...skill, name: skill.id, line: "" }))
    });
    db.createBot({ ...bot, cloudVersion: version, approvalMode: "manual", agentRunner: "builtin", projectPath: null });
  } catch (err) {
    fs.rmSync(directory, { recursive: true, force: true });
    throw err;
  }
}

/** Back up edits and restore missing identities. Never replace an existing
 * desktop's files, re-enable its automations or delete its chat history. */
export class BotSyncManager {
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private queued = false;
  private controller = new AbortController();
  private status: BotSyncStatus = { phase: "local", issues: [] };

  constructor(
    private readonly notify: (event: Record<string, unknown>) => void,
    private readonly db: DaemonDatabase = daemonDb
  ) {}

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => void this.syncNow(), 60_000);
    this.timer.unref();
    this.onSessionChanged(true);
  }

  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    this.queued = false;
    this.controller.abort();
  }

  onSessionChanged(savedSession = false) {
    this.controller.abort();
    this.controller = new AbortController();
    const owner = botCloudOwner();
    const { userId } = cloudSession.status();
    if (owner && userId) {
      this.db.bindLegacyBots(historySync.canBindLegacyBots(userId, savedSession) ? owner : null);
    }
    this.notify({ type: "bot.accountChanged" });
    void this.syncNow();
  }

  getStatus(): BotSyncStatus {
    return botCloudOwner() ? this.status : { phase: "local", issues: [] };
  }

  private publish(phase: BotSyncStatus["phase"], issues: BotSyncStatus["issues"] = []) {
    this.status = { phase, issues };
    this.notify({ type: "bot.sync", status: this.status });
  }

  syncNow(): Promise<void> {
    if (!botCloudOwner()) {
      this.publish("local");
      return Promise.resolve();
    }
    this.queued = true;
    if (!this.running) {
      this.publish("syncing");
      this.running = this.drain().finally(() => { this.running = undefined; });
    }
    return this.running;
  }

  private async drain() {
    while (this.queued) {
      this.queued = false;
      const owner = botCloudOwner();
      if (!owner) return this.publish("local");
      const { signal } = this.controller;
      try {
        const issues = await this.syncAccount(owner, signal);
        if (!signal.aborted && owner === botCloudOwner() && !this.queued) {
          this.publish(issues.length ? "partial" : "synced", issues);
        }
      } catch {
        // Never log a token, path, remote response or rejected profile.
        if (!signal.aborted) this.publish(botCloudOwner() ? "offline" : "local");
      }
    }
  }

  private async syncAccount(owner: string, signal: AbortSignal) {
    const { cloudUrl, userId } = cloudSession.status();
    const token = await cloudSession.getAccessToken();
    const checkSession = () => {
      if (signal.aborted || owner !== botCloudOwner() || !token) throw new Error("会话已变化");
    };
    const request = async (suffix: string, method = "GET", body?: unknown) => {
      checkSession();
      const res = await fetch(cloudUrl + "/v1/bots" + suffix, {
        method, redirect: "error", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)])
      });
      if (!res.ok) throw new Error("Bot 备份请求失败");
      const data: unknown = await res.json();
      checkSession();
      return data;
    };
    const manifest = CloudBotManifestSchema.parse(await request(""));
    checkSession();
    if (manifest.userId !== userId) throw new Error("账号不匹配");
    const remote = new Map(manifest.bots.map(b => [b.id, b.version]));
    const local = new Map(this.db.botCloudState(owner).map(b => [b.id, b]));
    const issues: BotSyncStatus["issues"] = this.db.listBots()
      .filter(bot => !local.has(bot.id)).map(bot => ({ id: bot.id, reason: "unbound" }));
    for (const id of new Set([...local.keys(), ...remote.keys()])) {
      checkSession();
      const state = local.get(id);
      const version = remote.get(id);
      try {
        CloudBotIdSchema.parse(id);
        if (state?.deleted) {
          if (version !== null) await request("/" + id, "DELETE");
        } else if (version === null) {
          // Keep the other machine's local copy, but never resurrect its backup.
          if (state) issues.push({ id, reason: "removed" });
        } else if (state) {
          const bot = this.db.getBot(id);
          if (!bot) continue; // deleted while another Bot was in flight
          let profile: CloudBotProfile;
          try { profile = portableProfile(bot); } catch {
            issues.push({ id, reason: "invalid" });
            continue;
          }
          const digest = profileVersion(profile);
          if (digest !== version) {
            if (version && version !== state.version) {
              issues.push({ id, reason: "conflict" });
              continue;
            }
            const reply = await request("/" + id, "PUT", { baseVersion: state.version, profile });
            checkSession();
            if ((reply as { version?: string }).version !== digest) throw new Error("备份版本不匹配");
          }
          if (state.version !== digest) this.db.markBotBackedUp(owner, id, digest);
        } else if (version) {
          const data = CloudBotDownloadSchema.parse(await request("/" + id));
          checkSession();
          if (data.id !== id || data.version !== profileVersion(data.profile)) throw new Error("备份内容不匹配");
          restore(this.db, id, data.version, data.profile);
          this.notify({ type: "bot.updated", botId: id });
        }
      } catch {
        checkSession();
        issues.push({ id, reason: "failed" });
      }
    }
    return issues;
  }
}
