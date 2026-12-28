import path from "node:path";
import { parseMarkdownFrontmatter, stringValue } from "./frontmatter.js";
import { readText, listDirectory, isDirectoryEntry, isFileEntry } from "./readers.js";
import { buildRecord, skillCapabilities } from "./records.js";
import { IGNORED_SCAN_DIRECTORIES, ScanAbortedError } from "./safe-io.js";
import type { DirectoryLocation } from "./context.js";
import type { ArtifactContext } from "./context.js";

const MAX_SKILL_DEPTH = 5;

function diagnosticInvalidSkill(
  ctx: ArtifactContext,
  filePath: string,
  message: string,
  pluginId?: string
): void {
  ctx.diagnostics.report({
    code: "INVALID_SKILL",
    message,
    path: filePath,
    severity: "warning",
    hint: "在 SKILL.md 顶部 YAML frontmatter 中提供非空 name 和 description。",
    ...(pluginId ? { pluginId } : {})
  });
}

async function parseSkillFile(
  ctx: ArtifactContext,
  location: DirectoryLocation,
  filePath: string,
  singleFile: boolean
): Promise<void> {
  const read = await readText(ctx, location.root, filePath, {
    prefixBytes: ctx.io["options"].frontmatterBytes
  });
  if (!read) return;

  let parsed;
  try {
    parsed = parseMarkdownFrontmatter(read.text);
  } catch (error) {
    ctx.diagnostics.report({
      code: "INVALID_FRONTMATTER",
      path: filePath,
      message: `Skill frontmatter 解析失败: ${error instanceof Error ? error.message.split("\n")[0] : "无效 YAML"}`,
      hint: "检查 YAML 缩进、引号以及 --- 分隔符。"
    });
    return;
  }

  const data = parsed.data;
  const name = stringValue(data.name);
  const description = stringValue(data.description);
  const explicitId = stringValue(data.id);
  const baseName = path.basename(filePath);
  const directoryName = path.basename(path.dirname(filePath));
  const logicalId = explicitId
    || (singleFile && location.kind === "explicit-path" && baseName.toLowerCase() === "skill.md" && name)
    || (baseName.toLowerCase() === "skill.md" ? directoryName : path.basename(filePath, path.extname(filePath)));

  const looksLikeExpert = Boolean(
    stringValue(data.systemPrompt)
    || data.modelPreference !== undefined
    || data.allowedTools !== undefined
    || data.routingTriggers !== undefined
  );
  const declaredKind = stringValue(data.kind);
  if (singleFile && (looksLikeExpert || (declaredKind && declaredKind !== "skill"))) return;
  if (singleFile && (!name || !description) && declaredKind !== "skill") return;

  if (!parsed.complete) {
    ctx.diagnostics.report({
      code: "FRONTMATTER_TRUNCATED",
      path: filePath,
      severity: "warning",
      message: `Skill frontmatter 超过预读上限，未能找到结束分隔符；仅登记可信的基础路径信息。`,
      hint: "将 name/description 放在文件开头并缩小 frontmatter；扫描器不会读取整个 Skill 正文。"
    });
  }

  if (!name || !description) {
    diagnosticInvalidSkill(
      ctx,
      filePath,
      `Skill "${logicalId}" 缺少${!name ? " name" : ""}${!name && !description ? " 和" : ""}${!description ? " description" : ""}；已按发现条目登记但不可视为有效索引。`
    );
  }

  const displayName = name || logicalId;
  const now = ctx.now();
  const found = buildRecord({
    logicalId,
    name: displayName,
    description: description || "",
    version: stringValue(data.version),
    kinds: ["skill"],
    provides: ["skills"],
    runtime: "declarative",
    source: {
      kind: location.kind,
      root: location.displayRoot,
      manifestPath: filePath,
      ...(location.projectPath ? { projectPath: location.projectPath } : {}),
      ...(location.packageName ? { packageName: location.packageName } : {}),
      sourceKey: filePath
    },
    fingerprintMaterial: {
      type: "skill-frontmatter",
      filePath,
      size: read.size,
      frontmatter: parsed.raw,
      complete: parsed.complete
    },
    now,
    inferred: true,
    metadata: {
      skillFile: filePath,
      frontmatterOnly: true,
      valid: Boolean(name && description && parsed.complete)
    },
    capabilities: skillCapabilities(name || logicalId)
  });
  ctx.emit(found, `skill:${filePath}`);
}

async function walkSkills(
  ctx: ArtifactContext,
  location: DirectoryLocation,
  directory: string,
  depth: number
): Promise<void> {
  if (depth > MAX_SKILL_DEPTH) return;
  const entries = await listDirectory(ctx, location.root, directory);
  const files = entries.filter((entry) => isFileEntry(entry));
  const skillFile = files.find((entry) => entry.name.toLowerCase() === "skill.md");
  if (skillFile) {
    await parseSkillFile(ctx, location, path.join(directory, skillFile.name), false);
    // 已定位一个包；其 references/scripts 等内部目录不属于独立 Skill 来源。
    return;
  }

  if (depth === 0) {
    for (const entry of files) {
      if (!entry.name.toLowerCase().endsWith(".md") || entry.name.toLowerCase() === "skill.md") continue;
      await parseSkillFile(ctx, location, path.join(directory, entry.name), true);
    }
  }

  for (const entry of entries) {
    if (!isDirectoryEntry(entry) || entry.name.startsWith(".")) continue;
    if (IGNORED_SCAN_DIRECTORIES.has(entry.name)) continue;
    await walkSkills(ctx, location, path.join(directory, entry.name), depth + 1);
  }
}

export async function scanSkills(ctx: ArtifactContext, location: DirectoryLocation): Promise<void> {
  try {
    await walkSkills(ctx, location, location.directory, 0);
  } catch (error) {
    if (error instanceof ScanAbortedError) throw error;
    ctx.diagnostics.report({
      code: "SKILL_SCAN_FAILED",
      path: location.directory,
      message: `Skill 目录扫描失败: ${error instanceof Error ? error.message.slice(0, 300) : String(error)}`,
      hint: "确认目录可读后重新扫描。"
    });
  }
}

export async function scanSingleSkillFile(
  ctx: ArtifactContext,
  location: Omit<DirectoryLocation, "directory">,
  filePath: string
): Promise<void> {
  await parseSkillFile(ctx, { ...location, directory: path.dirname(filePath) }, filePath, true);
}
