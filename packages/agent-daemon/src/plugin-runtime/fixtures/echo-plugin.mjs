import { createPluginMain } from "../child-entry.ts";

createPluginMain(async ({ method, params, callHost }) => {
  if (method === "test.echo") return { echo: params ?? null, pid: process.pid };
  if (method === "test.read") return callHost("fs.readFile", params);
  if (method === "test.crash") {
    setTimeout(() => process.exit(17), 10);
    return { crashing: true };
  }
  if (method === "test.hang") return new Promise(() => undefined);
  throw new Error(`unknown fixture method ${method}`);
});
