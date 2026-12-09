#!/usr/bin/env node
import path from "node:path";
import { CloudClient, CloudError, type ChatMessage, type CloudModel } from "./cloud.js";
import { agentVersion, cloudUrl, envModel } from "./config.js";
import { InputReader, color, line, out, readAllStdin } from "./terminal.js";
import { toolDefinitions, runTool, type ApprovalRequest } from "./tools.js";

/**
 * Ocira 终端 Agent：直连云网关（账号 + 模型池），自带工具循环与人工审批。
 * 同一份二进制既能独立在终端里用，也能被 Orca 当作「任意 CLI agent」拉起：
 * Orca 的 argv 槽位会传 `<cmd> [args] -- "<prompt>"`，后续消息以 bracketed paste 粘进 PTY。
 */

const MAX_STEPS = 25;

interface Options {
  model: string;
  cloudUrl: string;
  yes: boolean;
  prompt: string;
  command: "run" | "login" | "logout" | "version" | "help";
}

function parseArgs(argv: string[]): Options {
  const options: Options = { model: envModel, cloudUrl, yes: false, prompt: "", command: "run" };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "--model") options.model = argv[++i] ?? options.model;
    else if (arg.startsWith("--model=")) options.model = arg.slice("--model=".length);
    else if (arg === "--cloud-url") options.cloudUrl = argv[++i] ?? options.cloudUrl;
    else if (arg.startsWith("--cloud-url=")) options.cloudUrl = arg.slice("--cloud-url=".length);
    else if (arg === "--yes" || arg === "-y") options.yes = true;
    else if (arg === "--version" || arg === "-v") options.command = "version";
    else if (arg === "--help" || arg === "-h") options.command = "help";
    else if (positional.length === 0 && (arg === "login" || arg === "logout")) options.command = arg;
    else positional.push(arg);
  }
  options.prompt = positional.join(" ").trim();
  return options;
}

const HELP = `${color.bold("ocira-agent")} — Ocira 终端 Agent（模型来自平台模型池）

用法：
  ocira-agent [选项] [--] "<指令>"     直接执行一条指令并进入交互
  ocira-agent login                    邮箱验证码登录云账号
  ocira-agent logout                   清除本地会话

选项：
  --model <id>        指定模型（默认取模型池里支持工具调用的第一个）
  --cloud-url <url>   云网关地址（默认 ${cloudUrl}）
  --yes, -y           本会话自动放行写文件与高危命令
  --version, -v       版本号

交互内命令：
  /model  列出模型池并切换   /models  只看模型池
  /clear  清空上下文         /login   重新登录
  /exit   退出

环境变量：OCIRA_CLOUD_URL / OCIRA_ACCESS_TOKEN / OCIRA_MODEL / OCIRA_HOME`;

function systemPrompt(root: string): string {
  return [
    "你是 Ocira 终端 Agent，运行在用户本机的工作区里，推理能力来自平台模型池。",
    `工作区：${root}`,
    "可用工具：fs.readFile / fs.listFiles / fs.searchCode / fs.writeFile / pty.execCommand。",
    "规则：",
    "- 先读后写：改文件前先用 fs.readFile 或 fs.searchCode 了解现状。",
    "- 写文件与高危命令会挂起等用户放行；被拒绝时不要原样重试，先说明原因并给出替代方案。",
    "- 路径一律相对工作区，不要越出工作区。",
    "- 回答简洁：优先给结论与改动摘要，不要复述工具输出。"
  ].join("\n");
}

function summarizeArgs(name: string, argsJson: string): string {
  try {
    const args = JSON.parse(argsJson || "{}") as Record<string, unknown>;
    if (name === "pty.execCommand") return String(args.command ?? "");
    if (name === "fs.writeFile") return String(args.filePath ?? "");
    if (name === "fs.readFile") return String(args.filePath ?? "");
    if (name === "fs.searchCode") return `${args.pattern ?? ""}${args.glob ? ` (${args.glob})` : ""}`;
    if (name === "fs.listFiles") return String(args.dirPath ?? ".");
  } catch {
    /* 参数不是 JSON：按原样截断展示 */
  }
  return argsJson.slice(0, 120);
}

