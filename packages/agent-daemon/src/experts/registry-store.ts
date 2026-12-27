import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import matter from "gray-matter";
import chokidar, { type FSWatcher } from "chokidar";
import type { CoreTool } from "ai";
import {
  BUILTIN_SYSTEM_TOOL_NAMES,
  ExpertConfigSchema,
  ExpertSaveParamsSchema,
  type ExpertConfig,
  type ExpertSaveParams,
  type ExpertDomain,
  type ExpertCapability,
  type SystemToolName
} from "@myagent/protocol-sdk";
import { BUILTIN_EXPERT_SEEDS, LEGACY_BUILTIN_HASHES } from "./builtin-catalog.js";

interface ExpertRecord {
  config: ExpertConfig;
  raw: string;
  filePath: string;
  /** 旧版逐项工具授权：编辑时若未改能力包，继续保留精确列表，避免推断扩权 */
  legacyExactTools: boolean;
}

interface BuiltinState {
  version: number;
  hash: string;
  fileName: string;
}

interface ExpertStateFile {
  disabled?: Record<string, boolean>;
  builtins?: Record<string, BuiltinState>;
}

export interface PluginExpertStatus {
  pluginId: string;
  enabledForRouting: boolean;
}

export interface ExpertRegistryOptions {
  expertsDir: string;
  stateFile: string;
  /** 返回该 ID 所属插件；未归属插件返回 undefined */
  pluginStatus?: (expertId: string) => PluginExpertStatus | undefined;
  watch?: boolean;
}

