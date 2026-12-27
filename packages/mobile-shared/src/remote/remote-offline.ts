import { sealOfflineCommandMobile } from "./e2ee";
import type { CloudApi } from "../network/cloud-api";

export interface OfflineTargetDevice {
  pairingId: string;
  hostId?: string;
  hostPublicKeyB64?: string;
}

/**
 * 移动端离线远控调度辅助层（解除桌面宿主在线依赖）：
 * - 当配对的桌面宿主离线时：
 *   1) 需要访问本机工作区/审批/工作树的操作 → 经宿主的长期公钥做非交互式 E2EE 封包（sealOfflineCommandMobile），
 *      写入云端持久化离线邮箱（/v1/remote/offline-commands），宿主开机联网后自动拉取、鉴权并执行；
 *   2) 不依赖本机文件系统的即时分析/问答/方案任务 → 支持直接触发云端回退执行（/v1/remote/cloud-tasks），
 *      或投递到跨多台开发机的分布式共享队列（/v1/queue/tasks）由其他在线开发机自动认领。
 */

export type OfflineRemoteAction =
  | {
      actionType: "task.start" | "task.enqueue";
      params: { prompt: string; workspace: string; isolation?: "local" | "worktree"; priority?: number };
    }
  | {
      actionType: "task.followUp";
      targetTaskId: string;
      params: { taskId: string; prompt: string };
    }
  | {
      actionType: "task.cancel";
      targetTaskId: string;
      params: { taskId: string };
    }
  | {
      actionType: "approval.resolve";
      targetTaskId?: string;
      params: { approvalId: string; approved: boolean; feedback?: string };
    }
  | {
      actionType: "worktree.apply" | "worktree.discard";
      targetTaskId: string;
      params: { taskId: string };
    };

function makeCommandId(): string {
  return `mcmd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 将远控操作入队到云端离线邮箱：
 * - 若设备为 v2 配对且具备 pinned hostPublicKeyB64，自动加密为离线 E2EE 密文信封（零知识）；
 * - 否则退回云端结构化载荷。
 */
export async function queueOfflineActionForHost(
  api: CloudApi,
  device: OfflineTargetDevice,
  action: OfflineRemoteAction,
  clientCommandId = makeCommandId()
) {
  if (!device.hostId) {
    throw new Error("该配对记录缺少宿主 ID，请重新配对后使用离线队列");
  }
  const targetTaskId = "targetTaskId" in action ? action.targetTaskId : undefined;
  if (device.hostPublicKeyB64) {
    const sealedEnvelope = sealOfflineCommandMobile(
      device.hostPublicKeyB64,
      device.pairingId,
      JSON.stringify({ method: action.actionType, params: action.params })
    );
    return api.enqueueOfflineCommand({
      hostId: device.hostId,
      pairingId: device.pairingId,
      clientCommandId,
      actionType: action.actionType,
      targetTaskId,
      sealedEnvelope
    });
  }
  return api.enqueueOfflineCommand({
    hostId: device.hostId,
    pairingId: device.pairingId,
    clientCommandId,
    actionType: action.actionType,
    targetTaskId,
    payload: action.params
  });
}

/**
 * 当目标桌面离线时，自动选择执行路径：
 * - `"cloud"`：直接在云端回退执行器运行（零宿主在线依赖，立即产出云端任务历史）；
 * - `"distributed"`：投递至跨宿主分布式队列，由账号下任一在线开发机带租约认领执行；
 * - `"offline-mailbox"`：E2EE 加密入队等待指定桌面宿主恢复在线自动执行。
 */
export async function dispatchWhenHostOffline(
  api: CloudApi,
  opts:
    | { strategy: "cloud"; prompt: string; title?: string; model?: string; taskId?: string }
    | { strategy: "distributed"; prompt: string; workspaceHint?: string; requiredCapabilities?: string[]; priority?: number }
    | {
        strategy: "offline-mailbox";
        device: OfflineTargetDevice;
        action: OfflineRemoteAction;
      }
) {
  if (opts.strategy === "cloud") {
    return api.runCloudFallbackTask({
      prompt: opts.prompt,
      title: opts.title,
      model: opts.model,
      taskId: opts.taskId,
      mode: "fallback"
    });
  }
  if (opts.strategy === "distributed") {
    return api.enqueueDistributedTask({
      prompt: opts.prompt,
      workspaceHint: opts.workspaceHint,
      requiredCapabilities: opts.requiredCapabilities,
      priority: opts.priority ?? 0,
      claimMode: "auto"
    });
  }
  return queueOfflineActionForHost(api, opts.device, opts.action);
}
