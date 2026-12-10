import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { modelPool } from "../model-pool/gateway.js";
import { engineSettings } from "../system/settings.js";

/**
 * Git 集成（对齐 Orca 的 Git Integration）：
 * - 状态 / diff / 提交 / 推送（全部 execFileSync 参数数组，杜绝 shell 注入，绝不 force push）；
 * - 用模型池起草提交信息与 PR 描述；
 * - 通过 gh CLI 读取 PR 的检查结果与评审意见，供桌面端回灌给 Agent 修复。
 */

const GIT_TIMEOUT_MS = 30_000;
const MAX_DIFF_CHARS = 12_000;

function git(cwd: string, args: string[], timeoutMs = GIT_TIMEOUT_MS): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

/** 不 trim：porcelain 首行的前导空格是状态位的一部分，trim 会把路径切错 */
function gitRaw(cwd: string, args: string[], timeoutMs = GIT_TIMEOUT_MS): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"]
  });
}

function run(cmd: string, args: string[], cwd: string): string {
  return execFileSync(cmd, args, {
    cwd,
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

function requireRepo(cwd: string): string {
  if (!fs.existsSync(cwd)) throw new Error(`目录不存在: ${cwd}`);
  const root = git(cwd, ["rev-parse", "--show-toplevel"]);
  return root;
}

export interface GitFileChange {
  /** porcelain 两位状态码，如 " M"、"A "、"??" */
  status: string;
  path: string;
}

export interface GitStatusResult {
  repoRoot: string;
  branch: string;
  dirty: boolean;
  files: GitFileChange[];
  remoteUrl: string | null;
}

export function gitStatus(cwd: string): GitStatusResult {
  const repoRoot = requireRepo(cwd);
  const branch = git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const porcelain = gitRaw(repoRoot, ["status", "--porcelain"]).replace(/\n$/, "");
  const files = porcelain
    ? porcelain.split("\n").map((line) => ({ status: line.slice(0, 2), path: line.slice(3) }))
    : [];
  let remoteUrl: string | null = null;
  try {
    remoteUrl = git(repoRoot, ["remote", "get-url", "origin"]) || null;
  } catch {
    /* 无 origin 远端 */
  }
  return { repoRoot, branch, dirty: files.length > 0, files, remoteUrl };
}

/** 工作区相对 HEAD 的完整 diff（含已暂存与未暂存）；未跟踪文件只列名 */
export function gitDiffText(cwd: string, maxChars = MAX_DIFF_CHARS): string {
  const repoRoot = requireRepo(cwd);
  let diff = "";
  try {
    diff = git(repoRoot, ["diff", "HEAD"]);
  } catch {
    diff = "";
  }
  const untracked = git(repoRoot, ["ls-files", "--others", "--exclude-standard"]);
  if (untracked) diff += `\n\n# 未跟踪文件\n${untracked}`;
  return diff.slice(0, maxChars);
}

export interface GitCommitResult {
  committed: boolean;
  sha: string;
  branch: string;
  files: number;
}

export function gitCommit(cwd: string, message: string, options?: { all?: boolean }): GitCommitResult {
  const repoRoot = requireRepo(cwd);
  const text = message.trim();
  if (!text) throw new Error("提交信息不能为空");
  if (options?.all !== false) git(repoRoot, ["add", "-A"]);
  const staged = git(repoRoot, ["diff", "--cached", "--name-only"]);
  if (!staged) throw new Error("没有可提交的变更");
  const files = staged.split("\n").filter(Boolean).length;
  git(repoRoot, ["commit", "-m", text, "--no-verify"]);
  return { committed: true, sha: git(repoRoot, ["rev-parse", "--short", "HEAD"]), branch: git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]), files };
}

export interface GitPushResult {
  pushed: boolean;
  branch: string;
  output: string;
}

export function gitPush(cwd: string, options?: { remote?: string; branch?: string; setUpstream?: boolean }): GitPushResult {
  const repoRoot = requireRepo(cwd);
  const remote = options?.remote?.trim() || "origin";
  const branch = options?.branch?.trim() || git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const args = ["push", ...(options?.setUpstream === false ? [] : ["-u"]), remote, branch];
  const output = git(repoRoot, args, 120_000);
  return { pushed: true, branch, output: output.slice(0, 2000) };
}

/** 解析 PR 基线分支：优先显式传入，其次 origin/main、origin/master、main、master */
export function resolveBaseBranch(cwd: string, base?: string): string {
  const repoRoot = requireRepo(cwd);
  if (base?.trim()) return base.trim();
  for (const candidate of ["origin/main", "origin/master", "main", "master"]) {
    try {
      git(repoRoot, ["rev-parse", "--verify", candidate]);
      return candidate;
    } catch {
      /* 试下一个 */
    }
  }
  return "HEAD";
}

export interface PrDraftContext {
  base: string;
  diff: string;
  commits: string;
}

export function prDraftContext(cwd: string, base?: string): PrDraftContext {
  const repoRoot = requireRepo(cwd);
  const resolved = resolveBaseBranch(repoRoot, base);
  let diff = "";
  let commits = "";
  try {
    diff = git(repoRoot, ["diff", resolved]).slice(0, MAX_DIFF_CHARS);
  } catch {
    diff = "";
  }
  try {
    commits = git(repoRoot, ["log", "--oneline", `${resolved}..HEAD`]).slice(0, 4000);
  } catch {
    commits = "";
  }
  return { base: resolved, diff, commits };
}

// ---------- 模型池起草 ----------

async function generate(system: string, prompt: string, modelId?: string): Promise<{ text: string; endpointId: string }> {
  // 官方通道可能刚配置过：起草前先同步一次
  await modelPool.syncOfficialModels();
  // 路由必须给 tier 或指定模型，否则候选为空：优先便宜的 fast，其次 coding / reasoning
  const attempts = modelId?.trim()
    ? [{ preferredModelId: modelId.trim(), strict: true }]
    : [{ tier: "fast" as const }, { tier: "coding" as const }, { tier: "reasoning" as const }];
  let lastError: unknown;
  for (const attempt of attempts) {
    try {
      const res = await modelPool.generateWithFallback({
        traceId: `git-${randomUUID().slice(0, 8)}`,
        expertId: "git-integration",
        ...attempt,
        system,
        prompt,
        temperature: 0.2
      });
      return { text: res.text.trim(), endpointId: res.usedEndpoint };
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

function stripCodeFence(text: string): string {
  return text.replace(/^```[a-z]*\n?/i, "").replace(/\n?```$/, "").trim();
}

export async function draftCommitMessage(cwd: string, modelId?: string): Promise<{ message: string; model: string }> {
  const repoRoot = requireRepo(cwd);
  const diff = gitDiffText(repoRoot);
  if (!diff.trim()) throw new Error("工作区没有变更，无法生成提交信息");
  const { text, endpointId } = await generate(
    "你是严谨的提交信息撰写者。只输出提交信息本身，不要解释、不要代码块。",
    [
      "根据以下 git diff 写一条提交信息：",
      "- 第一行是 Conventional Commits 标题（<= 72 字符，如 feat: / fix: / refactor: / docs: / chore:）",
      "- 空一行后用 2~5 条要点概括改动动机与影响",
      "- 与用户相同的语言书写（中文或英文跟随 diff 中的注释语言）",
      "",
      diff
    ].join("\n"),
    modelId
  );
  return { message: stripCodeFence(text), model: endpointId };
}

export async function draftPullRequest(
  cwd: string,
  options?: { base?: string; modelId?: string }
): Promise<{ title: string; body: string; base: string; model: string }> {
  const repoRoot = requireRepo(cwd);
  const context = prDraftContext(repoRoot, options?.base);
  if (!context.diff.trim() && !context.commits.trim()) {
    throw new Error("当前分支相对基线没有改动，无法起草 PR");
  }
  const { text, endpointId } = await generate(
    "你是严谨的 PR 撰写者。只输出 JSON，不要解释、不要代码块。",
    [
      `基线分支：${context.base}`,
      "根据以下改动起草一个 Pull Request，输出严格 JSON：{\"title\": \"...\", \"body\": \"...\"}",
      "- title <= 72 字符，概括改动",
      "- body 用 Markdown：## 背景 / ## 改动内容 / ## 验证方式",
      "",
      "## 提交记录",
      context.commits || "（无）",
      "",
      "## Diff",
      context.diff || "（无）"
    ].join("\n"),
    options?.modelId
  );
  const cleaned = stripCodeFence(text);
  const match = /\{[\s\S]*\}/.exec(cleaned);
  if (!match) throw new Error("模型未返回可解析的 PR 草稿");
  const parsed = JSON.parse(match[0]) as { title?: string; body?: string };
  return {
    title: String(parsed.title ?? "").trim(),
    body: String(parsed.body ?? "").trim(),
    base: context.base,
    model: endpointId
  };
}

// ---------- gh CLI：PR 状态与创建 ----------

export function ghAvailable(): boolean {
  try {
    run("gh", ["--version"], process.cwd());
    return true;
  } catch {
    return false;
  }
}

export interface PrCheck {
  name: string;
  state: string;
  conclusion: string | null;
  url?: string;
  failed: boolean;
}

export interface PrComment {
  author: string;
  body: string;
  path?: string;
  line?: number;
  url?: string;
}

export interface PrStatusResult {
  /** gh CLI 是否可用 */
  available: boolean;
  /** 不可用或没有 PR 时的说明 */
  reason?: string;
  pr: { number: number; title: string; url: string; state: string; isDraft: boolean; head: string; base: string } | null;
  checks: PrCheck[];
  reviewComments: PrComment[];
  comments: PrComment[];
  failing: number;
}

function parseChecks(rollup: unknown): PrCheck[] {
  if (!Array.isArray(rollup)) return [];
  return rollup.map((entry) => {
    const item = entry as Record<string, unknown>;
    if (item.__typename === "StatusContext") {
      const state = String(item.state ?? "");
      return { name: String(item.context ?? "status"), state, conclusion: state, url: item.targetUrl ? String(item.targetUrl) : undefined, failed: ["FAILURE", "ERROR"].includes(state.toUpperCase()) };
    }
    const conclusion = item.conclusion ? String(item.conclusion) : null;
    return {
      name: String(item.name ?? "check"),
      state: String(item.status ?? ""),
      conclusion,
      url: item.detailsUrl ? String(item.detailsUrl) : undefined,
      failed: conclusion !== null && ["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED"].includes(conclusion.toUpperCase())
    };
  });
}

export function prStatus(cwd: string, prNumber?: number): PrStatusResult {
  const repoRoot = requireRepo(cwd);
  const empty: PrStatusResult = { available: false, pr: null, checks: [], reviewComments: [], comments: [], failing: 0 };
  if (!ghAvailable()) return { ...empty, reason: "未安装 gh CLI，无法读取 PR 状态（brew install gh 并 gh auth login）" };

  let raw: string;
  try {
    const args = ["pr", "view", ...(prNumber ? [String(prNumber)] : []), "--json", "number,title,url,state,isDraft,headRefName,baseRefName,statusCheckRollup,comments"];
    raw = run("gh", args, repoRoot);
  } catch {
    return { ...empty, available: true, reason: "当前分支没有关联的 PR（可先在上面起草并创建）" };
  }
  const data = JSON.parse(raw) as {
    number: number;
    title: string;
    url: string;
    state: string;
    isDraft: boolean;
    headRefName: string;
    baseRefName: string;
    statusCheckRollup?: unknown;
    comments?: Array<{ author?: { login?: string }; body?: string; url?: string }>;
  };
  const checks = parseChecks(data.statusCheckRollup);

  // 行级评审意见需要走 REST API
  let reviewComments: PrComment[] = [];
  try {
    const repo = JSON.parse(run("gh", ["repo", "view", "--json", "owner,name"], repoRoot)) as { owner: { login: string }; name: string };
    const api = run(
      "gh",
      ["api", `repos/${repo.owner.login}/${repo.name}/pulls/${data.number}/comments`, "--paginate"],
      repoRoot
    );
    const list = JSON.parse(api) as Array<{ path?: string; line?: number; body?: string; html_url?: string; user?: { login?: string } }>;
    reviewComments = list.map((item) => ({
      author: item.user?.login ?? "unknown",
      body: item.body ?? "",
      path: item.path,
      line: item.line ?? undefined,
      url: item.html_url
    }));
  } catch {
    /* 没有行级评审意见或权限不足 */
  }

  const comments: PrComment[] = (data.comments ?? []).map((item) => ({
    author: item.author?.login ?? "unknown",
    body: item.body ?? "",
    url: item.url
  }));

  return {
    available: true,
    pr: {
      number: data.number,
      title: data.title,
      url: data.url,
      state: data.state,
      isDraft: Boolean(data.isDraft),
      head: data.headRefName,
      base: data.baseRefName
    },
    checks,
    reviewComments,
    comments,
    failing: checks.filter((check) => check.failed).length
  };
}

export interface PrCreateResult {
  url: string;
  number: number;
  /** 是否已成功开启自动合并（设置页「Git → PR 自动合并」） */
  autoMerge?: boolean;
  /** 自动合并开启失败时的原因（PR 本身已创建成功） */
  autoMergeError?: string;
}

export function prCreate(cwd: string, input: { title: string; body: string; base?: string; draft?: boolean }): PrCreateResult {
  const repoRoot = requireRepo(cwd);
  if (!ghAvailable()) throw new Error("未安装 gh CLI，无法创建 PR");
  const title = input.title.trim();
  if (!title) throw new Error("PR 标题不能为空");
  const args = ["pr", "create", "--title", title, "--body", input.body || ""];
  if (input.base?.trim()) args.push("--base", input.base.trim());
  if (input.draft) args.push("--draft");
  const output = run("gh", args, repoRoot);
  const url = /https?:\/\/\S+/.exec(output)?.[0] ?? output;
  const number = Number(/\/pull\/(\d+)/.exec(url)?.[1] ?? 0);
  const result: PrCreateResult = { url, number };

  // 自动合并：仓库需开启 allow_auto_merge，否则 gh 会报错；失败不影响 PR 本身
  if (engineSettings.get().git.prAutoMerge && number > 0) {
    const strategy = engineSettings.get().git.mergeStrategy;
    const flag = strategy === "merge" ? "--merge" : strategy === "rebase" ? "--rebase" : "--squash";
    try {
      run("gh", ["pr", "merge", "--auto", flag, String(number)], repoRoot);
      result.autoMerge = true;
    } catch (err) {
      result.autoMerge = false;
      result.autoMergeError = String(err).slice(0, 300);
    }
  }
  return result;
}

/** 提交前确认不会带上无关文件：返回将被提交的路径列表 */
export function stagedPaths(cwd: string): string[] {
  const repoRoot = requireRepo(cwd);
  const out = git(repoRoot, ["diff", "--cached", "--name-only"]);
  return out ? out.split("\n").filter(Boolean) : [];
}

export function repoRootOfPath(cwd: string): string {
  return path.resolve(requireRepo(cwd));
}
