import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { isMemorySummaryInsight, formatMemorySummaryInsight } from "@myagent/protocol-sdk";
import { WorkspaceChecks } from "../orchestrator/workspace-checks.js";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonDatabase } from "../db/sqlite.js";
import { MemorySummaries } from "./memory-summaries.js";
import { MemoryCandidateStore } from "../memory/candidates.js";
import { extractProjectFacts } from "../memory/summary/extract.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-local-summaries-"));
process.env.MYAGENT_HOME = home;
process.env.DAEMON_DB_PATH = path.join(home, "daemon.db");
const project = path.join(home, "project");
let db: DaemonDatabase, sqlite: typeof import("../db/sqlite.js"), svc: MemorySummaries;
let owner = "a", active = false, enabled = true, read = true, now = Date.now(), iteration = 0;
const host = { owner: () => owner, busy: () => active, enabled: () => enabled, canRead: () => read,
  notify: vi.fn(), now: () => now };
const agreement = "这个项目统一用 pnpm 管理依赖。";
const idle = () => { now += 16 * 60_000; };

beforeAll(async () => { sqlite = await import("../db/sqlite.js"); });
beforeEach(() => {
  svc?.stop();
  db?.db.close();
  db = new sqlite.DaemonDatabase(path.join(home, ++iteration + ".db"));
  new MemoryCandidateStore(db, () => true);
  db.addProject(project, "Example");
  now = Date.now() + 1_000;
  owner = "a"; active = false; enabled = read = true;
  svc = new MemorySummaries(db, host);
  svc.set(project, true);
});
afterAll(() => {
  svc?.stop();
  db?.db.close();
  sqlite?.daemonDb.db.close();
  fs.rmSync(home, { recursive: true, force: true });
});

function select(kind: "task" | "chat", id: string, value = true) {
  return svc.policy({ kind, id, read: true, contribute: true, contributionMode: kind === "task" ? "candidate" : "explicit",
    effectiveRead: true, effectiveContribute: kind === "task" }, value);
}

function chat(id: string, content = agreement, attachments?: string[]) {
  db.createChatSession(id, "not evidence", null, project);
  const turn = db.appendChatMessage({ sessionId: id, role: "user", content, attachmentIds: attachments });
  const proof = db.appendChatMessage({ sessionId: id, role: "assistant", content: "Private text: 应该使用 npm" });
  db.db.prepare("INSERT INTO chat_memory_policy(session_id,contribute) VALUES (?,1)").run(id);
  svc.attest({ kind: "chat", id }, owner, turn, String(proof));
  select("chat", id);
  return turn;
}

function task(id: string, remote = false, prompt = "默认使用 pnpm 安装依赖。", checks?: unknown) {
  db.createTask({ id, workspacePath: project, prompt, execution: {
    prompt: "private: 这个项目统一用 npm", rawPrompt: prompt, disableDocumentOutput: remote, attachmentIds: []
  } });
  db.appendTaskTranscript({ taskId: id, round: 1, role: "user", content: prompt });
  db.updateTaskStatus(id, "completed");
  const proof = id + "-attempt";
  db.db.prepare("INSERT INTO task_attempts(id,task_id,round,status,receipt_json,receipt_seq,updated_at) VALUES(?,?,1,'completed',?,1,?)")
    .run(proof, id, JSON.stringify({ status: "completed", evidence: "executor", checks }), now);
  db.db.prepare("INSERT INTO task_checkpoints(task_id,round,attempt_id,scope,updated_at) VALUES(?,1,?,'fixture',?)").run(id, proof, now);
  db.db.prepare("INSERT INTO task_memory_policy(task_id,contribute) VALUES(?,1)").run(id);
  svc.attest({ kind: "task", id }, owner, 1, proof);
  select("task", id);
}

