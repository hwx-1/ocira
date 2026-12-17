import path from "node:path";

/** A HOME override alone does not isolate os.homedir or desktop app discovery on Windows. */
export function windowsTestHome(home: string): Record<string, string> {
  if (process.platform !== "win32") return {};
  return {
    SystemRoot: process.env.SystemRoot!, USERPROFILE: home, TEMP: home, TMP: home,
    APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local"),
    ProgramFiles: path.join(home, "Programs"),
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.autocrlf", GIT_CONFIG_VALUE_0: "false",
    GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid"
  };
}

export function nodeCliFixture(file: string): Record<string, string> {
  if (process.platform !== "win32") return {};
  const loader = new URL("../../test/fixtures/windows-cli.mjs", import.meta.url);
  return { NODE_OPTIONS: "--import=" + loader.href, OCIRA_CLI_FIXTURE: file };
}
