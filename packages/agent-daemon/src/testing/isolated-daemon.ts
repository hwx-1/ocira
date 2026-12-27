import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { windowsTestHome } from "./windows-environment.js";
import { WebSocket, type RawData } from "ws";

/**
 * 隔离 Daemon 测试夹具：所有持久化目录、端口和环境均独立，且显式屏蔽云会话、
 * 远程开关和真实 HOME 配置。仅供测试使用，不会读取 ~/.myagent 的现有凭据。
 */
export interface IsolatedDaemonOptions {
  workspace?: string;
  executable?: string;
  env?: Record<string, string>;
  /** 启动超时，默认 20 秒（首次 tsx 编译可能较慢） */
  startupTimeoutMs?: number;
}

export interface IsolatedDaemon {
  home: string;
  workspace: string;
  port: number;
  child: ChildProcess;
  rpc: <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;
  stop: () => Promise<void>;
}

const nodeRequire = createRequire(import.meta.url);
const daemonDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const entry = path.join(daemonDir, "src/index.ts");

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("无法获取空闲端口"));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

async function waitForHealth(port: number, child: ChildProcess, timeoutMs: number) {
  if (!child.stderr) throw new Error("测试 Daemon 未捕获 stderr");
  const started = Date.now();
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr = `${stderr}${String(chunk)}`.slice(-8000);
  });
  while (Date.now() - started < timeoutMs) {
    if (child.exitCode !== null) throw new Error(`隔离 Daemon 提前退出（${child.exitCode}）: ${stderr}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.ok) return await response.json() as { service: string; pid: number };
    } catch {
      // 尚未开始监听
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`等待隔离 Daemon 健康检查超时: ${stderr}`);
}

export async function startIsolatedDaemon(options: IsolatedDaemonOptions = {}): Promise<IsolatedDaemon> {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-isolated-"));
  const home = path.join(parent, "home");
  const workspace = options.workspace ?? path.join(parent, "workspace");
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.mkdirSync(workspace, { recursive: true });
  const port = await freePort();

  // 不继承可能让测试连到真实账号/中继的变量；PATH/HOME 等仅保留运行所需项。
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: parent,
    ...windowsTestHome(parent),
    TMPDIR: os.tmpdir(),
    LANG: process.env.LANG ?? "en_US.UTF-8",
    MYAGENT_HOME: home,
    DAEMON_HOST: "127.0.0.1",
    DAEMON_PORT: String(port),
    DAEMON_DB_PATH: path.join(home, "agent-daemon.db"),
    EXPERTS_DIR: path.join(home, "experts"),
    MYAGENT_TRANSPORT: "ws",
    TASK_QUEUE_AUTO: "0",
    SANDBOX_MODE: "read-only",
    APP_MODE: "personal",
    ...options.env
  };

  // Use the same loader as the stdio fixtures. The CLI starts a separate IPC
  // listener which is unavailable on restricted test runners.
  const loader = pathToFileURL(nodeRequire.resolve("tsx")).href;
  const child = spawn(options.executable ?? process.execPath, options.executable ? [] : ["--import", loader, entry], {
    cwd: workspace,
    env,
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.stdout.on("data", () => {
    // 保持 stdout 流动，避免管道阻塞；失败时由健康检查错误附带 stderr。
  });

  try {
    await waitForHealth(port, child, options.startupTimeoutMs ?? 20_000);
  } catch (error) {
    child.kill("SIGKILL");
    fs.rmSync(parent, { recursive: true, force: true });
    throw error;
  }

  let nextId = 1;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

  const rpc = <T = unknown>(method: string, params: Record<string, unknown> = {}) =>
    new Promise<T>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      const id = nextId++;
      let buffer = "";
      const timer = setTimeout(() => {
        pending.delete(id);
        ws.close();
        reject(new Error(`RPC 超时: ${method}`));
      }, 10_000);

      ws.on("open", () => {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      });
      ws.on("message", (data: RawData) => {
        buffer += String(data);
        // 当前服务端每条响应为一个 JSON 文本帧；按行兼容未来分帧。
        let newline = buffer.indexOf("\n");
        const consume = (text: string) => {
          try {
            const message = JSON.parse(text) as { id?: number; result?: unknown; error?: { message?: string } };
            if (message.id !== id) return;
            clearTimeout(timer);
            pending.delete(id);
            ws.close();
            if (message.error) reject(new Error(`${method}: ${message.error.message ?? "RPC error"}`));
            else resolve(message.result as T);
          } catch {
            // 非完整 JSON，等待后续帧。
          }
        };
        while (newline >= 0) {
          consume(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
        }
        if (buffer.trim().startsWith("{") && buffer.trim().endsWith("}")) {
          const text = buffer.trim();
          buffer = "";
          consume(text);
        }
      });
      ws.on("error", (error: Error) => {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      });
      pending.set(id, { resolve: (value) => resolve(value as T), reject });
    });

  const stop = async () => {
    for (const waiter of pending.values()) waiter.reject(new Error("Daemon 测试实例已停止"));
    pending.clear();
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await Promise.race([
        new Promise<void>((resolve) => child.once("exit", () => resolve())),
        new Promise<void>((resolve) => setTimeout(resolve, 3000))
      ]);
      if (child.exitCode === null) child.kill("SIGKILL");
    }
    fs.rmSync(parent, { recursive: true, force: true });
  };

  return { home, workspace, port, child, rpc, stop };
}
