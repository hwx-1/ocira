// Static coverage, not a native build or a device test. See docs/mobile-parity.md.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkMetroSources, iosAdditionalRoutes, iosGroupRoutes, isLocalRoute, sharedPrefix } from "./metro-sources.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = path => readFileSync(path, "utf8");
const json = path => JSON.parse(read(path));
const shared = join(root, "packages/mobile-shared");
const web = join(root, "apps/harmony/web");
const sources = (base, dir) => readdirSync(join(base, dir), { recursive: true })
  .filter(file => /\.[jt]sx?$/.test(file) && !file.endsWith(".d.ts"))
  .map(file => dir + "/" + file.replaceAll("\\", "/")).sort();
const routes = sources(shared, "app");
const layouts = routes.filter(file => file.endsWith("/_layout.tsx"));
const doc = read(join(root, "docs/mobile-parity.md"));
const documented = [...doc.matchAll(/^\| [A-Z]\d\d \| `(app\/[^\x60]+)` \|/gm)].map(match => match[1]);
assert.deepEqual(documented.sort(), routes, "Update the route matrix for the shared app");
const iosRoutes = [...routes, ...iosAdditionalRoutes].sort();
for (const path of [...iosGroupRoutes, ...iosAdditionalRoutes]) {
  assert(doc.includes("`apps/ios/" + path + "`"), "Document iOS route " + path);
}

const platforms = ["ios", "android"];
for (const platform of platforms) {
  const app = join(root, "apps", platform);
  const config = json(join(app, "app.json")).expo;
  assert.deepEqual(config.platforms, [platform]);
  assert(config[platform] && !config[platform === "ios" ? "android" : "ios"]);
  assert.equal(json(join(app, "package.json")).main, "expo-router/entry");
  const expected = platform === "ios" ? iosRoutes : routes;
  assert.deepEqual(sources(app, "app"), expected, platform + ": route mismatch");
  for (const route of expected) {
    const entry = read(join(app, route));
    if (isLocalRoute(platform, route)) {
      assert.match(entry, /export default function\s+\w+\s*\(/, platform + ": missing local screen " + route);
      assert(!entry.includes("@shared/app/"), platform + ": unexpected shared route " + route);
    } else assert(entry.includes('"@shared/' + route.slice(0, -4) + '"'), platform + ": wrong screen " + route);
  }
}
const entry = ["main.tsx", "router.tsx"].map(file => read(join(web, "src", file))).join("\n");
const linked = [...entry.matchAll(/^import\s+\w+\s+from\s+["']@shared\/(app\/[^"']+)["']/gm)]
  .map(match => match[1] + ".tsx");
assert.deepEqual(linked.sort(), routes, "Harmony must import all and only the shared routes");
console.log(`Routes: ${routes.length - layouts.length} common screens, ${layouts.length} layouts, ${iosAdditionalRoutes.length} additional iOS screens.`);

const dir = process.argv[2];
if (!dir) {
  console.log("No export directory: skipped Metro and Harmony bundle coverage.");
} else {
  const inventory = new Set([...routes, ...sources(shared, "src").filter(file => file.endsWith(".tsx"))]);
  // The two Metro builds and the offline renderer must use the same business
  // modules. Type-only and unused modules need not be in the runtime bundle.
  const maps = new Map();
  for (const platform of platforms) {
    const base = join(dir, platform);
    const bundle = json(join(base, "metadata.json")).fileMetadata[platform].bundle;
    const map = json(join(base, bundle + ".map"));
    maps.set(platform, map);
    for (const name of map.sources) {
      if (name.startsWith(sharedPrefix + "src/") && name !== sharedPrefix + "src/notifications/expo-push.ts") {
        inventory.add(name.slice(sharedPrefix.length));
      }
    }
  }
  for (const [platform, map] of maps) {
    const local = sources(join(root, "apps", platform), "src");
    const extras = platform === "ios" ? iosAdditionalRoutes : [];
    checkMetroSources(root, platform, new Set([...inventory, ...extras, ...local, "src/notifications/expo-push.ts"]), map);
    console.log(platform + ": checked route entries, " + local.length + " platform modules and shared sources.");
  }

  const meta = json(join(dir, "harmony.json"));
  const app = Object.values(meta.outputs).find(output => output.entryPoint === "src/main.tsx");
  assert(app, "Missing Harmony app entry");
  const prefix = "../" + sharedPrefix;
  for (const file of [...inventory, "src/notifications/push-platform.ts"]) {
    const local = existsSync(join(web, file));
    const name = local ? file : prefix + file;
    // esbuild folds the tab layout's pure re-export into AppTabs.
    if (file === "app/(tabs)/_layout.tsx") {
      assert(meta.inputs[name]?.imports.some(i => i.path === prefix + "src/navigation/AppTabs.tsx"));
    } else {
      assert(app.inputs[name]?.bytesInOutput > 0, "Harmony: missing " + file);
    }
    assert.equal(meta.inputs[name].bytes, readFileSync(join(local ? web : shared, file)).length, "Harmony: stale " + file);
  }
  const adapters = new Set();
  for (const [file, source] of Object.entries(meta.inputs)) {
    assert(!file.startsWith(prefix + "node_modules/") && !file.startsWith(prefix + "src/notifications/expo-push"),
      "Harmony: unexpected dependency " + file);
    assert(!/^(?:\.\.\/)+(?:apps\/)?(?:ios|android)\//.test(file), "Harmony: foreign app " + file);
    if (!file.startsWith(prefix)) continue;
    for (const { original, path } of source.imports) {
      if (!/^(?:expo[-/]|react-native(?:-|$)|@react-native-|lucide-react-native$)/.test(original)) continue;
      const expected = original === "lucide-react-native" ? "node_modules/lucide-react/" : "src/";
      assert(path.startsWith(expected), "Harmony: unmapped " + original + " in " + file);
      adapters.add(original);
    }
  }
  assert(adapters.size, "Missing Harmony import details");
  console.log(`Harmony: checked ${inventory.size} shared paths and ${adapters.size} mapped import names.`);
}
