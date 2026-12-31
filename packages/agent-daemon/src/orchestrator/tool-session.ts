import type { CoreTool } from "ai";
import { isWorkspaceWriteTool } from "../sandbox/workspace-write-path.js";
import { createOrdinaryToolProfile } from "./tool-profile.js";
import type { ToolPolicy } from "./tool-policy.js";

type Tools = Record<string, CoreTool>;
type Selection = Pick<Parameters<typeof createOrdinaryToolProfile>[0],
  "userRequest" | "nodeInstruction" | "edit" | "verify">;

interface ToolSessionOptions {
  policy: ToolPolicy;
  catalog: Tools;
  selection?: Selection;
  discover?(): Tools;
  signal?: AbortSignal;
  sandboxWritable?(): boolean;
  writeScope?: "workspace" | "scoped" | "disabled";
  /** A local runner may own all tools when the host has no catalog. */
  nativeTools?: boolean;
}

/** One session owns the authorized catalog, the tools advertised this step and
 * the separate CLI permission. Discovery can add tools, never replace a host tool. */
export function createToolSession(options: ToolSessionOptions) {
  const { policy, catalog, selection, signal } = options;
  const profile = selection && createOrdinaryToolProfile({ ...selection, catalog, signal, policy, compact: true });
  const available = (name: string) => Object.hasOwn(catalog, name) && policy.permits(name);
  const hasWriter = (tools: Tools) => Object.keys(tools).some(name =>
    (isWorkspaceWriteTool(name) || name === "pty_execCommand") && available(name));
  const sandboxWritable = options.sandboxWritable ?? (() => false);
  const canWriteWorkspace = Boolean(options.writeScope && options.writeScope !== "disabled" && sandboxWritable()
    && !policy.limits.noWrite && (options.nativeTools || hasWriter(catalog)));
  const cliGate = policy.cliWriteGate(sandboxWritable);
  const getStepTools = (): Tools => {
    signal?.throwIfAborted();
    const selected = profile?.snapshot() ?? catalog;
    const entries = Object.entries(selected).filter(([name]) => policy.permits(name));
    if (options.discover && policy.permits("bot_mcp_connect")) {
      for (const [name, entry] of Object.entries(options.discover())) {
        if (Object.hasOwn(catalog, name) || Object.hasOwn(selected, name)) throw new Error(`模型工具名冲突: ${name}`);
        if (policy.permits(name)) entries.push([name, entry]);
      }
    }
    return Object.fromEntries(entries);
  };
  return {
    compact: Boolean(profile), canWriteWorkspace, available, getStepTools,
    /** A host-directed check uses only existing authorized tools. Discovery
     * and the model's last compact selection are irrelevant to this subset. */
    getHostTools(): Tools {
      signal?.throwIfAborted();
      return Object.fromEntries(Object.entries(catalog).filter(([name]) => available(name)));
    },
    promoteGroup: (group: Parameters<NonNullable<typeof profile>["promote"]>[0]) => {
      signal?.throwIfAborted();
      return profile?.promote(group) ?? [];
    },
    cliWritable: (tools: Tools = catalog) => canWriteWorkspace && options.writeScope === "workspace" &&
      cliGate() && (options.nativeTools === true || hasWriter(tools)),
    onSteering(updates: string[]) {
      signal?.throwIfAborted();
      policy.restrict(updates);
      profile?.steer(updates);
    }
  };
}
