// Vite development fixture only. No daemon connection or local project access.
import React from "react";
import ReactDOM from "react-dom/client";
import { GroupChatView } from "../../src/components/GroupChatView";
import { useCollab } from "../../src/hooks/useCollab";
import { daemonRpc } from "../../src/lib/daemon-rpc";
import "../../src/styles/tailwind.css";
import "../../src/styles/codex.css";
import "../../src/styles/surface-system.css";

const rows = [];
let run = null;
let applied = false;
window.invocations = [];
daemonRpc.request = async (method, data) => {
  window.invocations.push({ method, data });
  switch (method) {
    case "run.list": return run ? [{ ...run }] : [];
    case "run.create":
      run = { id: "r", ...data, status: "active", taskCount: 0, createdAt: Date.now(), updatedAt: Date.now() };
      return run;
    case "run.taskList": return structuredClone({ run, tasks: rows });
    case "run.taskCreate": {
      const id = "ABCD"[rows.length];
      const contract = structuredClone(data.contract);
      if (contract.kind === "integration") {
        const checks = rows.filter(r => data.deps.includes(r.id)).flatMap(r => r.contract.checks);
        contract.checks = [...new Set([...checks, ...contract.checks])];
      }
      const row = { ...data, id, contract, status: "completed", attempts: 0, result: null,
        createdAt: Date.now(), updatedAt: Date.now() };
      if (id === "A") row.note = "负责人已确认";
      else {
        row.taskId = "t" + id;
        row.workerId = "w" + id;
        row.evidence = {
          baseRef: "00".repeat(20), commitSha: id.repeat(40), delivery: "task_branch",
          inputs: data.deps.map(p => ({ id: p, version: p.repeat(40) })),
          totalChecks: contract.checks.length, passedChecks: contract.checks.length
        };
      }
      rows.push(row);
      run.taskCount++;
      return structuredClone(row);
    }
    case "worker.show": {
      const id = data.workerId[1];
      return {
        worker: { id: data.workerId, taskId: "t" + id, state: "released", agentKind: "builtin",
          runId: "r", runTaskId: id, round: 1, queuedInstructions: 0, branchName: "test/" + id },
        audit: [], mailbox: [], instructions: []
      };
    }
    case "worker.read": return { items: [], nextCursor: 0 };
    case "worktree.diff": return {
      taskId: data.taskId, branch: "test/" + data.taskId, state: applied ? "applied" : "active", changedFiles: 2,
      diffStat: "src/export.cjs +1\ntests/export.cjs +1", diff: "diff --git a/src/export.cjs b/src/export.cjs\n+module.exports = v => v;"
    };
    case "worktree.apply":
      if (data.taskId !== "tD" || applied) throw Error("Invalid application");
      applied = true;
      rows[3].evidence.delivery = "applied";
      return { applied: true };
    default: throw Error("Unexpected RPC: " + method);
  }
};

function Screen() {
  const collab = useCollab(false);
  return <GroupChatView collab={collab} projects={[{ path: "/synthetic/export" }]} approvals={[]} approvalBusy={{}}
    onResolve={() => {}} onOpenTask={() => {}} creation={null} setCreation={() => {}} disabled={false} />;
}

ReactDOM.createRoot(document.getElementById("root")).render(<Screen />);
