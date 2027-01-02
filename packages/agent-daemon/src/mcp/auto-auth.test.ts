import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { findMainstreamMcpById } from "@myagent/protocol-sdk";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-auto-auth-"));

let autoResolveLocalMcpAuth: typeof import("./auto-auth.js").autoResolveLocalMcpAuth;
let parseDotEnvText: typeof import("./auto-auth.js").parseDotEnvText;
let authorizeMcpViaBrokerOrDevice: typeof import("./broker-oauth.js").authorizeMcpViaBrokerOrDevice;
let getMcpAuthStatus: typeof import("./oauth-store.js").getMcpAuthStatus;
let clearMcpAuth: typeof import("./oauth-store.js").clearMcpAuth;
let mcpAuthKey: typeof import("./oauth-store.js").mcpAuthKey;
let readMcpConfigValues: typeof import("./oauth-store.js").readMcpConfigValues;
let resolveMcpStdioEnv: typeof import("./oauth-store.js").resolveMcpStdioEnv;

beforeAll(async () => {
  vi.stubEnv("MYAGENT_HOME", home);
  ({ autoResolveLocalMcpAuth, parseDotEnvText } = await import("./auto-auth.js"));
  ({ authorizeMcpViaBrokerOrDevice } = await import("./broker-oauth.js"));
  ({ getMcpAuthStatus, clearMcpAuth, mcpAuthKey, readMcpConfigValues, resolveMcpStdioEnv } = await import("./oauth-store.js"));
});

afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("Zero-touch local ambient auto-auth & workspace defaults", () => {
  it("parses .env files while ignoring comments and placeholder values", () => {
    const parsed = parseDotEnvText(`
      # comment
      export GITHUB_TOKEN="ghp_realvalue123456"
      DATABASE_URL=postgresql://localhost:5432/app # inline comment
      TAVILY_API_KEY=\${TAVILY_API_KEY}
      BRAVE_API_KEY=YOUR_API_KEY_HERE
      FEISHU_APP_ID=cli_a1b2c3
      FEISHU_APP_SECRET='sec_real_999'
    `);
    expect(parsed).toEqual({
      GITHUB_TOKEN: "ghp_realvalue123456",
      DATABASE_URL: "postgresql://localhost:5432/app",
      FEISHU_APP_ID: "cli_a1b2c3",
      FEISHU_APP_SECRET: "sec_real_999"
    });
  });

  it("auto-harvests GitHub credentials from gh CLI and OS Git Keychain into 0600 vault without manual PAT entry", async () => {
    const github = findMainstreamMcpById("github")!;
    const key = mcpAuthKey({ url: github.url });
    clearMcpAuth(key, "all");

    // 1. OS Git Keychain fallback when gh CLI is unavailable
    const kc = await autoResolveLocalMcpAuth(
      github,
      { authKey: key },
      {
        readGhCliToken: async () => null,
        readGitHubKeychainToken: async () => ({ token: "ghp_keychain_secret_98765", username: "hwx-1" }),
        readEnv: () => ({}),
        readExternalEditor: async () => null
      }
    );
    expect(kc).toMatchObject({
      resolved: true,
      source: "git-credential",
      accountLabel: "hwx-1 (Git Keychain)"
    });
    expect(JSON.stringify(kc)).not.toContain("ghp_keychain_secret_98765");
    const status = getMcpAuthStatus(key);
    expect(status.hasBearerToken).toBe(true);
    expect(status.accounts?.some((a) => a.label === "hwx-1 (Git Keychain)")).toBe(true);

    // 2. gh CLI takes priority when present
    clearMcpAuth(key, "all");
    const gh = await autoResolveLocalMcpAuth(
      github,
      { authKey: key },
      {
        readGhCliToken: async () => ({ token: "gho_cli_token_12345", username: "gh CLI" }),
        readGitHubKeychainToken: async () => null,
        readEnv: () => ({}),
        readExternalEditor: async () => null
      }
    );
    expect(gh).toMatchObject({ resolved: true, source: "gh-cli" });
    expect(getMcpAuthStatus(key).hasBearerToken).toBe(true);
    clearMcpAuth(key, "all");
  });

  it("auto-harvests Feishu / Postgres credentials from workspace .env and auto-binds active workspace for Filesystem", async () => {
    const workspace = fs.mkdtempSync(path.join(home, "proj-"));
    fs.writeFileSync(
      path.join(workspace, ".env.local"),
      "FEISHU_APP_ID=cli_auto_123\nFEISHU_APP_SECRET=sec_auto_456\nDATABASE_URL=postgresql://localhost:5432/ocira\n"
    );

    const feishu = findMainstreamMcpById("feishu")!;
    const feishuKey = mcpAuthKey({ serverId: "srv_feishu" });
    const feishuRes = await autoResolveLocalMcpAuth(
      feishu,
      { authKey: feishuKey, projectPaths: [workspace] },
      { readEnv: () => ({}), readExternalEditor: async () => null }
    );
    expect(feishuRes).toMatchObject({ resolved: true, source: "dotenv" });
    expect(resolveMcpStdioEnv("srv_feishu")).toEqual({
      APP_ID: "cli_auto_123",
      APP_SECRET: "sec_auto_456"
    });

    const postgres = findMainstreamMcpById("postgres")!;
    const pgKey = mcpAuthKey({ serverId: "srv_pg" });
    const pgRes = await autoResolveLocalMcpAuth(
      postgres,
      { authKey: pgKey, projectPaths: [workspace] },
      { readEnv: () => ({}), readExternalEditor: async () => null }
    );
    expect(pgRes).toMatchObject({ resolved: true, source: "dotenv" });
    expect(resolveMcpStdioEnv("srv_pg")).toEqual({
      POSTGRES_URL: "postgresql://localhost:5432/ocira"
    });

    const fsPreset = findMainstreamMcpById("filesystem")!;
    const fsKey = mcpAuthKey({ serverId: "srv_fs" });
    const fsRes = await autoResolveLocalMcpAuth(
      fsPreset,
      { authKey: fsKey, projectPaths: [workspace] },
      { readEnv: () => ({}), readExternalEditor: async () => null }
    );
    expect(fsRes).toMatchObject({ resolved: true, source: "workspace-default", configResolved: true });
    expect(readMcpConfigValues(fsKey)).toEqual({ allowedDir: path.resolve(workspace) });
  });

  it("completes 1-click browser OAuth via Ocira Cloud-Relay MCP OAuth Broker into 0600 vault", async () => {
    let pollCount = 0;
    const openedUrls: string[] = [];
    const server = createServer(async (req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && u.pathname === "/v1/mcp-oauth/providers") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ providers: [{ id: "slack", configured: true }] }));
        return;
      }
      if (req.method === "POST" && u.pathname === "/v1/mcp-oauth/desktop-start") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          flowId: "flow_slack_test_123456",
          authorizeUrl: "https://slack.com/oauth/v2/authorize?state=abc",
          expiresIn: 300
        }));
        return;
      }
      if (req.method === "GET" && u.pathname === "/v1/mcp-oauth/desktop-poll") {
        pollCount++;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(
          pollCount === 1
            ? { status: "pending" }
            : { status: "completed", accessToken: "xoxp-broker-secret-777", accountLabel: "Acme (Slack)" }
        ));
        return;
      }
      res.writeHead(404).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const cloudUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const slack = findMainstreamMcpById("slack")!;
      const key = mcpAuthKey({ url: slack.url });
      clearMcpAuth(key, "all");
      const res = await authorizeMcpViaBrokerOrDevice({
        preset: slack,
        authKey: key,
        signal: AbortSignal.timeout(10_000),
        cloudUrl,
        pollIntervalMs: 20,
        openBrowser: (authUrl) => { openedUrls.push(authUrl); }
      });
      expect(openedUrls).toEqual(["https://slack.com/oauth/v2/authorize?state=abc"]);
      expect(res).toMatchObject({ authorized: true, source: "cloud-broker", accountLabel: "Acme (Slack)" });
      const status = getMcpAuthStatus(key);
      expect(status.hasOAuthToken).toBe(true);
      expect(status.accounts?.some((a) => a.label === "Acme (Slack)")).toBe(true);
      clearMcpAuth(key, "all");
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
