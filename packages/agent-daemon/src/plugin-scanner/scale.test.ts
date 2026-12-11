import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PluginScanner } from "./scanner.js";
import { buildSkillIndex, listEnabledSkills } from "../skills/catalog.js";

const parents: string[] = [];
afterEach(() => {
  for (const dir of parents.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("插件扫描规模与上下文节制", () => {
  it("200 Skill + 50 MCP 配置可取消地只读扫描，索引远小于全文", async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-scale-"));
    parents.push(parent);
    const home = path.join(parent, "home");
    const project = path.join(parent, "project");
    const skills = path.join(project, ".agents", "skills");
    const configs = path.join(project, "configs");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(skills, { recursive: true });
    fs.mkdirSync(configs, { recursive: true });

    for (let i = 0; i < 200; i++) {
      const dir = path.join(skills, `skill-${i}`);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: scale-skill-${i}\ndescription: 规模测试 ${i}\n---\n\nFULL_BODY_SHOULD_NOT_BE_INDEXED_${i}\n${"x".repeat(2000)}\n`);
    }
    const explicitConfigs: string[] = [];
    for (let i = 0; i < 50; i++) {
      const file = path.join(configs, `mcp-${i}.json`);
      fs.writeFileSync(file, JSON.stringify({
        mcpServers: {
          [`server_${i}`]: { command: process.execPath, args: ["-e", "globalThis.__MUST_NOT_RUN__=1"] }
        }
      }));
      explicitConfigs.push(file);
    }

    const scanner = new PluginScanner({ home, myagentHome: path.join(home, ".myagent"), includeSystemNpmRoots: false });
    let maxLagMs = 0;
    let sampling = true;
    const started = Date.now();
    const sampleLag = () => {
      if (!sampling) return;
      const at = Date.now();
      setImmediate(() => {
        maxLagMs = Math.max(maxLagMs, Date.now() - at);
        sampleLag();
      });
    };
    sampleLag();
    const result = await scanner.scan({ projectPaths: [project], explicitPaths: explicitConfigs });
    const durationMs = Date.now() - started;
    sampling = false;

    expect(result.canceled).toBe(false);
    expect(result.plugins.filter((p) => p.kinds.includes("skill"))).toHaveLength(200);
    expect(result.plugins.filter((p) => p.kinds.includes("mcp-server"))).toHaveLength(50);
    expect(result.diagnostics.filter((d) => d.severity === "error")).toHaveLength(0);
    // 宽松上限只防止明显退化；实际耗时由测试输出记录。
    expect(durationMs).toBeLessThan(15_000);
    expect(maxLagMs).toBeLessThan(2_000);

    const enabled = result.plugins.map((p) => ({ ...p, enabled: true, trusted: true }));
    const index = buildSkillIndex(listEnabledSkills(enabled));
    expect(index.length).toBeGreaterThan(10_000);
    expect(index.length).toBeLessThan(60_000);
    expect(index).toContain("scale-skill-0");
    expect(index).not.toContain("FULL_BODY_SHOULD_NOT_BE_INDEXED");
    console.log(`[scale] ${durationMs}ms, maxEventLoopLag=${maxLagMs}ms, indexChars=${index.length}, plugins=${result.plugins.length}`);
  }, 40_000);
});
