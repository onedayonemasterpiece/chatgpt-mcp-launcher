import { randomUUID, createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {MAX_CHATS,canonicalChatUrl,chatIdFromUrl,referenceToUrl,recordedChat} from './conversations.mjs';
import {DeliveryError,EVENT_DEFINITIONS,JOB_EVENT,REMINDER_EVENT,eventId,subscriptionId,validSecret} from './events.mjs';

const EFFORTS = ['auto', 'medium', 'high', 'xhigh'];
const REPORT_STATES = ['sent','opened','read','refreshed','blocked','failed','needs_review','stopped'];
const MAX_REPLY = 20_000;
// No job may stay "in progress" forever: after this long it gets a final status.
const STALE_MS = 15 * 60_000;
// A task already handed to Chrome's durable local packet remains valid for 3 days.
const LOCAL_BATCH_STALE_MS = 3 * 24 * 60 * 60_000;
const TERMINAL = ['sent','opened','read','closed','refreshed','blocked','failed','needs_review','expired','stopped'];
// Owner's ChatGPT plugin (MCP app) settings page; refresh_tools clicks its "Refresh tools" button.
const PLUGIN_URL = /^https:\/\/chatgpt\.com\/settings\/plugins-settings\/plugin_[a-z0-9_]+$/i;
const JOB_HISTORY_TARGET = 500;
const MAX_PROMPT = 30_000;
const MAX_CONTINUATIONS = 5;
const BOOK_CONCURRENCY = 11;
const BOOK_WORK_MS = 8 * 60 * 60_000;
const BOOK_REST_MS = 60 * 60_000;
const BOOK_SILENCE_MS = 8 * 60_000;
const BOOK_SAFETY_RETRY_MS = 20 * 60_000;
const BOOK_DISCOVERY_SILENCE_MS = 60 * 60_000;
const BOOK_INTERNAL = Symbol('book relay tick'); // cannot be supplied over MCP JSON
const SHARED_DISPATCH = Symbol('shared browser start'); // internal starts may be claimed by either verified poller
const clientSafetyMarker=s=>typeof s==='string'&&
  /^failure_kind=client_safety_rejection\.\s+\S/.test(s);
// Legacy/missing/corrupt counts are unknown; never infer a zero from old job history.
const continuationCount = value => Number.isInteger(value) && value>=0 && value<=MAX_CONTINUATIONS ? value : null;
const promptDigest = prompt => createHash('sha256').update(prompt||'').digest('hex');
function handoffPrefix(url, sourcePrompt, nextPrompt, jobId, internalBook=false) {
  // Book continuations already contain their full current instructions.
  if(internalBook)return '';
  // Chrome validates the FINAL payload, after claim() adds callbackFooter.
  const budget=MAX_PROMPT-callbackFooter(jobId).length;
  const intro='(Продолжение работы из чата '+url+'. Launcher открыл НОВОЕ окно вместо дальнейшего продолжения старого. '+
    'Используй предыдущий чат как контекст; '+
    'не запускай второй параллельный экземпляр задания.)\n\n';
  const suffix='Текущее поручение (выполни его без потери деталей):\n';
  if(intro.length+suffix.length+nextPrompt.length>budget) {
    throw Error('Handoff plus callbackFooter exceeds 30000 characters; shorten the new prompt before retrying. Nothing was sent.');
  }
  let original='';
  if(typeof sourcePrompt==='string' && sourcePrompt.length) {
    const heading='Исходный prompt предыдущего чата (контекст):\n';
    const end='\n\n';
    const room=budget-intro.length-suffix.length-nextPrompt.length-heading.length-end.length;
    const note='\n[Остальное — по ссылке выше.]';
    if(room>0) {
      // Preserve the entire original prompt whenever it fits. Otherwise keep
      // as much as possible and give a link to the full prior conversation.
      const excerpt=sourcePrompt.slice(0,sourcePrompt.length<=room?room:Math.max(0,room-note.length));
      if(excerpt) original=heading+excerpt+(excerpt.length<sourcePrompt.length?note:'')+end;
    }
  }
  return intro+original+suffix;
}
const SHA40 = /^[a-f0-9]{40}$/;
const UPDATER_STATES = ['current','updated','error','checking','unknown'];
const asRevision = s => typeof s==='string' && SHA40.test(s) ? s : null;
const safeDate = s => typeof s==='string' && s.length <= 40 && Number.isFinite(Date.parse(s)) ? new Date(s).toISOString() : null;

export function validChatUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'chatgpt.com' &&
      /^\/(?:g\/[^/]+\/)?c\/[a-zA-Z0-9-]+\/?$/.test(url.pathname) &&
      !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}

// blocked: the agent stopped because it needs a decision (summary says which, from whom).
const MODEL_STATES = ['started','progress','done','failed','blocked'];
const MODEL_FINAL = ['done','failed','blocked'];
// Statuses that always produce a job_update event for subscribers.
const NOTIFY_STATUSES = ['blocked','failed','needs_review','expired'];
const MAX_SUBSCRIPTION_MS = 86_400_000;
const MAX_OUTBOX = 1000;
const MAX_ATTEMPTS = 5;
const iso = ms => ms ? new Date(ms).toISOString() : null;
// Appended to every prompt Chrome sends: the ChatGPT conversation itself
// confirms through MCP that it got the prompt and reports its result.
// This needs no reading of the ChatGPT page.
// The ChatGPT app (this MCP server) as it is named in the owner's ChatGPT.
export const APP_NAME = 'Chatgpt task lancher';
export function callbackFooter(jobId) {
  // The extension then mentions the app itself (job.mention).
  return ' (Служебное: Если задача — изменение кода: перед планом прочитай и соблюдай https://github.com/onedayonemasterpiece/codex-devcoveer-mcp/blob/main/skills/devserver-simplicity/SKILL.md; '+
    'сразу вызови chatgpt_report приложения '+APP_NAME+' с job_id='+jobId+
    ' status=started, в конце status=done и summary; если нужно чьё-то решение — status=blocked и в summary какое и от кого.)';
}
// Import rules live in the RKB MCP instructions; this adds only what MCP cannot know.
// Owner requires the original reader rests before safe mass import resumes.
const BOOK_FOOTER = ' Импортируй книгу по инструкциям MCP RKB до продуктового завершения: TEXT-страница сама по себе не означает готовность — '+
  'для каждой принятой страницы должна завершиться SEM-семантика. Продолжай status/continue до авторитетного RKB state=finalized и next_action=done; '+
  'не объявляй книгу завершённой при staged, processing/wait или semantic_pending_pages>0. При processing/wait проверяй status не чаще раза в 30–60 секунд. '+
  'Для эффективности запрашивай book_pages(batch_size=4) и объединяй в один bounded stage пакет до четырёх страниц, только когда их можно надёжно вычитать и согласованно разобрать; для сложной вёрстки, таблиц, иллюстраций, сносок или большого объёма фактов уменьши пакет до 1–2 страниц. Реальный renderer может вернуть меньше запрошенного: обрабатывай только реально выданные страницы. Никогда не сокращай исходный текст, не пропускай детали и не включай непросмотренные страницы ради размера пакета. '+
  'Если status возвращает needs_review на принятую страницу, используй поддержанный SEM semantic-correction путь для этой страницы: сохрани source_text, identity, принятый cursor и уже опубликованные chunks; добавь только недостающую семантику. '+
  'При native_source_stage_requires_review исправляй только указанные stage regions, точные p10 spans и chunk refs из диагностики; при native_source_packet_requires_review разбери диагностику и исправь только отклонённую часть того же пакета. Не переотправляй весь пакет, не перечитывай и не переимпортируй принятые страницы, не создавай новый ingestion. '+
  'Перед finalize проверь физический EOF/хвост источника, полноту исходного архива/receipt и нулевой SEM backlog; затем выполни требуемый source research и authoritative finalize. Только state=finalized + next_action=done означает завершение. '+
  'Если OpenAI явно отклонил вызов book_ingest клиентской проверкой безопасности, вызови '+
  'chatgpt_report(status=blocked, failure_kind=client_safety_rejection, summary=точный текст отказа; '+
  'без поля failure_kind начни summary с "failure_kind=client_safety_rejection. "). Ходы в Slack не публикуй.';
// The caller's prompt texts are not forwarded: import must work from MCP instructions alone.
const bookPrompt=(task,index)=>{
  const selector=task.books[index];
  return '(Книга '+(index+1)+' из '+task.books.length+': «'+selector.title+'», ingestion_id='+selector.ingestion_id+
    (selector.telegram_original?', telegram_original='+selector.telegram_original:'')+
    '. Сначала book_ingest(status) по этому ingestion_id.)';
};

// One plain instruction per state, so a calling agent always knows what to do next.
function nextStep(job, now=Date.now()) {
  const scheduledAt=Date.parse(job.scheduled_at||'');
  const scheduledTime=Number.isFinite(scheduledAt)?new Date(scheduledAt).toISOString():null;
  const futureScheduled=scheduledTime!==null&&scheduledAt>now;
  switch(job.status) {
    case 'queued':
      if(futureScheduled) return `Scheduled for ${scheduledTime}. The task is still queued in Relay and has not been claimed by Chrome; it becomes eligible at that time. Do not create a duplicate task.`;
      return 'Queued in Relay; call chatgpt_task_status again in about 20 seconds. If Chrome does not claim it within 15 minutes, it expires before submission. Do not create a duplicate while it is queued.';
    case 'claimed':
      if(job.local_batch===true) {
        if(futureScheduled) return `Preloaded into Chrome's durable local queue for ${scheduledTime}. It will not execute before then. This claim means the task is stored locally, not delivered. The local copy remains valid for up to 3 days from the later of claim and schedule. Do not retry or create a duplicate.`;
        return "Preloaded into Chrome's durable local queue. It may wait behind the currently running browser action; this is not a delivery confirmation. The local copy remains valid for up to 3 days from the later of claim and schedule. Do not retry or create a duplicate.";
      }
      return 'Claimed by Chrome, but delivery is not yet confirmed. If Chrome does not report back within 15 minutes, a start/continue job moves to needs_review because it may have been sent; other actions fail. Reconcile before any retry.';
    case 'expired':
      if(job.goal_window_cancelled) return 'This scheduled goal window was cancelled because the goal lane was completed before its scheduled time. No execution was needed.';
      if(job.local_batch===true) return 'The Chrome local-batch retention window of 3 days expired. For start/continue, reconcile the original job before retrying; for queued work that never ran, check the device/local logs before creating a replacement.';
      return 'Chrome did not pick this job up within 15 minutes, so nothing was sent. Check chatgpt_device_status, then repeat the call with a new request_id.';
    case 'sent':
      if(job.delivery_action==='start'&&!job.result_chat_url)
        return 'A NEW chat was requested and delivery was confirmed, but its real chat_id is not yet known. '+
          'Wait for the existing browser report; do not resend or continue the old chat.';
      if(job.delivery_action==='start'&&job.result_chat_url&&job.model_status==='done')
        return 'Work finished in the NEW conversation. Follow its returned chat_id/chat_url for subsequent prompts; the old window is untouched.';
      if(job.model_status==='blocked') return 'The agent is BLOCKED and needs a decision: model_summary says which and from whom. '+
        'Pass that exact question to the owner now (do not just wait), then pause the coordination with that reason.';
      if(job.model_status==='done') return 'ChatGPT finished: model_summary holds its own short result.';
      if(job.model_status==='failed') return 'ChatGPT reported it could not do the task: see model_summary.';
      if(job.page_completed_at) return 'A completed answer for this exact job was observed in the ChatGPT page. The model did not report done; continuation in this chat is now allowed.';
      if(job.model_status==='started') return 'ChatGPT confirmed it started working. Check chatgpt_task_status again in a few minutes for model_status = done.';
      return 'Delivered. ChatGPT has been asked to confirm via MCP (model_status started, then done with model_summary). Check chatgpt_task_status again in about a minute.';
    case 'closed':
      return 'The tab is closed to save memory. The conversation itself stays in ChatGPT: chatgpt_continue with this chat_id reopens it.';
    case 'opened':
      return 'The conversation is open in Chrome. Nothing was sent.';
    case 'refreshed':
      return 'ChatGPT refreshed the plugin tools; message says what the page showed. Check the new tools in a chat, then report in the coordination thread and to the owner.';
    case 'read':
      if(job.reconcile_of) return job.reconcile_evidence==='page_completed' ?
        'A completed assistant reply after the exact job marker was observed. The original job is page_completed, NOT model done; continuation is allowed.' :
        job.reconcile_status==='sent' ?
        'Delivery is confirmed, but execution is not proven complete. Inspect the original job before continuing.' :
        job.reconcile_status==='blocked' ? 'The original prompt was proven unsent; it may now be retried using chatgpt_retry(original job_id).' :
        'No decisive delivery evidence was found. The original job remains needs_review; never blind retry or hand off.';
      if(job.reply_generating) return 'ChatGPT is still writing. Call chatgpt_read_reply again in about 30 seconds.';
      // last_user_text tells whether a prompt sent earlier actually arrived.
      return job.reply_text ? 'reply_text holds the last ChatGPT reply.' :
        'No reply yet. If a prompt was just sent, call chatgpt_read_reply again in about 30 seconds.';
    case 'blocked':
      if(job.fallback_job_id) return 'Nothing was sent in this chat, so the launcher already started the same prompt in a NEW chat: follow chatgpt_task_status('+
        job.fallback_job_id+'); its chat_id is this line of work from now on. Do not retry here.';
      // Agents stopped the work on the generic advice (live 23 Oct, 20:51-21:05).
      if(job.proven_unsent) return 'Nothing was sent: the prompt is still in the composer, so a retry cannot duplicate it. '+
        'Wait about 2 minutes and call chatgpt_retry(job_id). If it is blocked again, give the task to another existing chat '+
        'with chatgpt_continue and report the failure in the coordination thread. Do not drop the task.';
      return 'Nothing was sent. Read message for the reason; once it is resolved, chatgpt_retry(job_id) sends the exact same prompt again into the same chat.';
    case 'needs_review':
      return 'The prompt may or may not have been sent. Do NOT resend, continue or hand off blindly. '+
        'Reconcile the actual delivery first (chatgpt_read_reply/last_user_text when readable, or the existing job report); '+
        'a new request_id does not erase this uncertainty.';
    default:
      return 'Failed. Read message and report it to the owner.';
  }
}

// Only known keys with plain values: what the window looked like, never page text.
function pageState(raw) {
  if(!raw||typeof raw!=='object') return undefined;
  const pick=(v,allowed)=>allowed.includes(v)?v:'unknown';
  const count=v=>Number.isInteger(v)&&v>=0&&v<100000?v:null;
  return {url_kind:pick(raw.url_kind,['conversation','home','auth','other']),composer:pick(raw.composer,['present','missing','ambiguous']),
    document_state:pick(raw.document_state,['loading','interactive','complete']),visible_editors:count(raw.visible_editors),
    title_hint:pick(raw.title_hint,['challenge','login','application_error','other']),
    composer_text:pick(raw.composer_text,['empty','our_prompt','other_draft']),answering:raw.answering===true,
    connection_lost:raw.connection_lost===true,user_messages:count(raw.user_messages),assistant_messages:count(raw.assistant_messages)};
}

const PROBE_KEYS=['author_any','author_assistant','author_user','article','turn_testid','message_id','markdown',
  'turn_assistant','turn_user','stop_testid','stop_aria','send_testid','send_aria'];
function domProbe(raw) {
  if(!raw||typeof raw!=='object') return undefined;
  const counts={};
  for(const k of PROBE_KEYS) counts[k]=Number.isInteger(raw.counts?.[k])?raw.counts[k]:null;
  const str=v=>typeof v==='string'?v.slice(0,60):'';
  const buttons=Array.isArray(raw.composer_buttons)?raw.composer_buttons.slice(0,12).map(b=>({testid:str(b?.testid),aria:str(b?.aria),
    id:str(b?.id),disabled:b?.disabled===true})):[];
  const testids=Array.isArray(raw.testids)?raw.testids.slice(0,80).map(str):[];
  const layout={};
  for(const k of ['elements','main','iframes','shadow_roots','role_article','role_log','prose'])
    layout[k]=Number.isInteger(raw.layout?.[k])?raw.layout[k]:null;
  return {counts,composer_buttons:buttons,testids,layout};
}

function requireString(value, name, maxLen = 256) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maxLen) {
    throw new Error(`${name} must be a nonempty string <= ${maxLen} chars`);
  }
  return value.trim();
}

