import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";

export function checkMetroSources(root, platform, inventory, map) {
  for (const file of inventory) {
    // Select from the checkout, never the export. Otherwise an outdated bundle
    // containing just the generic module could hide a missing platform override.
    const ext = extname(file);
    const stem = file.slice(0, -ext.length);
    const selected = [platform, "native"]
      .map(suffix => `${stem}.${suffix}${ext}`)
      .find(candidate => existsSync(join(root, candidate))) ?? file;
    const index = map.sources.indexOf("/" + selected);
    assert(index !== -1, platform + ": missing " + selected);
    assert(map.sourcesContent[index] === readFileSync(join(root, selected), "utf8"), platform + ": stale " + selected);
  }
}
