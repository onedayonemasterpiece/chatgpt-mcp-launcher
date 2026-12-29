# Multi-agent continuation MVP — 21 October 2026

## Owner decisions (21 October 2026)

- The core of the feature is the conversation **slug**: get it, find the open tab by it (or open it), and continue there.
- Browser automation is fragile, so it does as few fragile steps as possible. No tab tracking and no progress reporting during a job.
- A missed launch is worse than running on a different effort level. ChatGPT remembers the last selected level, so by default the launcher **does not touch the effort picker** (`effort: auto`). An explicitly requested level is tried once; if it cannot be selected or verified, the prompt is still sent and the job message says so.
- Submitting a prompt: the unique Send button; if none is recognised within 3 s, one Enter into the composer (owner decision). A native form submit is not used: ChatGPT ignored it in the live job at 18:58 UTC. Exactly one submission, never twice after an uncertain outcome.
- The launcher never reloads a ChatGPT tab (a reload in the middle of an answer can leave the page stuck). If ChatGPT is still answering in the conversation, continue waits up to 3 minutes for the answer to end; otherwise the job is `blocked` with nothing sent.
- An already open tab is reused: the same conversation for continue/open/read, an empty "New chat" page for start. If that page holds someone's unsent draft, nothing is typed there and the new chat starts in a fresh tab.
- The launcher sits in dot's chain of helpers, so it must be able to confirm a result: `chatgpt_read_reply` returns the text of the last ChatGPT reply (text, not screenshots: a screenshot permission would make Chrome disable the extension until the owner re-approves it).

## Result reporting by ChatGPT itself

Owner decision (21 October 2026): results are not read from the screen. To make the app available to the conversation, the extension acts like a person: 2 s after the prompt it puts the caret at the end, pastes `@Chatgpt task lancher` as a separate line, waits 7 s for the app picker, then with the caret at the end presses space to pick the app, and only then submits. Every prompt that Chrome sends ends with a short service note asking the ChatGPT conversation to call the same app's `chatgpt_report(job_id, status)`: `started` as soon as it begins, then `done` with a short `summary` (or `failed` with the reason). `chatgpt_task_status` shows `model_status`, `model_summary` and times. A `started` report proves delivery, so it turns `needs_review` into `sent`. `chatgpt_read_reply` remains only as a fallback.

## MCP tools

- `chatgpt_start({prompt, effort?, device_id?, request_id?, slack_thread_url?})` — new chat. `chatgpt_task_status` later returns `chat_url` and `chat_id` (slug).
- `chatgpt_continue({chat_ref | chat_url, prompt, ...})` — exactly one of `chat_ref` / `chat_url`. `chat_ref` is a slug, a full URL, or the job ID that created the chat. Reuses the open tab with that conversation or opens it.
- `chatgpt_open({chat_ref | chat_url, device_id?, request_id?})` — bring the conversation to the front without sending anything. Final status `opened`, never `sent`.
- `chatgpt_read_reply({chat_ref | chat_url, device_id?, request_id?})` — legacy, unreliable fallback for the last reply: ChatGPT may expose no readable message DOM. It never types/clicks; an empty `last_user_text` is **not** evidence of non-delivery.
- `chatgpt_reconcile({job_id, device_id?, request_id?})` — read-only Chrome verification of an existing `needs_review` delivery or `sent` job with `execution=unconfirmed`. The exact per-job marker proves delivery; a visible user turn containing it followed by a nonempty assistant turn **after generation has stopped** proves `execution=page_completed` on the original job. This is separately persisted (`page_completed_at`), never fabricated `model_status=done`. No affirmative evidence leaves the original uncertain. Poll the reconciliation job, then inspect the original; no retry, new chat, or prompt text is returned.
- Tab cleanup is local Chrome housekeeping only, not an MCP/Relay action or report. After foreground work and due schedules are drained, the extension may close one inactive ChatGPT tab only when it has been idle for at least 24 hours and a read-only probe confirms there is no unsent draft and no answer being generated. The saved conversation remains in ChatGPT and can be reopened by `chatgpt_continue`.
- `chatgpt_list_chats({device_id?, limit?})` — conversations started or continued through the launcher, newest first: `chat_url`, `chat_id`, first/last seen, source and last job ID. No prompt or reply text.
- `chatgpt_task_status({job_id})`, `chatgpt_device_status({device_id?})` — unchanged.

