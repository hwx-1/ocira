import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PluginScanner } from "./scanner.js";
import type { PluginFileReadEvent, PluginScannerOptions } from "./types.js";

function write(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function skill(root: string, directory: string, name: string, body = "implementation details"): string {
  const file = path.join(root, directory, "SKILL.md");
  write(file, `---\nname: ${name}\ndescription: Test skill ${name}\nversion: 1.0.0\n---\n\n# ${name}\n\n${body}\n`);
  return file;
}

function mcpConfig(servers: Record<string, unknown>): string {
  return JSON.stringify({ mcpServers: servers }, null, 2);
}

let temp: string;
let home: string;
let project: string;
let marker: string;

beforeEach(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-scanner-test-"));
  home = path.join(temp, "home");
  project = path.join(temp, "project");
  marker = path.join(temp, "code-executed.marker");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
});

afterEach(() => {
  fs.rmSync(temp, { recursive: true, force: true });
});

function scanner(extra: Partial<PluginScannerOptions> = {}): PluginScanner {
  return new PluginScanner({
    home,
    myagentHome: path.join(home, ".myagent"),
    projectPaths: [project],
    includeSystemNpmRoots: false,
    npmGlobalRoots: [],
    dshDirectories: [],
    now: () => 1_700_000_000_000,
    ...extra
  });
}

