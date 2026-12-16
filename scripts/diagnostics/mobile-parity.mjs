// Static coverage, not a native build or a device test. See docs/mobile-parity.md.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = path => readFileSync(path, "utf8");
const json = path => JSON.parse(read(path));
const mobile = join(root, "apps/mobile");
const web = join(root, "apps/harmony/web");
const sources = dir => readdirSync(join(mobile, dir), { recursive: true })
  .filter(file => /\.[jt]sx?$/.test(file))
  .map(file => dir + "/" + file.replaceAll("\\", "/")).sort();
const routes = sources("app");
const layouts = routes.filter(file => file.endsWith("/_layout.tsx"));
const components = sources("src/components");
const shared = [...routes, ...components, ...sources("src/state")];
const doc = read(join(root, "docs/mobile-parity.md"));
const documented = [...doc.matchAll(/^\| [A-Z]\d\d \| `(app\/[^\x60]+)` \|/gm)].map(match => match[1]);
assert.deepEqual(documented.sort(), routes, "Update the route matrix for the shared app");
assert.equal(json(join(mobile, "package.json")).main, "expo-router/entry");
const entry = ["main.tsx", "router.tsx"].map(file => read(join(web, "src", file))).join("\n");
const linked = [...entry.matchAll(/^import\s+\w+\s+from\s+["']\.\.\/\.\.\/\.\.\/mobile\/(app\/[^"']+)["']/gm)]
  .map(match => match[1] + ".tsx");
assert.deepEqual(linked.sort(), routes, "Harmony must import all and only the shared routes");
console.log(`Routes: ${routes.length - layouts.length} screens, ${layouts.length} layouts. Source inventory only.`);

const dir = process.argv[2];
if (!dir) {
  console.log("No export directory: skipped Metro and Harmony bundle coverage.");
} else {
  // Use Metro's own manifest rather than choosing a stale .map left by a prior export.
  const inventory = new Set(shared);
  for (const platform of ["ios", "android"]) {
    const base = join(dir, platform);
    const bundle = json(join(base, "metadata.json")).fileMetadata[platform].bundle;
    const map = json(join(base, bundle + ".map"));
    // Take the iOS bundle (not every file on disk) as the contract for runtime
    // business logic. Type-only files and platform-specific helpers may be absent.
    if (platform === "ios") {
      for (const name of map.sources) {
        if (/^\/src\/lib\/.*\.[jt]sx?$/.test(name) && !/\.(ios|native)\.[jt]sx?$/.test(name)) {
          inventory.add(name.slice(1));
        }
      }
    }
    for (const file of inventory) {
      const index = map.sources.indexOf("/" + file);
      assert(index !== -1, platform + ": missing " + file);
      assert(map.sourcesContent[index] === read(join(mobile, file)), platform + ": stale " + file);
    }
    console.log(platform + ": " + inventory.size + " shared modules in Metro map.");
  }
  const meta = json(join(dir, "harmony.json"));
  const app = Object.values(meta.outputs).find(output => output.entryPoint === "src/main.tsx");
  assert(app, "Missing Harmony app entry");
  for (const file of inventory) {
    const name = "../../mobile/" + file;
    assert(app.inputs[name]?.bytesInOutput > 0, "Harmony: missing " + file);
    assert(meta.inputs[name].bytes === readFileSync(join(mobile, file)).length, "Harmony: stale " + file);
  }
  // No Expo/RN native package should leak into the ArkWeb bundle.
  const adapters = new Set();
  for (const [file, source] of Object.entries(meta.inputs)) {
    if (!file.startsWith("../../mobile/")) continue;
    for (const { original, path } of source.imports) {
      if (!/^(?:expo[-/]|react-native(?:-|$)|@react-native-|lucide-react-native$)/.test(original)) continue;
      const expected = original === "lucide-react-native" ? "node_modules/lucide-react/" : "src/";
      assert(path.startsWith(expected), "Harmony: unmapped " + original + " in " + file);
      adapters.add(original);
    }
  }
  assert(adapters.size, "Missing Harmony import details");
  console.log(`Harmony: ${inventory.size} shared modules in JS output, ${adapters.size} mapped import names.`);
  console.log(`Checked ${components.length} components. No device behavior or native permissions checked.`);
}
