import fs from "node:fs";
import path from "node:path";
import matter from "gray-matter";
import chokidar from "chokidar";
import type { CoreTool } from "ai";
import { ExpertConfigSchema, type ExpertConfig, type SystemToolName } from "@myagent/protocol-sdk";
import { daemonConfig } from "../config.js";
import { daemonDb } from "../db/sqlite.js";
import { engineSettings } from "../system/settings.js";

export class ExpertRegistry {
  private experts = new Map<string, ExpertConfig>();
  private dirPath: string;

  constructor(expertsDir: string) {
    this.dirPath = path.resolve(expertsDir);
    if (!fs.existsSync(this.dirPath)) {
      fs.mkdirSync(this.dirPath, { recursive: true });
    }
    this.loadAllFromDisk();
    this.watchChanges();
  }

  private loadAllFromDisk() {
    const files = fs.readdirSync(this.dirPath).filter((f) => f.endsWith(".md"));
    for (const file of files) {
      this.loadSingleFile(path.join(this.dirPath, file));
    }
  }

  private loadSingleFile(filePath: string) {
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = matter(raw);
      const result = ExpertConfigSchema.safeParse({
        ...parsed.data,
        systemPrompt: parsed.content.trim()
      });

      if (!result.success) {
        console.error(`[Experts] 专家配置校验失败 (${path.basename(filePath)}):`, result.error.format());
        return;
      }

      this.experts.set(result.data.id, result.data);
      console.log(`[Experts] 已加载自定义专家: ${result.data.name} (${result.data.id})`);
    } catch (err) {
      console.error(`[Experts] 读取专家文件失败: ${filePath}`, err);
    }
  }

  private watchChanges() {
    const watcher = chokidar.watch(this.dirPath, { ignoreInitial: true });
    watcher.on("add", (fp) => fp.endsWith(".md") && this.loadSingleFile(fp));
    watcher.on("change", (fp) => fp.endsWith(".md") && this.loadSingleFile(fp));
    watcher.on("unlink", (fp) => {
      if (!fp.endsWith(".md")) return;
      this.experts.clear();
      this.loadAllFromDisk();
    });
  }

  public saveExpertToDisk(rawInput: unknown): ExpertConfig {
    const validated = ExpertConfigSchema.parse(rawInput);
    const safeFileName = validated.id.replace(/[^a-zA-Z0-9-_]/g, "_") + ".md";
    const filePath = path.join(this.dirPath, safeFileName);

    const yamlLines = [
      "---",
      `id: ${validated.id}`,
      `name: ${validated.name}`,
      `description: ${validated.description}`,
      "modelPreference:",
      `  tier: ${validated.modelPreference.tier}`,
      `  temperature: ${validated.modelPreference.temperature}`,
      "allowedTools:",
      ...(validated.allowedTools.length > 0
        ? validated.allowedTools.map((t) => `  - ${t}`)
        : ["  []"]),
      "routingTriggers:",
      ...(validated.routingTriggers.length > 0
        ? validated.routingTriggers.map((t) => `  - ${t}`)
        : ["  []"]),
      "---",
      "",
      validated.systemPrompt.trim(),
      ""
    ];

    fs.writeFileSync(filePath, yamlLines.join("\n"), "utf8");
    this.experts.set(validated.id, validated);
    return validated;
  }

  public getExpert(id: string): ExpertConfig | undefined {
    if (this.disabledExpertIds().has(id)) return undefined;
    return this.experts.get(id);
  }

  public listExperts(): ExpertConfig[] {
    const disabled = this.disabledExpertIds();
    return Array.from(this.experts.values()).filter((expert) => !disabled.has(expert.id));
  }

  /**
   * 被停用的专家 id：插件单独停用，或设置页「插件 → 全局许可」关闭时的全部插件专家。
   * 每次读取都重新算一遍：设置页改动后立即对后续路由生效。
   */
  private disabledExpertIds(): Set<string> {
    const disabled = new Set<string>();
    const allowAll = engineSettings.get().plugins.allowAll;
    for (const row of daemonDb.listPlugins()) {
      if (allowAll && row.enabled !== 0) continue;
      for (const id of JSON.parse(row.expert_ids) as string[]) disabled.add(id);
    }
    return disabled;
  }

  public filterToolsForExpert(
    expert: ExpertConfig,
    allTools: Record<SystemToolName, CoreTool>
  ): Record<string, CoreTool> {
    const scopedTools: Record<string, CoreTool> = {};
    for (const toolName of expert.allowedTools) {
      if (allTools[toolName]) {
        scopedTools[toolName] = allTools[toolName];
      }
    }
    return scopedTools;
  }
}

export const expertRegistry = new ExpertRegistry(daemonConfig.expertsDir);
