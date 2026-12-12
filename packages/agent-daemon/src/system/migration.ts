import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ExternalAppId,
  ExternalAppScan,
  ExternalProjectItem,
  ExternalSessionItem,
  ExternalSkillItem,
  MigrationImportItem,
  MigrationImportResult,
  MigrationScanResult
} from "@myagent/protocol-sdk";
import { daemonConfig } from "../config.js";
import { daemonDb } from "../db/sqlite.js";
import {
  importExternalSession,
  scanExternalSessions,
  type ExternalTool
} from "./history-import.js";

/**
 * 首次登录与设置页「迁移导入」引擎：
 * 按外部 App（Codex / Claude Code / Trae / Cursor / 共享 Skills）分组扫描：
 * - Skills（SKILL.md 目录，导入时完整复制到 ~/.myagent/skills/<name>）
 * - 会话历史（只读解析，按确定性 ID 导入本机对话库，避免重复）
 * - 项目目录（从外部工具工作区/会话 cwd 提取已存在的本地文件夹，一键注册到项目列表）
 */

const MYAGENT_SKILLS_DIR = path.join(daemonConfig.homeDir, "skills");

function parseFrontmatter(content: string): { name?: string; description?: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!match) return {};
  const out: { name?: string; description?: string } = {};
  for (const line of match[1].split(/\r?\n/)) {
    const m = /^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/.exec(line.trim());
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2].trim().replace(/^["']|["']$/g, "");
    if (key === "name" && val) out.name = val;
    if (key === "description" && val) out.description = val;
  }
  return out;
}

function isSkillImported(skillDirName: string): boolean {
  const dest = path.join(MYAGENT_SKILLS_DIR, skillDirName);
  return fs.existsSync(path.join(dest, "SKILL.md")) || fs.existsSync(path.join(dest, "skill.md"));
}

