import { expect, test } from "vitest";
import { EDITOR_MIGRATION_ONBOARDING_KEY, finishMigrationOnboarding, migrationOnboardingPending } from "./migration-onboarding";

test("only a versioned explicit choice consumes the invitation, even when storage errors", () => {
  const entries = new Map([["myagent.desktop.migrationPrompted", "1"]]);
  const storage = {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
  };
  expect(migrationOnboardingPending(storage)).toBe(true);
  entries.set(EDITOR_MIGRATION_ONBOARDING_KEY, "scanned");
  expect(migrationOnboardingPending(storage)).toBe(true);
  entries.set(EDITOR_MIGRATION_ONBOARDING_KEY, "skipped");
  expect(migrationOnboardingPending(storage)).toBe(false);
  entries.delete(EDITOR_MIGRATION_ONBOARDING_KEY);
  expect(migrationOnboardingPending({ getItem: () => { throw Error(); } })).toBe(true);
  finishMigrationOnboarding("completed", storage);
  expect(entries.get(EDITOR_MIGRATION_ONBOARDING_KEY)).toBe("completed");
  expect(migrationOnboardingPending(storage)).toBe(false);
});
