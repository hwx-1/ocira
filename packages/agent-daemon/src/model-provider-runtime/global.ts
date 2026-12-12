import { ProviderChild } from "./runtime.js";
import { ProviderRegistry } from "./registry.js";

/** 进程级 Provider 注册表；尚未启用任何 Provider 时不创建子进程。 */
export const providerRegistry = new ProviderRegistry((config) => new ProviderChild(config));