`request_id` is an idempotency key: repeating it returns the same job instead of a second submission.

## Limited continuation / automatic new-window handoff (23 October 2026)

A confirmed new chat starts with `continuation_count=0` after its real ChatGPT `/c/<id>` is observed. Each real chat has a durable counter in the existing protected `chats` JSON registry; the initial `start`, reads and opens do not count. Exactly five confirmed `continue` deliveries can go to that chat; a sixth requested continuation becomes an actual browser `start` in a new window. **A missing/null/invalid counter in any legacy entry is unknown, not zero**: the very next continuation starts a new window, with no historical reconstruction.

The relay constructs a bounded handoff from the predecessor URL, the **full** original opening prompt when it fits (otherwise a truncated excerpt with the source-chat link), and the current prompt. It persists the pending job before Chrome claims it, and returns the real new chat ID and URL only from confirmed Chrome evidence; `previous_chat_url` and `successor_chat_url` preserve the lineage. An unconfirmed new chat address returns `needs_review`, never fabricated success. Agents must follow the returned new `chat_id` for later requests: a subsequent request against a predecessor with an established successor is rejected and names the new URL rather than spawning a duplicate window. No previous tab is closed automatically.

The same serialized queue and `request_id` guard perform admission. A `queued`/`claimed` send, ambiguous `needs_review`, active `started`/`progress`, or unconfirmed outcome blocks another continue/handoff of the same line of work. A `sent` continuation increments exactly once (Chrome report or ChatGPT `chatgpt_report`) and is saved atomically with the job status; a definite `blocked`/`expired` does not consume the slot. A duplicate `request_id` returns its original job across restarts. Once a completed job is evicted from the bounded 500-job working queue, a compact durable receipt (identity, request digest, status, no prompt body) still prevents duplicate sends; uncertain `needs_review` or unconfirmed sends cannot be evicted merely to make space, so capacity can be rejected rather than lose safety evidence. The existing proven-blocked fallback stays intact; an unknown delivery is never retried automatically. These checks use no additional browser permissions, services or live deployment.

## Registry

`chats` lives in the existing protected JSON queue state (max 2000 entries) and survives relay restarts and pruning of old jobs. Only canonical `https://chatgpt.com/c/<id>` and `https://chatgpt.com/g/<project>/c/<id>` URLs are accepted (no query, fragment, credentials or lookalike hosts). A URL is recorded only from a job's final report (`sent`/`opened`/...), never invented before ChatGPT shows the real `/c/` address; a new chat waits up to 60 seconds for that address after submit.

## Job states

`queued → claimed → sent | opened | read | blocked | failed | needs_review | expired`. No job stays in progress for more than 15 minutes (owner decision: no internal state may hang or stay ambiguous): a job Chrome never picked up becomes `expired` (nothing sent, and an old prompt is never sent later); a claimed job without a report becomes `needs_review` (start/continue) or `failed` (open/read, repeating is safe), and a late real report from Chrome replaces that status. Every job result carries `job_id` and a plain `next_step` for the calling agent; the MCP `initialize` result carries the workflow as `instructions`. `sent` means the prompt was delivered (composer cleared or new `/c/` address), not that the model answered; use `chatgpt_read_reply` for the answer. `needs_review` is never retried automatically. An existing unsent user draft blocks the job instead of being overwritten; only the launcher's own earlier unsent attempt with the same prompt is replaced. The inserted prompt is checked by its letters and digits only, because the ChatGPT editor reformats line breaks, quotes and arrows (dot's multi-line prompt at ~19:50 UTC was blocked with "Could not enter prompt").


## Unknown-delivery reconciliation (23 October 2026)

