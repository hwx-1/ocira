import { RemotePolicy } from "../../system/remote-policy.js";
import { daemonDb } from "../../db/sqlite.js";
import { decisionGateView } from "../../system/group-collab-tools.js";
import type { DaemonRuntime } from "../runtime/daemon-runtime.js";
import type { RpcRoutes } from "./context.js";

export class GroupGateRpc {
  constructor(private readonly services: Pick<DaemonRuntime, "board" | "dispatch" | "events">) {}

  readonly routes: RpcRoutes = {
    "group.gate.list": ({ params, remote, reply }) => {
      const groupId = String(params.groupId || "");
      if (!daemonDb.getGroup(groupId)) throw new Error("群聊不存在");
      const policy = remote ? new RemotePolicy() : undefined;
      const gates = daemonDb.listDecisionGates(groupId)
        .filter(row => !policy || policy.groups.gate(groupId, row)).map(decisionGateView);
      reply({ groupId, gates });
    },
    "group.gate.resolve": ({ params, reply }) => {
      const gateId = String(params.gateId || "");
      const existing = daemonDb.getDecisionGate(gateId);
      if (!existing) throw new Error("决策门不存在");
      if (existing.status !== "pending") throw new Error("该决策门已处理，请勿重复操作");
      const status = params.status === "rejected" ? "rejected" : params.status === "cancelled" ? "cancelled" : "resolved";
      const selectedOption = typeof params.selectedOption === "string" && params.selectedOption.trim()
        ? params.selectedOption.trim().slice(0, 64)
        : null;
      const note = typeof params.note === "string" && params.note.trim()
        ? params.note.trim().slice(0, 2000)
        : null;
      const resolved = daemonDb.resolveDecisionGate({
        id: gateId,
        status,
        selectedOption,
        note,
        resolvedBy: "user"
      });
      if (!resolved) throw new Error("决策门状态已变化，请刷新后重试");
      const view = decisionGateView(resolved);
      this.services.events.emit({ type: "group.gate.updated", groupId: view.groupId, gate: view });

      if (view.boardTaskId) {
        const boardDecision = status === "resolved" ? "approved" : "revising";
        const updatedBoard = daemonDb.reviewGroupBoardTask(
          view.boardTaskId,
          boardDecision,
          [selectedOption ? `选项 ${selectedOption}` : null, note].filter(Boolean).join(" · ") || undefined
        );
        if (updatedBoard) this.services.board.emitBoardUpdated(updatedBoard);
      }

      const chosenObj = selectedOption ? view.options.find((opt) => opt.key === selectedOption) : undefined;
      const decisionSummary = status === "resolved"
        ? `群主已拍板${chosenObj ? `【${chosenObj.key}. ${chosenObj.label}】` : selectedOption ? `【${selectedOption}】` : ""}${note ? `：${note}` : ""}`
        : status === "rejected"
          ? `群主已驳回决策门${note ? `：${note}` : ""}`
          : "群主已取消决策门";
      const receiptMsg = daemonDb.appendGroupMessage({
        groupId: view.groupId,
        sender: "system",
        botId: view.botId,
        kind: "gate",
        content: decisionSummary,
        taskId: view.taskId,
        meta: {
          gateId: view.id,
          gateQuestion: view.question,
          gateOptions: view.options,
          gateStatus: view.status,
          selectedOption: view.selectedOption,
          gateNote: view.note,
          boardTaskId: view.boardTaskId ?? undefined
        }
      });
      this.services.events.emit({ type: "group.message", groupId: view.groupId, message: receiptMsg });

      let wokenTaskId: string | null = null;
      if (status !== "cancelled" && view.botId) {
        const targetBot = daemonDb.getBot(view.botId);
        if (targetBot && targetBot.enabled) {
          const wakePrompt = [
            `【决策门已决断（${view.id}）】`,
            `原问题：${view.question}`,
            `结果：${decisionSummary}`,
            "",
            status === "resolved"
              ? "请严格按照群主选定方案继续完成剩余改动与验证。"
              : "请根据群主的驳回说明调整方案或修订代码。"
          ].join("\n");
          const wake = this.services.dispatch.wakeGroupBot(view.groupId, targetBot, wakePrompt, {
            actor: "user",
            preferredTaskId: view.taskId ?? undefined
          });
          wokenTaskId = wake.taskId ?? null;
        }
      }
      reply({ gate: view, wokenTaskId });
    }
  };
}
