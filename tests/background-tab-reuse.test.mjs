import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,mkdtemp,rm} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {FileQueue} from '../relay/queue.mjs';

const source=await readFile(new URL('../extension/background.js',import.meta.url),'utf8');
const pageDriverSource=await readFile(new URL('../extension/page-driver.js',import.meta.url),'utf8');
const claimExpiredSource=pageDriverSource.match(/  function browserClaimExpired\(job,now=Date\.now\(\)\) \{[\s\S]*?\n  \}/)?.[0];
const claimExpiredResultSource=pageDriverSource.match(/  function browserClaimExpiredResult\(\) \{[\s\S]*?\n  \}/)?.[0];
assert.ok(claimExpiredSource&&claimExpiredResultSource,'page driver exposes the single source-of-truth claim expiry helpers');
const browserClaimExpired=runInNewContext('('+claimExpiredSource.trim()+')');
const browserClaimExpiredResult=runInNewContext('('+claimExpiredResultSource.trim()+')');
const CHAT='https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const OTHER='https://chatgpt.com/c/11111111-2222-3333-4444-555555555555';

async function waitFor(predicate,message='condition') {
  for(let i=0;i<200;i++) {
    if(predicate())return;
    await new Promise(resolve=>setImmediate(resolve));
  }
  assert.fail('Timed out waiting for '+message);
}

function fixture(openTabs=[],opts={}) {
  const calls={created:[],updated:[],windows:[],injections:[],reloads:[],delays:[],backgroundTimeouts:[],groupCreated:[],grouped:[],groupQueries:[],groupUpdates:[],alarms:[]};
  const state=opts.state||{}, deadlines=new Map();
  let releaseScript;
  const tabs=new Map(openTabs.map(t=>[t.id,{status:'complete',windowId:1,...t}]));
  let newTabId=100;
  const groups=(opts.groups||[]).map(group=>({...group}));
  let newGroupId=groups.reduce((next,group)=>Math.max(next,group.id+1),500);
  let reads=0;
  const chrome={
    storage:{local:{get:async()=>({...state}),set:async value=>Object.assign(state,value)}},
    alarms:{create:async(name,info)=>{calls.alarms.push({name,...info});},clear:async name=>{calls.alarms.push({name,cleared:true});},onAlarm:{addListener:fn=>{calls.alarmListener=fn;}}},
    runtime:{getURL:()=>'',reload:()=>{},onInstalled:{addListener:()=>{}},
      onStartup:{addListener:()=>{}},onMessage:{addListener:fn=>{calls.messageListener=fn;}}},
    tabs:{
      query:async()=>[...tabs.values()],
      update:async(id,params)=>{calls.updated.push({id,...params});return tabs.get(id);},
      reload:async id=>{calls.reloads.push(id);},
      remove:async id=>{calls.removed=(calls.removed||[]).concat(id);tabs.delete(id);},
      get:async(id)=>{
        const tab=tabs.get(id);
        if(opts.tabUrls?.length) tab.url=opts.tabUrls.shift();
        if(opts.slowLoadReads && reads++ < opts.slowLoadReads) return {...tab,status:'loading',...(opts.loadingUrl!==undefined?{url:opts.loadingUrl}:{})};
        return {...tab,status:'complete'};
      },
      create:async(params)=>{
        calls.created.push(params);
        if(params.active===true)for(const existing of tabs.values())if(existing.windowId===3)existing.active=false;
        const tab={id:newTabId++,windowId:3,status:'complete',url:params.url,
          active:params.active===true,lastAccessed:Date.now()};
        tabs.set(tab.id,tab);
        return tab;
      },
      group:async({tabIds,groupId})=>{
        if(opts.groupingFailure)throw Error('Tab grouping denied');
        const ids=Array.isArray(tabIds)?tabIds:[tabIds];
        let group=groups.find(item=>item.id===groupId);
        if(!group) {
          const tab=tabs.get(ids[0]);
          group={id:newGroupId++,windowId:tab?.windowId??3,title:'',color:'grey',collapsed:false};
          groups.push(group);
          calls.groupCreated.push(group.id);
        }
        for(const id of ids) {
          const tab=tabs.get(id);
          if(tab)tab.groupId=group.id;
        }
        calls.grouped.push({tabIds:ids,groupId:group.id,created:!Number.isInteger(groupId)});
        return group.id;
      },
    },
    tabGroups:{
      query:async({windowId}={})=>{
        calls.groupQueries.push(windowId??null);
        return groups.filter(group=>windowId===undefined||group.windowId===windowId).map(group=>({...group}));
      },
      update:async(groupId,properties)=>{
        const group=groups.find(item=>item.id===groupId);
        if(!group)throw Error('Unknown tab group');
        calls.groupUpdates.push({groupId,...properties});
        Object.assign(group,properties);
        return {...group};
      },
    },
    windows:{update:async(id,params)=>calls.windows.push({id,...params})},
    scripting:{executeScript:async(params)=>{
      calls.injections.push(params.target.tabId);
      if(opts.enforceHostPermissions && !tabs.get(params.target.tabId)?.url?.startsWith('https://chatgpt.com/'))
        throw Error('Cannot access contents of the page. Extension manifest must request permission to access the respective host.');
      if(opts.injectionFailure) {
        if(opts.redirectUrl) tabs.get(params.target.tabId).url=opts.redirectUrl;
        if(opts.removeOnFailure) tabs.delete(params.target.tabId);
        throw Error('Cannot access contents of the page');
      }
      if(calls.injections.length===opts.hangAt) return new Promise(resolve=>{releaseScript=resolve;});
      if(params.files) return [];
      calls.driverActions=(calls.driverActions||[]).concat(params.args[0].action);
      if(params.args[0].action==='probe') return [{result:opts.probeByTab?.[params.target.tabId]||opts.probe||{draft:false,answering:false}}];
      if(opts.frameRemovedOnce && !calls.frameRemoved && ['start','continue'].includes(params.args[0].action)) {
        calls.frameRemoved=true;
        throw Error('Frame 0 was removed');
      }
      if(params.args[0].action==='reconcile') {
        calls.verifyJobs=(calls.verifyJobs||[]).concat(params.args[0].verify_job_id);
        if(params.target.tabId===opts.unreadableTab) throw Error('DOM unreadable');
        return [{result:opts.recoveryByTab?.[params.target.tabId]||opts.recoveryEvidence||
          {status:'read',chat_url:CHAT,delivery_evidence:'unknown',evidence_kind:'unconfirmed'}}];
      }
      const result=opts.driverResults?.length?opts.driverResults.shift():{
        status:'sent',chat_url:params.args[0].chat_url??CHAT,message:'fixture send clicked',
      };
      if(opts.navigateOnSend&&['start','continue'].includes(params.args[0].action)&&
          result?.status==='sent'&&result.chat_url) {
        const tab=tabs.get(params.target.tabId);
        if(tab)tab.url=result.chat_url;
      }
      return [{result}];
    }},
  };
  if(opts.noTabGroupsApi) {
    delete chrome.tabs.group;
    delete chrome.tabGroups;
  }
  const random=Object.create(Math);
  if(opts.random!==undefined) random.random=()=>opts.random;
  const sandbox={chrome,URL,Date,Number,Math:random,AbortController,
    setTimeout:(cb,ms)=>{
      // The worker's fire-and-forget browser snapshot has its own 4s safety
      // timer. Keep it separate from user-visible navigation/driver waits;
      // the tabs.query fixture resolves immediately in this test harness.
      if(ms===4000){calls.backgroundTimeouts.push(ms);return {backgroundTimeout:true};}
      calls.delays.push(ms);
      if(ms===5000||ms===180000||ms===900000){const id={};deadlines.set(id,cb);return id;}
      Promise.resolve().then(cb);return 1;
    },
    clearTimeout:id=>{if(id?.backgroundTimeout)return;deadlines.delete(id);},
    fetch:opts.fetch||async function(){throw Error('Unexpected fetch');}};
  runInNewContext(source,sandbox,{filename:'background.js',timeout:2000});
  return {execute:sandbox.execute,awaitTab:sandbox.awaitTab,openChatTab:sandbox.openChatTab,
    closePendingGoalTabsWhenIdle:sandbox.closePendingGoalTabsWhenIdle,
    calls,getReads:()=>reads,sandbox,state,tabs,groups,deadlines,releaseScript:()=>releaseScript?.(opts.releaseValue??[]),
    fireDeadline:()=>{assert.equal(deadlines.size,1);[...deadlines.values()][0]();}};
}

test('scheduled local batches use the scheduled time and Relay three-day retention, not the preload claim time',()=>{
  const now=Date.parse('2026-12-30T00:00:00.000Z');
  const job={local_batch:true,claimed_at:'2026-12-29T20:00:00.000Z',
    scheduled_at:'2026-12-29T23:59:00.000Z'};
  assert.equal(browserClaimExpired(job,now),false,
    'a batch preloaded four hours earlier is still valid one minute after its scheduled time');
  assert.equal(browserClaimExpired({...job,claimed_at:'2026-12-26T20:00:00.000Z',scheduled_at:'2026-12-26T23:59:00.000Z'},now),true,
    'a local batch beyond the three-day retention expires');
  assert.equal(browserClaimExpired({local_batch:true,claimed_at:'2026-12-29T23:44:00.000Z'},now),false,
    'an immediate local batch also follows the durable three-day window');
});

