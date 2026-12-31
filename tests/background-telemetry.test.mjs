import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import {randomUUID} from 'node:crypto';

const source=await readFile(new URL('../extension/background.js',import.meta.url),'utf8');
const pageSource=await readFile(new URL('../extension/page-driver.js',import.meta.url),'utf8');
const REV='a'.repeat(40);
const HASH='b'.repeat(64);
const REVISION_MARKER={revision:REV};
const BUILD={
  revision:REV,
  driver_file:`page-driver-${REV}.js`,
  driver_sha256:HASH,
  background_sha256:HASH,
};
const waitFor=async predicate=>{
  for(let i=0;i<100;i++) {
    if(predicate())return;
    await new Promise(resolve=>setTimeout(resolve,5));
  }
  throw new Error('test condition did not become true');
};
const localTelemetry=state=>Object.keys(state)
  .filter(key=>key.startsWith('launcherTelemetryEvent:'))
  .sort().map(key=>state[key]);

function workerHarness({failHeartbeat=0,holdFirstHeartbeat=false,initialTabs=[],probes={}}={}) {
  const state={
    config:{url:'https://relay.example',token:'test-device-token-0123456789012345',deviceId:'desktop',enabled:false},
  };
  const telemetryBatches=[];
  const alarms=[];
  const messages=[];
  const removedTabs=[];
  const tabEvents={addListener:()=>{}};
  let heartbeatFailures=failHeartbeat;
  let heartbeatCount=0;
  let notifyHeartbeatStarted;
  let releaseFirstHeartbeat;
  const firstHeartbeatStarted=new Promise(resolve=>{notifyHeartbeatStarted=resolve;});
  const firstHeartbeatGate=new Promise(resolve=>{releaseFirstHeartbeat=resolve;});
  const digestBytes=Uint8Array.from(Buffer.from(HASH,'hex')).buffer;

  const chrome={
    tabs:{
      query:async()=>initialTabs.map(tab=>({...tab})),
      get:async id=>{
        const tab=initialTabs.find(item=>item.id===id);
        if(!tab)throw new Error('Tab no longer exists');
        return {...tab};
      },
      remove:async id=>{
        removedTabs.push(id);
        const index=initialTabs.findIndex(item=>item.id===id);
        if(index>=0)initialTabs.splice(index,1);
      },
      onCreated:tabEvents,onUpdated:tabEvents,onRemoved:tabEvents,onActivated:tabEvents,
    },
    scripting:{executeScript:async details=>details.func?
      [{result:probes[details.target.tabId]??null}]:[]},
    storage:{local:{
      async get(keys) {
        if(typeof keys==='string')return {[keys]:state[keys]};
        if(Array.isArray(keys))return Object.fromEntries(keys.map(key=>[key,state[key]]));
        return {...state};
      },
      async set(value){Object.assign(state,value);},
    }},
    alarms:{
      create:async(name,options)=>{alarms.push({name,options});},
      clear:async()=>true,
      onAlarm:{addListener:()=>{}},
    },
    runtime:{
      getURL:path=>'chrome-extension://fixture/'+path,
      getManifest:()=>({version:'0.4.0'}),
      reload:()=>{},
      onInstalled:{addListener:()=>{}},
      onStartup:{addListener:()=>{}},
      onMessage:{addListener:listener=>messages.push(listener)},
    },
  };
  const fetch=async(url,options={})=>{
    const target=new URL(String(url));
    if(target.protocol==='chrome-extension:') {
      if(target.pathname.endsWith('/dev-revision.json'))return {
        ok:true,status:200,json:async()=>REVISION_MARKER,arrayBuffer:async()=>new ArrayBuffer(0),
      };
      if(target.pathname.endsWith('/updater-status.json'))return {
        ok:true,status:200,json:async()=>({state:'current'}),arrayBuffer:async()=>new ArrayBuffer(0),
      };
      return {ok:true,status:200,json:async()=>({}),arrayBuffer:async()=>new Uint8Array([1,2,3]).buffer};
    }
    if(target.pathname==='/device/report') {
      const body=options.body?JSON.parse(options.body):{};
      if(body.type==='heartbeat') {
        heartbeatCount++;
        if(holdFirstHeartbeat&&heartbeatCount===1) {
          notifyHeartbeatStarted();
          await firstHeartbeatGate;
        }
        if(heartbeatFailures>0) {heartbeatFailures--;throw new Error('simulated network outage');}
        telemetryBatches.push(body.telemetry_events||[]);
        return {ok:true,status:200,json:async()=>({
          ok:true,reported_revision:REV,commands_enabled:false,device_name:'Маяк',book_slots:6,
          telemetry_accepted:body.telemetry_events?.length||0,
        })};
      }
      return {ok:true,status:200,json:async()=>({job:null})};
    }
    throw new Error('Unexpected URL in test: '+target.pathname);
  };
  const sandbox={
    chrome,fetch,URL,Date,AbortController,setTimeout,clearTimeout,Math,
    crypto:{randomUUID,subtle:{digest:async()=>digestBytes}},
    CHATGPT_LAUNCHER_BUILD:BUILD,
  };
  runInNewContext(source,sandbox,{timeout:3000,filename:'background.js'});
  return {
    sandbox,state,telemetryBatches,alarms,messages,removedTabs,
    firstHeartbeatStarted,releaseFirstHeartbeat,
    get heartbeatCount(){return heartbeatCount;},
    get heartbeatFailures(){return heartbeatFailures;},
  };
}