export class FileQueue {
  #state = { jobs: [], device_status: {}, chats: [], subscriptions: [], outbox: [], coordination: null, request_receipts: [], book_tasks: [], book_cycles: {}, goals: [] };
  #serial = Promise.resolve();
  // silenceMs: no report from the agent for this long after started/progress
  // means "unconfirmed"; confirmMs: the same for a sent prompt never confirmed.
  constructor(file, devices, {now=()=>Date.now(),random=Math.random,silenceMs=30*60_000,confirmMs=10*60_000,seal=null,bookConcurrency=BOOK_CONCURRENCY,bookWorkMs=BOOK_WORK_MS}={}) {
    if(!Number.isInteger(bookConcurrency)||bookConcurrency<0||bookConcurrency>11)throw Error('book concurrency must be0–11');
    this.bookConcurrency=bookConcurrency;
    this.file = file;
    this.devices = devices;
    this.deviceSettings = Object.fromEntries(Object.entries(devices).map(([id,raw])=>{
      const config=raw&&typeof raw==='object'&&!Array.isArray(raw)?raw:{};
      const fallbackSlots=id==='desktop'||Object.keys(devices).length===1?bookConcurrency:0;
      const slots=config.book_slots??fallbackSlots;
      if(!Number.isInteger(slots)||slots<0||slots>11)throw Error('device book_slots must be 0–11');
      return [id,{name:typeof config.name==='string'&&config.name.trim()?config.name.trim():id==='desktop'?'Маяк':id,
        book_slots:slots}];
    }));
    this.now = now;
    this.random = random;
    this.silenceMs = silenceMs;
    this.confirmMs = confirmMs;
    this.seal = seal;
    this.deviceObservations = new Map();
    this.lastPersistedHeartbeat = new Map();
    this.seenThisProcess = new Set();
    if(!Number.isFinite(bookWorkMs)||bookWorkMs<=0)throw Error('Invalid book work window');
    this.bookWorkMs=bookWorkMs;
    this.verifiedThisProcess = new Set();
  }
  #restUntil(taskId,now=this.now()) {
    const until=this.#state.book_cycles[taskId]?.resume_at;
    return until>now?new Date(until).toISOString():null;
  }
  #bookCycleWorking(task,job=this.#state.jobs.find(item=>item.id===task?.job_id)||
      this.#state.request_receipts.find(receipt=>receipt.job.id===task?.job_id)?.job) {
    return task?.state==='active'&&(!job||
      !(task.activity?.state==='finalized'&&this.#bookTurnReleased(job))&&
      (task.activity?.state==='processing'||this.#unfinishedBookTurns(task).length>0));
  }
  #bookResting(taskId,now=this.now()) {
    const cycle=this.#state.book_cycles[taskId];
    const task=this.#state.book_tasks.find(item=>item.id===taskId);
    // Keep an issued reader visible until its current turn has actually settled.
    return !!cycle && (cycle.resume_at>now ||
      (!cycle.resume_at && now-cycle.started_at>=this.bookWorkMs && !this.#bookCycleWorking(task)));
  }
  #bookPaused(taskId,now=this.now()) {
    if(this.#state.book_tasks.some(t=>t.id===taskId)&&
      !this.activeBooks().some(t=>t.book_task_id===taskId))return true;
    return this.#bookResting(taskId,now);
  }
  #bookTurnReleased(job) {
    const task=this.#state.book_tasks.find(t=>t.id===job.book_task_id);
    return MODEL_FINAL.includes(job.model_status)||!!job.page_completed_at||
      !!task&&this.#bookSilent(task,job,this.now());
  }
  #unfinishedBookTurns(task) {
    return this.#state.jobs.filter(j=>j.book_task_id===task.id&&j.book_index===task.index&&
      ['start','continue'].includes(j.action)&&['claimed','sent','needs_review'].includes(j.status)&&!this.#bookTurnReleased(j));
  }
  #bookSilent(task,job,now) {
    const activity=task.activity;
    const last=Date.parse(Number.isInteger(activity?.completed_pages)&&activity.completed_pages>0
      ?activity.last_completed_page_at||activity.page_progress_observed_at||job.created_at
      :activity?.page_progress_observed_at||job.created_at);
    return activity?.state==='staged'&&activity.next_action==='continue_pages'&&
      now-Date.parse(activity.checked_at||'')<=7*60_000&&Number.isFinite(last)&&
      now-last>=BOOK_SILENCE_MS&&now-Date.parse(job.model_last_report_at||job.model_started_at||
        (job.status==='sent'?job.reported_at:null)||job.claimed_at||job.created_at)>=BOOK_SILENCE_MS;
  }
  #bookYielded(task,now) {
    const current=this.#state.jobs.find(job=>job.id===task.job_id)||
      this.#state.request_receipts.find(receipt=>receipt.job.id===task.job_id)?.job;
    // A final reader failure plus an unavailable RKB checkpoint is not a
    // working slot. Keep polling its same ingestion, but let another book use
    // the profile until RKB makes this checkpoint readable again.
    if(task.activity?.state==='unavailable'&&MODEL_FINAL.includes(current?.model_status))return true;
    if((task.no_progress_new_chats||0)<2)return false;
    const lastReplacement=Date.parse(task.last_replacement_at||'');
    return Number.isFinite(lastReplacement)&&now-lastReplacement<BOOK_DISCOVERY_SILENCE_MS&&
      task.activity?.state==='staged'&&task.activity?.next_action==='continue_pages';
  }
  #advanceBookRest(now) {
    let changed=false;
    for(const [taskId,cycle] of Object.entries(this.#state.book_cycles)) {
      const task=this.#state.book_tasks.find(task=>task.id===taskId);
      const job=this.#state.jobs.find(job=>job.id===task?.job_id)||
        this.#state.request_receipts.find(r=>r.job.id===task?.job_id)?.job;
      const working=this.#bookCycleWorking(task,job);
      const lastWork=Math.max(Date.parse(job?.model_finished_at||job?.reported_at||job?.created_at||''),
        Date.parse(task?.activity?.last_operation_at||job?.created_at||''));
      if(!cycle.resume_at&&!working&&now-lastWork>=90*60_000) { // idle time can satisfy rest only before one is assigned
        delete this.#state.book_cycles[taskId];changed=true;continue;
      }
      if(cycle.resume_at) {
        if(now>=cycle.resume_at) {delete this.#state.book_cycles[taskId];changed=true;}
      } else if(now-cycle.started_at>=this.bookWorkMs) {
        for(const job of this.#state.jobs) if(job.book_task_id===taskId&&
          ['start','continue'].includes(job.action)&&job.status==='queued') {
          Object.assign(job,{status:'expired',reported_at:iso(now),
            message:'Book rest'});
          this.#notifyJob(job,'book_rest');
          changed=true;
        }
        if(working)continue; // finish this window’s issued turns before its full rest
        cycle.resume_at=now+BOOK_REST_MS;
        changed=true;
      }
    }
    return changed;
  }
  observeDevice(deviceId, reportedRevision = 'unknown') {
    if (!Object.hasOwn(this.devices, deviceId)) throw new Error('Unknown device');
    this.seenThisProcess.add(deviceId);
    const previous=this.deviceObservations.get(deviceId)||{};
    this.deviceObservations.set(deviceId,{
      ...previous,
      last_seen_at:new Date().toISOString(),
      // Legacy header is not trustworthy evidence of which worker is loaded.
      revision:previous.active_revision || asRevision(reportedRevision) || 'unknown',
    });
  }
  async observeHeartbeat(deviceId, data, reportedRevision) {
    return this.#run(async()=>{
      if (!Object.hasOwn(this.devices,deviceId)) throw new Error('Unknown device');
      if (data?.type!=='heartbeat' || data.schema_version!==1 ||
        typeof data.commands_enabled!=='boolean' ||
        !['ok','mismatch','unknown'].includes(data.runtime_integrity)) {
        throw new Error('Invalid device heartbeat contract');
      }
      for(const key of ['active_revision','installed_revision']) {
        if(data[key]!==null && data[key]!=='unknown' && !asRevision(data[key])) {
          throw new Error('Invalid '+key);
        }
      }
      const active=asRevision(data.active_revision);
      if(active && asRevision(reportedRevision) && active!==asRevision(reportedRevision)) {
        throw new Error('Runtime revision/header mismatch');
      }
      const installed=asRevision(data.installed_revision);
      const manifest=typeof data.manifest_version==='string' &&
        /^\d{1,3}(?:\.\d{1,3}){1,3}$/.test(data.manifest_version) ?
        data.manifest_version : 'unknown';
      const updater=data.updater && typeof data.updater==='object' ? data.updater : {};
      const previous=this.deviceObservations.get(deviceId)||{};
      const current={
        last_seen_at:new Date().toISOString(),
        revision:active||'unknown',
        active_revision:active,
        installed_revision:installed,
        manifest_version:manifest,
        commands_enabled:data.commands_enabled,
        runtime_integrity:data.runtime_integrity,
        runtime_loaded_at:safeDate(data.runtime_loaded_at),
        updater_state:UPDATER_STATES.includes(updater.state)?updater.state:'unknown',
        updater_checked_at:safeDate(updater.checked_at),
        updater_trigger:['manual','scheduled','install'].includes(updater.trigger)?updater.trigger:null,
        updater_error:typeof updater.error_code==='string' &&
          /^[a-z0-9_-]{1,60}$/i.test(updater.error_code) ? updater.error_code : null,
        heartbeat_schema:1,
      };
      this.seenThisProcess.add(deviceId);
      this.verifiedThisProcess.add(deviceId);
      this.deviceObservations.set(deviceId,current);
      this.#state.device_status ||= {};
      this.#state.device_status[deviceId]=current;
      const persisted=this.lastPersistedHeartbeat.get(deviceId)||0;
      const changed=Object.entries(current).some(([key,val])=>
        key!=='last_seen_at' && previous[key]!==val);
      if(changed || Date.now()-persisted>=120_000) {
        await this.#save();
        this.lastPersistedHeartbeat.set(deviceId,Date.now());
      }
      return this.deviceStatus(deviceId);
    });
  }
  deviceStatus(deviceId) {
    if (!Object.hasOwn(this.devices, deviceId)) throw new Error('Unknown device');
    const observation = this.deviceObservations.get(deviceId) || null;
    const lastJob = [...this.#state.jobs].reverse().find(j=>j.device_id===deviceId);
    const settings=this.deviceSettings[deviceId]||{name:deviceId,book_slots:0};
    return {
      device_id:deviceId,
      name:settings.name,
      book_slots:settings.book_slots,
      online:this.seenThisProcess.has(deviceId) && !!observation && Date.now()-Date.parse(observation.last_seen_at)<120_000,
      last_seen_at:observation?.last_seen_at || null,
      revision:observation?.revision || null,
      active_revision:observation?.active_revision || null,
      heartbeat_current_session:this.verifiedThisProcess.has(deviceId),
      installed_revision:observation?.installed_revision || null,
      manifest_version:observation?.manifest_version || null,
      commands_enabled:observation?.commands_enabled ?? null,
      runtime_integrity:observation?.runtime_integrity || null,
      runtime_loaded_at:observation?.runtime_loaded_at || null,
      updater_state:observation?.updater_state || null,
      updater_checked_at:observation?.updater_checked_at || null,
      updater_trigger:observation?.updater_trigger || null,
      updater_error:observation?.updater_error || null,
      last_job:lastJob ? this.#public(lastJob) : null,
      events:this.eventsStatus(),
      coordination:this.coordinationStatus(),
    };
  }
  async initialize() {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8'));
      if (!Array.isArray(parsed.jobs)) throw new Error('Invalid state');
      this.#state = {...parsed,device_status:parsed.device_status||{},chats:Array.isArray(parsed.chats)?parsed.chats:[],
        subscriptions:Array.isArray(parsed.subscriptions)?parsed.subscriptions:[],
        outbox:Array.isArray(parsed.outbox)?parsed.outbox:[],coordination:parsed.coordination||null,
        request_receipts:Array.isArray(parsed.request_receipts)?parsed.request_receipts:[],
        book_tasks:Array.isArray(parsed.book_tasks)?parsed.book_tasks:[],
        book_cycles:parsed.book_cycles||{},goals:Array.isArray(parsed.goals)?parsed.goals:[]};
      // Remove legacy server-side housekeeping; Chrome now owns it locally.
      this.#state.jobs=this.#state.jobs.filter(job=>job.action!=='close'||!['queued','claimed'].includes(job.status));
      // Preserve an existing shared cycle, including its already assigned rest.
      // Only its ownership changes; no work or rest clock is reset.
      for(const deviceId of Object.keys(this.devices)) {
        const cycle=this.#state.book_cycles[deviceId];
        if(!cycle)continue;
        for(const task of this.#state.book_tasks)if(task.device_id===deviceId&&task.state==='active')
          this.#state.book_cycles[task.id]??={...cycle};
        delete this.#state.book_cycles[deviceId];
      }
      // A delivery interrupted by a restart is simply retried with the same eventId.
      for(const item of this.#state.outbox) if(item.state==='sending') item.state='pending';
      for(const task of this.#state.book_tasks)if(task.state==='blocked')task.state='failed';
      // Earlier releases left such jobs as needs_review; they certainly sent nothing.
      for(const job of this.#state.jobs) if(job.status==='needs_review'&&job.page_state?.composer_text==='our_prompt'&&!job.model_status) {
        job.status='blocked';
        job.message='Not sent: the prompt is still in the composer. '+(job.message||'');
      }
      // Older relays pinned pending RKB turns to the device selected at enqueue time.
      // RKB book jobs are internal, so only their unclaimed turns can safely rejoin the shared queue.
      for(const job of this.#state.jobs) if(job.status==='queued'&&job.book_task_id&&
        ['start','continue'].includes(job.action)) job.shared_dispatch=true;
      for(const old of parsed.jobs) {
        const url=canonicalChatUrl(old.result_chat_url);
        if(url && !this.#state.chats.some(c=>c.device_id===old.device_id&&c.chat_url===url))
          this.#recordChat(url,old.device_id,old.id,'legacy'); // migration must NEVER infer count zero
      }
      for(const [deviceId,item] of Object.entries(this.#state.device_status)) {
        if(Object.hasOwn(this.devices,deviceId) && item && typeof item==='object') {
          this.deviceObservations.set(deviceId,item);
          this.lastPersistedHeartbeat.set(deviceId,Date.parse(item.last_seen_at)||0);
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  async #save() {
    const tmp = `${this.file}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify(this.#state, null, 2), { mode: 0o600 });
    await rename(tmp, this.file);
  }
  #run(fn) {
    const promise = this.#serial.then(fn);
    this.#serial = promise.catch(() => undefined);
    return promise;
  }
  async enqueue(args) { return this.#run(()=>this.#enqueue(args)); }
  async enqueueAutoStart(args={}) {
    return this.#run(()=>{
      const requestId=args.request_id===undefined?null:requireString(args.request_id,'request_id',128);
      // A replay retains its original receipt; every new non-book start is pinned to Mayak.
      const existing=requestId&&(
        this.#state.jobs.find(job=>job.request_id===requestId)||
        this.#state.request_receipts.find(receipt=>receipt.request_id===requestId));
      const deviceId=existing?.device_id||'desktop';
      return this.#enqueue({...args,action:'start',device_id:deviceId});
    });
  }
  async #enqueue(args) {
      const action=args.action;
      const internalBook=args[BOOK_INTERNAL]===true;
      if(!['start','continue','open','read','reconcile','refresh_tools'].includes(action)&&
        !(action==='book_stop'&&internalBook))throw Error('Invalid action');
      const noPrompt=['open','read','reconcile','refresh_tools','book_stop'].includes(action);
      if(action==='refresh_tools' && !PLUGIN_URL.test(args.plugin_url||''))
        throw Error('plugin_url must be https://chatgpt.com/settings/plugins-settings/plugin_<id>');
      let prompt=noPrompt?null:requireString(args.prompt,'prompt',MAX_PROMPT);
      let scheduledAt=null;
      if(args.scheduled_at!==undefined) {
        if(!['start','continue'].includes(action))throw Error('scheduled_at is supported only for start/continue jobs');
        if(typeof args.scheduled_at!=='string'||!Number.isFinite(Date.parse(args.scheduled_at)))
          throw Error('scheduled_at must be an ISO-8601 timestamp with timezone');
        const at=Date.parse(args.scheduled_at);
        if(at>this.now()+3*24*60*60_000)throw Error('scheduled_at may be at most 3 days ahead');
        scheduledAt=new Date(at).toISOString();
      }
      const book=args.book;
      if(book!==undefined) {
        if(action!=='start')throw Error('book is only accepted by chatgpt_start');
        if(!Array.isArray(book.books)||book.books.length<1||book.books.length>32)
          throw Error('book.books must contain 1-32 ordered ingestion selectors');
        for(const selector of book.books) {
          if(!selector||typeof selector!=='object'||Array.isArray(selector)||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(selector.ingestion_id||''))
            throw Error('Each book needs a canonical ingestion_id (RKB activity API has no telegram_original lookup)');
          if(selector.telegram_original!==undefined)
            requireString(selector.telegram_original,'book.books[].telegram_original',1000);
          requireString(selector.title,'book.books[].title',300);
        }
        if(new Set(book.books.map(x=>x.ingestion_id)).size!==book.books.length)
          throw Error('Duplicate ingestion_id in book list');
        prompt=bookPrompt({books:book.books},0);
      }
      // Default keeps the level already selected in ChatGPT (it remembers the last one).
      const effort=noPrompt?null:(args.effort??'auto');
      if(effort!==null&&!EFFORTS.includes(effort))throw Error('Invalid effort');
      const deviceId=args.device_id||'desktop';
      if(!Object.hasOwn(this.devices,deviceId))throw Error('Unknown device_id');
      const reviewSource=action==='reconcile'?this.#state.jobs.find(j=>j.id===args.job_id&&j.device_id===deviceId&&
        ['start','continue'].includes(j.action)):null;
      if(action==='reconcile' && !reviewSource)
        throw Error('Reconciliation requires an existing start/continue job; no state was changed');
      const hasUrl=typeof args.chat_url==='string'&&args.chat_url.trim().length>0;
      const hasRef=typeof args.chat_ref==='string'&&args.chat_ref.trim().length>0;
      if(!['start','reconcile','refresh_tools'].includes(action) && (hasUrl===hasRef))throw Error('Exactly one chat_url or chat_ref is required');
      let target=null;
      if(action==='book_stop'&&!this.#state.jobs.some(j=>j.id===args.after_job_id&&
        j.book_task_id===args.book_task_id&&j.device_id===deviceId&&['start','continue'].includes(j.action)))
        throw Error('Book Stop requires an exact owned reader job');
      if(action==='reconcile') {
        target=canonicalChatUrl(reviewSource.result_chat_url||reviewSource.chat_url);
        if(!target && reviewSource.action!=='start') throw Error('No verified conversation URL for read-only reconciliation; keep needs_review');
      } else if(action==='refresh_tools') {
        target=args.plugin_url;
      } else if(action!=='start') {
        target=hasUrl?canonicalChatUrl(args.chat_url):this.resolveChat(args.chat_ref,deviceId);
        if(!target)throw Error('Unknown or invalid ChatGPT conversation reference. Pass the chat_id from chatgpt_task_status or chatgpt_list_chats, or a full https://chatgpt.com/c/... URL');
      }
      if(args.slack_thread_url!==undefined && !/^https:\/\/[a-z0-9-]+\.slack\.com\/archives\/[A-Z0-9]+\/p[0-9]+(?:\?.*)?$/i.test(args.slack_thread_url))
        throw Error('Invalid Slack thread URL');
      if(book&&!args.slack_thread_url&&!internalBook)throw Error('Book task requires slack_thread_url for completion and no-progress notices');
      const requestId=args.request_id===undefined?undefined:requireString(args.request_id,'request_id',128);
      const sameBook=j=>{
        const task=this.#state.book_tasks.find(t=>t.id===j.id);
        return book?task?.continuation_prompt===book.continuation_prompt&&
          JSON.stringify(task?.books)===JSON.stringify(book.books):!task;
      };
      if(requestId) {
        const existing=this.#state.jobs.find(j=>j.request_id===requestId&&j.device_id===deviceId);
        if(existing) {
          if(existing.action!==action||existing.prompt!==prompt||(existing.scheduled_at||null)!==scheduledAt||
            (existing.chat_url!==target && !(action==='reconcile'&&!existing.chat_url&&existing.reconcile_of===reviewSource.id))||
            (action==='reconcile'&&existing.reconcile_of!==reviewSource.id)||!sameBook(existing))
            throw Error('Idempotency key belongs to a different operation');
          return this.#public(existing);
        }
        // Even when an old completed job leaves the 500-job working queue, its
        // compact receipt survives so a lost response never creates a new send.
        const receipt=this.#state.request_receipts.find(r=>r.device_id===deviceId&&r.request_id===requestId);
        if(receipt) {
          if(receipt.action!==action||
            (receipt.chat_url!==target && !(action==='reconcile'&&!receipt.chat_url&&receipt.job?.reconcile_of===reviewSource.id))||
            receipt.prompt_digest!==promptDigest(prompt)||
            (action==='reconcile'&&receipt.job?.reconcile_of!==reviewSource.id)||!sameBook(receipt.job))
            throw Error('Idempotency key belongs to a different operation');
          return {...this.#public(receipt.job),archived:true};
        }
      }
      if((book||(internalBook&&args.book_task_id))&&['start','continue'].includes(action)&&
        this.#bookPaused(args.book_task_id))
        throw Error('Book import rest until '+(this.#restUntil(args.book_task_id)||
          'current turns finish, followed by a full 35–90 minute pause'));
      if(action==='reconcile' && !internalBook && reviewSource.status!=='needs_review' &&
        !(reviewSource.status==='sent'&&this.#execution(reviewSource)==='unconfirmed'))
        throw Error('Reconciliation requires needs_review delivery or unconfirmed execution; inspect the original job');
      this.#advanceBookRest(this.now());
      this.#expire(this.now());
      // A repeated read-only verification never creates another Chrome action
      // while an earlier verification of the same uncertain job is pending.
      if(action==='reconcile') {
        const pending=this.#state.jobs.find(j=>j.action==='reconcile'&&j.reconcile_of===reviewSource.id&&
          ['queued','claimed'].includes(j.status));
        if(pending) return this.#public(pending);
      }
      // Serialized with enqueue/report/modelReport: a pending or uncertain send
      // reserves the chat until a definite outcome, including across restarts.
      if(action==='continue'&&!(internalBook&&args.book_stale)) {
        const same=[...this.#state.jobs].reverse().filter(j=>
          (j.action==='start'||j.action==='continue')&&
          ((j.result_chat_url||j.chat_url)===target||j.previous_chat_url===target));
        const pending=same.find(j=>j.status==='queued'||j.status==='claimed');
        if(pending) throw Error('A prompt to this chat is already on its way (job '+pending.id+'). Wait for its result instead of sending another.');
        const unknown=same.find(j=>j.status==='needs_review'||(j.previous_chat_url===target&&j.status==='sent'&&!j.result_chat_url));
        if(unknown) throw Error('Delivery or new chat address still needs review (job '+unknown.id+
          '); reconcile its actual outcome before any further continue or handoff.');
        const busy=same.find(j=>['started','progress','unconfirmed','awaiting_confirmation','unknown'].includes(this.#execution(j)));
        if(busy) throw Error('The agent or delivery outcome in this chat is still working/unconfirmed (job '+
          busy.id+', '+this.#execution(busy)+'). Reconcile before continuing; never launch a duplicate.');
      }
      if(book) {
        const ids=new Set(book.books.map(x=>x.ingestion_id));
        const active=this.#state.book_tasks.find(t=>t.state==='active'&&
          t.books.slice(t.index).some(b=>ids.has(b.ingestion_id)));
        if(active) throw Error('This ingestion already has an active book task: '+active.id);
      }
      const existingChat=this.#state.chats.find(c=>c.chat_url===target&&c.device_id===deviceId);
      if(action==='continue'&&existingChat?.successor_chat_url) {
        throw Error('This chat has already been handed off to '+existingChat.successor_chat_url+
          '. Follow its new chat_id instead of creating a second successor.');
      }
      const count=continuationCount(existingChat?.continuation_count);
      const rollOver=action==='continue'&&(count===null||(!internalBook&&count>=MAX_CONTINUATIONS)||
        (internalBook&&args.book_stale));
      const firstJob=rollOver?this.#state.jobs.find(j=>j.id===existingChat?.source_job_id):null;
      const jobId=randomUUID();
      const prefix=rollOver?handoffPrefix(target,firstJob?.prompt,prompt,jobId,internalBook):null;
      // Reject before queue admission: this exact payload is what Chrome's
      // preparePrompt validates, including the callback footer added at claim.
      if(!noPrompt && (prefix||'').length+prompt.length+callbackFooter(jobId).length+
        ((book||(internalBook&&args.book_task_id))?BOOK_FOOTER.length:0)>MAX_PROMPT)
        throw Error('Final worker prompt including callbackFooter exceeds 30000 characters; nothing was sent.');
      if(this.#state.jobs.length>=JOB_HISTORY_TARGET) {
        // Compact only safely settled history. Preserve uncertain receipts and
        // their duplicate-send fences without blocking unrelated new work.
        const removable=this.#state.jobs.findIndex(j=>TERMINAL.includes(j.status)&&
          !this.#state.book_tasks.some(t=>t.state==='active'&&t.job_id===j.id)&&
          j.status!=='needs_review'&&
          !(j.status==='sent'&&['started','progress','awaiting_confirmation','unconfirmed','unknown'].includes(this.#execution(j)))&&
          !(j.previous_chat_url&&j.status==='sent'&&!j.result_chat_url));
        if(removable>=0) {
          const [pruned]=this.#state.jobs.splice(removable,1);
          const {prompt:discardPrompt,handoff_prefix:discardPrefix,model_summary:discardSummary,
            model_progress:discardProgress,...receiptJob}=pruned;
          // Keep the compact operational receipt even when the caller supplied
          // no idempotency key; the fleet activity timeline also reads this history.
          this.#state.request_receipts.push({
            device_id:pruned.device_id,request_id:pruned.request_id||null,
            action:pruned.action,chat_url:pruned.chat_url,prompt_digest:promptDigest(pruned.prompt),
            job:{...receiptJob,archived:true}
          });
        }
      }
      const sharedDispatch=args[SHARED_DISPATCH]===true||(internalBook&&action==='start');
      const now=new Date(this.now()).toISOString();
      const job={
        id:jobId,action,prompt,effort,device_id:deviceId,
        ...(sharedDispatch?{shared_dispatch:true}:{}),
        chat_url:target,slack_thread_url:args.slack_thread_url||null,
        request_id:requestId||null,status:'queued',created_at:now,
        ...(scheduledAt?{scheduled_at:scheduledAt}:{}),
        ...(args.goal_id&&args.goal_lane_id?{goal_id:args.goal_id,goal_lane_id:args.goal_lane_id}:{}),
        ...((book||(internalBook&&args.book_task_id))?{book_task_id:book?jobId:args.book_task_id,
          book_index:book?0:args.book_index,
          book_accepted_pages_at_creation:args.book_accepted_pages_at_creation??null,
          book_completed_pages_at_creation:args.book_completed_pages_at_creation??null}:{}),
        ...(action==='reconcile'?{reconcile_of:reviewSource.id}:{}),
        ...(action==='book_stop'?{after_job_id:args.after_job_id}:{}),
        ...(rollOver?{delivery_action:'start',previous_chat_url:target,
          handoff_prefix:prefix,handoff_reason:internalBook&&args.book_stale?'book_silent':count===null?'unknown_count':'limit_reached'}:{}),
        ...(internalBook&&action==='start'&&args.book_previous_chat_url&&canonicalChatUrl(args.book_previous_chat_url)
          ?{delivery_action:'start',previous_chat_url:canonicalChatUrl(args.book_previous_chat_url)}:{})
      };
      this.#state.jobs.push(job);
      if(internalBook&&args.book_replacement) job.handoff_reason||='book_silent';
      if(book) this.#state.book_tasks.push({id:jobId,books:book.books,index:0,device_id:deviceId,
        continuation_prompt:book.continuation_prompt,slack_thread_url:args.slack_thread_url||null,
        job_id:jobId,state:'active',activity:null});
      if(!internalBook)await this.#save();
      return this.#public(job);
  }
  // Read-only verification of one uncertain delivery. It never resends the
  // original prompt and cannot clear uncertainty without a positive receipt.
  async reconcile(jobId,requestId,deviceId='desktop') {
    return this.enqueue({action:'reconcile',job_id:jobId,request_id:requestId,device_id:deviceId});
  }
  // Re-sends the exact stored prompt of a job that certainly sent nothing, into
  // the same chat. The caller never sees the prompt, so it cannot retype it;
  // the same text also lets Chrome recognise and replace its own unsent draft.
  async retry(jobId,requestId) { return this.#run(()=>this.#retry(jobId,requestId)); }
  async #retry(jobId,requestId) {
    const original=this.#state.jobs.find(j=>j.id===jobId);
    if(!original) throw Error('Unknown job_id');
    if(original.action!=='start'&&original.action!=='continue') throw Error('Only start and continue jobs can be retried');
    if(!['blocked','expired','failed'].includes(original.status)) {
      throw Error(original.status==='needs_review' ?
        'This prompt may already have been sent: check with chatgpt_read_reply (last_user_text) instead of retrying' :
        'Only a job that sent nothing (blocked, expired, failed) can be retried; this one is '+original.status);
    }
    if(original.model_status) throw Error('ChatGPT already confirmed this prompt; nothing to retry');
    if(original.fallback_job_id) throw Error('Already restarted in a new chat as job '+original.fallback_job_id+'; follow that job');
    const key=requestId||('retry-'+original.id);
    const cached=this.#state.jobs.some(j=>j.device_id===original.device_id&&j.request_id===key)||
      this.#state.request_receipts.some(r=>r.device_id===original.device_id&&r.request_id===key);
    const book=this.#state.book_tasks.find(t=>t.id===original.book_task_id);
    if(original.book_task_id&&!cached&&(!book||book.state!=='active'||
        book.index!==original.book_index||book.job_id!==original.id))
      throw Error('Retry requires the current book turn; follow the existing book task');
    const job=await this.#enqueue({action:original.action,prompt:original.prompt,effort:original.effort,
      device_id:original.device_id,slack_thread_url:original.slack_thread_url||undefined,
      ...(original.shared_dispatch?{[SHARED_DISPATCH]:true}:{}),
      ...(original.chat_url?{chat_url:original.chat_url}:{}),
      ...(original.book_task_id?{book_task_id:original.book_task_id,book_index:original.book_index,
        book_accepted_pages_at_creation:original.book_accepted_pages_at_creation,
        book_completed_pages_at_creation:original.book_completed_pages_at_creation,
        book_replacement:!!original.handoff_reason,book_stale:original.handoff_reason==='book_silent',
        [BOOK_INTERNAL]:true}:{}),
      request_id:key});
    if(book&&!cached) {
      book.job_id=job.job_id;book.last_enqueue_error=null;
      await this.#save();
    }
    return {...job,...(book?{book_task:this.#bookPublic(book)}:{}),retry_of:original.id};
  }
  resolveChat(reference,deviceId='desktop') {
    const jobs=this.#state.jobs.filter(j=>j.device_id===deviceId);
    const chats=this.#state.chats.filter(c=>c.device_id===deviceId);
    return referenceToUrl(reference,chats,jobs);
  }
  deviceForChat(reference) {
    const history=[...this.#state.request_receipts.map(item=>item.job).filter(Boolean),...this.#state.jobs];
    const source=history.find(job=>job.id===reference);
    if(source&&Object.hasOwn(this.devices,source.device_id))return source.device_id;
    const url=referenceToUrl(reference,this.#state.chats,history);
    if(!url)return null;
    const chatId=chatIdFromUrl(url);
    const owners=new Set([
      ...this.#state.chats.filter(chat=>chat.chat_url===url||chat.chat_id===chatId).map(chat=>chat.device_id),
      ...history.filter(job=>[job.chat_url,job.result_chat_url,job.previous_chat_url].some(value=>canonicalChatUrl(value)===url))
        .map(job=>job.device_id),
    ].filter(deviceId=>Object.hasOwn(this.devices,deviceId)));
    if(owners.size>1)throw Error('Conversation is registered to multiple Chrome profiles; specify launcher/device_id');
    return owners.values().next().value||null;
  }
  jobContext(jobId) {
    const job=this.#state.jobs.find(item=>item.id===jobId)||
      this.#state.request_receipts.find(item=>item.job?.id===jobId)?.job;
    return job?{device_id:job.device_id}:null;
  }
  listDevices() {
    return {devices:Object.keys(this.devices).map(id=>this.deviceStatus(id))};
  }
  #chooseBookDevice(excludeTaskId=null) {
    const now=this.now();
    const candidates=Object.keys(this.devices).map(id=>{
      const slots=this.deviceSettings[id]?.book_slots||0;
      const assigned=this.#state.book_tasks.filter(task=>task.state==='active'&&
        task.id!==excludeTaskId&&task.device_id===id&&!this.#bookYielded(task,now)&&
        !this.#bookResting(task.id,now)).length;
      return {id,slots,assigned,ratio:slots?assigned/slots:Infinity};
    }).filter(item=>item.slots>0&&item.assigned<item.slots);
    candidates.sort((a,b)=>a.ratio-b.ratio||a.assigned-b.assigned||
      (a.id==='desktop'?-1:b.id==='desktop'?1:a.id.localeCompare(b.id)));
    return candidates[0]?.id||null;
  }
  listChats(deviceId='desktop',limit=20) {
    if(!Object.hasOwn(this.devices,deviceId))throw Error('Unknown device');
    if(!Number.isInteger(limit)||limit<1||limit>50)throw Error('limit must be 1-50');
    const chats=this.#state.chats.filter(c=>c.device_id===deviceId);
    return {device_id:deviceId,total:chats.length,
      chats:chats.slice().sort((a,b)=>b.last_seen_at.localeCompare(a.last_seen_at)).slice(0,limit)};
  }
  #recordChat(chatUrl,deviceId,jobId,transport='observed') {
    const url=canonicalChatUrl(chatUrl);
    if(!url)return null;
    const i=this.#state.chats.findIndex(c=>c.chat_url===url&&c.device_id===deviceId);
    const previous=i>=0?this.#state.chats[i]:null;
    const job=this.#state.jobs.find(j=>j.id===jobId);
    const newChat=transport!=='legacy'&&job?.status==='sent'&&
      (job.action==='start'||job.delivery_action==='start');
    const next=recordedChat(url,deviceId,jobId,previous,new Date().toISOString(),transport);
    // Zero requires a newly delivered start and a previously unseen real chat ID.
    // Existing records without a count remain unknown, never backfilled from jobs.
    next.continuation_count=previous?continuationCount(previous.continuation_count):newChat?0:null;
    if(job?.previous_chat_url&&newChat&&url!==job.previous_chat_url) {
      next.previous_chat_url=job.previous_chat_url;
      const prior=this.#state.chats.find(c=>c.chat_url===job.previous_chat_url&&c.device_id===deviceId);
      if(prior) {
        prior.continuation_count=continuationCount(prior.continuation_count);
        prior.successor_chat_url=url;
      } else {
        const legacy=recordedChat(job.previous_chat_url,deviceId,null,null,new Date().toISOString(),'legacy');
        legacy.continuation_count=null;
        legacy.successor_chat_url=url;
        this.#state.chats.push(legacy);
      }
    } else if(previous?.previous_chat_url) next.previous_chat_url=previous.previous_chat_url;
    if(previous?.successor_chat_url) next.successor_chat_url=previous.successor_chat_url;
    if(i>=0)this.#state.chats[i]=next;else this.#state.chats.push(next);
    if(this.#state.chats.length>MAX_CHATS) {
      this.#state.chats.sort((a,b)=>b.last_seen_at.localeCompare(a.last_seen_at));
      this.#state.chats.length=MAX_CHATS;
    }
    return next;
  }
  #markDelivered(job) {
    if(job.book_task_id&&!this.#state.book_cycles[job.book_task_id])
      this.#state.book_cycles[job.book_task_id]={started_at:this.now()};
    if(job.action!=='continue'||job.delivery_action==='start'||job.delivery_counted) return;
    const chat=this.#state.chats.find(c=>c.chat_url===job.chat_url&&c.device_id===job.device_id);
    if(chat) {
      const n=continuationCount(chat.continuation_count);
      if(n!==null) chat.continuation_count=Math.min(MAX_CONTINUATIONS,n+1);
    }
    job.delivery_counted=true; // persisted with status transition: never double count late/duplicate reports
  }
  #public(job) {
    if (!job) return null;
    const {prompt,handoff_prefix,shared_dispatch,...publicJob} = job;
    const actual=job.result_chat_url||(job.delivery_action==='start'?null:job.chat_url);
    const chat=this.#state.chats.find(c=>c.chat_url===actual&&c.device_id===job.device_id);
    const book=this.#state.book_tasks.find(t=>t.id===job.book_task_id);
    return {job_id:job.id,...publicJob,device_name:this.deviceSettings[job.device_id]?.name||job.device_id,
      chat_url:actual,chat_id:chatIdFromUrl(actual),
      ...(book?{book_task:this.#bookPublic(book)}:{}),
      continuation_count:continuationCount(chat?.continuation_count),
      execution:this.#execution(job),next_step:nextStep(job,this.now())};
  }
  // What is known about the work itself, separate from delivery of the prompt.
  // Page-observed completion is distinct from ChatGPT's own model report.
  #execution(job,now=this.now()) {
    if(job.action!=='start'&&job.action!=='continue') return null;
    if(MODEL_FINAL.includes(job.model_status)) return job.model_status;
    if(job.page_completed_at) return 'page_completed';
    if(job.model_status==='started'||job.model_status==='progress') {
      return now-Date.parse(job.model_last_report_at||job.model_started_at)>this.silenceMs ? 'unconfirmed' : job.model_status;
    }
    if(['queued','claimed','blocked','expired','failed'].includes(job.status)) return 'not_started';
    if(job.status==='sent') return now-Date.parse(job.reported_at)>this.confirmMs ? 'unconfirmed' : 'awaiting_confirmation';
    return 'unknown';
  }
  #notifyJob(job,reason) {
    const execution=this.#execution(job);
    const summary=(MODEL_FINAL.includes(job.model_status) ? job.model_summary : job.message) || '';
    this.#emit(JOB_EVENT,[job.id,job.status,job.model_status||'',reason].join('|'),{
      job_id:job.id,request_id:job.request_id||null,fallback_job_id:job.fallback_job_id||null,fallback_of:job.fallback_of||null,
      page_state:job.page_state||null,
      chat_id:chatIdFromUrl(this.#public(job).chat_url),
      chat_url:this.#public(job).chat_url,action:job.action,status:job.status,execution,
      summary:String(summary).slice(0,500)});
  }
  // Queues one event per active subscription. The eventId is derived from what
  // happened, so the same fact never produces two different events.
  #emit(name,key,data) {
    const now=this.now();
    const id=eventId(name,key);
    const subscribers=this.#state.subscriptions.filter(s=>s.name===name&&s.state==='active'&&s.expires_at>now);
    if(!subscribers.length) {
      this.#state.events_without_subscriber=(this.#state.events_without_subscriber||0)+1;
      this.#state.last_event_without_subscriber={event_id:id,name,at:iso(now)};
    }
    for(const sub of subscribers) {
      if(this.#state.outbox.some(e=>e.event_id===id&&e.subscription_id===sub.id)) continue;
      this.#state.outbox.push({event_id:id,subscription_id:sub.id,name,timestamp:iso(now),
        data:{...data,at:iso(now)},state:'pending',attempts:0,next_at:now});
    }
    while(this.#state.outbox.length>MAX_OUTBOX) {
      const done=this.#state.outbox.findIndex(e=>e.state!=='pending');
      this.#state.outbox.splice(done>=0?done:0,1);
    }
  }
  listEvents() {return {events:EVENT_DEFINITIONS};}
  async subscribe(params,sender) {
    const {name,arguments:args={},delivery,ttlMs}=params||{};
    if(!EVENT_DEFINITIONS.some(e=>e.name===name)) throw new DeliveryError('unknown_event');
    const extra=args&&typeof args==='object'?Object.keys(args).filter(k=>!(k==='device_id'&&args[k]==='desktop')):[];
    if(extra.length) throw new DeliveryError('unexpected_arguments');
    if((delivery?.mode??'webhook')!=='webhook'||typeof delivery?.url!=='string') throw new DeliveryError('invalid_url');
    if(!validSecret(delivery.secret)) throw new DeliveryError('invalid_secret');
    if(ttlMs!==undefined&&ttlMs!==null&&!(Number.isInteger(ttlMs)&&ttlMs>0)) throw new DeliveryError('invalid_ttl');
    const id=subscriptionId(name,delivery.url);
    const old=this.#state.subscriptions.find(s=>s.id===id);
    const cached=old&&old.state==='active'&&old.verified_at>this.now()-300_000&&this.seal.open(old.secret)===delivery.secret;
    if(!cached) await sender.verify(delivery.url,id,delivery.secret);
    return this.#run(async()=>{
      const now=this.now();
      const expires=now+Math.min(ttlMs??MAX_SUBSCRIPTION_MS,MAX_SUBSCRIPTION_MS);
      const sub={...(old||{}),id,name,url:delivery.url,secret:this.seal.seal(delivery.secret),state:'active',
        verified_at:cached?old.verified_at:now,expires_at:expires,updated_at:now};
      const i=this.#state.subscriptions.findIndex(s=>s.id===id);
      if(i>=0)this.#state.subscriptions[i]=sub;else this.#state.subscriptions.push(sub);
      await this.#save();
      return {id,refreshBefore:iso(expires),cursor:null,truncated:false};
    });
  }
  async unsubscribe(params) {
    return this.#run(async()=>{
      const id=subscriptionId(params?.name,params?.delivery?.url);
      const sub=this.#state.subscriptions.find(s=>s.id===id);
      if(sub) {
        sub.state='inactive';
        for(const e of this.#state.outbox) if(e.subscription_id===id&&e.state==='pending') e.state='cancelled';
        await this.#save();
      }
      return {};
    });
  }
  // Sends at most one due event. Returns false when nothing is due.
  async deliverDue(sender) {
    const picked=await this.#run(async()=>{
      const now=this.now();
      const item=this.#state.outbox.find(e=>e.state==='pending'&&e.next_at<=now);
      if(!item) return null;
      const sub=this.#state.subscriptions.find(s=>s.id===item.subscription_id);
      if(!sub||sub.state!=='active'||sub.expires_at<=now) {
        Object.assign(item,{state:'cancelled',last_error:'subscription_inactive'});
        await this.#save();
        return {skip:true};
      }
      item.state='sending';
      item.attempts++;
      return {item,sub};
    });
    if(!picked) return false;
    if(picked.skip) return true;
    const {item,sub}=picked;
    let status=null,reason=null;
    try {
      ({status}=await sender.send(sub.url,sub.id,
        {eventId:item.event_id,name:item.name,timestamp:item.timestamp,cursor:null,data:item.data},this.seal.open(sub.secret)));
      if(status<200||status>=300) reason='http_'+status;
    } catch(err) {reason=err?.reason||'delivery_failed';}
    await this.#run(async()=>{
      const now=this.now();
      const accepted=!reason;
      // Same eventId on every attempt; no retry on 410/413 or other permanent errors.
      const retry=!accepted&&item.attempts<MAX_ATTEMPTS&&(status===null||status>=500||[408,425,429].includes(status));
      Object.assign(item,{state:accepted?'accepted':retry?'pending':'error',last_status:status,last_error:reason,
        next_at:now+Math.min(60_000,1000*2**item.attempts),...(accepted?{accepted_at:now}:{})});
      if(status===410) sub.state='gone';
      Object.assign(sub,{last_delivery_at:now,last_status:status,last_error:reason});
      await this.#save();
      console.log(JSON.stringify({event:'mcp_event_delivery',event_id:item.event_id,name:item.name,
        subscription_id:sub.id,attempt:item.attempts,status,reason,result:item.state}));
    });
    return true;
  }
  eventsStatus() {
    const count=state=>this.#state.outbox.filter(e=>e.state===state).length;
    const failed=[...this.#state.outbox].reverse().find(e=>e.state==='error');
    return {
      subscriptions:this.#state.subscriptions.map(s=>({id:s.id,name:s.name,state:s.state,
        expires_at:iso(s.expires_at),verified_at:iso(s.verified_at),last_delivery_at:iso(s.last_delivery_at),
        last_status:s.last_status??null,last_error:s.last_error??null})),
      outbox:{pending:count('pending')+count('sending'),accepted:count('accepted'),error:count('error'),cancelled:count('cancelled')},
      last_undelivered:failed?{event_id:failed.event_id,name:failed.name,attempts:failed.attempts,last_error:failed.last_error}:null,
      events_without_subscriber:this.#state.events_without_subscriber||0,
      last_event_without_subscriber:this.#state.last_event_without_subscriber||null,
    };
  }
  // Coordination is only a reminder for the coordinator: it never starts agents.
  async coordinationSet(args={}) {
    return this.#run(async()=>{
      const now=this.now();
      const current=this.#state.coordination;
      const goal=args.goal===undefined ? current?.goal : requireString(args.goal,'goal',500);
      if(!goal) throw Error('goal is required to open a coordination');
      const minAgents=args.min_agents??current?.min_agents??2;
      const idle=args.idle_minutes??current?.idle_minutes??15;
      if(!Number.isInteger(minAgents)||minAgents<1||minAgents>20) throw Error('min_agents must be 1-20');
      if(typeof idle!=='number'||idle<1||idle>240) throw Error('idle_minutes must be 1-240');
      let pausedUntil=current?.paused_until??null, pauseReason=current?.pause_reason??null;
      if(args.pause_minutes!==undefined) {
        if(typeof args.pause_minutes!=='number'||args.pause_minutes<0||args.pause_minutes>1440) throw Error('pause_minutes must be 0-1440');
        if(args.pause_minutes>0) {
          pauseReason=requireString(args.pause_reason,'pause_reason',300);
          pausedUntil=now+args.pause_minutes*60_000;
        } else {pausedUntil=null;pauseReason=null;}
      }
      this.#state.coordination={id:current?.id||'coord_'+randomUUID(),goal,min_agents:minAgents,idle_minutes:idle,
        paused_until:pausedUntil,pause_reason:pauseReason,opened_at:current?.opened_at||now,updated_at:now,
        below_since:current?.below_since??null,last_reminder_at:current?.last_reminder_at??null,reminders:current?.reminders||0};
      await this.#save();
      return this.coordinationStatus();
    });
  }
  async coordinationClose(reason) {
    return this.#run(async()=>{
      const current=this.#state.coordination;
      if(!current) return {open:false};
      this.#state.last_coordination={...current,closed_at:this.now(),close_reason:typeof reason==='string'?reason.slice(0,300):null};
      this.#state.coordination=null;
      await this.#save();
      return {open:false,closed:current.id};
    });
  }
  #goalWindowDelivered(job,at) {
    if(!job.goal_id||!job.goal_lane_id)return;
    const goal=this.#state.goals.find(item=>item.goal_id===job.goal_id);
    const lane=goal?.lanes.find(item=>item.id===job.goal_lane_id);
    if(!lane)return;
    lane.last_started_at=at;
    lane.next_launch_at=iso(Date.parse(at)+(goal.interval_minutes||30)*60_000);
    goal.updated_at=at;
  }
  #goalPrompt(goal,lane) {
    return [
      goal.goal_prompt??goal.goal_ref,
      'Служебное Launcher: постоянная цель '+goal.goal_id+', дорожка '+lane.id+'. Для завершения этого окна вызови chatgpt_report со status="done" и кратким результатом. Передай goal_done=true только когда вся цель в этой дорожке полностью выполнена по заданному тексту; иначе goal_done=false.'
    ].join('\n\n');
  }
  #goalPublic(goal) {
    if(!goal)return null;
    return {goal_id:goal.goal_id,goal_prompt:goal.goal_prompt??goal.goal_ref,interval_minutes:goal.interval_minutes,
      device_id:goal.device_id,enabled:goal.enabled,state:goal.state,created_at:goal.created_at,
      updated_at:goal.updated_at,done_at:goal.done_at||null,
      lanes:goal.lanes.map(lane=>({id:lane.id,name:lane.name||null,run_count:lane.run_count||0,
        last_job_id:lane.last_job_id||null,last_started_at:lane.last_started_at||null,
        next_launch_at:lane.next_launch_at||null,last_enqueue_error:lane.last_enqueue_error||null,
        initial_chat_url:lane.initial_chat_url||null,done_at:lane.done_at||null,
        done_job_id:lane.done_job_id||null,done_summary:lane.done_summary||null}))};
  }
  async goalSet(args={}) {
    return this.#run(async()=>{
      const goalId=requireString(args.goal_id,'goal_id',40);
      if(!/^[a-z0-9][a-z0-9_-]{0,39}$/i.test(goalId))throw Error('goal_id must be a short alphanumeric id');
      const goalPrompt=requireString(args.goal_prompt,'goal_prompt',28000);
      const interval=args.interval_minutes??30;
      if(typeof interval!=='number'||interval<1||interval>1440)throw Error('interval_minutes must be 1-1440');
      const deviceId='desktop';
      if(!Object.hasOwn(this.devices,deviceId))throw Error('Mayak device desktop is not configured');
      const enabled=args.enabled??true;
      if(typeof enabled!=='boolean')throw Error('enabled must be boolean');
      const specs=args.lanes??[{id:'main'}];
      if(!Array.isArray(specs)||specs.length<1||specs.length>20)throw Error('lanes must contain 1-20 lanes');
      const ids=new Set();
      const old=this.#state.goals.find(item=>item.goal_id===goalId);
      const previous=new Map((old?.lanes||[]).map(lane=>[lane.id,lane]));
      const now=this.now();
      const lanes=specs.map(spec=>{
        if(!spec||typeof spec!=='object'||Array.isArray(spec))throw Error('Invalid goal lane');
        const id=requireString(spec.id,'lane.id',20);
        if(!/^[a-z0-9][a-z0-9_-]{0,19}$/i.test(id)||ids.has(id))throw Error('Invalid or duplicate goal lane id');
        ids.add(id);
        const lane=previous.get(id)||{id,run_count:0,next_launch_at:iso(now),last_job_id:null,done_at:null};
        if(spec.name!==undefined)lane.name=requireString(spec.name,'lane.name',120);
        if(spec.initial_chat_url!==undefined) {
          const initial=canonicalChatUrl(spec.initial_chat_url);
          if(!initial)throw Error('initial_chat_url must be a canonical ChatGPT conversation URL');
          lane.initial_chat_url=initial;
        }
        lane.next_launch_at||=iso(now);
        return lane;
      });
      const goal=old||{goal_id:goalId,created_at:iso(now),lanes:[]};
      const allDone=lanes.length>0&&lanes.every(lane=>lane.done_at);
      Object.assign(goal,{goal_prompt:goalPrompt,interval_minutes:interval,device_id:deviceId,
        enabled,state:allDone?'done':enabled?'active':'paused',
        updated_at:iso(now),lanes,done_at:allDone?(goal.done_at||iso(now)):null});
      delete goal.goal_ref;
      if(!old)this.#state.goals.push(goal);
      if(goal.state==='active')await this.#driveGoals(now);
      await this.#save();
      return this.#goalPublic(goal);
    });
  }
  goalStatus(goalId) {
    if(goalId!==undefined) {
      const goal=this.#state.goals.find(item=>item.goal_id===goalId);
      return goal?this.#goalPublic(goal):null;
    }
    return {goals:this.#state.goals.map(goal=>this.#goalPublic(goal))};
  }
  async #driveGoals(now) {
    let changed=false;
    for(const goal of this.#state.goals) {
      if(!goal.enabled||goal.state!=='active')continue;
      if(goal.device_id!=='desktop') {goal.device_id='desktop';changed=true;}
      for(const lane of goal.lanes) {
        if(lane.done_at)continue;
        const previous=lane.last_job_id&&this.#state.jobs.find(job=>job.id===lane.last_job_id);
        // An uncertain send stays on the same job until existing reconciliation resolves it.
        if(previous&&['queued','claimed','needs_review'].includes(previous.status))continue;
        const sequence=(lane.run_count||0)+1;
        try {
          const job=await this.#enqueue({action:'start',prompt:this.#goalPrompt(goal,lane),
            device_id:goal.device_id,request_id:'goal-'+goal.goal_id+'-'+lane.id+'-'+sequence,
            scheduled_at:lane.next_launch_at||iso(now),goal_id:goal.goal_id,goal_lane_id:lane.id});
          lane.run_count=sequence;
          lane.last_job_id=job.job_id;
          lane.last_enqueue_error=null;
        } catch(err) {
          lane.last_enqueue_error=String(err?.message||err).slice(0,500);
          lane.next_launch_at=iso(now+goal.interval_minutes*60_000);
        }
        changed=true;
      }
      if(goal.lanes.length&&goal.lanes.every(lane=>lane.done_at)) {
        goal.state='done';goal.enabled=false;goal.done_at||=iso(now);goal.updated_at=iso(now);
        changed=true;
      }
    }
    return changed;
  }
  #activeAgents(now) {
    const latest=new Map();
    for(const job of this.#state.jobs) {
      const exec=this.#execution(job,now);
      if(exec!=='started'&&exec!=='progress') continue;
      latest.set(job.result_chat_url||job.chat_url||job.id,job);
    }
    return [...latest.values()];
  }
  coordinationStatus() {
    const c=this.#state.coordination;
    if(!c) return {open:false};
    const now=this.now();
    return {open:true,id:c.id,goal:c.goal,min_agents:c.min_agents,idle_minutes:c.idle_minutes,
      paused_until:c.paused_until>now?iso(c.paused_until):null,pause_reason:c.paused_until>now?c.pause_reason:null,
      active_agents:this.#activeAgents(now).map(j=>({job_id:j.id,chat_id:chatIdFromUrl(j.result_chat_url||j.chat_url),
        execution:this.#execution(j,now),last_report_at:j.model_last_report_at||j.model_started_at||null})),
      below_minimum_since:iso(c.below_since),last_reminder_at:iso(c.last_reminder_at),opened_at:iso(c.opened_at)};
  }
  // Keep persistent-goal scheduling independent from slower RKB polling.
  async tickGoals() {
    return this.#run(async()=>{
      if(await this.#driveGoals(this.now())) await this.#save();
    });
  }

  // Runs about once a minute: silence and coordination checks.
  async tick() {
    return this.#run(async()=>{
      const now=this.now();
      let changed=this.#advanceBookRest(now);
      if(this.#expire(now))changed=true;
      for(const job of this.#state.jobs) {
        if(this.#execution(job,now)!=='unconfirmed') continue;
        const key=job.model_last_report_at||job.model_started_at||job.reported_at;
        if(job.unconfirmed_for===key) continue;
        job.unconfirmed_for=key;
        this.#notifyJob(job,'unconfirmed|'+key);
        changed=true;
      }
      const c=this.#state.coordination;
      if(c && !(c.paused_until>now)) {
        const active=this.#activeAgents(now);
        if(active.length>=c.min_agents) {
          if(c.below_since||c.last_reminder_at) {c.below_since=null;c.last_reminder_at=null;changed=true;}
        } else {
          // Time spent paused does not count as idle.
          const start=Math.max(c.below_since||now,c.paused_until||0);
          if(c.below_since!==start) {c.below_since=start;changed=true;}
          const idle=c.idle_minutes*60_000;
          if(now-start>=idle && (!c.last_reminder_at||now-c.last_reminder_at>=idle)) {
            c.reminders=(c.reminders||0)+1;
            c.last_reminder_at=now;
            const unfinished=this.#state.jobs.filter(j=>(j.action==='start'||j.action==='continue')&&
              !['done','failed','blocked','not_started'].includes(this.#execution(j,now))).slice(-10)
              .map(j=>({job_id:j.id,chat_id:chatIdFromUrl(j.result_chat_url||j.chat_url),execution:this.#execution(j,now)}));
            this.#emit(REMINDER_EVENT,c.id+'|'+c.reminders,{coordination_id:c.id,goal:c.goal,active_agents:active.length,
              min_agents:c.min_agents,idle_minutes:c.idle_minutes,below_minimum_since:iso(start),unfinished,
              // Night of 22 Oct: the work waited for the owner and 21 reminders in a row were noise.
              next_step:'Give useful work to idle agents. If everything is waiting for the owner or another external decision, '+
                'first make sure the owner has been asked that exact question, then call chatgpt_coordination_set(pause_minutes, pause_reason) '+
                'with that reason; reminders resume when the pause ends. '+
                'If the work is finished or cancelled, call chatgpt_coordination_close.'});
            changed=true;
          }
        }
      }
      if(await this.#driveBooks(now)) changed=true;
      if(await this.#driveGoals(now)) changed=true;
      if(changed) await this.#save();
    });
  }

  // One RKB ingestion gets one durable book_task and one independent slot.
  // Legacy no-progress failures are reactivated in place after the existing
  // discovery-idle window; accepted pages remain in the original ingestion.
  async discoverBooks(inventory) {
    return this.#run(async()=>{
      if(!inventory||!Array.isArray(inventory.books))
        throw Error('Invalid RKB import activity inventory');
      const expected={processing:'wait',staged:'continue_pages',finalized:'done',failed:'blocker'};
      const history=[...this.#state.request_receipts.map(receipt=>receipt.job).filter(Boolean),...this.#state.jobs];
      const retryable=new Map();
      const blockedRecovery=new Set();
      for(const task of this.#state.book_tasks) {
        if(task.state!=='failed')continue;
        const currentBook=task.books[task.index];
        const ingestionId=currentBook?.ingestion_id;
        if(!ingestionId)continue;
        const taskJobs=history.filter(job=>job.book_task_id===task.id&&job.book_index===task.index);
        const explicitFailure=task.terminal_reason==='client_safety_rejection'||
          clientSafetyMarker(task.terminal_summary)||
          String(task.terminal_summary||'').includes('failure_kind=client_safety_rejection')||
          taskJobs.some(job=>job.book_failure_reason==='client_safety_rejection'||
            job.model_status==='blocked'&&clientSafetyMarker(job.model_summary));
        if(explicitFailure) {
          blockedRecovery.add(ingestionId);
          retryable.delete(ingestionId);
          continue;
        }
        if(blockedRecovery.has(ingestionId))continue;
        const lastJob=taskJobs.at(-1);
        const lastAttempt=safeDate(task.last_replacement_at)||safeDate(lastJob?.model_finished_at)||
          safeDate(lastJob?.created_at);
        const previous=retryable.get(ingestionId);
        if(!previous||lastAttempt&&(!previous.lastAttempt||Date.parse(lastAttempt)>Date.parse(previous.lastAttempt)))
          retryable.set(ingestionId,{task,lastAttempt});
      }
      for(const ingestionId of blockedRecovery)retryable.delete(ingestionId);
      const known=new Set(this.#state.book_tasks.flatMap(task=>
        task.books.map(book=>book.ingestion_id)));
      const activeIds=new Set(this.#state.book_tasks.filter(task=>task.state==='active')
        .map(task=>task.books[task.index]?.ingestion_id).filter(Boolean));
      const candidates=[];
      for(const item of inventory.books) {
        if(!item||typeof item!=='object'||Array.isArray(item)||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(item.ingestion_id||''))
          throw Error('Invalid ingestion selector in RKB activity inventory');
        if(!Object.hasOwn(expected,item.state)||item.next_action!==expected[item.state])
          throw Error('Invalid state/next_action pair in RKB activity inventory');
        if(item.last_operation_at!==null&&item.last_operation_at!==undefined&&!safeDate(item.last_operation_at))
          throw Error('Invalid last_operation_at in RKB activity inventory');
        const recovery=retryable.get(item.ingestion_id);
        if(activeIds.has(item.ingestion_id)||blockedRecovery.has(item.ingestion_id)||
          (known.has(item.ingestion_id)&&!recovery)||item.state!=='staged'||
          item.next_action!=='continue_pages') continue;
        const stamp=safeDate(item.last_operation_at);
        if(!stamp||this.now()-Date.parse(stamp)<BOOK_DISCOVERY_SILENCE_MS) continue;
        const lastAttempt=Date.parse(recovery?.lastAttempt||'');
        if(recovery&&(!Number.isFinite(lastAttempt)||
          this.now()-Math.max(lastAttempt,Date.parse(stamp))<BOOK_DISCOVERY_SILENCE_MS)) continue;
        const title=typeof item.title==='string'&&item.title.trim()
          ?item.title.trim().slice(0,300):recovery?.task.books[recovery.task.index]?.title;
        if(!title)continue;
        candidates.push({...item,title,recovery_task:recovery?.task||null});
        known.add(item.ingestion_id);
      }
      const jobIds=[];
      let queued=0,reactivated=0;
      const now=this.now();
      for(const book of candidates) {
        const recovery=book.recovery_task;
        if(recovery) {
          const deviceId=this.#chooseBookDevice(recovery.id);
          if(!deviceId||this.#bookResting(recovery.id,now))continue;
          recovery.state='active';
          recovery.device_id=deviceId;
          recovery.terminal_reason=null;
          recovery.terminal_summary=null;
          recovery.activity=null;
          recovery.no_progress_new_chats=0;
          recovery.no_progress_alert_id=null;
          recovery.no_progress_notified_id=null;
          recovery.last_replacement_at=null;
          recovery.last_enqueue_error=null;
          recovery.books[recovery.index].title=book.title;
          queued++;reactivated++;
          continue;
        }
        try {
          const deviceId=this.#chooseBookDevice();
          if(!deviceId)continue;
          const job=await this.#enqueue({
            action:'start',
            prompt:'Продолжи существующий импорт этой книги в RKB.',
            effort:'high',
            device_id:deviceId,
            request_id:'rkb-auto-resume-'+book.ingestion_id,
            book:{books:[{ingestion_id:book.ingestion_id,title:book.title}],continuation_prompt:
              'Продолжай полный импорт этой книги до RKB finalized/done. Сначала book_ingest(status); принятые страницы не повторяй.'},
            [BOOK_INTERNAL]:true
          });
          jobIds.push(job.job_id);
          queued++;
        } catch(error) {
          console.error('RKB book discovery enqueue',error?.message);
        }
      }
      if(queued)await this.#save();
      return {queued,reactivated,new_tasks:queued-reactivated,job_ids:jobIds};
    });
  }

  async bookActivity(data) {
    return this.#run(async()=>{
      const task=this.#state.book_tasks.find(t=>t.id===data.book_task_id);
      if(!task)throw Error('Unknown book_task_id');
      if(task.state!=='active')return this.#bookPublic(task);
      if(typeof data.title==='string'&&data.title.trim())
        task.books[task.index].title=data.title.trim().slice(0,300);
      const expected={processing:'wait',staged:'continue_pages',finalized:'done',failed:'blocker'};
      const state=requireString(data.state,'state',32);
      if(state!=='unavailable'&&(!Object.hasOwn(expected,state)||data.next_action!==expected[state]))
        throw Error('Invalid RKB import activity state/next_action pair');
      const stamp=data.last_operation_at==null?null:safeDate(data.last_operation_at);
      if(data.last_operation_at!=null&&!stamp)throw Error('Invalid RKB last_operation_at');
      const previous=task.activity?.last_operation_at||null;
      const operationChanged=!!stamp&&(!previous||stamp>previous);
      const priorOperationAt=Date.parse(previous||'');
      const recentOperationCount=operationChanged&&Number.isFinite(priorOperationAt)&&
        this.now()-priorOperationAt<=BOOK_SILENCE_MS
          ?(task.activity?.recent_operation_count||1)+1
          :operationChanged?1:(task.activity?.recent_operation_count||0);
      const unchanged=stamp===previous&&data.accepted_pages===task.activity?.accepted_pages;
      const hasSemanticSnapshot=Number.isInteger(data.semantic_pending_pages)&&data.semantic_pending_pages>=0;
      const measured=Number.isInteger(data.completed_pages)&&data.completed_pages>=0;
      // Compatibility with old RKB readers/tests is limited to snapshots that
      // have no SEM field at all. The new reader always supplies both counters;
      // in that contract TEXT-only acceptance can never finish a turn.
      const completed=measured?data.completed_pages:
        (!hasSemanticSnapshot&&Number.isInteger(data.accepted_pages)?data.accepted_pages:task.activity?.completed_pages);
      const totalPages=Number.isInteger(data.total_pages)&&data.total_pages>=0
        ?data.total_pages:(task.activity?.total_pages??null);
      const semanticPending=Number.isInteger(data.semantic_pending_pages)&&data.semantic_pending_pages>=0
        ?data.semantic_pending_pages:(task.activity?.semantic_pending_pages??null);
      const growing=measured&&Number.isInteger(task.activity?.completed_pages)&&completed>task.activity.completed_pages;
      const current=this.#state.jobs.find(j=>j.id===task.job_id)||
        this.#state.request_receipts.find(r=>r.job.id===task.job_id)?.job;
      const observedAt=task.activity?.page_progress_observed_at||stamp||current?.created_at||new Date(this.now()).toISOString();
      const completedAt=growing?new Date(this.now()).toISOString():task.activity?.last_completed_page_at||null;
      if(growing||(!Number.isInteger(completed)&&Number.isInteger(data.accepted_pages)&&
        Number.isInteger(task.activity?.accepted_pages)&&data.accepted_pages>task.activity.accepted_pages)) {
        task.no_progress_new_chats=0;
        task.no_progress_alert_id=null;
        task.no_progress_notified_id=null;
      }
      if(current&&current.book_accepted_pages_at_creation==null&&Number.isInteger(data.accepted_pages))
        current.book_accepted_pages_at_creation=data.accepted_pages;
      if(current&&current.book_completed_pages_at_creation==null&&Number.isInteger(completed))
        current.book_completed_pages_at_creation=completed;
      task.activity={state,next_action:state==='unavailable'?null:data.next_action,
        last_operation_at:stamp&&(!previous||stamp>previous)?stamp:previous,
        recent_operation_count:growing?0:recentOperationCount,
        total_pages:totalPages,
        accepted_pages:Number.isInteger(data.accepted_pages)?data.accepted_pages:(task.activity?.accepted_pages??null),
        semantic_pending_pages:semanticPending,
        ...(Number.isInteger(completed)?{completed_pages:completed,page_progress_observed_at:observedAt,
          last_completed_page_at:completedAt}:{}),
        next_cursor:typeof data.next_cursor==='string'?data.next_cursor:null,
        checked_at:new Date(this.now()).toISOString()};
      if(Number.isInteger(completed)&&!['finalized','failed'].includes(state)&&!this.#bookPaused(task.id,this.now())&&
        this.now()-Date.parse(completedAt||observedAt)>=BOOK_SILENCE_MS&&!task.no_progress_alert_id)
        task.no_progress_alert_id=randomUUID();
      // Reuse exact-turn DOM completion proof; no callback is invented and
      // an unfinished answer never releases the existing reader.
      if(stamp&&unchanged&&state==='staged'&&current?.status==='sent'&&
        !MODEL_FINAL.includes(current.model_status)&&!current.page_completed_at&&
        task.activity.accepted_pages>current.book_accepted_pages_at_creation&&
        !this.#bookSilent(task,current,this.now())&&!this.#bookPaused(task.id,this.now())&&
        !this.#state.jobs.some(job=>job.reconcile_of===current.id&&
          (Date.parse(job.created_at)>this.now()-5*60_000||job.message==='ChatGPT conversation unavailable; no completion proof')))
        await this.#enqueue({action:'reconcile',job_id:current.id,device_id:task.device_id,
          request_id:'book-observe-'+current.id+'-'+task.activity.checked_at,[BOOK_INTERNAL]:true});
      if(state!=='unavailable'&&!this.activeBooks().some(book=>book.book_task_id===task.id)) {
        const deviceId=this.#chooseBookDevice(task.id);
        if(deviceId)task.device_id=deviceId;
      }
      await this.#save();
      return this.#bookPublic(task);
    });
  }
  activeBooks() {
    const now=this.now();
    const active=this.#state.book_tasks.filter(task=>task.state==='active'&&
      !this.#bookYielded(task,now)&&!this.#bookResting(task.id,now));
    return Object.keys(this.devices).flatMap(deviceId=>active
      .filter(task=>task.device_id===deviceId)
      .slice(0,this.deviceSettings[deviceId]?.book_slots||0)
      .map(task=>({book_task_id:task.id,ingestion_id:task.books[task.index].ingestion_id,device_id:deviceId})));
  }
  activityBooks() {
    // Includes yielded/unavailable tasks so their exact RKB checkpoint can
    // recover without reserving a reader slot or losing the original task.
    return this.#state.book_tasks.filter(task=>task.state==='active')
      .map(task=>({book_task_id:task.id,ingestion_id:task.books[task.index].ingestion_id,device_id:task.device_id}));
  }
  bookPower() {
    const now=this.now();
    const active=this.activeBooks();
    const activeIds=new Set(active.map(book=>book.book_task_id));
    const productive=this.#state.book_tasks.filter(t=>activeIds.has(t.id)&&
      ['staged','processing'].includes(t.activity?.state)&&t.activity.completed_pages>0&&
      now-Date.parse(t.activity.checked_at||'')<=7*60_000&&
      now-Date.parse(t.activity?.last_completed_page_at||'')<BOOK_SILENCE_MS);
    const target=Object.values(this.deviceSettings).reduce((sum,item)=>sum+item.book_slots,0);
    const activeByDevice=Object.fromEntries(Object.keys(this.deviceSettings).map(id=>
      [id,active.filter(book=>book.device_id===id).length]));
    return {target_books:target,active_books:active.length,active_by_device:activeByDevice,
      productive_books:productive.length,window_minutes:BOOK_SILENCE_MS/60_000};
  }
  #bookPublic(task) {
    return {book_task_id:task.id,state:task.state,ingestion_id:task.books[task.index].ingestion_id,
      title:task.books[task.index].title||null,current_book_index:task.index,total_books:task.books.length,
      current_job_id:task.job_id,last_operation_at:task.activity?.last_operation_at||null,
      activity_state:task.activity?.state||null,next_action:task.activity?.next_action||null,
      total_pages:task.activity?.total_pages??null,
      accepted_pages:task.activity?.accepted_pages??null,next_cursor:task.activity?.next_cursor||null,
      completed_pages:task.activity?.completed_pages??null,
      semantic_pending_pages:task.activity?.semantic_pending_pages??null,
      last_completed_page_at:task.activity?.last_completed_page_at||null,
      no_progress_new_chats:task.no_progress_new_chats||0,
      terminal_reason:task.terminal_reason||null,
      terminal_summary:task.terminal_summary||null,last_enqueue_error:task.last_enqueue_error||null,
      rest_until:task.state==='active'?this.#restUntil(task.id):null};
  }
  pendingBookNotices() {
    return this.#state.book_tasks.flatMap(t=>{
      const shared={...this.#bookPublic(t),title:t.books[t.index].title,slack_thread_url:t.slack_thread_url};
      if(!t.slack_thread_url)return [];
      const failures=this.#state.jobs.filter(j=>j.book_task_id===t.id&&j.book_failure_reason&&!j.book_notice_sent_at)
        .map(j=>({...shared,kind:'book_failure',notice_id:'book-failure-'+j.id,
          title:t.books[j.book_index].title,ingestion_id:t.books[j.book_index].ingestion_id,
          current_book_index:j.book_index,terminal_summary:j.book_failure_reason+': '+(j.model_summary||'RKB failed').slice(0,500)}));
      if(t.state!=='active'&&!t.notice_sent_at)
        return [...failures,{...shared,kind:'terminal',notice_id:t.id}];
      if(t.state==='active'&&t.no_progress_alert_id&&t.no_progress_notified_id!==t.no_progress_alert_id)
        // Earlier books' outcomes belong to the terminal notice, not to a warning about the current book.
        return [...failures,{...shared,kind:'no_progress',notice_id:t.no_progress_alert_id,terminal_summary:null}];
      return failures;
    });
  }
  async bookNoticeSent(id,noticeId) {
    return this.#run(async()=>{
      const task=this.#state.book_tasks.find(t=>t.id===id);
      if(!task)throw Error('Unknown book task');
      const failed=this.#state.jobs.find(j=>'book-failure-'+j.id===noticeId&&j.book_task_id===id&&j.book_failure_reason);
      if(failed)failed.book_notice_sent_at||=new Date(this.now()).toISOString();
      else if(task.state!=='active'&&noticeId===task.id)
        task.notice_sent_at||=new Date(this.now()).toISOString();
      else if(task.state==='active'&&noticeId===task.no_progress_alert_id)
        task.no_progress_notified_id=noticeId;
      else throw Error('Obsolete book notice');
      await this.#save();
    });
  }
  // A single client refusal gets one honest retry in a new chat; a repeated one ends the book.
  #safetyRefusals(task) {
    return this.#state.jobs.filter(j=>j.book_task_id===task.id&&j.book_index===task.index&&
      ['start','continue'].includes(j.action)&&j.model_status==='blocked'&&clientSafetyMarker(j.model_summary));
  }
  async #recordBookSafetyFailure(task,source,summary,now) {
    if(source.book_failure_reason)return;
    source.book_failure_reason='client_safety_rejection';
    task.terminal_summary=(task.terminal_summary||'')+'\n'+task.books[task.index].ingestion_id+': '+summary.slice(0,500);
    console.log(JSON.stringify({event:'book_failure',book_task_id:task.id,job_id:source.id,
      ingestion_id:task.books[task.index].ingestion_id,reason:source.book_failure_reason}));
    const following=this.#state.jobs.slice(this.#state.jobs.indexOf(source)+1)
      .filter(j=>j.book_task_id===task.id&&j.book_index===task.index&&
        ['start','continue'].includes(j.action));
    for(const j of following) if(j.status==='queued')
      Object.assign(j,{status:'expired',reported_at:iso(now),
        message:'Cancelled after explicit client safety rejection'});
    const sent=following.findLast(j=>j.status==='sent'&&(j.result_chat_url||j.chat_url));
    if(sent) {
      task.job_id=sent.id;
      try {
        await this.#enqueue({action:'book_stop',chat_url:sent.result_chat_url||sent.chat_url,
          device_id:task.device_id,after_job_id:sent.id,book_task_id:task.id,
          book_index:task.index,request_id:'book-stop-'+sent.id,[BOOK_INTERNAL]:true});
      } catch(err){task.last_enqueue_error=err.message;}
    }
  }
  async #driveBooks(now) {
    let changed=false;
    const activeIds=new Set(this.activeBooks().map(book=>book.book_task_id));
    for(const task of this.#state.book_tasks) {
      if(task.state!=='active'||!activeIds.has(task.id))continue;
      const jobs=[...this.#state.request_receipts.map(r=>r.job),...this.#state.jobs].filter(j=>j.book_task_id===task.id&&
        ['start','continue'].includes(j.action)).sort((a,b)=>Date.parse(a.created_at)-Date.parse(b.created_at));
      const job=jobs.at(-1);
      if(!job||job.archived&&(!MODEL_FINAL.includes(job.model_status)||job.model_status==='blocked'&&!job.book_failure_reason&&
        !(task.activity?.state==='finalized'&&task.activity.next_action==='done')))continue;
      if(task.job_id!==job.id){task.job_id=job.id;changed=true;}
      const refusals=this.#safetyRefusals(task);
      const refusal=refusals[1]||jobs.find(j=>j.book_index===task.index&&j.book_failure_reason==='client_safety_rejection');
      const retry=!refusal&&refusals.length===1&&job===refusals[0]&&
        now-Date.parse(job.model_finished_at||job.model_last_report_at||job.created_at)>=BOOK_SAFETY_RETRY_MS;
      if(refusal) {
        await this.#recordBookSafetyFailure(task,refusal,refusal.model_summary,now);
        changed=true;
      }
      const activity=task.activity;
      const failed=activity?.state==='failed'&&activity.next_action==='blocker';
      if(failed&&!job.book_failure_reason) {
        job.book_failure_reason='rkb_failed';
        task.terminal_summary=(task.terminal_summary||'')+'\n'+task.books[task.index].ingestion_id+': RKB failed';
        console.log(JSON.stringify({event:'book_failure',book_task_id:task.id,job_id:job.id,
          ingestion_id:task.books[task.index].ingestion_id,reason:job.book_failure_reason}));
      }
      // RKB determines completion; explicit failures end this attempt, not the list.
      if(activity?.state==='finalized'&&activity.next_action==='done'||refusal||failed) {
        if(job.status==='queued') {
          job.status='expired';job.message='Previous book already finalized in RKB';
        }
        if(task.index===task.books.length-1) {
          task.state=task.terminal_summary?'failed':'done';
          task.terminal_summary||='All '+task.books.length+' books finalized in RKB';
        } else {
          if(this.#bookPaused(task.id,now))continue;
          const nextIndex=task.index+1;
          try {
            const deviceId=this.#chooseBookDevice()||task.device_id;
            const next=await this.#enqueue({action:'start',prompt:bookPrompt(task,nextIndex),
              device_id:deviceId,request_id:'book-next-book-'+task.id+'-'+nextIndex,
              book_task_id:task.id,book_index:nextIndex,[BOOK_INTERNAL]:true});
            task.device_id=deviceId;task.job_id=next.job_id;task.index=nextIndex;task.activity=null;
            task.last_replacement_at=null;task.no_progress_new_chats=0;
            task.no_progress_alert_id=null;task.no_progress_notified_id=null;
            task.last_enqueue_error=null;
          } catch(err){task.last_enqueue_error=err.message;}
        }
        changed=true;continue;
      }
      // Count only confirmed replacement chats; a newly TEXT+SEM-complete RKB page
      // resets the streak in bookActivity(). TEXT-only receipt growth is not progress.
      if(job.status==='sent'&&job.result_chat_url&&job.handoff_reason&&!job.book_handoff_counted&&
        job.book_index===task.index) {
        job.book_handoff_counted=true;changed=true;
        if(activity?.state==='staged'&&activity.next_action==='continue_pages'&&
          Number.isInteger(job.book_completed_pages_at_creation)&&
          Number.isInteger(activity.completed_pages)&&
          activity.completed_pages<=job.book_completed_pages_at_creation) {
          task.no_progress_new_chats=(task.no_progress_new_chats||0)+1;
          if(task.no_progress_new_chats>=2&&!task.no_progress_alert_id)
            task.no_progress_alert_id=randomUUID();
        }
      }
      if(['queued','claimed'].includes(job.status))continue;
      const checked=Date.parse(activity?.checked_at||'');
      const runnable=activity?.state==='staged'&&activity.next_action==='continue_pages'&&now-checked<=7*60_000;
      const finished=runnable&&job.status==='sent'&&(MODEL_FINAL.includes(job.model_status)||!!job.page_completed_at)&&
        checked>=Date.parse(job.model_finished_at||job.page_completed_at||job.created_at)&&
        Number.isInteger(job.book_completed_pages_at_creation)&&
        Number.isInteger(activity.completed_pages)&&
        activity.completed_pages>job.book_completed_pages_at_creation;
      const stale=this.#bookSilent(task,job,now);
      const composerUnsent=job.action==='continue'&&job.status==='blocked'&&!job.model_status&&
        job.message==='Composer contents changed before submission; draft left for manual review'&&
        job.page_state?.composer_text==='our_prompt'&&job.page_state.answering===false&&
        job.page_state.user_messages===0&&job.page_state.assistant_messages===0;
      const unsent=composerUnsent||job.action==='start'&&job.status==='blocked'&&!job.model_status&&
        !job.chat_url&&!job.result_chat_url&&
        ((job.proven_unsent===true&&job.page_state?.composer_text==='our_prompt')||
          (job.message==='An unsent draft already exists; not overwriting it'&&job.page_state?.composer_text==='other_draft'))&&
        job.page_state?.url_kind==='home'&&
        job.page_state.user_messages===0&&job.page_state.assistant_messages===0;
      const silent=unsent||(stale&&!finished)||retry||
        (job.status==='expired'&&job.message==='Book rest'&&job.action==='start'&&!job.chat_url);
      if(silent&&!finished&&(task.no_progress_new_chats||0)>=2) {
        // Two empty successor chats are a signal to cool down, not proof that
        // the RKB ingestion failed. Keep the durable task discoverable and
        // allow one more attempt after the existing 60-minute discovery window.
        const lastReplacement=Date.parse(task.last_replacement_at||job.created_at);
        if(Number.isFinite(lastReplacement)&&now-lastReplacement<BOOK_DISCOVERY_SILENCE_MS)continue;
        task.no_progress_new_chats=0;
        task.no_progress_alert_id=null;
        task.no_progress_notified_id=null;
        changed=true;
      }
      const url=job.result_chat_url||(job.delivery_action==='start'?null:job.chat_url);
      if(this.#bookPaused(task.id,now))continue;
      if(silent||finished) {
        const chat=this.#state.chats.find(c=>c.chat_url===url&&c.device_id===task.device_id);
        const count=continuationCount(chat?.continuation_count);
        const replacement=silent||!url||count===null;
        if(replacement&&task.last_replacement_at&&
          now-Date.parse(task.last_replacement_at)<BOOK_SILENCE_MS)continue;
        try {
          const deviceId=this.#chooseBookDevice()||task.device_id;
          const sameProfile=deviceId===task.device_id;
          const next=await this.#enqueue({action:'start',
            ...(url&&sameProfile?{book_previous_chat_url:url}:{}),prompt:bookPrompt(task,task.index),device_id:deviceId,
            request_id:'book-next-'+job.id,book_task_id:task.id,book_index:task.index,
            book_accepted_pages_at_creation:activity?.accepted_pages??null,
            book_completed_pages_at_creation:activity?.completed_pages??null,book_replacement:replacement,
            book_stale:silent,[BOOK_INTERNAL]:true});
          if(retry)console.log(JSON.stringify({event:'book_safety_retry',book_task_id:task.id,
            refused_job_id:job.id,job_id:next.job_id,ingestion_id:task.books[task.index].ingestion_id}));
          task.device_id=deviceId;task.job_id=next.job_id;task.last_enqueue_error=null;
          if(replacement)task.last_replacement_at=new Date(now).toISOString();
          changed=true;
        } catch(err){task.last_enqueue_error=err.message;changed=true;}
        continue;
      }
    }
    return changed;
  }

  // Called by the ChatGPT conversation itself (see callbackFooter).
  async modelReport(data) {
    return this.#run(async()=>{
      const id=requireString(data.job_id,'job_id',100);
      if(!MODEL_STATES.includes(data.status))throw Error('status must be started, progress, done, failed or blocked');
      const job=this.#state.jobs.find(j=>j.id===id&&(j.action==='start'||j.action==='continue'));
      if(!job)throw Error('Unknown job_id: use the job_id given in the prompt');
      if(data.failure_kind!==undefined && (data.failure_kind!=='client_safety_rejection'||
        data.status!=='blocked'||!job.book_task_id||typeof data.summary!=='string'||!data.summary.trim()))
        throw Error('failure_kind requires blocked book report with exact refusal summary');
      if(data.goal_done!==undefined&&typeof data.goal_done!=='boolean')throw Error('goal_done must be boolean');
      if(data.goal_done===true&&(data.status!=='done'||!job.goal_id||!job.goal_lane_id))
        throw Error('goal_done=true requires a done report for a goal window');
      const now=new Date(this.now()).toISOString();
      // A late "started" or "progress" never undoes a finished report.
      // done/failed are final; blocked is not: once the decision is given (in
      // the agent's own chat), the agent goes on and reports started/progress.
      const finished=job.model_status==='done'||job.model_status==='failed';
      const ongoing=data.status==='started'||data.status==='progress';
      if(job.model_status==='blocked'&&ongoing) job.model_episode=(job.model_episode||0)+1;
      if(!(finished&&ongoing)) job.model_status=data.status;
      job.model_last_report_at=now;
      if(data.status==='started') job.model_started_at||=now;
      if(!ongoing) job.model_finished_at=now;
      if(typeof data.summary==='string') {
        if(ongoing) job.model_progress=data.summary.slice(0,500);
        else job.model_summary=data.summary.slice(0,MAX_REPLY);
      }
      if(data.failure_kind==='client_safety_rejection'&&!clientSafetyMarker(job.model_summary))
        job.model_summary='failure_kind=client_safety_rejection. '+job.model_summary;
      if(data.failure_kind==='client_safety_rejection'||
        (data.status==='blocked'&&clientSafetyMarker(data.summary))) {
        const task=this.#state.book_tasks.find(t=>t.id===job.book_task_id&&
          t.state==='active'&&t.index===job.book_index);
        if(task&&this.#safetyRefusals(task).length>1)
          await this.#recordBookSafetyFailure(task,job,data.summary,this.now());
      }
      // The conversation answering is proof the prompt arrived: no more uncertainty.
      if(['claimed','needs_review','failed','blocked'].includes(job.status)) {
        Object.assign(job,{status:'sent',timed_out:false,reported_at:job.reported_at||now,
          message:'Delivery confirmed by ChatGPT itself via chatgpt_report'});
        this.#markDelivered(job);
        this.#goalWindowDelivered(job,now);
        if(job.result_chat_url) this.#recordChat(job.result_chat_url,job.device_id,job.id,'sent');
      }
      // One event per outcome per episode: a repeated identical report is not news,
      // a second blocked after resuming is.
      let goal=null;
      if(data.goal_done===true) {
        goal=this.#state.goals.find(item=>item.goal_id===job.goal_id);
        const lane=goal?.lanes.find(item=>item.id===job.goal_lane_id);
        if(!goal||!lane)throw Error('Goal or lane no longer exists for this job');
        lane.done_at||=now;lane.done_job_id=id;
        lane.done_summary=String(data.summary||'').slice(0,500);
        // A lane can have one pre-created future window waiting in Relay.
        // Once the current turn declares goal_done, cancel any not-yet-claimed
        // successor so it cannot become a third window.
        let cancelled=0;
        for(const pending of this.#state.jobs) {
          if(pending.id===id||pending.goal_id!==goal.goal_id||pending.goal_lane_id!==lane.id)continue;
          const scheduledAt=Date.parse(pending.scheduled_at||'');
          const notYetRunning=pending.status==='queued'||
            (pending.status==='claimed'&&pending.local_batch&&Number.isFinite(scheduledAt)&&scheduledAt>Date.parse(now));
          if(!notYetRunning)continue;
          Object.assign(pending,{status:'expired',goal_window_cancelled:true,reported_at:iso(now),
            message:'Goal lane completed before this scheduled window; local copy will be cancelled on next batch sync'});
          cancelled++;
        }
        if(cancelled) {
          lane.run_count=Math.max(0,(lane.run_count||0)-cancelled);
          lane.last_job_id=id;
        }
        goal.updated_at=now;
        if(goal.lanes.length&&goal.lanes.every(item=>item.done_at)) {
          goal.state='done';goal.enabled=false;goal.done_at||=now;
        }
      }
      if(!ongoing) this.#notifyJob(job,'model|'+(job.model_episode||0));
      await this.#save();
      return {ok:true,job_id:id,model_status:job.model_status,
        ...(goal?{goal:this.#goalPublic(goal)}:{})};
    });
  }
  status(jobId) {
    const now=this.now();
    const restChanged=this.#advanceBookRest(now);
    if(this.#expire(now)||restChanged) void this.#run(()=>this.#save());
    return this.#public(this.#state.jobs.find(j=>j.id===jobId));
  }
  // Gives every job that has waited too long a final, unambiguous status.
  #expire(now=this.now()) {
    let changed=false;
    for(const job of this.#state.jobs) {
      if(!['queued','claimed'].includes(job.status))continue;
      if(job.status==='queued'&&this.#state.book_tasks.some(t=>
        t.state==='active'&&t.job_id===job.id&&t.index===job.book_index))continue;
      const scheduled=Date.parse(job.scheduled_at||'');
      if(job.status==='queued'&&scheduled>now)continue;
      const createdOrClaimed=Date.parse(job.status==='queued'?job.created_at:job.claimed_at);
      // A preloaded future task gets its full delivery window from its scheduled time.
      const since=Math.max(Number.isFinite(createdOrClaimed)?createdOrClaimed:now,
        Number.isFinite(scheduled)?scheduled:0);
      if(!(now-since>(job.local_batch?LOCAL_BATCH_STALE_MS:STALE_MS)))continue;
      const at=new Date(now).toISOString();
      const timeoutWindow=job.local_batch===true?'3-day local batch retention window':'15-minute claim window';
      if(job.status==='queued') {
        Object.assign(job,{status:'expired',reported_at:at,
          message:`Chrome did not pick this job up before its ${timeoutWindow} elapsed; nothing was sent`});
      } else {
        const sends=job.action==='start'||job.action==='continue';
        Object.assign(job,{status:sends?'needs_review':'failed',timed_out:true,reported_at:at,
          message:sends
            ? `Chrome did not report back before its ${timeoutWindow} elapsed; the prompt may or may not have been sent`
            : `Chrome did not report back before its ${timeoutWindow} elapsed; nothing was sent, repeating is safe`});
      }
      this.#notifyJob(job,'timeout');
      changed=true;
    }
    return changed;
  }
  counts() {
    return this.#state.jobs.reduce((o,j)=>{o[j.status]=(o[j.status]||0)+1;return o;},{});
  }
  activityLog({window_minutes=60,limit=200}={}) {
    if(!Number.isInteger(window_minutes)||window_minutes<1||window_minutes>1440)
      throw Error('window_minutes must be 1-1440');
    if(!Number.isInteger(limit)||limit<1||limit>300)
      throw Error('limit must be 1-300');
    const now=this.now(),from=now-window_minutes*60_000;
    const history=new Map();
    for(const receipt of this.#state.request_receipts)
      if(receipt.job?.id)history.set(receipt.job.id,receipt.job);
    for(const job of this.#state.jobs)if(job?.id)history.set(job.id,job);
    const all=[...history.values()];
    const timestamps=job=>[
      job.created_at,job.claimed_at,job.reported_at,job.model_started_at,
      job.model_last_report_at,job.model_finished_at,job.page_completed_at
    ].map(value=>Date.parse(value||'')).filter(Number.isFinite);
    const relevant=all.filter(job=>timestamps(job).some(at=>at>=from)||
      ['queued','claimed'].includes(job.status));
    const categoryOf=job=>{
      if(['start','continue'].includes(job.action))
        return job.book_task_id?'book_import':job.goal_id?'persistent_goal':'independent_task';
      if(['open','read','reconcile','refresh_tools'].includes(job.action))return 'independent_task';
      return 'internal_ops';
    };
    const timingOf=job=>{
      const at=value=>{const parsed=Date.parse(value||'');return Number.isFinite(parsed)?parsed:null;};
      const created=at(job.created_at),claimed=at(job.claimed_at),reported=at(job.reported_at);
      const modelStarted=at(job.model_started_at),modelFinished=at(job.model_finished_at);
      const duration=(start,end)=>start!==null&&end!==null&&end>=start?Math.round(end-start):null;
      const queueEnd=claimed??(['queued','expired'].includes(job.status)?reported??now:null);
      const browserEnd=reported??(claimed!==null?now:null);
      const modelEnd=modelFinished??(modelStarted!==null?now:null);
      const elapsedEnd=modelStarted!==null&&!modelFinished?now:modelFinished??reported??now;
      return {
        queue_wait_ms:duration(created,queueEnd),
        browser_action_ms:duration(claimed,browserEnd),
        model_work_ms:duration(modelStarted,modelEnd),
        elapsed_ms:duration(created,elapsedEnd)
      };
    };
    const stats=values=>{
      const sorted=values.filter(Number.isFinite).sort((a,b)=>a-b);
      if(!sorted.length)return {count:0,total_ms:0,average_ms:null,p95_ms:null};
      return {count:sorted.length,total_ms:sorted.reduce((sum,value)=>sum+value,0),
        average_ms:Math.round(sorted.reduce((sum,value)=>sum+value,0)/sorted.length),
        p95_ms:sorted[Math.min(sorted.length-1,Math.ceil(sorted.length*0.95)-1)]};
    };
    const summarize=items=>{
      const statuses={};
      for(const job of items)statuses[job.status]=(statuses[job.status]||0)+1;
      const durations=key=>stats(items.map(job=>timingOf(job)[key]));
      return {jobs:items.length,statuses,time_ms:{
        queue_wait:durations('queue_wait_ms'),browser_action:durations('browser_action_ms'),
        model_work:durations('model_work_ms'),elapsed:durations('elapsed_ms')}};
    };
    const grouped=key=>{
      const groups={};
      for(const job of relevant) {
        const name=key(job),items=groups[name]||=[];
        items.push(job);
      }
      return Object.fromEntries(Object.entries(groups).map(([name,items])=>[name,summarize(items)]));
    };
    const ordered=relevant.slice().sort((a,b)=>Date.parse(a.created_at||0)-Date.parse(b.created_at||0));
    const timeline=ordered.slice(-limit).map(job=>{
      const book=this.#state.book_tasks.find(item=>item.id===job.book_task_id);
      const lane=this.#state.goals.find(item=>item.goal_id===job.goal_id)
        ?.lanes.find(item=>item.id===job.goal_lane_id);
      return {
        job_id:job.id,category:categoryOf(job),action:job.action,device_id:job.device_id,
        device_name:this.deviceSettings[job.device_id]?.name||job.device_id,
        scheduled_at:job.scheduled_at||null,local_batch:job.local_batch===true,
        status:job.status,model_status:job.model_status||null,
        execution:this.#execution(job,now),
        related_id:job.book_task_id||job.goal_id||job.reconcile_of||null,
        ...(book?{book:{title:book.books[book.index]?.title||null,
          ingestion_id:book.books[book.index]?.ingestion_id||null}}:{}),
        ...(lane?{goal:{goal_id:job.goal_id,lane_id:job.goal_lane_id}}:{}),
        timestamps:{created_at:job.created_at||null,claimed_at:job.claimed_at||null,
          reported_at:job.reported_at||null,model_started_at:job.model_started_at||null,
          model_last_report_at:job.model_last_report_at||null,
          model_finished_at:job.model_finished_at||null,page_completed_at:job.page_completed_at||null},
        timing_ms:timingOf(job),archived:!!job.archived,
        result_note:String(job.message||job.book_failure_reason||'').slice(0,240)||null
      };
    });
    const devices=Object.keys(this.devices).map(deviceId=>{
      const status=this.deviceStatus(deviceId);
      const queued=this.#state.jobs.filter(job=>job.device_id===deviceId&&job.status==='queued'&&job.shared_dispatch!==true)
        .sort((a,b)=>Date.parse(a.created_at||0)-Date.parse(b.created_at||0));
      const claimed=this.#state.jobs.find(job=>job.device_id===deviceId&&job.status==='claimed');
      const latestReport=all.filter(job=>job.device_id===deviceId&&job.reported_at)
        .sort((a,b)=>Date.parse(b.reported_at)-Date.parse(a.reported_at))[0]?.reported_at||null;
      const activeBookCount=this.activeBooks().filter(book=>book.device_id===deviceId).length;
      const sharedBookQueue=this.#state.jobs.filter(job=>job.status==='queued'&&
        job.shared_dispatch===true&&job.book_task_id&&['start','continue'].includes(job.action)).length;
      const sharedBookEligible=(this.deviceSettings[deviceId]?.book_slots||0)>activeBookCount?sharedBookQueue:0;
      const idleNow=status.online&&!claimed&&queued.length===0&&sharedBookEligible===0;
      const queuedByCategory={};
      for(const job of queued) {
        const category=categoryOf(job);
        queuedByCategory[category]=(queuedByCategory[category]||0)+1;
      }
      return {
        device_id:deviceId,name:status.name,online:status.online,
        last_seen_at:status.last_seen_at,commands_enabled:status.commands_enabled,
        active_revision:status.active_revision,installed_revision:status.installed_revision,
        runtime_integrity:status.runtime_integrity,book_slots:status.book_slots,
        current_job:claimed?{job_id:claimed.id,action:claimed.action,category:categoryOf(claimed),
          claimed_at:claimed.claimed_at,running_ms:timingOf(claimed).browser_action_ms}:null,
        idle_now:idleNow,last_job_reported_at:latestReport,
        idle_duration_ms:idleNow&&latestReport?Math.max(0,now-Date.parse(latestReport)):null,
        shared_book_queue_eligible:sharedBookEligible,
        queued:{count:queued.length,by_category:queuedByCategory,
          oldest_job_id:queued[0]?.id||null,oldest_age_ms:queued[0]?Math.max(0,now-Date.parse(queued[0].created_at)):null}
      };
    });
    const currentBooks=this.#state.book_tasks.map(task=>({
      book_task_id:task.id,state:task.state,device_id:task.device_id,
      title:task.books[task.index]?.title||null,ingestion_id:task.books[task.index]?.ingestion_id||null,
      current_job_id:task.job_id,activity_state:task.activity?.state||null,
      accepted_pages:task.activity?.accepted_pages??null,
      completed_pages:task.activity?.completed_pages??null,
      last_completed_page_at:task.activity?.last_completed_page_at||null,
      rest_until:this.#restUntil(task.id,now)
    }));
    const goals=this.#state.goals.map(goal=>({
      goal_id:goal.goal_id,state:goal.state,enabled:goal.enabled,
      interval_minutes:goal.interval_minutes,device_id:goal.device_id,
      lanes:goal.lanes.map(lane=>({id:lane.id,run_count:lane.run_count||0,
        last_job_id:lane.last_job_id||null,last_started_at:lane.last_started_at||null,
        next_launch_at:lane.next_launch_at||null,done_at:lane.done_at||null,
        last_enqueue_error:lane.last_enqueue_error||null}))
    }));
    return {
      observed_at:iso(now),window:{from:iso(from),to:iso(now),minutes:window_minutes},
      summary:{...summarize(relevant),by_category:grouped(categoryOf),
        by_device:grouped(job=>job.device_id||'unknown')},
      queue:{counts:this.counts(),oldest_queued_job_id:this.#state.jobs
        .filter(job=>job.status==='queued').sort((a,b)=>Date.parse(a.created_at||0)-Date.parse(b.created_at||0))[0]?.id||null,
        shared_book_queue:this.#state.jobs.filter(job=>job.status==='queued'&&job.shared_dispatch===true&&
          job.book_task_id&&['start','continue'].includes(job.action)).length,
        book_power:this.bookPower(),outbox_pending:this.#state.outbox.filter(item=>item.state==='pending').length},
      devices,books:currentBooks,goals,
      retention:{current_jobs:this.#state.jobs.length,archived_receipts:this.#state.request_receipts.length,
        oldest_in_window_at:ordered[0]?.created_at||null,
        oldest_retained_at:all.slice().sort((a,b)=>Date.parse(a.created_at||0)-Date.parse(b.created_at||0))[0]?.created_at||null,
        total_in_window:relevant.length,returned:timeline.length,truncated:relevant.length>limit,
        history_note:'Jobs pruned by older releases without request_id were not archived and cannot be reconstructed; this release archives every pruned job.'},
      timeline
    };
  }
  #browserJob(job) {
    const sends=job.action==='start'||job.action==='continue';
    const effectivePrompt=(job.handoff_prefix||'')+(job.prompt||'');
    return {...job,action:job.delivery_action||job.action,
      ...(job.book_task_id?{slack_thread_url:null}:{}),
      chat_url:job.delivery_action==='start'?null:job.chat_url,
      request_id:undefined,prompt:sends?effectivePrompt+callbackFooter(job.id)+(job.book_task_id?BOOK_FOOTER:''):job.prompt,
      mention:sends?APP_NAME:undefined,own_text:sends?effectivePrompt:undefined,
      ...(job.action==='reconcile'?{verify_job_id:job.reconcile_of}:{})};
  }
  async claim(deviceId,{withDecision=false,batchSize=1,knownJobIds=[],batchMode=false}={}) {
    if(!Number.isInteger(batchSize)||batchSize<1||batchSize>16)throw Error('batchSize must be 1-16');
    if(!Array.isArray(knownJobIds)||knownJobIds.length>320||
      knownJobIds.some(id=>typeof id!=='string'||!/^[a-f0-9-]{36}$/i.test(id)))
      throw Error('knownJobIds must contain at most 320 job UUIDs');
    return this.#run(async()=>{
      const now=this.now(),known=new Set(knownJobIds);
      let changed=this.#advanceBookRest(now);
      if(this.#expire(now))changed=true;
      if(changed)await this.#save();
      const queuedBefore=this.#state.jobs.filter(job=>job.status==='queued').length;
      const claimed=this.#state.jobs.filter(job=>job.device_id===deviceId&&job.status==='claimed');
      const cancelledJobIds=batchMode?knownJobIds.filter(id=>{
        const job=this.#state.jobs.find(candidate=>candidate.id===id&&candidate.device_id===deviceId);
        return job?.local_batch===true&&job.status==='expired'&&job.goal_window_cancelled===true;
      }):[];
      const blocking=claimed.find(job=>!job.local_batch);
      if(blocking||claimed.length&&!batchMode) {
        const blocker=blocking||claimed[0];
        return withDecision?{job:null,jobs:[],reason:'device_has_claimed_job',
          blocking_job_id:blocker.id,queued_count:queuedBefore,cancelled_job_ids:cancelledJobIds}:null;
      }
      // A new batch-aware worker supplies its durable IDs so only jobs lost
      // between Relay claim and Chrome storage are replayed. Legacy polls stay exclusive.
      const jobs=batchMode?claimed.filter(job=>job.local_batch&&!known.has(job.id))
        .sort((a,b)=>Date.parse(a.claimed_at||a.created_at)-Date.parse(b.claimed_at||b.created_at))
        .slice(0,batchSize).map(job=>this.#browserJob(job)):[];
      const dueScheduled=this.#state.jobs.filter(candidate=>candidate.status==='queued'&&
        Number.isFinite(Date.parse(candidate.scheduled_at||''))&&Date.parse(candidate.scheduled_at)<=now)
        .sort((a,b)=>Date.parse(a.scheduled_at)-Date.parse(b.scheduled_at));
      const futureScheduled=this.#state.jobs.filter(candidate=>candidate.status==='queued'&&
        Number.isFinite(Date.parse(candidate.scheduled_at||''))&&Date.parse(candidate.scheduled_at)>now)
        .sort((a,b)=>Date.parse(a.scheduled_at)-Date.parse(b.scheduled_at));
      const goals=this.#state.jobs.filter(candidate=>candidate.status==='queued'&&!candidate.scheduled_at&&
        candidate.action==='start'&&candidate.goal_id&&candidate.goal_lane_id);
      const foreground=this.#state.jobs.filter(candidate=>candidate.status==='queued'&&!candidate.scheduled_at&&
        !candidate.book_task_id&&!(candidate.action==='start'&&candidate.goal_id&&candidate.goal_lane_id));
      const queued=[
        // Due schedules jump the line. Immediate foreground and book work then
        // drains normally. Future schedules are preloaded only into leftover
        // batch capacity so they can never starve currently runnable work.
        ...dueScheduled,
        ...this.#state.jobs.filter(candidate=>candidate.status==='queued'&&candidate.action==='book_stop'),
        ...goals,
        ...foreground,
        ...this.#state.jobs.filter(candidate=>candidate.status==='queued'&&!candidate.scheduled_at&&
          candidate.book_task_id&&['start','continue'].includes(candidate.action)),
        ...(batchMode?futureScheduled:[]),
      ];
      for(const candidate of queued) {
        if(jobs.length>=batchSize)break;
        const goalStart=candidate.action==='start'&&!!candidate.goal_id&&!!candidate.goal_lane_id;
        const mayakStart=candidate.action==='start'&&!candidate.book_task_id;
        if(mayakStart&&candidate.device_id!=='desktop') {
          if(deviceId==='desktop') {candidate.device_id='desktop';delete candidate.shared_dispatch;changed=true;}
          else continue;
        }
        const shared=!goalStart&&candidate.shared_dispatch===true&&
          !!candidate.book_task_id&&['start','continue'].includes(candidate.action);
        if(candidate.device_id!==deviceId&&!shared)continue;
        if(candidate.book_task_id&&['start','continue'].includes(candidate.action)&&
          this.#bookPaused(candidate.book_task_id,now))continue;
        if(shared&&candidate.book_task_id) {
          const slots=this.deviceSettings[deviceId]?.book_slots||0;
          const assigned=this.activeBooks().filter(book=>
            book.device_id===deviceId&&book.book_task_id!==candidate.book_task_id).length;
          if(!slots||assigned>=slots)continue;
        }
        if(candidate.action==='book_stop') {
          const task=this.#state.book_tasks.find(t=>t.id===candidate.book_task_id);
          const source=this.#state.jobs.find(j=>j.id===candidate.after_job_id);
          const safety=source?.status==='sent'&&this.#state.jobs.some(j=>
            j.book_task_id===task?.id&&j.book_index===source.book_index&&
            j.book_failure_reason==='client_safety_rejection');
          if(!source||!(safety||(task?.state==='active'&&this.#bookSilent(task,source,now)&&
            !MODEL_FINAL.includes(source.model_status)&&!source.page_completed_at))) {
            candidate.status='expired';candidate.message='Book Stop no longer applicable';changed=true;continue;
          }
        }
        if(goalStart) delete candidate.shared_dispatch;
        else if(candidate.shared_dispatch) {
          candidate.device_id=deviceId;delete candidate.shared_dispatch;
          if(candidate.book_task_id) {
            const task=this.#state.book_tasks.find(item=>item.id===candidate.book_task_id);
            if(task&&task.state==='active'&&task.job_id===candidate.id&&task.index===candidate.book_index)
              task.device_id=deviceId;
          }
        }
        if(candidate.book_task_id&&candidate.action==='continue'&&!candidate.delivery_action) {
          candidate.delivery_action='start';candidate.previous_chat_url=candidate.chat_url;
        }
        candidate.status='claimed';candidate.claimed_at=iso(now);
        if(batchMode)candidate.local_batch=true;
        jobs.push(this.#browserJob(candidate));changed=true;
      }
      if(changed)await this.#save();
      const response={job:jobs[0]||null,jobs,reason:jobs.length?'job_claimed':
        queuedBefore?'no_eligible_job':'queue_empty',queued_count:queuedBefore,
        cancelled_job_ids:cancelledJobIds};
      return withDecision?response:response.job;
    });
  }
  async report(deviceId,data) {
    return this.#run(async()=>{
      const id=requireString(data.job_id,'job_id',100);
      if(!REPORT_STATES.includes(data.status))throw Error('Invalid report status');
      const job=this.#state.jobs.find(j=>j.id===id&&j.device_id===deviceId);
      if(!job)throw Error('Unknown job');
      if(data.status==='opened' && job.action!=='open')throw Error('Only open jobs can report opened');
      if(data.status==='read' && !['read','reconcile','book_stop'].includes(job.action))throw Error('Only read jobs (or reconciliation) can report read');
      if(data.status==='refreshed' && job.action!=='refresh_tools')throw Error('Only refresh_tools jobs can report refreshed');
      if(data.status==='stopped'&&job.action!=='book_stop')throw Error('Only book_stop jobs can report stopped');
      if(job.action==='book_stop'&&['stopped','read'].includes(data.status)&&
          (canonicalChatUrl(data.chat_url)!==job.chat_url||
            data.status==='read'&&data.execution_evidence!=='page_completed'))
        throw Error('Book Stop requires matching conversation and completion proof');
      if(['open','read','refresh_tools','book_stop'].includes(job.action)&&data.status==='sent')throw Error('Open and read jobs can never report sent');
      // A late real report replaces the status given on timeout: it is more accurate.
      if(job.status!=='claimed' && !job.timed_out) {
        if(job.status===data.status) {
          // ChatGPT may confirm via chatgpt_report before Chrome reports back:
          // preserve the later browser receipt even when both reports say sent.
          let changed=false;
          const late=canonicalChatUrl(data.chat_url);
          if(late && !job.result_chat_url &&
            (job.delivery_action==='start'?late!==job.previous_chat_url:(!job.chat_url||late===job.chat_url))) {
            job.result_chat_url=late;
            this.#recordChat(late,deviceId,id,data.status);
            changed=true;
          }
          if(typeof data.message==='string'&&data.message&&job.message!==data.message.slice(0,500)) {
            job.message=data.message.slice(0,500);changed=true;
          }
          const observedPage=pageState(data.page_state);
          if(observedPage) {job.page_state=observedPage;changed=true;}
          const observedDom=domProbe(data.dom_probe);
          if(observedDom) {job.dom_probe=observedDom;changed=true;}
          if(changed)await this.#save();
          return this.#public(job);
        }
        throw Error('Job is not claimed');
      }
      job.timed_out=false;
      // Rejecting a final report would wedge the browser worker, so an invalid
      // or unexpected URL is dropped instead of failing the whole report.
      let url=canonicalChatUrl(data.chat_url);
      const wrongRolloverAddress=job.delivery_action==='start'&&
        data.status==='sent'&&(!url||url===job.previous_chat_url);
      if(job.delivery_action==='start') {
        // No reliable new-chat ID: outcome stays uncertain, not accepted in old tab.
        if(url===job.previous_chat_url) url=null;
      } else if(job.chat_url&&url&&url!==job.chat_url)url=null;
      // An unchanged own draft proves no delivery. Otherwise unknown stays
      // unknown (never recast as "nothing sent").
      const ownDraft=data.status==='needs_review'&&data.page_state?.composer_text==='our_prompt'&&!job.model_status&&!clientSafetyMarker(data.message);
      job.status=ownDraft?'blocked':wrongRolloverAddress?'needs_review':data.status;
      // Proven unsent: a retry cannot duplicate, so do not tell agents to stop.
      if(ownDraft) data={...data,message:'Not sent: the prompt is still in the composer. '+
        String(data.message||'').replace(/\s*Do not retry automatically\./,'')};
      job.proven_unsent=ownDraft||undefined;
      if(wrongRolloverAddress) data={...data,message:'New chat ID was not verified; reconcile actual delivery before retrying'};
      job.result_chat_url=url;
      if(job.status==='sent') this.#markDelivered(job);
      // Do not register an unconfirmed new start as an established chat: if the
      // agent later confirms delivery, that same real ID can safely begin at 0.
      if(url&&(job.status==='sent'||(job.action!=='start'&&job.delivery_action!=='start')))
        this.#recordChat(url,deviceId,id,data.status);
      job.message=typeof data.message==='string'?data.message.slice(0,500):'';
      job.page_state=pageState(data.page_state);
      job.dom_probe=domProbe(data.dom_probe);
      if(job.action==='read') {
        job.reply_text=typeof data.reply_text==='string'?data.reply_text.slice(0,MAX_REPLY):null;
        job.reply_generating=data.reply_generating===true;
        job.last_user_text=typeof data.last_user_text==='string'?data.last_user_text.slice(0,2000):null;
      }
      job.reported_at=new Date(this.now()).toISOString();
      if(job.status==='sent')this.#goalWindowDelivered(job,job.reported_at);
      if(job.action==='book_stop'&&job.status==='read'&&data.execution_evidence==='page_completed') {
        const source=this.#state.jobs.find(j=>j.id===job.after_job_id);
        if(source&&!MODEL_FINAL.includes(source.model_status)&&!source.page_completed_at) {
          source.page_completed_at=job.reported_at;
          this.#notifyJob(source,'page_completed');
        }
      }
      if(job.action==='reconcile') {
        const source=this.#state.jobs.find(j=>j.id===job.reconcile_of&&j.device_id===deviceId);
        // A cryptographically unguessable per-job marker, found outside the
        // composer in the exact conversation, is positive delivery evidence.
        // A missing message, stale/empty DOM, or another chat is NOT evidence
        // of non-delivery. There is no operator override and no fabricated DONE.
        const proof=data.delivery_evidence==='sent' &&
          ['user_message_marker','conversation_marker'].includes(data.evidence_kind) &&
          job.status==='read' && !!url && (url===job.chat_url ||
            (!job.chat_url && source?.action==='start')) &&
          ['needs_review','sent'].includes(source?.status) &&
          (source.delivery_action!=='start'||url!==source.previous_chat_url);
        const recovered=proof&&source.status==='needs_review';
        if(recovered) {
          source.status='sent';
          source.timed_out=false;
          source.reported_at=source.reported_at||job.reported_at;
          source.message='Delivery confirmed by read-only browser reconciliation ('+data.evidence_kind+')';
          source.result_chat_url=url;
          this.#markDelivered(source); // once, on the original job only
          this.#goalWindowDelivered(source,source.reported_at);
          this.#recordChat(url,deviceId,source.id,'sent');
        }
        // A user turn bearing THIS job marker, followed by a completed assistant
        // turn, proves execution on the page, not a model-reported done.
        const completed=proof && data.evidence_kind==='user_message_marker' &&
          data.execution_evidence==='page_completed' &&
          !MODEL_FINAL.includes(source.model_status) && !source.page_completed_at;
        if(completed) {
          source.page_completed_at=job.reported_at;
          source.message='Completed assistant answer observed after this job marker';
          this.#notifyJob(source,'page_completed');
        } else if(recovered) this.#notifyJob(source,'reconciled');
        job.reconcile_status=source?.status||'unknown';
        job.reconcile_evidence=completed?'page_completed':recovered?data.evidence_kind:'unconfirmed';
      }
      // A continue that could not be delivered must not lose the line of work:
      // start the same prompt in a new chat right away (owner decision, 22 Oct).
      if(job.action==='continue'&&job.status==='blocked'&&!job.fallback_job_id&&
          (!job.book_task_id||job.message==='ChatGPT conversation unavailable; nothing was sent')) {
        const fallback={id:randomUUID(),action:'start',effort:job.effort,device_id:job.device_id,chat_url:null,
          prompt:'(Продолжение работы из чата '+job.chat_url+': продолжить там не удалось, поэтому задача запущена в новом окне.)\n\n'+job.prompt,
          slack_thread_url:job.slack_thread_url||null,request_id:'fallback-'+job.id,status:'queued',
          created_at:new Date(this.now()).toISOString(),fallback_of:job.id,
          ...(job.book_task_id?{book_task_id:job.book_task_id,book_index:job.book_index}:{}),
          previous_chat_url:job.chat_url,handoff_reason:'definitely_blocked'};
        this.#state.jobs.push(fallback);
        job.fallback_job_id=fallback.id;
      }
      if(NOTIFY_STATUSES.includes(job.status)) this.#notifyJob(job,'chrome');
      await this.#save();
      return this.#public(job);
    });
  }
}
