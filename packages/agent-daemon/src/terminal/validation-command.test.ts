import { describe, expect, it } from "vitest";
import { analyzeValidationCommand, isValidationCommand, preserveValidationExit } from "./validation-command.js";

describe("verification pipeline exit semantics", () => {
  it.each([
    ['export PATH="$HOME/.nvm/versions/node/v24.14.0/bin:$PATH"; pnpm bundle:ios 2>&1', "tail -30"],
    ["cd apps/frontend && pnpm --filter @app/mobile test", "tail -n 30"],
    ["pnpm lint", "tee -a build.log"]
  ])("requires explicit pipefail for %s | %s and sends the same command to rechecks", (producer, consumer) => {
    const raw = producer + " | " + consumer;
    expect(isValidationCommand(raw)).toBe(false);
    const guarded = preserveValidationExit(raw);
    expect(guarded).toBe("set -o pipefail; " + raw);
    expect(preserveValidationExit(guarded)).toBe(guarded);
    expect(analyzeValidationCommand(guarded)).toEqual(analyzeValidationCommand(producer));
  });

  it.each(["pnpm test || tail -30", "pnpm test | tee a.log | tail -20", "pnpm test | tail -20; true",
    "pnpm test | head -n 10", "pnpm test | grep pass", "pnpm test --help | tail -30", "pnpm start | tail -30",
    "git status | tail -30", "pnpm test | tail -30 || true", "echo 'pnpm test | tail -10'",
    "pnpm test | tee $(unsafe)", "pnpm test && git push | tail -30"])("leaves other shell semantics intact for %s", command => {
    expect(preserveValidationExit(command)).toBe(command);
    expect(isValidationCommand(command)).toBe(false);
  });
});

it.each(["echo preflight # && pnpm test", "ls #; pnpm lint", "pnpm prettier --write a.md # && pnpm test",
  "pnpm prettier --write 'a && pnpm test file.md'", "pnpm test \\&& pnpm build", "pnpm check # | tail -30"])(
  "does not infer commands hidden inside comments or arguments of %s", raw => {
    expect(isValidationCommand(raw)).toBe(false);
    expect(preserveValidationExit(raw)).toBe(raw);
  });

it("keeps literal hashes inside file and filter operands", () => {
  expect(isValidationCommand("echo '# start' && pnpm --filter '@app/web' test 'a#b.test.ts'")).toBe(true);
});

it.each(["pnpm prettier '--write' docs/readme.md", 'pnpm exec eslint "--fix" src/app.ts',
  "pnpm run lint:fix", "pnpm exec jest '-u'"])("treats %s as an edit until an actual check follows", raw => {
  expect(isValidationCommand(raw)).toBe(false);
  expect(analyzeValidationCommand(raw)).toMatchObject({ rewrites: true, rewriteOnly: true });
  expect(analyzeValidationCommand(raw + " && pnpm test")).toMatchObject({ checks: ["pnpm test"], rewrites: true });
});

it("rejects quoted help and dry-run flags too", () => {
  expect(isValidationCommand("pnpm test '--help'")).toBe(false);
  expect(isValidationCommand('pnpm lint "--dry-run"')).toBe(false);
});
