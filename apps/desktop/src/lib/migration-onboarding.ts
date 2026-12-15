export const EDITOR_MIGRATION_ONBOARDING_KEY = "ocira.desktop.editorMigration.v1";
export type MigrationOnboardingChoice = "skipped" | "completed";
let volatileChoice: MigrationOnboardingChoice | undefined;

export function migrationOnboardingPending(storage: Pick<Storage, "getItem"> = localStorage): boolean {
  if (volatileChoice) return false;
  try {
    const choice = storage.getItem(EDITOR_MIGRATION_ONBOARDING_KEY);
    return choice !== "skipped" && choice !== "completed";
  } catch {
    // This is an invitation, never permission to scan.
    return true;
  }
}

export function finishMigrationOnboarding(choice: MigrationOnboardingChoice, storage: Pick<Storage, "setItem"> = localStorage) {
  volatileChoice = choice;
  try { storage.setItem(EDITOR_MIGRATION_ONBOARDING_KEY, choice); } catch { /* session-only */ }
}
