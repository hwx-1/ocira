import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { analyzeValidationCommand, type ValidationCommand } from "../terminal/validation-command.js";

interface Invocation {
  tool: string;
  args: string[];
  shorthand: boolean;
}

/** Tokenize literal arguments (supporting simple single/double quoted paths without interpolation). */
function tokenizeLiteralArgs(raw: string): string[] | undefined {
  const tokens: string[] = [];
  let i = 0;
  const s = raw.trim();
  while (i < s.length) {
    while (i < s.length && (s[i] === " " || s[i] === "\t")) i++;
    if (i >= s.length) break;
    const ch = s[i];
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      const start = i;
      while (i < s.length && s[i] !== quote) {
        if (quote === '"' && (s[i] === "\\" || s[i] === "$" || s[i] === "`")) return undefined;
        i++;
      }
      if (i >= s.length) return undefined;
      const val = s.slice(start, i);
      i++;
      if (!val || !/^[\p{L}\p{N}_@./:+,= -]+$/u.test(val)) return undefined;
      tokens.push(val);
    } else {
      const start = i;
      while (i < s.length && s[i] !== " " && s[i] !== "\t") i++;
      const val = s.slice(start, i);
      if (!/^[\p{L}\p{N}_@./:+,=-]+$/u.test(val)) return undefined;
      tokens.push(val);
    }
  }
  return tokens.length ? tokens : undefined;
}

// Never use the package manager name alone as the identity of a check. Keep
// paths, filters and flags literal. No shell expansion, redirects or dlx.
function invocation(text: string): Invocation | undefined {
  const match = /^(?:(pnpm(?:[ \t]+exec)?)[ \t]+|\.\/node_modules\/\.bin\/)(prettier|eslint|tsc|vue-tsc|vitest|jest|stylelint)[ \t]+(.+)$/u.exec(text.trim());
  if (!match) return;
  let args = tokenizeLiteralArgs(match[3]);
  if (!args) return;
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
export function localCheck(root: string, input: string | ValidationCommand, options: Record<string, unknown>) {
  const parsed = typeof input === "string" ? analyzeValidationCommand(input) : input;
  if (!root || !parsed || parsed.scoped || parsed.rewriteOnly ||
      options.env || options.cwd || options.workdir || options.shell) return;
  const parts = parsed.checks;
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
    // Each component of an && chain must be covered independently. In
    // particular, its exit code doesn't identify which component failed.
    for (const part of parts) {
      const literal = part.replace(/(--filter[ \t=]+|-F[ \t]+)(['"])([\w./@*+-]+)\2(?=\s)/gu, "$1$3");
      const call = /^pnpm[ \t]+(?:(?:--filter(?:=|[ \t]+)|-F[ \t]+)([\w./@*+-]+)[ \t]+)?(?:run[ \t]+)?((?:[\w.-]+:)?(?:test|lint|typecheck|type-check|check|verify|smoke|build|format:check)(?::[\w.-]+)*)(?:[ \t]+(--docs-only))?$/u.exec(literal);
      const filter = call?.[1];
      const script = call?.[2];
      if (script && !filter && Object.hasOwn(scripts, script) && typeof scripts[script] === "string" && scripts[script].trim()) {
        // A narrower invocation cannot discharge a full check, or vice versa.
        const scope = call?.[3];
        keys.push(identity("script", script, scope));
        labels.push("pnpm " + script);
        continue;
      }
      if (script && filter) {
        const scope = call?.[3];
        keys.push(identity("filter-script", filter, script, scope));
        labels.push("pnpm --filter … " + script);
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
      if (tool === "prettier" && (args[0] !== "--check" || args.length < 2)) return;
      if (args.some(arg => /^(?:--(?:fix|write|updateSnapshot|watch|init|update)(?:=|$)|-[uw]$)/u.test(arg))) return;
      keys.push(binaryKey(args));
      labels.push(tool === "prettier" ? "prettier --check" : tool);
    }
    return { keys: [...new Set(keys)], label: labels.join(" && ").slice(0, 128) };
  } catch {
    // Unknown script/binary identity only disables cross-invocation equivalence.
    return;
  }
}
