import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { expect, it } from "vitest";
import { memoryIndexKeys, memorySearchQuery, memorySearchScore } from "../memory/search.js";
import { relatedTopicIndex } from "../system/bot/memory-recall.js";
import { buildSkillSources, type SkillDefinition } from "../skills/catalog.js";
import { compileQuery } from "./lexical.js";
import { rankMarkdown } from "./passages.js";
import { fitContextSources } from "../context/sources.js";

it("preserves tail diagnostics on long prompts and keeps SQLite scoring identical", () => {
  const prompt = "同步失败 " + Array.from({ length: 800 }, (_, i) => "a" + i + ".ts").join(" ") + " ECONNRESET HTTP 503";
  const query = memorySearchQuery(prompt);
  expect(query.keys.length).toBeLessThanOrEqual(97);
  expect(query.words.has("同步")).toBe(true);
  expect(query.signals.has("error:econnreset")).toBe(true);
  for (const content of ["网络 ECONNRESET", "HTTP 503", "同步失败", "a1.ts"]) {
    const keys = new Set(memoryIndexKeys({ content, source: "manual", pinned: 0, scope: "project" }));
    const sql = query.keys.reduce((total, [key, weight]) => total + (keys.has(key) ? weight : 0), 0);
    expect(sql).toBeGreaterThan(0);
    expect(memorySearchScore(content, query)).toBe(sql);
  }
});

it("keeps a stronger late diagnosis intact when two matched passages exceed the excerpt budget", () => {
  const body = "同步 " + "x".repeat(220) + "\n" + "y".repeat(200) + " ECONNRESET";
  const match = rankMarkdown("incident", "复盘", body, compileQuery("同步 ECONNRESET"));
  expect(match?.excerpt).toContain("ECONNRESET");
  expect(match?.excerpt.length).toBeLessThanOrEqual(300);
});

it("retrieves relevant Markdown passages even without a filename hit and excludes secrets and links", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-rag-"));
  try {
    const root = path.join(dir, "memory");
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, "incident.md"), "# 复盘\n不相关的第一行\nContextBudgetError 需要检查工具定义大小");
    fs.writeFileSync(path.join(root, "misc.md"), "# 其他\n无关历史");
    fs.writeFileSync(path.join(root, "sensitive.md"), "ContextBudgetError\npassword: fake-secret-12345678");
    if (process.platform !== "win32") fs.symlinkSync(path.join(root, "incident.md"), path.join(root, "copy.md"));
    const result = relatedTopicIndex(dir, "８Ｋ 首轮报错");
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ topic: "incident", excerpt: "ContextBudgetError 需要检查工具定义大小" });
    fs.writeFileSync(path.join(root, "incident.md"), "# 普通记录");
    expect(relatedTopicIndex(dir, "８Ｋ 首轮报错")).toEqual([]);
    expect(relatedTopicIndex(dir, "普通记录")[0]?.topic).toBe("incident");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it("selects a relevant late skill for a small model without adding its query to the catalog", () => {
  const entries: SkillDefinition[] = Array.from({ length: 100 }, (_, i) => ({
    pluginId: "plugin-" + i, name: "skill-" + i, description: i === 99 ? "处理锁文件冲突" : "生成演示文稿",
    rootDir: "inert", entryFile: "unused", pinned: false, priority: 0, fingerprint: "test"
  }));
  const sources = buildSkillSources(entries, "resolve lockfile conflict privateQuery");
  expect(JSON.stringify(sources)).not.toContain("privateQuery");
  const result = fitContextSources({ sources, system: "", messages: [], tools: [], window: 4096, maxSystemChars: 220 });
  expect(result.system).toContain("plugin-99");
  expect(result.system).not.toContain("plugin-98");
  expect(entries[0].pluginId).toBe("plugin-0");
});