test('legacy non-batch delivery keeps its 15-minute claim lifetime and pre-submit expiry is unambiguously blocked',()=>{
  const now=Date.parse('2026-12-30T00:00:00.000Z');
  assert.equal(browserClaimExpired({local_batch:false,claimed_at:'2026-12-29T23:44:59.999Z'},now),true);
  const expired=browserClaimExpiredResult();
  assert.equal(expired.status,'blocked');
  assert.equal(expired.reason,'claim_expired_before_submit');
  assert.equal(expired.message,'Browser delivery claim expired before submission; nothing was sent');
  assert.equal(browserClaimExpired({},now),false,
    'legacy jobs without timestamps retain the previous non-expired behavior');
});

for(const action of ['read','reconcile','start','continue']) for(const hangAt of [1,2]) {
  test(`${action} Chrome call ${hangAt} keeps heartbeat live while busy and releases poll on timeout`,async()=>{
    const reports=[];
    let delivered=false;
    const job={action,id:'bounded-browser-job',chat_url:CHAT,prompt:'fixture prompt'};
    const f=fixture([{id:21,url:CHAT}],{hangAt,
      state:{config:{url:'https://relay.example',token:'fixture',deviceId:'desktop',enabled:true}},
      fetch:async(url,options)=>({ok:true,json:async()=>{
        if(url.includes('/device/poll')){const next=delivered?null:job;delivered=true;return {job:next};}
        const body=JSON.parse(options.body);reports.push(body);return {ok:true};
      }}),
    });
    f.sandbox.runningVersion=async()=>({update_state:'current'});
    const pending=f.sandbox.poll();
    for(let i=0;i<100 && f.calls.injections.length<hangAt;i++) await new Promise(resolve=>setImmediate(resolve));
    assert.equal(f.calls.injections.length,hangAt);
    assert.equal((await f.sandbox.poll()).busy,true);
    const heartbeatCount=()=>reports.filter(r=>r.type==='heartbeat').length;
    const waitForHeartbeats=async expected=>{
      for(let i=0;i<100&&heartbeatCount()<expected;i++)await new Promise(resolve=>setImmediate(resolve));
      assert.equal(heartbeatCount(),expected);
    };
    await waitForHeartbeats(1);
    assert.equal(reports.filter(r=>r.job_id===job.id).length,0,'busy heartbeat cannot flush the interrupted-action placeholder');
    f.fireDeadline();
    const result=await pending;
    assert.equal(result.status,'needs_review');
    assert.match(result.message,['start','continue'].includes(action)?/delivery.*unconfirmed/i:/read-only.*timed out/i);
    assert.equal(f.state.pendingReport,null);
    assert.equal(f.deadlines.size,0,'deadline timer cleaned up');
    await waitForHeartbeats(2);
    assert.equal((await f.sandbox.poll()).idle,true);
    await waitForHeartbeats(3);
    assert.equal(reports.filter(r=>r.job_id===job.id).length,1);
    f.releaseScript();
    for(let i=0;i<20;i++) await Promise.resolve();
    assert.equal(reports.filter(r=>r.job_id===job.id).length,1,'late read does not resend or overwrite timeout report');
  });
}

test('read-only deadline identifies the outstanding Chrome operation',async()=>{
  for(const [hangAt,operation] of [[1,'main driver injection'],
    [2,'main driver result'],[3,'context inspection (main returned no message roles)']]) {
    const f=fixture([{id:21,url:CHAT}],{hangAt,driverResults:[{
      status:'read',chat_url:CHAT,page_state:{user_messages:0,assistant_messages:0},
      message:'The conversation text is not readable on this page',
    }]});
    const pending=f.sandbox.runDriver('page-driver.js',{id:21,url:CHAT},
      {action:'read',chat_url:CHAT});
    for(let i=0;i<100 && f.calls.injections.length<hangAt;i++) await new Promise(resolve=>setImmediate(resolve));
    assert.equal(f.calls.injections.length,hangAt);
    f.fireDeadline();
    await assert.rejects(pending,error=>{
      assert.match(error.message,/Read-only browser inspection timed out; no prompt submitted/);
      assert.ok(error.message.includes(operation),error.message);
      return true;
    });
    f.releaseScript();
  }
});

test('all Chrome calls are bounded; send timeouts preserve unknown delivery and release polling',async()=>{
  for(const action of ['probe','start','continue']) {
    const f=fixture([{id:21,url:CHAT}],{hangAt:1});
    const pending=f.sandbox.runDriver('page-driver.js',{id:21},{action,chat_url:CHAT});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(f.deadlines.size,1);
    assert.ok(f.calls.delays.includes(action==='probe'?180000:900000));
    f.fireDeadline();
    await assert.rejects(pending,action==='probe'?/read-only.*timed out/i:/delivery.*unconfirmed/i);
    assert.equal(f.deadlines.size,0);
    f.releaseScript();
  }
});



test('book Stop waits for a committed ChatGPT host before injecting through poll and reporting',async()=>{
  const job={action:'book_stop',id:'book-stop-committed-host',
    chat_url:CHAT,after_job_id:'6ed884fe-1026-4728-2017-d6c47282017a'};
  const reports=[];
  let delivered=false;
  const f=fixture([],{tabUrls:['about:blank',CHAT],enforceHostPermissions:true,
    driverResults:[{status:'stopped',chat_url:CHAT,message:'Exact book turn stopped in ChatGPT UI'}],
    state:{config:{url:'https://relay.example',token:'x'.repeat(32),deviceId:'desktop',enabled:true}},
    fetch:async(url,options)=>({ok:true,json:async()=>{
      if(url.includes('/device/poll')){const next=delivered?null:job;delivered=true;return {job:next};}
      reports.push(JSON.parse(options.body));return {ok:true};
    }}),
  });
  f.sandbox.runningVersion=async()=>({update_state:'current'});
  const result=await f.sandbox.poll();
  assert.equal(result.status,'stopped','never inject into a transient off-host document');
  assert.deepEqual(f.calls.created.map(t=>t.url),[CHAT]);
  assert.deepEqual(f.calls.injections,[100,100],'only one Stop observation, no resend');
  assert.equal(reports.filter(r=>r.job_id===job.id).length,1);
  assert.equal(reports.find(r=>r.job_id===job.id).status,'stopped');
});

test('injection denial reports current tab categories without disclosing redirected URLs or resending',async()=>{
  for(const [redirectUrl,removeOnFailure,expected] of [
    ['https://external.example/private?token=secret#private',false,'tab origin=external, status=complete'],
    [CHAT+'?token=secret#private',false,'tab origin=chatgpt, status=complete'],
    [null,true,'tab unavailable'],
  ]) {
    const reports=[];
    const job={action:'book_stop',id:'stop-injection-denied',chat_url:CHAT};
    const f=fixture([{id:21,url:CHAT}],{injectionFailure:true,redirectUrl,removeOnFailure,
      state:{config:{url:'https://relay.example',token:'fixture',deviceId:'desktop',enabled:true}},
      fetch:async(url,options)=>({ok:true,json:async()=>{
        if(url.includes('/device/poll')) return {job};
        reports.push(JSON.parse(options.body));return {ok:true};
      }}),
    });
    f.sandbox.runningVersion=async()=>({update_state:'current'});
    assert.equal((await f.sandbox.poll()).status,'needs_review');
    const report=reports.find(r=>r.job_id===job.id);
    assert.ok(report.message.includes(expected),report.message);
    assert.match(report.message,/Cannot access contents/);
    assert.doesNotMatch(report.message,/secret|external\.example|\/private|token=/);
    assert.deepEqual(f.calls.injections,[21],'one denied injection; no send or retry');
    assert.deepEqual(f.calls.created,[]);
  }
});

test('private book Stop reuses or reopens only its exact conversation without sending a prompt',async()=>{
  const id='6ed884fe-1026-4728-2017-d6c47282017a';
  const job={action:'book_stop',chat_url:CHAT,after_job_id:id};
  const f=fixture([{id:19,url:OTHER},{id:21,url:CHAT}],{driverResults:[
    {status:'stopped',chat_url:CHAT,message:'Exact book turn stopped in ChatGPT UI'}]});
  const result=await f.execute(job);
  assert.equal(result.status,'stopped');
  assert.deepEqual(f.calls.created,[]);
  assert.deepEqual(f.calls.updated,[]);
  assert.deepEqual(f.calls.injections,[21,21]);
  const missing=fixture([{id:19,url:OTHER}],{driverResults:[{status:'stopped',chat_url:CHAT}]});
  assert.equal((await missing.execute(job)).status,'stopped');
  assert.equal(missing.calls.created.length,1);
  assert.equal(missing.calls.created[0].url,CHAT);
  assert.deepEqual(missing.calls.injections,[100,100]);
  assert.deepEqual(missing.calls.updated,[],'unrelated conversation remains untouched');
  const ambiguous=fixture([{id:19,url:CHAT},{id:21,url:CHAT}]);
  assert.equal((await ambiguous.execute(job)).status,'blocked');
  assert.deepEqual(ambiguous.calls.injections,[]);
});
test('continue reuses matching open ChatGPT conversation and focuses its window',async()=>{
  const f=fixture([{id:21,url:CHAT+'/'}]);
  const result=await f.execute({action:'continue',chat_url:CHAT,prompt:'Continue the work',effort:'auto'});
  assert.equal(result.status,'sent');
  assert.deepEqual(f.calls.created,[]);
  assert.deepEqual(f.calls.updated,[{id:21,active:true}]);
  assert.deepEqual(f.calls.windows,[{id:1,focused:true}]);
  assert.deepEqual(f.calls.reloads,[],'never reload: it can leave ChatGPT stuck mid-answer');
  assert.deepEqual(f.calls.injections,[21,21]);
});

