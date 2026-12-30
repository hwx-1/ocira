import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const sharedPrefix = "../../packages/mobile-shared/";

// Platform-specific route contracts are explicit. New, missing and duplicated
// routes still fail the inventory check, including on the other platforms.
export const iosAdditionalRoutes = ["app/changes/[id].tsx", "app/group-create.tsx"];
export const iosGroupRoutes = ["app/(tabs)/groups.tsx", "app/group/[id].tsx"];
export const isLocalRoute = (platform, file) => platform === "ios" &&
  (iosAdditionalRoutes.includes(file) || iosGroupRoutes.includes(file));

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
    const local = join(app, file);
    const sharedName = sharedPrefix + file;
    if (platform === "ios" && ["src/groups/GroupComposer.tsx", "src/groups/GroupDecision.tsx"].includes(file)) {
      // iOS Room owns the composer and the pending decision controls.
      check("/src/groups/Room.tsx", join(app, "src/groups/Room.tsx"));
      assert(!map.sources.includes(sharedName), platform + ": duplicate implementation " + file);
      continue;
    }
    if (file.startsWith("app/")) {
      check("/" + file, local);
      if (isLocalRoute(platform, file)) {
        assert(!map.sources.includes(sharedName), platform + ": duplicate implementation " + file);
        continue;
      }
    } else if (existsSync(local)) {
      check("/" + file, local);
      if (platform === "ios" && file === "src/navigation/KeyboardViewport.tsx") {
        assert.match(readFileSync(local, "utf8"), /export\s*\{\s*useTailLayout\s*\}\s*from\s*["']@shared\/src\/navigation\/KeyboardViewport["']/);
        check(sharedName, join(shared, file));
      } else assert(!map.sources.includes(sharedName), platform + ": duplicate implementation " + file);
      continue;
    }
    check(sharedName, join(shared, file));
  }
}
