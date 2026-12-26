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

- Launcher Relay process after hotfix deployment: chatgpt-launcher.service, PID 899537, working directory /home/dev/projects/launcher-auto-resume-main-wt at main commit b6347bb4c9bf85bb718a85ddff6d553fa0950e99, serving 127.0.0.1:8177.
- Before hotfix deployment: queued=26, claimed=0, productive_books=1. After PR #157 merge and controlled Relay restart, the queue began draining. Sanitized durable queue snapshot at 2026-12-26T02:38:29.438Z: 88 tasks total (19 failed, 39 done, 30 active); active raw assignments desktop=16/fregat=14; admitted activeBooks desktop=11/fregat=11; 8 overflow waiters; job statuses sent=1382, needs_review=285, blocked=1, queued=24, claimed=2. Queued actions: start=6, close=17, reconcile=1. A later live health probe showed queued=15, claimed=1, active_books=22, admitted 11+11, productive_books=2. Queue counts are not the success metric; see the TEXT APPLIED window below.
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

The narrow source fix in relay/queue.mjs computes target-profile occupancy from the same bounded activeBooks() cohort exposed by bookPower(), excluding the candidate itself. It admits an in-slot task while overflow records remain waiters and concurrency stays <=11/profile. No task, ingestion ID, queue receipt or RKB page state was reset. Regression coverage reproduces 12 durable tasks vs 11 slots across a Relay restart and preserves one claimed browser action/profile.

Release evidence: PR #157 (https://github.com/onedayonemasterpiece/chatgpt-mcp-launcher/pull/157), commit b6347bb4c9bf85bb718a85ddff6d553fa0950e99, Windows acceptance CI success; book-continuity 83/83 PASS, multi-chrome 2/2 PASS, full npm test 262/262 PASS. The commit was fast-forwarded into the live main checkout and only chatgpt-launcher.service was restarted (new PID 899537). The two profiles then claimed and sent queued book starts; the queue drained and RKB TEXT APPLIED resumed. This fixes the demonstrated Launcher dispatch deadlock.

RKB Activity Reader remains configured and responding. However, the separate Kaggle/Dataset writer checkpoint is still pending (SnapshotError); a BGE WebSocket READY_ACK/channel-ready event is not proof of read_ready or verified Saved. Kaggle cold-to-ready wake/resume remains an explicit unverified acceptance test.

## Last actions performed in this incident

1. Reproduced the claim deadlock against the exact durable queue snapshot and added the focused regression test.
2. Merged PR #157 and fast-forwarded the live Launcher checkout to main b6347bb4c9bf85bb718a85ddff6d553fa0950e99. Restarted only chatgpt-launcher.service; no RKB API/controller or Kaggle runtime restart was issued by this hotfix.
3. Verified live queue dispatch resumed: both Chrome profiles claimed/sent queued book starts, active 11+11 slots remained bounded, queued jobs drained from 26 to 15. At a later probe one start and one close were claimed in parallel on separate profiles.
4. Verified real RKB TEXT APPLIED again. Window 2026-12-26 03:28:51.059755–03:38:51.059755 Europe/Berlin: 3 unique productive streams / 10 new TEXT pages, zero reject/unknown and zero pending-unknown. Exact streams: Этот удивительный песок (ce108ad0-ba50-460c-ab7d-ce092daa0105, pages 8–10); Liv-, Esth- und Curländisches Urkundenbuch Bd.12 (ec608610-de22-417c-baec-0cdbe6290454, pages 0–1); Beiträge zur Kunde Preußens Bd.4 (a4d881b1-72a1-40e5-a595-0d580b20c5f1, pages 381,469–472).
5. Checked both devices: online, commands enabled, current-session heartbeats and runtime integrity verified. The current health sample showed 22 active slots and 2 productive recent books at that separate instant; this must not be conflated with the 10-minute TEXT APPLIED count.
6. RKB API experienced an OOM kill during the post-dispatch attempts. It restarted under systemd (PID 903327, NRestarts=46). Its own cgroup has no MemoryMax (max); current RSS later ~59–170 MiB and cgroup peak since restart ~744 MiB. The common user@1001.service ancestor cgroup has cumulative oom_kill=49 and peak ~2.465 GiB; host RAM ~2.71 GiB. A read-only process snapshot showed OpenCode ~764 MiB RSS, Launcher ~210 MiB and RKB API ~170 MiB, plus tunnel and other services. This establishes host memory pressure/competition, but not which individual process caused each historical OOM event. Do not kill another project or raise quotas without further evidence/authorization.
7. RKB logs after API restart show active recovery phases (capture/original_caption/snapshot_status) accepted by Kaggle controller, but target_dataset_checkpoint remains pending due SnapshotError. Channel READY_ACK is not read_ready or verified Saved. Existing checkpoint incident inc_03be1a0ac1836f94e28e6aac remains relevant.
8. Genuine page/source blockers remain visible in existing tasks: Die Haupt- und Residenz-Stadt Königsberg (e58451fe-893f-49ad-9e18-080a9339c700) at cursor 352 and Beiträge Bd.6 (0d10035e-96fa-4833-b08a-67a98f6e5fbd) at cursor 592 both return native_original_page_unavailable. Do not skip those pages, reset cursors or create duplicate ingestions. Other tasks such as Bridge to Nowhere and Constructing Identity saw internal RKB MCP errors during the API OOM window; preserve unknown SEM outcomes and reconcile before any retry.
9. The assistant briefly attempted manual continuation of two example books earlier in this chat; the owner stopped this. Do not continue manual per-book reading as a substitute for the mass Launcher queue. All recovery work must stay inside the durable queue/task model.

