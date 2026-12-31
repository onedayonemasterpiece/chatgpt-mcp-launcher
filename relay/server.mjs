import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { resolve } from 'node:path';
import { FileQueue } from './queue.mjs';
import { DeliveryError, sealer, webhookSender } from './events.mjs';

const VERSION = '2025-11-25';
// MCP 2026-07-28 (needed for OpenAI MCP Events) is served next to the
// 2025-11-25 handshake; a client picks one with server/discover.
const MODERN = '2026-07-28';
const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const SERVER_INFO = {name:'chatgpt-local-chrome-launcher',version:'0.4.0'};
const INSTRUCTIONS = [
  'Drives ChatGPT in the owner\'s own Chrome. Every action is a job: the call returns job_id at once, the browser does the work within seconds to a few minutes.',
  'Workflow:',
  '1. New conversation: chatgpt_start(prompt). Then call chatgpt_task_status(job_id) every ~20 s until status is no longer queued/claimed. On "sent" keep chat_id: it identifies this conversation from now on.',
  '2. Result: ChatGPT itself reports back through MCP. chatgpt_task_status(job_id) shows model_status (started, then done/failed) and model_summary. Fallback if it never reports: chatgpt_read_reply(chat_ref = chat_id). For needs_review or unconfirmed execution, use chatgpt_reconcile(job_id): read-only proof of the exact job marker and (if observable) its finished assistant reply. Page completion is separate from model done; no proof keeps uncertainty.',
  '3. Follow-up: chatgpt_continue(chat_ref = chat_id, prompt). The launcher permits at most FIVE delivered continuations per real chat_id; at count 5, or whenever an old count is unknown/missing/null, this call automatically creates ONE new ChatGPT chat with context. Follow the NEW chat_id in chatgpt_task_status. A new start begins at count 0.',
  '4. With two Chrome profiles connected, every new non-book chatgpt_start and every persistent-goal window is pinned to Mayak (desktop), even when launcher/device_id requests Fregat. RKB book imports keep their shared, load-balanced queue across both profiles. For a known existing conversation, continue/open/read automatically resolve its owning profile; an explicit different profile is rejected. chatgpt_list_devices shows both profiles and their online/update/slot status. Each profile has its own device token; both ChatGPT accounts use the same MCP connection.',
  '5. Lost a chat_id: chatgpt_list_chats.',
  'Fleet-wide operations: chatgpt_activity_log(window_minutes, limit) returns one timeline and summary for book imports, persistent goals and independent tasks. Local Chrome tab cleanup is not sent to Relay. Use the activity log to diagnose queue/load instead of reconstructing the picture from individual task_status calls.',
  'Autonomous RKB books: chatgpt_start(book: {books:[{ingestion_id, title}], continuation_prompt}) keeps an ordered list; each book title is required and appears in every prompt/status. RKB import activity (not ChatGPT/model) determines book finalization/blocker. Completion of a ChatGPT turn can start another turn; after RKB finalized/done the next book starts in a new chat. Chrome performs tab cleanup locally only after foreground work drains; close is never a Relay task or report. Two replacement chats without RKB operations produce one factual Slack alert.',
  'Events: subscribe to chatgpt_launcher.job_update to be woken when a job finishes, is blocked/failed/needs review/expired, or the agent goes silent. execution separates work from delivery: awaiting_confirmation, started, progress, page_completed (read-only observation, not model done), done, failed, unconfirmed (no confirmation).',
  'Coordination (optional reminder): chatgpt_coordination_set(goal, min_agents, idle_minutes) and subscribe to chatgpt_launcher.coordination_reminder; you are reminded while fewer agents than min_agents report started/progress for longer than idle_minutes. Pause only with a reason and a duration; close it explicitly when the whole work is done or cancelled.',
  'Persistent goals: chatgpt_goal_set(goal_id, goal_prompt, interval_minutes, lanes) stores the caller-supplied goal as plain text and inserts it unchanged into each new window. Relay adds only lane identity and completion reporting; different goals can contain different prompt text. Every lane runs on Mayak (desktop), regardless of launcher/device_id. A lane is preloaded into the Chrome local queue for its scheduled time and runs at that time with priority; each lane repeats at interval_minutes until that lane reports goal_done=true.',
  'A job that sent nothing (blocked/expired/failed) is repeated with chatgpt_retry(job_id): exact same prompt, same chat.',
  'Rules: each result has next_step; follow it. Give every start/continue a unique request_id, reuse it for a lost response. Continuation count changes only once on confirmed delivery, not on queued/blocked attempts. Never continue/handoff an active or uncertain job (needs_review/unconfirmed): first reconcile it, never blind retry. Chrome closes only verified idle stale tabs locally after foreground work and due schedules are drained; Relay receives no close job or report. Jobs stuck queued: check chatgpt_device_status.',
].join('\n');
const CHAT_REF = {type:'string',description:'Which conversation: the chat_id from chatgpt_task_status or chatgpt_list_chats (preferred), a full https://chatgpt.com/c/... URL, or the job_id that created the chat.'};
const CHAT_URL = {type:'string',description:'Alternative to chat_ref: full https://chatgpt.com/c/... URL. Pass chat_ref or chat_url, not both.'};
const COMMON = {
  device_id: {type:'string',description:'Optional technical device ID. Existing-conversation operations use the registered owner; new non-book starts and persistent goals always use Mayak. Book-import routing is unchanged.'},
  launcher: {type:'string',description:'Choose a Chrome profile for owner-scoped operations and diagnostics. New non-book starts and persistent goals always use Mayak; book-import routing is unchanged.'},
  request_id: {type:'string',description:'Your unique ID for this action, e.g. a UUID. Repeating a call with the same request_id returns the same job instead of acting twice: use it after a timeout or lost response.'},
};
const PROPS = {
  prompt: {type:'string',minLength:1,maxLength:30000,description:'Message to send to ChatGPT.'},
  effort: {type:'string',enum:['auto','medium','high','xhigh'],description:'Leave unset: ChatGPT keeps its current reasoning level. An explicit level is tried once and never blocks sending.'},
  slack_thread_url: {type:'string',description:'Optional Slack thread permalink; ChatGPT is asked to post its result there (not guaranteed).'},
  scheduled_at: {type:'string',format:'date-time',description:'Optional ISO-8601 time. Relay may pre-deliver this job into Chrome local storage; it will not execute before this time and becomes highest priority when due. Maximum 3 days ahead.'},
  ...COMMON,
};
const TOOL_LIST = [
  {
    name:'chatgpt_start', description:'Add a NEW ChatGPT conversation task. Chrome fetches available tasks in batches (up to 16) and stores them in its durable local stack; it executes that stack serially without a Relay round-trip between tasks. Optional scheduled_at preloads the task locally but it is never sent before that time; when due it outranks ordinary work. New non-book starts run on Mayak (desktop); RKB books keep their shared, balanced routing across Mayak and Fregat. Returns job_id; use chatgpt_task_status to observe asynchronous delivery and model status. Follow-ups use chatgpt_continue.',
    inputSchema:{type:'object', properties:{...PROPS,book:{type:'object',
      description:'Durable ordered reading of 1-32 books; each title is required for readable prompts. RKB is authoritative for progress and completion.',
      properties:{books:{type:'array',minItems:1,maxItems:32,items:{type:'object',properties:{
        ingestion_id:{type:'string',description:'Canonical ingestion UUID required by RKB read-only activity API.'},
        telegram_original:{type:'string',description:'Optional saved Telegram original locator associated with ingestion_id.'},
        title:{type:'string',minLength:1,maxLength:300,description:'Required human-readable title shown first in every ChatGPT prompt and status.'}},
        required:['ingestion_id','title'],additionalProperties:false}},
        continuation_prompt:{type:'string',description:'Full follow-up text; each new chat begins with book_ingest(status) on current ingestion.'}},
      required:['books','continuation_prompt'],additionalProperties:false}},
      required:['prompt'], additionalProperties:false},
  },
  {
    name:'chatgpt_continue', description:'Continue a line of work by chat_id. If launcher/device_id is omitted, Relay resolves the conversation owner from its saved chat/job registry; an explicit different profile is rejected. At most 5 confirmed continuations are delivered to one existing chat. If it already has 5, OR its legacy count is missing/null/unknown, the launcher automatically sends this prompt in a NEW chat in the same profile (with source link and available original prompt). Poll chatgpt_task_status and switch to the returned NEW chat_id/url; previous_chat_url links the predecessor. Once successor_chat_url is known, continuing the old predecessor is rejected with that successor link, not forked. In-flight/uncertain work blocks handoff; duplicate request_id stays idempotent even after bounded job pruning. Never retry needs_review blindly. No old tab is closed.',
    inputSchema:{type:'object',properties:{chat_ref:CHAT_REF,chat_url:CHAT_URL,...PROPS},required:['prompt'],additionalProperties:false},
  },
  {
    name:'chatgpt_read_reply',description:'Unreliable fallback (ChatGPT page markup often cannot be read; prefer model_status/model_summary): get the text of the last ChatGPT reply in a conversation (chat_ref = chat_id). Never types or sends. Returns job_id; chatgpt_task_status then has reply_text, last_user_text (the last message sent in that chat: use it to check whether your prompt arrived), and reply_generating = true while ChatGPT is still writing (read again later).',
    inputSchema:{type:'object',properties:{chat_ref:CHAT_REF,chat_url:CHAT_URL,...COMMON},additionalProperties:false},
  },
  {
    name:'chatgpt_reconcile',description:'Read-only check of an existing needs_review delivery OR sent job with unconfirmed execution. A visible exact job marker proves delivery. Only a visible assistant answer after the matching user turn, with generation finished, records execution=page_completed on the ORIGINAL job; model_status is NOT changed to done. No marker, incomplete answer or unreadable DOM never clears uncertainty. Does not submit, retry or create chats. Poll the reconciliation job and inspect the ORIGINAL job_id.',
    inputSchema:{type:'object',properties:{job_id:{type:'string',description:'Exact needs_review or sent/unconfirmed start/continue job_id; not a conversation ID.'},...COMMON},required:['job_id'],additionalProperties:false},
  },
  {
    name:'chatgpt_task_status', description:'Status by job_id: queued/claimed, sent, read, opened, blocked (nothing sent), expired (never claimed), needs_review (may be sent; reconcile before any repeat/continue), failed. Exposes current chat_id/chat_url, continuation_count (integer 0..5 or null unknown), and for automatic new-chat handoff previous_chat_url plus delivery_action=start; model_status is separate. Never invent a new chat ID; no in-flight job stays claimed over 15 min.',
    inputSchema:{type:'object',properties:{job_id:{type:'string',description:'job_id returned by start/continue/read_reply/open.'}},required:['job_id'],additionalProperties:false},
  },
  {
    name:'chatgpt_activity_log',
    description:'One fleet-wide operational view, not a per-job lookup. Summarizes the recent queue and chronological timeline across RKB imports, persistent goals and independent tasks. Shows per-device load, queue age, queue-wait time, browser-action time, model-work time, book progress and goal cadence. It omits prompts and reply text. Local tab cleanup is not sent to Relay. Use this for overall Launcher diagnosis.',
    inputSchema:{type:'object',properties:{
      window_minutes:{type:'integer',minimum:1,maximum:1440,description:'Look-back window in minutes; defaults to 60, maximum 24 hours.'},
      limit:{type:'integer',minimum:1,maximum:300,description:'Maximum timeline rows; summary covers the full window. Defaults to 200.'}
    },additionalProperties:false},
  },
  {
    name:'chatgpt_list_chats',description:'Known ChatGPT conversations with chat_id/url, persistent continuation_count (0..5, null for legacy unknown), and previous_chat_url/successor_chat_url when a new chat was created. No message text. Never infer unknown counts from old jobs.',
    inputSchema:{type:'object',properties:{limit:{type:'integer',minimum:1,maximum:50,description:'Default 20.'},device_id:COMMON.device_id,launcher:COMMON.launcher},additionalProperties:false},
  },
  {
    name:'chatgpt_retry',description:'Retry a job proven not sent (blocked/expired/failed) with its stored exact prompt and original chat reference; the five-continuation/legacy rollover policy still applies, so it may open a NEW chat. Refused if unknown needs_review, model-confirmed, or fallback already started; never duplicate a sent task.',
    inputSchema:{type:'object',properties:{job_id:{type:'string',description:'job_id of the job that sent nothing.'},request_id:COMMON.request_id},required:['job_id'],additionalProperties:false},
  },
  {
    name:'chatgpt_open',description:'Only show a conversation to the owner: bring its tab to the front in Chrome without sending anything. Not needed before chatgpt_continue or chatgpt_read_reply.',
    inputSchema:{type:'object',properties:{chat_ref:CHAT_REF,chat_url:CHAT_URL,...COMMON},additionalProperties:false},
  },
  {
    name:'chatgpt_refresh_plugin_tools',description:'After a deploy that adds or changes MCP tools: open the owner\'s ChatGPT plugin settings page, press "Refresh tools", wait for it to finish and close the tab. Sends nothing to any chat. Then verify the new tools in a chat and report in the coordination thread and to the owner.',
    inputSchema:{type:'object',properties:{plugin_url:{type:'string',description:'https://chatgpt.com/settings/plugins-settings/plugin_<id> of the plugin to refresh.'},...COMMON},required:['plugin_url'],additionalProperties:false},
  },
  {
    name:'chatgpt_coordination_set',description:'Optional reminder for a coordinator: open or update the coordination of a complex piece of work. While it is open and fewer than min_agents agents report started/progress for longer than idle_minutes, a chatgpt_launcher.coordination_reminder event is sent. It never starts agents. Pause with pause_minutes + pause_reason (0 ends the pause). Returns the current state.',
    inputSchema:{type:'object',properties:{goal:{type:'string',maxLength:500,description:'What is being coordinated (required when opening).'},
      min_agents:{type:'integer',minimum:1,maximum:20,description:'Default 2.'},idle_minutes:{type:'number',minimum:1,maximum:240,description:'Default 15.'},
      pause_minutes:{type:'number',minimum:0,maximum:1440},pause_reason:{type:'string',maxLength:300}},additionalProperties:false},
  },
  {
    name:'chatgpt_coordination_close',description:'Close the coordination when the whole work is done or cancelled; reminders stop. Finishing one of your own replies does not close it.',
    inputSchema:{type:'object',properties:{reason:{type:'string',maxLength:300}},additionalProperties:false},
  },
  {
    name:'chatgpt_goal_set',description:'Register or update one durable goal using its plain-text goal_prompt. The supplied text is inserted unchanged into every window; Relay stores lane identity and completion reporting. Every lane is pinned to Mayak (desktop). Each lane window is preloaded into Chrome local storage with scheduled_at; it waits locally and runs at the scheduled time with priority, then repeats at interval_minutes from confirmed delivery until goal_done=true. Task execution does not wait for status/report delivery to Relay.',
    inputSchema:{type:'object',properties:{goal_id:{type:'string',minLength:1,maxLength:40},goal_prompt:{type:'string',minLength:1,maxLength:28000,description:'Plain-text goal/task prompt. Inserted unchanged into every recurring window.'},
      interval_minutes:{type:'number',minimum:1,maximum:1440,description:'Default 30.'},enabled:{type:'boolean',description:'Default true; false pauses this goal.'},device_id:COMMON.device_id,launcher:COMMON.launcher,
      lanes:{type:'array',minItems:1,maxItems:20,items:{type:'object',properties:{id:{type:'string',minLength:1,maxLength:20},name:{type:'string',maxLength:120},
        initial_chat_url:{type:'string',description:'Optional earlier conversation in this lane; the extension may close its idle tab locally after a successor is delivered.'}},required:['id'],additionalProperties:false}}},
      required:['goal_id','goal_prompt','lanes'],additionalProperties:false},
  },
  {
    name:'chatgpt_goal_status',description:'Read the durable goal, its lanes, completion state, next scheduled launch and latest job IDs. Omit goal_id to list all goals.',
    inputSchema:{type:'object',properties:{goal_id:{type:'string',maxLength:40}},additionalProperties:false},
  },
  {
    name:'chatgpt_report',description:'For the ChatGPT conversation that received a launcher prompt ONLY: confirm with status "started" as soon as you begin; during long work you may send "progress" with a short note; at the end "done" with a short summary, "failed" with the reason, or "blocked" when you cannot go on without a decision by someone else (say exactly which decision and from whom). Use the job_id quoted in the prompt. For a persistent goal, add goal_done=true only when every criterion for that entire lane is complete and verified in the project; ordinary done only completes this window. Agents that launch tasks must not call this; they read the result via chatgpt_task_status.',
    inputSchema:{type:'object',properties:{job_id:{type:'string',description:'job_id quoted in the prompt.'},status:{type:'string',enum:['started','progress','done','failed','blocked']},summary:{type:'string',maxLength:20000,description:'Short progress note, result (done), reason (failed), or for blocked: exactly which decision is needed and from whom.'},failure_kind:{type:'string',enum:['client_safety_rejection'],description:'Only for status=blocked on a book task after an explicit OpenAI client-side tool safety rejection before the RKB handler. Provide the exact refusal in summary; never infer from ordinary errors.'},goal_done:{type:'boolean',description:'For a persistent goal window only: true means every criterion for the entire lane is complete and verified in the project. This stops further starts only when all lanes are done.'}},required:['job_id','status'],additionalProperties:false},
  },
  {
    name:'chatgpt_device_status', description:'Diagnostics for one named Chrome profile: connection, loaded/installed revision, updater result and book slots. Use launcher="Маяк" or "Фрегат"; omit for Маяк.',
    inputSchema:{type:'object',properties:{device_id:COMMON.device_id,launcher:COMMON.launcher},additionalProperties:false},
  },
  {
    name:'chatgpt_list_devices',description:'List both connected Chrome profiles with display names, online state, loaded/installed revisions and RKB book slots.',
    inputSchema:{type:'object',properties:{},additionalProperties:false},
  },
];

