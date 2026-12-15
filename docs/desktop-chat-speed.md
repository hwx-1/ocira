# Desktop chat speed candidate

This follow-up builds on `a3752f8`. It does not change the selected provider, reasoning intensity, output budget, tool permissions, or conversation window. Nothing in this follow-up requires a production relay change.

## Behavior and validation

- Normal desktop text chat can receive the persisted turn in its terminal stdio event. This removes one whole-thread reload and, for originating Bot chat, a duplicate refresh. Older engines, large replies, image/document inputs and newly opened sessions that have not yet hydrated can still fetch authoritative history. Replayed text is replaced by the answer actually stored, and retries retain a single user message. An already-settled queued turn no longer waits an arbitrary 40 ms.
- Markdown parsing advances on partial headings (for example a stream chunk ending with `# `); previously this input could spin indefinitely. Completed rendered blocks are reused, while the current incomplete block is still live. Final rendering, explicit code fences and file cards remain intact.
- The daemon skips unused skill discovery unless the user asks for a skill. Bot personas, memory and skills are still read fresh. Context token estimates avoid duplicate counting without changing their thresholds or the message payload. A legacy-equivalence regression covers regular, mixed Unicode, attachment, large-history and summary-cache cases.
- No production A/B speed or semantic quality improvement is inferred from these tests. Focused comparisons verify identical inputs/thresholds and exact persisted output, not subjective quality of paid-model replies.

## Reproducible checks

`node scripts/diagnostics/chat-settlement-payload.mjs` estimates IPC JSON bytes using 200 synthetic turns: 675,431 bytes for the previous terminal event + history response versus 6,872 bytes for the terminal commit payload. This is serialization size, not model throughput.

`node scripts/diagnostics/stdio-chat-settlement.mjs /path/to/compiled-linux-daemon` verifies the compiled-sidecar route using a local scripted model and temporary SQLite: persisted user and answer IDs/body match, older and large-turn clients get the legacy path, and raw hidden reasoning is not delivered.
