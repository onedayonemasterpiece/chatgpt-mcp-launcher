// An untracked, generated build-info.js is loaded *into this worker* at
// startup. Unlike a file-marker read on every poll, this is the running build.
// Windows Git sync writes it after a verified fast-forward and before marker.
try { if(typeof importScripts==='function') importScripts('build-info.js'); } catch {}
const BOOT_BUILD=globalThis.CHATGPT_LAUNCHER_BUILD || null;
const WORKER_LOADED_AT=new Date().toISOString();
const VALID_SHA=/^[a-f0-9]{40}$/;
const VALID_SHA256=/^[a-f0-9]{64}$/;
const ALARM = 'chatgpt-mcp-launcher-poll';
const REVISION_ALARM = 'chatgpt-mcp-launcher-revision';
const SCHEDULED_ALARM = 'chatgpt-mcp-launcher-scheduled';
const LOCAL_QUEUE_LIMIT=64;
const LOCAL_REPORT_LIMIT=255;
const LOCAL_KNOWN_JOB_LIMIT=320;
const LOCAL_RETENTION_MS=3*24*60*60_000;
const GOAL_CLEANUP_KEY='launcherGoalTabCleanup';
const BOOK_CLEANUP_PENDING_KEY='launcherBookTabCleanupPending';
let polling = false;
let reportFlushPromise=null;
let heartbeatPromise=null;
let pendingReportsWrite=Promise.resolve();
let goalTabCleanupRunning=false;
let goalTabCleanupWrite=Promise.resolve();
let bookTabCleanupWrite=Promise.resolve();
const api = {get: keys=>chrome.storage.local.get(keys),set: value=>chrome.storage.local.set(value),
  remove:keys=>chrome.storage.local.remove(keys)};
const TELEMETRY_PREFIX='launcherTelemetryEvent:';
const LOCAL_TASK_QUEUE_KEY='launcherTaskQueue';
const PENDING_REPORTS_KEY='pendingReports';
const TELEMETRY_SEQUENCE_KEY='launcherTelemetrySequence';
const TELEMETRY_ACK_KEY='launcherTelemetryAcknowledged';
const TELEMETRY_DROPPED_KEY='launcherTelemetryDropped';
const TELEMETRY_LIMIT=10000;
const WORKER_ID=globalThis.crypto?.randomUUID?.()||`${Date.now()}-${Math.random().toString(36).slice(2)}`;
const TELEMETRY_FIELDS=new Set(['job_id','action','stage','phase','reason','outcome','duration_ms','elapsed_ms',
  'http_status','error_name','api','poll_id','claimed_job_id','pending_report','storage_failures',
  'commands_enabled','update_state','tab_id','tab_status','window_id','group_id','url_class','change',
  'tab_count','chatgpt_tab_count','loading_tab_count','active_tab_count','chat_home_count',
  'chat_conversation_count','chat_settings_count','other_tab_count','window_count','grouped_tab_count',
  'active_window_tab_count','count','attempt','result_code','browser_busy_ms','poll_duration_ms',
  'worker_age_ms','telemetry_dropped','event_source','category','queue_depth','verified','active','is_window_closing',
  'scheduled_delay_ms','local_queue_depth','report_queue_depth','goal_id','goal_lane_id','removed_count']);
let telemetryWrite=Promise.resolve();
let telemetryStorageFailures=0;
let telemetrySequence=0;
let telemetryAcknowledged=0;
let telemetryDropped=0;
let activePoll=null;
const telemetryReady=api.get([TELEMETRY_SEQUENCE_KEY,TELEMETRY_ACK_KEY,TELEMETRY_DROPPED_KEY]).then(saved=>{
  telemetrySequence=Number(saved[TELEMETRY_SEQUENCE_KEY])||0;
  telemetryAcknowledged=Number(saved[TELEMETRY_ACK_KEY])||0;
  telemetryDropped=Number(saved[TELEMETRY_DROPPED_KEY])||0;
}).catch(()=>{telemetryStorageFailures++;});
const telemetryKey=sequence=>TELEMETRY_PREFIX+String(sequence).padStart(10,'0');
async function readTelemetryBatch(limit=100) {
  await telemetryWrite;
  await telemetryReady;
  const start=Math.max(telemetryAcknowledged+1,telemetrySequence-TELEMETRY_LIMIT+1,1);
  const end=Math.min(telemetrySequence,start+Math.max(1,Math.min(100,limit))-1);
  if(end<start)return {events:[],end_sequence:telemetryAcknowledged};
  const keys=[];
  for(let n=start;n<=end;n++)keys.push(telemetryKey(n));
  const saved=await api.get(keys);
  return {events:keys.map(key=>saved[key]).filter(Boolean),end_sequence:end};
}
async function readTelemetryExport() {
  await telemetryWrite;
  await telemetryReady;
  const all=await api.get(null);
  const keys=Object.keys(all).filter(key=>key.startsWith(TELEMETRY_PREFIX)).sort();
  const events=keys.map(key=>all[key]).filter(event=>event&&typeof event==='object');
  const {config}=await api.get('config');
  return {schema_version:1,exported_at:new Date().toISOString(),device_id:config?.deviceId||'unknown',
    extension_revision:BOOT_BUILD?.revision||null,worker_id:WORKER_ID,retention_limit:TELEMETRY_LIMIT,
    event_count:events.length,dropped_events:telemetryDropped,acknowledged_sequence:telemetryAcknowledged,
    latest_sequence:telemetrySequence,pending_uploads:Math.max(0,telemetrySequence-telemetryAcknowledged),
    first_event_at:events[0]?.at||null,last_event_at:events.at(-1)?.at||null,events};
}
function recordTelemetry(name,fields={}) {
  const event={event_id:globalThis.crypto?.randomUUID?.()||`${Date.now()}-${Math.random().toString(36).slice(2)}`,
    event:name,at:new Date().toISOString(),worker_id:WORKER_ID,worker_loaded_at:WORKER_LOADED_AT,
    revision:BOOT_BUILD?.revision||null};
  for(const [key,value] of Object.entries(fields)) {
    if(!TELEMETRY_FIELDS.has(key))continue;
    if(typeof value==='boolean'||(typeof value==='number'&&Number.isFinite(value)&&Math.abs(value)<=86_400_000))event[key]=value;
    else if(typeof value==='string'&&value.length<=128&&/^[A-Za-z0-9._:-]+$/.test(value))event[key]=value;
  }
  telemetryWrite=telemetryWrite.then(async()=>{
    await telemetryReady;
    const sequence=telemetrySequence+1;
    event.sequence=sequence;
    await api.set({[telemetryKey(sequence)]:event,[TELEMETRY_SEQUENCE_KEY]:sequence});
    telemetrySequence=sequence;
    const expired=sequence-TELEMETRY_LIMIT;
    if(expired>0) {
      await api.remove(telemetryKey(expired));
      telemetryDropped++;
      await api.set({[TELEMETRY_DROPPED_KEY]:telemetryDropped});
    }
  }).catch(()=>{telemetryStorageFailures++;});
  return telemetryWrite;
}
async function traceStage(stage,job,operation) {
  const fields={job_id:job?.id,action:job?.action,stage};
  const started=Date.now();
  const silent=job?.local_housekeeping===true;
  if(!silent)void recordTelemetry('stage_start',fields);
  try {
    const result=await operation();
    if(!silent)void recordTelemetry('stage_end',{...fields,duration_ms:Date.now()-started});
    return result;
  } catch(err) {
    const waiting=String(err?.message||'').match(/waiting for (selected context driver injection|main driver injection|selected context driver result|main driver result|context inspection \(main returned no message roles\)|tab error diagnostics)/i)?.[1];
    const reason=waiting?.toLowerCase().replace(/[^a-z0-9]+/g,'_').replace(/^_+|_+$/g,'');
    if(!silent)void recordTelemetry('stage_error',{...fields,duration_ms:Date.now()-started,error_name:err?.name||'Error',reason});
    throw err;
  }
}
let browserSnapshotInProgress=false;
function tabUrlClass(raw) {
  try {
    const url=new URL(raw);
    if(url.origin!=='https://chatgpt.com')return 'other_origin';
    if(url.pathname==='/')return 'chat_home';
    if(/^\/(?:g\/[^/]+\/)?c\//i.test(url.pathname))return 'chat_conversation';
    if(url.pathname.startsWith('/settings/'))return 'chat_settings';
    return 'chatgpt_other';
  } catch {return 'unknown';}
}
function tabEventFields(tab) {
  return {
    tab_id:Number.isInteger(tab?.id)?tab.id:undefined,
    window_id:Number.isInteger(tab?.windowId)?tab.windowId:undefined,
    group_id:Number.isInteger(tab?.groupId)?tab.groupId:undefined,
    tab_status:['loading','complete'].includes(tab?.status)?tab.status:'unknown',
    url_class:tabUrlClass(tab?.url),
    active:typeof tab?.active==='boolean'?tab.active:undefined,
  };
}
async function captureBrowserSnapshot(reason='poll_alarm') {
  if(browserSnapshotInProgress) {
    await recordTelemetry('browser_snapshot_skipped',{reason:'snapshot_already_running'});
    return;
  }
  if(typeof chrome.tabs?.query!=='function')return;
  browserSnapshotInProgress=true;
  const started=Date.now();
  let timer;
  try {
    const tabs=await Promise.race([chrome.tabs.query({}),new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(new Error('tabs_query_timeout')),4000);
    })]);
    const chat=tabs.filter(tab=>tabUrlClass(tab.url).startsWith('chat'));
    const grouped=tabs.filter(tab=>Number.isInteger(tab.groupId)&&tab.groupId>=0).length;
    const windows=new Set(tabs.filter(tab=>Number.isInteger(tab.windowId)).map(tab=>tab.windowId));
    const activeWindow=tabs.find(tab=>tab.active)?.windowId;
    await recordTelemetry('browser_snapshot',{
      reason,duration_ms:Date.now()-started,tab_count:tabs.length,chatgpt_tab_count:chat.length,
      loading_tab_count:tabs.filter(tab=>tab.status==='loading').length,
      active_tab_count:tabs.filter(tab=>tab.active).length,
      chat_home_count:chat.filter(tab=>tabUrlClass(tab.url)==='chat_home').length,
      chat_conversation_count:chat.filter(tab=>tabUrlClass(tab.url)==='chat_conversation').length,
      chat_settings_count:chat.filter(tab=>tabUrlClass(tab.url)==='chat_settings').length,
      other_tab_count:tabs.length-chat.length,window_count:windows.size,
      grouped_tab_count:grouped,
      active_window_tab_count:Number.isInteger(activeWindow)?tabs.filter(tab=>tab.windowId===activeWindow).length:0,
    });
  } catch(err) {
    await recordTelemetry('browser_snapshot_error',{
      reason,duration_ms:Date.now()-started,error_name:err?.name||'Error',
    });
  } finally {
    clearTimeout(timer);
    browserSnapshotInProgress=false;
  }
}
function installBrowserActivityTelemetry() {
  chrome.tabs?.onCreated?.addListener(tab=>{
    void recordTelemetry('browser_tab_created',tabEventFields(tab));
  });
  chrome.tabs?.onUpdated?.addListener((tabId,changeInfo,tab)=>{
    const changes=['status','url','groupId'].filter(key=>Object.hasOwn(changeInfo,key));
    if(!changes.length)return;
    void recordTelemetry('browser_tab_updated',{...tabEventFields(tab),tab_id:tabId,
      change:changes.join('_'),url_class:tabUrlClass(changeInfo.url||tab?.url)});
  });
  chrome.tabs?.onRemoved?.addListener((tabId,info)=>{
    void recordTelemetry('browser_tab_removed',{tab_id:tabId,
      window_id:info?.windowId,is_window_closing:!!info?.isWindowClosing});
  });
  chrome.tabs?.onActivated?.addListener(info=>{
    void recordTelemetry('browser_tab_activated',{tab_id:info?.tabId,window_id:info?.windowId});
  });
  chrome.tabs?.onAttached?.addListener((tabId,info)=>{
    void recordTelemetry('browser_tab_attached',{tab_id:tabId,window_id:info?.newWindowId});
  });
  chrome.tabs?.onDetached?.addListener((tabId,info)=>{
    void recordTelemetry('browser_tab_detached',{tab_id:tabId,window_id:info?.oldWindowId});
  });
  chrome.windows?.onFocusChanged?.addListener(windowId=>{
    void recordTelemetry('browser_window_focus_changed',{window_id:windowId});
  });
  chrome.windows?.onCreated?.addListener(window=>{
    void recordTelemetry('browser_window_created',{window_id:window?.id});
  });
  chrome.windows?.onRemoved?.addListener(windowId=>{
    void recordTelemetry('browser_window_removed',{window_id:windowId});
  });
  chrome.runtime?.onSuspend?.addListener(()=>{
    void recordTelemetry('worker_suspend',{worker_age_ms:Date.now()-Date.parse(WORKER_LOADED_AT)});
  });
}
installBrowserActivityTelemetry();
void recordTelemetry('worker_boot');
void captureBrowserSnapshot('worker_boot');

