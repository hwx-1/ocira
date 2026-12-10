import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import matter from "gray-matter";
import { ExpertConfigSchema, type PluginInfo } from "@myagent/protocol-sdk";
import { daemonConfig } from "../config.js";
import { daemonDb } from "../db/sqlite.js";

/**
 * 专家技能包插件安装：来源为本机文件夹或 zip 包，内含若干 experts/*.md 专家配置，
 * 可选 plugin.json 清单（id / name / version / description）。
 * 安装 = 校验专家配置 → 复制到 expertsDir（热加载生效）→ 登记 DB；卸载按登记文件清单删除。
 */

interface Manifest {
  id?: string;
  name?: string;
  version?: string;
  description?: string;
}

function slugify(raw: string): string {
  const slug = raw.trim().toLowerCase().replace(/[^a-z0-9-_]+/g, "-").replace(/^-+|-+$/g, "");
  return slug || "plugin";
}

/** 解压 zip 到临时目录（macOS/Linux 自带 unzip）；返回内容根目录 */
function extractZip(zipPath: string): { root: string; cleanup: () => void } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-plugin-"));
  try {
    execFileSync("unzip", ["-o", "-q", zipPath, "-d", tmp], { stdio: "pipe" });
  } catch (err) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw new Error(`zip 解压失败（需要系统 unzip 命令）: ${err instanceof Error ? err.message : String(err)}`);
  }
  const entries = fs.readdirSync(tmp).filter((e) => !e.startsWith("__MACOSX") && !e.startsWith("."));
  const root = entries.length === 1 && fs.statSync(path.join(tmp, entries[0])).isDirectory() ? path.join(tmp, entries[0]) : tmp;
  return { root, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}

/** 收集技能包内的专家 md 文件（根目录或 experts/ 子目录），并校验配置合法性 */
function collectExperts(root: string): { file: string; id: string; name: string }[] {
  const dirs = [root, path.join(root, "experts")].filter((d) => fs.existsSync(d) && fs.statSync(d).isDirectory());
  const found: { file: string; id: string; name: string }[] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    for (const entry of fs.readdirSync(dir)) {
      if (!entry.endsWith(".md")) continue;
      const filePath = path.join(dir, entry);
      // 防 zip-slip / 符号链接逃逸：只接受真实落在技能包根目录内的文件
      const real = fs.realpathSync(filePath);
      if (!real.startsWith(fs.realpathSync(root) + path.sep)) continue;
      if (!fs.statSync(real).isFile()) continue;
      const parsed = matter(fs.readFileSync(real, "utf8"));
      const result = ExpertConfigSchema.safeParse({ ...parsed.data, systemPrompt: parsed.content.trim() });
      if (!result.success) {
        throw new Error(`专家配置校验失败 (${entry}): ${result.error.issues.map((i) => i.message).join("; ")}`);
      }
      if (seen.has(result.data.id)) continue;
      seen.add(result.data.id);
      found.push({ file: real, id: result.data.id, name: result.data.name });
    }
  }
  return found;
}

