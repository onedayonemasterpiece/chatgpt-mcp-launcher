# 2026-12-26 — Launcher mass book import outage

Incident registry: inc_1f6a2a96d6532556259f36a1 (RKB project, open, sev2).
Related historical record: inc_344b0e11ddcfe2aa84074335 — “Восстановление массового импорта Launcher после эксперимента 1 декабря” (open; last updated 2026-12-06).
Cross-project work checkpoint: work_5a9da4d1659ceb287d632175.

## Owner target — do not narrow this to two example books

Restore the durable, automatic mass-import pipeline for all registered RKB ingestions. A registered healthy book remains owned by one durable book_task and must progress through successive fresh ChatGPT windows until RKB reports finalized/done. When the Kaggle notebook/controller becomes READY again, the Launcher must wake/continue existing queued books and make the next queued windows available. Preserve the existing automatic wake/resume behavior; do not replace it with manually reading selected books in a single chat.

Capacity target: 22 independent reader streams (11 Маяк + 11 Фрегат). Count success only as unique ingestion IDs with a newly applied TEXT APPLIED page in a rolling 10-minute window; window creation, queue status, accepted TEXT without corresponding publication proof, and reserved slots are not productive streams.

Hard RKB limits: at most 32 unsettled intake rows and 8 MiB active control metadata. Do not register duplicates, finalize incomplete imports, mark healthy imports failed, discard accepted receipts, or mutate owner/source identity to free capacity. Do not bypass RKB/Kaggle admission or writer ownership.

Explicitly prohibited workaround: do not substitute per-book manual book_pages / book_ingest(stage) calls for the mass Launcher queue. Manual page reading of two example books does not restore the system and was stopped by the owner.

## Current live observations (2026-12-26)

- Launcher Relay process: chatgpt-launcher.service, PID observed as 873591, working directory /home/dev/projects/launcher-auto-resume-main-wt, serving 127.0.0.1:8177.
- Relay health: queued=26, claimed=0; book_power.target_books=22, active_books=22, active_by_device={desktop:11,fregat:11}, but only productive_books=1 at the captured probe.
- Both Chrome profiles are online and heartbeat in the current Relay process:
  - desktop / Маяк: 11 slots, commands_enabled=true, heartbeat_current_session=true, active=installed revision 9ecc02edf295f948d5a34050091bf82450cf33d7, runtime_integrity=ok.
  - fregat / Фрегат: same readiness/revision/integrity fields, 11 slots.
- The Relay checkout currently runs main at 9f6c9d735b25aea06186eae9e4334f3f08ec79d9, equal to origin/main. The two Chrome extensions are one release behind the Relay source.
- On Relay restart at 2026-12-26 02:06:04 UTC the queue survived, but queued=26/claimed=0 remained. Restart alone is not a fix.
- A safe service_config readback initially returned null for the RKB reader fields, but that was an allowlist/observability gap, not missing configuration. A read-only /proc/873591/environ audit confirmed presence (not values) of LAUNCHER_STATE_FILE, LAUNCHER_RKB_ACTIVITY_URL, LAUNCHER_RKB_ACTIVITY_TOKEN, LAUNCHER_RKB_SERVICE_CREDENTIAL_ID and LAUNCHER_RKB_SERVICE_CREDENTIAL_EPOCH. RKB logs after the current Relay start show repeated same-host GET /internal/import/activity?ingestion_id=… requests from 127.0.0.1 returning HTTP 200. Current evidence therefore supports that the Activity Reader is configured and responding; do not rotate credentials or change this configuration as a supposed fix. Never print or copy the service token.
- RKB has an existing read-only same-host interface documented in regional-knowledge-base/docs/operations/import-activity-launcher.md: GET http://127.0.0.1:8000/internal/import/activity, technical principal launcher-import-watch, operation scope import_activity, scoped to the existing owner. The RKB docs explicitly state GET is read-only and never wakes Kaggle; resumed book_ingest(status) triggers the existing startup path. Current live configuration and the service credential/descriptor still need exact reconciliation.
- Historical relay journal before restart contains bursts of “RKB activity fetch failed” and “RKB book discovery fetch failed”; Relay MCP calls chatgpt_start also returned tool_error at 2026-12-26 01:58:39–01:58:55 UTC.
- Current RKB MCP service is active; current RKB controller is active. RKB logs captured after 02:13 UTC show successful loopback GETs to /internal/import/activity?ingestion_id=… with HTTP 200 from a local client. The caller has not yet been conclusively attributed; do not assume these requests are from the current Relay process.
- The historical snapshot of RKB registrations had 32 unsettled rows (31 staged, 1 processing). This is RKB intake capacity, not the number of active Launcher book_task records. Inventory must be reconciled by ingestion ID, not inferred from window count.