If Chrome reports `Frame 0 was removed` after a Send click, it cannot infer failure: navigation may have accepted the message before detaching the frame. The background worker now tries **one read-only** check in the newly rendered frame; it converts the original action to `sent` only when its unique per-job callback marker is visible in the correct conversation. No second click, Enter, or send is attempted.

For a persisted `needs_review` delivery **or** a `sent` job with `execution=unconfirmed`, call `chatgpt_reconcile({job_id: ORIGINAL_JOB_ID, request_id: UNIQUE_KEY})`; poll its `job_id`, then inspect the original. A marker in a visible user turn (or a single `main` outside the composer) confirms **delivery** only. Completion additionally requires the identified user turn, a subsequent visible assistant turn with text, and generation not in progress. The relay persists `page_completed_at` and exposes `execution=page_completed`, leaving `model_status` unchanged; the ordinary `continue` guard then permits the next turn. If message roles, marker, answer or completion cannot be observed, no conclusion is drawn. The check returns only categorical evidence, never page text. Repeated `request_id` is idempotent; concurrent pending checks coalesce.

This does **not** authorize force-resolving historical unknown jobs: if the page still exposes no objective evidence, the original remains `needs_review`, awaiting a real late Chrome/model receipt. This is an explicit safety boundary rather than a claim that every legacy uncertainty is repairable. No mass registry edit, new service, browser permission, or automatic tab closure is introduced.

## Privacy

Owner decision (21 October 2026): the last ChatGPT reply of a conversation is returned through the private, authenticated MCP only by an explicit `chatgpt_read_reply` call. Screenshots, DOM dumps, cookies and prompts are never returned. Slack completion is confirmed separately with the Slack tool.

## Events and coordination (22 October 2026)

dot's request, kept minimal: no new orchestrator, all existing tools unchanged.

**Protocol.** OpenAI MCP Events need MCP `2026-07-28`. The relay serves it next to the `2025-11-25` handshake: `server/discover` advertises `capabilities.events`, and modern requests (`params._meta["io.modelcontextprotocol/protocolVersion"]`) get `resultType`, `cacheScope`/`ttlMs` and `_meta.serverInfo`; other versions get `-32022`. Legacy clients get exactly the old responses. Checked with the MCP Python SDK 2.3.0 client in both `auto` (discover) and `legacy` modes.

**Events** (`events/list`, `events/subscribe`, `events/unsubscribe`; webhook delivery as in projects-hub):

