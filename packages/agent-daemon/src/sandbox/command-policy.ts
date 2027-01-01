type Segment = readonly string[];

/** Recognize only literal argument words and conjunctions, not general shell
 * syntax. Quotes, wrappers and expansions remain eligible for manual review,
 * never a textual prefix match. This is not a process or filesystem sandbox. */
function literalSegments(command: string): Segment[] | undefined {
  const parts = command.split("&&");
  if (parts.length > 32) return;
  const segments: Segment[] = [];
  for (const part of parts) {
    const candidate = part.replace(/^[ \t]+|[ \t]+$/g, "");
    if (!candidate || !/^[A-Za-z0-9_.,:/+%=\- \t]+$/.test(candidate) || /[\r\n]/.test(part)) return;
    segments.push(candidate.split(/[ \t]+/));
  }
  return segments;
}

function safeOptions(args: Segment, options: RegExp): boolean {
  let positional = false;
  return args.every((arg) => {
    if (arg === "--") { positional = true; return true; }
    return positional || !arg.startsWith("-") || options.test(arg);
  });
}

function readOnlySegment(words: Segment): boolean {
  const [cmd, ...args] = words;
  switch (cmd) {
    case "pwd": return args.length === 0 || (args.length === 1 && /^-[LP]$/.test(args[0]));
    case "ls": return safeOptions(args, /^-[laA1hRdFSturiQs]+$/);
    case "cat": return safeOptions(args, /^-[nbsETv]+$/);
    case "head": case "tail": return safeOptions(args, /^(?:-n|-c|-[0-9]+)$/);
    case "grep": return safeOptions(args, /^-[irlLncFExowHvqs]+$/);
    case "rg": return safeOptions(args, /^(?:-[irlLncFowvqs]+|--hidden|--no-ignore|--files|--line-number|--ignore-case)$/);
    case "node": case "pnpm": case "npm":
      return args.length === 1 && /^(?:-v|--version)$/.test(args[0]);
    case "git": {
      const [sub, ...rest] = args;
      switch (sub) {
        case "status": return safeOptions(rest, /^(?:-[sbuno]+|--short|--branch|--porcelain(?:=v?[12])?|--untracked-files(?:=(?:no|normal|all))?)$/);
        case "log": return safeOptions(rest, /^(?:-[0-9]+|--oneline|--graph|--all|--decorate|--stat|--name-only|--name-status|--no-merges|--max-count=[0-9]+)$/);
        case "diff": return safeOptions(rest, /^(?:--stat|--shortstat|--numstat|--name-only|--name-status|--check|--cached|--staged|--no-ext-diff|--no-textconv)$/);
        case "branch": // Positional arguments can create a branch; default to asking.
          return rest.every(arg => /^(?:--show-current|--list|--all|--remotes|-[alrv]+)$/.test(arg));
        default: return false;
      }
    }
    default: return false;
  }
}

export function isSafeReadOnlyCommand(command: string): boolean {
  return literalSegments(command)?.every(readOnlySegment) ?? false;
}

export function rulesAllowCommand(command: string, prefixes: readonly string[]): boolean {
  const segments = literalSegments(command);
  if (!segments) return false;
  const patterns = prefixes.flatMap(prefix => { const parsed = literalSegments(prefix); return parsed?.length === 1 ? parsed : []; });
  return segments.every(segment => readOnlySegment(segment) ||
    patterns.some(pattern => pattern.length <= segment.length && pattern.every((word, i) => segment[i] === word)));
}
