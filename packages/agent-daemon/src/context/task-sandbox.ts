import { AsyncLocalStorage } from "node:async_hooks";
import { stricterSandboxMode, type SandboxMode } from "@myagent/protocol-sdk";

export interface SandboxScope {
  /** 任务级沙箱档位：同时收紧执行隔离与审批权限基准。 */
  readonly taskMode?: SandboxMode;
  /** 单次命令执行隔离（如只读并发终端）：仅收紧 OS 执行隔离，不降级任务级终端审批权限。 */
  readonly commandMode?: SandboxMode;
}

/**
 * 区分「任务级沙箱档位」与「单次命令只读收紧」两个正交轴：
 * - 两轴都严格单调收紧，离开 AsyncLocalStorage 作用域立即失效；
 * - engineSettings.get() 取两者最严格值，确保 OS 沙箱与文件写防护始终生效；
 * - engineSettings.getTaskAuthorization() 仅应用 taskMode，避免模型主动声明 readOnly 反而触发审批降级拒绝。
 */
const store = new AsyncLocalStorage<SandboxScope>();

function tighten(current: SandboxMode | undefined, next: SandboxMode | undefined): SandboxMode | undefined {
  if (!next) return current;
  return current ? stricterSandboxMode(current, next) : next;
}

export const taskSandbox = {
  run<T>(mode: SandboxMode | undefined, work: () => T): T {
    if (!mode) return work();
    const parent = store.getStore();
    return store.run({ taskMode: tighten(parent?.taskMode, mode), commandMode: parent?.commandMode }, work);
  },
  runConfined<T>(mode: SandboxMode | undefined, work: () => T): T {
    if (!mode) return work();
    const parent = store.getStore();
    return store.run({ taskMode: parent?.taskMode, commandMode: tighten(parent?.commandMode, mode) }, work);
  },
  runScope<T>(scope: SandboxScope | undefined, work: () => T): T {
    return scope ? store.run(scope, work) : work();
  },
  snapshot(): SandboxScope | undefined {
    return store.getStore();
  },
  current(): SandboxMode | undefined {
    const scope = store.getStore();
    return tighten(scope?.taskMode, scope?.commandMode);
  },
  taskMode(): SandboxMode | undefined {
    return store.getStore()?.taskMode;
  },
  commandMode(): SandboxMode | undefined {
    return store.getStore()?.commandMode;
  }
};
