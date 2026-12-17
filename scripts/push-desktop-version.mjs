// Only publish the version-only commit created by auto-release-desktop.yml.
// A queued push can race the next merge even with serialized workflow runs.
import { execFileSync, spawnSync } from "node:child_process";

const git = (...args) => execFileSync("git", args, { encoding: "utf8", windowsHide: true }).trim();
const ancestor = (base, tip) => git("merge-base", base, tip) === base;
const inputs = [
  "apps/desktop/package.json", "apps/desktop/src-tauri/Cargo.lock",
  "apps/desktop/src-tauri/Cargo.toml", "apps/desktop/src-tauri/tauri.conf.json"
];
const versions = rev => git("ls-tree", rev, "--", ...inputs);
const version = process.argv[2];
const source = git("rev-parse", "HEAD^");
const bump = git("rev-parse", "HEAD");
const main = "refs/heads/main";
const tag = "refs/tags/v" + version;
const subject = "chore(release): v" + version + " [auto]";

if (!/^\d+\.\d+\.\d+$/.test(version) || source !== process.env.GITHUB_SHA ||
    git("log", "-1", "--format=%s", bump) !== subject ||
    git("diff", "--name-only", source, bump) !== inputs.join("\n")) {
  throw new Error("Unexpected desktop release commit");
}

function publish() {
  let lastTip;
  for (let attempt = 0; attempt < 3; attempt++) {
    git("fetch", "--quiet", "--no-tags", "origin", main);
    const tip = git("rev-parse", "FETCH_HEAD");
    const existing = git("ls-remote", "--refs", "origin", tag).split("\n")
      .map(line => line.split("\t")).find(([, ref]) => ref === tag)?.[0];
    if (existing) {
      // Only an actual release containing this event can satisfy a queued run.
      if (!ancestor(source, existing) || !ancestor(existing, tip) ||
          git("log", "-1", "--format=%s", existing) !== subject || versions(existing) !== versions(bump)) {
        throw new Error("The existing tag does not cover this release: " + tag);
      }
      console.log(tag + " already includes " + source);
      return;
    }
    if (tip === lastTip) throw new Error("Push refused without a new main commit");
    let candidate = bump;
    if (tip !== source) {
      if (process.env.GITHUB_EVENT_NAME !== "push" || process.env.GITHUB_REF !== main ||
          !ancestor(source, tip) || versions(tip) !== versions(source) ||
          git("log", "--first-parent", "--format=%B", source + ".." + tip).toLowerCase().includes("chore(release):")) {
        throw new Error("Review the changed release inputs or branch before publishing");
      }
      // Keep the checkout untouched. Apply only the four version edits to the newer tree.
      const tree = git("merge-tree", "--write-tree", tip, bump);
      candidate = git("commit-tree", tree, "-p", tip, "-m", subject);
      if (versions(candidate) !== versions(bump) || git("diff", "--name-only", tip, candidate) !== inputs.join("\n")) {
        throw new Error("Unexpected changes in the desktop release");
      }
    }
    const result = spawnSync("git", ["push", "--atomic", "--no-follow-tags", "origin",
      candidate + ":" + main, candidate + ":" + tag], { stdio: "inherit", windowsHide: true });
    if (result.error) throw result.error;
    if (result.status === 0) {
      console.log("Published " + tag + " at " + candidate);
      return;
    }
    lastTip = tip;
  }
  throw new Error("Desktop release could not be published after three attempts");
}

publish();