## Today's candidate regression in Launcher source (not yet confirmed as sole root cause)

The Relay source moved from 9ecc02edf295f948d5a34050091bf82450cf33d7 to 9f6c9d735b25aea06186eae9e4334f3f08ec79d9 via exactly two new commits:
- 2e046426c5f16d9e062e1b49c7171dc32feb3770 — “Let ready Chrome pollers claim shared starts”.
- 9f6c9d735b25aea06186eae9e4334f3f08ec79d9 — “Migrate queued RKB starts and serialize profile claims”.

The root cause is confirmed against the live durable queue snapshot at 2026-12-26 02:20 UTC. The queue contains 88 book_task rows (19 failed, 39 done, 30 active); among the 30 active, 17 are assigned to desktop and 13 to fregat. The authoritative bounded activeBooks() cohort is exactly 11 per profile (22 total), leaving 8 durable overflow waiters (6 desktop, 2 fregat) outside the admitted slots. The 26 queued book starts are all tagged shared_dispatch. For a candidate already inside activeBooks(), the new claim guard counted every other raw active task on the claiming profile: desktop candidates were rejected at 16/11; fregat candidates at 12/11. As a result no poller could claim even an admitted in-slot task. Overflow candidates were separately and correctly paused by #bookPaused as not_in_activeBooks_slice. Live health was queued=26, claimed=0, productive_books=1. Both Chrome pollers were online, current-session verified, commands_enabled=true and runtime_integrity=ok. This establishes a dispatch deadlock in the new shared-claim capacity guard, not a Chrome connectivity failure.

The narrow source fix in relay/queue.mjs now computes the target profile's occupancy from the same bounded activeBooks() cohort exposed by bookPower(), excluding the candidate itself. That admits an in-slot task when it is one of the 11 actually assigned slots, while overflow records remain waiters and cannot increase concurrency above 11. No task, ingestion ID, queue receipt or RKB page state is reset. A new regression test reproduces 12 durable tasks against 11 slots, verifies the first 11 cohort can be claimed, leaves the 12th waiting, and preserves one claimed action per profile.

RKB Activity Reader is not the current blocker: the live Relay process has all required environment keys present (presence only was checked), and the RKB endpoint is returning HTTP 200 for the Relay-style same-host activity requests. The Kaggle-ready wake/resume behavior still requires live end-to-end verification after dispatch is restored.

## Last actions performed in this incident

1. Read-only inspection of Relay queue source and the two commits above.
2. Restarted only chatgpt-launcher.service once at 02:06:04 UTC. It did not restore claims; no further blind restarts.
3. Checked both devices: they are online, commands enabled, current-session heartbeats verified and runtime integrity OK.
4. Read RKB Activity Reader contract. Confirmed it is a separate least-privilege service principal, not the owner token.
5. The assistant briefly attempted manual continuation of two books (e193a73e-3a2b-423f-bad8-bbd3bd5201e2 and ed70ec07-c909-4e7a-9df9-d967a9024aea); the owner stopped this. Do not continue that manual approach. Those two IDs are examples, not the scope of the incident.

## Required next steps (resume from this file)

