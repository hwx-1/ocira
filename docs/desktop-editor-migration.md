# Migrate to Ocira desktop

After entering the desktop workspace for the first time, choose **Migrate from another editor** or **Start fresh**. You can also open **Settings → Import → Migrate from other editors** later. This does not change Ocira's sign-in requirements and does not start a scan on its own.

1. Select VS Code, Cursor, and/or Codex. Use the default installed profile locations or choose a local configuration folder.
2. Select the data to inspect and start the scan explicitly. Reading rules, skills, or history is opt-in and does not select them for import.
3. Review the proposed settings, projects, and conflicts. Existing Ocira settings are kept unless you deliberately select a compatible replacement. Projects register existing folders, not copies.
4. Confirm the selected rows. The receipt shows successes, skipped/failed rows and, when applicable, outstanding local preference acknowledgement. Import records remain available in Settings. Undo preserves later edits or projects with dependent Ocira activity.

## Supported inputs

| Source | Preferences and projects | Optional local text |
| --- | --- | --- |
| VS Code | User/default or supported named profile `settings.json` and `keybindings.json`, plus existing workspace references | No extension conversations or rule packs |
| Cursor | Compatible User/profile JSONC, shortcuts and workspace references | Text rules/skills; compatible closed, non-WAL SQLite history up to 64 MiB |
| Codex | Existing projects and model/effort display from compatible `config.toml`; model and effort are preview-only | `AGENTS.md`, text-only skills, and recognised active/archived JSONL history |

Only a small allowlist of font, theme, terminal-position and keyboard values is applied. A custom folder can point to an editor's supported data or profile layout. Histories without a usable project are skipped unless you explicitly choose a local destination. Unsupported versions, paths and oversized records produce skips or warnings. Choose a narrower profile when a limit is reached. Links and hard-linked source files are not read. The secret filter is heuristic, so don't select a conversation or rule that has credentials or other private material you don't want archived.

## What is not migrated

Credentials, sign-in state, provider URLs, command hooks, approval settings, environment variables, extension installations, executable skills, custom model routing, and unsupported shortcuts are not applied. A source's preferred model name is not an Ocira provider or route identifier. A project directory's own settings are not rewritten. Historical conversations are local, read-only text snapshots under **Project chat backup**, not live conversations or Agent context. Rules and skills are plain text in **Review queue**; importing them does not install or activate them.

Opening Settings does not scan for editor data or automatically connect external local AI tools. Connecting a local runtime remains a separate action.

## Verification

Run the desktop and daemon migration tests, and run the packaged Linux daemon smoke check against an isolated fixture without connecting a real editor:

```sh
pnpm --filter @myagent/protocol-sdk build
pnpm --filter @myagent/desktop exec vitest run editor-migration migration-onboarding prefs shortcuts
pnpm --filter @myagent/daemon exec vitest run editor-migration project-conversation-archive
node scripts/diagnostics/stdio-editor-migration.mjs /absolute/path/to/agent-daemon
node scripts/diagnostics/stdio-cursor-migration.mjs /absolute/path/to/agent-daemon  # Node >=22.13
# Optional with Vite and Playwright installed in a test environment:
node scripts/diagnostics/editor-migration-ui.mjs 1420 ./migration-screenshots
```

The development mock is a synthetic UI fixture, not evidence that a particular third-party editor version or native OS permission dialog was tested. Test native macOS and Windows installations with representative source profiles before release.
