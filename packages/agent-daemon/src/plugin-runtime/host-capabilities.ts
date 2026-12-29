import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { COMPUTER_TOOL_NAMES } from "@myagent/protocol-sdk";
import { PluginTaskCapabilities, type PluginTaskCapability } from "@myagent/protocol-sdk/plugin-kernel";
import type { TaskRow } from "../db/tasks/records.js";
import type { PluginRegistryStore } from "../plugin-registry/store.js";
import type { DynamicToolContext } from "../tools/dynamic-registry.js";
import type { CapabilityContext, CapabilityRequest } from "./broker.js";

// A plugin can delegate to the same wrapped tool as the desktop model. Its
// invocation must not inherit the desktop's automatic computer-use approval.
export const delegatedComputerUse = new AsyncLocalStorage<true>();

export interface Invocation extends DynamicToolContext {
  abortSignal: AbortSignal;
}

type Task = Pick<TaskRow, "id" | "title" | "workspacePath" | "round" | "status" | "untrustedEvent" | "archivedAt">;
interface Services {
  getTask(id: string): Task | undefined;
  storage: Pick<PluginRegistryStore, "readValue" | "writeValue">;
  generate(call: Invocation, task: Task, prompt: string): Promise<string>;
  note(call: Invocation, pluginId: string, note: string): void;
  notify(taskId: string, pluginId: string, message: string): void;
  panel(pluginId: string, method: string): Promise<unknown>;
}

/** Host services never receive a task id, project, or endpoint selected by the child. */
export class HostCapabilities {
  private readonly sessions = new Map<string, Map<string, string>>();

  constructor(private readonly services: Services) {}

  supports(method: string): method is PluginTaskCapability {
    return Object.hasOwn(PluginTaskCapabilities, method);
  }

  clear(pluginId: string) {
    this.sessions.delete(pluginId);
  }

  prepare(ctx: CapabilityContext, req: CapabilityRequest) {
    const call = ctx.invocation;
    if (!call || !this.supports(req.method)) throw new Error("UNAUTHORIZED: 缺少活动任务调用");
    const { pluginId } = ctx;
    const current = () => {
      call.abortSignal.throwIfAborted();
      const task = this.services.getTask(call.taskId);
      if (!task || task.archivedAt != null || task.untrustedEvent || task.status !== "running" ||
          task.round !== call.round || (ctx.current && !ctx.current()) ||
          (ctx.projectRoots?.length && !ctx.projectRoots.every(root => path.resolve(root) === path.resolve(task.workspacePath)))) {
        throw new Error("UNAUTHORIZED: 任务、项目或插件授权已失效");
      }
      return task;
    };
    const task = current();
    const project = path.resolve(task.workspacePath);
    const check = () => {
      if (path.resolve(current().workspacePath) !== project) throw new Error("任务工作区已改变");
    };
    const params = req.params ?? {};
    const run = this.resolve(req.method, params, pluginId, call, task, project);
    return async () => {
      check();
      const result = await run();
      check();
      return result;
    };
  }

  private resolve(method: PluginTaskCapability, params: unknown, pluginId: string, call: Invocation, task: Task, project: string) {
    const api = PluginTaskCapabilities;
    switch (method) {
      case "task.read": {
        api[method].parse(params);
        return () => ({ id: task.id, title: task.title, round: task.round, status: task.status });
      }
      case "task.write": {
        const { note } = api[method].parse(params);
        return () => {
          this.services.note(call, pluginId, note);
          return { recorded: true };
        };
      }
      case "session.read":
      case "session.write": {
        const input = api[method].parse(params);
        const key = JSON.stringify([project, task.id, input.key]);
        return () => {
          const session = this.sessions.get(pluginId) ?? new Map<string, string>();
          if (!("value" in input) || typeof input.value !== "string") return { value: session.get(key) ?? null };
          if (Buffer.byteLength(input.value) > 16384) throw new Error("单条插件存储超过 16KB");
          // Cap the whole process cache, including finished tasks.
          session.delete(key);
          if (session.size >= 64) session.delete(session.keys().next().value!);
          session.set(key, input.value);
          this.sessions.set(pluginId, session);
          return { stored: true };
        };
      }
      case "memory.read": {
        const { key } = api[method].parse(params);
        return () => ({ value: this.services.storage.readValue(pluginId, project, key) });
      }
      case "memory.write": {
        const { key, value } = api[method].parse(params);
        return () => {
          this.services.storage.writeValue(pluginId, project, key, value);
          return { stored: true };
        };
      }
      case "model.invoke": {
        const { prompt } = api[method].parse(params);
        return async () => ({ text: await this.services.generate(call, task, prompt) });
      }
      case "notification.send": {
        const { message } = api[method].parse(params);
        return () => {
          this.services.notify(task.id, pluginId, message);
          return { dispatched: true };
        };
      }
      case "panel.rpc": {
        const { method: rpc } = api[method].parse(params);
        return () => this.services.panel(pluginId, rpc);
      }
      case "worktree.write": {
        const { path: filePath, content: newContent } = api[method].parse(params);
        if (path.win32.isAbsolute(filePath) || filePath.includes(":") || filePath.includes("\0") ||
            filePath.split(/[\\/]/).some(p => p === ".." || p === "~")) throw new Error("PATH_ESCAPE: 只允许任务内相对路径");
        return this.delegate(call, "fs_writeFile", { filePath, newContent, reason: `插件 ${pluginId} 写入文件` });
      }
      case "computer.use":
      case "remote.invoke": {
        const { tool, args } = api[method].parse(params);
        const allowed = method === "computer.use"
          ? COMPUTER_TOOL_NAMES.some(name => name.replace(".", "_") === tool)
          : /^mcp_[a-zA-Z0-9_-]+$/.test(tool);
        if (!allowed) throw new Error("UNAUTHORIZED: 无效的委托工具名");
        const delegate = this.delegate(call, tool, args);
        return method === "computer.use" ? () => delegatedComputerUse.run(true, delegate) : delegate;
      }
    }
  }

  private delegate(call: Invocation, name: string, args: unknown) {
    // Use the final, policy-wrapped tool. Do not reconstruct a tool from a global registry.
    const lookup = () => {
      const tools = call.getTools?.();
      const tool = tools && Object.hasOwn(tools, name) && tools[name];
      if (!tool || !tool.execute || !("parse" in tool.parameters)) throw new Error("UNAUTHORIZED: 当前步骤没有此工具");
      return { execute: tool.execute, parameters: tool.parameters };
    };
    const { execute, parameters } = lookup();
    const parsed = parameters.parse(args);
    return () => {
      if (lookup().execute !== execute) throw new Error("UNAUTHORIZED: 委托工具已改变");
      return execute(parsed, { messages: [], toolCallId: randomUUID(), abortSignal: call.abortSignal });
    };
  }
}
