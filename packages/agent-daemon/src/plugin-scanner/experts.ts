import path from "node:path";
import { parseMarkdownFrontmatter, stringValue, stringArray, nestedRecord } from "./frontmatter.js";
import { readText, listDirectory, isDirectoryEntry, isFileEntry } from "./readers.js";
import { buildRecord, expertCapabilities } from "./records.js";
import { IGNORED_SCAN_DIRECTORIES, ScanAbortedError } from "./safe-io.js";
import type { DirectoryLocation, ArtifactContext } from "./context.js";

const MAX_EXPERT_DEPTH = 3;

export function looksLikeExpertDocument(data: Record<string, unknown>, body: string): boolean {
  return Boolean(stringValue(data.id) && stringValue(data.name) && (stringValue(data.systemPrompt) || body.trim()));
}

async function parseExpertMarkdown(
  ctx: ArtifactContext,
  location: DirectoryLocation,
  filePath: string
): Promise<void> {
  // 专家 systemPrompt 是声明字段，旧格式允许正文承载；只读取最多 1 MiB 上限内的文本。
  const read = await readText(ctx, location.root, filePath);
  if (!read) return;
  let parsed;
  try {
    parsed = parseMarkdownFrontmatter(read.text);
  } catch (error) {
    ctx.diagnostics.report({
      code: "INVALID_FRONTMATTER",
      path: filePath,
      message: `专家 Markdown frontmatter 解析失败: ${error instanceof Error ? error.message.split("\n")[0] : "无效 YAML"}`,
      hint: "检查 id/name 所在 YAML frontmatter。"
    });
    return;
  }

  const data = parsed.data;
  const id = stringValue(data.id);
  const name = stringValue(data.name);
  const prompt = stringValue(data.systemPrompt) || parsed.body.trim();
  if (!id || !name || !prompt) return;

  const description = stringValue(data.description) || "";
  const modelPreference = nestedRecord(data, "modelPreference");
  const now = ctx.now();
  const found = buildRecord({
    logicalId: id,
    name,
    description,
    version: stringValue(data.version),
    kinds: ["expert-pack"],
    provides: ["experts"],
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
      type: "expert-markdown",
      filePath,
      size: read.size,
      frontmatter: parsed.raw,
      body: parsed.body
    },
    now,
    inferred: true,
    metadata: {
      expertId: id,
      expertFile: filePath,
      description,
      ...(modelPreference ? { modelPreference } : {}),
      allowedTools: stringArray(data.allowedTools),
      routingTriggers: stringArray(data.routingTriggers),
      systemPromptBytes: Buffer.byteLength(prompt),
      // 不把 systemPrompt 复制到统一列表/诊断中；后续按需读取原文件。
      promptIndexed: false
    },
    capabilities: expertCapabilities(id)
  });
  ctx.emit(found, `expert:${filePath}`);
}

async function walkExperts(
  ctx: ArtifactContext,
  location: DirectoryLocation,
  directory: string,
  depth: number
): Promise<void> {
  if (depth > MAX_EXPERT_DEPTH) return;
  const entries = await listDirectory(ctx, location.root, directory);
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (isFileEntry(entry) && entry.name.toLowerCase().endsWith(".md")) {
      await parseExpertMarkdown(ctx, location, fullPath);
    } else if (isDirectoryEntry(entry) && !entry.name.startsWith(".") && !IGNORED_SCAN_DIRECTORIES.has(entry.name)) {
      await walkExperts(ctx, location, fullPath, depth + 1);
    }
  }
}

/** 只扫描根目录和 experts/，避免把 Skill 正文或任意项目 Markdown 误判为专家。 */
export async function scanExperts(ctx: ArtifactContext, location: DirectoryLocation): Promise<void> {
  try {
    const entries = await listDirectory(ctx, location.root, location.directory);
    for (const entry of entries.filter(isFileEntry)) {
      if (entry.name.toLowerCase().endsWith(".md")) {
        await parseExpertMarkdown(ctx, location, path.join(location.directory, entry.name));
      }
    }
    const expertsDir = path.join(location.directory, "experts");
    const expertsEntries = await listDirectory(ctx, location.root, expertsDir);
    for (const entry of expertsEntries.filter(isFileEntry)) {
      if (entry.name.toLowerCase().endsWith(".md")) {
        await parseExpertMarkdown(ctx, location, path.join(expertsDir, entry.name));
      }
    }
  } catch (error) {
    if (error instanceof ScanAbortedError) throw error;
    ctx.diagnostics.report({
      code: "EXPERT_SCAN_FAILED",
      path: location.directory,
      message: `专家目录扫描失败: ${error instanceof Error ? error.message.slice(0, 300) : String(error)}`,
      hint: "确认 experts/*.md 可读后重新扫描。"
    });
  }
}

export async function scanExpertFile(
  ctx: ArtifactContext,
  location: Omit<DirectoryLocation, "directory">,
  filePath: string
): Promise<void> {
  await parseExpertMarkdown(ctx, { ...location, directory: path.dirname(filePath) }, filePath);
}
