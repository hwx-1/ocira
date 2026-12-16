import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { expect, test } from "vitest";
import { WebSocket } from "ws";
import { startIsolatedDaemon } from "../testing/isolated-daemon.js";

test("project chat needs permission both when requested and when the asset is saved", async () => {
  const app = await startIsolatedDaemon({ env: { BOT_WEBHOOK_ENABLED: "0", SANDBOX_MODE: "workspace-write" } });
  const folder = path.join(app.workspace, "myagent-assets");
  const ignore = path.join(app.workspace, ".gitignore");
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>';
  const content = ["```svg logo.svg", svg, "```"].join("\n");
  const setPermission = (autoSaveChatAssets: boolean, mode = "workspace-write") =>
    app.rpc("settings.update", { patch: { sandbox: { mode, autoSaveChatAssets } } });

  // Change permissions only after the model receives this particular turn.
  let changeDuringReply: boolean | undefined;
  const model = createServer(async (req, res) => {
    req.resume();
    if (req.url !== "/v1/chat/completions") {
      res.writeHead(200, { "content-type": "application/json" }).end('{"data":[]}');
      return;
    }
    try {
      if (changeDuringReply !== undefined) await setPermission(changeDuringReply);
    } catch (error) {
      res.writeHead(500).end(String(error));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const choices = [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }];
    res.end("data: " + JSON.stringify({ id: "s", object: "chat.completion.chunk", model: "fixture", choices }) + "\n\ndata: [DONE]\n\n");
  });

  async function chat(label: string, change?: boolean) {
    changeDuringReply = change;
    const socket = new WebSocket("ws://127.0.0.1:" + app.port);
    let timer: NodeJS.Timeout | undefined;
    try {
      await once(socket, "open");
      await new Promise<void>((resolve, reject) => {
        timer = setTimeout(() => reject(new Error("chat timeout: " + label)), 10_000);
        socket.on("error", reject);
        socket.on("message", raw => {
          const { error, params } = JSON.parse(String(raw));
          if (error || params?.type === "chat.error") reject(new Error((error ?? params).message));
          if (params?.type === "chat.done") resolve();
        });
        socket.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "chat.send", params: {
          messages: [{ role: "user", content: label }], preferredModelId: "fixture", strict: true, projectPath: app.workspace
        } }));
      });
      expect(fs.readFileSync(ignore, "utf8")).toBe("keep\n");
    } finally {
      clearTimeout(timer);
      socket.close();
    }
  }

  try {
    model.listen(0, "127.0.0.1");
    await once(model, "listening");
    const baseUrl = "http://127.0.0.1:" + (model.address() as { port: number }).port + "/v1";
    await app.rpc("models.createLogicalModel", { id: "fixture", displayName: "Fixture", capabilities: ["tool_use", "coding"] });
    await app.rpc("models.addEndpoint", { logicalModelId: "fixture", providerType: "openai-compatible",
      baseUrl, actualModelName: "fixture", apiKey: "fixture-key" });
    fs.writeFileSync(ignore, "keep\n");
    await chat("default");
    expect(fs.existsSync(folder)).toBe(false);
    await setPermission(true, "read-only");
    await chat("read only");
    expect(fs.existsSync(folder)).toBe(false);
    await setPermission(true);
    await chat("revoked before delivery", false);
    expect(fs.existsSync(folder)).toBe(false);
    await chat("enabled after dispatch", true);
    expect(fs.existsSync(folder)).toBe(false);
    await chat("enabled throughout");
    expect(fs.readFileSync(path.join(folder, "logo.svg"), "utf8").trim()).toBe(svg);
  } finally {
    model.close();
    model.closeAllConnections();
    await app.stop();
  }
}, 45_000);
