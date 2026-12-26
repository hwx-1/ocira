import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildLocalCliCommand, collectLocalCliText } from "./local-cli-runner.js";
import { localCliEnv } from "./local-agents/discovery.js";
import { readVersion } from "./local-agents/system-io.js";

const messages = [
  { role: "user" as const, content: "第一轮" },
  { role: "assistant" as const, content: "已收到" },
  { role: "user" as const, content: "第二轮" }
];

describe("local-cli-runner 会话持久化与续聊参数", () => {
  it.skipIf(process.platform === "win32")("GUI 的 PATH 缺少 node 时，版本探测和对话都能启动 nvm 的 Codex", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira cli "));
    const bin = path.join(home, ".nvm", "versions", "node", "v22", "bin");
    const cliPath = path.join(bin, "codex");
    const script = path.join(home, "codex.js");
    try {
      fs.mkdirSync(bin, { recursive: true });
      fs.symlinkSync(process.execPath, path.join(bin, "node"));
      fs.writeFileSync(script, `#!/usr/bin/env node
if (process.argv.includes("--version")) console.log("codex-cli test");
else {
  const text = require("node:fs").readFileSync(0, "utf8");
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }));
  console.log(JSON.stringify({ type: "turn.completed" }));
}
`, { mode: 0o700 });
      fs.symlinkSync(script, cliPath);
      vi.stubEnv("PATH", home);
      expect(await readVersion(cliPath)).toBe("codex-cli test");
      const result = await collectLocalCliText({ cliKind: "codex", cliPath, cwd: home, messages: [{ role: "user", content: "首聊" }] });
      expect(result.text).toBe("首聊");
      expect(process.env.PATH).toBe(home);
      expect(localCliEnv(cliPath, { PATH: home })).toEqual({ PATH: home + path.delimiter + bin });
      const configured = { PATH: path.dirname(process.execPath) };
      expect(localCliEnv(cliPath, configured)).toEqual(configured);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("所有客户端在非无痕用户对话时都会写入并支持按 sessionId 续聊", () => {
    // 1. Codex
    expect(buildLocalCliCommand({
      cliKind: "codex", cliPath: "codex", model: "gpt-6.3-astra", system: "sys", messages, ephemeral: false
    })).toEqual({
      args: ["exec", "--json", "--skip-git-repo-check", "--sandbox", "read-only", "-m", "gpt-6.3-astra", "-"],
      mode: "codex-json",
      stdin: expect.stringContaining("第二轮")
    });
    expect(buildLocalCliCommand({
      cliKind: "codex", cliPath: "codex", model: "gpt-6.3-astra", system: "sys", messages,
      ephemeral: false, cliSessionId: "thread_1"
    })).toEqual({
      args: ["exec", "resume", "--json", "--skip-git-repo-check", "-m", "gpt-6.3-astra", "thread_1", "-"],
      mode: "codex-json",
      stdin: "第二轮"
    });

    // 2. Claude Code
    expect(buildLocalCliCommand({
      cliKind: "claude-code", cliPath: "claude", model: "claude-sonnet-4-6", system: "sys", messages, ephemeral: false
    }).args).toEqual(["-p", expect.stringContaining("第二轮"), "--output-format", "stream-json", "--verbose", "--append-system-prompt", "sys", "--model", "claude-sonnet-4-6"]);
    expect(buildLocalCliCommand({
      cliKind: "claude-code", cliPath: "claude", system: "sys", messages, ephemeral: false, cliSessionId: "cs_claude"
    }).args).toEqual(["-p", "第二轮", "--output-format", "stream-json", "--verbose", "--resume", "cs_claude", "--append-system-prompt", "sys"]);

    // 3. Gemini CLI
    expect(buildLocalCliCommand({
      cliKind: "gemini-cli", cliPath: "gemini", model: "gemini-2.5-pro", messages, ephemeral: false
    })).toEqual({
      args: ["-p", expect.stringContaining("第二轮"), "--output-format", "stream-json", "-m", "gemini-2.5-pro"],
      mode: "gemini-json"
    });
    expect(buildLocalCliCommand({
      cliKind: "gemini-cli", cliPath: "gemini", messages, ephemeral: false, cliSessionId: "gem_1"
    })).toEqual({
      args: ["-p", "第二轮", "--output-format", "stream-json", "--resume", "gem_1"],
      mode: "gemini-json"
    });

    // 4. OpenCode
    expect(buildLocalCliCommand({
      cliKind: "opencode", cliPath: "opencode", model: "openai/gpt-5", messages, ephemeral: false
    })).toEqual({
      args: ["run", "--format", "json", "-m", "openai/gpt-5", expect.stringContaining("第二轮")],
      mode: "opencode-json"
    });
    expect(buildLocalCliCommand({
      cliKind: "opencode", cliPath: "opencode", messages, ephemeral: false, cliSessionId: "ses_oc"
    })).toEqual({
      args: ["run", "--format", "json", "--session", "ses_oc", "第二轮"],
      mode: "opencode-json"
    });

    // 5. OpenClaw
    expect(buildLocalCliCommand({
      cliKind: "openclaw", cliPath: "openclaw", messages, ephemeral: false, ociraSessionId: "cs_ocira"
    })).toEqual({
      args: ["agent", "--message", expect.stringContaining("第二轮"), "--session-id", "cs_ocira"],
      mode: "raw"
    });
    expect(buildLocalCliCommand({
      cliKind: "openclaw", cliPath: "openclaw", messages, ephemeral: false, cliSessionId: "cs_ocira"
    })).toEqual({
      args: ["agent", "--message", "第二轮", "--session-id", "cs_ocira"],
      mode: "raw"
    });

    // 6. Kimi CLI
    expect(buildLocalCliCommand({
      cliKind: "kimi-cli", cliPath: "kimi", model: "kimi-k2", messages, ephemeral: false
    })).toEqual({
      args: ["-p", expect.stringContaining("第二轮"), "--output-format", "stream-json", "-m", "kimi-k2"],
      mode: "kimi-json"
    });
    expect(buildLocalCliCommand({
      cliKind: "kimi-cli", cliPath: "kimi", messages, ephemeral: false, cliSessionId: "kimi_1"
    })).toEqual({
      args: ["-p", "第二轮", "--output-format", "stream-json", "--session", "kimi_1"],
      mode: "kimi-json"
    });

    // 7. Antigravity (agentapi)：agentapi 入口不带子命令，提示词走 `--` 之后
    expect(buildLocalCliCommand({
      cliKind: "antigravity", cliPath: "agentapi", model: "flash", messages, ephemeral: false
    })).toEqual({
      args: ["new-conversation", "--model=flash", "--", expect.stringContaining("第二轮")],
      mode: "antigravity-agentapi"
    });
    // 直接指向桌面 language_server 时必须补 agentapi 子命令
    expect(buildLocalCliCommand({
      cliKind: "antigravity",
      cliPath: "/Applications/Antigravity.app/Contents/Resources/bin/language_server",
      model: "pro",
      messages,
      ephemeral: false
    }).args).toEqual(["agentapi", "new-conversation", "--model=pro", "--", expect.stringContaining("第二轮")]);
    expect(buildLocalCliCommand({
      cliKind: "antigravity", cliPath: "agentapi", messages, cliSessionId: "old-agentapi"
    }).args.at(-1)).toContain("第一轮");
  });

  it("agy 使用原始模型 ID 和标准输入，续聊只传新消息，默认模型不传 --model", () => {
    const params = {
      cliKind: "antigravity" as const, cliPath: "/Users/dev/.local/bin/agy",
      model: "claude-opus-5-5-high", system: "system text", messages
    };
    const first = buildLocalCliCommand(params);
    expect(first.mode).toBe("agy-json");
    expect(first.args.slice(-2)).toEqual(["--model", "claude-opus-5-5-high"]);
    expect(first.args).not.toContain("agentapi");
    expect(first.args.join(" ")).not.toContain("system text");
    expect(first.stdin).toContain("system text");
    expect(first.stdin).toContain("第一轮");
    const next = buildLocalCliCommand({ ...params, cliSessionId: "test-session" });
    expect(next.args.slice(-2)).toEqual(["--conversation", "test-session"]);
    expect(next.stdin).toBe("第二轮");
    const fresh = buildLocalCliCommand({ ...params, model: "default", ephemeral: true, cliSessionId: "old" });
    expect(fresh.args).not.toContain("--model");
    expect(fresh.args).not.toContain("--conversation");
    expect(fresh.stdin).toContain("第一轮");
  });

  it("ephemeral 探测模式不写入客户端会话列表", () => {
    expect(buildLocalCliCommand({
      cliKind: "codex", cliPath: "codex", messages: [{ role: "user", content: "OK" }], ephemeral: true
    }).args).toContain("--ephemeral");
    expect(buildLocalCliCommand({
      cliKind: "claude-code", cliPath: "claude", messages: [{ role: "user", content: "OK" }], ephemeral: true
    }).args).toContain("--no-session-persistence");
    expect(buildLocalCliCommand({
      cliKind: "openclaw", cliPath: "openclaw", messages: [{ role: "user", content: "OK" }], ephemeral: true, ociraSessionId: "cs_1"
    }).args).not.toContain("--session-id");
  });
});
