import { describe, expect, it } from "vitest";
import {
  BuiltinSystemToolNameSchema,
  ExpertConfigSchema,
  SystemToolNameSchema
} from "../expert.js";
import { RpcRequestSchema } from "../rpc.js";
import {
  PluginManifestSchema,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  isLexicalPathWithinRoot,
  qualifyPluginId,
  validatePermissionRequests,
  manifestFromLegacyPlugin,
  type PluginPermissionRequest
} from "../plugin-kernel.js";

const manifest = {
  schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
  id: "example-skill",
  name: "Example",
  version: "1.0.0",
  description: "",
  kinds: ["skill"],
  runtime: "declarative",
  permissions: []
};

describe("统一插件清单与工具 ID", () => {
  it("接受有效清单并补默认值", () => {
    const parsed = PluginManifestSchema.parse(manifest);
    expect(parsed.provides).toEqual([]);
    expect(parsed.inject).toEqual([]);
    expect(parsed.depends).toEqual([]);
    expect(parsed.inferred).toBe(false);
  });

  it("拒绝未知 schemaVersion、非法 ID 和未知平台", () => {
    expect(() => PluginManifestSchema.parse({ ...manifest, schemaVersion: 999 })).toThrow();
    expect(() => PluginManifestSchema.parse({ ...manifest, id: "../escape" })).toThrow();
    expect(() => PluginManifestSchema.parse({ ...manifest, platforms: ["solaris"] })).toThrow();
  });

  it("拒绝无边界文件/网络/环境权限", () => {
    const requests: PluginPermissionRequest[] = [
      { permission: "file.read", paths: ["/"] },
      { permission: "file.write" },
      { permission: "network" },
      { permission: "process.spawn" },
      { permission: "env.read", envKeys: ["*"] }
    ];
    const issues = validatePermissionRequests(requests);
    expect(issues).toHaveLength(5);
    expect(issues.join("\n")).toContain("paths");
    expect(issues.join("\n")).toContain("hosts");
    expect(issues.join("\n")).toContain("commands");
    expect(issues.join("\n")).toContain("全部环境变量");
  });

  it("保留旧专家配置并接受受控动态工具", () => {
    expect(SystemToolNameSchema.safeParse("fs.readFile").success).toBe(true);
    expect(BuiltinSystemToolNameSchema.safeParse("mcp:x:read").success).toBe(false);
    expect(SystemToolNameSchema.safeParse("mcp:abc123:read_file").success).toBe(true);
    expect(SystemToolNameSchema.safeParse("../../etc/passwd").success).toBe(false);
    const expert = ExpertConfigSchema.parse({
      id: "old-expert",
      name: "Old",
      description: "",
      modelPreference: { tier: "coding", temperature: 0.2 },
      systemPrompt: "test",
      allowedTools: ["fs.readFile", "mcp:abc123:read_file"]
    });
    expect(expert.allowedTools).toEqual(["fs.readFile", "mcp:abc123:read_file"]);
  });

  it("同一逻辑 ID 在不同来源生成不同且稳定的身份", () => {
    const a = qualifyPluginId({ kind: "user-agents", sourceKey: "/home/u/.agents/skills/foo" }, "foo");
    const b = qualifyPluginId({ kind: "project-agents", sourceKey: "/repo/.agents/skills/foo" }, "foo");
    expect(a).not.toBe(b);
    expect(a).toBe(qualifyPluginId({ kind: "user-agents", sourceKey: "/home/u/.agents/skills/foo/" }, "foo"));
  });

  it("路径包含检查拒绝父目录逃逸", () => {
    expect(isLexicalPathWithinRoot("/repo/.agents", "/repo/.agents/skills/a/SKILL.md")).toBe(true);
    expect(isLexicalPathWithinRoot("/repo/.agents", "/repo/.agents/../secret")).toBe(false);
    expect(isLexicalPathWithinRoot("/repo/.agents", "/repo/.agents-other/x")).toBe(false);
    expect(isLexicalPathWithinRoot("C:\\repo\\.agents", "C:\\repo\\.agents\\a\\SKILL.md")).toBe(true);
  });

  it("旧专家插件可映射为统一清单且保留 expertIds/source", () => {
    const legacy = {
      id: "old-pack",
      name: "Old Pack",
      version: "1.2.3",
      description: "legacy",
      expertIds: ["expert-a"],
      source: "/tmp/pack.zip",
      enabled: false,
      createdAt: 123
    };
    const mapped = manifestFromLegacyPlugin(legacy);
    expect(mapped.kinds).toEqual(["expert-pack"]);
    expect(mapped.provides).toEqual(["experts"]);
    expect(mapped.metadata).toMatchObject({ expertIds: ["expert-a"], legacySource: "/tmp/pack.zip" });
  });

  it("新增 RPC 方法进入请求 schema，旧 plugin.list 仍保留", () => {
    const methods = RpcRequestSchema.shape.method.options;
    expect(methods).toContain("plugin.list");
    expect(methods).toContain("pluginV2.scan");
    expect(methods).toContain("pluginV2.audit.list");
  });
});
