import { taskToolRestrictions, ToolPolicy } from "./tool-policy.js";
import { isComputerRequest } from "./computer-guidance.js";
import { browserToolOrder } from "./browser-guidance.js";
import { browserRequest } from "../intent/browser.js";
import { needsWorkspaceDiff } from "../intent/verification.js";
import { hasExplicitWorkspaceFileTarget, WORKSPACE_WRITE_VERB } from "./delivery-contract.js";
import {
  analyzeConstraints,
  EXPLICIT_DELEGATION_RE,
  sanitizeUserTurn
} from "../intent/index.js";
import { BROWSER_TOOL_NAMES, COMPUTER_TOOL_NAMES } from "@myagent/protocol-sdk";
import { tool, type CoreTool } from "ai";
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import { estimateContextTokens } from "../context/compaction.js";
import { isMemoryToolRequest, MEMORY_TOOL_NAMES } from "../memory/tools.js";

export { taskToolRestrictions };
export const SELECT_TOOL_PROFILE = "tools_select";
type ToolCatalog = Record<string, CoreTool>;

const profiles = [
  { id: "edit", prefixes: ["fs_editFile", "fs_writeFile", "fs_writeAsset"] },
  { id: "terminal", prefixes: ["pty_", "job_"] },
  { id: "computer", prefixes: ["computer_"] },
  { id: "browser", prefixes: ["browser_"] },
  { id: "memory", prefixes: ["memory_"] },
  { id: "agents", prefixes: ["agent_", "task_spawn", "task_query", "worker_"] }
] as const;
type Profile = (typeof profiles)[number]["id"];
const matchGroup = (name: string): Profile | undefined => profiles.find((p) =>
  p.prefixes.some((prefix) => prefix.endsWith("_") ? name.startsWith(prefix) : name === prefix)
)?.id;

const WRITE = WORKSPACE_WRITE_VERB;
const CODE_EDIT_VERB = /(?:修改|修复|修好|实现|改写|重构|改造|写入|新增|编辑|落实|开发|落地|打通|删除|移除|替换|\b(?:implement|refactor|modify|edit|write|patch|fix|add|delete|replace)\b)/iu;
const RUN = /(?:运行|执行|跑一下|构建|编译|类型检查|安装依赖|(?:同步|更新|提交|推送|拉取|合并|切换|检出).{0,12}(?:分支|仓库|远端|main|master|代码)|\b(?:run|execute|build|compile|typecheck|pnpm|npm|yarn|pytest|curl|cargo|git\s+(?:fetch|pull|push|checkout|switch|merge|commit|rebase|status|log))\b)/iu;
const MULTI_FILE = /(?:多(?:个)?文件|跨(?:项目|目录|仓库|文件)|(?:同时|一起|批量|对比).{0,16}(?:读|文件)|multi[- ]?file|across (?:files|projects)|read (?:both|multiple)|\.[a-z0-9]{1,8}\b.{1,80}\.[a-z0-9]{1,8}\b)/iu;
const PURE_INFO_LEAD = /^(?:请(?:问|帮我)?\s*)?(?:解释|说明|分析一下|查看|查找|找出|列出|概括|总结|翻译|怎么|为什么|如何|什么是|请问|介绍|看看|帮我看看|what\b|why\b|how\b|explain\b|show\b|list\b|find\b|summari[sz]e\b|describe\b|translate\b)/iu;
const DELEGATE = /(?:多智能体|子智能体|并发|并行|派发|分工|子\s*(?:agent|任务)|多\s*agent|智能体团队|(?<![\w./-])(?:agent|agents|delegate|swarm|parallel)(?![\w./-]))/iu;

/** Core built-in workbench tools have known bounded schemas and must never be
 * starved out by the conservative cap that protects against huge MCP definitions. */
const CORE_WORKBENCH_TOOLS = new Set([
  "create_document", "fs_searchCode", "fs_listDir", "fs_editFile", "fs_writeFile", "git_diff",
  "pty_execCommand", "job_status", "job_output", "user_ask"
]);
const CORE_WORKBENCH_BUDGET = 3_600;
const DEFERRED_AUTO_BUDGET = 1_600;
const DEFERRED_SINGLE_TOOL_CAP = 1_200;
const MAX_ORDINARY_TOOLS = 8;

function exactMention(text: string, name: string): boolean {
  const pattern = Array.from(name, char => char === "_" || char === "." ? "[._]"
    : "^$*+?()[]{}|\\".includes(char) ? "\\" + char : char).join("");
  return new RegExp(`(?:^|[^a-z0-9_])${pattern}(?=$|[^a-z0-9_])`, "iu").test(text);
}

