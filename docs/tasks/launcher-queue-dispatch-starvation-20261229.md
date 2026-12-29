# Task prompt: fix ChatGPT Task Launcher queue dispatch starvation

**Project:** `chatgpt-mcp-launcher`  
**Canonical repository:** `onedayonemasterpiece/chatgpt-mcp-launcher`  
**Canonical base:** `main` (refresh it at execution time; the verified main SHA when this prompt was prepared was `5b23ade19170a9890718ba282dbe5adbb5d03910`)  
**Requested outcome:** diagnose and fix why valid Launcher jobs remain `queued` on Маяк and expire without ever being sent; deploy the fix and verify that real queued work progresses.

This is an implementation/release task, not a request for another status-only report. Do not stop after finding a plausible explanation, a green test, or a PR.

## 1. User-visible failure and current evidence

On 2026-12-29, several manually requested non-book tasks targeted to Маяк (`device_id=desktop`) did not get claimed by Chrome:

| Job | Created (UTC) | Latest known status | Evidence |
|---|---:|---|---|
| `a422c0b6-eae6-4da1-8d30-ab09965cd060` | 11:10:56.533 | `expired` | At 11:26:04.752 UTC Launcher reported: “Chrome did not pick this job up within 15 minutes; nothing was sent.” No `chat_id`. |
| `934ab6fe-b246-4f21-b95a-6c9e7e2e8b8d` | 11:17:45.837 | `queued` / `not_started` | No `chat_id`; the job had not been delivered when last checked. |
| `06e8233f-fd5d-4389-9adf-336c5ae569fb` | 11:20:36.266 | `queued` / `not_started` | No `chat_id`; the job had not been delivered when last checked. |
| `69f4c1bd-3b60-4510-a181-461404154c74` | 11:24:43.155 | `queued` | A later ordinary `close` action was also still queued at the last status read. |

At approximately 11:25:50 UTC, `chatgpt_device_status(desktop)` reported:
- device name `Маяк`, `online=true`, current-session heartbeat;
- `commands_enabled=true`, `runtime_integrity=ok`;
- extension `active_revision=installed_revision=5b23ade19170a9890718ba282dbe5adbb5d03910`;
- updater `current`, no updater error.

Other jobs did reach `sent/started` during the same broad period, so do not assume the whole launcher was offline. This is evidence of selective queue progress/starvation, not proof that the queue is large. A chat-history total, coordination active-agent count, book slot count, or event-outbox count is **not** a queue-depth measurement.

The device snapshot also showed old/inactive `chatgpt_launcher.job_update` and `coordination_reminder` subscriptions, `outbox.pending=0`, and many events without subscribers. These may affect notifications/observability, but do **not** assume they cause job dispatch failure: distinguish event delivery from the Chrome poll/claim path and prove any causal link.

## 2. Important existing architecture and history — do not repeat the old fix blindly

Read the current `main` version of:
- `README.md`;
- `relay/queue.mjs`;
- `relay/server.mjs`;
- `extension/background.js` and `extension/page-driver.js`;
- all relevant tests and deployment scripts;
- `docs/incidents/2026-12-26-launcher-mass-import-outage.md`.

The incident document records a previously confirmed, separate deadlock in the **shared RKB book dispatch** path: raw active rows were counted instead of the bounded admitted `activeBooks()` cohort. It was fixed in PR #157 (`b6347bb4c9bf85bb718a85ddff6d553fa0950e99`) and verified at the time. Preserve that fix. The current failure concerns ordinary tasks routed to Маяк and must be diagnosed independently; do not simply reapply the #157 change.

Relevant current-main facts at prompt preparation:
- Latest `main` was `5b23ade19170a9890718ba282dbe5adbb5d03910`.
- Its parent `690a848490d312ab7260b37675dc393090f044b1` is titled “Route non-book tasks through Mayak”.
- The current README says new independent non-book `chatgpt_start` tasks and persistent-goal lanes are pinned to Маяк; they are not placed into the shared RKB book dispatch queue. RKB book starts continue to use their existing load-balanced shared queue. Existing conversations remain bound to their actual owning profile.
- In `relay/queue.mjs`, current main has a 15-minute `STALE_MS`; `#expire()` changes an unclaimed queued job to `expired` after that interval. `claim(deviceId)` first runs expiry, then refuses a second simultaneous browser command for a device if it already has a `claimed` job. It builds a priority-ordered candidate list (book-stop, persistent-goal starts, then other queued work), then filters by device, book admission/pause, and action-specific rules. Inspect the exact current code and its callers; do not rely on these notes instead of reading the code.
- The previous queue implementation has a durable `jobs` list, `claim()`, `counts()`, `#expire()`, request IDs, and a single serial browser executor per Chrome profile. Reuse these existing mechanisms. Do not introduce a second queue/dispatcher or weaken the one-command-per-Chrome constraint without evidence.