## Required next steps (resume from this file)

1. Read this incident file and registry incident inc_1f6a2a96d6532556259f36a1 before further work. Read linked historical Launcher recovery incident inc_344b0e11ddcfe2aa84074335 and checkpoint incident inc_03be1a0ac1836f94e28e6aac before touching RKB/Kaggle state.
2. Do not re-open the Launcher deadlock patch unless new evidence shows the same slot-gate regression. It is already merged/deployed at b6347bb4c9bf85bb718a85ddff6d553fa0950e99 and its tests are green. Monitor live Relay health, both Chrome device heartbeats and the sanitized durable queue summary. Maintain one claimed browser action/profile and 11 admitted slots/profile; overflow tasks remain durable waiters.
3. Re-run the exact rolling 10-minute TEXT APPLIED metric and increase from the last confirmed 3/22 streams, 10 pages. Count only unique ingestion IDs with newly APPLIED TEXT. Do not count open windows, queue entries, accepted-only pages or health.book_power as productive streams.
4. Investigate RKB API/system memory pressure using host-level resource/cgroup evidence before increasing concurrency. The common user@1001 cgroup has cumulative OOM-kill events and a multi-gigabyte peak; do not kill OpenCode/other projects or tune quotas without an independently established cause and authorization. Keep RKB API/controller alive; do not restart them casually.
5. Reconcile Kaggle's exact Dataset checkpoint SnapshotError using the existing recovery incident and durable recovery-phase receipts. Distinguish channel READY_ACK from writer read_ready and verified Saved. Do not claim cold-to-ready wake/resume until a real cold/warm transition is observed and the same durable ingestion resumes through a fresh window.
6. Keep model work inside the durable book_task queue. Reconcile failed/blocked model turns against their exact job report and safety marker; never retry a client-safety rejection. For unknown outcomes on SEM-only stages, inspect exact pending receipt/status before replay; never re-send accepted TEXT.
7. Resolve source availability blockers at original cursors 352 (ingestion e58451fe-893f-49ad-9e18-080a9339c700) and 592 (ingestion 0d10035e-96fa-4833-b08a-67a98f6e5fbd) through the existing original-source/receipt workflow. Do not skip physical pages, move cursor forward or create duplicate ingestions.
8. Preserve RKB's 32-unsettled-intake/8-MiB control limits. Do not register duplicates, finalize incomplete books, mark healthy imports failed, discard accepted receipts or weaken owner/source permissions.
9. Keep this incident open until 22 unique streams are productive where 22 books are runnable, admitted and healthy; every healthy registered book remains tracked to RKB finalized/done; Kaggle READY wake/resume is proven; and no accepted page/receipt is lost or replayed. When fewer than 22 are runnable, record exact blockers and do not invent concurrency.

