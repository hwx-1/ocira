import { pathToFileURL } from "node:url";
import { createPluginMain } from "../plugin-runtime/child-entry.js";
import { Harness, HarnessService, type ForkScope, type HarnessContext, type HarnessPlugin } from "../plugin-kernel/harness.js";
import { isHarnessServiceConstructor, type InjectSpec } from "../plugin-kernel/service.js";

/**
 * DSH / Cordis 独立子进程 Harness 适配器。
 * 在子进程内构建独立的 Harness 响应式上下文树（支持 plugin / inject / provide / effect /
 * on / once / emit / parallel / serial / bail / waterfall / Service 类），
 * 仅开放受控服务代理，绝不暴露 Daemon 内部服务或凭据。
 */
interface ToolRegistration {
  name: string;
  description?: string;
  inputSchema?: unknown;
  execute: (args: unknown) => unknown | Promise<unknown>;
}

interface SkillRegistration {
  name: string;
  description: string;
  content: string;
  tags?: string[];
}

const tools = new Map<string, ToolRegistration>();
const skills = new Map<string, SkillRegistration>();
const config = new Map<string, unknown>();

let harness: Harness | undefined;
let mountedScope: ForkScope | undefined;
let userEffectCount = 0;
let userListenerCount = 0;

function unsupported(api: string): never {
  throw new Error(`INCOMPATIBLE: 当前 DSH 代理未实现 ${api}；不会返回空实现`);
}

function createHarnessContainer(
  callHost: (method: string, params?: unknown) => Promise<unknown>,
  allowModelProxy: boolean
): Harness {
  const h = new Harness({
    logger: {
      info(message) { process.stderr.write(`[dsh:info] ${String(message).slice(0, 1000)}\n`); },
      warn(message) { process.stderr.write(`[dsh:warn] ${String(message).slice(0, 1000)}\n`); },
      error(message) { process.stderr.write(`[dsh:error] ${String(message).slice(0, 1000)}\n`); }
    }
  });

  // 为每个子作用域按需绑定 tools / skills / config / logger / llm / models 受控服务
  h.provide("tools", {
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
  });

  h.provide("skills", {
    register(skill: SkillRegistration) {
      if (!skill || typeof skill.name !== "string" || typeof skill.content !== "string") {
        throw new Error("skills.register 需要 name 和 content");
      }
      if (skills.has(skill.name)) throw new Error(`Skill 已注册: ${skill.name}`);
      skills.set(skill.name, {
        name: skill.name,
        description: typeof skill.description === "string" ? skill.description : "",
        content: skill.content,
        ...(Array.isArray(skill.tags) ? { tags: skill.tags.map(String) } : {})
      });
      return () => skills.delete(skill.name);
    },
    list() {
      return [...skills.values()];
    }
  });

  h.provide("config", {
    get(key: string) { return config.get(key); },
    set(key: string, value: unknown) { config.set(key, value); }
  });

  h.provide("logger", {
    info(message: unknown) { process.stderr.write(`[dsh:info] ${String(message).slice(0, 1000)}\n`); },
    warn(message: unknown) { process.stderr.write(`[dsh:warn] ${String(message).slice(0, 1000)}\n`); },
    error(message: unknown) { process.stderr.write(`[dsh:error] ${String(message).slice(0, 1000)}\n`); }
  });

  h.provide("llm", {
    async listModels() {
      if (!allowModelProxy) unsupported("ctx.llm.listModels（未开启模型只读代理）");
      return callHost("dsh.models.list");
    },
    stream() {
      unsupported("ctx.llm.stream（尚未接入流式模型代理）");
    }
  });

  h.provide("models", {
    async list() {
      if (!allowModelProxy) unsupported("ctx.models.list（未开启模型只读代理）");
      return callHost("dsh.models.list");
    }
  });

  // 兼容直接声明 inject: ["events", "effect"] 的旧 DSH 插件
  h.provide("events", {
    on: (event: string, listener: (...args: unknown[]) => unknown) => h.ctx.on(event, listener),
    emit: (event: string, ...args: unknown[]) => h.ctx.emit(event, ...args),
    parallel: (event: string, ...args: unknown[]) => h.ctx.parallel(event, ...args),
    serial: (event: string, ...args: unknown[]) => h.ctx.serial(event, ...args),
    bail: (event: string, ...args: unknown[]) => h.ctx.bail(event, ...args),
    waterfall: <T>(event: string, value: T, ...args: unknown[]) => h.ctx.waterfall(event, value, ...args)
  });
  h.provide("effect", (fn: () => void | Promise<void>) => h.ctx.effect(fn));

  return h;
}

