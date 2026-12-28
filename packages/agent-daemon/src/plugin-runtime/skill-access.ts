import type { RetrievalQuery } from "../rag/hybrid.js";
import type { CoreTool } from "ai";
import type { PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import type { DaemonDatabase } from "../db/sqlite.js";
import { listEnabledSkills, buildSkillSources, visibleSkillRecord, skillPage, readSkill, readSkillResource } from "../skills/catalog.js";
import { assertDeploymentContent } from "../plugin-registry/activation.js";
import { fitContextSources } from "../context/sources.js";
import { jsonSchemaToZod, DynamicToolRegistry } from "../tools/dynamic-registry.js";

export class SkillAccess {
  constructor(
    private readonly registry: () => Pick<DaemonDatabase["pluginRegistry"], "get" | "audit">,
    private readonly recordDynamicToolCall: (taskId: string, name: string) => void
  ) {}

  public skillSources(projectPath: string | undefined, records: PluginRecordView[], query?: string | RetrievalQuery) {
    const visible = listEnabledSkills(records.filter(record => visibleSkillRecord(record, projectPath)));
    return buildSkillSources(visible, query, skill => {
      // The catalog can outlive a plugin disable, update or unpin while a node waits.
      const current = this.registry().get(skill.pluginId);
      if (!current || !visibleSkillRecord(current, projectPath) || current.fingerprint !== skill.fingerprint) return false;
      if (skill.pinned && !current.pinnedSkills.includes(skill.name) && !current.pinnedSkills.includes(skill.pluginId)) return false;
      try {
        assertDeploymentContent(current);
        return true;
      } catch {
        return false;
      }
    });
  }

  public skillPrompt(records: PluginRecordView[]): string {
    const sources = this.skillSources(undefined, records);
    return sources.length ? fitContextSources({
      sources, system: "", window: 8192, messages: [], tools: []
    }).system : "";
  }

  public readSkill(pluginId: string, name: string): { content: string; path: string } {
    try {
      const record = this.registry().get(pluginId);
      if (!record?.enabled) throw new Error("Skill 插件未启用或已撤销信任");
      const skill = listEnabledSkills([record]).find((candidate) => candidate.name === name);
      if (!skill) throw new Error(`Skill 不存在或已停用: ${name}`);
      return readSkill(skill);
    } catch (error) {
      this.auditSkillDenial(pluginId, name, error);
      throw error;
    }
  }

  public readSkillResource(pluginId: string, name: string, resource: string): { content: string; path: string } {
    try {
      const record = this.registry().get(pluginId);
      if (!record?.enabled) throw new Error("Skill 插件未启用或已撤销信任");
      const skill = listEnabledSkills([record]).find((candidate) => candidate.name === name);
      if (!skill) throw new Error(`Skill 不存在或已停用: ${name}`);
      return readSkillResource(skill, resource);
    } catch (error) {
      this.auditSkillDenial(pluginId, name, error, resource);
      throw error;
    }
  }

  private auditSkillDenial(pluginId: string, name: string, error: unknown, resource?: string): void {
    try {
      const reason = error instanceof Error ? error.message : String(error);
      this.registry().audit({
        pluginId,
        action: "tool_called",
        decision: "denied",
        summary: `Skill 读取被拒绝（${name}${resource ? `, ${resource.slice(0, 120)}` : ""}）: ${reason}`.slice(0, 2000)
      });
    } catch {
      // 审计故障不能把原始安全拒绝替换成另一个错误。
    }
  }

  /** Skill 读取工具本身是内置插件工具；任何任务都可调用，但只能读已启用项。 */
  public skillTools(taskId: string, projectPath?: string): Record<string, CoreTool> {
    const check = (pluginId: string, name: string) => {
      const record = this.registry().get(pluginId);
      if (!record || !visibleSkillRecord(record, projectPath)) {
        const error = new Error("当前任务无权读取此 Skill");
        this.auditSkillDenial(pluginId, name, error);
        throw error;
      }
    };
    // 使用动态注册表统一转换，避免每个执行入口各写一套 schema。
    const registry = new DynamicToolRegistry();
    registry.register({
      id: "skill:host:read",
      name: "skill.read",
      description: "分页读取已启用 Skill。用返回的 nextOffset 续读，null 表示结束；不可擅自运行脚本。",
      inputSchema: jsonSchemaToZod({
        type: "object",
        properties: { pluginId: { type: "string" }, name: { type: "string" }, offset: { type: "integer" } },
        required: ["pluginId", "name"]
      }),
      source: "skill",
      pluginId: "host",
      execute: async (args, context) => {
        const input = args as { pluginId: string; name: string; offset?: number };
        check(input.pluginId, input.name);
        this.recordDynamicToolCall(context.taskId, "skill.read");
        return skillPage(this.readSkill(String(input.pluginId), String(input.name)), input.offset);
      }
    });
    registry.register({
      id: "skill:host:readResource",
      name: "skill.readResource",
      description: "分页读取 Skill 包内参考文本；resource 为包内相对路径，使用 nextOffset 续读。",
      inputSchema: jsonSchemaToZod({
        type: "object",
        properties: { pluginId: { type: "string" }, name: { type: "string" }, resource: { type: "string" }, offset: { type: "integer" } },
        required: ["pluginId", "name", "resource"]
      }),
      source: "skill",
      pluginId: "host",
      execute: async (args, context) => {
        const input = args as { pluginId: string; name: string; resource: string; offset?: number };
        check(input.pluginId, input.name);
        this.recordDynamicToolCall(context.taskId, "skill.readResource");
        return skillPage(this.readSkillResource(String(input.pluginId), String(input.name), String(input.resource)), input.offset);
      }
    });
    return registry.toCoreTools(taskId);
  }
}