## Acceptance criteria

- Relay queue drains to the number of runnable, admitted tasks; both online profiles can claim work concurrently, one browser command at a time per profile.
- Automatic inventory discovery sees every eligible registered ingestion for the authorized owner, and stale active tasks do not block healthy tasks or consume more than 11 actual slots per profile.
- When Kaggle is cold/unavailable, tasks remain durably queued/waiting without being lost, duplicated, failed, or finalized. When Kaggle becomes READY, normal book_ingest(status) resumes through a fresh ChatGPT window from the saved checkpoint.
- At least 22 unique ingestions are productive where there are 22 runnable, admitted, healthy books; count only newly applied TEXT pages in the rolling 10-minute window. If fewer than 22 are runnable due to a demonstrated blocker/capacity constraint, report exact IDs/reasons rather than inventing concurrency.
- Every healthy registered book remains tracked until RKB says finalized/done.
- No duplicate intake records, no loss/replay of accepted pages, no false finalization, no owner-token reuse, and no violation of the 32 unsettled intake / 8 MiB control limits.

## Evidence references

- Before-fix Relay health (~02:20 UTC): queued=26, claimed=0, book_power active=22, productive=1.
- Before-fix durable queue audit: 88 tasks total; 19 failed, 39 done, 30 active; raw assignments desktop=17/fregat=13; admitted activeBooks desktop=11/fregat=11; 8 overflow waiters; 26 queued book starts all shared_dispatch; 0 claimed.
- Confirmed deadlock: admitted desktop candidates rejected at raw 16/11, Fregat at 12/11. Overflow tasks correctly remained excluded by activeBooks.
- PR #157 merged and deployed in live Relay at b6347bb4c9bf85bb718a85ddff6d553fa0950e99; fix uses bounded activeBooks cohort for occupancy. Tests: 83/83 book-continuity, 2/2 multi-chrome, 262/262 full npm test, Windows acceptance CI success.
- Post-deploy queue health: later live sample queued=15, claimed=1; active=22, productive_books=2 at that instant. Two independent profiles have claimed starts/close jobs as serial browser executors.
- Exact RKB measurement 03:28:51–03:38:51 Europe/Berlin: 3 unique TEXT APPLIED streams, 10 pages, 0 rejects/unknown, 0 pending-unknown. Target remains 22/22, so mass import is partially restored but not yet at target.
- RKB Activity Reader keys are present and loopback endpoint returns HTTP 200. No secret values were read or changed.
- RKB API OOM evidence: old API process killed by kernel, status=9/KILL; systemd NRestarts=46. Current process cgroup MemoryMax=max, cgroup peak after restart ~744 MiB. Shared user@1001 cgroup peak ~2.465 GiB, oom_kill=49 cumulative; physical RAM ~2.71 GiB. Snapshot top RSS: opencode ~764 MiB, Launcher ~210 MiB, RKB API ~170 MiB. Correlation is resource contention; individual OOM causality not fully established.
- Dataset checkpoint remains pending with SnapshotError; do not treat channel READY_ACK as read_ready or Saved. Relevant open RKB checkpoint incident: inc_03be1a0ac1836f94e28e6aac.
- Known original-page blockers: e58451fe-893f-49ad-9e18-080a9339c700 at cursor352 and 0d10035e-96fa-4833-b08a-67a98f6e5fbd at cursor592 return native_original_page_unavailable. No cursor skip/finalize/duplicate attempted.
- Live service configuration: chatgpt-launcher.service, working tree launcher-auto-resume-main-wt, env file /home/dev/.config/chatgpt-launcher/secrets.env.
- Relevant Launcher commits: 2e046426c5f16d9e062e1b49c7171dc32feb3770, 9f6c9d735b25aea06186eae9e4334f3f08ec79d9.
- RKB activity reader source: regional-knowledge-base/src/regional_knowledge/import_activity_reader.py.
- RKB Activity Reader runbook: regional-knowledge-base/docs/operations/import-activity-launcher.md.