test('continue opens target conversation without navigating an unrelated open chat',async()=>{
  const f=fixture([{id:19,url:OTHER}]);
  const result=await f.execute({action:'continue',chat_url:CHAT,prompt:'Continue the work',effort:'auto'});
  assert.equal(result.status,'sent');
  assert.deepEqual(f.calls.updated,[]);
  assert.equal(f.calls.created.length,1);
  assert.equal(f.calls.created[0].url,CHAT);
  assert.deepEqual(f.calls.injections,[100,100]);
});

test('start and continue wait a varied few seconds after opening or focusing a chat',async()=>{
  for(const [random,expected] of [[0,1500],[0.5,2500],[0.9999,3500]]) {
    const f=fixture([{id:21,url:CHAT}],{random});
    await f.execute({action:'continue',chat_url:CHAT,prompt:'Continue'});
    assert.deepEqual(f.calls.delays.filter(ms=>ms<180000),[expected]);
    assert.deepEqual(f.calls.backgroundTimeouts,[4000],'the read-only snapshot deadline is background-only');
  }
  const f=fixture([],{random:0.5});
  await f.execute({action:'start',prompt:'New conversation'});
  assert.deepEqual(f.calls.delays.filter(ms=>ms<180000),[2500]);
  assert.deepEqual(f.calls.backgroundTimeouts,[4000],'snapshot timeout is not a task wait');
});

test('open-only reuses existing conversation and never touches composer or Send button',async()=>{
  const f=fixture([{id:21,url:CHAT}]);
  const result=await f.execute({action:'open',chat_url:CHAT,id:'open-job-1'});
  assert.equal(result.status,'opened');
  assert.equal(result.chat_url,CHAT);
  assert.deepEqual(f.calls.created,[]);
  assert.deepEqual(f.calls.updated,[{id:21,active:true}]);
  assert.deepEqual(f.calls.injections,[],'open-only must not inject page driver');
});

test('open-only creates target tab if absent and never submits a prompt',async()=>{
  const f=fixture([{id:10,url:OTHER}]);
  const result=await f.execute({action:'open',chat_url:CHAT,id:'open-job-2'});
  assert.equal(result.status,'opened');
  assert.equal(f.calls.created.length,1);
  assert.equal(f.calls.created[0].url,CHAT);
  assert.deepEqual(f.calls.injections,[]);
});

test('a URL outside ChatGPT is rejected before browser tab access',async()=>{
  const f=fixture([{id:19,url:OTHER}]);
  await assert.rejects(()=>f.execute({action:'continue',chat_url:'https://example.com/c/abc',prompt:'x'}),/Invalid ChatGPT conversation URL/);
  assert.deepEqual(f.calls.created,[]);
  assert.deepEqual(f.calls.updated,[]);
});

test('start continues to create a new chat',async()=>{
  const f=fixture([{id:21,url:CHAT}]);
  await f.execute({action:'start',prompt:'New conversation',effort:'auto'});
  assert.equal(f.calls.created[0].url,'https://chatgpt.com/');
  assert.deepEqual(f.calls.updated,[]);
  assert.deepEqual(f.calls.windows,[{id:3,focused:true}]);
});

test('slow ChatGPT tab still loads after a simulated 70-second navigation',async()=>{
  const f=fixture([{id:50,url:CHAT,status:'loading'}],{slowLoadReads:350,instantTimers:true});
  await f.awaitTab(50);
  assert.ok(f.getReads()>50,'must wait past the old 10-second window');
});

test('a ChatGPT page that never finishes loading still proceeds after 30 seconds',async()=>{
  const f=fixture([{id:51,url:CHAT,status:'loading'}],{slowLoadReads:10_000,instantTimers:true});
  await f.awaitTab(51);
  assert.ok(f.getReads()>150 && f.getReads()<200,'goes on once the chatgpt.com page is committed');
});

test('a tab that never reaches chatgpt.com fails after 90 seconds',async()=>{
  const f=fixture([{id:52,url:'about:blank',status:'loading'}],{slowLoadReads:10_000,instantTimers:true,loadingUrl:'about:blank'});
  await assert.rejects(()=>f.awaitTab(52),/did not open within 90 seconds/);
});

const HOME='https://chatgpt.com/';
test('start reuses an already open empty New chat tab after a read-only composer probe',async()=>{
  const f=fixture([{id:30,url:CHAT},{id:31,url:HOME}]);
  const result=await f.execute({action:'start',prompt:'New conversation',effort:'auto'});
  assert.equal(result.status,'sent');
  assert.deepEqual(f.calls.created,[]);
  assert.deepEqual(f.calls.updated,[{id:31,active:true}]);
  assert.deepEqual(f.calls.injections,[31,31,31,31],'one read-only probe, then one send');
});

test('start tries one fresh tab when a reused New chat develops a draft after probing',async()=>{
  const f=fixture([{id:32,url:HOME}],{random:0.5,driverResults:[
    {status:'blocked',reason:'draft',message:'An unsent draft already exists; not overwriting it'},
    {status:'sent',chat_url:CHAT,message:'New chat created via Send button.'}]});
  const result=await f.execute({action:'start',prompt:'New conversation',effort:'auto'});
  assert.equal(result.status,'sent');
  assert.equal(f.calls.created.length,1);
  assert.equal(f.calls.created[0].url,HOME);
  assert.deepEqual(f.calls.injections,[32,32,32,32,100,100]);
  assert.deepEqual(f.calls.delays.filter(ms=>ms<180000),[5000,2500,2500]);
  assert.deepEqual(f.calls.backgroundTimeouts,[4000],'snapshot timeout does not block the new-chat path');
});

test('start probes only the newest home tab and creates fresh when it is unsafe',async()=>{
  const f=fixture([{id:33,url:HOME},{id:32,url:HOME}],{
    probeByTab:{
      32:{draft:true,answering:false},
      33:{draft:false,answering:false},
    },
  });
  const result=await f.execute({action:'start',prompt:'New conversation',effort:'auto'});
  assert.equal(result.status,'sent');
  assert.equal(f.calls.created.length,1);
  assert.equal(f.calls.created[0].url,HOME);
  assert.deepEqual(f.calls.updated,[],'older safe tabs are not focused when the newest tab is unsafe');
  assert.equal(f.calls.removed,undefined,'existing tabs and drafts remain untouched');
  assert.deepEqual(f.calls.injections,[32,32,100,100],'one bounded probe then one fresh-tab send');
});

test('a stalled home-tab probe times out quickly and sends once in a fresh tab',async()=>{
  const f=fixture([{id:32,url:HOME}],{hangAt:2,random:0.5});
  const pending=f.execute({action:'start',prompt:'Continue the registered book task'});
  for(let i=0;i<100 && f.deadlines.size===0;i++) await Promise.resolve();
  assert.equal(f.deadlines.size,1,'the read-only probe has one bounded deadline');
  assert.ok(f.calls.delays.includes(5000),'home-tab probe uses a 5-second deadline');
  f.fireDeadline();

  const result=await pending;
  assert.equal(result.status,'sent');
  assert.equal(f.calls.created.length,1);
  assert.equal(f.calls.created[0].url,HOME);
  assert.equal(f.calls.created[0].active,true);
  assert.deepEqual(f.calls.updated,[],'the slow existing tab is never focused');
  assert.equal(f.calls.removed,undefined,'the existing tab is never closed');
  assert.deepEqual(f.calls.injections,[32,32,100,100],
    'one timed-out read-only probe and exactly one fresh-tab send');
  assert.deepEqual(f.calls.driverActions,['start'],'only the fresh tab receives the Send action');
  assert.equal(f.deadlines.size,0,'probe timeout is cleaned up');

  // A late read-only probe may finish after timeout, but cannot create or send again.
  f.releaseScript();
  for(let i=0;i<20;i++) await Promise.resolve();
  assert.deepEqual(f.calls.driverActions,['start']);
  assert.equal(f.calls.created.length,1);
});

test('start opens a fresh tab when existing home tabs contain drafts, active replies or unreadable state',async()=>{
  const f=fixture([
    {id:32,url:HOME},{id:33,url:HOME},{id:34,url:HOME},
  ],{
    probeByTab:{
      32:{draft:true,answering:false},
      33:{draft:false,answering:true},
      34:{draft:'unreadable',answering:false},
    },
  });
  const result=await f.execute({action:'start',prompt:'Do not overwrite existing tabs'});
  assert.equal(result.status,'sent');
  assert.equal(f.calls.created.length,1);
  assert.equal(f.calls.created[0].url,HOME);
  assert.equal(f.calls.created[0].active,true);
  assert.deepEqual(f.calls.updated,[],'existing tabs are not focused or reused');
  assert.equal(f.calls.removed,undefined,'existing tabs are never closed');
  assert.deepEqual(f.calls.injections,[34,34,100,100],
    'only the newest home tab is probed; Send targets the new tab');
});

