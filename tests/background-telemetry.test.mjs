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

function workerHarness({failHeartbeat=0,holdFirstHeartbeat=false}={}) {
  const state={
    config:{url:'https://relay.example',token:'test-device-token-0123456789012345',deviceId:'desktop',enabled:false},
  };
  const telemetryBatches=[];
  const alarms=[];
  const messages=[];
  let heartbeatFailures=failHeartbeat;
  let heartbeatCount=0;
  let notifyHeartbeatStarted;
  let releaseFirstHeartbeat;
  const firstHeartbeatStarted=new Promise(resolve=>{notifyHeartbeatStarted=resolve;});
  const firstHeartbeatGate=new Promise(resolve=>{releaseFirstHeartbeat=resolve;});
  const digestBytes=Uint8Array.from(Buffer.from(HASH,'hex')).buffer;

  const chrome={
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
    sandbox,state,telemetryBatches,alarms,messages,
    firstHeartbeatStarted,releaseFirstHeartbeat,
    get heartbeatCount(){return heartbeatCount;},
    get heartbeatFailures(){return heartbeatFailures;},
  };
}

test('background worker persists polling telemetry until the existing heartbeat acknowledges it',async()=>{
  const h=workerHarness({failHeartbeat:1});
  const first=await h.sandbox.poll();
  assert.equal(typeof first.error,'string');
  const beforeAck=localTelemetry(h.state);
  assert.ok(beforeAck.length>0,'failed heartbeat leaves individual diagnostic records in chrome.storage.local');
  assert.ok(beforeAck.some(event=>event.event==='poll_error'));

  const second=await h.sandbox.poll();
  assert.equal(second.commands_disabled,true);
  const sent=h.telemetryBatches.flat();
  assert.ok(sent.some(event=>event.event==='worker_boot'));
  assert.ok(sent.some(event=>event.event==='poll_start'));
  assert.ok(sent.some(event=>event.event==='poll_error'));
  assert.ok(sent.some(event=>event.event==='poll_end'));
  assert.ok(h.state.launcherTelemetryAcknowledged>0,'Relay acknowledgement advances the upload cursor');
  const retained=localTelemetry(h.state);
  assert.ok(retained.some(event=>event.event==='poll_error'),
    'acknowledged events remain in the local export until normal retention evicts them');
  assert.equal(JSON.stringify(sent).includes(h.state.config.token),false);
});

test('overlapping alarm polling emits poll_skipped_busy with the active claimed job context',async()=>{
  const h=workerHarness({holdFirstHeartbeat:true});
  const first=h.sandbox.poll();
  await h.firstHeartbeatStarted;
  const second=await h.sandbox.poll();
  assert.equal(second.busy,true);
  h.releaseFirstHeartbeat();
  const firstResult=await first;
  assert.equal(firstResult.commands_disabled,true);
  await h.sandbox.poll(); // next heartbeat carries the poll_end event from the completed cycle
  const sent=h.telemetryBatches.flat();
  const skipped=sent.find(event=>event.event==='poll_skipped_busy');
  assert.ok(skipped,'busy alarm is explicitly recorded');
  assert.equal(skipped.poll_id!==undefined,true);
  assert.ok(sent.some(event=>event.event==='busy_heartbeat_start'));
  assert.ok(sent.some(event=>event.event==='poll_end'));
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