function printToolResult(result: string): void {
  const lines = result.split("\n");
  const shown = lines.slice(0, 30);
  for (const text of shown) line(color.gray(`  ${text}`));
  if (lines.length > shown.length) line(color.gray(`  …（共 ${lines.length} 行）`));
}

function formatModel(model: CloudModel): string {
  const price = model.free ? "免费" : `${model.inputPer1k}/${model.outputPer1k} 点每 1K`;
  return `${model.displayName} ${color.dim(`(${model.id} · ${price})`)}`;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.command === "version") {
    line(`ocira-agent ${agentVersion}`);
    return;
  }
  if (options.command === "help") {
    line(HELP);
    return;
  }

  const client = new CloudClient(options.cloudUrl);
  const input = new InputReader();
  const interactive = Boolean(process.stdin.isTTY);

  if (options.command === "logout") {
    client.clearSession();
    line("已清除本地会话");
    return;
  }

  const login = async (): Promise<boolean> => {
    if (!interactive) {
      line(color.red("登录需要交互终端：请直接运行 `ocira-agent login`，或设置 OCIRA_ACCESS_TOKEN"));
      return false;
    }
    input.drain();
    out("邮箱 > ");
    const email = (await input.nextLine())?.trim() ?? "";
    if (!email) return false;
    try {
      await client.sendEmailCode(email);
    } catch (err) {
      line(color.red(err instanceof Error ? err.message : String(err)));
      return false;
    }
    out("验证码 > ");
    const code = (await input.nextLine())?.trim() ?? "";
    if (!code) return false;
    try {
      const session = await client.loginWithEmailCode(email, code);
      line(color.green(`登录成功：${session.user.email}`));
      return true;
    } catch (err) {
      line(color.red(err instanceof Error ? err.message : String(err)));
      return false;
    }
  };

  if (options.command === "login") {
    input.start();
    const ok = await login();
    input.stop();
    process.exit(ok ? 0 : 1);
  }

  if (!client.isSignedIn()) {
    line(color.red("未登录云账号。"));
    line(`先运行 ${color.bold("ocira-agent login")}，或设置 ${color.bold("OCIRA_ACCESS_TOKEN")}（云网关地址：${options.cloudUrl}）`);
    process.exit(1);
  }

  let models: CloudModel[];
  try {
    models = await client.listModels();
  } catch (err) {
    line(color.red(err instanceof Error ? err.message : String(err)));
    process.exit(1);
  }
  if (models.length === 0) {
    line(color.red("模型池为空：云网关尚未配置任何可用模型"));
    process.exit(1);
  }

  const pickDefault = (): CloudModel =>
    models.find((m) => m.capabilities.includes("tool_use") && m.capabilities.includes("coding")) ??
    models.find((m) => m.capabilities.includes("tool_use")) ??
    models[0];

  let model = models.find((m) => m.id === options.model) ?? pickDefault();
  if (options.model && model.id !== options.model) {
    line(color.yellow(`模型池里没有 ${options.model}，改用 ${model.id}`));
  }

  const root = process.cwd();
  let messages: ChatMessage[] = [{ role: "system", content: systemPrompt(root) }];
  let autoApprove = options.yes || process.env.OCIRA_AUTO_APPROVE === "1";

  const approve = async (request: ApprovalRequest): Promise<boolean> => {
    if (autoApprove) {
      line(color.dim(`自动放行：${request.title}`));
      return true;
    }
    if (!interactive) {
      line(color.yellow(`非交互终端，拒绝执行：${request.title}`));
      return false;
    }
    line("");
    line(color.yellow(`需要确认：${request.title}`));
    if (request.detail) line(request.detail);
    out(color.bold("放行？[y] 是 / [n] 否（默认） / [a] 本会话全部放行 > "));
    const key = (await input.nextKey()).toLowerCase();
    line("");
    if (key === "a") {
      autoApprove = true;
      return true;
    }
    return key === "y";
  };

  const runTurn = async (text: string): Promise<void> => {
    messages.push({ role: "user", content: text });
    const controller = new AbortController();
    input.onInterrupt = () => {
      if (!controller.signal.aborted) controller.abort();
    };
    try {
      for (let step = 0; step < MAX_STEPS; step++) {
        let streamed = false;
        const { message, usage } = await client.chatStream({
          model: model.id,
          messages,
          tools: toolDefinitions,
          signal: controller.signal,
          onText: (delta) => {
            if (!streamed) {
              out("\n");
              streamed = true;
            }
            out(delta);
          }
        });
        if (streamed) out("\n");
        messages.push(message);

        const calls = message.role === "assistant" ? message.tool_calls ?? [] : [];
        if (calls.length === 0) {
          if (usage) line(color.dim(`  · ${model.id} · 输入 ${usage.inputTokens} / 输出 ${usage.outputTokens} tokens`));
          return;
        }
        for (const call of calls) {
          line(color.cyan(`● ${call.function.name} `) + color.dim(summarizeArgs(call.function.name, call.function.arguments)));
          const result = await runTool(call.function.name, call.function.arguments, {
            root,
            autoApprove,
            approve,
            signal: controller.signal
          });
          messages.push({ role: "tool", tool_call_id: call.id, content: result });
          printToolResult(result);
        }
      }
      line(color.yellow(`已达到单轮工具调用上限（${MAX_STEPS} 步）`));
    } catch (err) {
      if (controller.signal.aborted) line(color.yellow("已中断本轮"));
      else line(color.red(err instanceof CloudError ? err.message : `请求失败：${err instanceof Error ? err.message : String(err)}`));
    } finally {
      input.onInterrupt = null;
    }
  };

  line(color.bold("Ocira 终端 Agent") + color.dim(` v${agentVersion}`));
  line(`模型  ${formatModel(model)}`);
  line(`工作区 ${color.dim(root)}`);
  line(color.dim("输入指令回车发送；/model 切换模型；/help 查看命令；Ctrl+C 中断；/exit 退出"));

  if (!interactive) {
    const text = options.prompt || (await readAllStdin());
    if (!text) {
      line(color.red("没有收到指令"));
      process.exit(1);
    }
    line(color.dim(`> ${text}`));
    await runTurn(text);
    return;
  }

  input.start();
  if (options.prompt) {
    line(color.dim(`> ${options.prompt}`));
    await runTurn(options.prompt);
  }

  for (;;) {
    out(`\n${color.bold("❯ ")}`);
    const text = (await input.nextLine())?.trim();
    if (text === null || text === "/exit" || text === "/quit") break;
    if (!text) continue;

    if (text === "/help") {
      line(HELP);
    } else if (text === "/models" || text === "/model") {
      models.forEach((m, i) => line(`  ${i + 1}. ${formatModel(m)}${m.id === model.id ? color.green("  ← 当前") : ""}`));
      if (text === "/model") {
        out("选择序号 > ");
        const choice = (await input.nextLine())?.trim() ?? "";
        const picked = models[Number(choice) - 1];
        if (picked) {
          model = picked;
          line(color.green(`已切换模型：${model.displayName}`));
        } else if (choice) {
          line(color.yellow("无效序号"));
        }
      }
    } else if (text === "/clear") {
      messages = [{ role: "system", content: systemPrompt(root) }];
      line("已清空上下文");
    } else if (text === "/login") {
      await login();
    } else if (text === "/logout") {
      client.clearSession();
      line("已清除本地会话");
      break;
    } else if (text.startsWith("/")) {
      line(color.yellow(`未知命令：${text}（/help 查看全部）`));
    } else {
      await runTurn(text);
    }
  }
  input.stop();
  line(color.dim("已退出"));
}

main().catch((err) => {
  line(color.red(`启动失败：${err instanceof Error ? err.message : String(err)}`));
  process.exit(1);
});
