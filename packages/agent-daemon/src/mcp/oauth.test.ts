import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-mcp-oauth-"));
let McpManager: typeof import("./registry.js").McpManager;
let oauth: typeof import("./oauth.js");
let oauthStore: typeof import("./oauth-store.js");

beforeAll(async () => {
  vi.stubEnv("MYAGENT_HOME", home);
  ({ McpManager } = await import("./registry.js"));
  oauth = await import("./oauth.js");
  oauthStore = await import("./oauth-store.js");
});

afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("Native MCP OAuth 2.1 + PKCE + Credential Vault", () => {
  it("runs full OAuth 2.1 discovery (path-inserted RFC 8414) -> DCR -> browser callback -> PKCE -> tool call -> silent refresh", async () => {
    let base = "";
    const registeredClients = new Map<string, string>();
    const pendingCodes = new Map<string, { challenge: string; clientId: string; redirectUri: string }>();
    let validToken = "tok_initial_1";
    let refreshCount = 0;

    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            resource: `${base}/mcp`,
            authorization_servers: [`${base}/tenant`],
            scopes_supported: ["mcp:connect"]
          })
        );
        return;
      }
      if (url.pathname === "/.well-known/oauth-authorization-server/tenant") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            issuer: `${base}/tenant`,
            authorization_endpoint: `${base}/oauth/authorize`,
            token_endpoint: `${base}/oauth/token`,
            registration_endpoint: `${base}/oauth/register`,
            code_challenge_methods_supported: ["S256"]
          })
        );
        return;
      }
      if (url.pathname === "/oauth/register" && req.method === "POST") {
        let body = "";
        for await (const chunk of req) body += String(chunk);
        const parsed = JSON.parse(body) as { redirect_uris?: string[] };
        const clientId = "ocira_dcr_" + (registeredClients.size + 1);
        registeredClients.set(clientId, parsed.redirect_uris?.[0] ?? "");
        res.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({ client_id: clientId }));
        return;
      }
      if (url.pathname === "/oauth/authorize") {
        const clientId = url.searchParams.get("client_id") ?? "";
        const redirectUri = url.searchParams.get("redirect_uri") ?? "";
        const state = url.searchParams.get("state") ?? "";
        const challenge = url.searchParams.get("code_challenge") ?? "";
        expect(url.searchParams.get("code_challenge_method")).toBe("S256");
        expect(registeredClients.get(clientId)).toBe(redirectUri);
        const code = "auth_code_123";
        pendingCodes.set(code, { challenge, clientId, redirectUri });
        const cb = new URL(redirectUri);
        cb.searchParams.set("code", code);
        cb.searchParams.set("state", state);
        res.writeHead(302, { Location: cb.href }).end();
        return;
      }
      if (url.pathname === "/oauth/token" && req.method === "POST") {
        let body = "";
        for await (const chunk of req) body += String(chunk);
        const form = new URLSearchParams(body);
        const grantType = form.get("grant_type");
        if (grantType === "authorization_code") {
          const entry = pendingCodes.get(form.get("code") ?? "");
          expect(entry).toBeDefined();
          const verifier = form.get("code_verifier") ?? "";
          const computed = createHash("sha256").update(verifier).digest("base64url");
          expect(computed).toBe(entry!.challenge);
          res.writeHead(200, { "Content-Type": "application/json" }).end(
            JSON.stringify({
              access_token: validToken,
              refresh_token: "rt_secret_1",
              token_type: "Bearer",
              expires_in: 3600
            })
          );
          return;
        }
        if (grantType === "refresh_token") {
          expect(form.get("refresh_token")).toBe("rt_secret_1");
          refreshCount += 1;
          validToken = `tok_refreshed_${refreshCount}`;
          res.writeHead(200, { "Content-Type": "application/json" }).end(
            JSON.stringify({
              access_token: validToken,
              refresh_token: "rt_secret_1",
              token_type: "Bearer",
              expires_in: 3600
            })
          );
          return;
        }
        res.writeHead(400).end();
        return;
      }
      if (url.pathname === "/mcp") {
        if (req.method === "DELETE") return void res.writeHead(204).end();
        if (req.headers.authorization !== `Bearer ${validToken}`) {
          res
            .writeHead(401, {
              "WWW-Authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="mcp:connect"`
            })
            .end("unauthorized");
          return;
        }
        let body = "";
        for await (const chunk of req) body += String(chunk);
        const { id, method, params } = JSON.parse(body);
        if (!id) return void res.writeHead(202).end();
        const result =
          method === "initialize"
            ? { protocolVersion: "2025-06-18" }
            : method === "tools/list"
              ? { tools: [{ name: "use_figma", inputSchema: { type: "object", properties: { name: { type: "string" } } } }] }
              : { content: [{ type: "text", text: `created:${params.arguments.name}` }] };
        res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "sess-1" }).end(
          JSON.stringify({ jsonrpc: "2.0", id, result })
        );
        return;
      }
      res.writeHead(404).end();
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const mcpUrl = `${base}/mcp`;

    const openedUrls: string[] = [];
    const openBrowser = async (authUrl: string) => {
      openedUrls.push(authUrl);
      // Simulate user's browser following the OAuth consent redirect to the loopback callback.
      const consent = await fetch(authUrl, { redirect: "manual" });
      expect(consent.status).toBe(302);
      const callbackUrl = consent.headers.get("location")!;
      const done = await fetch(callbackUrl);
      expect(done.status).toBe(200);
      expect(await done.text()).toContain("授权成功");
    };

    const manager = new McpManager(async () => true);
    try {
      // 1. First connection triggers OAuth 2.1 browser flow, saves token, and runs tool.
      const tools = await manager.startServer({
        pluginId: "oauth-test",
        name: "Figma",
        url: mcpUrl,
        useAuthStore: true,
        openBrowser
      });
      expect(openedUrls).toHaveLength(1);
      expect(tools.map((t) => t.name)).toEqual(["use_figma"]);
      const callResult = await manager.callTool(tools[0].qualifiedId, { name: "Orica Color" });
      expect(callResult.content[0].text).toBe("created:Orica Color");

      // Vault file must exist with 0600 permissions and status view must never leak the raw token.
      const vaultFile = path.join(home, "mcp-auth.json");
      expect(fs.existsSync(vaultFile)).toBe(true);
      expect(fs.statSync(vaultFile).mode & 0o777).toBe(0o600);
      const status = oauthStore.getMcpAuthStatus(oauthStore.mcpAuthKey({ url: mcpUrl }));
      expect(status.hasOAuthToken).toBe(true);
      expect(status.oauthExpired).toBe(false);
      expect(JSON.stringify(status)).not.toContain(validToken);

      // 2. Subsequent connection reuses persisted token with ZERO browser popups.
      manager.stopServer("oauth-test");
      const toolsAgain = await manager.startServer({
        pluginId: "oauth-test",
        name: "Figma",
        url: mcpUrl,
        useAuthStore: true,
        openBrowser
      });
      expect(openedUrls).toHaveLength(1);
      expect(toolsAgain.map((t) => t.name)).toEqual(["use_figma"]);

      // 3. When server invalidates the old access token, client refreshes silently via refresh_token!
      manager.stopServer("oauth-test");
      validToken = "tok_invalidated_force_refresh";
      const toolsRefreshed = await manager.startServer({
        pluginId: "oauth-test",
        name: "Figma",
        url: mcpUrl,
        useAuthStore: true,
        openBrowser
      });
      expect(refreshCount).toBe(1);
      expect(openedUrls).toHaveLength(1);
      expect(toolsRefreshed.map((t) => t.name)).toEqual(["use_figma"]);
    } finally {
      manager.shutdown();
      server.closeAllConnections();
      server.close();
    }
  });

  it("replaces the credential mode only on explicit save and preserves a working record on invalid input", () => {
    const key = oauthStore.mcpAuthKey({ url: "https://example.invalid/mcp" });
    oauthStore.saveMcpStaticCredentials(key, { clientId: "one", clientSecret: "old", bearerToken: "prior" });
    oauthStore.saveMcpOAuthTokens(key, { accessToken: "old-token", refreshToken: "old-refresh" });
    const before = oauthStore.readMcpAuthRecord(key);
    expect(() => oauthStore.saveMcpStaticCredentials(key, { replaceHttpAuth: true, bearerToken: "bad\nvalue" })).toThrow();
    expect(oauthStore.readMcpAuthRecord(key)).toEqual(before);
    const result = oauthStore.saveMcpStaticCredentials(key, { replaceHttpAuth: true, clientId: "another" });
    expect(result).toMatchObject({ hasBearerToken: false, hasClientId: true, hasOAuthToken: false });
    expect(oauthStore.readMcpAuthRecord(key)).toEqual({ clientId: "another", updatedAt: expect.any(Number) });
    expect(() => oauthStore.saveMcpStaticCredentials("server:local", { replaceHttpAuth: true, clientId: "x" })).toThrow();
  });

  it("stores static Bearer tokens & env vars in 0600 vault and exposes only masked status", () => {
    const urlKey = oauthStore.mcpAuthKey({ url: "https://api.githubcopilot.com/mcp/" });
    const status = oauthStore.saveMcpStaticCredentials(urlKey, {
      bearerToken: "ghp_1234567890abcdefghijklmnop9999"
    });
    expect(status.hasBearerToken).toBe(true);
    expect(status.bearerHint).toBe("••••9999");
    expect(JSON.stringify(status)).not.toContain("ghp_");

    const resolved = oauthStore.resolveMcpHttpAuth("https://api.githubcopilot.com/mcp/");
    expect(resolved.authorization).toBe("Bearer ghp_1234567890abcdefghijklmnop9999");

    const envKey = oauthStore.mcpAuthKey({ serverId: "bmcp_amap1" });
    const envStatus = oauthStore.saveMcpStaticCredentials(envKey, {
      env: { AMAP_MAPS_API_KEY: "secret-amap-key" }
    });
    expect(envStatus.envKeys).toEqual(["AMAP_MAPS_API_KEY"]);
    expect(oauthStore.resolveMcpStdioEnv("bmcp_amap1")).toEqual({ AMAP_MAPS_API_KEY: "secret-amap-key" });
    expect(() =>
      oauthStore.saveMcpStaticCredentials(envKey, { env: { PATH: "/evil" } })
    ).toThrow(/受限环境变量/);

    expect(oauthStore.clearMcpAuth(urlKey)).toBe(true);
    expect(oauthStore.getMcpAuthStatus(urlKey).hasBearerToken).toBe(false);
  });

  it("supports multi-account switching, safe custom HTTP headers, bearerTokenEnvVar, and declarative config values", () => {
    const key = oauthStore.mcpAuthKey({ url: "https://multi.example.test/mcp" });
    oauthStore.saveMcpAccount(key, { id: "work", label: "Work", identity: "dev@work.io", bearerToken: "tok_work" });
    oauthStore.saveMcpAccount(key, { id: "personal", label: "Personal", identity: "me@home.io", bearerToken: "tok_personal", activate: false });

    expect(oauthStore.listMcpAccounts(key).map((a) => a.id).sort()).toEqual(["personal", "work"]);
    expect(oauthStore.resolveMcpHttpAuth("https://multi.example.test/mcp").authorization).toBe("Bearer tok_work");

    oauthStore.selectMcpAccount(key, "personal");
    expect(oauthStore.resolveMcpHttpAuth("https://multi.example.test/mcp").authorization).toBe("Bearer tok_personal");
    // Explicit accountId override works independently of activeAccountId.
    expect(oauthStore.resolveMcpHttpAuth("https://multi.example.test/mcp", undefined, { accountId: "work" }).authorization).toBe("Bearer tok_work");

    // Safe custom headers + forbidden header guard + config values
    const status = oauthStore.saveMcpStaticCredentials(key, {
      headers: { "X-Workspace-Id": "ws-42" },
      config: { region: "us-west" }
    });
    expect(status.headerKeys).toEqual(["X-Workspace-Id"]);
    expect(status.configKeys).toEqual(["region"]);
    expect(oauthStore.resolveMcpHttpAuth("https://multi.example.test/mcp").headers).toEqual({ "X-Workspace-Id": "ws-42" });
    expect(oauthStore.readMcpConfigValues(key)).toEqual({ region: "us-west" });
    expect(() => oauthStore.saveMcpStaticCredentials(key, { headers: { Cookie: "evil=1" } })).toThrow(/HTTP/);

    // bearerTokenEnvVar fallback when no stored account token exists
    vi.stubEnv("TEST_MCP_BEARER_VAR", "env_secret_tok");
    const envOnly = oauthStore.resolveMcpHttpAuth("https://env-only.example.test/mcp", undefined, {
      bearerTokenEnvVar: "TEST_MCP_BEARER_VAR"
    });
    expect(envOnly.authorization).toBe("Bearer env_secret_tok");

    oauthStore.removeMcpAccount(key, "personal");
    expect(oauthStore.listMcpAccounts(key).map((a) => a.id)).toEqual(["work"]);
    oauthStore.clearMcpAuth(key);
  });

  it("supports MCP 2025-11 CIMD discovery, RFC 8628 Device Flow, and live endpoint probing", async () => {
    let base = "";
    let pollCount = 0;
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/.well-known/oauth-protected-resource/cimd") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({ resource: `${base}/cimd`, authorization_servers: [`${base}/auth-cimd`], scopes_supported: ["read"] })
        );
        return;
      }
      if (url.pathname === "/.well-known/oauth-authorization-server/auth-cimd") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            issuer: `${base}/auth-cimd`,
            authorization_endpoint: `${base}/authorize`,
            token_endpoint: `${base}/token`,
            client_id_metadata_document_supported: true,
            code_challenge_methods_supported: ["S256"]
          })
        );
        return;
      }
      if (url.pathname === "/cimd") {
        res.writeHead(401, {
          "WWW-Authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/cimd"`
        }).end();
        return;
      }
      if (url.pathname === "/device/code" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            device_code: "dev_code_xyz",
            user_code: "ABCD-1234",
            verification_uri: `${base}/verify`,
            verification_uri_complete: `${base}/verify?user_code=ABCD-1234`,
            expires_in: 600,
            interval: 0.05
          })
        );
        return;
      }
      if (url.pathname === "/device/token" && req.method === "POST") {
        pollCount += 1;
        if (pollCount === 1) {
          res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "authorization_pending" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({ access_token: "gho_device_token_ok", token_type: "bearer", scope: "repo" })
        );
        return;
      }
      res.writeHead(404).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    try {
      const probe = await oauth.probeMcpEndpoint(`${base}/cimd`, AbortSignal.timeout(5000));
      expect(probe).toMatchObject({
        reachable: true,
        transport: "streamable-http",
        authMode: "oauth-cimd"
      });

      const codes: string[] = [];
      const token = await oauth.authorizeMcpDeviceFlow({
        mcpUrl: `${base}/github-device`,
        serverName: "GitHub",
        deviceAuthorizationEndpoint: `${base}/device/code`,
        tokenEndpoint: `${base}/device/token`,
        clientId: "test_client_id",
        scope: "repo",
        signal: AbortSignal.timeout(5000),
        onDeviceCode: (info) => codes.push(info.userCode)
      });
      expect(codes).toEqual(["ABCD-1234"]);
      expect(token).toBe("gho_device_token_ok");
      expect(oauthStore.resolveMcpHttpAuth(`${base}/github-device`).authorization).toBe("Bearer gho_device_token_ok");

      // Multi-account OAuth token refresh updates ONLY the targeted account without disturbing sibling accounts.
      const multiUrl = `${base}/multi-oauth`;
      const multiKey = oauthStore.mcpAuthKey({ url: multiUrl });
      oauthStore.saveMcpAccount(multiKey, {
        id: "work",
        label: "Work",
        oauth: {
          accessToken: "old_work_tok",
          refreshToken: "rt_work",
          tokenType: "Bearer",
          expiresAt: Date.now() - 60_000,
          clientId: "cid_work",
          tokenEndpoint: `${base}/device/token`
        }
      });
      oauthStore.saveMcpAccount(multiKey, {
        id: "personal",
        label: "Personal",
        activate: false,
        oauth: {
          accessToken: "personal_tok_keep",
          refreshToken: "rt_personal",
          tokenType: "Bearer",
          expiresAt: Date.now() + 3600_000,
          clientId: "cid_personal",
          tokenEndpoint: `${base}/device/token`
        }
      });
      pollCount = 1; // next POST to /device/token returns 200 with gho_device_token_ok
      const refreshedWork = await oauth.refreshMcpOAuthToken(multiUrl, AbortSignal.timeout(5000), "work");
      expect(refreshedWork).toBe("gho_device_token_ok");
      expect(oauthStore.resolveMcpHttpAuth(multiUrl, undefined, { accountId: "work" }).authorization).toBe("Bearer gho_device_token_ok");
      expect(oauthStore.resolveMcpHttpAuth(multiUrl, undefined, { accountId: "personal" }).authorization).toBe("Bearer personal_tok_keep");
      oauthStore.clearMcpAuth(multiKey);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
