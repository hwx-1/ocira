import { describe, expect, it } from "vitest";
import { parseCodexMcpTomlSections, parseSmartMcpInput } from "./mcp-smart-import.js";

describe("parseSmartMcpInput (zero-param universal MCP parser)", () => {
  it("parses JSON mcpServers envelope and separates inline secrets from plain config", () => {
    const res = parseSmartMcpInput(
      JSON.stringify({
        mcpServers: {
          github: {
            url: "https://api.githubcopilot.com/mcp/",
            headers: {
              Authorization: "Bearer ghp_secret123456",
              "X-Tenant": "acme-prod"
            }
          },
          amap: {
            command: "npx",
            args: ["-y", "@amap/amap-maps-mcp-server"],
            env: {
              AMAP_MAPS_API_KEY: "real-amap-key",
              PLACEHOLDER_KEY: "${MY_ENV_VAR}"
            }
          }
        }
      })
    );
    expect(res?.format).toBe("json");
    expect(res?.servers).toHaveLength(2);
    const [gh, amap] = res!.servers;
    expect(gh).toMatchObject({
      name: "github",
      transport: "http",
      url: "https://api.githubcopilot.com/mcp/",
      matchedPresetId: "github",
      headerKeys: ["Authorization", "X-Tenant"],
      inlineSecrets: {
        bearerToken: "ghp_secret123456",
        headers: { "X-Tenant": "acme-prod" }
      }
    });
    expect(amap).toMatchObject({
      name: "amap",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@amap/amap-maps-mcp-server"],
      matchedPresetId: "amap",
      envKeys: ["AMAP_MAPS_API_KEY", "PLACEHOLDER_KEY"],
      inlineSecrets: {
        env: { AMAP_MAPS_API_KEY: "real-amap-key" }
      }
    });
  });

  it("parses Codex TOML including nested .env, .http_headers, .env_http_headers, and bearer_token_env_var", () => {
    const toml = `
[mcp_servers.linear]
url = "https://mcp.linear.app/mcp"
bearer_token_env_var = "LINEAR_API_KEY"

[mcp_servers.linear.http_headers]
X-Workspace = "ocira"

[mcp_servers.linear.env_http_headers]
X-Region = "LINEAR_REGION"

[mcp_servers.local_git]
command = "uvx"
args = ["mcp-server-git", "--repository", "/tmp/repo"]

[mcp_servers.local_git.env]
GIT_AUTHOR_NAME = "Ocira"
`;
    const sections = parseCodexMcpTomlSections(toml);
    expect(sections.get("linear")).toMatchObject({
      url: "https://mcp.linear.app/mcp",
      bearer_token_env_var: "LINEAR_API_KEY",
      http_headers: { "X-Workspace": "ocira" },
      env_http_headers: { "X-Region": "LINEAR_REGION" }
    });
    expect(sections.get("local_git")).toMatchObject({
      command: "uvx",
      args: ["mcp-server-git", "--repository", "/tmp/repo"],
      env: { GIT_AUTHOR_NAME: "Ocira" }
    });

    const parsed = parseSmartMcpInput(toml);
    expect(parsed?.format).toBe("toml");
    expect(parsed?.servers).toHaveLength(2);
    expect(parsed?.servers[0]).toMatchObject({
      name: "linear",
      transport: "http",
      bearerTokenEnvVar: "LINEAR_API_KEY",
      headerKeys: ["X-Workspace"],
      envHeaders: { "X-Region": "LINEAR_REGION" },
      inlineSecrets: { headers: { "X-Workspace": "ocira" } }
    });
  });

  it("parses codex mcp add and claude mcp add CLI commands", () => {
    const claude = parseSmartMcpInput(
      `claude mcp add --transport http notion https://mcp.notion.com/mcp -H "X-Custom: abc"`
    );
    expect(claude?.format).toBe("claude-cli");
    expect(claude?.servers[0]).toMatchObject({
      name: "notion",
      transport: "http",
      url: "https://mcp.notion.com/mcp",
      matchedPresetId: "notion",
      inlineSecrets: { headers: { "X-Custom": "abc" } }
    });

    const codex = parseSmartMcpInput(
      `codex mcp add my-sentry --url https://mcp.sentry.dev/mcp --bearer-token-env-var SENTRY_TOKEN`
    );
    expect(codex?.format).toBe("codex-cli");
    expect(codex?.servers[0]).toMatchObject({
      name: "my-sentry",
      transport: "http",
      url: "https://mcp.sentry.dev/mcp",
      bearerTokenEnvVar: "SENTRY_TOKEN"
    });
  });

  it("parses direct URLs, npx/uvx commands, and editor deep links", () => {
    const direct = parseSmartMcpInput("https://mcp.linear.app/mcp");
    expect(direct?.format).toBe("url");
    expect(direct?.servers[0]).toMatchObject({
      name: "Linear",
      transport: "http",
      url: "https://mcp.linear.app/mcp",
      matchedPresetId: "linear"
    });

    // Plain GitHub repo URLs should NOT be captured as HTTP MCP endpoints.
    expect(parseSmartMcpInput("https://github.com/modelcontextprotocol/servers")).toBeNull();

    const npxCmd = parseSmartMcpInput("API_KEY=tok123 npx -y @playwright/mcp@latest");
    expect(npxCmd?.format).toBe("stdio-cli");
    expect(npxCmd?.servers[0]).toMatchObject({
      transport: "stdio",
      command: "npx",
      args: ["-y", "@playwright/mcp@latest"],
      matchedPresetId: "playwright",
      inlineSecrets: { env: { API_KEY: "tok123" } }
    });

    // base64('{"url":"https://mcp.figma.com/mcp"}')
    const b64Config = "eyJ1cmwiOiJodHRwczovL21jcC5maWdtYS5jb20vbWNwIn0=";
    const cursorLink = parseSmartMcpInput(`cursor://anysphere.cursor-deeplink/mcp/install?name=Figma&config=${b64Config}`);
    expect(cursorLink?.format).toBe("deeplink");
    expect(cursorLink?.servers[0]).toMatchObject({
      name: "Figma",
      transport: "http",
      url: "https://mcp.figma.com/mcp"
    });
  });
});
