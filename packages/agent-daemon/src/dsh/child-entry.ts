import { pathToFileURL } from "node:url";
import { createPluginMain } from "../plugin-runtime/child-entry.js";

/**
 * DSH/Cordis 受支持子集的子进程适配器。
 * 不构造真实 Cordis 根，也不把 Daemon 服务对象传入第三方；所有能力都是显式代理或本地受控 Map。
 */
interface ToolRegistration {
  name: string;
  description?: string;
  inputSchema?: unknown;
  execute: (args: unknown) => unknown | Promise<unknown>;
}

const tools = new Map<string, ToolRegistration>();
const listeners = new Map<string, Set<(payload: unknown) => unknown>>();
const cleanups = new Set<() => unknown>();
const config = new Map<string, unknown>();
let applyResult: unknown;

function unsupported(api: string): never {
  throw new Error(`INCOMPATIBLE: 当前 DSH 代理未实现 ${api}；不会返回空实现`);
}

function contextFor(): Record<string, unknown> {
  const ctx: Record<string, unknown> = {
    tools: {
      register(tool: ToolRegistration) {
        if (!tool || typeof tool.name !== "string" || typeof tool.execute !== "function") {
          throw new Error("tools.register 需要 name 和 execute");
        }
        if (tools.has(tool.name)) throw new Error(`工具已注册: ${tool.name}`);
        tools.set(tool.name, tool);
        return () => tools.delete(tool.name);
      },
      list() {
        return [...tools.values()].map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
      }
    },
    skills: {
      register() { unsupported("ctx.skills.register（请使用 SKILL.md 包扫描）"); },
      list() { unsupported("ctx.skills.list"); }
    },
    llm: {
      listModels() { unsupported("ctx.llm.listModels（请注册独立 Provider）"); },
      stream() { unsupported("ctx.llm.stream（尚未接入模型代理）"); }
    },
    models: {
      list() { unsupported("ctx.models.list（请注册独立 Provider）"); }
    },
    config: {
      get(key: string) { return config.get(key); },
      set(key: string, value: unknown) { config.set(key, value); }
    },
    logger: {
      info(message: unknown) { process.stderr.write(`[dsh:info] ${String(message).slice(0, 1000)}\n`); },
      warn(message: unknown) { process.stderr.write(`[dsh:warn] ${String(message).slice(0, 1000)}\n`); },
      error(message: unknown) { process.stderr.write(`[dsh:error] ${String(message).slice(0, 1000)}\n`); }
    },
    on(event: string, listener: (payload: unknown) => unknown) {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
      return () => set.delete(listener);
    },
    emit(event: string, payload: unknown) {
      for (const listener of listeners.get(event) ?? []) void listener(payload);
    },
    effect(fn: () => unknown) {
      if (typeof fn !== "function") throw new Error("effect 需要清理函数");
      cleanups.add(fn);
      return () => cleanups.delete(fn);
    }
  };
  ctx.ctx = ctx;
  return ctx;
}

async function cleanup(): Promise<void> {
  for (const fn of [...cleanups]) await fn();
  cleanups.clear();
  listeners.clear();
  tools.clear();
}

createPluginMain(async ({ method, params }) => {
  if (method === "dsh.apply") {
    const entry = String((params as { entry?: unknown })?.entry ?? "");
    if (!entry) throw new Error("dsh.apply 缺少 entry");
    const module = await import(pathToFileURL(entry).href);
    const apply = module.apply ?? module.default?.apply ?? module.default;
    if (typeof apply !== "function") throw new Error("DSH 入口必须导出 apply(ctx)");
    const ctx = contextFor();
    applyResult = await apply(ctx);
    return { applied: true, tools: [...tools.keys()] };
  }
  if (method === "dsh.tool.list") {
    return [...tools.values()].map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  }
  if (method === "dsh.tool.call") {
    const { name, args } = params as { name: string; args: unknown };
    const tool = tools.get(name);
    if (!tool) throw new Error(`DSH 工具未注册: ${name}`);
    return { result: await tool.execute(args) };
  }
  if (method === "dsh.event.emit") {
    const { event, payload } = params as { event: string; payload: unknown };
    const before = listeners.get(event)?.size ?? 0;
    for (const listener of listeners.get(event) ?? []) await listener(payload);
    return { listeners: before };
  }
  if (method === "dsh.status") {
    return { cleanups: cleanups.size, listeners: [...listeners.values()].reduce((sum, set) => sum + set.size, 0), tools: tools.size };
  }
  if (method === "dsh.cleanup") {
    await cleanup();
    return { cleaned: true };
  }
  throw new Error(`UNKNOWN_METHOD: ${method}`);
}, { onShutdown: cleanup });

void applyResult;