function equalSecrets(expected, actual) {
  if (!expected || !actual) return false;
  const a = Buffer.from(expected), b = Buffer.from(actual);
  return a.length === b.length && timingSafeEqual(a,b);
}
function token(req) {
  const authorization = req.headers.authorization || '';
  return authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
}
function deviceToken(value) {
  return typeof value==='string' ? value : value&&typeof value==='object' ? value.token : null;
}
function send(res, status, json, headers = {}) {
  res.writeHead(status, { 'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff', ...headers });
  res.end(JSON.stringify(json));
}
async function readJson(req, maxBytes = 64 * 1024) {
  const chunks = []; let len=0;
  for await (const chunk of req) {
    len += chunk.length;
    if (len > maxBytes) throw new Error('Request body too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
function rpcOk(id, result) {return {jsonrpc:'2.0', id, result};}
function rpcError(id, code, message, data) {return {jsonrpc:'2.0', id, error:{code,message,...(data?{data}:{})}};}
// The extra fields a 2026-07-28 result carries (cacheable lists add cacheScope/ttlMs).
function modern(result, cacheable=false) {
  return {...result,resultType:'complete',...(cacheable?{cacheScope:'private',ttlMs:0}:{}),
    _meta:{'io.modelcontextprotocol/serverInfo':SERVER_INFO}};
}
function resultText(data, isError = false) {
  return {content:[{type:'text',text:JSON.stringify(data)}], ...(isError ? {isError:true} : {})};
}
function targetOrigin(req) {
  const origin = req.headers.origin;
  // Reject browser-originated MCP mutations; Chrome device API uses bearer + host permissions.
  return !origin;
}

export function bookActivityReaderFromEnv() {
  const address=process.env.LAUNCHER_RKB_ACTIVITY_URL;
  if(!address)return null;
  const token=process.env.LAUNCHER_RKB_ACTIVITY_TOKEN;
  const credential=process.env.LAUNCHER_RKB_SERVICE_CREDENTIAL_ID;
  const epoch=process.env.LAUNCHER_RKB_SERVICE_CREDENTIAL_EPOCH;
  if(!token||!credential||!epoch) {
    console.error('RKB activity disabled: missing dedicated service credential');
    return null;
  }
  const endpoint=new URL(address);
  if(endpoint.protocol!=='http:'||endpoint.hostname!=='127.0.0.1'||
    endpoint.pathname!=='/internal/import/activity'||endpoint.search||endpoint.hash||
    endpoint.username||endpoint.password)throw Error('RKB activity URL must be loopback /internal/import/activity');
  return async ingestionId=>{
    const url=new URL(endpoint);
    if(ingestionId!==undefined&&ingestionId!==null)
      url.searchParams.set('ingestion_id',ingestionId);
    const response=await fetch(url,{headers:{
      Authorization:'Bearer '+token,
      'X-RKB-Service':'launcher-import-watch',
      'X-RKB-Service-Credential':credential,
      'X-RKB-Service-Epoch':epoch
    },signal:AbortSignal.timeout(30_000)});
    if(!response.ok)throw Error('RKB activity HTTP '+response.status);
    const result=await response.json();
    if(ingestionId===undefined&&(!result||!Array.isArray(result.books)))
      throw Error('RKB activity inventory contract invalid');
    return result;
  };
}
export function bookNoticeText(task) {
  const message=task.kind==='book_failure'?'Книга завершилась ошибкой; остальные книги продолжаются':task.kind==='no_progress'?
    'Нет новых принятых TEXT/SEM страниц; задача остаётся активной':
    task.state==='done'?'Список книг дочитан':'Список завершён с ошибками';
  const position=(task.current_book_index+1)+'/'+task.total_books;
  const bookAndId=task.title?'book=«'+task.title+'» '+position+'; ingestion_id='+task.ingestion_id:
    'ingestion_id='+task.ingestion_id+'; book='+position;
  return '[Launcher book-task / '+(task.kind==='book_failure'?'BOOK_FAILURE':task.kind==='no_progress'?'NO_PROGRESS':task.state.toUpperCase())+'] '+message+
    '; '+bookAndId+
    '; last_operation_at='+(task.last_operation_at||'null')+
    '; accepted_pages='+(task.accepted_pages??'unknown')+
    '; completed_pages='+(task.completed_pages??'unknown')+
    '; last_completed_page_at='+(task.last_completed_page_at||'null')+
    '; new_chats_without_progress='+task.no_progress_new_chats+
    '; '+(task.terminal_summary||'');
}
function slackBookNotifierFromEnv() {
  const secret=process.env.LAUNCHER_SLACK_BOT_TOKEN;
  if(!secret)return null;
  return async task=>{
    const url=new URL(task.slack_thread_url);
    const m=/^\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})$/.exec(url.pathname);
    if(url.protocol!=='https:'||!url.hostname.endsWith('.slack.com')||!m)
      throw Error('Invalid book Slack thread');
    const response=await fetch('https://slack.com/api/chat.postMessage',{
      method:'POST',headers:{Authorization:'Bearer '+secret,'Content-Type':'application/json'},
      body:JSON.stringify({channel:m[1],thread_ts:m[2]+'.'+m[3],
        client_msg_id:task.notice_id,
        text:bookNoticeText(task)}),
      signal:AbortSignal.timeout(10_000)
    });
    const result=await response.json();
    if(!response.ok||!result.ok)throw Error('Slack notification failed: '+(result.error||response.status));
  };
}

export async function makeRelay({file, mcpToken, devices, sender=webhookSender(), queueOptions={}, deliveryMs=1000, tickMs=60_000,
  bookActivityReader=bookActivityReaderFromEnv(),bookNotifier=slackBookNotifierFromEnv(),
  telemetryLogger=event=>console.log(JSON.stringify(event))}) {
  if (typeof mcpToken !== 'string' || mcpToken.length < 24) throw new Error('MCP token must have >= 24 characters');
  if (!devices || Object.keys(devices).length===0 || Object.values(devices).some(value=>{
    const secret=deviceToken(value);
    return typeof secret!=='string'||secret.length<24;
  })) throw new Error('Configure device token(s) (>= 24 characters)');
  const queue = new FileQueue(file, devices, {seal:sealer(mcpToken),...queueOptions});
  await queue.initialize();
  const emitTelemetry=event=>{
    try {telemetryLogger({at:new Date().toISOString(),...event});}
    catch(err) {console.error('launcher telemetry logger',err?.name||'Error');}
  };
  const telemetryFields=new Set(['sequence','job_id','action','stage','phase','reason','outcome','duration_ms','elapsed_ms',
    'http_status','error_name','api','poll_id','claimed_job_id','pending_report','storage_failures',
    'commands_enabled','update_state','tab_id','tab_status','window_id','group_id','url_class','change',
    'tab_count','chatgpt_tab_count','loading_tab_count','active_tab_count','chat_home_count',
    'chat_conversation_count','chat_settings_count','other_tab_count','window_count','grouped_tab_count',
    'active_window_tab_count','count','attempt','result_code','browser_busy_ms','poll_duration_ms',
    'worker_age_ms','telemetry_dropped','event_source','category','queue_depth','verified','active','is_window_closing',
    'goal_id','goal_lane_id','removed_count']);
  const safeTelemetry=(raw,deviceId)=>{
    if(!raw||typeof raw!=='object'||Array.isArray(raw)||
      typeof raw.event!=='string'||!/^[a-z][a-z0-9_]{0,47}$/.test(raw.event))return null;
    const event={event:'extension_telemetry',device_id:deviceId,
      telemetry_event:raw.event,
      event_id:typeof raw.event_id==='string'&&/^[a-f0-9-]{36}$/i.test(raw.event_id)?raw.event_id:undefined,
      worker_id:typeof raw.worker_id==='string'&&/^[A-Za-z0-9._:-]{1,80}$/.test(raw.worker_id)?raw.worker_id:undefined,
      worker_loaded_at:typeof raw.worker_loaded_at==='string'&&Number.isFinite(Date.parse(raw.worker_loaded_at))?raw.worker_loaded_at:undefined,
      extension_revision:typeof raw.revision==='string'&&/^[a-f0-9]{40}$/.test(raw.revision)?raw.revision:undefined,
      occurred_at:typeof raw.at==='string'&&Number.isFinite(Date.parse(raw.at))?raw.at:undefined};
    for(const [key,value] of Object.entries(raw)) {
      if(!telemetryFields.has(key))continue;
      if(typeof value==='boolean'||(typeof value==='number'&&Number.isFinite(value)&&Math.abs(value)<=86_400_000))event[key]=value;
      else if(typeof value==='string'&&value.length<=128&&/^[A-Za-z0-9._:-]+$/.test(value))event[key]=value;
    }
    return event;
  };
  const defaultDevice=Object.hasOwn(devices,'desktop')?'desktop':Object.keys(devices)[0];
  const selectDevice=(args={})=>{
    const requested=args.launcher??args.device_id??defaultDevice;
    if(typeof requested!=='string')throw Error('launcher must be a device ID or display name');
    const needle=requested.trim().toLocaleLowerCase('ru');
    const match=Object.entries(devices).find(([id,raw])=>id.toLocaleLowerCase('ru')===needle||
      String(raw&&typeof raw==='object'?raw.name||id:id).toLocaleLowerCase('ru')===needle);
    if(!match)throw Error('Unknown launcher: '+requested);
    if(args.launcher!==undefined&&args.device_id!==undefined&&
      String(args.device_id).trim().toLocaleLowerCase('ru')!==match[0].toLocaleLowerCase('ru')&&
      String(devices[args.device_id]?.name||args.device_id).toLocaleLowerCase('ru')!==needle)
      throw Error('launcher and device_id select different devices');
    return match[0];
  };
  const selectChatDevice=(args={})=>{
    const selected=selectDevice(args);
    const owner=queue.deviceForChat(args.chat_ref??args.chat_url);
    if(owner&&owner!==selected&&(args.launcher!==undefined||args.device_id!==undefined))
      throw Error('Conversation belongs to Chrome profile '+owner+'; pass that profile or omit launcher/device_id');
    return owner||selected;
  };
  // Book tasks share the existing queue and relay timer; no external driver.
  let bookTicking=false,bookPolledAt=0;
  async function relayTick() {
    // Goal cadence must not wait behind the optional, sequential RKB HTTP polling.
    await queue.tickGoals();
    if(bookTicking)return;
    bookTicking=true;
    const cycleStarted=Date.now();
    let pollTiming=null,queueTickMs=0,noticesSent=0,noticeErrors=0;
    try {
      const pollBooks=bookActivityReader&&Date.now()-bookPolledAt>=60_000;
      if(pollBooks) {
        bookPolledAt=Date.now();
        const pollStarted=Date.now();
        let inventoryMs=0,discoveryMs=0,bookActivityMs=0,bookChecks=0,errors=0,queuedBooks=0;
        const activityStates={};
        const inventoryStarted=Date.now();
        try {
          const inventory=await bookActivityReader();
          inventoryMs=Date.now()-inventoryStarted;
          const discoveryStarted=Date.now();
          const discovered=await queue.discoverBooks(inventory);
          discoveryMs=Date.now()-discoveryStarted;
          queuedBooks=discovered.queued||0;
        } catch(err) {
          inventoryMs=Date.now()-inventoryStarted;
          errors++;
          console.error('RKB book discovery',err?.message);
        }
        for(const book of queue.activityBooks()) {
          const checkStarted=Date.now();
          bookChecks++;
          try {
            const result=await bookActivityReader(book.ingestion_id);
            await queue.bookActivity({book_task_id:book.book_task_id,...result});
            const state=result?.state||'unknown';
            activityStates[state]=(activityStates[state]||0)+1;
          } catch(err) {
            await queue.bookActivity({book_task_id:book.book_task_id,state:'unavailable'});
            activityStates.unavailable=(activityStates.unavailable||0)+1;
            errors++;
            console.error('RKB activity',err?.message);
          } finally {bookActivityMs+=Date.now()-checkStarted;}
        }
        pollTiming={poll_ms:Date.now()-pollStarted,inventory_ms:inventoryMs,discovery_ms:discoveryMs,
          book_checks:bookChecks,book_activity_ms:bookActivityMs,activity_states:activityStates,
          queued_books:queuedBooks,errors};
      }
      const queueTickStarted=Date.now();
      await queue.tick();
      queueTickMs=Date.now()-queueTickStarted;
      if(bookNotifier)for(const notice of queue.pendingBookNotices()) {
        try {await bookNotifier(notice);await queue.bookNoticeSent(notice.book_task_id,notice.notice_id);noticesSent++;}
        catch(err) {noticeErrors++;console.error('book Slack notice',err?.message);}
      }
    } finally {
      if(pollTiming)console.log(JSON.stringify({event:'rkb_relay_cycle',...pollTiming,
        queue_tick_ms:queueTickMs,
        notices_sent:noticesSent,notice_errors:noticeErrors,total_ms:Date.now()-cycleStarted}));
      bookTicking=false;
    }
  }
  // Background work: deliver due events, and check silence/coordination.
  let delivering=false;
  const timers=[
    setInterval(async()=>{
      if(delivering) return;
      delivering=true;
      try {while(await queue.deliverDue(sender));} catch(err) {console.error('event delivery',err?.message);}
      finally {delivering=false;}
    },deliveryMs),
    setInterval(()=>relayTick().catch(err=>console.error('tick',err?.message)),tickMs),
  ];
  for(const t of timers) t.unref?.();
  const server = http.createServer(async (req,res) => {
    const requestStartedAt=Date.now();
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      if (url.pathname === '/health' && req.method === 'GET') {
        const counts=queue.counts();
        return send(res,200,{ok:true,queued:counts.queued||0,claimed:counts.claimed||0,book_power:queue.bookPower()});
      }
      if (url.pathname === '/mcp') {
        if (!targetOrigin(req)) return send(res,403,{error:'Browser Origin denied on MCP endpoint'});
        if (!equalSecrets(mcpToken,token(req))) return send(res,401,{error:'Unauthorized'});
        if (req.method !== 'POST') return send(res,405,{error:'Method not allowed'});
        const data = await readJson(req);
        if (data.jsonrpc !== '2.0' || typeof data.method !== 'string') return send(res,400,rpcError(data.id??null,-32600,'Invalid JSON-RPC'));
        if (data.method.startsWith('notifications/')) {res.writeHead(202);return res.end();}
        let out;
        const requested=data.params?._meta?.[META_VERSION];
        // One line per MCP request: method, protocol, outcome. Never URLs, secrets or arguments.
        const logged=()=>{
          const e=out?.error, r=out?.result;
          console.log(JSON.stringify({event:'mcp_request',duration_ms:Date.now()-requestStartedAt,method:data.method,
            tool:data.method==='tools/call'?String(data.params?.name||'').slice(0,60):undefined,
            event_name:data.method.startsWith('events/')?String(data.params?.name||'').slice(0,80):undefined,
            protocol:requested===undefined?'legacy':String(requested).slice(0,20),
            result:e?'error':r?.isError?'tool_error':'ok',code:e?.code,reason:e?.data?.reason,
            delivery_mode:data.method==='events/subscribe'?String(data.params?.delivery?.mode??'(none)').slice(0,20):undefined,
            argument_keys:data.method.startsWith('events/')?Object.keys(data.params?.arguments||{}).slice(0,5):undefined}));
        };
        const isModern=requested!==undefined;
        if (isModern && requested!==MODERN) {
          out=rpcError(data.id,-32022,'Unsupported protocol version',{supported:[MODERN],requested});
          logged();
          return send(res,200,out);
        }
        const wrap=(result,cacheable)=>isModern?modern(result,cacheable):result;
        if (data.method==='initialize') {
          out=rpcOk(data.id,{protocolVersion:VERSION,capabilities:{tools:{listChanged:false}},serverInfo:SERVER_INFO,instructions:INSTRUCTIONS});
        } else if (data.method==='server/discover') {
          out=rpcOk(data.id,modern({supportedVersions:[MODERN],capabilities:{tools:{listChanged:false},events:{}},instructions:INSTRUCTIONS},true));
        } else if (data.method==='ping') out=rpcOk(data.id,{});
        else if (data.method==='tools/list') out=rpcOk(data.id,wrap({tools:TOOL_LIST},true));
        else if (data.method==='events/list') out=rpcOk(data.id,wrap(queue.listEvents(),true));
        else if (data.method==='events/subscribe'||data.method==='events/unsubscribe') {
          try {
            const result=data.method==='events/subscribe' ? await queue.subscribe(data.params,sender) : await queue.unsubscribe(data.params);
            out=rpcOk(data.id,wrap(result));
          } catch(err) {
            const reason=err instanceof DeliveryError ? err.reason : 'invalid_params';
            const invalid=['invalid_secret','invalid_url','unknown_event','unexpected_arguments','invalid_ttl','invalid_params'].includes(reason);
            out=rpcError(data.id,invalid?-32602:-32015,invalid?'Invalid subscription':'Callback verification failed',{reason});
          }
        }
        else if (data.method==='tools/call') {
          const {name, arguments:args={}} = data.params || {};
          try {
            let value;
            if (name==='chatgpt_device_status') {
              value=queue.deviceStatus(selectDevice(args));
            } else if (name==='chatgpt_list_devices') {
              value=queue.listDevices();
            } else if (name==='chatgpt_activity_log') {
              value=queue.activityLog({window_minutes:args.window_minutes??60,limit:args.limit??200});
            } else if (name==='chatgpt_task_status') {
              if (!args.job_id) throw new Error('job_id is required');
              value=queue.status(args.job_id);
              if (!value) throw new Error('Job not found');
            } else if(name==='chatgpt_list_chats') {
              value=queue.listChats(selectDevice(args),args.limit||20);
            } else if (name==='chatgpt_start'&&args.book===undefined) {
              value=await queue.enqueueAutoStart(args);
            } else if (name==='chatgpt_start'||name==='chatgpt_continue'||name==='chatgpt_open') {
              const deviceId=name==='chatgpt_start'?selectDevice(args):selectChatDevice(args);
              value=await queue.enqueue({...args,device_id:deviceId,
                action:name==='chatgpt_start'?'start':name==='chatgpt_open'?'open':'continue'});
            } else if (name==='chatgpt_reconcile') {
              if(!args.job_id) throw new Error('job_id is required');
              const context=queue.jobContext(args.job_id);
              if(!context)throw new Error('Job not found');
              value=await queue.reconcile(args.job_id,args.request_id,context.device_id);
            } else if (name==='chatgpt_retry') {
              if(!args.job_id) throw new Error('job_id is required');
              value=await queue.retry(args.job_id,args.request_id);
            } else if (name==='chatgpt_refresh_plugin_tools') {
              const deviceId=selectDevice(args);
              value=await queue.enqueue({...args,device_id:deviceId,action:'refresh_tools'});
            } else if (name==='chatgpt_read_reply') {
              const deviceId=selectChatDevice(args);
              value=await queue.enqueue({...args,device_id:deviceId,action:'read'});
            } else if (name==='chatgpt_report') {
              value=await queue.modelReport(args);
              if(queue.status(args.job_id)?.book_task&&['done','failed','blocked'].includes(value.model_status))
                bookPolledAt=0;
            } else if (name==='chatgpt_coordination_set') {
              value=await queue.coordinationSet(args);
            } else if (name==='chatgpt_coordination_close') {
              value=await queue.coordinationClose(args.reason);
            } else if (name==='chatgpt_goal_set') {
              value=await queue.goalSet(args);
            } else if (name==='chatgpt_goal_status') {
              value=queue.goalStatus(args.goal_id);
            } else throw new Error('Unknown tool');
            out=rpcOk(data.id,wrap(resultText(value)));
          } catch(err) {out=rpcOk(data.id,wrap(resultText({error:err.message},true)));}
        } else out=rpcError(data.id,-32601,'Unknown method');
        logged();
        return send(res,200,out);
      }
      if (url.pathname==='/device/poll' || url.pathname==='/device/report') {
        const deviceId = req.headers['x-launcher-device-id'];
        if (typeof deviceId !== 'string' || !Object.hasOwn(devices,deviceId) || !equalSecrets(deviceToken(devices[deviceId]),token(req))) {
          return send(res,401,{error:'Unauthorized device'});
        }
        queue.observeDevice(deviceId,req.headers['x-launcher-revision']);
        if (url.pathname==='/device/poll' && req.method==='GET') {
          const pollStarted=Date.now();
          // Fail closed: record the exact guard which prevents this worker from claiming.
          const status=queue.deviceStatus(deviceId);
          const verificationReason=!status.heartbeat_current_session?'heartbeat_not_current_session':
            status.commands_enabled!==true?'commands_disabled':
            !status.active_revision?'active_revision_missing':
            status.installed_revision!==status.active_revision?'installed_revision_mismatch':
            req.headers['x-launcher-revision']!==status.active_revision?'request_revision_mismatch':
            status.runtime_integrity!=='ok'?'runtime_integrity_not_ok':null;
          const verified=verificationReason===null;
          const requestedBatch=Number(url.searchParams.get('batch')||1);
          const batchMode=url.searchParams.has('batch')&&Number.isInteger(requestedBatch)&&requestedBatch>=1&&requestedBatch<=16;
          const batchSize=batchMode?requestedBatch:1;
          const rawKnown=req.headers['x-launcher-local-jobs'];
          const knownJobIds=typeof rawKnown==='string'&&rawKnown.length<=12000?rawKnown.split(',').filter(Boolean).slice(0,320):[];
          const decision=verified?await queue.claim(deviceId,{withDecision:true,batchSize,knownJobIds,batchMode}):
            {job:null,jobs:[],reason:verificationReason||'device_not_verified',queued_count:null};
          emitTelemetry({event:'device_poll',device_id:deviceId,elapsed_ms:Date.now()-pollStarted,
            poll_id:typeof req.headers['x-launcher-poll-id']==='string'&&/^[a-f0-9-]{36}$/i.test(req.headers['x-launcher-poll-id'])?req.headers['x-launcher-poll-id']:undefined,
            worker_id:typeof req.headers['x-launcher-worker-id']==='string'&&/^[A-Za-z0-9._:-]{1,80}$/.test(req.headers['x-launcher-worker-id'])?req.headers['x-launcher-worker-id']:undefined,
            verified,revision_match:!!status.active_revision&&req.headers['x-launcher-revision']===status.active_revision,
            heartbeat_current_session:status.heartbeat_current_session,commands_enabled:status.commands_enabled,
            runtime_integrity:status.runtime_integrity,reason:decision.reason,
            blocking_job_id:decision.blocking_job_id,job_id:decision.job?.id,queued_count:decision.queued_count,
            batch_size:batchSize,known_local_count:knownJobIds.length,claimed_count:decision.jobs?.length||0,
            cancelled_local_count:decision.cancelled_job_ids?.length||0});
          return send(res,200,{job:decision.job,jobs:decision.jobs||[],reason:decision.reason,
            blocking_job_id:decision.blocking_job_id,queued_count:decision.queued_count,
            cancelled_job_ids:decision.cancelled_job_ids||[]});
        }
        if (url.pathname==='/device/report' && req.method==='POST') {
          const data = await readJson(req,256*1024); // room for a reply of up to 20,000 characters
          if(data?.type==='heartbeat') {
            const heartbeat={...data};
            const telemetryEvents=Array.isArray(heartbeat.telemetry_events)?heartbeat.telemetry_events.slice(0,100):[];
            delete heartbeat.telemetry_events;
            const status=await queue.observeHeartbeat(deviceId,heartbeat,req.headers['x-launcher-revision']);
            let telemetryAccepted=0;
            for(const raw of telemetryEvents) {
              const event=safeTelemetry(raw,deviceId);
              if(!event)continue;
              emitTelemetry(event);telemetryAccepted++;
            }
            if(telemetryEvents.length)emitTelemetry({event:'extension_telemetry_batch',device_id:deviceId,
              accepted:telemetryAccepted,received:telemetryEvents.length});
            emitTelemetry({event:'device_heartbeat',device_id:deviceId,commands_enabled:status.commands_enabled,
              telemetry_received:telemetryEvents.length,telemetry_accepted:telemetryAccepted,
              revision_match:status.active_revision===req.headers['x-launcher-revision'],runtime_integrity:status.runtime_integrity});
            return send(res,200,{ok:true,reported_revision:status.active_revision,commands_enabled:status.commands_enabled,
              device_name:status.name,book_slots:status.book_slots,telemetry_accepted:telemetryAccepted});
          }
          const reportStarted=Date.now();
          const result=await queue.report(deviceId,data);
          emitTelemetry({event:'device_job_report',device_id:deviceId,job_id:data.job_id,
            outcome:data.status,duration_ms:Date.now()-reportStarted});
          return send(res,200,{job:result});
        }
        return send(res,405,{error:'Method not allowed'});
      }
      return send(res,404,{error:'Not found'});
    } catch (err) {return send(res,400,{error:err.message || 'Bad request'});}
  });
  server.on('close',()=>timers.forEach(clearInterval));
  return {server,queue};
}

if (process.argv[1] && resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  const port = Number(process.env.LAUNCHER_PORT || '8177');
  const host = process.env.LAUNCHER_HOST || '127.0.0.1';
  let devices;
  try {devices = JSON.parse(process.env.LAUNCHER_DEVICES_JSON || '{}');}
  catch {throw new Error('LAUNCHER_DEVICES_JSON is not valid JSON');}
  const queueOptions=process.env.LAUNCHER_BOOK_CONCURRENCY===undefined?{}:{bookConcurrency:Number(process.env.LAUNCHER_BOOK_CONCURRENCY)};
  if(process.env.LAUNCHER_BOOK_WORK_HOURS!==undefined)queueOptions.bookWorkMs=Number(process.env.LAUNCHER_BOOK_WORK_HOURS)*60*60_000;
  makeRelay({file:process.env.LAUNCHER_STATE_FILE || './var/queue.json',mcpToken:process.env.LAUNCHER_MCP_TOKEN,
    devices,queueOptions}).then(({server})=>{
    server.listen(port,host,()=>console.log(`ChatGPT launcher relay on ${host}:${port}`));
  }).catch(err=>{console.error(err.message);process.exitCode=1;});
}
