import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LocalCliRunParams, LocalCliStreamResult } from "./contracts.js";
import { localCliEnv } from "../local-agents/discovery.js";

/**
 * agentapi 必须连到正在运行的 Antigravity language server：地址与 CSRF token 由 hub 写在
 * 本机发现文件 ~/.gemini/antigravity/daemon/hub_<pid>.json 里，缺任一项都会直接报
 * "ANTIGRAVITY_LS_ADDRESS is not set" / "missing CSRF token"。已显式配置的环境变量优先，不覆盖。
 */
export function resolveAntigravityLanguageServerEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  if (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) return env;
  const dir = path.join(os.homedir(), ".gemini", "antigravity", "daemon");
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((name) => /^hub_\d+\.json$/.test(name));
  } catch {
    return env;
  }
  // 可能残留已退出的 hub：只认进程仍存活的发现文件
  const hubs = files
    .map((name) => {
      try {
        const hub = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as {
          pid?: number;
          httpPort?: number;
          httpsPort?: number;
          csrfToken?: string;
        };
        if (typeof hub.pid === "number") process.kill(hub.pid, 0);
        return hub;
      } catch {
        return null;
      }
    })
    .filter((hub): hub is NonNullable<typeof hub> => hub !== null);
  const hub = hubs[0];
  if (!hub) return env;
  const port = hub.httpPort ?? hub.httpsPort;
  if (!process.env.ANTIGRAVITY_LS_ADDRESS && port) env.ANTIGRAVITY_LS_ADDRESS = `http://127.0.0.1:${port}`;
  if (!process.env.ANTIGRAVITY_CSRF_TOKEN && hub.csrfToken) env.ANTIGRAVITY_CSRF_TOKEN = hub.csrfToken;
  return env;
}

export function runAntigravityAgentApi(params: LocalCliRunParams, args: string[]): LocalCliStreamResult {
  let resolveUsage!: (u: { promptTokens: number; completionTokens: number }) => void;
  let rejectUsage!: (err: unknown) => void;
  const usage = new Promise<{ promptTokens: number; completionTokens: number }>((resolve, reject) => {
    resolveUsage = resolve;
    rejectUsage = reject;
  });
  usage.catch(() => undefined);

  async function* iterate(): AsyncIterable<string> {
    let finalUsage = { promptTokens: 0, completionTokens: 0 };
    try {
      const stdout = await new Promise<string>((resolve, reject) => {
        const child = spawn(params.cliPath, args, {
          cwd: params.cwd || os.homedir(),
          env: { ...localCliEnv(params.cliPath), ...resolveAntigravityLanguageServerEnv() },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true
        });
        let out = "";
        let errOut = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (c: string) => { out += c; });
        child.stderr.on("data", (c: string) => { errOut = (errOut + c).slice(-1200); });
        child.once("error", reject);
        child.once("close", (code) => {
          if (code !== 0) {
            const detail = errOut || out;
            // 桌面端没起来时 agentapi 只会报缺环境变量，这里补一句可操作的提示
            const hint = detail.includes("ANTIGRAVITY_LS_ADDRESS") ? "（请先启动并登录 Antigravity 桌面端）" : "";
            reject(new Error(`[LocalCLI:antigravity] 退出码 ${code}：${detail}${hint}`));
          } else resolve(out);
        });
      });

      const parsed = JSON.parse(stdout) as {
        error?: string;
        response?: { newConversation?: { conversationId?: string } };
      };
      if (parsed.error) throw new Error(`[LocalCLI:antigravity] ${parsed.error}`);
      const conversationId = parsed.response?.newConversation?.conversationId;
      if (!conversationId) {
        throw new Error("[LocalCLI:antigravity] 未返回 conversationId");
      }
      if (!params.ephemeral) params.onSessionId?.(conversationId);

      const transcriptPath = path.join(
        os.homedir(), ".gemini", "antigravity", "brain", conversationId, ".system_generated", "logs", "transcript.jsonl"
      );
      const deadline = Date.now() + 120_000;
      let replyText = "";
      while (Date.now() < deadline) {
        if (params.abortSignal?.aborted) break;
        if (fs.existsSync(transcriptPath)) {
          const lines = fs.readFileSync(transcriptPath, "utf8").split(/\r?\n/).filter(Boolean);
          for (let i = lines.length - 1; i >= 0; i--) {
            try {
              const evt = JSON.parse(lines[i]) as {
                type?: string;
                status?: string;
                content?: string;
                tool_calls?: unknown[];
                input_tokens?: number;
                cache_read_tokens?: number;
                output_tokens?: number;
              };
              if (evt.type === "PLANNER_RESPONSE" && evt.status === "DONE" && !evt.tool_calls?.length && typeof evt.content === "string" && evt.content.trim()) {
                replyText = evt.content;
                finalUsage = {
                  promptTokens: (evt.input_tokens ?? 0) + (evt.cache_read_tokens ?? 0),
                  completionTokens: evt.output_tokens ?? 0
                };
                break;
              }
            } catch {
              /* 忽略未写完的最后一行 */
            }
          }
          if (replyText) break;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      if (!params.abortSignal?.aborted && !replyText.trim()) {
        throw new Error("[LocalCLI:antigravity] 等待 Antigravity 回复超时，请确认 Antigravity 桌面端已登录并运行");
      }
      if (replyText) yield replyText;
      resolveUsage(finalUsage);
    } catch (err) {
      rejectUsage(err);
      throw err;
    }
  }

  return { textStream: iterate(), usage };
}
