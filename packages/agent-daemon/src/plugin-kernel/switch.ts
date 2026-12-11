/**
 * 任务执行链内核开关：
 * - 默认 `v2`：任务经插件内核的 DAG 默认扩展分发（内核不可用时显式失败，不静默降级）。
 * - `legacy`：紧急回退到旧的直接调用链，无需数据迁移，也不双写业务数据。
 * 开关在进程启动时读取；修改 `MYAGENT_TASK_KERNEL` 后需重启 Daemon 生效。
 */
export type TaskExecutionKernelMode = "v2" | "legacy";

export function taskExecutionKernelMode(env: NodeJS.ProcessEnv = process.env): TaskExecutionKernelMode {
  return env.MYAGENT_TASK_KERNEL?.trim().toLowerCase() === "legacy" ? "legacy" : "v2";
}
