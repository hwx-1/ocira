import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const sharedPrefix = "../../packages/mobile-shared/";

export function checkMetroSources(root, platform, inventory, map) {
  const app = join(root, "apps", platform);
  const shared = join(root, "packages/mobile-shared");
  function check(name, file) {
    const index = map.sources.indexOf(name);
    assert(index !== -1, platform + ": missing " + name);
    assert(map.sourcesContent[index] === readFileSync(file, "utf8"), platform + ": stale " + name);
  }

  for (const name of map.sources) {
    assert(!name.startsWith(sharedPrefix + "node_modules/"), platform + ": shared test dependency " + name);
    assert(!/^(?:\.\.\/)+(?:apps\/)?(?:ios|android|harmony)\//.test(name), platform + ": foreign app " + name);
  }
  for (const file of inventory) {
    // Expo Router loads the app's route, which delegates to the shared page.
    // For src/ the app's implementation replaces the default altogether.
    const local = join(app, file);
    if (file.startsWith("app/")) {
      check("/" + file, local);
    } else if (existsSync(local)) {
      check("/" + file, local);
      assert(!map.sources.includes(sharedPrefix + file), platform + ": duplicate implementation " + file);
      continue;
    }
    check(sharedPrefix + file, join(shared, file));
  }
}