test('each start opens its own fresh tab when every existing home tab has a draft',async()=>{
  const f=fixture([{id:32,url:HOME}],{
    probeByTab:{
      32:{draft:true,answering:false},
      100:{draft:true,answering:false},
    },
    driverResults:[
      {status:'blocked',reason:'draft',message:'An unsent draft already exists; not overwriting it'},
    ],
  });
  const first=await f.execute({action:'start',prompt:'First task'});
  assert.equal(first.status,'blocked','the draft in the first new tab is preserved');
  assert.equal(f.calls.created.length,1);
  const second=await f.execute({action:'start',prompt:'Second task'});
  assert.equal(second.status,'sent');
  assert.equal(f.calls.created.length,2);
  for(const tab of f.calls.created) {
    assert.equal(tab.url,HOME);
    assert.equal(tab.active,true);
  }
  assert.deepEqual(f.calls.updated,[],'existing draft tabs are not reused');
  assert.equal(f.calls.removed,undefined,'existing draft tabs are not closed');
});

test('Frame 0 removed after Send is recovered only from a matching read-only job marker',async()=>{
  const f=fixture([{id:36,url:CHAT}],{frameRemovedOnce:true,recoveryEvidence:{
    status:'read',chat_url:CHAT,delivery_evidence:'sent',evidence_kind:'user_message_marker'}});
  const job='6ed884fe-1026-4728-2017-d6c47282017a';
  const result=await f.execute({id:job,action:'continue',chat_url:CHAT,prompt:'Do once'});
  assert.equal(result.status,'sent');
  assert.match(result.message,/no retry/);
  assert.deepEqual(f.calls.injections,[36,36,36,36],
    'one send attempt and one read-only recovery, no additional send');
  assert.deepEqual(f.calls.created,[]);
});

test('Frame 0 removed with an unreadable or mismatched conversation remains unknown, never retried',async()=>{
  for(const evidence of [
    {status:'read',chat_url:CHAT,delivery_evidence:'unknown'},
    {status:'read',chat_url:OTHER,delivery_evidence:'sent',evidence_kind:'user_message_marker'}
  ]) {
    const f=fixture([{id:37,url:CHAT}],{frameRemovedOnce:true,recoveryEvidence:evidence});
    await assert.rejects(()=>f.execute({id:'6ed884fe-1026-4728-2017-d6c47282017a',
      action:'continue',chat_url:CHAT,prompt:'Do once'}),/Frame 0 was removed/);
    assert.deepEqual(f.calls.injections,[37,37,37,37]);
  }
});

test('a queued reconcile job performs no Send and forwards only boolean evidence',async()=>{
  const f=fixture([{id:38,url:CHAT}],{recoveryEvidence:{status:'read',chat_url:CHAT,
    delivery_evidence:'sent',evidence_kind:'user_message_marker',execution_evidence:'page_completed'}});
  const out=await f.execute({action:'reconcile',chat_url:CHAT,
    verify_job_id:'6ed884fe-1026-4728-2017-d6c47282017a'});
  assert.equal(out.status,'read');
  assert.equal(out.delivery_evidence,'sent');
  assert.equal(out.evidence_kind,'user_message_marker');
  assert.equal(out.execution_evidence,'page_completed');
  assert.deepEqual(f.calls.injections,[38,38]);
  assert.deepEqual(f.calls.created,[]);
  assert.deepEqual(f.calls.updated,[],'read-only reconcile never activates the old conversation tab');
  assert.deepEqual(f.calls.windows,[],'read-only reconcile never changes the focused window');
});

test('exact URL reconcile never opens or focuses a missing retired tab',async()=>{
  const f=fixture([{id:39,url:OTHER}],{recoveryEvidence:{status:'read',chat_url:CHAT,
    delivery_evidence:'sent',evidence_kind:'user_message_marker',execution_evidence:'page_completed'}});
  const out=await f.execute({action:'reconcile',chat_url:CHAT,
    verify_job_id:'6ed884fe-1026-4728-2017-d6c47282017a'});
  assert.equal(out.status,'read');
  assert.equal(out.chat_url,null);
  assert.equal(out.delivery_evidence,'unknown');
  assert.deepEqual(f.calls.created,[]);
  assert.deepEqual(f.calls.updated,[]);
  assert.deepEqual(f.calls.windows,[]);
  assert.deepEqual(f.calls.injections,[]);
});

test('unknown start without URL reconciles only a unique exact marker in already-open Chrome tabs',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'launcher-no-url-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const marker=url=>({status:'read',chat_url:url,delivery_evidence:'sent',
    evidence_kind:'user_message_marker',execution_evidence:'page_completed'});
  for(const [name,matches,unreadable,delivered] of [
    ['single',[17],null,true],['missing',[],null,false],
    ['ambiguous',[17,18],null,false],['unreadable',[17],18,false],
    ['unreadable-no-match',[],18,false],
  ]) {
    const q=new FileQueue(join(dir,name+'.json'),{desktop:'test-'+'x'.repeat(32)});
    await q.initialize();
    const original=await q.enqueue({action:'start',prompt:'Original only — do not send twice'});
    await q.claim('desktop');
    await q.report('desktop',{job_id:original.id,status:'needs_review',
      message:'Frame removed after Send'});
    const probe=await q.reconcile(original.id,'probe-'+name);
    const job=await q.claim('desktop');
    assert.equal(job.action,'reconcile');
    assert.equal(job.chat_url,null);
    assert.equal(job.prompt,null);
    const f=fixture([{id:17,url:CHAT},{id:18,url:OTHER},
      {id:19,url:'https://example.com/c/unrelated'}],{
      unreadableTab:unreadable,recoveryByTab:{
        17:matches.includes(17)?marker(CHAT):{status:'read',delivery_evidence:'unknown'},
        18:matches.includes(18)?marker(OTHER):{status:'read',delivery_evidence:'unknown'},
      },
    });
    const result=await f.execute(job);
    await q.report('desktop',{job_id:probe.id,...result});
    const source=q.status(original.id);
    assert.equal(source.status,delivered?'sent':'needs_review',name);
    assert.equal(source.result_chat_url,delivered?CHAT:null,name);
    assert.equal((await q.reconcile(original.id,'probe-'+name)).id,probe.id,
      'same read-only request stays idempotent after URL recovery');
    assert.equal(source.model_status,undefined,'page proof does not invent model DONE');
    assert.equal(!!source.page_completed_at,delivered,name);
    assert.deepEqual(f.calls.created,[],'no new tab');
    assert.deepEqual(f.calls.updated,[],'never focus or navigate tabs');
    assert.deepEqual(f.calls.injections,[17,17,18,18],'only existing ChatGPT chats inspected');
    assert.deepEqual(f.calls.verifyJobs,[original.id,original.id],'same exact job marker');
    assert.equal(JSON.stringify(result).includes('Original only'),false);
  }
});

test('truncated reconciliation scan never claims a unique marker outside the inspected subset',async()=>{
  const marker=url=>({status:'read',chat_url:url,delivery_evidence:'sent',
    evidence_kind:'user_message_marker',execution_evidence:'page_completed'});
  const tabs=Array.from({length:14},(_,index)=>({
    id:index+1,url:index===13||index===0?OTHER:CHAT,lastAccessed:index+1,
  }));
  const f=fixture(tabs,{recoveryByTab:{
    14:marker(OTHER),
    1:marker(OTHER),
  }});
  const result=await f.execute({action:'reconcile',verify_job_id:'mayak-original-start'});
  assert.equal(result.status,'read');
  assert.equal(result.delivery_evidence,'unknown');
  assert.equal(result.chat_url,null);
  assert.match(result.message,/scan truncated/);
  assert.equal(f.calls.verifyJobs.length,12,'only twelve most recently accessed conversations are inspected');
  assert.ok(f.calls.verifyJobs.every(id=>id==='mayak-original-start'));
  assert.equal(f.calls.injections.length,24,'one bounded read-only driver call per inspected tab');
  assert.deepEqual(f.calls.created,[],'no new chat');
  assert.deepEqual(f.calls.updated,[],'no old tab is focused or navigated');
  assert.equal(f.calls.driverActions.length,12);
  assert.ok(f.calls.driverActions.every(action=>action==='reconcile'));
});

