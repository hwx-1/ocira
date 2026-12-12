import fs from "node:fs";
import path from "node:path";
import matter from "gray-matter";
import type { PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";

export interface SkillDefinition {
  /** 插件记录 ID（来源限定），不是 Skill 名称。 */
  pluginId: string;
  name: string;
  description: string;
  /** SKILL.md 所在目录，所有参考资源必须位于其中。 */
  rootDir: string;
  entryFile: string;
  pinned: boolean;
  priority: number;
  fingerprint: string;
}

export interface SkillIndexEntry {
  name: string;
  description: string;
  pluginId: string;
  source: string;
  pinned: boolean;
}

const MAX_SKILL_BYTES = 1024 * 1024;
const MAX_RESOURCE_BYTES = 512 * 1024;
const MAX_PINNED_CHARS = 24_000;
const DEFAULT_CONTEXT_BUDGET_CHARS = 32_000;

function parseSkillFile(file: string): { name: string; description: string } {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > MAX_SKILL_BYTES) throw new Error("SKILL.md 超过 1MB 或不是普通文件");
  const parsed = matter(fs.readFileSync(file, "utf8"));
  const data = parsed.data as Record<string, unknown>;
  const name = String(data.name ?? path.basename(path.dirname(file))).trim();
  const description = String(data.description ?? "").trim();
  if (!name) throw new Error("Skill 缺少 name");
  if (!description) throw new Error(`Skill ${name} 缺少 description`);
  return { name, description: description.slice(0, 1000) };
}

/** 从扫描记录定位 Skill；支持 source.root 指向包目录或 SKILL.md。 */
export function skillFromRecord(record: PluginRecordView): SkillDefinition | undefined {
  if (!record.enabled || !record.manifest.kinds.includes("skill")) return undefined;
  const sourceRoot = record.source.root ?? (record.source.manifestPath ? path.dirname(record.source.manifestPath) : undefined);
  if (!sourceRoot) return undefined;
  // 多 Skill 扫描时 source.root 是 skills 根目录，metadata.skillFile/manifestPath 才是具体文件；
  // 包级 Skill 则通常使用 manifest.entry=SKILL.md。三种来源都要兼容。
  const hints = [
    typeof record.manifest.metadata.skillFile === "string" ? record.manifest.metadata.skillFile : undefined,
    record.source.manifestPath?.toLowerCase().endsWith(".md") ? record.source.manifestPath : undefined,
    typeof record.manifest.entry === "string" ? record.manifest.entry : undefined,
    "SKILL.md"
  ].filter((value): value is string => Boolean(value));
  let entryFile = "";
  for (const hint of hints) {
    const candidate = path.isAbsolute(hint) ? hint : path.resolve(sourceRoot, hint);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      entryFile = candidate;
      break;
    }
  }
  if (!entryFile) return undefined;
  const { name, description } = parseSkillFile(entryFile);
  const pinned = record.pinnedSkills.includes(name) || record.pinnedSkills.includes(record.id);
  return {
    pluginId: record.id,
    name,
    description,
    rootDir: path.dirname(entryFile),
    entryFile,
    pinned,
    priority: record.priority,
    fingerprint: record.fingerprint
  };
}

export function listEnabledSkills(records: PluginRecordView[]): SkillDefinition[] {
  const skills: SkillDefinition[] = [];
  for (const record of records) {
    try {
      const skill = skillFromRecord(record);
      if (skill) skills.push(skill);
    } catch {
      // 扫描器已产生诊断；执行链不能因为单个坏 Skill 崩溃。
    }
  }
  return skills.sort((a, b) =>
    Number(b.pinned) - Number(a.pinned) || b.priority - a.priority || a.name.localeCompare(b.name) || a.pluginId.localeCompare(b.pluginId)
  );
}

export function buildSkillIndex(skills: SkillDefinition[]): string {
  if (skills.length === 0) return "";
  const lines = skills.map((skill) =>
    `- ${skill.name} [plugin:${skill.pluginId}]${skill.pinned ? "（已固定全文）" : ""}: ${skill.description}`
  );
  return [
    "【可用 Skills】以下仅为目录索引，不代表全文已注入。",
    "需要某项技能时调用 skill.read，参数使用 pluginId 与 name；不要执行 Skill 中提到的脚本，除非另行获得命令审批。",
    ...lines
  ].join("\n");
}

/** 固定全文预算：按优先级顺序装入；超出的固定项回退为索引并明确报告。 */
export function buildPinnedSkillContext(
  skills: SkillDefinition[],
  budgetChars = DEFAULT_CONTEXT_BUDGET_CHARS
): { text: string; included: string[]; skipped: Array<{ name: string; reason: string }> } {
  const included: string[] = [];
  const skipped: Array<{ name: string; reason: string }> = [];
  const blocks: string[] = [];
  let used = 0;
  for (const skill of skills.filter((s) => s.pinned)) {
    try {
      const body = readSkillFile(skill, skill.entryFile, MAX_SKILL_BYTES);
      const block = `\n\n### Skill: ${skill.name} (${skill.pluginId})\n${body}`;
      if (body.length > MAX_PINNED_CHARS) {
        skipped.push({ name: skill.name, reason: `全文超过 ${MAX_PINNED_CHARS} 字符，请按需读取` });
        continue;
      }
      if (used + block.length > budgetChars) {
        skipped.push({ name: skill.name, reason: `超过固定上下文预算 ${budgetChars} 字符` });
        continue;
      }
      blocks.push(block);
      used += block.length;
      included.push(skill.name);
    } catch (error) {
      skipped.push({ name: skill.name, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { text: blocks.join(""), included, skipped };
}

function realpathIfExists(file: string): string {
  return fs.realpathSync(file);
}

function assertInsideRoot(rootDir: string, candidate: string): string {
  const root = realpathIfExists(rootDir);
  if (!fs.existsSync(candidate)) throw new Error("Skill 资源不存在");
  const real = realpathIfExists(candidate);
  if (real !== root && !real.startsWith(root + path.sep)) {
    throw new Error("Skill 资源路径越界（含符号链接逃逸）");
  }
  return real;
}

function readSkillFile(skill: SkillDefinition, requested: string, maxBytes: number): string {
  const real = assertInsideRoot(skill.rootDir, requested);
  const stat = fs.statSync(real);
  if (!stat.isFile()) throw new Error("只能读取 Skill 包内普通文件");
  if (stat.size > maxBytes) throw new Error(`Skill 资源超过 ${maxBytes} 字节`);
  const buffer = fs.readFileSync(real);
  if (buffer.includes(0)) throw new Error("不支持读取二进制 Skill 资源");
  return buffer.toString("utf8");
}

export function readSkill(skill: SkillDefinition): { content: string; path: string } {
  return { content: readSkillFile(skill, skill.entryFile, MAX_SKILL_BYTES), path: "SKILL.md" };
}

/** resource 必须是相对路径；拒绝绝对路径、.. 和 realpath 逃逸。 */
export function readSkillResource(skill: SkillDefinition, resource: string): { content: string; path: string } {
  if (!resource || resource.includes("\0") || path.isAbsolute(resource)) throw new Error("resource 必须是 Skill 包内相对路径");
  const candidate = path.resolve(skill.rootDir, resource);
  const content = readSkillFile(skill, candidate, MAX_RESOURCE_BYTES);
  return { content, path: path.relative(skill.rootDir, candidate).replaceAll("\\", "/") };
}

export function estimateSkillTokens(text: string): number {
  // 仅用于 UI 预算估算；中英文混合保守按 3 字符/token。
  return Math.ceil(text.length / 3);
}
