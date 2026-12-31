import { execFileSync } from "node:child_process";
import { posix as path } from "node:path";
import { stripVTControlCharacters } from "node:util";

/** Probe only this engine's detached macOS process group. No arguments,
 * environment, unrelated process list or process metadata leave this module. */
function processGroup(pid: number) {
  if (process.platform !== "darwin") return "";
  return execFileSync("/bin/ps", ["-x", "-g", String(pid), "-o", "pid=,ppid=,pgid=,stat=,etime=,comm="],
    { encoding: "utf8", timeout: 500, maxBuffer: 64_000, stdio: ["ignore", "pipe", "ignore"] });
}

/** macOS sometimes reports the relative exec path in ps. Ask only about
 * the already-verified descendant, never every process or every open file. */
function executableFiles(pid: number) {
  if (process.platform !== "darwin") return "";
  try {
    return execFileSync("/usr/sbin/lsof", ["-nP", "-a", "-p", String(pid), "-d", "cwd,txt", "-Fpfn0"],
      { encoding: "utf8", timeout: 600, maxBuffer: 256_000, stdio: ["ignore", "pipe", "ignore"] });
  } catch { return ""; }
}

// macOS aliases /tmp to /private/tmp. Do not resolve arbitrary symlinks or
// accept a matching suffix in another checkout.
const macPath = (value: string) => value.replace(/^\/tmp\//u, "/private/tmp/");

function launchPaths(logged: string, workspace: string) {
  const binary = logged.startsWith("./target/") ? logged.slice(2) : logged;
  if (!/\/(?:release|debug)\/[\w.-]+$/u.test(binary) || /(?:^|\/)\.{1,2}(?:\/|$)/u.test(binary)) return;
  if (path.isAbsolute(binary)) return [macPath(binary)];
  if (!path.isAbsolute(workspace) || !/^target\/(?:release|debug)\/[\w.-]+$/u.test(binary)) return;
  return [path.join(workspace, binary), path.join(workspace, "apps/desktop/src-tauri", binary)].map(macPath);
}

function relativeExecutable(pid: number, comm: string, paths: string[], files: string) {
  // Use NUL-delimited lsof fields. The first text entry is the main image.
  // A later mapped library cannot substitute for the executable.
  const info = /^p(\d+)\0\nfcwd\0n([^\0]+)\0\nftxt\0n([^\0]+)\0/u.exec(files);
  if (!info || Number(info[1]) !== pid || !path.isAbsolute(info[2])) return false;
  const image = macPath(info[3]);
  return paths.includes(image) && macPath(path.join(info[2], comm)) === image;
}

/** Cargo prints Running before it knows if the program survives startup.
 * Require the exact binary to be a live, stable descendant of this job.
 * This proves process launch only. Visual acceptance remains independent. */
export function nativeLaunchObserved(pid: number, tail: string, workspace: string, probe = processGroup, files = executableFiles) {
  const log = stripVTControlCharacters(tail);
  // Select first, validate second. A newer failed or unrecognized launch
  // must invalidate even a still-running binary from an earlier build.
  const launch = Array.from(log.matchAll(/^[ \t]*Running[ \t]+(?:\x60|(?:Before)?DevCommand\b).*$/gmu)).at(-1);
  if (!launch || !/Running DevCommand \(\x60cargo\s+run\b|Finished\s+.*profile\b/u.test(log.slice(0, launch.index))) return false;
  const binary = /^[ \t]*Running[ \t]+\x60([^\x60]+)\x60[ \t]*$/u.exec(launch[0])?.[1];
  const paths = binary && launchPaths(binary, workspace);
  if (!paths) return false;
  const startup = log.slice(launch.index);
  if (/panicked at|^error:|process didn't exit successfully/imu.test(startup) ||
      /outside of Vite serving allow list|error when starting dev server/iu.test(startup) ||
      /\[engine\]\s*(?:(?:启动|自动重启)失败|进程退出:\s*code=(?:None|Some\(-?[1-9]\d*\)))/u.test(startup)) return false;
  const parents = new Map<number, number>();
  let app = 0;
  let comm = "";
  for (const line of probe(pid).split("\n")) {
    const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([IRS]\S*)\s+([\d:-]+)\s+(.+)$/u.exec(line);
    if (!row || Number(row[3]) !== pid) continue;
    const child = Number(row[1]);
    parents.set(child, Number(row[2]));
    if (child === pid || /^00:0[01]$/u.test(row[5])) continue;
    if (!launchPaths(row[6], workspace)?.some(candidate => paths.includes(candidate))) continue;
    app = child;
    comm = row[6];
  }
  const child = app;
  while (app && app !== pid && parents.has(app)) {
    const parent = parents.get(app)!;
    parents.delete(app);
    app = parent;
  }
  if (app !== pid || parents.get(pid) !== process.pid) return false;
  return path.isAbsolute(comm) || relativeExecutable(child, comm, paths, files(child));
}
