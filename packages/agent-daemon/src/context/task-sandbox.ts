import { AsyncLocalStorage } from "node:async_hooks";
import type { SandboxMode } from "@myagent/protocol-sdk";

/**
 * 单任务权限档位只存在于本次执行上下文中；engineSettings.get() 在上下文内
 * 只收紧、不提升全局沙箱档位，离开任务执行范围立即失效。
 */
const store = new AsyncLocalStorage<SandboxMode>();

export const taskSandbox = {
  run<T>(mode: SandboxMode | undefined, work: () => T): T {
    return mode ? store.run(mode, work) : work();
  },
  current(): SandboxMode | undefined {
    return store.getStore();
  }
};