function scanSkillsDirs(app: ExternalAppId, dirs: string[]): ExternalSkillItem[] {
  const byId = new Map<string, ExternalSkillItem>();
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const fullPath = path.join(dir, entry.name);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (!stat.isDirectory()) continue;
      const skillFile = fs.existsSync(path.join(fullPath, "SKILL.md"))
        ? path.join(fullPath, "SKILL.md")
        : fs.existsSync(path.join(fullPath, "skill.md"))
          ? path.join(fullPath, "skill.md")
          : null;
      if (!skillFile) continue;

      let name = entry.name;
      let description = "";
      try {
        const raw = fs.readFileSync(skillFile, "utf8").slice(0, 8_192);
        const meta = parseFrontmatter(raw);
        if (meta.name) name = meta.name;
        if (meta.description) description = meta.description;
      } catch {
        /* 无法读取 frontmatter 时使用目录名 */
      }

      const id = entry.name;
      if (!byId.has(id)) {
        byId.set(id, {
          id,
          app,
          name,
          description,
          sourcePath: fullPath,
          imported: isSkillImported(id)
        });
      }
    }
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function normalizeExistingDir(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let fsPath = trimmed;
  if (fsPath.startsWith("file://")) {
    try {
      fsPath = fileURLToPath(fsPath);
    } catch {
      return null;
    }
  }
  const resolved = path.resolve(fsPath);
  // 排除系统临时目录与隐藏配置目录（如 ~/.orca/bots）
  if (resolved === os.homedir() || resolved === "/" || resolved.startsWith(os.tmpdir())) return null;
  const relToHome = path.relative(os.homedir(), resolved);
  if (relToHome.startsWith(".")) return null;
  try {
    return fs.statSync(resolved).isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

function readCodeWorkspaceFolders(workspaceFile: string): string[] {
  try {
    const raw = fs.readFileSync(workspaceFile, "utf8");
    const parsed = JSON.parse(raw) as { folders?: Array<{ path?: string }> };
    if (!Array.isArray(parsed.folders)) return [];
    const baseDir = path.dirname(workspaceFile);
    const out: string[] = [];
    for (const folder of parsed.folders) {
      if (typeof folder?.path !== "string" || !folder.path.trim()) continue;
      const abs = path.isAbsolute(folder.path) ? folder.path : path.resolve(baseDir, folder.path);
      const valid = normalizeExistingDir(abs);
      if (valid) out.push(valid);
    }
    return out;
  } catch {
    return [];
  }
}

function scanVscodeLikeProjects(appSupportDirs: string[]): string[] {
  const found = new Set<string>();
  for (const base of appSupportDirs) {
    // 1. ProjectWorkspaces/*.code-workspace (Trae 常用)
    const projWsDir = path.join(base, "ProjectWorkspaces");
    if (fs.existsSync(projWsDir)) {
      try {
        for (const name of fs.readdirSync(projWsDir)) {
          if (!name.endsWith(".code-workspace")) continue;
          for (const folder of readCodeWorkspaceFolders(path.join(projWsDir, name))) {
            found.add(folder);
          }
        }
      } catch {
        /* noop */
      }
    }
    // 2. User/workspaceStorage/*/workspace.json
    const wsStorageDir = path.join(base, "User", "workspaceStorage");
    if (fs.existsSync(wsStorageDir)) {
      try {
        for (const entry of fs.readdirSync(wsStorageDir).slice(0, 100)) {
          const wj = path.join(wsStorageDir, entry, "workspace.json");
          if (!fs.existsSync(wj)) continue;
          try {
            const parsed = JSON.parse(fs.readFileSync(wj, "utf8")) as { folder?: string; workspace?: string };
            if (typeof parsed.folder === "string") {
              const valid = normalizeExistingDir(parsed.folder);
              if (valid) found.add(valid);
            }
            if (typeof parsed.workspace === "string" && parsed.workspace.endsWith(".code-workspace")) {
              const wsPath = parsed.workspace.startsWith("file://")
                ? fileURLToPath(parsed.workspace)
                : parsed.workspace;
              for (const folder of readCodeWorkspaceFolders(wsPath)) {
                found.add(folder);
              }
            }
          } catch {
            /* noop */
          }
        }
      } catch {
        /* noop */
      }
    }
  }
  return [...found];
}

function appSupportDir(appName: string): string {
  const home = os.homedir();
  if (os.platform() === "darwin") return path.join(home, "Library", "Application Support", appName);
  if (os.platform() === "win32") return path.join(process.env.APPDATA ?? path.join(home, "AppData", "Roaming"), appName);
  return path.join(process.env.XDG_CONFIG_HOME ?? path.join(home, ".config"), appName);
}

function buildProjectsList(rawPaths: Iterable<string>, registered: Set<string>): ExternalProjectItem[] {
  const unique = new Map<string, ExternalProjectItem>();
  for (const raw of rawPaths) {
    const dir = normalizeExistingDir(raw);
    if (!dir || unique.has(dir)) continue;
    unique.set(dir, {
      path: dir,
      name: path.basename(dir) || dir,
      imported: registered.has(dir)
    });
  }
  return [...unique.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function scanClaudeJsonProjects(): string[] {
  const file = path.join(os.homedir(), ".claude.json");
  if (!fs.existsSync(file)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { projects?: Record<string, unknown> };
    return parsed.projects && typeof parsed.projects === "object" ? Object.keys(parsed.projects) : [];
  } catch {
    return [];
  }
}

export function scanExternalApps(): MigrationScanResult {
  const home = os.homedir();
  const registeredProjects = new Set(daemonDb.listProjects().map((p) => path.resolve(p.path)));
  const sessionScans = scanExternalSessions().tools;
  const sessionsByTool = new Map(sessionScans.map((t) => [t.tool, t]));

  // 1. Codex
  const codexSessions = (sessionsByTool.get("codex")?.sessions ?? []) as ExternalSessionItem[];
  const codexSkills = scanSkillsDirs("codex", [path.join(home, ".codex", "skills")]);
  const codexProjects = buildProjectsList(
    codexSessions.map((s) => s.projectPath).filter((p): p is string => Boolean(p)),
    registeredProjects
  );
  const codexDetected =
    fs.existsSync(path.join(home, ".codex")) ||
    codexSkills.length > 0 ||
    codexSessions.length > 0;

  // 2. Claude Code
  const claudeSessions = (sessionsByTool.get("claude-code")?.sessions ?? []) as ExternalSessionItem[];
  const claudeSkills = scanSkillsDirs("claude-code", [path.join(home, ".claude", "skills")]);
  const claudeProjects = buildProjectsList(
    [
      ...claudeSessions.map((s) => s.projectPath).filter((p): p is string => Boolean(p)),
      ...scanClaudeJsonProjects()
    ],
    registeredProjects
  );
  const claudeDetected =
    fs.existsSync(path.join(home, ".claude")) ||
    claudeSkills.length > 0 ||
    claudeSessions.length > 0;

  // 3. Trae (国际版 + CN 版)
  const traeSkills = scanSkillsDirs("trae", [
    path.join(home, ".trae", "skills"),
    path.join(home, ".trae-cn", "skills")
  ]);
  const traeSupportDirs = [appSupportDir("Trae"), appSupportDir("Trae CN")];
  const traeProjects = buildProjectsList(scanVscodeLikeProjects(traeSupportDirs), registeredProjects);
  const traeDetected =
    fs.existsSync(path.join(home, ".trae")) ||
    fs.existsSync(path.join(home, ".trae-cn")) ||
    traeSupportDirs.some((d) => fs.existsSync(d)) ||
    traeSkills.length > 0 ||
    traeProjects.length > 0;

  // 4. Cursor
  const cursorSessions = (sessionsByTool.get("cursor")?.sessions ?? []) as ExternalSessionItem[];
  const cursorSkills = scanSkillsDirs("cursor", [path.join(home, ".cursor", "skills")]);
  const cursorSupportDir = appSupportDir("Cursor");
  const cursorProjects = buildProjectsList(scanVscodeLikeProjects([cursorSupportDir]), registeredProjects);
  const cursorDetected =
    fs.existsSync(cursorSupportDir) ||
    fs.existsSync(path.join(home, ".cursor")) ||
    cursorSkills.length > 0 ||
    cursorSessions.length > 0;

  // 5. 共享 Agent Skills (~/.agents/skills)
  const agentsSkills = scanSkillsDirs("agents", [path.join(home, ".agents", "skills")]);
  const agentsDetected = agentsSkills.length > 0;

  const apps: ExternalAppScan[] = [
    {
      app: "codex",
      name: "Codex",
      detected: codexDetected,
      detail: codexDetected ? `${codexSkills.length} Skills · ${codexSessions.length} 会话 · ${codexProjects.length} 项目` : "未检测到",
      skills: codexSkills,
      sessions: codexSessions,
      projects: codexProjects
    },
    {
      app: "claude-code",
      name: "Claude Code",
      detected: claudeDetected,
      detail: claudeDetected ? `${claudeSkills.length} Skills · ${claudeSessions.length} 会话 · ${claudeProjects.length} 项目` : "未检测到",
      skills: claudeSkills,
      sessions: claudeSessions,
      projects: claudeProjects
    },
    {
      app: "trae",
      name: "Trae",
      detected: traeDetected,
      detail: traeDetected ? `${traeSkills.length} Skills · ${traeProjects.length} 项目` : "未检测到",
      skills: traeSkills,
      sessions: [],
      projects: traeProjects
    },
    {
      app: "cursor",
      name: "Cursor",
      detected: cursorDetected,
      detail: cursorDetected ? `${cursorSkills.length} Skills · ${cursorSessions.length} 会话 · ${cursorProjects.length} 项目` : "未检测到",
      skills: cursorSkills,
      sessions: cursorSessions,
      projects: cursorProjects
    },
    {
      app: "agents",
      name: "Agent Skills",
      detected: agentsDetected,
      detail: agentsDetected ? `${agentsSkills.length} Skills` : "未检测到",
      skills: agentsSkills,
      sessions: [],
      projects: []
    }
  ];

  return { apps, scannedAt: Date.now() };
}

export function importFromExternalApps(
  items: MigrationImportItem[],
  callbacks?: {
    onProjectAdded?: (projectPath: string, name: string) => void;
  }
): MigrationImportResult {
  const scan = scanExternalApps();
  const byApp = new Map(scan.apps.map((a) => [a.app, a]));
  const result: MigrationImportResult = {
    importedSkills: 0,
    importedSessions: 0,
    importedProjects: 0,
    skipped: 0,
    errors: []
  };

  fs.mkdirSync(MYAGENT_SKILLS_DIR, { recursive: true });

  for (const item of items) {
    const appScan = byApp.get(item.app);
    if (!appScan || !appScan.detected) continue;

    // 1. Skills
    const targetSkills = item.importAll
      ? appScan.skills
      : appScan.skills.filter((s) => (item.skillIds ?? []).includes(s.id));
    for (const skill of targetSkills) {
      if (isSkillImported(skill.id)) {
        result.skipped++;
        continue;
      }
      try {
        const dest = path.join(MYAGENT_SKILLS_DIR, skill.id);
        fs.cpSync(skill.sourcePath, dest, { recursive: true, dereference: true, force: true });
        result.importedSkills++;
      } catch (err) {
        result.errors.push(`Skill ${skill.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // 2. Sessions
    const targetSessions = item.importAll
      ? appScan.sessions
      : appScan.sessions.filter((s) => (item.sessionIds ?? []).includes(s.id));
    for (const session of targetSessions) {
      if (session.tool !== "codex" && session.tool !== "claude-code" && session.tool !== "cursor") {
        continue;
      }
      try {
        const imported = importExternalSession(session.tool as ExternalTool, session.id);
        if (imported.imported) result.importedSessions++;
        else result.skipped++;
      } catch (err) {
        result.errors.push(`会话 ${session.title}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // 3. Projects
    const targetProjects = item.importAll
      ? appScan.projects
      : appScan.projects.filter((p) => (item.projectPaths ?? []).includes(p.path));
    for (const project of targetProjects) {
      if (project.imported) {
        result.skipped++;
        continue;
      }
      try {
        const valid = normalizeExistingDir(project.path);
        if (!valid) {
          result.skipped++;
          continue;
        }
        daemonDb.addProject(valid, project.name);
        callbacks?.onProjectAdded?.(valid, project.name);
        result.importedProjects++;
      } catch (err) {
        result.errors.push(`项目 ${project.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  return result;
}
