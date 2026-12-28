import { expandExpertCapabilities } from "@myagent/protocol-sdk";
import {
  analyzeConstraints,
  NO_DELEGATION_RE,
  taskToolRestrictions,
  type TurnConstraints
} from "../intent/constraints.js";

export { taskToolRestrictions };
export const NO_DELEGATION = NO_DELEGATION_RE;

type Limits = { noWrite: boolean; noTerminal: boolean };
const restricted = new Set([
  ...expandExpertCapabilities(["read", "git", "browser"]).map(name => name.replaceAll(".", "_")),
  "history_readRound", "group_readSource", "collab_replyMail", "skill_host_read", "skill_host_readResource", "tools_select",
  "user_ask", "task_query", "agent_readHandoff", "agent_boardStatus", "agent_reportProgress",
  "agent_waitTasks", "agent_destroy", "agent_create", "agent_publishTask"
]);
const fileWrites = new Set(["fs_editFile", "fs_writeFile", "fs_writeAsset", "create_document"]);
const launches = new Set(["agent_create", "agent_publishTask", "task_spawn", "worker_message", "worker_ask", "collab_askBot"]);

/** Only narrow an already scoped catalog. Unclassified extensions are not read-only. */
export function allowsTool(name: string, limits: Limits, noDelegation = false) {
  if (!limits.noWrite && !limits.noTerminal && !noDelegation) return true;
  const key = name.replaceAll(".", "_");
  if (noDelegation && launches.has(key)) return false;
  return !limits.noWrite && (!limits.noTerminal || fileWrites.has(key)) || restricted.has(key);
}

/** One shared policy per workflow. A claim inherits live restrictions, but can only tighten its own. */
export class ToolPolicy {
  constructor(readonly limits: Limits, private noDelegation: boolean, private readonly parent?: ToolPolicy) {}

  static fromConstraints(constraints: Pick<TurnConstraints, "noWrite" | "noTerminal" | "noDelegation">, analysis = false) {
    const limits = analysis
      ? { noWrite: true, noTerminal: true }
      : { noWrite: constraints.noWrite, noTerminal: constraints.noTerminal };
    return new ToolPolicy(limits, analysis || constraints.noDelegation);
  }

  static forRequest(request: string, analysis = false) {
    return ToolPolicy.fromConstraints(analyzeConstraints(request), analysis);
  }

  permits(name: string): boolean {
    // A read-only coordinator may assign scoped work. Its claims may not spawn more workers.
    if (this.parent && (this.limits.noWrite || this.parent.limits.noWrite) && launches.has(name.replaceAll(".", "_"))) return false;
    return allowsTool(name, this.limits, this.noDelegation) && (!this.parent || this.parent.permits(name));
  }

  restrict(updates: string[]) {
    for (const text of updates) {
      const next = analyzeConstraints(text);
      this.limits.noWrite ||= next.noWrite;
      this.limits.noTerminal ||= next.noTerminal;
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

  forClaim() { return new ToolPolicy({ noWrite: false, noTerminal: false }, false, this); }
}
