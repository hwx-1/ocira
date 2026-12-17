// Run *trusted* local source checkouts with the same driver. Not a sandbox for untrusted code.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { compareFixturePasses, fixturePasses } from "./execution-eval.mjs";

const driver = fileURLToPath(new URL("./task-performance.mjs", import.meta.url));
const roles = ["baseline", "candidate"];
const targets = ["packages/agent-daemon/src", "packages/protocol-sdk/src", "pnpm-lock.yaml"];
function check(valid) {
  if (!valid) throw new Error("Pair unavailable");
}

// A fresh process for each arm. The 2nd suite reuses the process, not another arm's fixture files.
function isolatedEnv(home) {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => /^(path|systemroot|windir|comspec|pathext|systemdrive|ld_library_path|lang|lc_all|tz)$/i.test(key)));
  return { ...env, HOME:home, USERPROFILE:home, TMPDIR:home, TEMP:home, TMP:home,
    MYAGENT_HOME:home, GIT_TERMINAL_PROMPT:"0", GIT_CONFIG_NOSYSTEM:"1", GIT_CONFIG_GLOBAL:join(home,".gitconfig") };
}

function version(cwd, env) {
  const git = (...args) => execFileSync("git", ["-c","core.fsmonitor=false", ...args], {
    cwd, env, encoding:"utf8", stdio:["ignore","pipe","pipe"], timeout:15_000, maxBuffer: 256*1024
  }).trim();
  check(realpathSync(git("rev-parse","--show-toplevel")) === cwd);
  check(!git("status","--porcelain=v1","--untracked-files=all","--",...targets));
  const revision = git("rev-parse","HEAD");
  const trees = targets.map(t => git("rev-parse","HEAD:"+t));
  check([revision, ...trees].every(id => /^(?:[\da-f]{40}|[\da-f]{64})$/.test(id)));
  return { revision, sources: createHash("sha256").update(trees.join(":")).digest("hex") };
}

function runWorker(cwd) {
  const home = mkdtempSync(join(tmpdir(), "ocira-eval-home-"));
  try {
    const env = isolatedEnv(home);
    const before = version(cwd, env);
    const worker = spawnSync(process.execPath, [driver, "--eval", "--repeat", "2"], {
      cwd, env, encoding:"utf8", timeout: 120_000, maxBuffer:256*1024, stdio:["ignore","pipe","pipe"]
    });
    check(worker.status === 0 && !worker.error);
    const after = version(cwd, env);
    check(before.revision === after.revision && before.sources === after.sources);
    return { version: before, report: JSON.parse(worker.stdout) };
  } finally {
    rmSync(home, { recursive:true, force:true });
  }
}

export function runPairs(roots, rounds, worker = runWorker) {
  check(Number.isInteger(rounds) && rounds >= 2 && rounds <= 30 && rounds % 2 === 0);
  const pairs = [], versions = {}, runs = [];
  let profile;
  // Warm up both checkouts once. Use alternating AB/BA order thereafter.
  for (let round = 0; round <= rounds; round++) {
    const pair = {};
    for (const arm of round && round % 2 === 0 ? [...roles].reverse() : roles) {
      const { version: current, report } = worker(roots[arm]);
      const pass = fixturePasses(report);
      profile ??= pass.profile;
      versions[arm] ??= current;
      check(pass.profile === profile && versions[arm].revision === current.revision && versions[arm].sources === current.sources);
      if (round) {
        // Do not persist raw child stdout or non-allow-listed fields, including error strings.
        pair[arm] = report;
        runs.push({ arm, round, firstPass:pass.firstPass, secondPass:pass.secondPass });
      }
    }
    if (round) pairs.push(pair);
  }
  return { schema: "ocira-offline-pair-v1", kind: "offline", profile, versions, rounds, warmupPairs:1,
    sameSources:versions.baseline.sources === versions.candidate.sources, runs,
    firstPass:compareFixturePasses(pairs,"firstPass"), secondPass:compareFixturePasses(pairs,"secondPass") };
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: {
      baseline: { type:"string" }, candidate: { type:"string" }, rounds: { type:"string", default:"2" }
    } });
    check(/^(?:[2468]|1[02468]|2[02468]|30)$/.test(values.rounds));
    const roots = Object.fromEntries(roles.map(role => [role, realpathSync(values[role])]));
    check(roots.baseline !== roots.candidate);
    console.log(JSON.stringify(runPairs(roots, Number(values.rounds))));
  } catch {
    // Failure of either arm invalidates the comparison. Never echo a child error, caller's path or raw payload.
    console.error("对照结果不可用。请指定两个不同且源码干净的可信本地仓库 --baseline/--candidate，轮数 --rounds 为 2 至 30 的偶数；核对 Node、依赖和两版独立断言。");
    process.exitCode = 1;
  }
}