const coordination = ["agent_create", "agent_publishTask", "agent_waitTasks"];
const essentials = ["fs_readFile", "history_readRound", "workflow_readHandoff", "attachment_read", "group_readSource", "skill_host_read"];
const compactGroups = {
  read: ["fs_searchCode", "fs_listDir", "fs_listRoots", "fs_readFiles"],
  edit: ["fs_editFile", "fs_writeFile", "fs_writeAsset"],
  terminal: ["pty_execCommand", "job_status", "job_output"],
  browser: BROWSER_TOOL_NAMES.map(name => name.replace(".", "_")),
  agents: coordination,
  git: ["git_status", "git_diff", "git_collab"],
  computer: COMPUTER_TOOL_NAMES.map(name => name.replace(".", "_")),
  memory: [...MEMORY_TOOL_NAMES],
  document: ["create_document"],
  ask: ["user_ask"]
};
type CompactGroup = keyof typeof compactGroups;

/**
 * Codex-aligned `direct` + `deferred` compact tool profile:
 * - Always exposes the bounded discovery core (`fs_readFile`, `fs_searchCode`, `fs_listDir`, `user_ask`).
 * - For actionable workspace turns (non-diagnosis, non-pure-question, non-document-only),
 *   exposes the full standard workbench (`fs_editFile`, `fs_writeFile`, `pty_execCommand`) directly
 *   without brittle verb guessing, while keeping specialized/external tool families
 *   (MCP, browser, computer, git, swarm agents) deferred behind `tools_select`.
 * - Reads sanitized user text only (pasted code/quotes never trigger unintended tool loading).
 */