function validateBase(value) {
  const u = new URL(value);
  if (u.username || u.password || u.search || u.hash) throw new Error('Relay URL must not contain credentials, query or hash');
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['localhost','127.0.0.1'].includes(u.hostname))) {
    throw new Error('HTTPS is required except for local testing');
  }
  return u.origin + u.pathname.replace(/\/+$/, '');
}
async function readLocalJson(file) {
  try {
    const response=await fetch(chrome.runtime.getURL(file)+'?v='+Date.now(),{cache:'no-store'});
    if(!response.ok) return null;
    return await response.json();
  } catch {return null;}
}
async function fileSha256(file) {
  const response=await fetch(chrome.runtime.getURL(file)+'?v='+Date.now(),{cache:'no-store'});
  if(!response.ok) return null;
  const bytes=await response.arrayBuffer();
  const digest=await crypto.subtle.digest('SHA-256',bytes);
  return Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
}
async function runningVersion() {
  const marker=await readLocalJson('dev-revision.json');
  const updater=await readLocalJson('updater-status.json');
  const active=VALID_SHA.test(BOOT_BUILD?.revision||'') ? BOOT_BUILD.revision : null;
  const installed=VALID_SHA.test(marker?.revision||'') ? marker.revision : null;
  let integrity='unknown';
  const file=BOOT_BUILD?.driver_file;
  if(active && /^page-driver-[a-f0-9]{40}\.js$/.test(file||'') &&
      VALID_SHA256.test(BOOT_BUILD?.driver_sha256||'') &&
      VALID_SHA256.test(BOOT_BUILD?.background_sha256||'')) {
    try {
      const [background,driver]=await Promise.all([
        fileSha256('background.js'),fileSha256(file),
      ]);
      integrity=(background===BOOT_BUILD.background_sha256 &&
        driver===BOOT_BUILD.driver_sha256) ? 'ok' : 'mismatch';
    } catch {integrity='mismatch';}
  }
  return {
    active_revision:active,installed_revision:installed,
    manifest_version:chrome.runtime.getManifest?.().version || 'unknown',
    runtime_integrity:integrity,
    runtime_loaded_at:WORKER_LOADED_AT,
    update_state:active && installed && active===installed && integrity==='ok' ?
      'current' : !active ? 'unverified' : 'pending_or_mismatch',
    updater:{
      state:['current','updated','error','checking'].includes(updater?.state) ? updater.state : 'unknown',
      checked_at:typeof updater?.checked_at==='string' ? updater.checked_at : null,
      error_code:typeof updater?.error_code==='string' ? updater.error_code : null,
      check_id:typeof updater?.check_id==='string' && /^[a-f0-9]{32}$/i.test(updater.check_id) ? updater.check_id : null,
      started_at:typeof updater?.started_at==='string' ? updater.started_at : null,
      trigger:['manual','install','scheduled'].includes(updater?.trigger) ? updater.trigger : 'unknown',
    },
  };
}
// The local Windows sync helper writes this marker only after git fast-forward succeeds.
// Chrome re-reads the unpacked extension's local resource and reloads itself.
// No executable code is downloaded or evaluated at runtime.
async function checkDevReload({fromPoll=false}={}) {
  try {
    const data=await readLocalJson('dev-revision.json');
    if(!data) return {notInstalled:true};
    if(!VALID_SHA.test(data.revision||'')) return {invalidMarker:true};
    const {appliedDevRevision,pendingReport,lastReloadAttempt}=await api.get(
      ['appliedDevRevision','pendingReport','lastReloadAttempt']);
    // BOOT_BUILD is captured when the worker actually loads, not from disk.
    const active=BOOT_BUILD ? BOOT_BUILD.revision : appliedDevRevision;
    const legacyMarker=!BOOT_BUILD && data.schema_version!==2;
    if(data.revision===active && (BOOT_BUILD||legacyMarker)) {
      if(BOOT_BUILD && lastReloadAttempt) await api.set({lastReloadAttempt:null,appliedDevRevision:active});
      return {current:true,active_revision:active};
    }
    if(pendingReport || (polling && !fromPoll)) return {pending:true};
    // Avoid infinite reload loops if Chrome cannot load the new code.
    if(lastReloadAttempt?.revision===data.revision &&
      Date.now()-Date.parse(lastReloadAttempt.at||'')<300000) {
      return {reload_stalled:true,target_revision:data.revision};
    }
    const attempt={revision:data.revision,at:new Date().toISOString()};
    await api.set({lastReloadAttempt:attempt,...(!BOOT_BUILD?{appliedDevRevision:data.revision}:{})});
    chrome.runtime.reload();
    return {reloading:true,target_revision:data.revision};
  } catch (err) {return {error:String(err?.message || err).slice(0,160)};}
}
async function armDevReload() {
  await chrome.alarms.create(REVISION_ALARM,{periodInMinutes:0.5});
}
async function setAlarm() {
  const { config } = await api.get('config');
  // Version heartbeat continues even with command acceptance switched off.
  if (!config?.token || !config?.url) return chrome.alarms.clear(ALARM);
  // MV3 service workers are ephemeral. Alarms reawaken them when Chrome is open.
  await chrome.alarms.create(ALARM, {periodInMinutes:0.5});
}
async function relayFetch(config,method,path,body,traceHeaders={}) {
  const controller = new AbortController();
  const started=Date.now();
  const stage=path.startsWith('/device/poll')?'device_poll':
    path==='/device/report'?'device_report':'relay_other';
  void recordTelemetry('http_request_start',{stage,action:method,api:'fetch'});
  const timeout=setTimeout(()=>controller.abort(),12000);
  try {
    const revision=VALID_SHA.test(BOOT_BUILD?.revision||'') ? BOOT_BUILD.revision : 'unknown';
    const response=await fetch(validateBase(config.url)+path,{
      method,cache:'no-store',signal:controller.signal,
      headers:{'Authorization':`Bearer ${config.token}`,'X-Launcher-Device-Id':config.deviceId,
        'X-Launcher-Revision':revision,
        ...(body ? {'Content-Type':'application/json'}:{}),...traceHeaders},
      ...(body ? {body:JSON.stringify(body)} : {}),
    });
    const data=await response.json();
    void recordTelemetry('http_request_end',{stage,action:method,api:'fetch',http_status:response.status,
      duration_ms:Date.now()-started,outcome:response.ok?'ok':'http_error'});
    if(!response.ok) throw new Error(`Relay HTTP ${response.status}: ${data.error||'unknown'}`);
    return data;
  } catch(err) {
    void recordTelemetry('http_request_error',{stage,action:method,api:'fetch',
      duration_ms:Date.now()-started,error_name:err?.name||'Error'});
    throw err;
  } finally {clearTimeout(timeout);}
}
async function awaitTab(tabId) {
  // ChatGPT can stay "loading" for minutes while its analytics requests hang.
  // After 30 seconds on a committed chatgpt.com page, go on: the page driver
  // waits for the composer itself. Fail only if the page never arrived.
  const started=Date.now();
  await recordTelemetry('tab_load_wait_start',{stage:'tab_load',tab_id:tabId});
  try {
    for(let i=0;i<450;i++) {
      const tab=await chrome.tabs.get(tabId);
      if(tab.status==='complete' && /^https:\/\/chatgpt\.com\//.test(tab.url||'')) {
        await recordTelemetry('tab_load_wait_end',{stage:'tab_load',tab_id:tabId,duration_ms:Date.now()-started,tab_status:tab.status});
        return;
      }
      if(i>=150 && /^https:\/\/chatgpt\.com\//.test(tab.url||'')) {
        await recordTelemetry('tab_load_wait_end',{stage:'tab_load',tab_id:tabId,duration_ms:Date.now()-started,tab_status:tab.status});
        return;
      }
      await new Promise(r=>setTimeout(r,200));
    }
    await recordTelemetry('tab_load_wait_timeout',{stage:'tab_load',tab_id:tabId,duration_ms:Date.now()-started,reason:'page_not_ready_90s'});
    throw new Error('ChatGPT page did not open within 90 seconds');
  } catch(err) {
    await recordTelemetry('tab_load_wait_error',{stage:'tab_load',tab_id:tabId,duration_ms:Date.now()-started,error_name:err?.name||'Error'});
    throw err;
  }
}
async function waitAfterOpening() {
  // Give the newly opened or focused chat a short, varied settling interval
  // before the page driver starts interacting with it.
  const ms=1500+Math.floor(Math.random()*2001);
  await new Promise(resolve=>setTimeout(resolve,ms));
}
function validChatUrl(url) {
  try {const u=new URL(url);return u.origin==='https://chatgpt.com' && /^\/(?:g\/[^/]+\/)?c\/[a-z0-9-]+\/?$/i.test(u.pathname) && !u.search && !u.hash;}
  catch {return false;}
}
function preparePrompt(job) {
  if(typeof job.prompt !== 'string' || !job.prompt.trim() || job.prompt.length>30000) throw new Error('Invalid job prompt');
  let prompt=job.prompt;
  if(job.slack_thread_url) {
    const u=new URL(job.slack_thread_url);
    if(u.protocol!=='https:' || !/^[a-z0-9-]+\.slack\.com$/i.test(u.hostname) || !u.pathname.startsWith('/archives/')) {
      throw new Error('Invalid Slack thread URL');
    }
    prompt += '\n\nПо завершении задачи опубликуй результат в треде Slack: '+job.slack_thread_url+
      '. Используй доступный инструмент Slack. Если он недоступен, напиши об этом в чате; не утверждай, что сообщение отправлено без подтверждения.';
  }
  return prompt;
}
function sameConversationUrl(a,b) {
  if(!validChatUrl(b)) return false;
  try {
    const actual=new URL(a), expected=new URL(b);
    return actual.origin===expected.origin &&
      actual.pathname.replace(/\/+$/,'')===expected.pathname.replace(/\/+$/,'');
  } catch {return false;}
}
function isNewChatTab(url) {
  try {const u=new URL(url);return u.origin==='https://chatgpt.com' && u.pathname==='/' && !u.search && !u.hash;}
  catch {return false;}
}
const GOAL_TAB_GROUP_COLORS=['blue','red','purple','cyan','orange','pink','yellow'];
function goalTabGroupTitle(goalId) {
  return String(goalId).split(/[-_]+/).filter(Boolean)
    .map(part=>part.length<=3?part.toUpperCase():part[0].toUpperCase()+part.slice(1))
    .join(' ').slice(0,80)||'Цель';
}
function tabGroupSpec(job) {
  if(job?.book_task_id)return {title:'Импорт книг',color:'green'};
  if(typeof job?.goal_id==='string'&&job.goal_id&&
    typeof job?.goal_lane_id==='string'&&job.goal_lane_id) {
    let hash=0;
    for(const char of job.goal_id)hash=(Math.imul(hash,31)+char.charCodeAt(0))>>>0;
    return {title:goalTabGroupTitle(job.goal_id),
      color:GOAL_TAB_GROUP_COLORS[hash%GOAL_TAB_GROUP_COLORS.length]};
  }
  return null;
}
async function groupChatTab(job,tab) {
  const spec=tabGroupSpec(job);
  if(!spec||!Number.isInteger(tab?.id)||!Number.isInteger(tab?.windowId)||
    typeof chrome.tabs.group!=='function'||
    typeof chrome.tabGroups?.query!=='function'||
    typeof chrome.tabGroups?.update!=='function')return tab;
  try {
    // Group IDs are scoped to a Chrome session/window; resolve by title in the
    // tab's own window so restored sessions never depend on persisted group IDs.
    const groups=await traceStage('chrome_tab_group_query',job,()=>chrome.tabGroups.query({windowId:tab.windowId}));
    const existing=groups.find(group=>group.title===spec.title);
    let groupId=Number.isInteger(existing?.id)?existing.id:null;
    if(groupId===null)groupId=await traceStage('chrome_tabs_group',job,()=>chrome.tabs.group({tabIds:[tab.id]}));
    else if(tab.groupId!==groupId)await traceStage('chrome_tabs_group',job,()=>chrome.tabs.group({tabIds:[tab.id],groupId}));
    await traceStage('chrome_tab_group_update',job,()=>chrome.tabGroups.update(groupId,{title:spec.title,color:spec.color}));
    return {...tab,groupId};
  } catch {
    // Tab grouping is an organizational enhancement, never a delivery gate.
    return tab;
  }
}
function enqueueBookTabCleanup() {
  const write=bookTabCleanupWrite.then(async()=>{
    const saved=await api.get(BOOK_CLEANUP_PENDING_KEY);
    const pending=Number(saved[BOOK_CLEANUP_PENDING_KEY])||0;
    if(!pending)await api.set({[BOOK_CLEANUP_PENDING_KEY]:1});
  }).catch(error=>{
    void recordTelemetry('book_tab_cleanup_enqueue_error',{error_name:error?.name||'Error'});
  });
  bookTabCleanupWrite=write;
}
async function openChatTab(job,{fresh=false}={}) {
  // Reuse only a matching conversation, or a New chat tab whose composer is
  // positively confirmed empty. Never navigate an unrelated ChatGPT tab.
  if(!fresh) {
    const candidates=await traceStage('chrome_tabs_query',job,()=>chrome.tabs.query({url:'https://chatgpt.com/*'}));
    let match=null;
    if(job.action==='start') {
      const homes=candidates.filter(t=>Number.isInteger(t.id) && isNewChatTab(t.url) && t.status==='complete');
      // Probe at most the newest home tab. After a network outage, old
      // "New chat" tabs can be slow or unreadable; serial full-length probes
      // can monopolize this profile's only poller for several minutes. One
      // bounded read-only check is enough: if the newest home tab is not
      // positively empty and idle, preserve it and open a separate fresh tab.
      const candidate=homes.at(-1);
      if(candidate) {
        try {
          const probe=(await runDriver(driverScript(),candidate,{id:job.id,action:'probe'},{timeoutMs:5000}))?.result;
          if(probe && typeof probe.draft==='boolean' && typeof probe.answering==='boolean' &&
              !probe.draft && !probe.answering) match=candidate;
        } catch { /* A slow/unreadable home tab stays untouched; start in a fresh tab. */ }
      }
      // If no home is positively empty and idle, fall through to a fresh tab.
    } else {
      match=candidates.find(t=>Number.isInteger(t.id) && sameConversationUrl(t.url,job.chat_url));
    }
    if(match) {
      const grouped=await groupChatTab(job,match);
      if(job.book_task_id)enqueueBookTabCleanup();
      await traceStage('chrome_tabs_update',job,()=>chrome.tabs.update(match.id,{active:true}));
      if(Number.isInteger(match.windowId)) await traceStage('chrome_windows_focus',job,()=>chrome.windows.update(match.windowId,{focused:true}));
      return {...grouped,reused:true};
    }
  }
  const tab=await traceStage('chrome_tabs_create',job,()=>chrome.tabs.create({url:job.action==='start'?'https://chatgpt.com/':job.chat_url,active:true}));
  await groupChatTab(job,tab);
  if(job.book_task_id)enqueueBookTabCleanup();
  // An active tab can still belong to an unfocused Chrome window.
  if(Number.isInteger(tab.windowId)) await traceStage('chrome_windows_focus',job,()=>chrome.windows.update(tab.windowId,{focused:true}));
  return tab;
}
function driverScript() {
  return BOOT_BUILD?.driver_file && /^page-driver-[a-f0-9]{40}\.js$/.test(BOOT_BUILD.driver_file) ? BOOT_BUILD.driver_file : 'page-driver.js';
}
// Serialized by Chrome in the existing isolated world. No text or URLs leave a context.
function conversationContext(expected) {
  const u=new URL(window.location.href);
  if(u.origin!=='https://chatgpt.com')return {kind:'other-origin'};
  const kind=u.origin+u.pathname.replace(/\/+$/,'')===expected?'exact':'other-chatgpt';
  let shown=true;
  try {
    for(let w=window;w!==w.top;w=w.parent) {
      const el=w.frameElement;
      const rect=el?.getBoundingClientRect(),style=el&&w.parent.getComputedStyle(el);
      if(!el?.isConnected||!rect?.width||!rect?.height||style.visibility==='hidden'||style.display==='none') {
        shown=false;break;
      }
    }
  } catch {shown=false;}
  const selector='[data-message-author-role]',roots=[document];
  for(const root of roots)for(const el of root.querySelectorAll('*'))if(el.shadowRoot)roots.push(el.shadowRoot);
  return {kind,shown,ready:document.readyState,roles:document.querySelectorAll(selector).length,
    shadows:roots.length-1,shadowRoles:roots.slice(1).reduce((n,r)=>n+r.querySelectorAll(selector).length,0)};
}
async function runDriver(script,tab,payload,{timeoutMs}={}) {
  const sending=['start','continue'].includes(payload.action);
  // Reuse the relay's 15-minute claim lifetime; a late script cannot send expired work.
  if(sending)payload={...payload,claimed_at:payload.claimed_at||new Date().toISOString()};
  let waiting;
  const invokeAt=async(target,expected=null)=>{
    waiting=expected?'selected context driver injection':'main driver injection';
    await chrome.scripting.executeScript({target,files:[script]});
    waiting=expected?'selected context driver result':'main driver result';
    const [result]=await chrome.scripting.executeScript({target,
      func:async (payload,expected)=>{
        const matches=()=>{
          try {
            return [window,window.top].every(w=>{
              const u=new URL(w.location.href);
              return u.origin+u.pathname.replace(/\/+$/,'')===expected;
            });
          } catch {return false;}
        };
        if(expected&&!matches())return null;
        const result=await (payload.action==='probe' ? globalThis.chatGPTLauncherProbe(payload) :
          payload.action==='read' ? globalThis.chatGPTLauncherRead(payload) :
          payload.action==='reconcile' ? globalThis.chatGPTLauncherReconcile(payload) :
          payload.action==='book_stop' ? globalThis.chatGPTLauncherStopBook(payload) :
          globalThis.chatGPTLauncherRun(payload));
        return !expected||matches()?result:null;
      },args:expected?[payload,expected]:[payload]});
    return result;
  };
  const invoke=async()=>{
    try {
      const target={tabId:tab.id},top=await invokeAt(target),observed=top?.result;
      if(!['read','reconcile'].includes(payload.action)||observed?.status!=='read'||
        observed.page_state?.user_messages!==0||observed.page_state?.assistant_messages!==0||
        !sameConversationUrl(observed.chat_url,payload.chat_url||tab.url))return top;
      // The known-active incident had a composer but no message roles in the main document.
      // Chrome enforces existing host permissions; never request additional access.
      let detail='context inspection unavailable';
      try {
        waiting='context inspection (main returned no message roles)';
        const frames=await chrome.scripting.executeScript({target:{...target,allFrames:true},
          func:conversationContext,args:[observed.chat_url]});
        const contexts=frames.filter(f=>f.result);
        detail='contexts='+contexts.length+' [frame:kind/ready/visible/roles/shadows/shadow_roles] '+
          contexts.slice(0,4).map(({frameId,result:r})=>
            [frameId,r.kind,r.ready||'-',r.shown??'-',r.roles??'-',r.shadows??'-',r.shadowRoles??'-'].join('/')).join(', ');
        // Do not infer completion from counts, or mix messages from different documents.
        const candidates=contexts.filter(f=>f.result.kind==='exact'&&f.result.shown&&f.result.roles>0);
        if(contexts.some(f=>f.frameId===0&&f.result.kind==='exact')&&candidates.length===1&&candidates[0].documentId) {
          const selected=await invokeAt({...target,documentIds:[candidates[0].documentId]},observed.chat_url);
          const r=selected?.result;
          if(r?.status==='read'&&r.chat_url===observed.chat_url) {
            if(observed.page_state.answering) {
              r.page_state.answering=true;
              if(payload.action==='read')r.reply_generating=true;
              else if(r.execution_evidence==='page_completed') {
                r.execution_evidence='unknown';
                r.message='Job marker observed; main frame still generating';
              }
            }
            r.message+='; selected frame '+candidates[0].frameId+'; '+detail;
            return selected;
          }
        }
      } catch {detail+='; no additional readable context';}
      observed.message+='; '+detail;
      return top;
    } catch(error) {
      let context='tab unavailable';
      try {
        waiting='tab error diagnostics';
        const current=await chrome.tabs.get(tab.id),url=new URL(current.url);
        const origin=url.origin==='https://chatgpt.com'?'chatgpt':'external';
        context=`tab origin=${origin}, status=${['loading','complete'].includes(current.status)?current.status:'unknown'}`;
      } catch { /* Preserve the original error if the tab disappeared. */ }
      throw new Error(`${error.message}; ${context}`);
    }
  };
  if(!sending&&!['read','reconcile','probe','book_stop'].includes(payload.action))
    return traceStage('chrome_scripting',payload,invoke);
  // Composer (90s) + history (60s) + settling (1s), with Chrome API headroom.
  const deadlineMs=Number.isFinite(timeoutMs)?Math.max(1000,Math.floor(timeoutMs)):(sending?900000:180000);
  let timer;
  try {
    return await traceStage('chrome_scripting',payload,()=>Promise.race([invoke(),new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(new Error(sending ?
        'Browser send timed out; delivery remains unconfirmed; do not resend' : payload.action==='book_stop' ?
        'Book Stop observation timed out; outcome unconfirmed' :
        `Read-only browser inspection timed out; no prompt submitted; waiting for ${waiting}`)),deadlineMs);
    })]));
  } finally {clearTimeout(timer);}
}
async function closeChat(job,script) {
  // Optional housekeeping: never close a tab holding someone's unsent draft
  // or a reply that ChatGPT is still writing.
  const tabs=(await traceStage('chrome_tabs_query',job,()=>chrome.tabs.query({url:'https://chatgpt.com/*'})))
    .filter(t=>Number.isInteger(t.id) && sameConversationUrl(t.url,job.chat_url));
  if(!tabs.length) return {status:'closed',chat_url:job.chat_url,message:'No open tab for this conversation'};
  let closed=0; const kept=[];
  for(const tab of tabs) {
    let probe=null;
    try {probe=(await runDriver(script,tab,{id:job.id,action:'probe'},{timeoutMs:5000}))?.result;}
    catch(err) {
      kept.push('inspection failed: '+String(err?.message||err).slice(0,350));
      break; // Optional cleanup must release this profile when an exact-tab probe stalls.
    }
    if(!probe) kept.push('page not ready');
    else if(probe.draft) kept.push('unsent draft');
    else if(probe.answering) kept.push('ChatGPT still answering');
    else {await traceStage('chrome_tabs_remove',job,()=>chrome.tabs.remove(tab.id));closed++;}
  }
  if(!closed) return {status:'blocked',chat_url:job.chat_url,message:'Tab left open: '+kept.join(', ')+'; try again later'};
  return {status:kept.length?'blocked':'closed',chat_url:job.chat_url,
    message:`Closed ${closed} tab(s)`+(kept.length?`; left open: ${kept.join(', ')}`:'')};
}
function validPluginUrl(url) {
  try {const u=new URL(url);return u.origin==='https://chatgpt.com' && /^\/settings\/plugins-settings\/plugin_[a-z0-9_]+$/i.test(u.pathname) && !u.search && !u.hash;}
  catch {return false;}
}
// Runs inside the plugin settings page: press "Refresh tools" once and wait
// until ChatGPT re-enables the button (about 10 s on average).
async function pressRefreshTools() {
  const sleep=ms=>new Promise(r=>setTimeout(r,ms));
  const label=/^(обновить инструменты|refresh tools|update tools)$/i;
  const find=()=>[...document.querySelectorAll('button')].find(b=>label.test((b.textContent||'').trim()));
  let button=null;
  for(let i=0;i<60&&!button;i++){button=find();if(!button)await sleep(500);}
  if(!button) {
    const labels=[...document.querySelectorAll('button')].filter(b=>b.getClientRects().length)
      .slice(0,12).map(b=>(b.textContent||b.getAttribute('aria-label')||'').trim().slice(0,60));
    return {status:'blocked',message:'Refresh tools button not found; nothing was pressed. Path: '+
      location.pathname+'; visible button labels: '+JSON.stringify(labels)};
  }
  button.click();
  await sleep(10000);
  let ready=false;
  for(let i=0;i<40&&!ready;i++){
    const b=find();
    ready=!!b&&!b.disabled&&b.getAttribute('aria-busy')!=='true';
    if(!ready) await sleep(500);
  }
  const notes=[...document.querySelectorAll('[role="alert"],[role="status"]')]
    .map(n=>(n.textContent||'').trim()).filter(Boolean).join(' | ').slice(0,300);
  // A button still busy after 30 s is not proof of success: say so, keep the tab.
  return ready ? {status:'refreshed',message:'Refresh tools pressed and finished'+(notes?': '+notes:'')} :
    {status:'needs_review',message:'Refresh tools pressed, but the button did not become ready within 30 s; check the plugin page'+(notes?': '+notes:'')};
}
async function refreshPluginTools(job) {
  if(!validPluginUrl(job.chat_url))throw Error('Invalid ChatGPT plugin settings URL');
  const tab=await traceStage('chrome_tabs_create',job,()=>chrome.tabs.create({url:job.chat_url,active:true}));
  if(Number.isInteger(tab.windowId)) await traceStage('chrome_windows_focus',job,()=>chrome.windows.update(tab.windowId,{focused:true}));
  await awaitTab(tab.id);
  const [result]=await traceStage('chrome_scripting_refresh_tools',job,()=>chrome.scripting.executeScript({target:{tabId:tab.id},func:pressRefreshTools,args:[{action:'refresh_tools'}]}));
  const out=result?.result&&typeof result.result.status==='string'?result.result:
    {status:'needs_review',message:'No result from the plugin page; check whether tools were refreshed'};
  if(out.status==='refreshed') await traceStage('chrome_tabs_remove',job,()=>chrome.tabs.remove(tab.id));
  return {status:out.status,chat_url:null,message:out.message||''};
}
function enqueueGoalTabCleanup(goalId) {
  if(typeof goalId!=='string'||!goalId.trim())return;
  const normalized=goalId.trim();
  const write=goalTabCleanupWrite.then(async()=>{
    const saved=await api.get(GOAL_CLEANUP_KEY);
    const pending=Array.isArray(saved[GOAL_CLEANUP_KEY])?
      saved[GOAL_CLEANUP_KEY].filter(id=>typeof id==='string'&&id.trim()):[];
    // Keep repeated requests as separate markers. A new window for the same
    // goal may arrive while a cleanup pass is processing the earlier marker.
    pending.push(normalized);
    await api.set({[GOAL_CLEANUP_KEY]:pending.slice(-64)});
  }).catch(error=>{
    void recordTelemetry('goal_tab_cleanup_enqueue_error',{
      goal_id:normalized,error_name:error?.name||'Error',
    });
  });
  goalTabCleanupWrite=write;
}
async function execute(job) {
  if(job.action==='refresh_tools') return refreshPluginTools(job);
  if(!['start','continue','open','read','reconcile','book_stop'].includes(job.action))throw Error('Unsupported browser action');
  const prompt=['open','read','reconcile','book_stop'].includes(job.action)?null:preparePrompt(job);
  if(job.action!=='start' && !(job.action==='reconcile'&&!job.chat_url) &&
    !validChatUrl(job.chat_url))throw Error('Invalid ChatGPT conversation URL');
  if(job.action==='book_stop') {
    const tabs=(await traceStage('chrome_tabs_query',job,()=>chrome.tabs.query({url:'https://chatgpt.com/*'})))
      .filter(t=>Number.isInteger(t.id)&&sameConversationUrl(t.url,job.chat_url));
    if(tabs.length>1)return {status:'blocked',chat_url:job.chat_url,message:'Exact book tab is ambiguous'};
    const tab=tabs[0]?await groupChatTab(job,tabs[0]):await openChatTab(job);
    await awaitTab(tab.id);
    const observed=(await runDriver(driverScript(),tab,job))?.result;
    if(!observed||!['stopped','read','blocked','needs_review'].includes(observed.status))
      return {status:'needs_review',chat_url:job.chat_url,message:'Book Stop result not confirmed'};
    return {status:observed.status,chat_url:observed.chat_url||null,message:observed.message||'',
      execution_evidence:observed.execution_evidence==='page_completed'?'page_completed':'unknown'};
  }
  let exactReconcileTab=null;
  if(job.action==='reconcile'&&job.chat_url) {
    // A book observer may inspect an existing tab, but must never open or focus a retired one.
    const matches=(await traceStage('chrome_tabs_query',job,()=>chrome.tabs.query({url:'https://chatgpt.com/c/*'})))
      .filter(t=>Number.isInteger(t.id)&&validChatUrl(t.url)&&sameConversationUrl(t.url,job.chat_url));
    if(matches.length!==1)return {status:'read',chat_url:null,
      delivery_evidence:'unknown',evidence_kind:'unconfirmed',execution_evidence:'unknown',
      message:'Exact conversation is not uniquely available; no tab was opened or focused'};
    exactReconcileTab=matches[0];
  }
  if(job.action==='reconcile'&&!job.chat_url) {
    // Scan existing conversations only; the page driver returns marker evidence, never text.
    const tabs=(await traceStage('chrome_tabs_query',job,()=>chrome.tabs.query({url:'https://chatgpt.com/c/*'})))
      .filter(t=>Number.isInteger(t.id)&&validChatUrl(t.url));
    const maxTabs=12;
    const scanTruncated=tabs.length>maxTabs;
    const scanTabs=tabs.slice()
      .sort((a,b)=>(Number(b.lastAccessed)||0)-(Number(a.lastAccessed)||0))
      .slice(0,maxTabs);
    const matches=new Map();
    const script=driverScript();
    let scanIncomplete=false;
    for(const tab of scanTabs) {
      try {
        const found=(await runDriver(script,tab,job,{timeoutMs:5000}))?.result;
        if(!found||found.status!=='read') {
          scanIncomplete=true;
          break;
        }
        if(found.delivery_evidence!=='sent')continue;
        if(!['user_message_marker','conversation_marker'].includes(found.evidence_kind)||
          !sameConversationUrl(found.chat_url,tab.url))continue;
        matches.set(new URL(found.chat_url).pathname.replace(/\/+$/,''),found);
      } catch {
        // Stop on the first unreadable/slow tab. Continuing a serial walk can
        // monopolize the profile's only poller; incomplete evidence stays unknown.
        scanIncomplete=true;
        break;
      }
    }
    if(scanIncomplete||scanTruncated||matches.size!==1)return {status:'read',chat_url:null,
      delivery_evidence:'unknown',evidence_kind:'unconfirmed',execution_evidence:'unknown',
      message:scanTruncated
        ? 'Only the 12 most recent open ChatGPT conversations were inspected; scan truncated, delivery remains unknown'
        : scanIncomplete
          ? 'A conversation was unreadable or timed out; scan incomplete, delivery remains unknown'
          : 'No unique verified marker was found in already-open ChatGPT conversations'};
    const found=[...matches.values()][0];
    return {status:'read',chat_url:found.chat_url,delivery_evidence:'sent',
      evidence_kind:found.evidence_kind,
      execution_evidence:found.execution_evidence==='page_completed'?'page_completed':'unknown'};
  }
  let tab=exactReconcileTab||await openChatTab(job);
  if(tab?.blocked) return {status:'blocked',message:tab.message};
  await awaitTab(tab.id);
  if(job.action==='open')return {status:'opened',chat_url:job.chat_url,
    message:'ChatGPT tab opened or reused; no prompt submitted or model response read'};
  const script=driverScript();
  let result;
  if(job.action==='start'||job.action==='continue') await waitAfterOpening();
  try { result=await runDriver(script,tab,{...job,prompt}); }
  catch(err) {
    // A single Send click can navigate/unmount Chrome's execution frame before
    // executeScript returns. Re-inject READ-ONLY into the live frame: an exact
    // job marker proves delivery; an unreadable or absent marker stays unknown.
    if(!['start','continue'].includes(job.action) || !/frame.*removed|frame.*navigat/i.test(String(err.message||err))) throw err;
    try {
      await awaitTab(tab.id);
      const probe=await runDriver(script,tab,{id:job.id,action:'reconcile',verify_job_id:job.id});
      const observed=probe?.result;
      if(observed?.delivery_evidence==='sent' &&
          (job.action==='start'?validChatUrl(observed.chat_url):sameConversationUrl(observed.chat_url,job.chat_url))) {
        if(job.action==='start'&&job.goal_id)enqueueGoalTabCleanup(job.goal_id);
        return {status:'sent',chat_url:observed.chat_url,
          message:'Delivery recovered after frame navigation from a visible per-job marker; no retry'};
      }
    } catch {} // Recovery itself is advisory: NEVER send or assume not sent.
    throw err;
  }
  if(job.action==='start' && tab.reused && result?.result?.reason==='draft') {
    // A reused "New chat" tab holds someone's unsent draft; nothing was typed
    // there, so start once more in a fresh tab instead of blocking.
    const fresh=await openChatTab(job,{fresh:true});
    tab=fresh;
    await awaitTab(fresh.id);
    await waitAfterOpening();
    result=await runDriver(script,fresh,{...job,prompt});
  }
  if(!result?.result||typeof result.result.status!=='string')throw Error('Missing browser action result');
  const out={status:result.result.status,chat_url:result.result.chat_url||null,
    ...(result.result.page_state&&typeof result.result.page_state==='object'?{page_state:result.result.page_state}:{}),
    ...(result.result.dom_probe&&typeof result.result.dom_probe==='object'?{dom_probe:result.result.dom_probe}:{}),
    message:result.result.message||''};
  if(job.action==='reconcile') {
    out.delivery_evidence=result.result.delivery_evidence==='sent'?'sent':'unknown';
    out.evidence_kind=['user_message_marker','conversation_marker'].includes(result.result.evidence_kind)?
      result.result.evidence_kind:'unconfirmed';
    out.execution_evidence=result.result.execution_evidence==='page_completed'?'page_completed':'unknown';
  }
  if(job.action==='read') {
    out.reply_text=typeof result.result.reply_text==='string' ? result.result.reply_text.slice(0,20000) : null;
    out.reply_generating=result.result.reply_generating===true;
    out.last_user_text=typeof result.result.last_user_text==='string' ? result.result.last_user_text.slice(0,2000) : null;
  }
  // Enqueue a tiny local marker only. Tab inspection and removal happen later,
  // detached from this job, after the current Relay/local queue pass has drained.
  if(job.action==='start'&&out.status==='sent'&&validChatUrl(out.chat_url)&&job.goal_id)
    enqueueGoalTabCleanup(job.goal_id);
  return out;
}
async function updatePendingReports(mutator,extra={}) {
  const operation=pendingReportsWrite.then(async()=>{
    const saved=await api.get(PENDING_REPORTS_KEY);
    const now=Date.now();
    const reports=(Array.isArray(saved[PENDING_REPORTS_KEY])?saved[PENDING_REPORTS_KEY]:[])
      .filter(item=>{
        const queuedAt=Date.parse(item.queued_at||item.at||'');
        return !Number.isFinite(queuedAt)||now-queuedAt<=LOCAL_RETENTION_MS;
      });
    const updated=mutator(reports)||reports;
    await api.set({[PENDING_REPORTS_KEY]:updated.slice(-LOCAL_REPORT_LIMIT),...extra});
    return updated;
  });
  // Serialize only the short local read/modify/write. Never hold this lock
  // across network delivery, so execution and report transport remain decoupled.
  pendingReportsWrite=operation.catch(()=>{});
  return operation;
}
async function flushPending(config) {
  if(reportFlushPromise)return reportFlushPromise;
  reportFlushPromise=(async()=>{
    for(;;) {
      await pendingReportsWrite;
      const saved=await api.get(PENDING_REPORTS_KEY);
      const reports=Array.isArray(saved[PENDING_REPORTS_KEY])?saved[PENDING_REPORTS_KEY]:[];
      if(!reports.length)return;
      const report=reports[0];
      const {job_id,status,chat_url,message,reply_text,reply_generating,last_user_text,page_state,
        dom_probe,delivery_evidence,evidence_kind,execution_evidence}=report;
      let rejected=null;
      try {
        await relayFetch(config,'POST','/device/report',{job_id,status,chat_url,message,reply_text,
          reply_generating,last_user_text,page_state,dom_probe,delivery_evidence,evidence_kind,execution_evidence});
      } catch(err) {
        if(!/^Relay HTTP 400:/.test(err.message))throw err;
        rejected=String(err.message).slice(0,200);
      }
      await updatePendingReports(current=>{
        const index=current.findIndex(item=>item.job_id===report.job_id&&item.status===report.status);
        if(index>=0)current.splice(index,1);
        return current;
      },{lastResult:{job_id,status,chat_url,message,
        ...(rejected?{rejected}:{}),at:new Date().toISOString()}});
    }
  })();
  try {return await reportFlushPromise;}
  finally {reportFlushPromise=null;}
}
function flushPendingAsync(config) {
  if(!config?.token||!config?.url)return;
  void flushPending(config).catch(err=>{
    void recordTelemetry('report_delivery_error',{error_name:err?.name||'Error'});
  });
}
async function sendHeartbeat(config) {
  const version=await runningVersion();
  const batch=await readTelemetryBatch(100);
  const status={
    type:'heartbeat',schema_version:1,
    commands_enabled:!!config.enabled,
    active_revision:version.active_revision || 'unknown',
    installed_revision:version.installed_revision || 'unknown',
    manifest_version:version.manifest_version,
    runtime_integrity:version.runtime_integrity,
    runtime_loaded_at:version.runtime_loaded_at,
    updater:version.updater,
    ...(batch.events.length?{telemetry_events:batch.events}:{}),
  };
  const response=await relayFetch(config,'POST','/device/report',status);
  if(!response.ok) throw new Error('Heartbeat was not acknowledged');
  if(batch.events.length&&response.telemetry_accepted===batch.events.length) {
    telemetryAcknowledged=batch.end_sequence;
    await api.set({[TELEMETRY_ACK_KEY]:telemetryAcknowledged});
  }
  const previousSlots=await api.get('serverBookSlots');
  await api.set({lastHeartbeatAt:new Date().toISOString(),
    lastReportedRevision:response.reported_revision||null,
    serverDeviceName:response.device_name||config.deviceId,
    serverBookSlots:Number.isInteger(response.book_slots)?response.book_slots:null,
    lastError:null});
  if(Number.isInteger(response.book_slots)&&previousSlots.serverBookSlots!==response.book_slots)
    enqueueBookTabCleanup();
  return version;
}
function sendHeartbeatAsync(config,pollId) {
  if(!config?.token||!config?.url)return null;
  if(heartbeatPromise)return heartbeatPromise;
  const pending=sendHeartbeat(config).catch(err=>{
    void recordTelemetry('heartbeat_background_error',{poll_id:pollId,error_name:err?.name||'Error'});
  }).finally(()=>{if(heartbeatPromise===pending)heartbeatPromise=null;});
  heartbeatPromise=pending;
  return pending;
}
function jobScheduleAt(job) {
  const at=Date.parse(job?.scheduled_at||'');
  return Number.isFinite(at)?at:null;
}
async function armNextScheduledTask() {
  const saved=await api.get(LOCAL_TASK_QUEUE_KEY);
  const queue=Array.isArray(saved[LOCAL_TASK_QUEUE_KEY])?saved[LOCAL_TASK_QUEUE_KEY]:[];
  const now=Date.now();
  const next=queue.map(jobScheduleAt).filter(at=>at!==null&&at>now).sort((a,b)=>a-b)[0];
  if(next!==undefined)await chrome.alarms.create(SCHEDULED_ALARM,{when:Math.max(now+1,next)});
  else await chrome.alarms.clear(SCHEDULED_ALARM);
  return next??null;
}
function nextLocalTaskIndex(queue,now) {
  let dueIndex=-1,dueAt=Infinity,immediateIndex=-1;
  for(let i=0;i<queue.length;i++) {
    const scheduled=jobScheduleAt(queue[i]);
    if(scheduled===null) {if(immediateIndex<0)immediateIndex=i;continue;}
    if(scheduled<=now&&scheduled<dueAt) {dueAt=scheduled;dueIndex=i;}
  }
  return dueIndex>=0?dueIndex:immediateIndex;
}
async function moveInterruptedReportToQueue() {
  const saved=await api.get('pendingReport');
  const pending=saved.pendingReport;
  if(!pending)return;
  await updatePendingReports(reports=>{
    if(!reports.some(item=>item.job_id===pending.job_id&&item.status===pending.status))
      reports.push({...pending,queued_at:new Date().toISOString()});
    return reports;
  },{pendingReport:null});
}
async function applyCancelledLocalJobs(ids) {
  if(!Array.isArray(ids)||!ids.length)return 0;
  const cancelled=new Set(ids.filter(id=>typeof id==='string'&&/^[a-f0-9-]{36}$/i.test(id)));
  if(!cancelled.size)return 0;
  const saved=await api.get(LOCAL_TASK_QUEUE_KEY);
  const queue=Array.isArray(saved[LOCAL_TASK_QUEUE_KEY])?saved[LOCAL_TASK_QUEUE_KEY]:[];
  const remaining=queue.filter(job=>!cancelled.has(job.id));
  const removed=queue.length-remaining.length;
  if(removed) {
    await api.set({[LOCAL_TASK_QUEUE_KEY]:remaining});
    await armNextScheduledTask();
    void recordTelemetry('local_scheduled_jobs_cancelled',{count:removed,local_queue_depth:remaining.length});
  }
  return removed;
}
async function runLocalTaskQueue(pollId,version=null,config=null) {
  let completed=null,count=0;
  const retentionMs=3*24*60*60_000;
  for(;;) {
    const now=Date.now();
    const saved=await api.get(LOCAL_TASK_QUEUE_KEY);
    let queue=Array.isArray(saved[LOCAL_TASK_QUEUE_KEY])?saved[LOCAL_TASK_QUEUE_KEY]:[];
    const fresh=queue.filter(job=>{
      const ageFrom=Math.max(Date.parse(job.claimed_at||job.created_at||'')||0,jobScheduleAt(job)||0);
      return !ageFrom||now-ageFrom<=retentionMs;
    });
    if(fresh.length!==queue.length) {
      queue=fresh;
      await api.set({[LOCAL_TASK_QUEUE_KEY]:queue});
    }
    const index=nextLocalTaskIndex(queue,now);
    if(index<0)break;
    const job=queue[index];
    const remaining=queue.filter((_,i)=>i!==index);
    // Persist the interrupted-send marker before removing work from the stack.
    await api.set({[LOCAL_TASK_QUEUE_KEY]:remaining,pendingReport:{
      job_id:job.id,status:'needs_review',message:'Browser action interrupted; verify before retrying',
      queued_at:new Date().toISOString(),
    }});
    activePoll.job_id=job.id;
    void recordTelemetry('job_received',{poll_id:pollId,job_id:job.id,action:job.action,reason:'local_batch'});
    const executeStarted=Date.now();
    void recordTelemetry('job_execute_start',{poll_id:pollId,job_id:job.id,action:job.action,reason:'local_batch',
      scheduled_delay_ms:jobScheduleAt(job)===null?undefined:Math.max(0,now-jobScheduleAt(job))});
    let result;
    try {
      result=await execute(job);
      void recordTelemetry('job_execute_end',{poll_id:pollId,job_id:job.id,action:job.action,
        duration_ms:Date.now()-executeStarted,outcome:result.status,reason:'local_batch'});
    } catch(err) {
      void recordTelemetry('job_execute_error',{poll_id:pollId,job_id:job.id,action:job.action,
        duration_ms:Date.now()-executeStarted,error_name:err?.name||'Error',reason:'local_batch'});
      result={status:'needs_review',message:'Automation failed or was interrupted: '+err.message+'. Check the tab before retrying.'};
    }
    const report={job_id:job.id,...result,queued_at:new Date().toISOString()};
    await updatePendingReports(reports=>{
      reports.push(report);
      return reports;
    },{pendingReport:null});
    void recordTelemetry('job_report_queued',{poll_id:pollId,job_id:job.id,outcome:result.status});
    completed={job_id:job.id,...result,...(version?{version}:{})};
    activePoll.job_id=null;
    count++;
    flushPendingAsync(config);
  }
  const scheduled=await armNextScheduledTask();
  return completed?{...completed,batch_jobs_completed:count,
    ...(scheduled!==null?{next_scheduled_at:new Date(scheduled).toISOString()}:{})}:
    scheduled!==null?{idle:true,waiting_until:new Date(scheduled).toISOString()}:null;
}
async function closeBookImportTabsWhenIdle(bookToken,bookSlots,started) {
  const result={keep:bookToken>0,removed:0,count:null,reason:null};
  if(!bookToken)return result;
  const skip=(tab,reason,error)=>void recordTelemetry('book_tab_cleanup_candidate_skipped',{
    tab_id:tab.id,reason,error_name:error?.name||undefined,
  });
  const readMembers=async()=>{
    const groups=await chrome.tabGroups.query({});
    if(polling)return null;
    const groupIds=new Set(groups.filter(group=>group.title==='Импорт книг'&&Number.isInteger(group.id))
      .map(group=>group.id));
    if(!groupIds.size)return {groupIds,members:[]};
    const tabs=await chrome.tabs.query({});
    if(polling)return null;
    return {groupIds,members:tabs.filter(tab=>Number.isInteger(tab?.id)&&
      groupIds.has(tab.groupId)&&(validChatUrl(tab.url)||isNewChatTab(tab.url)))};
  };
  if(polling) {result.reason='browser_busy';return result;}
  if(!Number.isInteger(bookSlots)||bookSlots<0) {result.reason='book_slots_unknown';return result;}
  if(typeof chrome.tabGroups?.query!=='function'||typeof chrome.tabs?.query!=='function') {
    result.reason='tab_groups_unavailable';
    return result;
  }
  try {
    let snapshot=await readMembers();
    if(polling||!snapshot) {result.reason='browser_busy';return result;}
    let members=snapshot.members;
    result.count=members.length;
    if(members.length<=bookSlots) {
      result.keep=false;
      return result;
    }
    while(members.length>bookSlots&&!polling) {
      const candidates=members.filter(tab=>tab.active!==true&&tab.status==='complete'&&
        Number.isFinite(tab.lastAccessed))
        .sort((a,b)=>a.lastAccessed-b.lastAccessed||a.id-b.id);
      let removedOne=false;
      for(const candidate of candidates) {
        if(polling)break;
        const probeJob={
          id:globalThis.crypto?.randomUUID?.()||String(Date.now()),
          action:'probe',local_housekeeping:true,
        };
        let observed;
        try {
          observed=(await runDriver(driverScript(),candidate,probeJob,{timeoutMs:5000}))?.result;
        } catch(error) {
          skip(candidate,'probe_error',error);
          continue;
        }
        if(polling)break;
        if(!observed||observed.draft!==false||observed.answering!==false) {
          skip(candidate,observed?.draft===true?'draft_present':
            observed?.answering===true?'assistant_answering':'probe_incomplete');
          continue;
        }
        let current;
        try {
          current=await chrome.tabs.get(candidate.id);
        } catch(error) {
          skip(candidate,'candidate_missing',error);
          continue;
        }
        if(polling)break;
        const sameCandidateUrl=tab=>validChatUrl(candidate.url)?
          sameConversationUrl(tab?.url,candidate.url):isNewChatTab(candidate.url)&&tab?.url===candidate.url;
        if(!current||current.active||!sameCandidateUrl(current)||
          !Number.isFinite(current.lastAccessed)) {
          skip(candidate,'candidate_changed');
          continue;
        }
        const latest=await readMembers();
        if(polling||!latest)break;
        members=latest.members;
        result.count=members.length;
        if(members.length<=bookSlots) {
          result.keep=false;
          break;
        }
        const latestCandidate=members.find(tab=>tab.id===candidate.id);
        if(!latestCandidate||latestCandidate.active||latestCandidate.lastAccessed!==current.lastAccessed||
          !sameCandidateUrl(latestCandidate)) {
          skip(candidate,'candidate_changed');
          continue;
        }
        if(polling)break;
        await chrome.tabs.remove(candidate.id);
        result.removed++;
        removedOne=true;
        const after=await readMembers();
        if(polling||!after) {
          result.reason='browser_busy';
          result.count=Math.max(0,members.length-1);
          break;
        }
        snapshot=after;
        members=after.members;
        result.count=members.length;
        void recordTelemetry('book_tab_cleanup_closed',{
          tab_id:candidate.id,count:members.length,outcome:'removed',
          duration_ms:Date.now()-started,
        });
        break;
      }
      if(polling) {result.reason='browser_busy';break;}
      if(result.count!==null&&result.count<=bookSlots) {
        result.keep=false;
        break;
      }
      if(!removedOne) {
        result.reason='no_safe_inactive_candidate';
        break;
      }
    }
    if(polling)result.reason='browser_busy';
    result.keep=!!result.reason||polling||members.length>bookSlots;
    result.count=members.length;
  } catch(error) {
    result.reason='cleanup_error';
    result.keep=true;
    void recordTelemetry('book_tab_cleanup_error',{error_name:error?.name||'Error'});
  }
  if(result.keep) {
    void recordTelemetry('book_tab_cleanup_deferred',{
      count:result.count??0,outcome:'deferred',reason:result.reason||'remaining_over_limit',
      duration_ms:Date.now()-started,
    });
  } else {
    void recordTelemetry('book_tab_cleanup_satisfied',{
      count:result.count??0,outcome:'satisfied',duration_ms:Date.now()-started,
    });
  }
  return result;
}
async function closePendingGoalTabsWhenIdle() {
  if(goalTabCleanupRunning||polling)return;
  goalTabCleanupRunning=true;
  const started=Date.now();
  let removedTotal=0,handled=0;
  const event=(name,goalId,fields={})=>recordTelemetry(name,{
    ...(goalId?{goal_id:goalId}:{}),duration_ms:Date.now()-started,...fields,
  });
  const skip=(goalId,tab,reason,error)=>event('goal_tab_cleanup_candidate_skipped',goalId,{
    tab_id:tab.id,reason,error_name:error?.name||undefined,
  });
  try {
    await Promise.all([goalTabCleanupWrite,bookTabCleanupWrite]);
    if(polling)return;

    const saved=await api.get([GOAL_CLEANUP_KEY,LOCAL_TASK_QUEUE_KEY,BOOK_CLEANUP_PENDING_KEY,'serverBookSlots']);
    const localQueue=Array.isArray(saved[LOCAL_TASK_QUEUE_KEY])?saved[LOCAL_TASK_QUEUE_KEY]:[];
    // A scheduled goal window may already be preloaded before this release's
    // first cleanup pass. Its goal_id lets us reconcile an existing group now,
    // without waiting for another window to be opened.
    const queuedGoalIds=localQueue.map(job=>job?.goal_id)
      .filter(id=>typeof id==='string'&&id.trim());
    const storedPending=Array.isArray(saved[GOAL_CLEANUP_KEY])?
      saved[GOAL_CLEANUP_KEY].filter(id=>typeof id==='string'&&id.trim()):[];
    const snapshotCounts=new Map();
    for(const id of storedPending)snapshotCounts.set(id,(snapshotCounts.get(id)||0)+1);
    const pending=[...new Set([...storedPending,...queuedGoalIds]
      .filter(id=>typeof id==='string'&&id.trim()))];
    const bookCleanupToken=Number(saved[BOOK_CLEANUP_PENDING_KEY])||0;
    const bookSlots=Number.isInteger(saved.serverBookSlots)&&saved.serverBookSlots>=0?
      saved.serverBookSlots:null;
    // Do not start a slow inspection if a locally preloaded window is due now
    // or within the next ten seconds. The scheduled alarm gets first priority.
    const nextDue=localQueue.map(jobScheduleAt).filter(at=>at!==null).sort((a,b)=>a-b)[0];
    if(localQueue.some(job=>jobScheduleAt(job)===null)||
      nextDue!==undefined&&nextDue<=Date.now()+10_000) {
      void event('goal_tab_cleanup_pass',null,{count:pending.length,outcome:'yielded',reason:'scheduled_or_queued_work'});
      return;
    }
    if(!pending.length&&!bookCleanupToken)return;
    if(pending.length)void event('goal_tab_cleanup_pass',null,{count:pending.length,outcome:'started'});
    if(bookCleanupToken)void recordTelemetry('book_tab_cleanup_pass',{count:0,outcome:'started'});

    const keep=[];
    for(const goalId of pending) {
      if(polling) {
        keep.push(...pending.slice(pending.indexOf(goalId)));
        break;
      }
      let complete=false,blockedReason=null,memberCount=null;
      try {
        if(typeof chrome.tabGroups?.query!=='function') {
          blockedReason='tab_groups_unavailable';
        } else {
          const title=goalTabGroupTitle(goalId);
          // Goal groups already exist and are scoped by Chrome window. Match the
          // title generated by tabGroupSpec(goal_id), across all windows.
          const groups=await chrome.tabGroups.query({});
          if(polling) {
            blockedReason='browser_busy';
          } else {
            const groupIds=new Set(groups.filter(group=>group.title===title&&Number.isInteger(group.id))
              .map(group=>group.id));
            if(!groupIds.size) {
              // No such goal group is open; the owner may have closed all of its windows.
              complete=true;
            } else {
              const isGoalTab=tab=>Number.isInteger(tab?.id)&&groupIds.has(tab.groupId)&&validChatUrl(tab.url);
              let members=(await chrome.tabs.query({})).filter(isGoalTab);
              memberCount=members.length;
              if(members.length<=2) {
                complete=true;
              } else {
                // Keep closing the oldest safe non-active member until this
                // particular goal has at most two tabs, or normal queue work starts.
                while(members.length>2&&!polling) {
                  const candidates=members.filter(tab=>!tab.active&&Number.isFinite(tab.lastAccessed))
                    .sort((a,b)=>a.lastAccessed-b.lastAccessed||a.id-b.id);
                  let removedOne=false;
                  for(const candidate of candidates) {
                    if(polling)break;
                    const probeJob={
                      id:globalThis.crypto?.randomUUID?.()||String(Date.now()),
                      action:'probe',local_housekeeping:true,
                    };
                    let observed;
                    try {
                      observed=(await runDriver(driverScript(),candidate,probeJob,{timeoutMs:5000}))?.result;
                    } catch(error) {
                      await skip(goalId,candidate,'probe_error',error);
                      continue;
                    }
                    if(polling)break;
                    if(!observed||observed.draft!==false||observed.answering!==false) {
                      await skip(goalId,candidate,observed?.draft===true?'draft_present':
                        observed?.answering===true?'assistant_answering':'probe_incomplete');
                      continue;
                    }
                    let current;
                    try {
                      current=await chrome.tabs.get(candidate.id);
                    } catch(error) {
                      await skip(goalId,candidate,'candidate_missing',error);
                      continue;
                    }
                    if(polling)break;
                    if(!current||current.active||!groupIds.has(current.groupId)||
                      !sameConversationUrl(current.url,candidate.url)||
                      !Number.isFinite(current.lastAccessed)) {
                      await skip(goalId,candidate,'candidate_changed');
                      continue;
                    }
                    // Refresh group membership immediately before the destructive call.
                    const latest=(await chrome.tabs.query({})).filter(isGoalTab);
                    memberCount=latest.length;
                    if(polling)break;
                    if(latest.length<=2) {
                      members=latest;
                      complete=true;
                      break;
                    }
                    const latestCandidate=latest.find(tab=>tab.id===candidate.id);
                    if(!latestCandidate||latestCandidate.active||
                      latestCandidate.lastAccessed!==current.lastAccessed) {
                      members=latest;
                      await skip(goalId,candidate,'candidate_changed');
                      continue;
                    }
                    await chrome.tabs.remove(candidate.id);
                    members=latest.filter(tab=>tab.id!==candidate.id);
                    memberCount=members.length;
                    removedTotal++;
                    removedOne=true;
                    await event('goal_tab_cleanup_closed',goalId,{
                      tab_id:candidate.id,count:members.length,outcome:'removed',
                    });
                    break; // Recount and choose the next oldest on the next loop iteration.
                  }
                  if(polling) {
                    blockedReason='browser_busy';
                    break;
                  }
                  if(complete)break;
                  if(!removedOne) {
                    blockedReason='no_safe_inactive_candidate';
                    break;
                  }
                }
                if(members.length<=2)complete=true;
                else if(polling)blockedReason='browser_busy';
              }
            }
          }
        }
      } catch(error) {
        blockedReason='cleanup_error';
        await event('goal_tab_cleanup_error',goalId,{outcome:'error',error_name:error?.name||'Error'});
      }
      handled++;
      if(!complete)keep.push(goalId);
      if(blockedReason) {
        await event('goal_tab_cleanup_deferred',goalId,{
          count:memberCount,outcome:'deferred',reason:blockedReason,
        });
      } else {
        await event('goal_tab_cleanup_satisfied',goalId,{count:memberCount,outcome:'satisfied'});
      }
      if(polling) {
        const index=pending.indexOf(goalId);
        keep.push(...pending.slice(index+1));
        break;
      }
    }
    if(!polling&&handled<pending.length) {
      for(const goalId of pending.slice(handled))if(!keep.includes(goalId))keep.push(goalId);
    }
    const bookCleanup=bookCleanupToken?
      await closeBookImportTabsWhenIdle(bookCleanupToken,bookSlots,started):
      {keep:false,removed:0,count:null,reason:null};
    // Serialize the final reconciliation with new enqueues. Only consume
    // markers observed at pass start; requests added during this pass survive,
    // including a second window for a goal currently being cleaned.
    const persist=goalTabCleanupWrite.then(async()=>{
      const latest=await api.get(GOAL_CLEANUP_KEY);
      const current=Array.isArray(latest[GOAL_CLEANUP_KEY])?
        latest[GOAL_CLEANUP_KEY].filter(id=>typeof id==='string'&&id.trim()):[];
      const currentCounts=new Map();
      for(const id of current)currentCounts.set(id,(currentCounts.get(id)||0)+1);
      const addedDuringPass=[];
      for(const [id,count] of currentCounts) {
        if(count>(snapshotCounts.get(id)||0))addedDuringPass.push(id);
      }
      const remaining=[...new Set([...keep,...addedDuringPass])];
      await api.set({[GOAL_CLEANUP_KEY]:remaining.slice(-64)});
    });
    goalTabCleanupWrite=persist.catch(error=>{
      void event('goal_tab_cleanup_persist_error',null,{error_name:error?.name||'Error'});
    });
    await goalTabCleanupWrite;
    const persistBook=bookTabCleanupWrite.then(async()=>{
      const latest=await api.get(BOOK_CLEANUP_PENDING_KEY);
      const currentToken=Number(latest[BOOK_CLEANUP_PENDING_KEY])||0;
      if(bookCleanupToken>0&&currentToken===bookCleanupToken&&!bookCleanup.keep&&!polling)
        await api.set({[BOOK_CLEANUP_PENDING_KEY]:0});
    });
    bookTabCleanupWrite=persistBook.catch(error=>{
      void recordTelemetry('book_tab_cleanup_persist_error',{error_name:error?.name||'Error'});
    });
    await bookTabCleanupWrite;
    if(pending.length)await event('goal_tab_cleanup_pass',null,{
      count:pending.length,removed_count:removedTotal,
      outcome:polling?'yielded':keep.length?'deferred':'completed',
    });
    if(bookCleanupToken)await recordTelemetry('book_tab_cleanup_pass',{
      count:bookCleanup.count??0,removed_count:bookCleanup.removed,
      outcome:polling?'yielded':bookCleanup.keep?'deferred':'completed',
      reason:bookCleanup.reason,
    });
  } catch(error) {
    await event('goal_tab_cleanup_pass',null,{
      count:0,removed_count:removedTotal,outcome:'error',reason:error?.name||'Error',
    });
  } finally {
    goalTabCleanupRunning=false;
  }
}
async function poll() {
  const pollId=globalThis.crypto?.randomUUID?.()||`${Date.now()}-${Math.random().toString(36).slice(2)}`;
  if(polling) {
    void recordTelemetry('poll_skipped_busy',{poll_id:pollId,claimed_job_id:activePoll?.job_id});
    try {
      const {config}=await api.get('config');
      if(config?.token&&config?.url) {
        flushPendingAsync(config);
        void sendHeartbeatAsync(config,pollId);
      }
    } catch {}
    return {busy:true};
  }
  polling=true;
  const pollStarted=Date.now();
  activePoll={poll_id:pollId,started_at:pollStarted,job_id:null};
  let config=null,outcome='error',idleHousekeeping=false,completed=null,reason='queue_empty';
  void recordTelemetry('poll_start',{poll_id:pollId});
  try {
    config=(await api.get('config')).config;
    await moveInterruptedReportToQueue();
    // Work already durably stored in Chrome executes before any network request.
    const localResult=await runLocalTaskQueue(pollId,null,config);
    if(localResult?.batch_jobs_completed)completed=localResult;
    if(!localResult||localResult?.batch_jobs_completed||localResult?.idle||localResult?.waiting_until||localResult?.next_scheduled_at)
      idleHousekeeping=true;
    flushPendingAsync(config);
    if(!config?.token||!config?.url||!config.enabled) {
      outcome=completed?'local_only':!config?.token?'unconfigured':'commands_disabled';
      // Even with command execution disabled, publish runtime status and queued telemetry.
      // This remains detached: heartbeat latency never holds the local executor or poll lock.
      if(config?.token&&config?.url)void sendHeartbeatAsync(config,pollId);
      return completed||localResult||{unconfigured:!config?.token,commands_disabled:!!config?.token&&!config?.enabled};
    }
    const version=await runningVersion();
    if(version.update_state!=='current') {
      await checkDevReload({fromPoll:true});
      outcome='commands_blocked';
      void recordTelemetry('poll_commands_blocked',{poll_id:pollId,reason:'runtime_revision_unverified',update_state:version.update_state});
      void sendHeartbeatAsync(config,pollId);
      return completed||{commands_blocked:true,reason:'Running version is not verified against installed files',version};
    }
    let handshakeSent=false;
    for(let request=0;request<4;request++) {
      const saved=await api.get([LOCAL_TASK_QUEUE_KEY,PENDING_REPORTS_KEY,'pendingReport']);
      const localQueue=Array.isArray(saved[LOCAL_TASK_QUEUE_KEY])?saved[LOCAL_TASK_QUEUE_KEY]:[];
      const localReports=Array.isArray(saved[PENDING_REPORTS_KEY])?saved[PENDING_REPORTS_KEY]:[];
      const known=[...new Set([
        ...localQueue.map(job=>job?.id),
        ...(saved.pendingReport?.job_id?[saved.pendingReport.job_id]:[]),
        ...localReports.map(report=>report?.job_id),
      ].filter(id=>typeof id==='string'&&/^[a-f0-9-]{36}$/i.test(id)))].slice(0,LOCAL_KNOWN_JOB_LIMIT);
      const capacity=LOCAL_QUEUE_LIMIT-localQueue.length;
      const batchSize=Math.min(16,capacity);
      if(batchSize<=0) {reason='local_queue_full';break;}
      const requestStarted=Date.now();
      void recordTelemetry('relay_poll_start',{poll_id:pollId,queue_depth:localQueue.length});
      let data;
      try {
        data=await relayFetch(config,'GET','/device/poll?batch='+batchSize,undefined,{
          'X-Launcher-Poll-Id':pollId,'X-Launcher-Worker-Id':WORKER_ID,
          'X-Launcher-Local-Jobs':known.join(','),
        });
      } catch(err) {
        void recordTelemetry('relay_poll_error',{poll_id:pollId,duration_ms:Date.now()-requestStarted,error_name:err?.name||'Error'});
        throw err;
      }
      if(data.reason==='heartbeat_not_current_session'&&!handshakeSent) {
        // Only a Relay process restart needs a synchronous handshake before claim.
        await sendHeartbeat(config);
        handshakeSent=true;
        data=await relayFetch(config,'GET','/device/poll?batch='+batchSize,undefined,{
          'X-Launcher-Poll-Id':pollId,'X-Launcher-Worker-Id':WORKER_ID,
          'X-Launcher-Local-Jobs':known.join(','),
        });
      }
      await applyCancelledLocalJobs(data.cancelled_job_ids);
      const jobs=Array.isArray(data.jobs)&&data.jobs.length?data.jobs:(data.job?[data.job]:[]);
      reason=data.reason||'queue_empty';
      void recordTelemetry('relay_poll_response',{poll_id:pollId,duration_ms:Date.now()-requestStarted,
        outcome:jobs.length?'job_received':reason,reason,blocking_job_id:data.blocking_job_id,
        queued_count:data.queued_count,job_id:data.job?.id,action:data.job?.action,count:jobs.length});
      if(!jobs.length) {
        idleHousekeeping=reason==='queue_empty'||reason==='no_eligible_job';
        break;
      }
      const latest=await api.get(LOCAL_TASK_QUEUE_KEY);
      const current=Array.isArray(latest[LOCAL_TASK_QUEUE_KEY])?latest[LOCAL_TASK_QUEUE_KEY]:[];
      const ids=new Set(current.map(job=>job.id));
      const combined=[...current,...jobs.filter(job=>!ids.has(job.id))];
      await api.set({[LOCAL_TASK_QUEUE_KEY]:combined});
      await armNextScheduledTask();
      const batchResult=await runLocalTaskQueue(pollId,version,config);
      if(batchResult?.batch_jobs_completed)completed=batchResult;
      if(!batchResult||batchResult?.batch_jobs_completed||batchResult?.idle||batchResult?.waiting_until||batchResult?.next_scheduled_at)
        idleHousekeeping=true;
      flushPendingAsync(config);
      if(jobs.length<batchSize) {
        idleHousekeeping=idleHousekeeping||reason==='queue_empty'||reason==='no_eligible_job'||
          !!batchResult?.waiting_until||!!batchResult?.next_scheduled_at;
        break;
      }
    }
    // Heartbeat and report delivery are status channels, not execution gates.
    if(!handshakeSent)void sendHeartbeatAsync(config,pollId);
    const waiting=await armNextScheduledTask();
    outcome=completed?'batch_completed':idleHousekeeping?'idle':reason;
    return completed|| (waiting!==null?{idle:true,waiting_until:new Date(waiting).toISOString(),reason}:
      {idle:reason==='queue_empty',blocked:reason!=='queue_empty',reason});
  } catch(err) {
    outcome='error';
    void recordTelemetry('poll_error',{poll_id:pollId,error_name:err?.name||'Error'});
    await api.set({lastError:{message:String(err.message||err).slice(0,350),at:new Date().toISOString()}});
    return completed||{error:String(err.message||err)};
  } finally {
    void recordTelemetry('poll_end',{poll_id:pollId,duration_ms:Date.now()-pollStarted,
      outcome,job_id:activePoll?.job_id,storage_failures:telemetryStorageFailures});
    polling=false;activePoll=null;
    if(idleHousekeeping)void Promise.all([goalTabCleanupWrite,bookTabCleanupWrite]).then(()=>closePendingGoalTabsWhenIdle());
  }
}
chrome.runtime.onInstalled.addListener(()=>{void recordTelemetry('runtime_installed');void setAlarm();void armDevReload();void poll();});
chrome.runtime.onStartup.addListener(()=>{void recordTelemetry('runtime_startup');void setAlarm();void armDevReload();void poll();});
chrome.alarms.onAlarm.addListener(alarm=>{
  if(alarm.name===ALARM) {
    void recordTelemetry('alarm_fired',{stage:'poll_alarm'});
    void captureBrowserSnapshot('poll_alarm');
    void poll();
  }
  if(alarm.name===SCHEDULED_ALARM) {void recordTelemetry('alarm_fired',{stage:'scheduled_task'});void poll();}
  if(alarm.name===REVISION_ALARM) {
    void recordTelemetry('alarm_fired',{stage:'revision_alarm'});
    void checkDevReload().then(async result=>{
      if(result?.reloading)return;
      const saved=await api.get('serverBookSlots');
      if(Number.isInteger(saved.serverBookSlots))enqueueBookTabCleanup();
      await bookTabCleanupWrite;
      void closePendingGoalTabsWhenIdle();
    });
  }
});
chrome.runtime.onMessage.addListener((message,_sender,reply)=>{
  (async()=>{
    if(message.type==='TRACE_STAGE') {
      if(!/^[a-f0-9-]{36}$/i.test(message.job_id||'')||
        !['start','continue','read','reconcile','probe','book_stop'].includes(message.action)||
        !/^[a-z][a-z0-9_]{0,47}$/.test(message.stage||'')||
        !['start','end','error'].includes(message.phase))return {ok:false};
      await recordTelemetry('page_driver_stage',{job_id:message.job_id,action:message.action,
        stage:message.stage,phase:message.phase,duration_ms:message.duration_ms,
        outcome:message.outcome,error_name:message.error_name,reason:message.reason});
      return {ok:true};
    }
    if(message.type==='CONFIGURE') {
      const c=message.config;
      validateBase(c.url);
      if(!c.token || c.token.length<24 || !/^[a-zA-Z0-9_-]{1,80}$/.test(c.deviceId)) throw new Error('Invalid token or device ID');
      await api.set({config:c,lastError:null});await setAlarm();
      return {ok:true};
    }
    if(message.type==='POLL_NOW') return await poll();
    if(message.type==='PING') {
      const {config}=await api.get('config');
      if(!config) throw new Error('First configure the relay');
      return await sendHeartbeat(config); // Read-only, never claims queued work.
    }
    if(message.type==='GET_SCHEDULED_TASKS') {
      const saved=await api.get(LOCAL_TASK_QUEUE_KEY);
      const queue=Array.isArray(saved[LOCAL_TASK_QUEUE_KEY])?saved[LOCAL_TASK_QUEUE_KEY]:[];
      const now=Date.now();
      const tasks=queue.map(job=>({job,at:jobScheduleAt(job)}))
        .filter(item=>item.at!==null&&item.at>now)
        .sort((a,b)=>a.at-b.at)
        .slice(0,6)
        .map(({job,at})=>{
          const goal=typeof job.goal_id==='string'&&job.goal_id.trim() ?
            'Цель: '+job.goal_id.trim()+(typeof job.goal_lane_id==='string'&&job.goal_lane_id.trim()?' · '+job.goal_lane_id.trim():'') : '';
          const title=typeof job.title==='string'&&job.title.trim()?job.title.trim():
            typeof job.prompt==='string'?job.prompt.trim().split(/\r?\n|\\n/,1)[0].trim():'';
          return {scheduled_at:new Date(at).toISOString(),label:(goal||title||'Задача').slice(0,100)};
        });
      return {tasks};
    }
    if(message.type==='GET_TELEMETRY_EXPORT') return await readTelemetryExport();
    if(message.type==='GET_UPDATE_STATUS') {
      // A tiny local file only, no GitHub network call or repeated file hashes.
      const updater=await readLocalJson('updater-status.json');
      return {state:updater?.state||'unknown',
        check_id:typeof updater?.check_id==='string' ? updater.check_id : null,
        checked_at:typeof updater?.checked_at==='string' ? updater.checked_at : null,
        error_code:typeof updater?.error_code==='string' ? updater.error_code : null,
        installed_revision:typeof updater?.installed_revision==='string' ? updater.installed_revision : null,
        trigger:['manual','install','scheduled'].includes(updater?.trigger) ? updater.trigger : 'unknown'};
    }
    if(message.type==='GET_VERSION') {
      const version=await runningVersion();
      const {config,lastHeartbeatAt,lastError,pendingReport,pendingReports,serverDeviceName,serverBookSlots}=await api.get(
        ['config','lastHeartbeatAt','lastError','pendingReport',PENDING_REPORTS_KEY,'serverDeviceName','serverBookSlots']);
      const reportCount=Array.isArray(pendingReports)?pendingReports.length:0;
      return {...version,device_name:serverDeviceName||(config?.deviceId==='desktop'?'Маяк':config?.deviceId||null),book_slots:serverBookSlots??null,
        accepting_commands:!!config?.enabled,
        last_heartbeat_at:lastHeartbeatAt||null,last_connection_error:lastError?.message||null,
        pending_send:!!pendingReport||reportCount>0,pending_reports_count:reportCount};
    }
    throw new Error('Unknown action');
  })().then(reply,err=>reply({error:err.message}));
  return true;
});
void setAlarm();
void armDevReload();