test('one stalled reconciliation probe stops the scan within five seconds and keeps delivery unknown',async()=>{
  const f=fixture([
    {id:17,url:CHAT,lastAccessed:1},
    {id:18,url:OTHER,lastAccessed:2},
  ],{
    hangAt:2,
    recoveryByTab:{17:{status:'read',chat_url:CHAT,delivery_evidence:'sent',
      evidence_kind:'user_message_marker',execution_evidence:'page_completed'}},
  });
  const pending=f.execute({action:'reconcile',verify_job_id:'mayak-original-start'});
  for(let i=0;i<100 && f.deadlines.size===0;i++) await Promise.resolve();
  assert.equal(f.deadlines.size,1,'a single read-only probe has one deadline');
  assert.ok(f.calls.delays.includes(5000),'reconciliation probes are bounded to five seconds');
  f.fireDeadline();
  const result=await pending;
  assert.equal(result.delivery_evidence,'unknown');
  assert.equal(result.chat_url,null);
  assert.match(result.message,/scan incomplete/);
  assert.deepEqual(f.calls.injections,[18,18],'the scan stops on the first stalled newest tab');
  assert.deepEqual(f.calls.created,[]);
  assert.deepEqual(f.calls.updated,[]);
  assert.deepEqual(f.calls.driverActions||[],[],'a timed-out script never yields positive evidence');
  f.releaseScript();
  for(let i=0;i<20;i++) await Promise.resolve();
  assert.deepEqual(f.calls.injections,[18,18],'late script completion does not resume a stale scan');
});

test('read reuses the conversation tab and passes the reply through',async()=>{
  const f=fixture([{id:33,url:CHAT}],{driverResults:[
    {status:'read',chat_url:CHAT,reply_text:'PONG',reply_generating:false,message:'Last ChatGPT reply read'}]});
  const result=await f.execute({action:'read',chat_url:CHAT,id:'read-1'});
  assert.equal(result.status,'read');
  assert.equal(result.reply_text,'PONG');
  assert.equal(result.reply_generating,false);
  assert.deepEqual(f.calls.created,[]);
});

test('open-only never reloads or probes the tab',async()=>{
  const f=fixture([{id:35,url:CHAT}]);
  await f.execute({action:'open',chat_url:CHAT,id:'open-3'});
  assert.deepEqual(f.calls.reloads,[]);
  assert.deepEqual(f.calls.injections,[]);
});


