import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import {
  type MemorySummaryInsight,
  formatMemorySummaryInsight,
  isMemorySummaryInsight,
  memorySummaryFactText,
  MEMORY_SUMMARY_CHOICES,
  MEMORY_SUMMARY_INCIDENTS,
  MEMORY_SUMMARY_RATIONALES,
  MEMORY_SUMMARY_REASONS
} from "@myagent/protocol-sdk";

export function projectMemoryVocabulary() {
  const byContent = new Map<string, MemorySummaryInsight>();
  const add = (insight: MemorySummaryInsight) => byContent.set(formatMemorySummaryInsight(insight), insight);
  for (const [topic, choices] of Object.entries(MEMORY_SUMMARY_CHOICES)) {
    for (const choice of choices) {
      for (const rationale of MEMORY_SUMMARY_RATIONALES) {
        add({ kind: "decision", topic, choice, rationale });
        add({ kind: "decision", topic, choice, rationale, confirmed: true });
      }
      for (const reason of MEMORY_SUMMARY_REASONS) add({ kind: "ruled-out", topic, choice, reason });
    }
  }
  for (const item of MEMORY_SUMMARY_INCIDENTS) add({ kind: "incident", ...item });
  return byContent;
}

export function projectMemoryClaim(insight?: MemorySummaryInsight) {
  if (!isMemorySummaryInsight(insight) || insight.kind === "verification") return;
  const { kind, topic } = insight;
  const factKey = createHash("sha256").update(memorySummaryFactText(insight)).digest("hex");
  if (insight.kind === "incident") {
    const signature = topic === "对话上下文" ? "context-budget-error" : insight.symptom;
    return { kind, topic, factKey, group: `incident:${topic}:${signature}`, value: factKey };
  }
  // Domains like frontend languages and storage can coexist in a project. A
  // differing positive choice alone is not a reliable conflict for those.
  const exclusive = new Set(["依赖管理", "回复语言", "列表加载", "消息更新"]);
  if (!exclusive.has(topic)) {
    if (kind === "decision" || kind === "ruled-out") return { kind, topic, factKey, group: `choice:${topic}:${insight.choice}`, value: insight.choice };
  }
  return { kind, topic, factKey, group: `choice:${topic}`, value: insight.choice };
}

// Only an explicit, single-valued project or module default is exclusive.
// Do not infer a default from a dependency list, an example or free prose.
const subjects = ["本项目", "这个项目", "当前项目", "桌面端", "前端", "后端", "移动端", "服务端"];
const subjectPrefixes = [...new Set(subjects.map(s => s[0]))].join("");
const couldBeClaim = new RegExp(`^[${subjectPrefixes}]`, "u");
const queueClaim = (row: string) => `${row}.scope='project' AND ${row}.content GLOB '[${subjectPrefixes}]*'
  AND length(${row}.content)<=128`;
const defaults = [
  ["依赖管理", "pnpm|npm|yarn|bun", "(?:作为)?(?:包管理器|管理依赖)?"],
  ["单元测试", "jest|vitest|mocha", "(?:运行单元测试|作为单元测试框架)"],
  ["运行时", "node(?:.js)?|deno|bun", "(?:作为)?默认运行时"],
  ["主数据库", "sqlite|postgresql|mysql", "(?:作为)?主数据库"],
  ["格式化", "prettier|biome", "(?:作为)?默认格式化器"]
].map(([topic, choices, purpose]) => ({
  topic,
  match: new RegExp(`^(${subjects.join("|")})(?:统一|默认)?(?:使用|采用)\\s*(${choices.replace(".", "\\.")})\\s*${purpose}[。.]?$`, "iu")
}));

export function projectTextClaim(text: string) {
  if (text.length > 128) return;
  for (const { topic, match } of defaults) {
    const found = match.exec(text.trim());
    if (!found) continue;
    const module = found[1].endsWith("项目") ? "" : ":" + found[1];
    const group = "choice:" + topic + module;
    const normalized = found[2].toLowerCase().replace(/^node\.js$/u, "node");
    const value = normalized === "yarn" ? "Yarn" : normalized === "bun" ? "Bun" : normalized;
    return { topic, group, value, factKey: createHash("sha256").update(JSON.stringify([group, value])).digest("hex") };
  }
}

/** Indexing and conflict recognition are separate: V1 can publish an
 * otherwise valid lexical index without having checked new conflict rules. */
export function initializeTextClaims(db: Database.Database, progress?: () => void) {
  const upgrade = !db.prepare("SELECT 1 FROM project_memory_claims_migrations WHERE version=3").get();
  if (upgrade) db.exec("DROP TRIGGER IF EXISTS memory_claim_created; DROP TRIGGER IF EXISTS memory_claim_changed;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_claim_pending (memory_id TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS memory_claim_created AFTER INSERT ON memories
      WHEN ${queueClaim("NEW")} BEGIN
        INSERT INTO memory_claim_pending VALUES(NEW.id) ON CONFLICT DO NOTHING;
    END;
    CREATE TRIGGER IF NOT EXISTS memory_claim_changed AFTER UPDATE OF id,content,project_path,scope,source ON memories
      WHEN OLD.content IS NOT NEW.content OR OLD.id!=NEW.id OR OLD.project_path IS NOT NEW.project_path
        OR OLD.scope!=NEW.scope OR OLD.source!=NEW.source BEGIN
        DELETE FROM project_memory_claims WHERE memory_id=OLD.id;
        DELETE FROM memory_claim_pending WHERE memory_id=OLD.id;
        INSERT INTO memory_claim_pending SELECT NEW.id WHERE ${queueClaim("NEW")} ON CONFLICT DO NOTHING;
    END;
    CREATE TRIGGER IF NOT EXISTS memory_claim_deleted AFTER DELETE ON memories BEGIN
      DELETE FROM memory_claim_pending WHERE memory_id=OLD.id;
    END;
  `);
  if (upgrade) {
    db.exec(`INSERT OR IGNORE INTO memory_claim_pending SELECT id FROM memories
      WHERE ${queueClaim("memories")} AND quarantined=0;
      INSERT INTO project_memory_claims_migrations VALUES(3);`);
  }
  if (!db.prepare("SELECT 1 FROM memory_claim_pending LIMIT 1").get()) return;
  const next = db.prepare(`SELECT m.id,m.project_path AS projectPath,m.content,m.quarantined
    FROM memory_claim_pending q CROSS JOIN memories m ON m.id=q.memory_id LIMIT 512`);
  for (;;) {
    const rows = next.all() as { id: string; projectPath: string; content: string; quarantined: number }[];
    for (const row of rows) recordTextClaim(db, row.id, row.projectPath, row.quarantined ? "" : row.content, true);
    if (rows.length) progress?.();
    if (rows.length < 512) break;
  }
}

export function recordTextClaim(db: Database.Database, id: string, projectPath: string, content: string, pending = false) {
  // The SQL queue and the in-process writer recognize the same small set
  // of possible subjects. Large unrelated imports need no per-row SQLite call.
  if (!pending && (content.length > 128 || !couldBeClaim.test(content))) return;
  const claim = projectTextClaim(content);
  if (claim) {
    db.prepare(`INSERT OR IGNORE INTO project_memory_claims(memory_id,path,group_key,topic,kind,value,fact_key)
      VALUES(?,?,?,?,'decision',?,?)`).run(id, projectPath, claim.group, claim.topic, claim.value, claim.factKey);
  }
  db.prepare("DELETE FROM memory_claim_pending WHERE memory_id=?").run(id);
}
