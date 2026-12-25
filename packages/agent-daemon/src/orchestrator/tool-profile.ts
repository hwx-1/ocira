import { tool, type CoreTool } from "ai";
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import { estimateContextTokens } from "../context/compaction.js";

export const SELECT_TOOL_PROFILE = "tools_select";
type ToolCatalog = Record<string, CoreTool>;

const profiles = [
  { id: "edit", prefixes: ["fs_editFile", "fs_writeFile", "fs_writeAsset"] },
  { id: "terminal", prefixes: ["pty_", "job_"] },
  { id: "browser", prefixes: ["browser_"] },
  { id: "agents", prefixes: ["agent_", "task_spawn", "task_query", "worker_"] }
] as const;
type Profile = (typeof profiles)[number]["id"];
const matchGroup = (name: string): Profile | undefined => profiles.find((p) =>
  p.prefixes.some((prefix) => prefix.endsWith("_") ? name.startsWith(prefix) : name === prefix)
)?.id;

const READ_ONLY = /(?:只读(?=$|[\s，,。；;！!]|(?:审查|排查|检查|模式))|(?:只|仅)(?:做|进行|给|输出)?(?:分析|定位|审查|评审|解释|建议|方案)(?=$|[\s，,。；;！!])|\b(?:read[- ]only|(?:review|analy[sz]e|explain)[ -]only)\b)/iu;
const NO_WRITE = /(?:(?:(?:不要|不需要|禁止|无需|先不|暂不|(?<!分)别|不得)(?:分别)?|部分别)(?:修改|改动|更改|写入|编辑|动手)(?:任何(?:文件|代码)|文件|代码)?(?=$|[\s，,。；;！!])|\b(?:do not|don't|without|never)\s+(?:modify|edit|write|change)\s*(?:any files|files|code)?(?=$|[.!;,\n]))/iu;
const NO_TERMINAL = /(?:(?:(?:不要|不需要|禁止|无需|先不|暂不|(?<!分)别|不得)(?:分别)?|部分别)(?:运行|执行|使用终端|调用命令)(?:任何(?:命令|脚本)|命令|终端命令)?(?=$|[\s，,。；;！!])|\b(?:do not|don't|without|never)\s+(?:run|execute|use (?:the )?(?:terminal|shell))\s*(?:any commands|commands)?(?=$|[.!;,\n]))/iu;
const WRITE = /(?:修改|修复|实现|改写|重构|改造|写入|新增|编辑|落实|开发|落地|\b(?:implement|refactor|modify|edit|write|patch|fix|add|create)\b)/iu;
const RUN = /(?:运行|执行|跑一下|构建|编译|类型检查|安装依赖|(?:同步|更新|提交|推送|拉取|合并|切换|检出).{0,12}(?:分支|仓库|远端|main|master|代码)|\b(?:run|execute|build|compile|typecheck|pnpm|npm|yarn|pytest|curl|cargo|git\s+(?:fetch|pull|push|checkout|switch|merge|commit|rebase|status|log))\b)/iu;
const MULTI_FILE = /(?:多(?:个)?文件|跨(?:项目|目录|仓库|文件)|(?:同时|一起|批量|对比).{0,16}(?:读|文件)|multi[- ]?file|across (?:files|projects)|read (?:both|multiple)|\.[a-z0-9]{1,8}\b.{1,80}\.[a-z0-9]{1,8}\b)/iu;
const BROWSE = /(?:网页|网址|浏览器|联网|上网|线上文档|官方网站|(?<![\w./-])(?:browse|website|web search|browser)(?![\w./-])|https?:\/\/)/iu;
const DIAGNOSIS = /^(?:请(?:先|你)?\s*)?(?:定位|排查).{0,60}(?:方案|建议|复现步骤)(?:\s|[。！!]|$)/u;
const DELEGATE = /(?:多智能体|子智能体|并发|并行|派发|分工|子\s*(?:agent|任务)|多\s*agent|智能体团队|(?<![\w./-])(?:agent|agents|delegate|swarm|parallel)(?![\w./-]))/iu;

const PHASED_EDIT_OR_RUN = /(?:随后|然后|之后|接着|最后|再).{0,24}(?:修改|修复|实现|重构|改写|落实|改动|运行|执行|验证|测试|typecheck|vitest|pytest|build)/iu;

/** Derive negative limits only from the real user turn, never a worker brief.
 * A shell is not a read-only escape hatch when writes are prohibited. */
export function taskToolRestrictions(request: string) {
  const globalReadOnly = READ_ONLY.test(request) && !PHASED_EDIT_OR_RUN.test(request);
  const noWrite = globalReadOnly || NO_WRITE.test(request);
  return { noWrite, noTerminal: noWrite || NO_TERMINAL.test(request) };
}

function exactMention(text: string, name: string): boolean {
  const pattern = Array.from(name, char => char === "_" || char === "." ? "[._]"
    : "^$*+?()[]{}|\\".includes(char) ? "\\" + char : char).join("");
  return new RegExp(`(?:^|[^a-z0-9_])${pattern}(?=$|[^a-z0-9_])`, "iu").test(text);
}

// A task about an Agent module, AGENTS.md, or a concurrency bug isn't a
// delegation request. Opening the agents group later is always possible.
const EXPLICIT_TEAM = /(?:并行分工|并行派发|派发子任务|多智能体协作|(?:派发|交给|分配给|启动|创建|调用|使用|安排|让|请|用).{0,18}(?:子智能体|子\s*agent|智能体团队)|(?:子智能体|子\s*agent).{0,12}(?:分工|并行|协作)|\b(?:delegate|spawn subagents?|parallel agents?)\b)/iu;
const coordination = ["agent_create", "agent_publishTask", "agent_waitTasks"];
const essentials = ["fs_readFile", "history_readRound", "agent_readHandoff", "group_readSource", "skill_host_read"];
const compactGroups = {
  read: ["fs_searchCode", "fs_listDir", "fs_listRoots", "fs_readFiles"],
  edit: ["fs_editFile", "fs_writeFile", "fs_writeAsset"],
  terminal: ["pty_execCommand", "job_status", "job_output"],
  browser: ["browser_fetch", "browser_open"],
  agents: coordination,
  git: ["git_status", "git_diff"],
  computer: ["computer_screenshot", "computer_click"],
  document: ["create_document"],
  ask: ["user_ask"]
};
type CompactGroup = keyof typeof compactGroups;
const restrictedToolsAllowed = new Set([...essentials, ...coordination, ...compactGroups.read, ...compactGroups.git,
  ...compactGroups.browser, "agent_boardStatus", "agent_reportProgress", "agent_destroy",
  "skill_host_readResource", "user_ask", "task_query"]);

/** The selector can swap one bounded set of already scoped tools, not invoke
 * them. Keep source readers and settlement available across changes. */
function compactProfile(options: ToolProfileOptions) {
  const { signal } = options;
  const indexed = new Map(Object.entries(options.catalog).filter(([name]) => name !== SELECT_TOOL_PROFILE));
  let noWrite = false, noTerminal = false, delegated = false;
  const permitted = (name: string) => indexed.has(name)
    && (!noWrite || restrictedToolsAllowed.has(name))
    && (!noTerminal || restrictedToolsAllowed.has(name) || compactGroups.edit.includes(name) || name === "create_document");
  let active: string[] = [];
  let ordinary: string[] = [];
  // Once every child has delivered, keep handoff readers and wait available
  // but release the two launch schemas. An explicit selection can reload them.
  let joined = false;
  const wait = indexed.get("agent_waitTasks");
  if (wait?.execute) {
    const execute = wait.execute;
    indexed.set("agent_waitTasks", { ...wait, execute: async (args, options) => {
      const result = await execute(args, options);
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
    const limits = taskToolRestrictions(user);
    noWrite ||= limits.noWrite;
    noTerminal ||= limits.noTerminal;
    const text = user + "\n" + directive;
    const explicit: string[] = [];
    for (const name of indexed.keys()) {
      if (!user || explicit.length === 2) break;
      if (name.length <= 128 && permitted(name) && exactMention(user, name)) explicit.push(name);
    }
    if (permitted("agent_create") && (EXPLICIT_TEAM.test(text) || explicit.some(name => coordination.includes(name)))) {
      delegated = true;
      joined = false;
    }
    // Delegation requests describe the children's tasks, not tools their parent needs.
    const initial: string[] = [...explicit];
    if (!delegated) {
      // The host already scoped this tool to a document request for this round.
      if (permitted("create_document")) initial.push("create_document");
      const diagnosis = DIAGNOSIS.test(user.trim());
      const editing = !diagnosis && (edit || WRITE.test(text) || /改成|改为|更改|创建文件/u.test(text));
      const needsTerminal = !diagnosis && (edit || verify || RUN.test(text));
      // 验证与编辑核心工具排在前面，避免被 user_ask 或 5 个工具上限挤掉
      if (verify && needsTerminal) initial.push("pty_execCommand", "job_status", "job_output");
      if (editing) initial.push("fs_editFile", "fs_writeFile");
      if (!verify && needsTerminal) initial.push("pty_execCommand");
      if (MULTI_FILE.test(text)) initial.push("fs_readFiles");
      initial.push("user_ask");
      if (BROWSE.test(text)) initial.push(/打开|open\b/iu.test(text) ? "browser_open" : "browser_fetch");
      if (/(?:git\s+status|工作区状态|仓库状态)/iu.test(text)) initial.push("git_status");
      if (/(?:git\s+diff|变更差异|改动内容)/iu.test(text)) initial.push("git_diff");
      if (/列出|目录|结构|list\b/iu.test(text)) initial.push("fs_listDir");
      if (/定位|排查|搜索|查找|找出|审查|search|find\b/iu.test(text)) initial.push("fs_searchCode");
    }
    // Limit *predicted* definitions, not permissions. Only inspect schema
    // costs for these few candidates, never serialize a whole MCP catalog.
    // An exact selection can still load a large tool on a capable route;
    // the gateway enforces the actual model's full input budget each step.
    ordinary = [];
    let remaining = 1_600;
    for (const name of new Set(initial)) {
      if (!permitted(name) || essentials.includes(name) || (delegated && coordination.includes(name))) continue;
      const entry = indexed.get(name)!;
      try {
        const parameters = zodToJsonSchema(entry.parameters as never, { target: "openAi" });
        const cost = estimateContextTokens({ name, description: entry.description, parameters });
        if (cost > remaining) continue;
        remaining -= cost;
      } catch {
        continue;
      }
      ordinary.push(name);
      if (ordinary.length === 5) break;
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
      description: "仅切换下步工具，不执行。三选一：profile 组（none 清除）、name 精确名、query 关键词检索。仍须审批。",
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
      const pinned = [...essentials, ...(joined ? ["agent_waitTasks"] : delegated ? coordination : [])];
      const names = new Set([...pinned, ...ordinary, ...active].filter(permitted));
      const tools = Object.fromEntries([...names].map(name => [name, indexed.get(name)!]));
      if ([...indexed.keys()].some(name => permitted(name) && !pinned.includes(name))) tools[SELECT_TOOL_PROFILE] = selector();
      return tools;
    },
    steer: (updates: string[]) => {
      signal?.throwIfAborted();
      for (const text of updates) update(text);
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
  signal?: AbortSignal;
}

/**
 * A context profile is not permission. It can only advertise existing tools
 * from the caller's already authorized catalog. Tool objects and their host
 * approval/sandbox checks are never modified or invoked by the selector.
 */
export function createOrdinaryToolProfile(options: ToolProfileOptions): { snapshot: () => ToolCatalog; steer: (updates: string[]) => void; canDelegate: () => boolean } {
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
    if (noWrite) prohibited.add("edit");
    if (noTerminal) prohibited.add("terminal");
  };
  applyRestrictions(userRequest);
  function activateImplied(user: string, directive: string, edit = false, verify = false) {
    const instruction = `${user}\n${directive}`;
    // Planning can specify tools but cannot override an explicit user read-only
    // constraint. Actual authority is enforced inside the original host tools.
    const diagnosis = DIAGNOSIS.test(user.trim());
    if (authorized.has("edit") && !diagnosis && (edit || WRITE.test(instruction))) requested.add("edit");
    if (authorized.has("terminal") && !diagnosis && (edit || verify || RUN.test(instruction))) requested.add("terminal");
    if (authorized.has("browser") && BROWSE.test(instruction)) requested.add("browser");
    if (authorized.has("agents") && DELEGATE.test(instruction)) requested.add("agents");
  }
  activateImplied(userRequest, nodeInstruction, options.edit, options.verify);
  // A literal tool request should not pay for sibling tools of its family.
  // Capture exact names but never inspect arbitrary chat history or tool output.
  const literal = new Set(Object.keys(catalog).filter(name =>
    matchGroup(name)
    && exactMention(userRequest, name)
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
      ({ edit: "edit=文件编辑", terminal: "terminal=命令与后台任务", browser: "browser=网页", agents: "agents=任务协作" })[id]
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
        for (const name of Object.keys(catalog)) if (matchGroup(name) && exactMention(update, name)) literal.add(name);
      }
    },
    canDelegate: () => (authorized.get("agents") ?? []).some(([name]) => name === "agent_create")
      && (requested.has("agents") || selected.has("agents") || literal.has("agent_create"))
  };
}