test('retired book finalization does not enqueue Relay tab cleanup',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'launcher-retired-close-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const q=new FileQueue(join(dir,'queue.json'),{desktop:'test-'+'x'.repeat(32)});
  await q.initialize();
  const original=await q.enqueue({action:'start',prompt:'Read this book',
    slack_thread_url:'https://example.slack.com/archives/C0123456789/p1234567890123456',
    book:{books:[{ingestion_id:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',title:'Retired tab test book'}],continuation_prompt:'Continue'}});
  const started=await q.claim('desktop');
  await q.report('desktop',{job_id:started.id,status:'sent',chat_url:CHAT});
  await q.bookActivity({book_task_id:original.job_id,state:'finalized',next_action:'done'});
  await q.tick();
  assert.equal(await q.claim('desktop'),null,'finalization must not reserve the browser executor for cleanup');
  await assert.rejects(q.enqueue({action:'close',chat_url:CHAT,device_id:'desktop'}),/Invalid action/);
  const saved=JSON.parse(await readFile(q.file,'utf8'));
  assert.equal(saved.jobs.some(job=>job.action==='close'),false);
  assert.equal(typeof q.closeRetiredBookChats,'undefined');
  return;
  const reports=[];
  const f=fixture([{id:21,url:CHAT}],{injectionFailure:true,
    state:{config:{url:'https://relay.example',token:'fixture',deviceId:'desktop',enabled:true}},
    fetch:async(url,options)=>({ok:true,json:async()=>{
      if(url.includes('/device/poll'))return {job:await q.claim('desktop')};
      const body=JSON.parse(options.body);
      if(body.job_id){reports.push(body);await q.report('desktop',body);}
      return {ok:true};
    }}),
  });
  f.sandbox.runningVersion=async()=>({update_state:'current'});
  const out=await f.sandbox.poll();
  assert.equal(out.status,'blocked');
  assert.match(out.message,/inspection failed: Cannot access contents/);
  assert.equal(q.status(out.job_id).status,'blocked');
  assert.deepEqual(f.calls.injections,[21],'one exact-tab read-only probe');
  assert.equal(f.calls.removed,undefined,'unverified draft or answering state forbids closing');
  assert.equal(reports.length,1);
  await q.closeRetiredBookChats();
  assert.equal(await q.claim('desktop'),null,'same permanently unreadable retired tab must not monopolize Chrome');
});

test('Relay-facing execute refuses close; cleanup is not a server action',async()=>{
  const f=fixture([{id:40,url:CHAT},{id:41,url:OTHER}]);
  await assert.rejects(f.execute({action:'close',chat_url:CHAT,id:'close-1'}),/Unsupported browser action/);
  assert.equal(f.calls.removed,undefined,'the Relay task executor cannot close tabs');
});

test('book tabs join one named group in each Chrome window, including subsequent launches',async()=>{
  const f=fixture();
  const first=await f.sandbox.openChatTab({action:'start',book_task_id:'book-one'},{fresh:true});
  const second=await f.sandbox.openChatTab({action:'start',book_task_id:'book-two'},{fresh:true});
  assert.equal(first.id,100);
  assert.equal(second.id,101);
  assert.equal(f.groups.length,1,'one group is reused in the same Chrome window');
  assert.equal(f.groups[0].title,'Импорт книг');
  assert.equal(f.groups[0].color,'green');
  assert.equal(f.groups[0].windowId,3);
  assert.deepEqual([...f.tabs.values()].map(tab=>tab.groupId),[f.groups[0].id,f.groups[0].id]);
  assert.equal(f.calls.groupCreated.length,1);
  assert.equal(f.calls.grouped.length,2);
});

test('reused goal conversations join the goal group derived from goal_id',async()=>{
  const f=fixture([{id:21,url:CHAT}]);
  const job={action:'continue',chat_url:CHAT,goal_id:'rkb-comments',goal_lane_id:'comments'};
  const reused=await f.sandbox.openChatTab(job);
  assert.equal(reused.reused,true);
  assert.equal(f.calls.created.length,0,'reuse does not create another tab');
  assert.equal(f.groups.length,1);
  assert.equal(f.groups[0].title,'RKB Comments');
  assert.equal(f.tabs.get(21).groupId,f.groups[0].id);
  assert.deepEqual(f.calls.updated,[{id:21,active:true}]);
});

test('different persistent goals get distinct named groups within the same window',async()=>{
  const f=fixture();
  await f.sandbox.openChatTab({action:'start',goal_id:'rkb-comments',goal_lane_id:'comments'},{fresh:true});
  await f.sandbox.openChatTab({action:'start',goal_id:'goal-memory-mcp',goal_lane_id:'main'},{fresh:true});
  assert.deepEqual(f.groups.map(group=>group.title),['RKB Comments','Goal Memory MCP']);
  assert.equal(new Set([...f.tabs.values()].map(tab=>tab.groupId)).size,2);
  assert.notEqual(f.groups[0].color,f.groups[1].color);
});

const THIRD='https://chatgpt.com/c/99999999-8888-7777-6666-555555555555';

test('third delivered goal window queues detached cleanup and closes only the oldest tab in that goal group',async()=>{
  const now=Date.now();
  const goalId='research-goal';
  const goalGroup={id:500,windowId:3,title:'Research Goal',color:'blue'};
  const otherGroup={id:501,windowId:3,title:'Other Goal',color:'red'};
  const f=fixture([
    {id:40,url:CHAT,active:false,lastAccessed:now-8*60*60*1000,groupId:500},
    {id:41,url:OTHER,active:false,lastAccessed:now-4*60*60*1000,groupId:500},
    {id:50,url:'https://chatgpt.com/c/22222222-3333-4444-5555-666666666666',
      active:false,lastAccessed:now-9*60*60*1000,groupId:501},
    {id:51,url:'https://chatgpt.com/c/33333333-4444-5555-6666-777777777777',
      active:false,lastAccessed:now-7*60*60*1000,groupId:501},
    {id:52,url:'https://chatgpt.com/c/44444444-5555-6666-7777-888888888888',
      active:false,lastAccessed:now-6*60*60*1000,groupId:501},
  ],{
    groups:[goalGroup,otherGroup],
    navigateOnSend:true,
    hangAt:4,
    releaseValue:[{result:{draft:false,answering:false}}],
    driverResults:[{status:'sent',chat_url:THIRD,message:'goal window delivered'}],
    state:{config:{url:'https://relay.example',token:'device',deviceId:'desktop',enabled:true}},
    fetch:async(url,options)=>({ok:true,json:async()=>{
      if(url.includes('/device/poll')) {
        const job={id:'11111111-2222-4333-8444-555555555555',action:'start',
          goal_id:goalId,goal_lane_id:'main',prompt:'Run the next goal window'};
        return {jobs:[job],job,reason:'job_claimed'};
      }
      return {ok:true};
    }}),
  });
  f.sandbox.runningVersion=async()=>({update_state:'current'});
  const result=await f.sandbox.poll();
  assert.equal(result.status,'sent');
  await waitFor(()=>f.calls.injections.length===4,
    'the detached cleanup may begin after the browser job has already returned');
  assert.deepEqual(f.calls.removed||[],[],
    'execute and delivery reporting do not wait for the background probe/removal');
  f.releaseScript();
  await waitFor(()=>f.calls.removed?.length===1);
  assert.deepEqual(f.calls.removed,[40],'oldest safe tab in the matching goal group is closed');
  assert.ok(f.tabs.has(41),'the second goal tab remains open');
  assert.ok(f.tabs.has(100),'the newly delivered third goal tab remains open');
  assert.ok(f.tabs.has(50)&&f.tabs.has(51)&&f.tabs.has(52),
    'a different goal group is not touched');
});

test('goal cleanup skips an unsafe oldest conversation and closes the next oldest safe one',async()=>{
  const now=Date.now();
  const f=fixture([
    {id:60,url:CHAT,active:false,lastAccessed:now-8*60*60*1000,groupId:600},
    {id:61,url:OTHER,active:false,lastAccessed:now-4*60*60*1000,groupId:600},
  ],{
    groups:[{id:600,windowId:3,title:'Research Goal',color:'blue'}],
    navigateOnSend:true,
    driverResults:[{status:'sent',chat_url:THIRD,message:'goal window delivered'}],
    probeByTab:{
      60:{draft:true,answering:false},
      61:{draft:false,answering:false},
    },
    state:{config:{url:'https://relay.example',token:'device',deviceId:'desktop',enabled:true}},
    fetch:async(url)=>({ok:true,json:async()=>url.includes('/device/poll')?{
      job:{id:'22222222-3333-4444-8555-666666666666',action:'start',
        goal_id:'research-goal',goal_lane_id:'main',prompt:'Run the next goal window'},
      jobs:[{id:'22222222-3333-4444-8555-666666666666',action:'start',
        goal_id:'research-goal',goal_lane_id:'main',prompt:'Run the next goal window'}],
      reason:'job_claimed',
    }:{ok:true}}),
  });
  f.sandbox.runningVersion=async()=>({update_state:'current'});
  await f.sandbox.poll();
  await waitFor(()=>f.calls.removed?.length===1);
  assert.deepEqual(f.calls.removed,[61]);
  assert.ok(f.tabs.has(60),'the draft-bearing oldest conversation is preserved');
  assert.ok(f.tabs.has(100),'the current goal window is preserved');
});

test('goal cleanup yields while a queue poll is active and does not hold the queue lock',async()=>{
  let resolvePoll, pollRequested=false;
  const now=Date.now();
  const f=fixture([
    {id:70,url:CHAT,active:false,lastAccessed:now-8*60*60*1000,groupId:700},
    {id:71,url:OTHER,active:false,lastAccessed:now-4*60*60*1000,groupId:700},
    {id:72,url:THIRD,active:true,lastAccessed:now-1000,groupId:700},
  ],{
    groups:[{id:700,windowId:3,title:'Research Goal',color:'blue'}],
    hangAt:2,
    state:{launcherGoalTabCleanup:['research-goal'],
      config:{url:'https://relay.example',token:'device',deviceId:'desktop',enabled:true}},
    fetch:async(url)=>url.includes('/device/poll')?new Promise(resolve=>{
      pollRequested=true;
      resolvePoll=()=>resolve({ok:true,json:async()=>({job:null,jobs:[],reason:'device_has_claimed_job'})});
    }):({ok:true,json:async()=>({ok:true})}),
  });
  f.sandbox.runningVersion=async()=>({update_state:'current'});
  const cleanup=f.sandbox.closePendingGoalTabsWhenIdle();
  await waitFor(()=>f.calls.injections.length===2);
  const poll=f.sandbox.poll();
  await waitFor(()=>pollRequested);
  f.releaseScript();
  await cleanup;
  assert.deepEqual(f.calls.removed||[],[],
    'once ordinary queue polling starts, cleanup abandons the candidate before tabs.remove');
  resolvePoll();
  await poll;
  assert.deepEqual(f.calls.removed||[],[],
    'a non-idle poll does not restart tab cleanup');
});


test('book-group cleanup reduces Import Books to this Chrome profile book slot count without touching other groups',async()=>{
  const now=Date.now();
  const f=fixture([
    {id:1,url:CHAT,active:false,lastAccessed:now-8*60*60*1000,groupId:500},
    {id:2,url:OTHER,active:false,lastAccessed:now-7*60*60*1000,groupId:500},
    {id:3,url:'https://chatgpt.com/c/22222222-3333-4444-5555-666666666666',active:false,lastAccessed:now-6*60*60*1000,groupId:500},
    {id:4,url:'https://chatgpt.com/c/33333333-4444-5555-6666-777777777777',active:false,lastAccessed:now-5*60*60*1000,groupId:500},
    {id:5,url:'https://chatgpt.com/c/44444444-5555-6666-7777-888888888888',active:false,lastAccessed:now-4*60*60*1000,groupId:500},
    {id:6,url:'https://chatgpt.com/c/55555555-6666-7777-8888-999999999999',active:true,lastAccessed:now-1000,groupId:500},
    {id:50,url:'https://chatgpt.com/c/66666666-7777-8888-9999-000000000000',active:false,lastAccessed:now-9*60*60*1000,groupId:501},
  ],{groups:[
    {id:500,windowId:3,title:'Импорт книг',color:'green'},
    {id:501,windowId:3,title:'Other Group',color:'red'},
  ],state:{serverBookSlots:4,launcherBookTabCleanupPending:1}});
  await f.sandbox.closePendingGoalTabsWhenIdle();
  assert.deepEqual(f.calls.removed,[1,2],'only the two oldest safe book tabs are removed');
  assert.equal([3,4,5,6].every(id=>f.tabs.has(id)),true,'four newest stream tabs remain');
  assert.ok(f.tabs.has(50),'tabs outside the Import Books group are untouched');
  assert.equal(f.state.launcherBookTabCleanupPending,0,'satisfied local cleanup marker is cleared');
});

test('book cleanup skips draft and generating tabs but continues to later safe candidates',async()=>{
  const now=Date.now();
  const f=fixture([
    {id:10,url:CHAT,active:false,lastAccessed:now-8*60*60*1000,groupId:600},
    {id:11,url:OTHER,active:false,lastAccessed:now-7*60*60*1000,groupId:600},
    {id:12,url:'https://chatgpt.com/c/22222222-3333-4444-5555-666666666666',active:false,lastAccessed:now-6*60*60*1000,groupId:600},
    {id:13,url:'https://chatgpt.com/c/33333333-4444-5555-6666-777777777777',active:false,lastAccessed:now-5*60*60*1000,groupId:600},
    {id:14,url:'https://chatgpt.com/c/44444444-5555-6666-7777-888888888888',active:true,lastAccessed:now-1000,groupId:600},
  ],{groups:[{id:600,windowId:3,title:'Импорт книг',color:'green'}],probeByTab:{
    10:{draft:true,answering:false},
    11:{draft:false,answering:true},
    12:{draft:false,answering:false},
    13:{draft:false,answering:false},
  },state:{serverBookSlots:3,launcherBookTabCleanupPending:1}});
  await f.sandbox.closePendingGoalTabsWhenIdle();
  assert.deepEqual(f.calls.removed,[12,13]);
  assert.ok(f.tabs.has(10)&&f.tabs.has(11)&&f.tabs.has(14),
    'draft-bearing, generating and active tabs are always preserved');
  assert.equal(f.state.launcherBookTabCleanupPending,0);
});


test('book group counts inactive New chat tabs toward the slot cap',async()=>{
  const now=Date.now();
  const f=fixture([
    {id:40,url:'https://chatgpt.com/',active:false,lastAccessed:now-8*60*60*1000,groupId:900},
    {id:41,url:CHAT,active:false,lastAccessed:now-7*60*60*1000,groupId:900},
    {id:42,url:OTHER,active:true,lastAccessed:now-1000,groupId:900},
  ],{groups:[{id:900,windowId:3,title:'Импорт книг',color:'green'}],
    state:{serverBookSlots:2,launcherBookTabCleanupPending:1}});
  await f.sandbox.closePendingGoalTabsWhenIdle();
  assert.deepEqual(f.calls.removed,[40],
    'the oldest inactive New chat placeholder counts as one stream tab and can be safely closed');
  assert.ok(f.tabs.has(41)&&f.tabs.has(42));
  assert.equal(f.state.launcherBookTabCleanupPending,0);
});

test('book cleanup defers when stream capacity is unknown and the revision alarm retries locally',async()=>{
  const now=Date.now();
  const f=fixture([
    {id:20,url:CHAT,active:false,lastAccessed:now-8*60*60*1000,groupId:700},
    {id:21,url:OTHER,active:false,lastAccessed:now-7*60*60*1000,groupId:700},
    {id:22,url:THIRD,active:false,lastAccessed:now-6*60*60*1000,groupId:700},
  ],{groups:[{id:700,windowId:3,title:'Импорт книг',color:'green'}],
    state:{launcherBookTabCleanupPending:1}});
  await f.sandbox.closePendingGoalTabsWhenIdle();
  assert.deepEqual(f.calls.removed||[],[],'unknown slot count is never guessed');
  assert.equal(f.state.launcherBookTabCleanupPending,1,'deferred work remains durable');
  f.state.serverBookSlots=2;
  f.calls.alarmListener({name:'chatgpt-mcp-launcher-revision'});
  await waitFor(()=>f.calls.removed?.length===1,'existing local revision alarm retries book housekeeping');
  assert.deepEqual(f.calls.removed,[20]);
  assert.equal(f.state.launcherBookTabCleanupPending,0);
});

test('book cleanup yields when a queue poll starts during its probe without removing a tab',async()=>{
  let resolvePoll,pollRequested=false;
  const now=Date.now();
  const f=fixture([
    {id:30,url:CHAT,active:false,lastAccessed:now-8*60*60*1000,groupId:800},
    {id:31,url:OTHER,active:false,lastAccessed:now-7*60*60*1000,groupId:800},
    {id:32,url:THIRD,active:false,lastAccessed:now-6*60*60*1000,groupId:800},
  ],{groups:[{id:800,windowId:3,title:'Импорт книг',color:'green'}],hangAt:1,
    state:{serverBookSlots:2,launcherBookTabCleanupPending:1,
      config:{url:'https://relay.example',token:'device',deviceId:'fregat',enabled:true}},
    fetch:async(url)=>url.includes('/device/poll')?new Promise(resolve=>{
      pollRequested=true;
      resolvePoll=()=>resolve({ok:true,json:async()=>({job:null,jobs:[],reason:'queue_empty'})});
    }):({ok:true,json:async()=>({ok:true,reported_revision:null})})});
  f.sandbox.runningVersion=async()=>({update_state:'current'});
  const cleanup=f.sandbox.closePendingGoalTabsWhenIdle();
  await waitFor(()=>f.calls.injections.length===1);
  const poll=f.sandbox.poll();
  await waitFor(()=>pollRequested);
  f.releaseScript();
  await cleanup;
  assert.deepEqual(f.calls.removed||[],[],
    'normal queue polling preempts book cleanup before chrome.tabs.remove');
  assert.equal(f.state.launcherBookTabCleanupPending,1,
    'deferred book cleanup remains pending for a later idle interval');
  resolvePoll();
  await poll;
  assert.deepEqual(f.calls.removed||[],[]);
});

test('opening a book conversation enqueues only a local cleanup marker and never probes before delivery completes',async()=>{
  const f=fixture([],{state:{serverBookSlots:4}});
  const tab=await f.sandbox.openChatTab({action:'start',book_task_id:'book-one'},{fresh:true});
  assert.equal(tab.id,100);
  await waitFor(()=>f.state.launcherBookTabCleanupPending===1);
  assert.deepEqual(f.calls.removed||[],[]);
  assert.equal(f.calls.injections.length,0,'opening a tab does not synchronously run cleanup');
});

test('book Stop also groups an already-open book conversation',async()=>{
  const f=fixture([{id:21,url:CHAT}],{driverResults:[{
    status:'stopped',chat_url:CHAT,message:'Book turn stopped',
  }]});
  const result=await f.execute({action:'book_stop',id:'book-stop-group',chat_url:CHAT,book_task_id:'book-one'});
  assert.equal(result.status,'stopped');
  assert.equal(f.groups.length,1);
  assert.equal(f.groups[0].title,'Импорт книг');
  assert.equal(f.tabs.get(21).groupId,f.groups[0].id);
});

test('ordinary ChatGPT tasks remain outside Launcher tab groups',async()=>{
  const f=fixture();
  await f.sandbox.openChatTab({action:'open',chat_url:CHAT},{fresh:true});
  assert.equal(f.groups.length,0);
  assert.equal(f.calls.grouped.length,0);
});

test('a Chrome tab-group API failure never blocks opening the ChatGPT tab',async()=>{
  const f=fixture([],{groupingFailure:true});
  const tab=await f.sandbox.openChatTab({action:'start',book_task_id:'book-one'},{fresh:true});
  assert.equal(tab.id,100);
  assert.equal(f.calls.created.length,1);
  assert.equal(f.groups.length,0);
});

test('older Chrome without the tabGroups API continues to open book tabs normally',async()=>{
  const f=fixture([],{noTabGroupsApi:true});
  const tab=await f.sandbox.openChatTab({action:'start',book_task_id:'book-one'},{fresh:true});
  assert.equal(tab.id,100);
  assert.equal(f.calls.created.length,1);
});

test('refresh_tools opens the plugin settings page, presses once and closes the tab',async()=>{
  const PLUGIN='https://chatgpt.com/settings/plugins-settings/plugin_asdk_app_6ac1800f87d081918bf59ecffa242499';
  const f=fixture([{id:21,url:CHAT}],{driverResults:[{status:'refreshed',message:'Refresh tools pressed and finished'}]});
  const result=await f.execute({action:'refresh_tools',chat_url:PLUGIN,id:'refresh-job'});
  assert.equal(result.status,'refreshed');
  assert.equal(result.chat_url,null);
  assert.deepEqual(f.calls.created.map(c=>c.url),[PLUGIN]);
  assert.deepEqual(f.calls.removed,[100],'only the plugin tab is closed, never a chat');
  await assert.rejects(f.execute({action:'refresh_tools',chat_url:CHAT,id:'bad'}),/plugin settings URL/);
});

test('missing refresh button reports bounded visible labels and path without clicking',async()=>{
  const f=fixture();let clicks=0;
  f.sandbox.location={pathname:'/settings/plugins-settings/plugin_fixture',search:'?private=omitted'};
  const button=(text,visible=true)=>({textContent:text,getClientRects:()=>visible?[{}]:[],
    getAttribute:()=>null,click:()=>clicks++});
  f.sandbox.document={querySelectorAll:()=>[button('Reconnect'),button('hidden-secret',false),
    ...Array.from({length:15},()=>button('x'.repeat(100)))]};
  const result=await f.sandbox.pressRefreshTools();
  assert.equal(result.status,'blocked');assert.equal(clicks,0);
  assert.match(result.message,/Path: \/settings\/plugins-settings\/plugin_fixture/);
  const labels=JSON.parse(result.message.split('visible button labels: ')[1]);
  assert.equal(labels.length,12);assert.equal(labels[0],'Reconnect');
  assert.ok(labels.every(label=>label.length<=60));
  assert.equal(result.message.includes('hidden-secret'),false);
  assert.equal(result.message.includes('private=omitted'),false);
});

test('local stack runs without Relay and report failures do not block later jobs',async()=>{
  const queued=[1,2,3].map(n=>({id:'offline-'+n,action:'read',chat_url:CHAT}));
  const f=fixture([],{state:{config:{enabled:false,url:null,token:null},launcherTaskQueue:queued}});
  const executions=[];
  f.sandbox.execute=async job=>{executions.push(job.id);return {status:'read',chat_url:CHAT};};
  const result=await f.sandbox.poll();
  assert.deepEqual(executions,['offline-1','offline-2','offline-3']);
  assert.equal(result.batch_jobs_completed,3);
  assert.deepEqual(f.state.launcherTaskQueue,[]);
  assert.equal(f.state.pendingReports.length,3,'status receipts are kept locally when Relay is absent');
});

test('a due scheduled task outranks ordinary work already in the local stack',async()=>{
  const due=new Date(Date.now()-1000).toISOString();
  const queued=[
    {id:'ordinary',action:'read',chat_url:CHAT},
    {id:'scheduled-due',action:'read',chat_url:CHAT,scheduled_at:due},
  ];
  const f=fixture([],{state:{config:{enabled:false,url:null,token:null},launcherTaskQueue:queued}});
  const executions=[];
  f.sandbox.execute=async job=>{executions.push(job.id);return {status:'read',chat_url:CHAT};};
  await f.sandbox.poll();
  assert.deepEqual(executions,['scheduled-due','ordinary']);
});

test('a future scheduled task stays local and arms its exact Chrome alarm',async()=>{
  const future=Date.now()+10*60_000;
  const queued=[{id:'later',action:'read',chat_url:CHAT,scheduled_at:new Date(future).toISOString()}];
  const f=fixture([],{state:{config:{enabled:false,url:null,token:null},launcherTaskQueue:queued}});
  let executions=0;
  f.sandbox.execute=async()=>{executions++;return {status:'read',chat_url:CHAT};};
  const result=await f.sandbox.poll();
  assert.equal(executions,0);
  assert.equal(result.waiting_until,new Date(future).toISOString());
  assert.equal(f.state.launcherTaskQueue.length,1);
  const scheduledAlarm=f.calls.alarms.find(alarm=>alarm.name==='chatgpt-mcp-launcher-scheduled');
  assert.deepEqual(scheduledAlarm,{name:'chatgpt-mcp-launcher-scheduled',when:future});
});

test('idle goal-group cleanup runs while its next scheduled window waits, without touching ordinary tabs',async()=>{
  const future=Date.now()+10*60_000;
  const now=Date.now();
  const goalId='rkb-comments';
  const queued=[{id:'later-goal-window',action:'start',goal_id:goalId,goal_lane_id:'comments',
    prompt:'Next persistent goal window',scheduled_at:new Date(future).toISOString()}];
  const f=fixture([
    {id:21,url:CHAT,active:false,lastAccessed:now-8*60*60*1000,groupId:500},
    {id:22,url:OTHER,active:false,lastAccessed:now-4*60*60*1000,groupId:500},
    {id:23,url:THIRD,active:true,lastAccessed:now-1000,groupId:500},
    {id:24,url:'https://chatgpt.com/c/55555555-6666-7777-8888-999999999999',
      active:false,lastAccessed:now-12*60*60*1000},
  ],{groups:[{id:500,windowId:3,title:'RKB Comments',color:'blue'}],state:{
    config:{enabled:false,url:null,token:null},launcherTaskQueue:queued,
  }});
  const result=await f.sandbox.poll();
  assert.equal(result.waiting_until,new Date(future).toISOString());
  assert.deepEqual(f.state.launcherTaskQueue,queued,'future goal work remains durable in Chrome storage');
  await waitFor(()=>f.calls.removed?.length===1);
  assert.deepEqual(f.calls.removed,[21],
    'the existing goal group is reduced to two while the next window is scheduled in the future');
  assert.ok(f.tabs.has(22)&&f.tabs.has(23),'the two newer tabs in this goal group remain open');
  assert.ok(f.tabs.has(24),'an ungrouped ordinary ChatGPT conversation is never counted or closed');
});

test('popup reads upcoming scheduled tasks from the existing durable local queue',async()=>{
  const first=Date.now()+5*60_000,second=Date.now()+10*60_000;
  const f=fixture([],{state:{launcherTaskQueue:[
    {id:'goal-later',action:'start',scheduled_at:new Date(second).toISOString(),
      goal_id:'rkb-comments',goal_lane_id:'comments',prompt:'Full goal prompt'},
    {id:'independent-soon',action:'start',scheduled_at:new Date(first).toISOString(),
      prompt:'Daily AI recap\\nLonger task instructions'},
    {id:'already-due',action:'start',scheduled_at:new Date(Date.now()-60_000).toISOString(),
      prompt:'Already due'},
  ]}});
  let response;
  f.calls.messageListener({type:'GET_SCHEDULED_TASKS'},{},value=>{response=value;});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(response.tasks.map(item=>item.label),[
    'Daily AI recap','Цель: rkb-comments · comments',
  ]);
  assert.deepEqual(response.tasks.map(item=>Date.parse(item.scheduled_at)),[first,second]);
});

test('a Relay cancellation removes a future local task before its scheduled time',async()=>{
  const jobId='00000000-0000-4000-8000-000000000001';
  const future=Date.now()+10*60_000;
  const f=fixture([],{state:{
    config:{enabled:true,url:'https://relay.example',token:'device'},
    launcherTaskQueue:[{id:jobId,action:'read',chat_url:CHAT,scheduled_at:new Date(future).toISOString()}],
  },fetch:async url=>({ok:true,json:async()=>url.includes('/device/poll')?
    {job:null,jobs:[],reason:'queue_empty',cancelled_job_ids:[jobId]}:{ok:true}})});
  f.sandbox.runningVersion=async()=>({update_state:'current'});
  let executions=0;
  f.sandbox.execute=async()=>{executions++;return {status:'read',chat_url:CHAT};};
  const result=await f.sandbox.poll();
  assert.equal(executions,0);
  assert.deepEqual(f.state.launcherTaskQueue,[]);
  assert.equal(result.idle,true);
  assert.ok(f.calls.alarms.some(alarm=>alarm.name==='chatgpt-mcp-launcher-scheduled'&&alarm.cleared),
    'removing the final scheduled job clears its alarm');
});

test('local task and report storage expires after three days and stays bounded',async()=>{
  const old=new Date(Date.now()-4*24*60*60_000).toISOString();
  const recent=new Date().toISOString();
  const pendingReports=Array.from({length:300},(_,i)=>({
    job_id:'local-report-'+i,status:'read',queued_at:recent,
  }));
  const f=fixture([],{state:{
    config:{enabled:false,url:null,token:null},
    launcherTaskQueue:[
      {id:'stale-local-task',action:'read',chat_url:CHAT,created_at:old},
      {id:'fresh-local-task',action:'read',chat_url:CHAT,created_at:recent},
    ],
    pendingReports,
  }});
  const executions=[];
  f.sandbox.execute=async job=>{executions.push(job.id);return {status:'read',chat_url:CHAT};};
  await f.sandbox.poll();
  assert.deepEqual(executions,['fresh-local-task'],'expired local tasks are pruned without execution');
  assert.deepEqual(f.state.launcherTaskQueue,[]);
  assert.equal(f.state.pendingReports.length,255,'pending report FIFO has a hard cap');
  assert.equal(f.state.pendingReports.some(report=>report.job_id==='local-report-0'),false,
    'oldest reports are removed when the bounded FIFO is full');
});

test('one poll drains queued deliveries serially without waiting for another alarm',async()=>{
  const queued=[1,2,3].map(n=>({id:'drain-'+n,action:'read',chat_url:CHAT}));
  let claims=0,active=0,maxActive=0;
  const executions=[],reports=[],snapshots=[];
  let firstTail=null;
  const f=fixture([],{state:{config:{url:'https://relay.example',token:'fixture',deviceId:'desktop',enabled:true}},
    fetch:async(url,options)=>({ok:true,json:async()=>{
      if(url.includes('/device/poll')) {claims++;return {jobs:claims===1?queued.splice(0):[],reason:claims===1?'job_claimed':'queue_empty'};}
      const body=JSON.parse(options.body);if(body.job_id)reports.push(body.job_id);return {ok:true};
    }})});
  f.sandbox.runningVersion=async()=>({update_state:'current'});
  f.sandbox.execute=async job=>{
    active++;maxActive=Math.max(maxActive,active);await Promise.resolve();
    snapshots.push({job_id:job.id,queue:Array.from(f.state.launcherTaskQueue||[],item=>item.id)});
    if(job.id==='drain-1')firstTail=Array.from(f.state.launcherTaskQueue,item=>item.id);
    executions.push(job.id);active--;return {status:'read',chat_url:CHAT};
  };
  const result=await f.sandbox.poll();
  assert.deepEqual(firstTail,['drain-2','drain-3'],'the unstarted tail is durable before execution begins');
  assert.deepEqual(snapshots,[
    {job_id:'drain-1',queue:['drain-2','drain-3']},
    {job_id:'drain-2',queue:['drain-3']},
    {job_id:'drain-3',queue:[]},
  ]);
  assert.deepEqual(executions,['drain-1','drain-2','drain-3']);
  for(let i=0;i<50&&reports.length<executions.length;i++)await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(reports,executions);
  assert.equal(maxActive,1,'one browser action remains in flight');
  assert.equal(claims,1,'one batch request delivers all available jobs');
  assert.equal(result.job_id,'drain-3');
  assert.equal(f.state.pendingReport,null);
  assert.equal((await f.sandbox.poll()).idle,true);
});

test('queue drain stops at an unacknowledged report and retains reconciliation',async()=>{
  let claims=0;
  const f=fixture([],{state:{config:{url:'https://relay.example',token:'fixture',deviceId:'desktop',enabled:true}},
    fetch:async(url,options)=>{
      if(url.endsWith('/device/report')&&JSON.parse(options.body).job_id)throw Error('report unavailable');
      return {ok:true,json:async()=>url.includes('/device/poll')?{job:{id:'drain-report',action:'read',chat_url:CHAT}}:{ok:true}};
    }});
  f.sandbox.runningVersion=async()=>({update_state:'current'});
  f.sandbox.execute=async()=>{claims++;return {status:'read',chat_url:CHAT};};
  const result=await f.sandbox.poll();
  assert.equal(result.job_id,'drain-report','execution completes despite report transport failure');
  assert.equal(claims,1);
  for(let i=0;i<50&&!f.state.pendingReports?.length;i++)await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.state.pendingReport,null);
  assert.equal(f.state.pendingReports?.[0]?.job_id,'drain-report','the status remains durable in the local report FIFO');
});

test('serial drain does not claim another job after commands are disabled',async()=>{
  let claims=0;
  const f=fixture([],{state:{config:{url:'https://relay.example',token:'fixture',deviceId:'desktop',enabled:true}},
    fetch:async(url)=>({ok:true,json:async()=>url.includes('/device/poll')?
      {job:{id:'disable-'+(++claims),action:'read',chat_url:CHAT}}:{ok:true}})});
  f.sandbox.runningVersion=async()=>({update_state:'current'});
  f.sandbox.execute=async()=>{f.state.config.enabled=false;return {status:'read',chat_url:CHAT};};
  assert.equal((await f.sandbox.poll()).job_id,'disable-1');
  assert.equal(claims,1);
  assert.equal((await f.sandbox.poll()).commands_disabled,true);
});

test('serial drain leaves remaining work queued when the loaded version changes',async()=>{
  let claims=0,versions=0;
  const f=fixture([],{state:{config:{url:'https://relay.example',token:'fixture',deviceId:'desktop',enabled:true}},
    fetch:async(url)=>({ok:true,json:async()=>url.includes('/device/poll')?
      {job:{id:'version-'+(++claims),action:'read',chat_url:CHAT}}:{ok:true}})});
  f.sandbox.runningVersion=async()=>({update_state:++versions===1?'current':'outdated'});
  f.sandbox.execute=async()=>({status:'read',chat_url:CHAT});
  assert.equal((await f.sandbox.poll()).job_id,'version-1');
  assert.equal(claims,1);
  assert.equal(f.state.pendingReport,null);
});