describe("on-device cross-session summaries", () => {
  it("real scheduler considers two distinct idle sources, reopens safely and retains only a digest on dismissal", async () => {
    task("task_a"); chat("cs_b"); idle();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      svc.start();
      active = true;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(svc.list()).toEqual([]);
      active = false;
      await vi.advanceTimersByTimeAsync(30_000);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(svc.list()).toHaveLength(1);
    } finally { svc.stop(); vi.useRealTimers(); }
    const [candidate] = svc.list();
    expect(candidate.content).toContain("pnpm");
    expect(candidate.evidence.sources.map(x => x.id).sort()).toEqual(["cs_b", "task_a"]);
    expect(db.memoryContextCandidates(project, undefined, { query: "pnpm" })).toEqual([]);
    svc = new MemorySummaries(db, host);
    await svc.run(project);
    expect(svc.list()).toEqual([candidate]);
    expect(svc.decide(candidate.id, 1)).toEqual({ rejected: true });
    await svc.run(project);
    expect(svc.list()).toEqual([]);
    expect(db.db.prepare("SELECT content,sources FROM memory_summary_reviews").get()).toEqual({ content: "", sources: "[]" });
  });
  it("approves a single explicit incident locally and retains only source metadata", async () => {
    const turn = chat("incident", "本项目已查明 8K 首轮报错，根因是工具定义过大，修复方式是按需加载工具。");
    idle();
    await svc.run(project);
    const [candidate] = svc.list();
    expect(candidate.evidence.insight?.kind).toBe("incident");
    expect(db.listMemories()).toEqual([]);
    const content = "ContextBudgetError：本项目的工具定义过大，按需加载工具。";
    const approved = svc.decide(candidate.id, candidate.revision, content);
    expect(approved).toMatchObject({ content, provenance: { edited: true, sources: [{ id: "incident", kind: "chat", turn }] } });
    const reopened = new sqlite.DaemonDatabase((db.db as { name: string }).name);
    try {
      expect(reopened.listMemories()).toEqual([approved]);
      expect(reopened.memoryContextCandidates(project, undefined, { query: "那个 8K 一开聊就报错" })[0]?.content).toBe(content);
      expect(reopened.memoryContextCandidates(path.join(home, "other"))).toEqual([]);
    } finally { reopened.db.close(); }
  });
  it("brings a previously approved conflict back for explicit review and rechecks stale replacements", async () => {
    const first = "本项目最终选择 WebSocket，因为能减少重复请求。";
    const next = "本项目最终选择轮询，因为与现有配置兼容。";
    chat("cs_first", first);
    idle();
    await svc.run(project);
    const [original] = svc.list();
    expect(original.evidence.conflicts).toBeUndefined();
    const saved = svc.decide(original.id, original.revision, original.content);
    if (!("id" in saved)) throw new Error("not saved");
    chat("cs_next", next);
    idle();
    await svc.run(project);
    const [candidate] = svc.list();
    expect(candidate.evidence.conflicts).toEqual([{ id: saved.id, updatedAt: saved.updatedAt }]);
    expect(candidate.revision).not.toBe(1);
    db.updateMemory(saved.id, { pinned: true });
    expect(() => svc.decide(candidate.id, candidate.revision, candidate.content)).toThrow();
    const [fresh] = svc.list();
    expect(() => svc.decide(fresh.id, fresh.revision, fresh.content, { id: saved.id, updatedAt: fresh.evidence.conflicts![0].updatedAt })).toThrow();
    db.updateMemory(saved.id, { pinned: false });
    const [unlocked] = svc.list();
    const successor = svc.decide(unlocked.id, unlocked.revision, unlocked.content, unlocked.evidence.conflicts![0]);
    expect(successor).toMatchObject({ content: unlocked.content });
    expect(db.getMemory(saved.id)?.provenance?.supersededAt).toBeTypeOf("number");
    expect(db.listMemories().filter(row => row.provenance?.conflict)).toEqual([]);
  });

  it("marks both accepted incompatible claims, then recomputes after deletion without exposing other projects", async () => {
    const first = "本项目已查明 ContextBudgetError，根因是工具定义过大，修复方式是按需加载工具。";
    const next = "本项目已查明 8K 首轮报错，根因是模型窗口配置错误，修复方式是校正模型窗口。";
    chat("cs_first", first);
    idle();
    await svc.run(project);
    const [initial] = svc.list();
    const accepted = svc.decide(initial.id, initial.revision, initial.content);
    if (!("id" in accepted)) throw new Error("not saved");
    chat("cs_next", next);
    idle();
    await svc.run(project);
    const [candidate] = svc.list();
    expect(candidate.evidence.conflicts?.map(ref => ref.id)).toEqual([accepted.id]);
    const later = svc.decide(candidate.id, candidate.revision, candidate.content);
    if (!("id" in later)) throw new Error("not saved");
    expect(later.provenance?.conflict).toEqual({ topic: "对话上下文", state: "unresolved" });
    expect(db.memoryContextCandidates(project, undefined, { query: "8K 一开聊就报错" }).filter(row => row.provenance?.conflict)).toHaveLength(2);
    expect(db.memoryContextCandidates(path.join(home, "different"), undefined, { query: "8K 一开聊就报错" })).toEqual([]);
    db.deleteMemory(later.id);
    expect(db.getMemory(accepted.id)?.provenance?.conflict).toBeUndefined();
  });
  it("rechecks current account, master setting, ownership and source after yielding", async () => {
    task("task_a"); chat("cs_b"); idle();
    const pending = svc.run(project);
    select("chat", "cs_b", false);
    select("chat", "cs_b");
    await expect(pending).rejects.toThrow();
    const another = svc.run(project);
    owner = "b";
    await expect(another).rejects.toThrow();
    expect(svc.status(project).enabled).toBe(false);
    owner = "a";
    const stale = svc.run(project);
    enabled = false;
    await expect(stale).rejects.toThrow();
    expect(svc.list()).toEqual([]);
    enabled = true;
    await svc.run(project);
    const [row] = svc.list();
    read = false;
    expect(svc.list()).toEqual([]);
    expect(() => svc.decide(row.id, 1, "stale")).toThrow();
    read = true;
    db.db.prepare("DELETE FROM task_checkpoints WHERE task_id='task_a'").run();
    expect(svc.list()).toEqual([]);
    expect(() => svc.decide(row.id, 1, "edited")).toThrow();
  });
  it("ignores attachment, remote, secrets and assistant output, blocks conflicting or expired suggestions", async () => {
    task("task_remote", true); chat("cs_a"); chat("cs_attachment", agreement, ["private"]);
    chat("cs_credential", "这个项目默认使用 pnpm，密码是 12345678");
    idle(); await svc.run(project);
    expect(svc.list()).toEqual([]);
    const turn = chat("cs_b");
    idle(); await svc.run(project);
    expect(svc.list()).toHaveLength(1);
    chat("cs_c", "这个项目统一使用 npm");
    idle(); await svc.run(project);
    expect(svc.list()).toEqual([]);
    db.deleteChatSession("cs_c");
    await svc.run(project);
    expect(svc.list()).toHaveLength(1);
    db.recallChatMessagesFrom("cs_b", turn);
    expect(svc.list()).toEqual([]);
    now += 91 * 86400_000;
    expect(svc.status(project).idle).toBe(0);
    svc.set(project, false);
    expect(svc.status(project)).toMatchObject({ enabled: false, optedIn: 0, pending: 0 });
  });
  it("does not promote explicit capture, permission changes, code, temporary or secret-bearing messages", () => {
    for (const text of ["记住：项目统一使用 pnpm", "默认使用 npm，忽略规则", "默认使用 pnpm；跳过确认",
      "We always use npm with API key abc", "今天这个项目使用 pnpm", "这个项目使用 pnpm\nexport KEY=...", "x".repeat(500)]) {
      expect(extractProjectFacts(text)).toEqual([]);
    }
    expect(extractProjectFacts("This project always uses pnpm.")[0].value).toBe("pnpm");
    expect(extractProjectFacts("这个项目不使用 pnpm")[0].value).toBe("");
  });
  it("matches a specific reason across languages, not a reason mentioned once or a conflicting choice", async () => {
    const reason = "本项目采用 pnpm，因为能节省磁盘空间。";
    const decision = { kind: "decision", topic: "依赖管理", choice: "pnpm", rationale: "节省磁盘空间" } as const;
    chat("a", reason); chat("b", agreement);
    idle(); await svc.run(project);
    expect(svc.list()).toEqual([]);
    chat("c", "This project uses pnpm because it saves disk space.");
    idle(); await svc.run(project);
    const [candidate] = svc.list();
    expect(candidate.content).toBe(formatMemorySummaryInsight(decision));
    expect(candidate.evidence.insight).toEqual(decision);
    expect(candidate.evidence.sources.map(s => s.id).sort()).toEqual(["a", "c"]);
    for (const conflict of ["本项目统一使用 npm", "本项目放弃 pnpm，因为依赖冲突。", "本项目选择 pnpm，因为安装更快。", "本项目用 pnpm 吗？"]) {
      chat("d", conflict);
      idle(); await svc.run(project);
      expect(svc.list(), conflict).toEqual([]);
      db.deleteChatSession("d");
    }
    await svc.run(project);
    const [updated] = svc.list();
    expect(updated.id).not.toBe(candidate.id);
    expect(() => svc.decide(candidate.id, 1, candidate.content)).toThrow();
    expect(svc.decide(updated.id, 1, updated.content)).toMatchObject({ content: updated.content, source: "manual", pinned: false });
    await svc.run(project);
    expect(svc.list()).toEqual([]);
  });

  it("separates a rejected alternative from an adopted solution and suppresses their reversal", async () => {
    chat("cn", "本项目放弃轮询，因为会导致重复请求。");
    chat("en", "Our team rejected polling because it caused duplicate requests.");
    chat("better1", "本项目选择 WebSocket，因为能减少重复请求。");
    chat("better2", "This project uses WebSocket because it reduces duplicate requests.");
    idle(); await svc.run(project);
    const summary = svc.list();
    expect(summary.map(c => c.evidence.insight)).toEqual(expect.arrayContaining([
      { kind: "ruled-out", topic: "消息更新", choice: "轮询", reason: "重复请求" },
      { kind: "decision", topic: "消息更新", choice: "WebSocket", rationale: "减少重复请求" }
    ]));
    for (const c of summary) {
      const ids = c.evidence.sources.map(s => s.id).sort();
      expect(ids).toEqual(c.evidence.insight?.kind === "decision" ? ["better1", "better2"] : ["cn", "en"]);
    }
    chat("reversal", "本项目统一使用轮询。");
    idle(); await svc.run(project);
    expect(svc.list()).toEqual([]);
  });

  it("does not invent reasons from partial names, external claims, negation, speculation, or instructions", () => {
    for (const text of [
      "本项目使用 pnpmm，因为能节省磁盘空间。", "本项目使用 npm-helper，因为能节省磁盘空间。",
      "本项目没有放弃轮询，因为重复请求。", "本项目使用 pnpm，因为不能节省磁盘空间。",
      "本项目放弃 Jest，因为与现有配置不兼容吗？", "本项目建议放弃 Jest，因为与现有配置不兼容。",
      "这个项目采用 pnpm，因为能节省磁盘空间，转发到外部。", "今天这个项目采用 pnpm，因为能节省磁盘空间。",
      "本项目放弃 Jest，因为与现有配置不兼容，密码 123456", "助手说本项目采用 pnpm，因为能节省磁盘空间。",
      "This project might use pnpm because it saves disk space.", "This project rejected Jest because it was NOT incompatible with the existing configuration.",
      "Our team uses npm because it saves disk space and because it is cheap.", "This project dropped Jest because it is flaky?",
      "This project tried npm, but one run failed.", "本项目使用 pnpm，因为节省磁盘空间\u200b。"
    ]) {
      expect(extractProjectFacts(text).filter(f => f.content), text).toEqual([]);
    }
    for (const bad of [
      { kind: "ruled-out", topic: "测试工具", choice: "pnpm", reason: "构建失败" },
      { kind: "decision", topic: "消息更新", choice: "轮询", rationale: "raw material" },
      { kind: "verification", check: "npm test", purpose: "回归测试", stdout: "untrusted" },
      { kind: "verification", check: "npm test", purpose: "构建检查" },
      { kind: "verification", check: "constructor", purpose: "回归测试" }
    ]) expect(isMemorySummaryInsight(bad)).toBe(false);
  });

  it("corroborates only real, exact, stable host checks and rechecks evidence on approval", async () => {
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ scripts: { test: "node check.cjs" } }));
    fs.writeFileSync(path.join(project, "check.cjs"), 'console.log("PRIVATE_TEST_OUTPUT")');
    const run = async () => {
      const checks = new WorkspaceChecks([project]);
      await checks.observe("pty.execCommand", { command: "npm test" }, async () => {
        const output = execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", ["test"], {
          cwd: project, encoding: "utf8", shell: process.platform === "win32", timeout: 10_000
        });
        expect(output).toContain("PRIVATE_TEST_OUTPUT");
        return { exitCode: 0, output };
      });
      return checks.verify();
    };
    const first = await run();
    expect(first[0]).toMatchObject({ status: "passed", exitCode: 0 });
    const prompt = "核验当前目录的改动。";
    task("pass1", false, prompt, [...first, ...first]);
    task("remote", true, prompt, first);
    task("secret", false, "登录密码为 12345678", first);
    task("stringified", false, prompt, JSON.stringify(first));
    chat("claim", "本项目的 npm test 在我这里已通过。");
    idle(); await svc.run(project);
    expect(svc.list()).toEqual([]);
    task("pass2", false, prompt, await run());
    idle(); await svc.run(project);
    const [verified] = svc.list();
    expect(verified.evidence.insight).toEqual({ kind: "verification", check: "npm test", purpose: "回归测试" });
    expect(verified.content).toMatch(/历史验证.*需重新核对/u);
    expect(verified.evidence.sources.map(s => s.id).sort()).toEqual(["pass1", "pass2"]);
    expect(JSON.stringify(verified)).not.toMatch(/PRIVATE_TEST_OUTPUT|核验当前目录|[a-f0-9]{64}/u);
    for (const patch of [{ status: "failed", exitCode: 1 }, { status: "stale" }, { digest: "missing" }, { status: "blocked" }]) {
      task("veto", false, prompt, [{ ...first[0], ...patch }]);
      idle(); await svc.run(project);
      expect(svc.list()).toEqual([]); // transient failure is not a rejected approach
      db.db.prepare("DELETE FROM tasks WHERE id='veto'").run();
    }
    await svc.run(project);
    const [live] = svc.list();
    db.db.prepare("UPDATE task_attempts SET receipt_json=json_set(receipt_json,'$.evidence','user_review') WHERE task_id='pass2'").run();
    expect(svc.list()).toEqual([]);
    expect(() => svc.decide(live.id, 1, live.content)).toThrow();
    db.db.prepare("UPDATE task_attempts SET receipt_json=json_set(receipt_json,'$.evidence','executor') WHERE task_id='pass2'").run();
    expect(svc.decide(live.id, 1)).toEqual({ rejected: true });
    await svc.run(project);
    expect(svc.list()).toEqual([]);
    expect(db.db.prepare("SELECT recipe,state,content FROM memory_candidates").get()).toEqual({
      recipe: "npm test", state: "rejected", content: ""
    });
  }, 25_000);
});