1. Read this incident file and the registry incident inc_1f6a2a96d6532556259f36a1 before further work. Inspect linked historical incident inc_344b0e11ddcfe2aa84074335 and related recovery incidents as evidence.
2. Inspect the live Relay state file without printing prompts, tokens, private source text or full chat URLs. Report aggregate counts: total book tasks, active tasks by device, tasks included/excluded by activeBooks(), queued/claimed jobs by type, shared_dispatch markers, active task-to-job links, rest/yield state, and exact claim rejection reason per pending book job. Resolve the real LAUNCHER_STATE_FILE from the process environment or service configuration, do not guess the path.
3. Reproduce the claim result with the exact current queue snapshot and a focused regression test. In particular test the case where the raw active task registry contains more than 11 assignments per profile while activeBooks() still reports 11; verify a candidate within the advertised 11 must not be blocked by stale/over-cap records. Do not weaken the 11-slot per-profile concurrency limit.
4. Compare the working pre-change queue logic against the two commits from 2026-12-25. Keep useful serialization and shared-pool behavior, but fix only the demonstrated faulty capacity calculation or stale task accounting. Add tests for two simultaneous pollers, one outstanding browser action per profile, 11 active slots per profile, and queue recovery after Relay restart.
5. Preserve the existing working RKB Activity Reader transport and least-privilege launcher-import-watch principal. Do not rotate credentials unless new evidence proves revocation/expiry. Verify continued HTTP 200 responses during the live Relay tick.
6. Restore auto-discovery/wake-up and resume for all registered ingestion IDs, not just the two examples. Preserve the intake 32-row/8-MiB limits. Respect staged/wait/continue/finalized semantics from the activity reader: no enqueue before 60 minutes of genuine inactivity for automatic discovery; existing active book tasks should use their same IDs and saved RKB cursors.
7. Deploy only from a commit contained in origin/main, preserving unrelated work and currently active services. Verify actual Chrome poll/claim/send/readback, then confirm new RKB TEXT APPLIED receipts in a rolling 10-minute window. Do not call the system recovered until there are multiple unique productive streams and the Kaggle READY wake/resume behavior is observed.

## Acceptance criteria

- Relay queue drains to the number of runnable, admitted tasks; both online profiles can claim work concurrently, one browser command at a time per profile.
- Automatic inventory discovery sees every eligible registered ingestion for the authorized owner, and stale active tasks do not block healthy tasks or consume more than 11 actual slots per profile.
- When Kaggle is cold/unavailable, tasks remain durably queued/waiting without being lost, duplicated, failed, or finalized. When Kaggle becomes READY, normal book_ingest(status) resumes through a fresh ChatGPT window from the saved checkpoint.
- At least 22 unique ingestions are productive where there are 22 runnable, admitted, healthy books; count only newly applied TEXT pages in the rolling 10-minute window. If fewer than 22 are runnable due to a demonstrated blocker/capacity constraint, report exact IDs/reasons rather than inventing concurrency.
- Every healthy registered book remains tracked until RKB says finalized/done.
- No duplicate intake records, no loss/replay of accepted pages, no false finalization, no owner-token reuse, and no violation of the 32 unsettled intake / 8 MiB control limits.

## Evidence references

- Live Relay health at ~2026-12-26 02:20 UTC: queued=26, claimed=0, book_power active=22, productive=1.
- Read-only live queue snapshot: 88 tasks total; 19 failed, 39 done, 30 active; active by device desktop=17/fregat=13; admitted activeBooks desktop=11/fregat=11; 8 overflow waiters; 26 queued book starts, all shared_dispatch; 0 claimed.
- Claim guard evidence: desktop admitted candidates rejected at raw 16/11; Fregat admitted candidates rejected at 12/11. Overflow tasks correctly remain excluded by activeBooks.
- Activity Reader env-key presence confirmed in Relay process and RKB loopback activity GETs returned HTTP 200; no credential mutation performed.
- Fix in worktree: capacity gate now counts the admitted activeBooks cohort rather than all raw active task rows. Regression test plus book-continuity suite: 83/83 PASS; multi-chrome: 2/2 PASS; full npm test: 262/262 PASS. Fix is not yet merged/deployed.
- Live service configuration: chatgpt-launcher.service, working tree launcher-auto-resume-main-wt, env file /home/dev/.config/chatgpt-launcher/secrets.env.
- Relevant Launcher commits: 2e046426c5f16d9e062e1b49c7171dc32feb3770, 9f6c9d735b25aea06186eae9e4334f3f08ec79d9.
- RKB activity reader source: regional-knowledge-base/src/regional_knowledge/import_activity_reader.py.
- RKB Activity Reader runbook: regional-knowledge-base/docs/operations/import-activity-launcher.md.
