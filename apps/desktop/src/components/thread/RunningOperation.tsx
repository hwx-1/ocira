import React from "react";
import { LoaderCircle } from "lucide-react";
import { useI18n } from "../../lib/i18n";
import type { NodeState } from "../../lib/workspace-types";
import { classifyToolLabel, shortenTarget, type ToolStep } from "./activity-model";

export function RunningOperation({ node, tool, workspace, inspect }: {
  node: NodeState; tool: ToolStep; workspace: string; inspect: (id: string) => void;
}) {
  const en = useI18n().lang === "en";
  const info = classifyToolLabel(tool.label);
  return <div className="oc-running-operation">
    <LoaderCircle size={18} className="motion-safe:animate-spin" aria-hidden />
    <div className="min-w-0 flex-1">
      <button type="button" className="max-w-full truncate font-semibold hover:underline" onClick={() => inspect(node.nodeId)}>
        {en ? "Running · " : "正在"}{node.title}
      </button>
      <code>{info.category === "command" && info.target ? info.target : tool.label}</code>
      {workspace && info.category === "command" && <span className="block truncate text-xs text-fg-muted" title={workspace}>
        {en ? "Working directory" : "工作目录"} · {shortenTarget(workspace)}
      </span>}
    </div>
  </div>;
}
