// Darwin's node-pty prebuild starts a separate executable. Some package
// managers install it as a data file. Provision it once, never during a task.
import { constants, accessSync, chmodSync, copyFileSync, lstatSync, realpathSync, renameSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

if (process.platform === "darwin") {
  const root = realpathSync(dirname(createRequire(import.meta.url).resolve("node-pty/package.json")));
  const helper = join(root, "prebuilds", "darwin-" + process.arch, "spawn-helper");
  const stat = lstatSync(helper, { throwIfNoEntry: false });
  // Source builds use build/Release and prepare their own executable.
  if (stat?.isFile() && realpathSync(helper) === helper && !(stat.mode & 0o100)) {
    // Materialize a private copy so chmod cannot affect the pnpm store or
    // another project's hard-linked dependency.
    const sibling = helper + "." + randomUUID();
    try {
      copyFileSync(helper, sibling, constants.COPYFILE_EXCL);
      chmodSync(sibling, (stat.mode & 0o644) | 0o100);
      renameSync(sibling, helper);
      accessSync(helper, constants.X_OK);
    } finally {
      rmSync(sibling, { force: true });
    }
  }
}
