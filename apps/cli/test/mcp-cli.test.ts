import { test } from "node:test";
import assert from "node:assert/strict";
import { dispatchMcpCli, parseMcpAddArgs, type McpCliIo, type McpCliRpc } from "../src/mcp-cli.js";

function createIo() {
  const out: string[] = [];
  const err: string[] = [];
  const io: McpCliIo = {
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line)
  };
  return { io, out, err };
}

test("parseMcpAddArgs handles URL, bearer-token-env-var, headers, env, and -- stdio argv", () => {
  const httpArgs = parseMcpAddArgs([
    "linear",
    "https://mcp.linear.app/mcp",
    "--bearer-token-env-var",
    "LINEAR_API_KEY",
    "--header",
    "X-Team=core",
    "--header",
    "Authorization: Bearer tok_123",
    "--bot",
    "bot_1"
  ]);
  assert.deepEqual(httpArgs.positional, ["linear", "https://mcp.linear.app/mcp"]);
  assert.equal(httpArgs.bearerTokenEnvVar, "LINEAR_API_KEY");
  assert.deepEqual(httpArgs.headers, { "X-Team": "core", Authorization: "Bearer tok_123" });
  assert.equal(httpArgs.botId, "bot_1");

  const stdioArgs = parseMcpAddArgs([
    "fs",
    "--yes",
    "--env",
    "LOG_LEVEL=debug",
    "--",
    "npx",
    "-y",
    "@modelcontextprotocol/server-filesystem",
    "/tmp/work"
  ]);
  assert.deepEqual(stdioArgs.positional, ["fs"]);
  assert.equal(stdioArgs.yes, true);
  assert.deepEqual(stdioArgs.env, { LOG_LEVEL: "debug" });
  assert.deepEqual(stdioArgs.commandArgs, [
    "npx",
    "-y",
    "@modelcontextprotocol/server-filesystem",
    "/tmp/work"
  ]);
});

test("dispatchMcpCli add routes HTTP headers/bearer into 0600 auth vault and enforces --yes for stdio", async () => {
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const rpc: McpCliRpc = {
    async call<T>(method: string, params?: Record<string, unknown>) {
      calls.push({ method, params });
      if (method === "user.mcp.save") {
        return { id: "umcp_1", name: params?.name, transport: params?.transport, url: params?.url, enabled: true } as T;
      }
      return { ok: true } as T;
    }
  };

  // HTTP with Authorization header + custom header + bearerTokenEnvVar
  const io1 = createIo();
  const code1 = await dispatchMcpCli(
    [
      "add",
      "linear",
      "https://mcp.linear.app/mcp",
      "--bearer-token-env-var",
      "LINEAR_API_KEY",
      "--header",
      "Authorization: Bearer secret_tok",
      "--header",
      "X-Workspace=eng"
    ],
    rpc,
    io1.io
  );
  assert.equal(code1, 0);
  assert.equal(calls[0].method, "user.mcp.save");
  assert.equal(calls[0].params?.bearerTokenEnvVar, "LINEAR_API_KEY");
  assert.deepEqual(calls[0].params?.headerKeys, ["X-Workspace"]);
  // Secret MUST NOT be passed in user.mcp.save; only in mcp.auth.save!
  assert.equal(JSON.stringify(calls[0].params).includes("secret_tok"), false);
  assert.equal(calls[1].method, "mcp.auth.save");
  assert.equal(calls[1].params?.bearerToken, "secret_tok");
  assert.deepEqual(calls[1].params?.headers, { "X-Workspace": "eng" });

  // Stdio without --yes MUST fail closed!
  const io2 = createIo();
  await assert.rejects(
    dispatchMcpCli(["add", "fs", "--", "npx", "-y", "@modelcontextprotocol/server-filesystem", "/tmp"], rpc, io2.io),
    /--yes/
  );
});