## 3. Preserve existing workspace state

The local canonical checkout at prompt preparation was **not safe to edit**:
- `/home/dev/projects/chatgpt-mcp-launcher`;
- branch `chatgpt/fix-fresh-new-chat-tab-20261212`;
- HEAD `6643a530985df0a704b5a364c3f10e5d99fa0bef`;
- modified tracked files: `README.md`, `relay/queue.mjs`, `tests/book-continuity.test.mjs`;
- untracked temporary inspection/deploy scripts under `tools/`.

There were 52 tool-addressable worktrees for this repository. Do not switch, reset, clean, prune, overwrite, or repurpose the dirty root checkout or another task's worktree. Fetch the actual current `origin/main` without changing the dirty checkout, select/create one isolated task-owned worktree using this task's exact native identity, and prove its base SHA. If managed worktree creation/adoption returns an unrelated prior registration, stop using that workspace and investigate the identity/lifecycle; do not edit it or create an unmanaged clone.

## 4. Investigate the complete live dispatch path before choosing a fix

Use the production evidence, not just unit tests:

1. Verify the actual running Relay service, process, working directory, loaded source/release SHA, active unit configuration and recent restart time. Read bounded logs around the four job IDs and their queue/claim transitions.
2. Read back the live queue state from the authoritative durable state source. Obtain exact counts by status, action and target device, plus the oldest queued/claimed age and any in-flight/claimed job per profile. Use the existing health/status/diagnostic path if it provides those facts. If it does not, expose only the smallest safe read-only snapshot needed for diagnosis through the existing health/diagnostic surface; do not dump prompt bodies, secrets or the full private task database.
3. Reconstruct the path from `chatgpt_start`/goal enqueue → durable `queued` record → Chrome poll request → Relay `claim(deviceId)` → `claimed` receipt → extension command execution → delivery receipt/status. Identify the exact transition where these specific jobs stopped.
4. Verify whether Маяк's background poller is actually polling and receiving claims, not merely heartbeating. Inspect request cadence, current session identity, tab/window focus behavior, concurrent poll requests, abort/timeout handling, and any poller suppression while one command is active.
5. Check every possible blocking condition against the actual records: a stale `claimed` job; a valid long-running command; a queued high-priority goal-start stream starving ordinary jobs; profile mismatch; a filter excluding a pinned desktop job; browser command stuck in a draft/tab transition; a lost acknowledgement; or queue persistence/serialization contention. These are hypotheses until supported by receipts/logs.
6. Determine whether the 15-minute queued expiry itself is incorrectly treating a dispatch scheduling delay as a terminal failure. Do not merely raise `STALE_MS`: if a job is not being polled/claimed, a longer timeout hides the liveness failure. Conversely, do not expire a legitimately claimed in-flight send as if it were unsent.
7. Keep event subscriptions/outbox separate from the poll/claim path. Repair notifications only if their defect is independently demonstrated and in scope; do not add another event bus or assume missing webhook subscribers prevent Chrome polling.
8. Check for cross-profile interference: non-book starts are now pinned to Маяк, while book traffic may still use the shared Mayak/Fregat queue. Ensure busy book traffic on Маяк cannot indefinitely suppress ordinary Mayak work, while preserving the explicit serial browser-command limit for each profile.

Do not infer queue length from `chatgpt_list_chats` (which omits never-delivered queued jobs), coordination agents, or book slot capacity. If the present interface lacks queue position/inspection, prove the exact missing observability from the code and reuse the least invasive existing status surface.

## 5. Fix requirements

Fix the **root cause** in the shared Launcher implementation, not just these four records.

- A ready, authorized Chrome profile must eventually claim eligible jobs routed to that profile. No eligible job may starve indefinitely because of queue ordering, a stuck claim, stale in-memory state, a profile mismatch, or an unhandled poll/ack transition.
- Preserve FIFO within the same priority class unless a measured product requirement says otherwise. If priority classes exist, provide bounded/fair progress for ordinary jobs; a steady stream of high-priority goal starts must not starve other valid work forever.
- Preserve the one browser command at a time per Chrome profile. Do not fake extra parallelism or dispatch the same browser action twice.
- A claim must be durable and idempotent. A lost response/repeated poll must not duplicate a start/continue action. Claims should be released/settled only through the existing receipt and timeout semantics, with explicit distinction between definitely-not-sent and possibly-sent.
- Profile pinning remains authoritative: non-book work starts on Маяк; existing conversations stay on their owner profile; RKB book routing stays within its current admitted shared-queue policy.
- Keep the existing retry contract: `chatgpt_retry` is only for `blocked/expired/failed` jobs proven not sent. Do not silently duplicate jobs whose delivery may have happened.
- Do not cancel owner work, rewrite prompts, clear queue rows, delete receipts, or manually bypass the Launcher to send a prompt. Preserve all queued and uncertain jobs.
- Avoid new daemons, timer loops, locks, registries, brokers, queue services, arbitrary capacity increases, or broad state migrations. Use existing durable storage and poll/claim loop. Every added mechanism must address the observed failure that no current mechanism handles.
- Do not change unrelated RKB content ingestion or the feature request for timed/dependent scheduling.