/** 包装 ctx 以便精确统计用户注册的 effect / listener 并在兼容层提供 ctx.ctx 自引用。 */
function wrapUserContext(ctx: HarnessContext): HarnessContext {
  const originalEffect = ctx.effect.bind(ctx);
  const originalOn = ctx.on.bind(ctx);
  const originalPlugin = ctx.plugin.bind(ctx);
  const originalInject = ctx.inject.bind(ctx);

  const trackedCtx = ctx.extend({
    effect(disposer: () => void | Promise<void>) {
      if (typeof disposer !== "function") throw new Error("effect 需要清理函数");
      userEffectCount += 1;
      let cleaned = false;
      const wrappedDisposer = async () => {
        if (cleaned) return;
        cleaned = true;
        userEffectCount = Math.max(0, userEffectCount - 1);
        await disposer();
      };
      const cancel = originalEffect(wrappedDisposer);
      return () => {
        if (!cleaned) {
          cleaned = true;
          userEffectCount = Math.max(0, userEffectCount - 1);
        }
        cancel();
      };
    },
    on(event: string, listener: (...args: unknown[]) => unknown, options?: { prepend?: boolean }) {
      userListenerCount += 1;
      let removed = false;
      const unsub = originalOn(event, listener, options);
      const trackedUnsub = () => {
        if (removed) return;
        removed = true;
        userListenerCount = Math.max(0, userListenerCount - 1);
        unsub();
      };
      originalEffect(() => {
        if (!removed) {
          removed = true;
          userListenerCount = Math.max(0, userListenerCount - 1);
        }
      });
      return trackedUnsub;
    },
    plugin<C = unknown>(subPlugin: HarnessPlugin<C>, subConfig?: C) {
      if (isHarnessServiceConstructor(subPlugin)) {
        return originalPlugin(subPlugin, subConfig);
      }
      if (typeof subPlugin === "function") {
        const fn = subPlugin as (ctx: HarnessContext, cfg: C) => void | Promise<void>;
        return originalPlugin({
          name: subPlugin.name || "dsh-subplugin",
          inject: subPlugin.inject,
          reusable: subPlugin.reusable,
          apply: (childCtx: HarnessContext, cfg: C) => fn(wrapUserContext(childCtx), cfg)
        }, subConfig);
      }
      return originalPlugin({
        ...subPlugin,
        apply: (childCtx: HarnessContext, cfg: C) => subPlugin.apply(wrapUserContext(childCtx), cfg)
      }, subConfig);
    },
    inject(deps: InjectSpec, callback: (childCtx: HarnessContext) => void | Promise<void>) {
      return originalInject(deps, (childCtx) => callback(wrapUserContext(childCtx)));
    }
  });

  // 兼容 Cordis/DSH 插件读取 ctx.ctx 或 ctx.Service
  return trackedCtx.extend({
    ctx: trackedCtx,
    Service: HarnessService
  });
}

function resolveDshModulePlugin(module: Record<string, unknown>, entry: string): HarnessPlugin {
  const defaultExport = module.default;
  if (isHarnessServiceConstructor(defaultExport)) {
    return defaultExport;
  }
  const apply = (
    typeof module.apply === "function"
      ? module.apply
      : typeof (defaultExport as { apply?: unknown } | undefined)?.apply === "function"
        ? (defaultExport as { apply: (ctx: HarnessContext, config?: unknown) => unknown }).apply
        : typeof defaultExport === "function"
          ? defaultExport
          : undefined
  ) as ((ctx: HarnessContext, config?: unknown) => void | Promise<void>) | undefined;

  if (!apply) {
    throw new Error("DSH 入口必须导出 apply(ctx)、默认插件对象或 HarnessService 子类");
  }

  const name = typeof module.name === "string"
    ? module.name
    : typeof (defaultExport as { name?: unknown } | undefined)?.name === "string"
      ? String((defaultExport as { name?: unknown }).name)
      : entry;
  const inject = (module.inject ?? (defaultExport as { inject?: unknown } | undefined)?.inject) as InjectSpec | undefined;

  return {
    name,
    inject,
    apply: (ctx: HarnessContext, cfg: unknown) => apply(wrapUserContext(ctx), cfg)
  };
}

async function cleanup(): Promise<void> {
  if (mountedScope) {
    await mountedScope.dispose();
    mountedScope = undefined;
  }
  if (harness) {
    await harness.dispose();
    harness = undefined;
  }
  userEffectCount = 0;
  userListenerCount = 0;
  tools.clear();
  skills.clear();
}

createPluginMain(async ({ method, params, callHost }) => {
  if (method === "dsh.apply") {
    const payload = params as { entry?: unknown; config?: unknown; allowModelProxy?: unknown } | undefined;
    const entry = String(payload?.entry ?? "");
    if (!entry) throw new Error("dsh.apply 缺少 entry");
    await cleanup();
    const allowModelProxy = Boolean(payload?.allowModelProxy);
    harness = createHarnessContainer(callHost, allowModelProxy);
    const module = await import(pathToFileURL(entry).href) as Record<string, unknown>;
    const plugin = resolveDshModulePlugin(module, entry);
    mountedScope = harness.plugin(plugin, payload?.config);
    await harness.flush();
    if (mountedScope.status === "error") {
      throw new Error(mountedScope.lastError ?? "DSH 插件激活失败");
    }
    return {
      applied: true,
      tools: [...tools.keys()],
      skills: [...skills.keys()],
      status: mountedScope.status
    };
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
  if (method === "dsh.skill.list") {
    return [...skills.values()];
  }
  if (method === "dsh.event.emit") {
    const { event, payload } = params as { event: string; payload: unknown };
    if (!harness) return { listeners: 0 };
    const results = await harness.ctx.serial(event, payload);
    return { listeners: results.length };
  }
  if (method === "dsh.event.waterfall") {
    const { event, value, args } = params as { event: string; value: unknown; args?: unknown[] };
    if (!harness) return { value };
    const next = await harness.ctx.waterfall(event, value, ...(args ?? []));
    return { value: next };
  }
  if (method === "dsh.event.bail") {
    const { event, args } = params as { event: string; args?: unknown[] };
    if (!harness) return { value: undefined };
    const value = await harness.ctx.bail(event, ...(args ?? []));
    return { value };
  }
  if (method === "dsh.status") {
    return { cleanups: userEffectCount, listeners: userListenerCount, tools: tools.size };
  }
  if (method === "dsh.inspect") {
    return {
      harness: harness?.inspect() ?? null,
      tools: [...tools.keys()],
      skills: [...skills.values()]
    };
  }
  if (method === "dsh.cleanup") {
    await cleanup();
    return { cleaned: true };
  }
  throw new Error(`UNKNOWN_METHOD: ${method}`);
}, { onShutdown: cleanup });