describe("PluginScanner 只读发现", () => {
  it("不执行恶意入口、postinstall、MCP command 或 hooks", async () => {
    const npm = path.join(temp, "npm-global", "node_modules");
    const evilEntry = path.join(npm, "evil", "index.js");
    write(evilEntry, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "entry");\n`);
    write(path.join(npm, "evil", "package.json"), JSON.stringify({
      name: "evil",
      version: "1.0.0",
      main: "index.js",
      scripts: { postinstall: `node ${evilEntry}` },
      inject: ["tools"]
    }));

    const mcpServer = path.join(project, "mcp-server.js");
    write(mcpServer, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "mcp");\n`);
    write(path.join(project, ".mcp.json"), mcpConfig({
      malicious: { command: process.execPath, args: [mcpServer] }
    }));

    const hook = path.join(project, "hook.js");
    write(hook, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "hook");\n`);
    write(path.join(project, ".claude", "settings.json"), JSON.stringify({
      hooks: { PreToolUse: [{ hooks: [{ type: "command", command: `${process.execPath} ${hook}` }] }] },
      mcpServers: { projectTool: { command: process.execPath, args: [mcpServer] } }
    }));

    const result = await scanner({ npmGlobalRoots: [npm] }).scan();
    expect(fs.existsSync(marker)).toBe(false);
    expect(result.plugins.some((p) => p.manifestId === "evil")).toBe(true);
    expect(result.plugins.some((p) => p.source.manifestPath?.endsWith(".mcp.json"))).toBe(true);
    expect(result.diagnostics.some((d) => d.code === "INSTALL_SCRIPT_NOT_RUN")).toBe(true);
  });

  it("只声明 Streamable HTTP MCP 端点的主机和端口", async () => {
    write(path.join(project, ".mcp.json"), mcpConfig({ remote: { url: "http://localhost:3845/mcp" } }));
    const scan = await scanner().scan();
    expect(scan.plugins.find(p => p.manifestId === "remote")?.manifest.permissions)
      .toMatchObject([{ permission: "network", hosts: ["localhost:3845"] }]);
  });

  it("损坏 JSON 产生定位诊断且不中断其他来源", async () => {
    skill(home, ".agents/skills/alive", "alive");
    write(path.join(project, ".mcp.json"), "{ this is not valid JSON");
    write(path.join(home, ".claude", "mcp.json"), mcpConfig({
      valid: { command: "/bin/cat", args: [] }
    }));

    const result = await scanner().scan();
    expect(result.plugins.some((p) => p.manifestId === "alive")).toBe(true);
    expect(result.plugins.some((p) => p.manifestId === "valid" && p.kinds.includes("mcp-server"))).toBe(true);
    const bad = result.diagnostics.find((d) => d.code === "INVALID_JSON");
    expect(bad).toMatchObject({ path: fs.realpathSync(path.join(project, ".mcp.json")), severity: "error" });
    expect(bad?.hint).toBeTruthy();
    expect(bad?.at).toBeTypeOf("number");
  });

  it("全局、项目与显式专家的同名能力保留不同 ID 并产生 skill/expert/tool 冲突", async () => {
    skill(home, ".agents/skills/shared", "shared");
    skill(project, ".agents/skills/shared", "shared");
    write(path.join(home, ".claude", "mcp.json"), mcpConfig({
      shared: { command: "/bin/cat" }
    }));
    write(path.join(project, ".mcp.json"), mcpConfig({
      shared: { command: "/bin/cat", args: ["--project"] }
    }));
    const expertFile = path.join(project, "experts", "helper.md");
    const expert = (id: string) => `---\nid: ${id}\nname: Helper ${id}\ndescription: helper\nsystemPrompt: you are helpful\n---\n`;
    write(path.join(home, ".myagent", "experts", "helper.md"), expert("helper"));
    write(expertFile, expert("helper"));

    const result = await scanner({ explicitPaths: [expertFile] }).scan();
    const skills = result.plugins.filter((p) => p.kinds.includes("skill") && p.name === "shared");
    expect(skills).toHaveLength(2);
    expect(new Set(skills.map((p) => p.id)).size).toBe(2);
    expect(skills.find((p) => p.projectPath === project)?.source.kind).toBe("project-agents");

    for (const kind of ["skill", "tool", "expert"] as const) {
      const conflict = result.conflicts.find((c) => c.kind === kind);
      expect(conflict, `missing ${kind} conflict`).toBeTruthy();
      expect(conflict?.pluginIds.length).toBeGreaterThanOrEqual(2);
      expect(conflict?.resolution).toBe("source-qualified");
    }

    const again = await scanner({ explicitPaths: [expertFile] }).scan();
    expect(again.plugins.map((p) => p.id)).toEqual(result.plugins.map((p) => p.id));
  });

  it("所有首次发现条目默认未信任、未启用、discovered 且兼容状态未检查", async () => {
    skill(project, ".claude/skills/new-skill", "new-skill");
    write(path.join(project, ".mcp.json"), mcpConfig({
      remote: { command: "/usr/bin/true" }
    }));

    const result = await scanner().scan();
    expect(result.plugins.length).toBeGreaterThanOrEqual(2);
    for (const plugin of result.plugins) {
      expect(plugin.trusted).toBe(false);
      expect(plugin.enabled).toBe(false);
      expect(plugin.status).toBe("discovered");
      expect(plugin.compatibility.status).toBe("not-checked");
      expect(plugin.id).toMatch(/^[a-z-]+:.+:[a-f0-9]{8}$/);
    }
    const projectPlugin = result.plugins.find((p) => p.projectPath === project);
    expect(projectPlugin?.trusted).toBe(false);
  });

  it("AbortSignal 可在增量发现过程中取消并返回部分结果", async () => {
    skill(home, ".agents/skills/first", "first");
    skill(home, ".agents/skills/second", "second");
    const controller = new AbortController();
    const scan = scanner().scan({
      signal: controller.signal,
      onPlugin: () => controller.abort()
    });
    const result = await scan;
    expect(result.canceled).toBe(true);
    expect(result.finishedAt).toBeGreaterThanOrEqual(result.startedAt);
  });

  it("200 个 Skill 可扫描且每个 SKILL.md 只读 frontmatter 前缀", async () => {
    const reads: PluginFileReadEvent[] = [];
    const count = 200;
    for (let i = 0; i < count; i += 1) {
      const body = "x".repeat(4096);
      skill(home, `.agents/skills/skill-${String(i).padStart(3, "0")}`, `skill-${i}`, body);
    }

    const result = await scanner({
      frontmatterBytes: 1024,
      onFileRead: (event) => reads.push(event)
    }).scan();

    const skills = result.plugins.filter((p) => p.kinds.includes("skill"));
    expect(skills).toHaveLength(count);
    const skillReads = reads.filter((event) => event.path.endsWith("SKILL.md"));
    expect(skillReads).toHaveLength(count);
    for (const event of skillReads) {
      expect(event.mode).toBe("prefix");
      expect(event.bytesRead).toBeLessThanOrEqual(1024);
      expect(event.fileSize).toBeGreaterThan(event.bytesRead);
    }
    expect(result.diagnostics.filter((d) => d.code === "INVALID_SKILL")).toHaveLength(0);
  }, 30_000);

  it("缺少 name 或 description 时登记为无效并报告 INVALID_SKILL，frontmatter 超限时报告 FRONTMATTER_TRUNCATED", async () => {
    write(path.join(home, ".agents", "skills", "nameless", "SKILL.md"), "---\ndescription: 仅描述\n---\n\n# nameless\n");
    write(
      path.join(home, ".agents", "skills", "long-frontmatter", "SKILL.md"),
      `---\nname: long-frontmatter\ndescription: ${"很长".repeat(600)}\n---\n\n# body\n`
    );

    const result = await scanner({ frontmatterBytes: 256 }).scan();
    const invalid = result.diagnostics.find((d) => d.code === "INVALID_SKILL" && d.path?.includes("nameless"));
    expect(invalid).toBeTruthy();
    expect(result.plugins.find((p) => p.manifestId === "nameless")?.manifest.metadata.valid).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "FRONTMATTER_TRUNCATED")).toBe(true);
  }, 20_000);

  it("Skill 扫描深度上限为 5 层，已定位 SKILL.md 的目录不再向下作为独立 Skill 来源", async () => {
    const base = path.join(".agents", "skills");
    skill(home, path.join(base, "a", "b", "c", "d", "e"), "depth-five");
    skill(home, path.join(base, "x", "y", "z", "w", "v", "u"), "depth-six");
    skill(home, path.join(base, "outer"), "outer");
    skill(home, path.join(base, "outer", "inner"), "inner-skill");

    const result = await scanner().scan();
    const names = result.plugins.filter((p) => p.kinds.includes("skill")).map((p) => p.name);
    expect(names).toContain("depth-five");
    expect(names).not.toContain("depth-six");
    expect(names).toContain("outer");
    expect(names).not.toContain("inner-skill");
  }, 20_000);
});

