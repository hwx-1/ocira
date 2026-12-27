import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Only for fixed, first-party adapter sources (or test fixtures). Never compile the plugin itself in the host. */
export function prepareAdapter(source: string, embedded?: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-adapter-"));
  const entry = path.join(root, "adapter.mjs");
  const cleanup = () => fs.rmSync(root, { force: true, recursive: true });
  try {
    if (embedded) fs.writeFileSync(entry, embedded, { flag: "wx", mode: 0o600 });
    else {
      // The development loader and its transpiler must not be exposed to plugin code.
      const requireDev = createRequire(createRequire(import.meta.url).resolve("tsx"));
      requireDev("esbuild").buildSync({ entryPoints: [source], bundle: true, platform: "node", format: "esm", outfile: entry });
    }
    return { entry, cleanup };
  } catch (error) { cleanup(); throw error; }
}
