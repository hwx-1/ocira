import { RemotePolicy } from "../../system/remote-policy.js";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ProjectActivityQuery } from "@myagent/protocol-sdk";
import { z } from "zod";
import { daemonDb } from "../../db/sqlite.js";
import { ProjectGuidanceStore } from "../../system/project-guidance.js";
import {
  exportProjectConversations, parseProjectConversationArchive, inspectProjectConversations, importProjectConversations,
  listImportedProjectConversations, readImportedProjectConversation, deleteImportedProjectConversation
} from "../../system/project-conversation-archive.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import { routeGroup, type RpcRoutes } from "./context.js";

export class ProjectRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "events">) {}

  private readonly conversationArchiveKey = randomBytes(32);

  readonly projectGuidance = new ProjectGuidanceStore(daemonDb);

  private archiveToken(projectPath: string, archive: unknown, expires: number): string {
    const digest = createHmac("sha256", this.conversationArchiveKey)
      .update(JSON.stringify([projectPath, expires, archive])).digest("hex");
    return `${expires}.${digest}`;
  }

  private requireArchivePreview(projectPath: string, archive: unknown, token?: string) {
    const match = /^(\d{13})\.[a-f0-9]{64}$/u.exec(token ?? "");
    const now = Date.now();
    const expires = match ? Number(match[1]) : 0;
    if (!match || expires <= now || expires > now + 600_000 ||
        !timingSafeEqual(Buffer.from(this.archiveToken(projectPath, archive, expires)), Buffer.from(match[0]))) {
      throw new Error("导入预览已失效，或文件／目标项目已更改，请重新预览");
    }
  }

  readonly routes: RpcRoutes = {
    "project.activity": ({ params, clientOwner, reply }) => {
      const owner = clientOwner();
      if (!owner) throw new Error("项目会话仅在本机桌面端可用");
      reply(daemonDb.listProjectActivity(ProjectActivityQuery.parse(params), owner));
    },
    ...routeGroup(["project.guidance.get", "project.guidance.update"], ({ method, params, clientOwner, reply }) => {
      const owner = clientOwner();
      if (!owner) throw new Error("AGENTS.md 设置仅在本机桌面端可用");
      const result = this.projectGuidance.handle(owner, method, params);
      reply(result);
    }),
    ...routeGroup([
      "project.conversations.export",
      "project.conversations.preview",
      "project.conversations.import",
      "project.conversations.list",
      "project.conversations.read",
      "project.conversations.delete"
    ], ({ method, params, stdio, remote, reply }) => {
      // This contains full transcript bodies, including opted-in project
      // information. Never expose it on WS/relay to remote paired clients.
      if (!stdio || remote) {
        throw new Error("项目对话备份仅在本机桌面端可用");
      }
      const input = z.object({
        projectPath: z.string().trim().min(1).max(4096),
        archive: z.unknown().optional(),
        confirmationToken: z.string().max(100).optional(),
        id: z.string().min(1).max(128).optional(),
        before: z.number().int().positive().safe().optional(),
        limit: z.number().int().min(1).max(100).optional()
      }).parse(params);
      if (!path.isAbsolute(input.projectPath)) throw new Error("必须选择已登记的本机项目");
      const projectPath = path.resolve(input.projectPath);
      const project = daemonDb.getProject(projectPath);
      if (!project) throw new Error("目标项目未登记或已移除");
      const count = (archive: ReturnType<typeof parseProjectConversationArchive>) => ({
        conversationCount: archive.conversations.length,
        messageCount: archive.conversations.reduce((total, conversation) => total + conversation.messages.length, 0)
      });
      let result: unknown;
      switch (method) {
        case "project.conversations.export": {
          const archive = exportProjectConversations(projectPath);
          result = { archive, ...count(archive) };
          break;
        }
        case "project.conversations.preview": {
          const archive = parseProjectConversationArchive(input.archive);
          result = {
            projectName: archive.projectName, destinationName: project.name, ...count(archive),
            ...inspectProjectConversations(projectPath, archive),
            confirmationToken: this.archiveToken(projectPath, archive, Date.now() + 600_000)
          };
          break;
        }
        case "project.conversations.import": {
          const archive = parseProjectConversationArchive(input.archive);
          this.requireArchivePreview(projectPath, archive, input.confirmationToken);
          result = importProjectConversations(projectPath, archive);
          // Imported records are inert, read-only snapshots, not live
          // chat/session history. No historySync or Agent dispatch here.
          break;
        }
        case "project.conversations.list":
          result = listImportedProjectConversations(projectPath, input.limit, input.before);
          break;
        case "project.conversations.read":
          result = readImportedProjectConversation(projectPath, input.id ?? "");
          if (!result) throw new Error("此项目不存在该对话快照");
          break;
        case "project.conversations.delete":
          result = { deleted: deleteImportedProjectConversation(projectPath, input.id ?? "") };
          break;
      }
      reply(result);
    }),
    "project.add": ({ params, reply }) => {
      const projectPath = path.resolve(String(params.path || "").trim());
      if (!projectPath || !fs.existsSync(projectPath) || !fs.statSync(projectPath).isDirectory()) {
        throw new Error(`项目目录不存在或不是文件夹: ${projectPath}`);
      }
      const name = String(params.name || "").trim() || path.basename(projectPath);
      const isNew = !daemonDb.listProjects().some((p) => p.path === projectPath);
      daemonDb.addProject(projectPath, name);
      if (isNew) this.services.events.broadcast({ type: "project.added", path: projectPath, name });
      reply({ path: projectPath, name, createdAt: Date.now() });
    },
    "project.remove": ({ params, reply }) => {
      const projectPath = path.resolve(String(params.path || "").trim());
      const removed = daemonDb.removeProject(projectPath);
      if (removed) {
        this.services.events.broadcast({ type: "project.removed", path: projectPath });
        this.services.events.emit({ type: "memory.updated" });
      }
      reply({ removed });
    },
    "project.list": ({ remote, reply }) => {
      const policy = remote ? new RemotePolicy() : undefined;
      reply(daemonDb.listProjects().filter(row => !policy?.workspaceDenial(row.path)));
    }
  };
}
