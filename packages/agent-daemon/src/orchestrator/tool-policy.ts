import { expandExpertCapabilities } from "@myagent/protocol-sdk";
import {
  analyzeConstraints,
  NO_DELEGATION_RE,
  taskToolRestrictions,
  type TurnConstraints
} from "../intent/constraints.js";

export { taskToolRestrictions };
export const NO_DELEGATION = NO_DELEGATION_RE;

type Limits = { noWrite: boolean; noTerminal: boolean; noTools?: boolean; noBrowser?: boolean; noOpen?: boolean; noSearch?: boolean };
const restricted = new Set([
  ...expandExpertCapabilities(["read", "git", "browser"]).map(name => name.replaceAll(".", "_")),
  "history_readRound", "group_readSource", "collab_replyMail", "skill_host_read", "skill_host_readResource", "tools_select",
  "user_ask", "task_query", "agent_readHandoff", "workflow_readHandoff", "attachment_read", "agent_boardStatus", "agent_reportProgress",
  "agent_waitTasks", "agent_destroy", "agent_create", "agent_publishTask"
]);
const fileWrites = new Set(["fs_editFile", "fs_writeFile", "fs_writeAsset", "create_document"]);
const launches = new Set(["agent_create", "agent_publishTask", "task_spawn", "worker_message", "worker_ask", "collab_askBot"]);

/** Only narrow an already scoped catalog. Unclassified extensions are not read-only. */
export function allowsTool(name: string, limits: Limits, noDelegation = false) {
  if (limits.noTools) return false;
  const key = name.replaceAll(".", "_");
  if (limits.noBrowser && key.startsWith("browser_") || limits.noOpen && key === "browser_open" ||
      limits.noSearch && key === "browser_search") return false;
  if (!limits.noWrite && !limits.noTerminal && !noDelegation) return true;
  if (noDelegation && launches.has(key)) return false;
  return !limits.noWrite && (!limits.noTerminal || fileWrites.has(key)) || restricted.has(key);
}

/** One shared policy per workflow. A claim inherits live restrictions, but can only tighten its own. */
export class ToolPolicy {
  constructor(readonly limits: Limits, private noDelegation: boolean, private readonly parent?: ToolPolicy,
    private readonly delegated = false) {}

  static fromConstraints(constraints: Pick<TurnConstraints, "noWrite" | "noTerminal" | "noDelegation" | "browser" | "noTools">, analysis = false) {
    const limits = {
      ...(constraints.noTools && { noTools: true }),
      noWrite: analysis || constraints.noWrite, noTerminal: analysis || constraints.noTerminal,
      noBrowser: constraints.browser.blocked, noOpen: constraints.browser.background, noSearch: constraints.browser.noSearch
    };
    return new ToolPolicy(limits, analysis || constraints.noDelegation);
  }

  static forRequest(request: string, analysis = false) {
    return ToolPolicy.fromConstraints(analyzeConstraints(request), analysis);
  }

  permits(name: string): boolean {
    // A read-only coordinator may assign scoped work. Its claims may not spawn more workers.
    if (this.delegated && (this.limits.noWrite || this.parent?.limits.noWrite) && launches.has(name.replaceAll(".", "_"))) return false;
    return allowsTool(name, this.limits, this.noDelegation) && (!this.parent || this.parent.permits(name));
  }

  restrict(updates: string[]) {
    for (const text of updates) {
      const next = analyzeConstraints(text);
      if (next.noTools) this.limits.noTools = true;
      this.limits.noWrite ||= next.noWrite;
      this.limits.noTerminal ||= next.noTerminal;
      if (next.browser.blocked) this.limits.noBrowser = true;
      if (next.browser.background) this.limits.noOpen = true;
      if (next.browser.noSearch) this.limits.noSearch = true;
      this.noDelegation ||= next.noDelegation;
    }
  }

  /** A local CLI controls its own shell. Never relax the sandbox within a node or claim. */
  cliWriteGate(sandboxWritable: () => boolean) {
    let writable = sandboxWritable();
    return () => {
      writable &&= this.permits("pty_execCommand") && sandboxWritable();
      return writable;
    };
  }

  forClaim() { return new ToolPolicy({ noWrite: false, noTerminal: false }, false, this, true); }

  /** Editing a workflow step can narrow its tools without altering parallel siblings. */
  forStep() { return new ToolPolicy({ ...this.limits }, this.noDelegation, this); }
}
