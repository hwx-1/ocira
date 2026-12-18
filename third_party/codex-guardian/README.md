# OpenAI Codex Guardian

Policy and template are fetched directly from the Apache-2.0 upstream release
`rust-v0.177.4` (commit `14cc20e95e9a22439fdd9a5ae1a52a6b3269263e`) when
Guardian is first used. The daemon checks SHA-256 before sending a review.
Builds and installers do not embed the policy text. If upstream is unavailable
or does not match the pinned digest, review does not authorize the operation.
The upstream LICENSE and NOTICE are retained here.

The unmodified `GuardianApprovalReviewStatus.ts` is from the same commit under
`codex-rs/app-server-protocol/schema/typescript/v2/`. Ocira maps those states
onto its task events, not the Codex app-server protocol.