test('background worker persists polling telemetry until the existing heartbeat acknowledges it',async()=>{
  const h=workerHarness({failHeartbeat:1});
  const first=await h.sandbox.poll();
  assert.equal(first.commands_disabled,true,'disabled execution returns without waiting for status transport');
  await waitFor(()=>localTelemetry(h.state).some(event=>event.event==='heartbeat_background_error'));
  const beforeAck=localTelemetry(h.state);
  assert.ok(beforeAck.length>0,'failed heartbeat leaves individual diagnostic records in chrome.storage.local');
  assert.ok(beforeAck.some(event=>event.event==='heartbeat_background_error'));

  const second=await h.sandbox.poll();
  assert.equal(second.commands_disabled,true);
  await waitFor(()=>h.state.launcherTelemetryAcknowledged>0);
  const sent=h.telemetryBatches.flat();
  assert.ok(sent.some(event=>event.event==='worker_boot'));
  assert.ok(sent.some(event=>event.event==='poll_start'));
  assert.ok(sent.some(event=>event.event==='heartbeat_background_error'));
  assert.ok(sent.some(event=>event.event==='poll_end'));
  assert.ok(h.state.launcherTelemetryAcknowledged>0,'Relay acknowledgement advances the upload cursor');
  const retained=localTelemetry(h.state);
  assert.ok(retained.some(event=>event.event==='heartbeat_background_error'),
    'acknowledged events remain in the local export until normal retention evicts them');
  assert.equal(JSON.stringify(sent).includes(h.state.config.token),false);
});

test('a pending status heartbeat never holds the poll lock or starts overlapping uploads',async()=>{
  const h=workerHarness({holdFirstHeartbeat:true});
  const first=h.sandbox.poll();
  await h.firstHeartbeatStarted;
  const firstResult=await first;
  assert.equal(firstResult.commands_disabled,true,'poll completes while heartbeat transport is still unresolved');
  const second=await h.sandbox.poll();
  assert.equal(second.commands_disabled,true,'another poll is not blocked by status transport');
  assert.equal(h.heartbeatCount,1,'one pending heartbeat is shared rather than uploaded twice');
  h.releaseFirstHeartbeat();
  await waitFor(()=>h.telemetryBatches.length===1);
  await h.sandbox.poll(); // carries the second poll's terminal telemetry in the next heartbeat
  await waitFor(()=>h.state.launcherTelemetryAcknowledged>0);
  const sent=h.telemetryBatches.flat();
  assert.ok(sent.some(event=>event.event==='poll_start'));
  assert.ok(sent.some(event=>event.event==='poll_end'));
  assert.equal(sent.some(event=>event.event==='poll_skipped_busy'),false,
    'heartbeat latency does not masquerade as an active browser job');
});

test('idle housekeeping closes a safe tab within the 3-hour crash horizon and keeps recent/active tabs',async()=>{
  const now=Date.now();
  const chatTab=(id,ageMinutes,active=false)=>({
    id,url:`https://chatgpt.com/c/00000000-0000-4000-8000-${String(id).padStart(12,'0')}`,
    active,lastAccessed:now-ageMinutes*60*1000,status:'complete',
  });
  const h=workerHarness({
    initialTabs:[
      chatTab(11,110),
      chatTab(12,90),
      chatTab(13,65),
      chatTab(14,15),
      chatTab(15,100,true),
    ],
    probes:{
      11:{draft:true,answering:false},
      12:{draft:false,answering:true},
      13:{draft:false,answering:false},
    },
  });
  const result=await h.sandbox.poll();
  assert.equal(result.commands_disabled,true);
  await waitFor(()=>h.removedTabs.length===1);
  assert.deepEqual(h.removedTabs,[13],
    'within a 3-hour session the safe 65-minute idle tab closes; draft, generating, recent and active tabs stay open');

  await waitFor(()=>localTelemetry(h.state).some(event=>event.event==='housekeeping_closed'));
  const events=localTelemetry(h.state);
  const started=events.find(event=>event.event==='housekeeping_pass'&&event.outcome==='started');
  assert.equal(started.count,3,'only inactive ChatGPT tabs idle at least 30 minutes are candidates');
  const skips=events.filter(event=>event.event==='housekeeping_candidate_skip');
  assert.deepEqual(skips.map(event=>[event.tab_id,event.reason]),[
    [11,'draft_present'],[12,'assistant_answering'],
  ]);
  assert.deepEqual(h.removedTabs,[13]);
  assert.ok(h.state,'the telemetry stays in the existing local extension store');
  const closed=events.find(event=>event.event==='housekeeping_closed');
  assert.equal(closed.tab_id,13);
  assert.equal(closed.outcome,'removed');
  assert.ok(closed.duration_ms>=0);
  assert.ok(h.removedTabs.includes(13));
  assert.ok(!h.removedTabs.includes(14),'a tab accessed 15 minutes ago is protected');
  assert.ok(!h.removedTabs.includes(15),'an active tab is protected');
});

