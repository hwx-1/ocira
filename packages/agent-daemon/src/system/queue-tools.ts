import { tool } from "ai";
import { z } from "zod";

/**
 * 主控派发工具：专家节点在执行中可把可并行的子工作派生为独立子任务，
 * 经共享队列（优先级 + 并发槽位）调度给指定专家执行，实现 agent 间派活协作。
 *
 * 死锁防护约定：父任务占着一个执行槽位，子任务需要空闲槽位才能开跑。
 * 因此工具只提供「派发 + 查询」，不提供阻塞等待；提示词要求专家派发后
 * 继续完成自身工作，用 task.query 轮询子任务进度，避免全员占槽互等。
 */
export interface QueueToolDeps {
  spawn: (params: {
    parentTaskId: string;
    workspaceRoot: string;
    prompt: string;
    expertId?: string;
    priority?: number;
  }) => { taskId: string; status: string; priority: number };
  query: (currentTaskId: string, targetTaskId?: string) => Record<string, unknown>;
}

export function createQueueTools(deps: QueueToolDeps, workspaceRoot: string, taskId: string) {
  return {
    "task.spawn": tool({
      description:
        "派发一个独立子任务到共享任务队列，由指定专家在空闲执行槽位自动认领执行（适合可并行的独立子工作，如让测试专家验证、安全专家审计）。" +
        "立即返回子任务 ID，不阻塞；用 task.query 查询进度。注意：子任务需要空闲槽位，不要派发后原地空转等待。",
      parameters: z.object({
        prompt: z.string().min(1).describe("子任务的完整执行指令（自包含，不依赖当前对话上下文）"),
        expertId: z.string().optional().describe("指定执行专家 ID（如 expert-test-verifier）；缺省由主控自动拆解分配"),
        priority: z.number().int().min(0).max(10).optional().describe("队列优先级，越大越先执行；默认继承父任务优先级 +1")
      }),
      execute: async ({ prompt, expertId, priority }) => {
        const res = deps.spawn({ parentTaskId: taskId, workspaceRoot, prompt, expertId, priority });
        return {
          ...res,
          hint: "子任务已入队，将在空闲槽位自动执行；请继续完成当前节点的其余工作，稍后用 task.query 查询结果"
        };
      }
    }),
    "task.query": tool({
      description:
        "查询任务状态与产出摘要。传 taskId 查指定任务（含状态、各节点产出节选）；不传则列出当前任务派生的全部子任务及状态。",
      parameters: z.object({
        taskId: z.string().optional().describe("要查询的任务 ID；缺省列出自己派发的子任务")
      }),
      execute: async ({ taskId: target }) => deps.query(taskId, target)
    })
  };
}