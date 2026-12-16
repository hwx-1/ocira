import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { parseGitHubCheckTarget, type GitHubCheckSource, type GitHubCheckTarget } from "@myagent/protocol-sdk";
import { daemonDb as db, type BotAutomationRow } from "../db/sqlite.js";

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const identifier = z.number().int().positive().safe();
const checkSchema = z.object({
  id: identifier, head_sha: sha, status: z.literal("completed"), conclusion: z.literal("failure"),
  name: z.string().min(1).max(255).refine(name => !/[\x00-\x1f\x7f]/.test(name))
});
const eventSchema = z.object({
  action: z.literal("completed"),
  repository: z.object({ full_name: z.string() }),
  sender: z.object({ login: z.string() }).nullish(),
  check_run: checkSchema.extend({
    pull_requests: z.array(z.object({ number: identifier, head: z.object({ sha }) }))
  })
});

export function validGitHubSignature(secret: string, raw: Buffer, signature: string) {
  if (!/^sha256=[a-f0-9]{64}$/.test(signature)) return false;
  const expected = createHmac("sha256", secret).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"));
}

export function checkFromEvent(target: GitHubCheckTarget, payload: unknown): GitHubCheckSource | undefined {
  const result = eventSchema.safeParse(payload);
  if (!result.success) return;
  const { repository, pullNumber, ignoreActor } = parseGitHubCheckTarget(target);
  const { check_run: check, sender, repository: repo } = result.data;
  if (repo.full_name.toLowerCase() !== repository ||
    (ignoreActor && (!sender || sender.login.toLowerCase() === ignoreActor)) ||
    !check.pull_requests.some(pr => pr.number === pullNumber && pr.head.sha === check.head_sha)) return;
  return { repository, pullNumber, headSha: check.head_sha, checkId: check.id, checkName: check.name,
    pullUrl: `https://github.com/${repository}/pull/${pullNumber}` };
}

export function checkKey(source: GitHubCheckSource) {
  // A re-run, multiple failing checks or a different delivery ID must not start a repair loop.
  return createHash("sha256").update(JSON.stringify(["github-check", source.repository,
    source.pullNumber, source.headSha])).digest("hex");
}

async function getPublic(path: string, signal: AbortSignal) {
  const response = await fetch("https://api.github.com/repos/" + path, {
    method: "GET", redirect: "error", credentials: "omit", signal,
    headers: { Accept: "application/vnd.github+json", "User-Agent": "Ocira-PR-checks" }
  });
  if (!response.ok) throw new Error("GitHub 查询暂不可用");
  return response.json() as Promise<unknown>;
}

const repository = z.object({ full_name: z.string() });
const pullSchema = z.object({
  number: identifier, state: z.enum(["open", "closed"]), base: z.object({ repo: repository }),
  head: z.object({ sha, repo: repository })
});

/** Unauthenticated GitHub.com reads only. No URL or credential comes from an incoming event. */
export async function checkIsCurrent(source: GitHubCheckSource, includeCheck = true) {
  const { repository: repo, pullNumber } = parseGitHubCheckTarget(source);
  const head = sha.parse(source.headSha);
  const query = new URLSearchParams({ check_name: source.checkName, filter: "latest", per_page: "100" });
  const signal = AbortSignal.timeout(4500);
  try {
    const [pr, checks] = await Promise.all([
      getPublic(`${repo}/pulls/${pullNumber}`, signal),
      includeCheck ? getPublic(`${repo}/commits/${head}/check-runs?${query}`, signal) : undefined
    ]);
    const pull = pullSchema.safeParse(pr);
    if (!pull.success) throw new Error("GitHub PR 响应缺少必要字段");
    if (pull.data.state !== "open" || pull.data.number !== pullNumber || pull.data.head.sha !== head ||
      pull.data.head.repo.full_name.toLowerCase() !== repo || pull.data.base.repo.full_name.toLowerCase() !== repo) return false;
    if (!includeCheck) return true;
    const list = z.object({ check_runs: z.array(z.unknown()) }).safeParse(checks);
    if (!list.success) throw new Error("响应中没有可核对的检查列表");
    return list.data.check_runs.some(item => {
      const c = checkSchema.safeParse(item);
      return c.success && c.data.id === source.checkId && c.data.head_sha === head && c.data.name === source.checkName;
    });
  } catch {
    throw Object.assign(new Error("未能只读核对 GitHub PR，请稍后重试。"), { status: 503 });
  }
}

export function requireCheckPolicy(row: Pick<BotAutomationRow, "trigger_type" | "project_path" | "isolation" | "group_id" | "require_signature">) {
  if (row.trigger_type !== "webhook" || !row.project_path || row.isolation !== "worktree" ||
      row.group_id || !row.require_signature) throw new Error("GitHub 检查需要独立项目、隔离工作树和强制签名");
}

interface SourceRow { superseded: number; source: string; automation_id: string; run_id: string }
export function checkForRun(runId: string): GitHubCheckSource | undefined {
  const row = db.db.prepare("SELECT source FROM github_check_sources WHERE run_id=?").get(runId) as SourceRow | undefined;
  return row && JSON.parse(row.source);
}

export function checkForTask(taskId: string): GitHubCheckSource | undefined {
  const row = db.db.prepare("SELECT source FROM github_check_sources WHERE task_id=?").get(taskId) as SourceRow | undefined;
  return row && JSON.parse(row.source);
}

export function linkCheckTask(runId: string, taskId: string) {
  const changed = db.db.prepare("UPDATE github_check_sources SET task_id=? WHERE run_id=? AND task_id IS NULL")
    .run(taskId, runId);
  if (changed.changes !== 1) throw new Error("无法绑定 GitHub 检查来源");
}

/** Revalidate dispatch scope after any network await. Never grant extra permissions from the webhook. */
export async function validateCheckTask(taskId: string, includeCheck = false) {
  const row = db.db.prepare("SELECT * FROM github_check_sources WHERE task_id=?").get(taskId) as SourceRow | undefined;
  if (!row) return;
  const source: GitHubCheckSource = JSON.parse(row.source);
  const current = !row.superseded && await checkIsCurrent(source, includeCheck);
  // A concurrent validation may retire this receipt while an older API response is in flight.
  if (!current || !db.db.prepare(
    "SELECT 1 FROM github_check_sources WHERE run_id=? AND task_id=? AND superseded=0"
  ).get(row.run_id, taskId)) {
    // Only a confirmed mismatch retires a receipt. API failures remain retryable.
    db.db.prepare("UPDATE github_check_sources SET superseded=1 WHERE run_id=?").run(row.run_id);
    throw new Error("GitHub PR 或检查已变化，原任务不能继续交付。");
  }
  const task = db.getTask(taskId);
  const automation = db.getBotAutomation(row.automation_id);
  if (!task || !task.untrustedEvent || !task.requirePlanApproval || task.isolation !== "worktree" ||
    !automation?.enabled || !db.getBot(automation.bot_id)?.enabled || automation.bot_id !== task.botId ||
    task.workspacePath !== automation.project_path || (task.baseRef && task.baseRef !== source.headSha)) {
    throw new Error("GitHub 检查的负责人、范围或审批设置已变化。");
  }
  requireCheckPolicy(automation);
  const target = parseGitHubCheckTarget(JSON.parse(automation.webhook_filter).gitHubCheck);
  if (target.repository !== source.repository || target.pullNumber !== source.pullNumber) throw new Error("GitHub 检查目标已变化。");
  return source;
}
