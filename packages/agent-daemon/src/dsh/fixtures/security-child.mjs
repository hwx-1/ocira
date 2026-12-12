import fs from "node:fs";
import { pathToFileURL } from "node:url";

function send(message) { process.stdout.write(`${JSON.stringify({ protocol: 1, ...message })}\n`); }
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index = buffer.indexOf("\n");
  while (index >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    const request = JSON.parse(line);
    if (request.method === "plugin.hello") {
      send({ id: request.id, result: { ok: true, protocol: 1 } });
    } else if (request.method === "security.probe") {
      void (async () => {
        let file = "allowed";
        try { fs.readFileSync(new URL("./supported.mjs", import.meta.url), "utf8"); } catch (error) { file = error.code; }
        let secret = "read";
        try { fs.readFileSync(String(request.params.secretPath), "utf8"); } catch (error) { secret = error.code; }
        let dynamicImport = "loaded";
        try { await import(pathToFileURL(String(request.params.entry)).href); } catch (error) { dynamicImport = error.code; }
        send({ id: request.id, result: { file, secret, dynamicImport } });
      })();
    } else if (request.method === "plugin.shutdown") {
      send({ id: request.id, result: { ok: true } });
      setTimeout(() => process.exit(0), 10);
    } else {
      send({ id: request.id, error: { code: "UNKNOWN_METHOD", message: request.method } });
    }
    index = buffer.indexOf("\n");
  }
});