function compactProfile(options: ToolProfileOptions) {
  const { signal } = options;
  const indexed = new Map(Object.entries(options.catalog).filter(([name]) => name !== SELECT_TOOL_PROFILE));
  const policy = options.policy ?? ToolPolicy.forRequest(options.userRequest);
  let delegated = false;
  const permitted = (name: string) => indexed.has(name) && policy.permits(name);
  let active: string[] = [];
  let ordinary: string[] = [];
  let lookup = false;
  // Once every child has delivered, keep handoff readers and wait available
  // but release the two launch schemas. An explicit selection can reload them.
  let joined = false;
  let waited = false;
  const wait = indexed.get("agent_waitTasks");
  if (wait?.execute) {
    const execute = wait.execute;
    indexed.set("agent_waitTasks", { ...wait, execute: async (args, options) => {
      const result = await execute(args, options);
      waited = true;
      if (!args.taskIds?.length && result?.completed === true && !result.timedOut
        && Array.isArray(result.tasks) && result.tasks.length > 0
        && result.tasks.every((task: { status?: string }) => task?.status === "completed")) {
        joined = true;
        active = active.filter(name => !coordination.includes(name));
      }
      return result;
    } });
  }
  const update = (user: string, directive = "", edit = false, verify = false) => {
    const cleanUser = sanitizeUserTurn(user).text;
    const cleanDirective = sanitizeUserTurn(directive).text;
    const text = [cleanUser, cleanDirective].filter(Boolean).join("\n");
    const constraints = analyzeConstraints(user);
    const explicit: string[] = [];
    for (const name of indexed.keys()) {
      if (!cleanUser || explicit.length === 2) break;
      if (name.length <= 128 && permitted(name) && exactMention(cleanUser, name)) explicit.push(name);
    }
    if (permitted("agent_create") && (EXPLICIT_DELEGATION_RE.test(text) || explicit.some(name => coordination.includes(name)))) {
      delegated = true;
      joined = false;
    }
    // Delegation requests describe the children's tasks, not tools their parent needs.
    // Under a tight tool count, keep the operations needed for this step
    // ahead of inferred helpers. A status query cannot replace a file write.
    const workbench: string[] = [];
    const initial: string[] = [];
    lookup = false;
    if (!delegated) {
      if (isComputerRequest(text)) active = compactGroups.computer.filter(permitted);
      const web = constraints.browser.intent !== "none" ? constraints.browser : browserRequest(cleanDirective);
      if (web.intent !== "none" && (web.intent !== "auto" || web.lookup) && !explicit.some(name => name.startsWith("browser_"))) {
        initial.push(...browserToolOrder(web.intent).map(name => name.replace(".", "_")));
        // Keep file and command profiles selectable, but don't promote them merely
        // because a question contains a URL or a version number.
        lookup = web.lookup && !edit && !verify && !explicit.length && !isComputerRequest(text)
          && !permitted("create_document") && !hasExplicitWorkspaceFileTarget(cleanUser)
          && initial.some(permitted);
      }
      // The host already scoped this tool to a document request for this round.
      if (permitted("create_document")) workbench.push("create_document");
      const diagnosis = constraints.diagnosisOnly;
      const documentOnly = permitted("create_document") && !edit && !hasExplicitWorkspaceFileTarget(text) && !CODE_EDIT_VERB.test(text);
      const explicitWrite = edit || hasExplicitWorkspaceFileTarget(text) || (!documentOnly && WRITE.test(text));
      const pureQuestion = !explicitWrite && (constraints.questionOnly || PURE_INFO_LEAD.test(cleanUser));
      const editing = !diagnosis && !pureQuestion && !documentOnly && (explicitWrite || (!verify && cleanUser.length > 0));
      const needsTerminal = !diagnosis && (edit || verify || RUN.test(text) || editing);
      // Always expose structured workspace discovery ahead of terminal so the agent
      // inspects files via fs_listDir / fs_searchCode instead of shelling out ls/grep/find.
      if (!lookup) {
        if (needsWorkspaceDiff(text)) workbench.push("git_diff");
        // A read-only verifier must be able to inspect the actual change
        // without discovering a deferred group first.
        if (verify && !permitted("pty_execCommand")) workbench.push("git_diff", "fs_readFiles");
        workbench.push("fs_searchCode", "fs_listDir");
        if (needsTerminal) workbench.push("pty_execCommand");
        if (editing) workbench.push("fs_editFile", "fs_writeFile");
        if (verify && needsTerminal) initial.push("job_status", "job_output");
        if (MULTI_FILE.test(text)) initial.push("fs_readFiles");
        initial.push("user_ask");
      }
      if (isMemoryToolRequest(text)) initial.push(...compactGroups.memory);
      if (/(?:git\s+status|工作区状态|仓库状态)/iu.test(text)) initial.push("git_status");
      if (/(?:变更差异|改动内容)/iu.test(text)) initial.push("git_diff");
    }
    // Separate known bounded workbench tools from deferred/external schemas so
    // core discovery & edit tools are never starved out while oversized MCP/plugin
    // schemas still stay deferred until explicit selection & gateway admission.
    ordinary = [];
    let coreRemaining = CORE_WORKBENCH_BUDGET;
    let deferredRemaining = DEFERRED_AUTO_BUDGET;
    for (const name of new Set([...explicit, ...workbench, ...initial])) {
      if (!permitted(name) || essentials.includes(name) || (delegated && coordination.includes(name))) continue;
      const entry = indexed.get(name)!;
      const isCore = CORE_WORKBENCH_TOOLS.has(name);
      try {
        const parameters = zodToJsonSchema(entry.parameters as never, { target: "openAi" });
        const cost = estimateContextTokens({ name, description: entry.description, parameters });
        if (isCore) {
          if (cost > coreRemaining) continue;
          coreRemaining -= cost;
        } else {
          if (cost > DEFERRED_SINGLE_TOOL_CAP || cost > deferredRemaining) continue;
          deferredRemaining -= cost;
        }
      } catch {
        continue;
      }
      ordinary.push(name);
      if (ordinary.length === MAX_ORDINARY_TOOLS) break;
    }
    // 验证节点若允许终端且预算已满，仍强制保底保留 pty_execCommand（否则验证节点必然无法运行检查）
    if (verify && !delegated && permitted("pty_execCommand") && !ordinary.includes("pty_execCommand")) {
      ordinary.unshift("pty_execCommand");
    }
  };
  update(options.userRequest, options.nodeInstruction, options.edit, options.verify);
  const groups = () => (Object.keys(compactGroups) as CompactGroup[]).filter(id => compactGroups[id].some(permitted));
  const selector = () => {
    const parameters = z.object({
      profile: z.enum(["none", ...groups()]).optional(),
      name: z.string().trim().min(1).max(128).optional(),
      query: z.string().trim().min(1).max(96).optional()
    }).strict().refine(v => Object.values(v).filter(x => x !== undefined).length === 1);
    return tool({
      description: "仅切换下步工具，不执行。三选一：profile 组（none 清除）、name 精确名、query 关键词检索。仍须审批。"
        + (groups().includes("browser") ? "需要查证实时信息、阅读网页或预览本地站点时选 browser。" : "")
        + (groups().includes("computer") ? "电脑操作选 computer，可加载全部获准的应用、截屏和键鼠工具。" : ""),
      parameters,
      execute: async (args) => {
        signal?.throwIfAborted();
        const parsed = parameters.safeParse(args);
        const missing = { error: "工具不存在或当前任务不可用。" };
        if (!parsed.success) return missing;
        const { name, profile, query } = parsed.data;
        let next: string[];
        if (profile === "none") next = [];
        else if (profile) next = compactGroups[profile].filter(permitted);
        else if (name) next = [name.replace(/[.:]/g, "_")].filter(permitted);
        else {
          const key = query!.toLowerCase().replace(/[.:]/g, "_");
          const matches = [...indexed.keys()].filter(permitted);
          const exact = matches.find(id => id.toLowerCase() === key);
          next = exact ? [exact] : matches.filter(id => id.toLowerCase().includes(key)
            || indexed.get(id)?.description?.slice(0, 256).toLowerCase().includes(key)).slice(0, 5);
          if (next.length > 1) return { matches: next, message: "请用 name 选择一个工具。" };
        }
        if (!next.length && profile !== "none") return missing;
        if (next.some(id => coordination.includes(id)) && permitted("agent_create")) {
          delegated = true;
          joined = false;
        }
        active = next;
        return { loaded: [...next], ...(profile ? { activeProfile: profile } : {}) };
      }
    });
  };
  return {
    snapshot: (): ToolCatalog => {
      // Before the first wait there is no returned handoff to page through.
      // Defer its schema so publishing a batch cannot crowd out the join.
      // A caller with an existing handoff may still select the reader by name.
      const childHandoff = indexed.has("agent_readHandoff") && (!indexed.has("agent_create") || waited);
      const pinned = [...essentials, ...(childHandoff ? ["agent_readHandoff"] : []), ...(joined ? ["agent_waitTasks"] : delegated ? coordination : [])];
      const ordered = lookup ? [...ordinary, ...pinned, ...active] : [...pinned, ...ordinary, ...active];
      const names = new Set(ordered.filter(permitted));
      const tools = Object.fromEntries([...names].map(name => [name, indexed.get(name)!]));
      if ([...indexed.keys()].some(name => permitted(name) && !pinned.includes(name))) tools[SELECT_TOOL_PROFILE] = selector();
      return tools;
    },
    steer: (updates: string[]) => {
      signal?.throwIfAborted();
      // A session already applied its live policy. A standalone profile owns its own.
      if (!options.policy) policy.restrict(updates);
      for (const text of updates) update(text);
    },
    promote: (group: CompactGroup): string[] => {
      signal?.throwIfAborted();
      const next = compactGroups[group].filter(permitted);
      if (next.length) active = [...new Set([...active, ...next])];
      return next;
    },
    canDelegate: () => delegated && permitted("agent_create")
  };
}