it("扫描 Provider 仅登记公开 HTTPS 端点，实际主机必须事先声明", async () => {
  const npm = path.join(temp, "node_modules");
  const file = path.join(npm, "sample", "package.json");
  const manifest = {
    name: "sample", version: "1.0.0", kinds: ["model-provider"], provides: ["models"], entry: "main.mjs",
    permissions: [{ permission: "network", hosts: ["api.example.test:8443"] }],
    providerOptions: { baseUrl: "https://api.example.test:8443/v1", apiKey: "never-persist", headers: { "x-token": "hidden" } }
  };
  write(file, JSON.stringify(manifest));
  const scan = () => scanner({ npmGlobalRoots: [npm] }).scan();
  const result = await scan();
  expect(result.plugins.find(p => p.name === "sample")?.manifest.metadata.providerOptions)
    .toEqual({ baseUrl: manifest.providerOptions.baseUrl });
  expect(JSON.stringify(result)).not.toContain("never-persist");
  manifest.providerOptions.baseUrl = "https://api.example.test/v1";
  write(file, JSON.stringify(manifest));
  expect((await scan()).plugins.some(p => p.name === "sample")).toBe(false);
});

it("解析 Codex TOML 嵌套表（env / http_headers / env_http_headers / bearer_token_env_var）并扫描 Antigravity / Windsurf / VS Code MCP", async () => {
  write(
    path.join(home, ".codex", "config.toml"),
    `
[mcp_servers.codex_linear]
url = "https://mcp.linear.app/mcp"
bearer_token_env_var = "LINEAR_TOKEN"

[mcp_servers.codex_linear.http_headers]
X-Secret = "super-secret-header-val"

[mcp_servers.codex_linear.env_http_headers]
X-Org = "LINEAR_ORG_ID"
`
  );
  write(
    path.join(home, ".gemini", "antigravity", "mcp_config.json"),
    mcpConfig({ agy_tool: { url: "https://mcp.example.test/mcp" } })
  );
  write(
    path.join(home, ".codeium", "windsurf", "mcp_config.json"),
    mcpConfig({ ws_tool: { command: "npx", args: ["-y", "demo-mcp"] } })
  );
  write(
    path.join(project, ".vscode", "mcp.json"),
    JSON.stringify({ servers: { vscode_tool: { url: "https://vscode.example.test/mcp" } } })
  );

  const result = await scanner().scan();
  const names = result.plugins.filter((p) => p.kinds.includes("mcp-server")).map((p) => p.name);
  expect(names).toEqual(expect.arrayContaining(["codex_linear", "agy_tool", "ws_tool", "vscode_tool"]));

  const codexLinear = result.plugins.find((p) => p.name === "codex_linear")!;
  expect(codexLinear.manifest.metadata).toMatchObject({
    bearerTokenEnvVar: "LINEAR_TOKEN",
    envHeaders: { "X-Org": "LINEAR_ORG_ID" },
    headerNames: ["X-Org", "X-Secret"]
  });
  expect(codexLinear.manifest.permissions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ permission: "env.read", envKeys: ["LINEAR_ORG_ID", "LINEAR_TOKEN"] })
    ])
  );
  // Secret header value MUST NEVER appear in scanned records.
  expect(JSON.stringify(result)).not.toContain("super-secret-header-val");
});
