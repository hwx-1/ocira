import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

interface Invocation {
  tool: string;
  args: string[];
  shorthand: boolean;
}

// Never use the package manager name alone as the identity of a check. Keep
// paths, filters and flags literal. No shell expansion, cd, redirects or dlx.
function invocation(text: string): Invocation | undefined {
  const match = /^(?:(pnpm(?:[ \t]+exec)?)[ \t]+|\.\/node_modules\/\.bin\/)(prettier|eslint|tsc|vue-tsc|vitest|jest|stylelint)[ \t]+(.+)$/u.exec(text.trim());
  if (!match) return;
  let args = match[3].trim().split(/[ \t]+/u);
  if (!args.every(arg => /^[\p{L}\p{N}_@./:+,=-]+$/u.test(arg))) return;
  if (match[2] === "prettier" && ["--write", "-w", "--check", "-c"].includes(args[0])) {
    // A separator before ordinary path operands does not change Prettier's
    // targets. Do not normalize extra flags or option-looking file names.
    const files = args.slice(args[1] === "--" ? 2 : 1);
    if (files.length && files.every(file => !file.startsWith("-"))) {
      args = [args[0] === "-w" || args[0] === "--write" ? "--write" : "--check", ...files];
    }
  }
  return { tool: match[2], args, shorthand: match[1] === "pnpm" };
}

/** Compare only workspace-local binaries with unchanged identity and identical
 * arguments. A package.json script can shadow pnpm's shorthand. The digest is
 * held in memory for this attempt and is never a substitute for exit status. */
export function localCheck(root: string, command: string, options: Record<string, unknown>) {
  if (!root || /[\r\n]/u.test(command) || options.env || options.cwd || options.workdir || options.shell) return;
  const parts = command.split("&&").map(p => p.trim());
  if (parts.length > 8 || !parts.every(p => /^(?:pnpm[ \t]|\.\/node_modules\/\.bin\/)/u.test(p))) return;
  try {
    const fd = openSync(join(root, "package.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let text: string;
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > 1024 * 1024) return;
      text = readFileSync(fd, "utf8");
    } finally { closeSync(fd); }
    const pkg = JSON.parse(text);
    const manifest = createHash("sha256").update(text).digest("hex");
    const identity = (...args: unknown[]) => createHash("sha256")
      .update(JSON.stringify([root, manifest, ...args])).digest("hex");
    const scripts = pkg.scripts ?? {};
    const keys: string[] = [];
    const labels: string[] = [];
    let formatted: string[] | undefined;
    let rechecked = false;
    // Each component of an && chain must be covered independently. In
    // particular, its exit code doesn't identify which component failed.
    for (const [index, part] of parts.entries()) {
      const call = /^pnpm[ \t]+(?:run[ \t]+)?((?:[\w.-]+:)?(?:test|lint|typecheck|type-check|check|verify|smoke)(?::[\w.-]+)*)(?:[ \t]+(--docs-only))?$/u.exec(part);
      const script = call?.[1];
      if (script && Object.hasOwn(scripts, script) && typeof scripts[script] === "string" && scripts[script].trim()) {
        // A narrower invocation cannot discharge a full check, or vice versa.
        const scope = call?.[2];
        keys.push(identity("script", script, scope));
        labels.push("pnpm " + script);
        if (formatted && !scope && /^prettier\s+--check\s+\.$/u.test(scripts[script].trim())) {
          rechecked = true;
        }
        continue;
      }
      const cmd = invocation(part);
      if (!cmd) return;
      const { tool, args } = cmd;
      if (!pkg.dependencies?.[tool] && !pkg.devDependencies?.[tool]) return;
      if (cmd.shorthand && Object.hasOwn(scripts, tool)) return;
      const bin = statSync(join(root, "node_modules", ".bin", tool));
      if (!bin.isFile()) return;
      const binaryKey = (operands: string[]) =>
        identity("binary", tool, operands, bin.dev, bin.ino, bin.size, bin.mtimeMs, bin.ctimeMs);
      if (index === 0 && tool === "prettier" && args[0] === "--write" && args.length > 1 &&
          args.slice(1).every(name => !/^(?:[-/]|[a-z]:)/iu.test(name) && !name.split("/").includes(".."))) {
        formatted = args.slice(1);
        if (parts.length === 1) {
          // --write changes the very bytes hashed at launch. Only a later,
          // successful --check with this identity can attest the final bytes.
          return { keys: [binaryKey(["--check", ...formatted])], rewrites: true, formatOnly: true, label: "prettier --write" };
        }
        continue;
      }
      if (tool === "prettier") {
        if (args[0] !== "--check" || args.length < 2) return;
        if (formatted && formatted.join(" ") === args.slice(1).join(" ")) rechecked = true;
      }
      if (args.some(arg => /^(?:--(?:fix|write|updateSnapshot|watch|init|update)(?:=|$)|-[uw]$)/u.test(arg))) return;
      keys.push(binaryKey(args));
      labels.push(tool === "prettier" ? "prettier --check" : tool);
    }
    if (!keys.length || (formatted && !rechecked) || new Set(keys).size !== keys.length) return;
    return { keys, rewrites: !!formatted, label: labels.join(" && ").slice(0, 128) };
  } catch {
    // No metadata means no equivalence. The original check remains binding.
    return;
  }
}