- `chatgpt_launcher.job_update`: ChatGPT reported `done`/`failed`; the job became `blocked`, `failed`, `needs_review`, `expired` or `closed`; or the agent went silent (`execution: unconfirmed`). Payload: `job_id`, `request_id`, `chat_id`, `chat_url`, `action`, `status`, `execution`, `summary` (≤ 500 characters: the model's summary or the reason), `at`. Never prompt or chat text.
- `chatgpt_launcher.coordination_reminder`: see below.

Subscribing verifies the callback with a signed challenge. Events are signed with Standard Webhooks (`webhook-id` = `eventId`), sent only over HTTPS to public addresses without redirects, at most 5 attempts with backoff (none after 410/413/other permanent 4xx; 410 marks the subscription gone). The `eventId` is derived from the fact itself, so a repeated report or a retry never yields a different event. Subscriptions (secret encrypted with a key derived from the relay token, TTL ≤ 24 h, refreshed by ChatGPT) and undelivered events live in the same state file and survive restarts. `chatgpt_device_status` shows `events` (subscriptions, last delivery and error, pending/failed counts, events emitted while nobody was subscribed) and `coordination`.

**Execution** (separate from delivery `status`): `not_started`, `awaiting_confirmation`, `started`, `progress`, `page_completed` (positive page observation tied to this job; **not** a model `done`), `done`, `failed`, `unconfirmed` (report absent or stale), `unknown`. A late `started`/`progress` never undoes `done`/`failed`; a late model `done`/`failed` takes precedence over page observation. No generation indicator, empty composer, or elapsed timeout is sufficient by itself.

**Coordination reminder.** `chatgpt_coordination_set(goal, min_agents=2, idle_minutes=15, pause_minutes?, pause_reason?)` opens or updates it; `chatgpt_coordination_close(reason?)` ends it. Active agents are conversations whose latest job reports `started`/`progress` and is not silent. While fewer than `min_agents` are active for `idle_minutes`, one reminder is sent (goal, counts, up to 10 unfinished jobs), then at most once per `idle_minutes`. A pause needs a reason and a duration; paused time does not count, and reminders resume when it expires. It never starts agents; finishing one of dot's replies does not close it.

**Blocked agents (22 October 2026).** An agent that cannot go on without someone's decision reports `chatgpt_report(status="blocked", summary = which decision, from whom)`; `job_update` carries `execution: blocked` and `next_step` tells dot to pass that exact question to the owner and then pause the coordination with that reason. `blocked` is not final: work resumes either in the agent's own chat (the agent reports `started`/`progress` on the same job; it counts as active again) or through a new `chatgpt_continue` from dot. A second blocker after resuming produces a new event; a repeated identical report does not.

**A line of work is never lost (22 October 2026, owner decision).** Live continues with long prompts containing links were refused although the text was in the composer: ChatGPT turns links into Slack/GitHub chips, so the composer text is not character-identical. The prompt check now accepts "starts like the prompt, holds its end (the line with the job_id), similar size". And when a continue cannot be delivered (`blocked`: page stuck on "connection lost, waiting for the full answer" for 90 s, a foreign draft, an editor that refuses input), the relay immediately starts the same prompt in a new chat, prefixed with the chat it continues; `fallback_job_id` / `fallback_of` link the two jobs, `job_update` carries them, and `next_step` tells dot to follow the new job's `chat_id`. The old chat and any draft in it are left untouched; a failed fallback start does not cascade.

**Window state instead of screenshots.** A `blocked` or `needs_review` job carries `page_state` (also in `job_update`): `url_kind`, `composer` (present/missing/ambiguous), `composer_text` (empty/our_prompt/other_draft), `answering`, `connection_lost`, `user_messages`, `assistant_messages`. Plain fields only, no page text; no screenshot permission is needed.

**Do not depend on ChatGPT's markup (22 October 2026).** A live probe found 5652 elements with only two `data-testid` values (header only) and no message markers at all; the markup changes and cannot be relied on (owner: it likely changes on purpose). So "is the agent still answering" now comes from the launcher's own state: a continue is refused while a prompt to that chat is queued/claimed or while its agent last reported `started`/`progress` (until it reports done/failed/blocked or goes silent → `unconfirmed`). Results come from `chatgpt_report`; `chatgpt_read_reply` is an unreliable fallback that says so when the page text cannot be read. The normal send path still uses only the composer, labeled Send button and Enter. The opt-in read-only reconciliation inspects recognized rendered user/assistant turns; if ChatGPT exposes no reliable turn structure, page execution remains unconfirmed.

## Persistent project goals (23 December 2026)

A goal is plain text, separate from the optional multi-agent coordination reminder:

- `chatgpt_goal_set(goal_id, goal_prompt, interval_minutes, lanes)` stores the supplied `goal_prompt` string in the existing Relay queue file. It starts a NEW chat immediately for each lane, then the existing minute tick starts another NEW chat when that lane's interval is due. Default cadence is 30 minutes.
- Each window receives the `goal_prompt` text unchanged. The Relay adds only the lane identity and the technical completion-reporting note; it does not interpret the prompt, require a project document, or impose a memory/read order. Each goal defines those instructions in its own text.
- `chatgpt_report(status="done")` completes one window only. `goal_done=true` marks its lane complete. The overall goal becomes done only after every configured lane has reported completion.
- Once a successor chat has a confirmed real URL, the Relay queues closure of earlier chats in that goal lane. It uses the existing safe `close` action: tabs still generating or holding an unsent draft remain open and are retried later. Ordinary start/continue jobs do not close predecessor tabs.
- `chatgpt_goal_status(goal_id?)` reads the persisted goal prompt and lane checkpoints. No second timer, service, database, queue, browser probe loop, or active-window lock is introduced.