test('idle housekeeping does not remove any tab that has not been idle for 30 minutes',async()=>{
  const now=Date.now();
  const h=workerHarness({
    initialTabs:[
      {id:21,url:'https://chatgpt.com/c/00000000-0000-4000-8000-000000000021',
        active:false,lastAccessed:now-20*60*1000,status:'complete'},
      {id:22,url:'https://chatgpt.com/c/00000000-0000-4000-8000-000000000022',
        active:true,lastAccessed:now-2*60*60*1000,status:'complete'},
    ],
  });
  await h.sandbox.poll();
  await waitFor(()=>localTelemetry(h.state).some(event=>event.event==='housekeeping_pass'&&event.outcome==='no_candidates'));
  assert.deepEqual(h.removedTabs,[]);
  assert.equal(localTelemetry(h.state).some(event=>event.event==='housekeeping_closed'),false);
});

test('TRACE_STAGE records categorical page-driver outcomes without accepting private content',async()=>{
  const h=workerHarness();
  const jobId='11111111-2222-4333-8444-555555555555';
  let response;
  h.messages[0]({type:'TRACE_STAGE',job_id:jobId,action:'start',stage:'wait_composer',phase:'end',
    duration_ms:90000,outcome:'not_found',prompt:'private prompt',chat_url:'https://chatgpt.com/c/private'}, {}, value=>{response=value;});
  await waitFor(()=>response!==undefined);
  assert.equal(response?.ok,true);
  let invalidResponse;
  h.messages[0]({type:'TRACE_STAGE',job_id:jobId,action:'start',stage:'wait_composer',phase:'end',
    duration_ms:90000,outcome:'not_found',token:'secret'}, {}, value=>{invalidResponse=value;});
  await waitFor(()=>invalidResponse!==undefined);
  assert.equal(invalidResponse?.ok,true);
  await h.sandbox.poll();
  await waitFor(()=>h.telemetryBatches.flat().some(event=>event.event==='page_driver_stage'&&event.job_id===jobId));
  const sent=h.telemetryBatches.flat();
  const pageEvent=sent.find(event=>event.event==='page_driver_stage'&&event.job_id===jobId);
  assert.ok(pageEvent);
  assert.equal(pageEvent.stage,'wait_composer');
  assert.equal(pageEvent.phase,'end');
  assert.equal(pageEvent.duration_ms,90000);
  assert.equal(pageEvent.outcome,'not_found');
  const serialized=JSON.stringify(sent);
  assert.equal(serialized.includes('private prompt'),false);
  assert.equal(serialized.includes('private'),false);
  assert.equal(serialized.includes('secret'),false);
});

test('page-driver reports read, reconcile, book Stop and probe stages without waiting for telemetry RPCs',async()=>{
  const events=[];
  const jobId='22222222-3333-4444-8555-666666666666';
  const sandbox={
    chrome:{runtime:{sendMessage:message=>{
      events.push(message);
      return Promise.reject(new Error('simulated telemetry transport failure'));
    }}},
    document:{querySelectorAll:()=>[]},
    window:{location:{href:'https://example.test/'}},
    URL,Date,Math,
  };
  runInNewContext(pageSource,sandbox,{timeout:3000,filename:'page-driver.js'});
  await Promise.all([
    sandbox.chatGPTLauncherRead({id:jobId,action:'read'}),
    sandbox.chatGPTLauncherReconcile({id:jobId,action:'reconcile',verify_job_id:jobId}),
    sandbox.chatGPTLauncherStopBook({id:jobId,action:'book_stop',after_job_id:jobId}),
    sandbox.chatGPTLauncherProbe({id:jobId,action:'probe'}),
  ]);
  assert.equal(events.length,8,'each inspection operation emits one start and one end event');
  assert.ok(events.every(event=>event.job_id===jobId),'every browser stage is correlated to its queued job');
  assert.deepEqual([...new Set(events.map(event=>event.stage))].sort(),
    ['book_stop','probe_tab','read_reply','reconcile_delivery'].sort());
  for(const stage of ['book_stop','probe_tab','read_reply','reconcile_delivery']) {
    assert.deepEqual(events.filter(event=>event.stage===stage).map(event=>event.phase).sort(),['end','start']);
  }
});