export function installPlugin(sourcePath: string): PluginInfo {
  const source = path.resolve(String(sourcePath ?? "").trim());
  if (!source || !fs.existsSync(source)) throw new Error(`安装来源不存在: ${source}`);

  let root = source;
  let cleanup: (() => void) | null = null;
  if (fs.statSync(source).isFile()) {
    if (!source.toLowerCase().endsWith(".zip")) throw new Error("文件来源仅支持 .zip 技能包");
    const extracted = extractZip(source);
    root = extracted.root;
    cleanup = extracted.cleanup;
  }

  try {
    let manifest: Manifest = {};
    const manifestPath = path.join(root, "plugin.json");
    if (fs.existsSync(manifestPath)) {
      try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Manifest;
      } catch {
        throw new Error("plugin.json 不是合法 JSON");
      }
    }
    const id = slugify(String(manifest.id ?? path.basename(root)));
    const experts = collectExperts(root);
    if (experts.length === 0) throw new Error("技能包内没有可用的专家配置（需要至少一个合法的 *.md）");

    // 专家 id 冲突检查：允许同插件覆盖安装，禁止抢占其他插件 / 手工专家的 id
    const existing = daemonDb.getPlugin(id);
    const ownedFiles = new Set<string>(existing ? (JSON.parse(existing.files) as string[]) : []);
    for (const ex of experts) {
      const target = path.join(daemonConfig.expertsDir, `${id}__${path.basename(ex.file)}`);
      if (fs.existsSync(target) && !ownedFiles.has(target)) {
        throw new Error(`专家文件冲突: ${path.basename(target)} 已存在且不属于本插件`);
      }
    }
    const registeredExperts = new Map<string, string>();
    for (const row of daemonDb.listPlugins()) {
      if (row.id === id) continue;
      for (const eid of JSON.parse(row.expert_ids) as string[]) registeredExperts.set(eid, row.id);
    }
    for (const ex of experts) {
      const owner = registeredExperts.get(ex.id);
      if (owner) throw new Error(`专家 id "${ex.id}" 已被插件 "${owner}" 占用，请修改技能包内的专家 id`);
    }

    // 覆盖安装：先清理旧文件，再复制新文件
    if (existing) {
      for (const old of JSON.parse(existing.files) as string[]) {
        if (fs.existsSync(old)) fs.unlinkSync(old);
      }
    }
    const files: string[] = [];
    for (const ex of experts) {
      const target = path.join(daemonConfig.expertsDir, `${id}__${path.basename(ex.file)}`);
      fs.copyFileSync(ex.file, target);
      files.push(target);
    }
    const info: PluginInfo = {
      id,
      name: String(manifest.name ?? path.basename(root)),
      version: String(manifest.version ?? "0.0.0"),
      description: String(manifest.description ?? `包含 ${experts.length} 个专家的技能包`),
      expertIds: experts.map((e) => e.id),
      source,
      // 覆盖安装保留原来的启用状态
      enabled: existing ? existing.enabled !== 0 : true,
      createdAt: existing?.created_at ?? Date.now()
    };
    daemonDb.upsertPlugin({ ...info, files });
    return info;
  } finally {
    cleanup?.();
  }
}

export function uninstallPlugin(pluginId: string): { uninstalled: boolean; expertIds: string[] } {
  const row = daemonDb.getPlugin(pluginId);
  if (!row) throw new Error(`插件不存在: ${pluginId}`);
  const files = JSON.parse(row.files) as string[];
  for (const file of files) {
    // 只删除登记在本插件名下、且确实位于专家目录内的文件
    if (file.startsWith(path.resolve(daemonConfig.expertsDir) + path.sep) && fs.existsSync(file)) {
      fs.unlinkSync(file);
    }
  }
  daemonDb.deletePlugin(pluginId);
  return { uninstalled: true, expertIds: JSON.parse(row.expert_ids) as string[] };
}

export function listPlugins(): PluginInfo[] {
  return daemonDb.listPlugins().map((row) => ({
    id: row.id,
    name: row.name,
    version: row.version,
    description: row.description,
    expertIds: JSON.parse(row.expert_ids) as string[],
    source: row.source,
    enabled: row.enabled !== 0,
    createdAt: row.created_at
  }));
}

/** 启用 / 停用插件：停用后其专家不参与路由（设置页「插件」） */
export function setPluginEnabled(pluginId: string, enabled: boolean): PluginInfo {
  const row = daemonDb.getPlugin(pluginId);
  if (!row) throw new Error(`插件不存在: ${pluginId}`);
  daemonDb.setPluginEnabled(pluginId, enabled);
  return {
    id: row.id,
    name: row.name,
    version: row.version,
    description: row.description,
    expertIds: JSON.parse(row.expert_ids) as string[],
    source: row.source,
    enabled,
    createdAt: row.created_at
  };
}