interface ToolProfileOptions {
  catalog: ToolCatalog;
  userRequest: string;
  nodeInstruction: string;
  edit?: boolean;
  verify?: boolean;
  compact?: boolean;
  policy?: ToolPolicy;
  signal?: AbortSignal;
}

/**
 * A context profile is not permission. It can only advertise existing tools
 * from the caller's already authorized catalog. Tool objects and their host
 * approval/sandbox checks are never modified or invoked by the selector.
 */
export function createOrdinaryToolProfile(options: ToolProfileOptions): {
  snapshot: () => ToolCatalog;
  steer: (updates: string[]) => void;
  promote: (group: CompactGroup) => string[];
  canDelegate: () => boolean;
} {
  if (options.compact) return compactProfile(options);
  const { catalog, userRequest, nodeInstruction, signal } = options;
  const authorized = new Map<Profile, Array<[string, CoreTool]>>();
  const base: ToolCatalog = {};
  for (const [name, entry] of Object.entries(catalog)) {
    const id = matchGroup(name);
    if (!id) base[name] = entry;
    else authorized.set(id, [...(authorized.get(id) ?? []), [name, entry]]);
  }
  const requested = new Set<Profile>();
  const prohibited = new Set<Profile>();
  const applyRestrictions = (user: string) => {
    const { noWrite, noTerminal } = taskToolRestrictions(user);
    const web = browserRequest(user);
    if (web.blocked) prohibited.add("browser");
    const browser = authorized.get("browser");
    if (browser && (web.background || web.noSearch)) {
      authorized.set("browser", browser.filter(([name]) =>
        !(web.background && name === "browser_open" || web.noSearch && name === "browser_search")));
    }
    if (noWrite) prohibited.add("edit");
    if (noTerminal) { prohibited.add("terminal"); prohibited.add("computer"); }
  };
  applyRestrictions(userRequest);
  function activateImplied(user: string, directive: string, edit = false, verify = false) {
    const cleanUser = sanitizeUserTurn(user).text;
    const cleanDirective = sanitizeUserTurn(directive).text;
    const instruction = [cleanUser, cleanDirective].filter(Boolean).join("\n");
    // Planning can specify tools but cannot override an explicit user read-only
    // constraint. Actual authority is enforced inside the original host tools.
    const { diagnosisOnly: diagnosis, browser: web } = analyzeConstraints(user);
    if (authorized.has("edit") && !diagnosis && (edit || WRITE.test(instruction))) requested.add("edit");
    if (authorized.has("terminal") && !diagnosis && (edit || verify || RUN.test(instruction))) requested.add("terminal");
    if (authorized.has("computer") && isComputerRequest(instruction)) requested.add("computer");
    const browser = web.intent === "none" ? browserRequest(cleanDirective) : web;
    if (authorized.has("browser") && browser.intent !== "none" && (browser.intent !== "auto" || browser.lookup) &&
        !compactGroups.browser.some(name => exactMention(cleanUser, name))) requested.add("browser");
    if (authorized.has("agents") && DELEGATE.test(instruction)) requested.add("agents");
  }
  activateImplied(userRequest, nodeInstruction, options.edit, options.verify);
  // A literal tool request should not pay for sibling tools of its family.
  // Capture exact names but never inspect arbitrary chat history or tool output.
  const sanitizedRequest = sanitizeUserTurn(userRequest).text;
  const literal = new Set(Object.keys(catalog).filter(name =>
    matchGroup(name)
    && exactMention(sanitizedRequest, name)
  ));
  const optionalIds = profiles.map(p => p.id).filter(id => authorized.has(id) && !prohibited.has(id));
  const selected = new Set<Profile>();
  const snapshot = (): ToolCatalog => ({
    ...base,
    ...Object.fromEntries([...authorized].filter(([id]) => !prohibited.has(id)).flatMap(([id, entries]) =>
      requested.has(id) || selected.has(id) ? entries : entries.filter(([name]) => literal.has(name))
    )),
    ...(selector ? { [SELECT_TOOL_PROFILE]: selector } : {})
  });
  const selector = optionalIds.length === 0 ? undefined : tool({
    description: "按需调整下一步的工具组，不执行操作。每次只选一个：" + optionalIds.map(id =>
      ({ edit: "edit=文件编辑", terminal: "terminal=命令与后台任务", browser: "browser=网页", memory: "memory=长期记忆", computer: "computer=电脑操控", agents: "agents=任务协作" })[id]
    ).join("，") + "；不再需要时传 none。",
    parameters: z.object({ profile: z.enum(["none", ...optionalIds]) }).strict(),
    execute: async ({ profile }) => {
      signal?.throwIfAborted();
      // One additional family at a time, while keeping declared task needs and
      // already started Agent cooperation available through final settlement.
      if (profile !== "none" && (!optionalIds.includes(profile) || prohibited.has(profile))) return { error: "当前任务没有公开此工具组。" };
      const keepAgents = selected.has("agents");
      selected.clear();
      if (keepAgents) selected.add("agents");
      if (profile !== "none") selected.add(profile);
      return { activeProfile: profile, message: "下一步将提供相应工具；操作仍须遵循原审批。" };
    }
  });
  return {
    snapshot,
    steer: (updates) => {
      signal?.throwIfAborted();
      for (const update of updates) {
        applyRestrictions(update);
        activateImplied(update, "");
        const cleanUpdate = sanitizeUserTurn(update).text;
        for (const name of Object.keys(catalog)) if (matchGroup(name) && exactMention(cleanUpdate, name)) literal.add(name);
      }
    },
    promote: (group) => {
      signal?.throwIfAborted();
      const id = (profiles.find(p => p.id === group))?.id;
      if (!id || prohibited.has(id) || !authorized.has(id)) return [];
      selected.add(id);
      return (authorized.get(id) ?? []).map(([name]) => name);
    },
    canDelegate: () => (authorized.get("agents") ?? []).some(([name]) => name === "agent_create")
      && (requested.has("agents") || selected.has("agents") || literal.has("agent_create"))
  };
}
