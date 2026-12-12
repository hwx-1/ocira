export { Harness, ForkScope, type HarnessContext, type HarnessOptions, type OnOptions } from "./harness.js";
export {
  HarnessService,
  isHarnessServiceConstructor,
  normalizeInject,
  type HarnessPlugin,
  type HarnessPluginFunction,
  type HarnessPluginObject,
  type HarnessServiceConstructor,
  type InjectSpec,
  type NormalizedInject,
  type ScopeSnapshot,
  type ScopeStatus
} from "./service.js";
export {
  BUILTIN_CORE_PLUGIN_NAMES,
  bootCoreHarness,
  createBuiltinCorePlugins,
  type TaskDispatchPayload
} from "./builtin-plugins.js";
export { createCoreExtensionDeps, createCoreHarness, createShadowCoreKernel } from "./defaults.js";
export { PluginKernel, type PluginKernelOptions } from "./kernel.js";
export { registerCoreExtensions, unavailableExtension, type CoreExtensionDeps } from "./extensions.js";
export { taskExecutionKernelMode, type TaskExecutionKernelMode } from "./switch.js";
export * from "./types.js";