function sha256(content: string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function sanitizeFileName(id: string): string {
  return id.replace(/[^a-zA-Z0-9-_]/g, "_") + ".md";
}

function listValues(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

/** YAML 的 flow 集合；JSON 字符串是合法 YAML，避免手工拼接时转义错误。 */
function yamlStringList(values: string[]): string {
  return `[${values.map((value) => JSON.stringify(value)).join(", ")}]`;
}

export class ExpertRegistry {
  private experts = new Map<string, ExpertRecord>();
  private readonly dirPath: string;
  private readonly stateFile: string;
  private readonly pluginStatus?: (expertId: string) => PluginExpertStatus | undefined;
  private state: ExpertStateFile = { disabled: {}, builtins: {} };
  private watcher?: FSWatcher;
  private reloadTimer?: NodeJS.Timeout;

  constructor(options: ExpertRegistryOptions) {
    this.dirPath = path.resolve(options.expertsDir);
    this.stateFile = path.resolve(options.stateFile);
    this.pluginStatus = options.pluginStatus;
    fs.mkdirSync(this.dirPath, { recursive: true });
    this.loadState();
    this.syncBuiltinExperts();
    this.reload();
    if (options.watch !== false) this.watchChanges();
  }

  public close(): void {
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
    this.reloadTimer = undefined;
    void this.watcher?.close();
    this.watcher = undefined;
  }

  private loadState(): void {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, "utf8")) as ExpertStateFile;
      this.state = {
        disabled: parsed.disabled && typeof parsed.disabled === "object" ? parsed.disabled : {},
        builtins: parsed.builtins && typeof parsed.builtins === "object" ? parsed.builtins : {}
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        console.warn(`[Experts] 状态文件读取失败，将使用默认状态: ${String(err)}`);
      }
      this.state = { disabled: {}, builtins: {} };
    }
  }

  private saveState(): void {
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    const tmp = `${this.stateFile}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, this.stateFile);
  }

  private seedFor(id: string) {
    return BUILTIN_EXPERT_SEEDS.find((seed) => seed.id === id);
  }

  /**
   * 内置专家只在「缺失 / 自上次同步后未被修改 / 旧版原始文件」时更新。
   * 用户改过的文件不覆盖，重置内置是显式操作。
   */
  private syncBuiltinExperts(): void {
    for (const seed of BUILTIN_EXPERT_SEEDS) {
      const target = path.join(this.dirPath, seed.fileName);
      const current = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : undefined;
      const installed = this.state.builtins?.[seed.id];
      const currentHash = current === undefined ? undefined : sha256(current);
      const untouched = current !== undefined && installed?.hash === currentHash;
      const knownLegacy = currentHash !== undefined && LEGACY_BUILTIN_HASHES.includes(currentHash);
      const sameAsSeed = currentHash === sha256(seed.content);
      const shouldWrite =
        current === undefined ||
        sameAsSeed ||
        knownLegacy ||
        (untouched && (installed?.version ?? 0) < seed.version);

      if (!shouldWrite) continue;
      if (current !== seed.content) this.atomicWrite(target, seed.content);
      this.state.builtins = {
        ...this.state.builtins,
        [seed.id]: { version: seed.version, hash: sha256(seed.content), fileName: seed.fileName }
      };
    }
    this.saveState();
  }

  private atomicWrite(filePath: string, content: string, createOnly = false): void {
    const tmp = `${filePath}.${process.pid}.${crypto.randomUUID().slice(0, 6)}.tmp`;
    try {
      fs.writeFileSync(tmp, content, { encoding: "utf8", flag: "wx" });
      // A same-directory hard link publishes the completed file while refusing
      // to overwrite an expert created externally after the registry check.
      if (createOnly) fs.linkSync(tmp, filePath);
      else fs.renameSync(tmp, filePath);
    } catch (err) {
      if (createOnly && (err as NodeJS.ErrnoException).code === "EEXIST") {
        throw new Error(`专家文件已存在: ${path.basename(filePath)}，请更换 ID`);
      }
      throw err;
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* renamed or unavailable */ }
    }
  }

  private watchChanges(): void {
    this.watcher = chokidar.watch(this.dirPath, { ignoreInitial: true });
    const schedule = (fp: string) => {
      if (!fp.endsWith(".md")) return;
      if (this.reloadTimer) clearTimeout(this.reloadTimer);
      // 原子写入可能连续触发 rename/unlink/add；合并事件，避免无意义的全量重载。
      this.reloadTimer = setTimeout(() => {
        this.reloadTimer = undefined;
        this.reload();
      }, 60);
    };
    this.watcher.on("add", schedule);
    this.watcher.on("change", schedule);
    this.watcher.on("unlink", schedule);
  }

  public reload(): void {
    this.experts.clear();
    let files: string[] = [];
    try {
      files = fs.readdirSync(this.dirPath).filter((file) => file.endsWith(".md"));
    } catch (err) {
      console.error(`[Experts] 读取专家目录失败: ${this.dirPath}`, err);
      return;
    }
    for (const file of files) this.loadSingleFile(path.join(this.dirPath, file));
  }

  private loadSingleFile(filePath: string): ExpertConfig | undefined {
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = matter(raw);
      const data = parsed.data as Record<string, unknown>;
      const id = String(data.id ?? "");
      const plugin = id ? this.pluginStatus?.(id) : undefined;
      const seed = id ? this.seedFor(id) : undefined;
      const source = plugin ? "plugin" : seed || data.builtIn === true ? "builtin" : "custom";
      const disabledBy: Array<"user" | "plugin"> = [];
      if (id && this.state.disabled?.[id]) disabledBy.push("user");
      if (plugin && !plugin.enabledForRouting) disabledBy.push("plugin");
      const result = ExpertConfigSchema.safeParse({
        ...data,
        systemPrompt: parsed.content.trim(),
        source,
        builtIn: source === "builtin",
        pluginId: plugin?.pluginId,
        disabledBy,
        readOnly: source === "plugin",
        filePath
      });
      if (!result.success) {
        console.error(`[Experts] 专家配置校验失败 (${path.basename(filePath)}):`, result.error.format());
        return undefined;
      }
      if (!id) return undefined;
      const existing = this.experts.get(result.data.id);
      if (existing && existing.filePath !== filePath) {
        console.error(`[Experts] 专家 ID 重复 (${result.data.id})，保留先加载文件，忽略 ${filePath}`);
        return undefined;
      }
      this.experts.set(result.data.id, {
        config: result.data,
        raw,
        filePath,
        legacyExactTools: data.capabilities === undefined && Array.isArray(data.allowedTools)
      });
      return result.data;
    } catch (err) {
      console.error(`[Experts] 读取专家文件失败: ${filePath}`, err);
      return undefined;
    }
  }

  private decorate(record: ExpertRecord): ExpertConfig {
    const currentHash = sha256(record.raw);
    const installed = this.state.builtins?.[record.config.id];
    const modified = record.config.source === "builtin" && installed?.hash !== undefined && installed.hash !== currentHash;
    const disabledBy: Array<"user" | "plugin"> = [];
    if (this.state.disabled?.[record.config.id]) disabledBy.push("user");
    const plugin = this.pluginStatus?.(record.config.id);
    if (plugin && !plugin.enabledForRouting) disabledBy.push("plugin");
    return {
      ...record.config,
      enabled: disabledBy.length === 0,
      disabledBy,
      modified,
      readOnly: record.config.source === "plugin",
      pluginId: plugin?.pluginId,
      filePath: record.filePath
    };
  }

  /** 管理视图：包含用户 / 插件停用的专家。 */
  public listAllExperts(): ExpertConfig[] {
    return Array.from(this.experts.values())
      .map((record) => this.decorate(record))
      .sort((a, b) => {
        const domainOrder = (domain: ExpertDomain) => ["engineering", "ai-data", "product-design", "business", "general"].indexOf(domain);
        return domainOrder(a.domain) - domainOrder(b.domain) || a.name.localeCompare(b.name, "zh-CN");
      });
  }

  /** 路由 / 任务 / 机器人选择：只返回当前启用的专家。 */
  public listExperts(): ExpertConfig[] {
    return this.listAllExperts().filter((expert) => expert.enabled);
  }

  /** 仅返回显式允许自动路由的启用专家；默认 manual 专家不会进入未选专家时的自动调度。 */
  public listAutoRoutableExperts(): ExpertConfig[] {
    return this.listExperts().filter((expert) => expert.invocationMode === "auto");
  }

  public getExpert(id: string): ExpertConfig | undefined {
    const expert = this.getAnyExpert(id);
    return expert?.enabled ? expert : undefined;
  }

  public getAnyExpert(id: string): ExpertConfig | undefined {
    const record = this.experts.get(id);
    return record ? this.decorate(record) : undefined;
  }

  public getExpertFilePath(id: string): string | undefined {
    return this.experts.get(id)?.filePath;
  }

  /** Capability-based roles use the separately approved MCP catalog. An
   * explicit tool list, a plugin role or a missing role can only narrow it. */
  mcpPolicy(ids: readonly string[]) {
    let readOnly = false;
    let allowed: string[] | undefined;
    for (const id of new Set(ids)) {
      const record = this.experts.get(id);
      const expert = this.getExpert(id);
      if (!record || !expert) return { allowed: [], readOnly: true };
      const declared = matter(record.raw).data.allowedTools;
      if (!Array.isArray(declared) && expert.source !== "plugin") {
        if (expert.capabilities.some(cap => cap === "all" || cap === "code" || cap === "terminal")) continue;
        if (expert.capabilities.includes("read")) {
          readOnly = true;
          continue;
        }
      }
      const exact = this.getExactAllowedTools(expert).filter(name => name.startsWith("mcp:"));
      allowed = allowed === undefined ? exact : allowed.filter(name => exact.some(item => item === name));
    }
    return { allowed, readOnly };
  }

  /** 按能力包或旧版精确白名单裁剪系统工具。 */
  public filterToolsForExpert(
    expert: Pick<ExpertConfig, "id" | "allowedTools">,
    allTools: Record<SystemToolName, CoreTool>
  ): Record<string, CoreTool> {
    const scopedTools: Record<string, CoreTool> = {};
    for (const toolName of this.getExactAllowedTools(expert)) {
      if (allTools[toolName]) scopedTools[toolName] = allTools[toolName];
    }
    return scopedTools;
  }

  public getExactAllowedTools(expert: Pick<ExpertConfig, "id" | "allowedTools">): SystemToolName[] {
    const record = this.experts.get(expert.id);
    if (record?.legacyExactTools) {
      const parsed = matter(record.raw).data.allowedTools;
      return listValues(parsed).filter((tool): tool is SystemToolName =>
        (BUILTIN_SYSTEM_TOOL_NAMES as readonly string[]).includes(tool)
        || /^(mcp|plugin|skill|provider):[a-zA-Z0-9._@/-]+:[a-zA-Z0-9._/-]+$/.test(tool)
      ) as SystemToolName[];
    }
    return expert.allowedTools;
  }

  public saveExpertToDisk(rawInput: unknown): ExpertConfig {
    return this.saveExpert(rawInput);
  }

  public saveExpert(rawInput: unknown): ExpertConfig {
    const parsed = ExpertSaveParamsSchema.safeParse(rawInput);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new Error(`专家配置不合法: ${issue?.path.join(".") || "参数"} ${issue?.message || ""}`);
    }
    const input = parsed.data;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(input.id)) {
      throw new Error("专家 ID 只能包含字母、数字、点、下划线和连字符，且必须以字母或数字开头");
    }
    const existing = this.experts.get(input.id);
    if (input.createOnly && this.idUnavailable(input.id)) throw new Error(`专家 ID 已存在或被占用: ${input.id}`);
    if (this.pluginStatus?.(input.id)) {
      throw new Error("插件专家为只读，请通过插件升级或卸载修改");
    }

    const capabilities = this.resolveCapabilities(input, existing);
    const skills = [...new Set([...input.skills, ...(input.routingTriggers ?? [])].map((item) => item.trim()).filter(Boolean))];
    const modelPreference = input.modelPreference ?? existing?.config.modelPreference ?? { tier: "coding" as const, temperature: 0.2 };
    const version = existing?.config.version ?? this.seedFor(input.id)?.version;
    const filePath = existing?.filePath ?? path.join(this.dirPath, sanitizeFileName(input.id));
    if (!existing && fs.existsSync(filePath)) {
      throw new Error(`专家文件已存在: ${path.basename(filePath)}，请更换 ID`);
    }

    const sameCapabilities =
      !!existing &&
      !!input.capabilities &&
      input.capabilities.length === existing.config.capabilities.length &&
      input.capabilities.every((capability) => existing.config.capabilities.includes(capability));
    // 旧客户端保存、旧文件导入或复制：显式 allowedTools 原样保留；
    // 旧专家只改提示词 / 名称且展示能力包未变时，也不自动扩权。
    const useLegacyTools =
      (!input.capabilities && (input.allowedTools !== undefined || !!existing?.legacyExactTools))
      || (!!existing?.legacyExactTools && sameCapabilities
        && (input.allowedTools === undefined || JSON.stringify(input.allowedTools) === JSON.stringify(existing.config.allowedTools)));
    const legacyTools = input.allowedTools ?? existing?.config.allowedTools ?? [];
    const frontmatter: Record<string, unknown> = {
      id: input.id,
      name: input.name.trim(),
      description: input.description.trim(),
      domain: input.domain,
      skills,
      ...(useLegacyTools ? {} : { capabilities }),
      verification: input.verification
    };
    if (useLegacyTools) frontmatter.allowedTools = legacyTools;
    if (input.invocationMode === "auto") frontmatter.invocationMode = "auto";
    if (modelPreference.preferredModelId || modelPreference.tier !== "coding" || modelPreference.temperature !== 0.2) {
      frontmatter.modelPreference = modelPreference;
    }
    if (version !== undefined) frontmatter.version = version;

    const content = this.serialize(frontmatter, input.systemPrompt);
    this.atomicWrite(filePath, content, !existing);
    const config = this.loadSingleFile(filePath);
    if (!config) throw new Error("保存后的专家配置校验失败，请检查字段");
    return this.decorate(this.experts.get(config.id)!);
  }

  private resolveCapabilities(input: ExpertSaveParams, existing?: ExpertRecord): ExpertCapability[] {
    if (input.capabilities !== undefined) return [...new Set(input.capabilities)];
    if (input.allowedTools?.length) {
      // 由协议层在加载时推导；这里仅用于落盘前的统一字段。
      const temp = ExpertConfigSchema.parse({
        id: input.id,
        name: input.name,
        description: input.description,
        systemPrompt: input.systemPrompt,
        allowedTools: input.allowedTools
      });
      return temp.capabilities;
    }
    return existing?.config.capabilities ?? ["read"];
  }

  private serialize(data: Record<string, unknown>, systemPrompt: string): string {
    const lines = ["---"];
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined) continue;
      if (key === "modelPreference" && value && typeof value === "object") {
        const preference = value as { tier: string; temperature: number; preferredModelId?: string };
        lines.push("modelPreference:");
        lines.push(`  tier: ${JSON.stringify(preference.tier)}`);
        lines.push(`  temperature: ${preference.temperature}`);
        if (preference.preferredModelId) lines.push(`  preferredModelId: ${JSON.stringify(preference.preferredModelId)}`);
      } else if (Array.isArray(value)) {
        lines.push(`${key}: ${yamlStringList(value.map(String))}`);
      } else if (typeof value === "number" || typeof value === "boolean") {
        lines.push(`${key}: ${value}`);
      } else {
        lines.push(`${key}: ${JSON.stringify(String(value))}`);
      }
    }
    lines.push("---", "", systemPrompt.trim(), "");
    return lines.join("\n");
  }

  public deleteExpert(id: string): { deleted: boolean } {
    const record = this.experts.get(id);
    if (!record) throw new Error(`专家不存在: ${id}`);
    if (this.pluginStatus?.(id)) throw new Error("插件专家请通过插件管理卸载");
    if (record.config.source === "builtin") throw new Error("内置专家不能删除，可以停用或恢复内置");
    fs.unlinkSync(record.filePath);
    this.experts.delete(id);
    if (this.state.disabled) delete this.state.disabled[id];
    this.saveState();
    return { deleted: true };
  }

  public setEnabled(id: string, enabled: boolean): ExpertConfig {
    if (!this.experts.has(id)) throw new Error(`专家不存在: ${id}`);
    this.state.disabled = { ...(this.state.disabled ?? {}) };
    if (enabled) delete this.state.disabled[id];
    else this.state.disabled[id] = true;
    this.saveState();
    return this.getAnyExpert(id)!;
  }

  private idUnavailable(id: string): boolean {
    return this.experts.has(id) || !!this.seedFor(id) || !!this.pluginStatus?.(id)
      || fs.existsSync(path.join(this.dirPath, sanitizeFileName(id)));
  }

  private availableId(base: string): string {
    let candidate = base.slice(0, 80);
    for (let number = 2; this.idUnavailable(candidate); number++) {
      const suffix = `-${number}`;
      candidate = base.slice(0, 80 - suffix.length) + suffix;
    }
    return candidate;
  }

  public duplicateExpert(id: string, newId?: string, newName?: string): ExpertConfig {
    const source = this.experts.get(id);
    if (!source) throw new Error(`专家不存在: ${id}`);
    const baseId = newId?.trim() || `${id.slice(0, 75)}-copy`;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(baseId)) throw new Error("专家 ID 格式不合法");
    const candidate = this.availableId(baseId);
    const original = source.config;
    return this.saveExpert({
      id: candidate,
      createOnly: true,
      name: newName?.trim() || `${original.name.slice(0, 77)} 副本`,
      description: original.description,
      domain: original.domain,
      skills: original.skills,
      capabilities: source.legacyExactTools ? undefined : original.capabilities,
      verification: original.verification,
      systemPrompt: original.systemPrompt,
      modelPreference: original.modelPreference,
      // 旧版精确权限不得因复制而扩大。
      allowedTools: source.legacyExactTools ? original.allowedTools : undefined
    });
  }

  public resetBuiltinExpert(id: string): ExpertConfig {
    const seed = this.seedFor(id);
    if (!seed) throw new Error(`"${id}" 不是可恢复的内置专家`);
    if (this.pluginStatus?.(id)) throw new Error("插件专家不能恢复为内置");
    const target = this.experts.get(id)?.filePath ?? path.join(this.dirPath, seed.fileName);
    this.atomicWrite(target, seed.content);
    this.state.builtins = {
      ...(this.state.builtins ?? {}),
      [id]: { version: seed.version, hash: sha256(seed.content), fileName: seed.fileName }
    };
    if (this.state.disabled) delete this.state.disabled[id];
    this.saveState();
    this.reload();
    const restored = this.getAnyExpert(id);
    if (!restored) throw new Error("恢复内置专家后加载失败");
    return restored;
  }

  public exportExperts(ids?: string[]): Array<{ fileName: string; content: string }> {
    const wanted = ids && ids.length > 0 ? new Set(ids) : undefined;
    return this.listAllExperts()
      .filter((expert) => !wanted || wanted.has(expert.id))
      .map((expert) => {
        const record = this.experts.get(expert.id)!;
        return { fileName: path.basename(record.filePath), content: record.raw };
      });
  }

  /**
   * 导入 Markdown 文件。rename=true 时遇到重复 ID 自动加 -imported，绝不覆盖已有专家。
   */
  public importExperts(
    files: Array<{ fileName: string; content: string }>,
    options: { rename?: boolean } = {}
  ): { imported: string[]; skipped: Array<{ fileName: string; reason: string }> } {
    const imported: string[] = [];
    const skipped: Array<{ fileName: string; reason: string }> = [];
    for (const file of files) {
      try {
        const parsed = matter(file.content);
        const data = parsed.data as Record<string, unknown>;
        const originalId = String(data.id ?? "").trim();
        if (!originalId) throw new Error("缺少 id");
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(originalId)) throw new Error("专家 ID 格式不合法");
        const occupied = this.idUnavailable(originalId);
        if (occupied && !options.rename) throw new Error(`专家 ID 已存在或被占用: ${originalId}`);
        const id = occupied ? this.availableId(`${originalId.slice(0, 71)}-imported`) : originalId;
        const saved = this.saveExpert({
          id,
          createOnly: true,
          name: String(data.name ?? id),
          description: String(data.description ?? ""),
          domain: (["engineering", "ai-data", "product-design", "business", "general"].includes(String(data.domain))
            ? data.domain
            : "general") as ExpertDomain,
          skills: listValues(data.skills ?? data.routingTriggers),
          capabilities: data.capabilities === undefined ? undefined : (listValues(data.capabilities) as ExpertCapability[]),
          allowedTools: data.allowedTools === undefined ? undefined : (listValues(data.allowedTools) as SystemToolName[]),
          verification: listValues(data.verification),
          systemPrompt: parsed.content.trim(),
          modelPreference: data.modelPreference as ExpertSaveParams["modelPreference"]
        });
        imported.push(saved.id);
      } catch (err) {
        skipped.push({ fileName: file.fileName, reason: err instanceof Error ? err.message : String(err) });
      }
    }
    return { imported, skipped };
  }
}
