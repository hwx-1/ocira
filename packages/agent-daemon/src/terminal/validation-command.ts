import { createHash } from "node:crypto";

const ENV_ASSIGNMENT_PREFIX = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"$`\\]*"|[^\s"'`$;&|<>]+)\s+)+/u;
// Only discard a leading PATH setup, never the command's exit status or a trailing shell list.
const PATH_SETUP = /^(?:export[ \t]+)?PATH=("?)(?:\$HOME|\$NVM_DIR|~)?\/[\w./:+-]+:\$PATH\1[ \t]*(?:;|&&|\r?\n)[ \t]*/u;
const SAFE_CD_SEGMENT = /^cd\s+(?:--\s+)?(?:'[^'\r\n;&|<>`$]+'|"[^"\r\n;&|<>`$]+"|[^\s'"\r\n;&|<>`$]+)$/u;
const SAFE_DIAG_PREFIX_SEGMENT = /^(?:ls(?:\s+-[A-Za-z]+)*(?:\s+[\w./@+-]+)*|pwd|(?:source|\.)\s+(?:'[^'\r\n;&|<>`$]+'|"[^"\r\n;&|<>`$]+"|[^\s'"\r\n;&|<>`$]+)|nvm\s+use\s+(?:v?\d+(?:\.\d+){0,2}|default))$/u;
const TRAILING_STDERR_REDIRECT = /(?:\s+(?:2>&1|1>&2))+$/u;
const PKG_MANAGER_FLAGS = "(?:--(?:filter(?:=|\\s+)\\S+|dir(?:=|\\s+)\\S+|prefix(?:=|\\s+)\\S+|cwd(?:=|\\s+)\\S+|workspace(?:=|\\s+)\\S+|silent|quiet|recursive)|-[CF](?:\\s+\\S+)?|-[wqr])";
const CHECK_RUNNER_BIN = "(?:tsc|vue-tsc|svelte-check|vitest|jest|eslint|biome|oxlint|mocha|ava|playwright|cypress|prettier|pytest|mypy|ruff|flake8|pylint|pyright|swiftlint)";
const NODE_TEST = String.raw`(?:node(?:\s+--import(?:=|\s+)tsx)?|tsx)\s+--test(?=\s|$)`;
const CHECK_COMMAND = new RegExp(
  [
    // npm / pnpm / yarn / bun scripts & exec
    `^(?:npm|pnpm|yarn|bun)(?:\\s+${PKG_MANAGER_FLAGS})*\\s+(?:run\\s+)?(?:(?:[\\w.-]+:)?(?:test|lint|typecheck|type-check|check|build|bundle|verify|smoke|format:check)(?=[:\\s]|$)|tauri\\s+build\\b|exec\\s+(?:${CHECK_RUNNER_BIN}\\b|${NODE_TEST}|astro\\s+check\\b)|dlx\\s+${CHECK_RUNNER_BIN}\\b|${CHECK_RUNNER_BIN}\\b)`,
    // npx / bunx / pnpx
    `^(?:npx|bunx|pnpx)\\s+(?:--(?:no-install|yes)\\s+|-[yn]\\s+)*(?:${CHECK_RUNNER_BIN}\\b|${NODE_TEST}|astro\\s+check\\b)`,
    // Direct test / lint / typecheck binaries
    `^(?:\\.\\/node_modules\\/\\.bin\\/)?${CHECK_RUNNER_BIN}\\b`,
    // Node / tsx / Deno built-in test & check runners
    `^${NODE_TEST}`,
    `^deno\\s+(?:test|check|lint)\\b`,
    // Python / Rust / Go / Swift / Xcode / JVM / Harmony / .NET / Dart / Make / Git
    `^python(?:3|\\.\\d+)?\\s+-m\\s+(?:pytest|unittest|mypy|ruff|flake8|py_compile|compileall)\\b`,
    `^(?:cargo|go)\\s+(?:test|check|build|vet|clippy|tauri\\s+build)\\b`,
    `^swift\\s+(?:test|build)\\b`,
    `^(?:xcrun\\s+)?xcodebuild\\s+.*\\b(?:build|test|build-for-testing)\\b`,
    `^git\\s+diff\\b.*\\s--check\\b`,
    `^(?:make|just)\\s+(?:test|check|lint|build|verify)\\b`,
    `^(?:(?:\\.\\/)?gradlew?|mvn|\\.\\/mvnw)\\s+(?:test|check|verify|compile|build|assemble\\w*|connected\\w*Test|connectedCheck)\\b`,
    `^(?:\\.\\/)?hvigorw\\s+(?:assemble\\w*|test|check)\\b`,
    `^(?:dotnet|flutter|dart)\\s+(?:test|build|analyze)\\b`
  ].join("|"),
  "i"
);

function validationSegmentRunner(rawSegment: string): string | undefined {
  const cleaned = rawSegment.trim().replace(TRAILING_STDERR_REDIRECT, "").trim();
  if (!cleaned) return undefined;
  if (/[<>|;`\r\n]|\$\(/u.test(cleaned)) return undefined;
  // Quoting a switch does not change the argument delivered to the runner.
  // Only use this projection to exclude non-evidence, never to identify a suite.
  const flags = cleaned.replace(/["']/gu, "");
  if (/(?:^|\s)(?:--(?:help|version|listTests|list|showConfig|init|dry-run|noEmitOnError=false)(?:\s|$|=)|-h(?:\s|$))/iu.test(flags)) {
    return undefined;
  }
  const withoutEnv = cleaned.replace(ENV_ASSIGNMENT_PREFIX, "").trim();
  return CHECK_COMMAND.test(withoutEnv) ? withoutEnv.match(/^[-./\w]+(?=\s|$)/u)?.[0] : undefined;
}

export function validationKey(command: string, scope?: Record<string, unknown>) {
  // Permissions, timeout and foreground/background affect execution, not
  // which suite was checked. Keep confinement separately for a safe retry.
  const context = [scope?.cwd, scope?.workdir, scope?.env, scope?.shell];
  return createHash("sha256").update(context.some(Boolean)
    ? JSON.stringify([command.trim(), ...context]) : command.trim()).digest("hex");
}

export function normalizeShellLineContinuations(command: string) {
  return command.replace(/\\\r?\n/gu, "").trim();
}

/** The evidence grammar can only split a list when separators are real
 * shell operators. A quoted argument or comment must never invent an
 * additional check. Apply inside a supported shell wrapper, before stripping
 * diagnostics or log filters. The execution policy is independent. */
export function hasLiteralBoundaries(command: string): boolean {
  let quote = "";
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (quote) {
      if (char === quote) quote = "";
      else if (/[;&|<>\r\n]/u.test(char) || quote === '"' && char === "\\") return false;
    } else if (char === "'" || char === '"') quote = char;
    else if (char === "\\" || char === "#" && (!i || /[\s;&|]/u.test(command[i - 1]))) return false;
  }
  return !quote;
}

const PIPEFAIL_PREFIX = /^set[ \t]+-o[ \t]+pipefail[ \t]*(?:;|&&|\r?\n)\s*/u;
const LOG_FILTER = /[ \t]*\|[ \t]*(?:tee(?:[ \t]+-a)?[ \t]+[\w./-]+|(?:head|tail)(?:[ \t]+-n)?[ \t]+-?\d+)$/u;

/** Only pipefail makes a zero exit evidence for the producer. A plain
 * pipeline from an old transcript must never acquire this guarantee. */
export function unwrapVerifiedPipeline(command: string) {
  if (!PIPEFAIL_PREFIX.test(command)) return command;
  return command.replace(PIPEFAIL_PREFIX, "").replace(LOG_FILTER, "").trimEnd();
}

/** Apply at the proposal boundary of a supported shell. The actual command,
 * approval, job record and recheck all include the same visible prefix.
 * Never add a pipe, a command, or an output destination. Do not opt head
 * into pipefail automatically, as it can interrupt a healthy producer. */
export function preserveValidationExit(command: string): string {
  const raw = normalizeShellLineContinuations(command);
  const filter = LOG_FILTER.exec(raw);
  if (!filter || PIPEFAIL_PREFIX.test(raw) || /\|\s*head\b/u.test(filter[0])) return command;
  const prefix = raw.slice(0, filter.index);
  if (/[\\|]$/u.test(prefix) || !isValidationCommand(prefix)) return command;
  const guarded = "set -o pipefail; " + command;
  return isValidationCommand(guarded) ? guarded : command;
}

export interface ValidationCommand {
  runner: string;
  /** Only checks AFTER the last rewrite can attest the resulting files. */
  checks: string[];
  rewrites: boolean;
  rewriteOnly: boolean;
  /** Setup (such as cd, source, PATH, login shell) changes invocation identity. */
  scoped: boolean;
}

function rewritesFiles(raw: string) {
  const segment = raw.replace(/["']/gu, "");
  if (/(?:^|\s)(?:[\w.-]+:)*(?:lint|format|test|check):(?:fix|write|update)(?=\s|$)/u.test(segment)) return true;
  if (/(?:^|\s)--(?:write|fix|updateSnapshot|update)(?:=|\s|$)/u.test(segment)) return true;
  // -w belongs to the package manager in "pnpm -w test". Interpret a
  // short option only after the runner that gives it mutation semantics.
  return /\b(?:prettier|biome)\s+.*(?<!\S)-w(?=\s|$)/u.test(segment) ||
    /\b(?:jest|vitest|test)\s+.*(?<!\S)-u(?=\s|$)/u.test(segment);
}
const DIAGNOSTIC = /^(?:ls|echo|pwd)(?:[ \t]+(?:[^"'\\$;&|<>\x60\s]+|'[^'\r\n]*'|"[^"\\$\x60\r\n]*"))*$/u;

/** One interpretation of a command for node evidence, retry matching and the
 * workspace ledger. Only accept chains whose exit status covers every check.
 * Parsing evidence never authorizes execution or changes the original command. */
export function analyzeValidationCommand(command?: string): ValidationCommand | undefined {
  if (!command) return;
  const raw = normalizeShellLineContinuations(command);
  const shell = /^(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh\s+-(?:li?|il?)?c\s+(['"])([^'"\\\x60\r\n]+)\1$/u.exec(raw);
  const line = (shell?.[2] ?? raw).trim();
  if (!hasLiteralBoundaries(line)) return;
  const inner = unwrapVerifiedPipeline(line);
  const prepared = inner.replace(PATH_SETUP, "");
  let body = prepared;
  // Only a literal diagnostic may precede the check as its own statement.
  // Never discard a preceding check, an arbitrary setup script or a suffix.
  for (;;) {
    const separator = body.search(/[;\r\n]/u);
    if (separator < 0) break;
    const prefix = body.slice(0, separator).trim().replace(TRAILING_STDERR_REDIRECT, "");
    if (!DIAGNOSTIC.test(prefix)) break;
    body = body.slice(separator + 1).trimStart();
  }
  if (!body || /[;|\x60]|\$\(|(?<![&>])&(?!&)/u.test(body)) return;
  let scoped = !!shell || inner !== prepared;
  let runner: string | undefined;
  let rewrites = false;
  const checks: string[] = [];
  for (const part of body.split("&&")) {
    const segment = part.trim().replace(TRAILING_STDERR_REDIRECT, "").trim();
    if (!segment || /[\r\n]/u.test(segment)) return;
    if (!runner && DIAGNOSTIC.test(segment)) continue;
    if (!runner && (SAFE_CD_SEGMENT.test(segment) || SAFE_DIAG_PREFIX_SEGMENT.test(segment))) {
      scoped = true;
      continue;
    }
    const current = validationSegmentRunner(segment);
    if (!current) return;
    runner ??= current;
    if (rewritesFiles(segment)) {
      checks.length = 0;
      rewrites = true;
    } else checks.push(segment);
  }
  if (!runner) return;
  return { runner, checks, scoped, rewrites, rewriteOnly: checks.length === 0 };
}

export function validationRunner(command?: string) {
  const parsed = analyzeValidationCommand(command);
  return parsed?.rewriteOnly ? undefined : parsed?.runner;
}

export function isValidationCommand(command?: string) {
  return validationRunner(command) !== undefined;
}