test("dispatchMcpCli handles list, remove, sync, search, and grants subcommands", async () => {
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const rpc: McpCliRpc = {
    async call<T>(method: string, params?: Record<string, unknown>) {
      calls.push({ method, params });
      if (method === "user.mcp.list") {
        return {
          servers: [{ id: "umcp_fig", name: "Figma", transport: "http", url: "https://mcp.figma.com/mcp", enabled: true }],
          auth: { umcp_fig: { hasOAuthToken: true, envKeys: [] } },
          runtime: { umcp_fig: { state: "connected", toolCount: 12 } }
        } as T;
      }
      if (method === "user.mcp.delete") return { deleted: true } as T;
      if (method === "mcp.external.discover") {
        return {
          items: [
            { editor: "codex", editorLabel: "Codex", configPath: "/home/.codex/config.toml", serverName: "github", transport: "http", alreadyConfigured: false },
            { editor: "cursor", editorLabel: "Cursor", configPath: "/home/.cursor/mcp.json", serverName: "figma", transport: "http", alreadyConfigured: true }
          ]
        } as T;
      }
      if (method === "mcp.external.import") {
        return {
          imported: [{ server: { id: "umcp_gh", name: "github", transport: "http", enabled: true }, migratedSecrets: 1 }],
          errors: []
        } as T;
      }
      if (method === "mcp.registry.search") {
        return { items: [{ id: "r1", name: "io.github/github-mcp", transport: "http", installInput: "https://api.githubcopilot.com/mcp/" }] } as T;
      }
      if (method === "mcp.grants.list") {
        return { grants: [{ id: "mg_1", serverName: "GitHub", serverKey: "bot//umcp_gh", scopeKind: "server-readonly", createdAt: 1 }] } as T;
      }
      if (method === "mcp.grants.revoke") return { revoked: true } as T;
      if (method === "mcp.auth.autoDetect") {
        return { resolved: true, source: "git-credential", label: "自动复用本机系统钥匙串 Git 凭证 (hwx-1)", accountLabel: "hwx-1 (Git Keychain)" } as T;
      }
      return {} as T;
    }
  };

  const loginIo = createIo();
  assert.equal(await dispatchMcpCli(["login", "github"], rpc, loginIo.io), 0);
  assert.match(loginIo.out.join("\n"), /Git 凭证.*hwx-1/);

  const listIo = createIo();
  assert.equal(await dispatchMcpCli(["list"], rpc, listIo.io), 0);
  assert.match(listIo.out.join("\n"), /Figma.*connected\(12 tools\).*auth=oauth/);

  const rmIo = createIo();
  assert.equal(await dispatchMcpCli(["remove", "figma"], rpc, rmIo.io), 0);
  assert.equal(calls.at(-1)?.method, "user.mcp.delete");
  assert.equal(calls.at(-1)?.params?.id, "umcp_fig");

  const syncIo = createIo();
  assert.equal(await dispatchMcpCli(["sync", "--apply", "--editor", "codex"], rpc, syncIo.io), 0);
  assert.equal(calls.at(-1)?.method, "mcp.external.import");
  assert.deepEqual(calls.at(-1)?.params?.items, [{ configPath: "/home/.codex/config.toml", serverName: "github" }]);

  const searchIo = createIo();
  assert.equal(await dispatchMcpCli(["search", "github"], rpc, searchIo.io), 0);
  assert.match(searchIo.out.join("\n"), /io\.github\/github-mcp/);

  const grantsIo = createIo();
  assert.equal(await dispatchMcpCli(["grants"], rpc, grantsIo.io), 0);
  assert.match(grantsIo.out.join("\n"), /mg_1.*GitHub.*server-readonly/);

  const revokeIo = createIo();
  assert.equal(await dispatchMcpCli(["grants", "--revoke", "mg_1"], rpc, revokeIo.io), 0);
  assert.equal(calls.at(-1)?.method, "mcp.grants.revoke");
  assert.equal(calls.at(-1)?.params?.id, "mg_1");
});