## 6. Distinguishing regression coverage

Add the smallest meaningful regression test that fails on the current main behavior and passes after the fix. Base it on the reproduced live failure mode, not a generic test that only asserts that `claim()` can return one item.

The test should cover the relevant condition established during diagnosis, for example:
- ordinary non-book work pinned to desktop is not starved by persistent-goal or other higher-priority queue traffic;
- a stale/failed browser claim does not permanently block later eligible work and still preserves the no-duplicate-send fence;
- transient poll/ack failure followed by a healthy poller resumes queue progress;
- a claimed action is not parallelized or redelivered while its outcome is uncertain.

Choose only the case the evidence proves. Retain the existing #157 RKB shared-book capacity regression and tests. Add a focused test of actual queue transition/order and, where useful, a poller/Relay integration test; do not grow a speculative matrix.

Run the full relevant suite, not just the new test: `npm test`, plus any repository CI/Windows extension checks and packaging checks required by the current repo.

## 7. Deployment and live acceptance

Do not stop at a PR or a green CI result.

1. Review the diff for scope, data safety, idempotency and backward compatibility.
2. Create a PR against canonical `main`, wait for all required CI checks, fix failures, and merge only through the normal protected path.
3. Deploy/install from the merged `main` release using the repository's supported procedure. Read `tools/deploy-existing-relay.sh` and current deployment instructions before executing. Identify the actual running service and preserve the currently deployed release's ancestry; do not deploy an unmerged feature commit or overwrite another task's release.
4. Restart/reload only the Launcher service when required by the supported deployment procedure. Do not restart RKB, Codex DevCoveer, Kaggle or unrelated services.
5. Verify production independently: deployed commit SHA, actual process working directory/runtime file SHA, service health/PID/restart timestamp, extension active/installed revision, online current-session Mayak heartbeat, and successful live claim/delivery receipts.
6. Ensure the three surviving owner jobs (`934ab6fe-b246-4f21-b95a-6c9e7e2e8b8d`, `06e8233f-fd5d-4389-9adf-336c5ae569fb`, and any still queued `69f4c1bd-3b60-4510-a181-461404154c74`) progress without creating duplicate jobs. Their status may have changed by execution time: inspect each exact ID first.
7. For `a422c0b6-eae6-4da1-8d30-ab09965cd060`, the last confirmed state was `expired` with “nothing was sent”. Recheck the exact status and delivery fields after deploy. Only if it is still conclusively unsent/expired with no chat/result/fallback, use the existing safe retry mechanism for that exact job and verify the resulting single replacement job. Do not retype or create a new job manually.
8. If current production no longer reproduces the failure, still explain the verified state and demonstrate the fixed liveness path with disposable tasks; cancel/clean up only those disposable tests using supported operations.

## 8. Reporting and release evidence

Report concise progress at meaningful milestones. Save:
- exact native task/thread UUID and selected worktree path/branch/base SHA;
- production service PID, working directory, loaded/deployed SHA and relevant queue snapshot;
- root cause with concrete timestamps and the exact code path;
- regression test name and before/after result;
- changed files and net production lines;
- PR, required CI run IDs, merge SHA;
- deployment/restart receipt and live smoke job IDs/statuses;
- disposition of the four observed owner job IDs above.

Final result must clearly distinguish `FIXED_AND_LIVE_VERIFIED`, `PARTIALLY_DEPLOYED/BLOCKED`, and `FAILED`. Never describe a job as delivered because it was merely accepted into the Relay database. Never report queue depth without a live durable queue snapshot.

## 9. Required working rules

- Read `/home/dev/AGENTS.md` and the current repository guidance before changes.
- Apply the incident workflow at `/home/dev/.local/share/devcoveer/auth/codex/skills/devcoveer-incident-investigation/SKILL.md`.
- Apply the simplicity policy at `https://github.com/onedayonemasterpiece/codex-devcoveer-mcp/blob/main/skills/devserver-simplicity/SKILL.md` before planning, implementation and review.
- Preserve existing dirty checkouts and all other task-owned worktrees.
- Treat production queue state and prompts as private. Never log tokens, credentials, full prompt text or unrelated user content.
- Do not declare completion until the live Launcher demonstrates queue progress and all release evidence is recorded.
