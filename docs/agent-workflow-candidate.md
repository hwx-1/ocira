# Ocira Agent workflow candidate

This candidate builds on `91e8c5a`. It changes the execution engine and desktop execution view, not the configured model, permissions, or automatic production deployment.

## Durable execution with Run

- An upstream task must actually complete before its dependent worker is scheduled. Each worker gets a bounded record of its direct prerequisites only, marked as data rather than new instructions. These are independent Git worktrees: a reported change is not a merge into another worktree.
- Failed or interrupted workers are not replayed automatically; their working tree and task history stay available. A late response from a superseded worker cannot settle its replacement. A known queued task may be resumed by the existing queue; an uncertain prior execution is not retried. The Run view shows confirmed status, output, and the reason blocking work.
- Manual retry checks dependencies again and reopens the Run. Once an upstream task is genuinely complete, dependency-blocked descendants become eligible without submitting duplicates. Manual confirmation in the UI warns that it may release downstream work.
- Worktree creation is deferred until the worker has a slot. Assignment still uses the daemon's concurrency limits and existing permission checks. Run detail refreshes are batched and stale responses cannot switch the currently displayed run.

## Verification

Use local/offline mocks and disposable repositories. Validate upstream failure propagation, stale-worker completion, restart recovery, confirmed-output handoff, and active-run view synchronization. Do not re-run failed external operations as part of validation. Native installers and live provider behavior require separate validation.

## In-process Agent graph and execution panel

- Validate the plan before review or tools. Duplicate identifiers, absent dependencies, or cycles reject the plan; valid forward dependencies run once in dependency order.
- Only a completed direct predecessor can hand off its bounded final deliverable and observed tool receipts. Verification requires a completed check or, when explicitly instructed, an observed static read. A model-printed success marker is not a passing test, and one successful check does not establish that test coverage is complete.
- Subtasks settle once. If the publisher exits unsuccessfully, delegated work is stopped without another publisher being cancelled. Child cancellation also reaches its scoped tool calls; an approval arriving after cancellation cannot start a new command. Deliberately detached jobs that were already started retain their existing lifecycle.
- Execution view separates waiting, blocked, running, awaiting approval and verified completion. Confirmed counts replace estimated percentage; an absent terminal event remains unconfirmed. Approval review is available even when no graph nodes have yet started, and a task waiting for input links back to its conversation.
