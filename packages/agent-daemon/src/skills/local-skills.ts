import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseMarkdownFrontmatter } from "../plugin-scanner/frontmatter.js";
import type { LocalSkillScope, LocalSkillView } from "@myagent/protocol-sdk";
import type { PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { listEnabledSkills, visibleSkillRecord } from "./catalog.js";

const MAX_SKILL_BYTES = 1024 * 1024;
const SCAN_PREFIX_BYTES = 16 * 1024;
const MAX_WALK_DEPTH = 3;
const MAX_SUMMONED_TOTAL_CHARS = 48_000;
const MAX_SINGLE_SUMMONED_CHARS = 28_000;
const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", "build", "__pycache__", ".venv", "venv"]);

export interface LocalSkillScanOptions {
  home?: string;
  myagentHome?: string;
  /** 当前工作区目录（优先于其他已登记项目） */
  workspacePath?: string;
  /** 已登记项目目录列表 */
  projectPaths?: string[];
  /** 已登记的 Plugin V2 记录（提取已启用的插件 Skill） */
  pluginRecords?: PluginRecordView[];
  excludedSkillFiles?: string[];
  /** 额外扫描的 Bot 专属技能（例如 ~/.myagent/bots/<id>/skills） */
  botSkillsDir?: string;
  botName?: string;
}

interface SkillRootSpec {
  dir: string;
  source: string;
  sourceLabel: string;
  scope: LocalSkillScope;
  projectPath?: string;
}

function readPrefixUtf8(filePath: string, maxBytes: number): { text: string; size: number; mtimeMs: number } | null {
  let fd: number | null = null;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_SKILL_BYTES) return null;
    const length = Math.min(stat.size, maxBytes);
    const buffer = Buffer.alloc(length);
    fd = fs.openSync(filePath, "r");
    let offset = 0;
    while (offset < length) {
      const read = fs.readSync(fd, buffer, offset, length - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    const slice = buffer.subarray(0, offset);
    if (slice.includes(0)) return null;
    return { text: slice.toString("utf8"), size: stat.size, mtimeMs: Math.floor(stat.mtimeMs) };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function parseFallbackFrontmatter(raw: string): { data: Record<string, string>; content: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
  if (!match) return { data: {}, content: raw };
  const data: Record<string, string> = {};
  let currentKey: string | null = null;
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (kv) {
      const key = kv[1].trim();
      const value = kv[2].trim().replace(/^["']|["']$/g, "");
      if (value === "|" || value === ">") {
        data[key] = "";
        currentKey = key;
      } else {
        data[key] = value;
        currentKey = key;
      }
    } else if (currentKey && /^\s+/.test(line)) {
      const trimmed = line.trim();
      if (trimmed) {
        data[currentKey] = data[currentKey] ? `${data[currentKey]} ${trimmed}` : trimmed;
      }
    } else {
      currentKey = null;
    }
  }
  return { data, content: raw.slice(match[0].length) };
}

function extractBodySummary(markdown: string): string {
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("```") || line.startsWith("---")) continue;
    return line.replace(/^[-*>\s]+/, "").slice(0, 240);
  }
  return "";
}

function parseSkillMetadata(filePath: string, singleFile: boolean): { name: string; description: string; mtimeMs: number } | null {
  const read = readPrefixUtf8(filePath, SCAN_PREFIX_BYTES);
  if (!read) return null;

  let data: Record<string, unknown> = {};
  let body = read.text;
  try {
    const parsed = parseMarkdownFrontmatter(read.text);
    data = (parsed.data ?? {}) as Record<string, unknown>;
    body = parsed.body;
  } catch {
    const fallback = parseFallbackFrontmatter(read.text);
    data = fallback.data;
    body = fallback.content;
  }

  const looksLikeExpert = Boolean(
    data.systemPrompt
    || data.modelPreference !== undefined
    || data.allowedTools !== undefined
    || data.routingTriggers !== undefined
  );
  const declaredKind = typeof data.kind === "string" ? data.kind.trim().toLowerCase() : "";
  if (singleFile && (looksLikeExpert || (declaredKind && declaredKind !== "skill"))) return null;

  const baseName = path.basename(filePath);
  const dirName = path.basename(path.dirname(filePath));
  const fallbackName = baseName.toLowerCase() === "skill.md"
    ? dirName
    : path.basename(filePath, path.extname(filePath));

  const name = typeof data.name === "string" && data.name.trim()
    ? data.name.trim()
    : fallbackName;

  if (!name) return null;
  if (singleFile && baseName.toLowerCase() === "readme.md") return null;

  const rawDescription = typeof data.description === "string" ? data.description.trim() : "";
  if (singleFile && !rawDescription && declaredKind !== "skill") return null;

  const description = (rawDescription || extractBodySummary(body)).slice(0, 600);
  return { name, description, mtimeMs: read.mtimeMs };
}

function safeRealpath(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

function buildSkillRoots(options: LocalSkillScanOptions): SkillRootSpec[] {
  const home = path.resolve(options.home ?? os.homedir());
  const myagentHome = path.resolve(options.myagentHome ?? path.join(home, ".myagent"));
  const roots: SkillRootSpec[] = [];

  if (options.botSkillsDir) {
    roots.push({
      dir: path.resolve(options.botSkillsDir),
      source: "bot",
      sourceLabel: options.botName ? `Bot · ${options.botName}` : "Bot 专属",
      scope: "bot"
    });
  }

  const addProjectRoots = (projectPath: string) => {
    const resolved = path.resolve(projectPath);
    const label = `项目 · ${path.basename(resolved) || resolved}`;
    for (const sub of [
      path.join(".myagent", "skills"),
      path.join(".agents", "skills"),
      path.join(".claude", "skills"),
      path.join(".codex", "skills"),
      path.join(".cursor", "skills"),
      path.join(".trae", "skills")
    ]) {
      roots.push({
        dir: path.join(resolved, sub),
        source: "project",
        sourceLabel: label,
        scope: "project",
        projectPath: resolved
      });
    }
  };

  const activeWorkspace = options.workspacePath?.trim() ? path.resolve(options.workspacePath) : undefined;
  if (activeWorkspace) {
    addProjectRoots(activeWorkspace);
  }

  // 用户级本机常见 Agent / IDE Skills 目录（按优先级排列）
  const userRoots: Array<[string, string, string]> = [
    [path.join(myagentHome, "skills"), "user-myagent", "MyAgent"],
    [path.join(home, ".agents", "skills"), "user-agents", "Agents"],
    [path.join(home, ".claude", "skills"), "user-claude", "Claude"],
    [path.join(home, ".codex", "skills"), "user-codex", "Codex"],
    [path.join(home, ".cursor", "skills"), "user-cursor", "Cursor"],
    [path.join(home, ".trae", "skills"), "user-trae", "Trae"],
    [path.join(home, ".trae-cn", "skills"), "user-trae-cn", "Trae CN"],
    [path.join(home, ".gemini", "antigravity", "skills"), "user-antigravity", "Antigravity"],
    [path.join(home, ".gemini", "antigravity", "global_skills"), "user-antigravity", "Antigravity"],
    [path.join(home, ".gemini", "skills"), "user-gemini", "Gemini"],
    [path.join(home, ".windsurf", "skills"), "user-windsurf", "Windsurf"],
    [path.join(home, ".openclaw", "skills"), "user-openclaw", "OpenClaw"],
    [path.join(home, ".opencode", "skills"), "user-opencode", "OpenCode"],
    [path.join(home, ".config", "opencode", "skills"), "user-opencode", "OpenCode"]
  ];

  for (const [dir, source, sourceLabel] of userRoots) {
    roots.push({ dir, source, sourceLabel, scope: "user" });
  }

  for (const projectPath of options.projectPaths ?? []) {
    if (!projectPath?.trim()) continue;
    const resolved = path.resolve(projectPath);
    if (resolved === activeWorkspace) continue;
    addProjectRoots(resolved);
  }

  return roots;
}

function makeSkillId(spec: SkillRootSpec, name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5._-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "skill";
  return `${spec.source}:${slug}`;
}

// A project or Bot cannot import text from another directory by linking it
// into its skills tree. Keep user-managed symlink installations compatible.
function insideScopedSkillRoot(spec: SkillRootSpec, real: string) {
  if (spec.scope === "user") return true;
  const root = safeRealpath(spec.scope === "project" ? spec.projectPath! : path.dirname(spec.dir));
  if (!root) return false;
  const relative = path.relative(root, real);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}

function walkSkillRoot(
  spec: SkillRootSpec,
  dir: string,
  depth: number,
  visitedDirs: Set<string>,
  seenFiles: Set<string>,
  seenNames: Set<string>,
  out: LocalSkillView[]
): void {
  if (depth > MAX_WALK_DEPTH) return;
  const realDir = safeRealpath(dir);
  if (!realDir || visitedDirs.has(realDir) || !insideScopedSkillRoot(spec, realDir)) return;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(realDir);
  } catch {
    return;
  }
  if (!stat.isDirectory()) return;
  visitedDirs.add(realDir);

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return;
  }

  // 先检查当前目录是否直接包含 SKILL.md（遵循符号链接，兼容 npx skills 等安装方式）
  const skillEntry = entries.find((entry) => entry.name.toLowerCase() === "skill.md");
  if (skillEntry) {
    const filePath = path.join(dir, skillEntry.name);
    const realFile = safeRealpath(filePath);
    if (realFile && !seenFiles.has(realFile) && insideScopedSkillRoot(spec, realFile)) {
      const meta = parseSkillMetadata(realFile, false);
      if (meta) {
        const nameKey = meta.name.toLowerCase();
        seenFiles.add(realFile);
        if (!seenNames.has(nameKey)) {
          seenNames.add(nameKey);
          out.push({
            id: makeSkillId(spec, meta.name),
            name: meta.name,
            description: meta.description,
            source: spec.source,
            sourceLabel: spec.sourceLabel,
            scope: spec.scope,
            filePath: realFile,
            rootDir: path.dirname(realFile),
            ...(spec.projectPath ? { projectPath: spec.projectPath } : {}),
            updatedAt: meta.mtimeMs
          });
        }
      }
    }
    return;
  }

  // 根目录下支持单文件声明式 Skill（必须含有效 frontmatter）
  if (depth === 0) {
    for (const entry of entries) {
      if (entry.name.startsWith(".") || !entry.name.toLowerCase().endsWith(".md")) continue;
      const filePath = path.join(dir, entry.name);
      const realFile = safeRealpath(filePath);
      if (!realFile || seenFiles.has(realFile) || !insideScopedSkillRoot(spec, realFile)) continue;
      const meta = parseSkillMetadata(realFile, true);
      if (!meta) continue;
      const nameKey = meta.name.toLowerCase();
      seenFiles.add(realFile);
      if (seenNames.has(nameKey)) continue;
      seenNames.add(nameKey);
      out.push({
        id: makeSkillId(spec, meta.name),
        name: meta.name,
        description: meta.description,
        source: spec.source,
        sourceLabel: spec.sourceLabel,
        scope: spec.scope,
        filePath: realFile,
        rootDir: path.dirname(realFile),
        ...(spec.projectPath ? { projectPath: spec.projectPath } : {}),
        updatedAt: meta.mtimeMs
      });
    }
  }

  for (const entry of entries) {
    if (entry.name.startsWith(".") || IGNORED_DIRS.has(entry.name)) continue;
    const childPath = path.join(dir, entry.name);
    let childStat: fs.Stats;
    try {
      childStat = fs.statSync(childPath);
    } catch {
      continue;
    }
    if (!childStat.isDirectory()) continue;
    walkSkillRoot(spec, childPath, depth + 1, visitedDirs, seenFiles, seenNames, out);
  }
}

/** 扫描并返回本机已安装的全部可用 Skills（覆盖本机各 Agent/IDE 目录、项目目录与已启用插件 Skill，并自动去重）。 */
export function scanLocalSkills(options: LocalSkillScanOptions = {}): LocalSkillView[] {
  const out: LocalSkillView[] = [];
  const visitedDirs = new Set<string>();
  const seenFiles = new Set<string>(options.excludedSkillFiles);
  const seenNames = new Set<string>();

  for (const spec of buildSkillRoots(options)) {
    if (!fs.existsSync(spec.dir)) continue;
    walkSkillRoot(spec, spec.dir, 0, visitedDirs, seenFiles, seenNames, out);
  }

  // 合并插件中心已启用的 Skill（如显式导入或 npm/zip 安装的 Skill 包）
  if (options.pluginRecords?.length) {
    for (const skill of listEnabledSkills(options.pluginRecords)) {
      const realFile = safeRealpath(skill.entryFile);
      if (!realFile || seenFiles.has(realFile)) continue;
      const nameKey = skill.name.toLowerCase();
      seenFiles.add(realFile);
      if (seenNames.has(nameKey)) continue;
      seenNames.add(nameKey);
      out.push({
        id: skill.pluginId,
        name: skill.name,
        description: skill.description,
        source: "plugin",
        sourceLabel: "插件",
        scope: "plugin",
        filePath: realFile,
        rootDir: path.dirname(realFile),
        pluginId: skill.pluginId
      });
    }
  }

  return out.sort((a, b) => {
    const scopeRank = (scope: LocalSkillScope) =>
      scope === "bot" ? 0 : scope === "project" ? 1 : scope === "user" ? 2 : 3;
    return scopeRank(a.scope) - scopeRank(b.scope) || a.name.localeCompare(b.name, "zh-CN");
  });
}

/** 读取指定 Skill 的完整 Markdown 正文（校验文件存在、非二进制且不超过 1MB）。 */
export function readLocalSkillContent(skill: Pick<LocalSkillView, "filePath" | "rootDir">): string {
  const root = fs.realpathSync(skill.rootDir);
  const realFile = fs.realpathSync(skill.filePath);
  if (realFile !== root && !realFile.startsWith(root + path.sep)) {
    throw new Error("Skill 文件路径越界");
  }
  const stat = fs.statSync(realFile);
  if (!stat.isFile()) throw new Error("Skill 入口不是普通文件");
  if (stat.size > MAX_SKILL_BYTES) throw new Error("SKILL.md 超过 1MB 上限");
  const buffer = fs.readFileSync(realFile);
  if (buffer.includes(0)) throw new Error("不支持读取二进制 Skill 文件");
  return buffer.toString("utf8");
}

/** 按 id 或 name 查找本机 Skill 并读取正文。 */
export function readLocalSkillByIdOrName(
  query: { id?: string; name?: string },
  options: LocalSkillScanOptions = {}
): { skill: LocalSkillView; content: string } {
  const skills = scanLocalSkills(options);
  const idNeedle = query.id?.trim().toLowerCase();
  const nameNeedle = query.name?.trim().toLowerCase();
  const matched = skills.find(
    (item) =>
      (idNeedle && (item.id.toLowerCase() === idNeedle || item.pluginId?.toLowerCase() === idNeedle || item.name.toLowerCase() === idNeedle))
      || (nameNeedle && item.name.toLowerCase() === nameNeedle)
  );
  if (!matched) {
    throw new Error(`未找到本机 Skill: ${query.id || query.name || "(空)"}`);
  }
  return { skill: matched, content: readLocalSkillContent(matched) };
}

/**
 * 将用户通过 `/` 召唤的 Skill 列表解析为可直接注入系统/任务上下文的规范块。
 * 预览可返回 missing。模型调用入口应使用 requireSummonedSkillsPrompt，避免半份规范上线。
 */
export function buildSummonedSkillsPrompt(
  skillIds: string[] | undefined,
  options: LocalSkillScanOptions = {},
  required = false
): { prompt: string; resolved: LocalSkillView[]; missing: string[] } {
  const requested = [...new Set((skillIds ?? []).map((item) => item.trim()).filter(Boolean))];
  if (requested.length === 0) return { prompt: "", resolved: [], missing: [] };

  const catalog = scanLocalSkills(required ? scopedSkillOptions(options) : options);
  const resolved: LocalSkillView[] = [];
  const missing: string[] = [];
  const blocks: string[] = [];
  let usedChars = 0;

  for (const key of requested) {
    const needle = key.toLowerCase();
    const skill = catalog.find(
      (item) =>
        item.id.toLowerCase() === needle
        || item.name.toLowerCase() === needle
        || item.pluginId?.toLowerCase() === needle
    );
    if (!skill) {
      missing.push(key);
      continue;
    }
    if (resolved.some((item) => item.filePath === skill.filePath)) continue;
    try {
      const body = readLocalSkillContent(skill).trim();
      const block = `### Skill: /${skill.name}（来源：${skill.sourceLabel} · 目录：${skill.rootDir}）\n${body}`;
      if (body.length > MAX_SINGLE_SUMMONED_CHARS || usedChars + block.length > MAX_SUMMONED_TOTAL_CHARS) {
        if (required) throw new RangeError("显式 Skill 超出长度限制（单项 28000 字符、合计 48000 字符），请缩短正文或分开调用。");
        missing.push(key);
        continue;
      }
      blocks.push(block);
      usedChars += block.length;
      resolved.push(skill);
    } catch (error) {
      if (required && error instanceof RangeError) throw error;
      missing.push(key);
    }
  }

  if (required && missing.length) throw new Error("显式 Skill 不存在、不可读取或不属于当前项目，请检查后重新选择。");
  if (blocks.length === 0) {
    return { prompt: "", resolved: [], missing };
  }

  const header = `【用户通过 / 显式召唤的 Skill（共 ${resolved.length} 项，请严格遵循以下技能规范执行；不要未经审批执行 Skill 中提到的外部脚本）】`;
  return {
    prompt: [header, ...blocks].join("\n\n"),
    resolved,
    missing
  };
}

/** A slash selection is a user requirement, not a request to best-effort load
 * a similarly named skill from another project. */
export function scopedSkillOptions(options: LocalSkillScanOptions): LocalSkillScanOptions {
  return {
    ...options, projectPaths: [],
    // A disabled or untrusted registry entry cannot be reintroduced through
    // the same physical SKILL.md in a default directory or an alias.
    excludedSkillFiles: [...(options.excludedSkillFiles ?? []), ...(options.pluginRecords ?? []).flatMap(record => {
      if (!record.kinds.includes("skill") || visibleSkillRecord(record, options.workspacePath)) return [];
      if (record.status === "discovered" && !record.projectPath && record.trusted) return [];
      const file = record.manifest.metadata.skillFile ?? record.source.manifestPath;
      const real = typeof file === "string" && file.toLowerCase().endsWith(".md") && safeRealpath(file);
      return real ? [real] : [];
    })],
    pluginRecords: options.pluginRecords?.filter(record => visibleSkillRecord(record, options.workspacePath))
  };
}

export function requireSummonedSkillsPrompt(skillIds: string[] | undefined, options: LocalSkillScanOptions = {}) {
  return buildSummonedSkillsPrompt(skillIds, options, true);
}
