import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {FileQueue} from '../relay/queue.mjs';
import {makeRelay} from '../relay/server.mjs';
import {inspectRelayDeployQueue} from '../tools/relay-deploy-preflight.mjs';

const DEVICE='d'.repeat(32);
const CHAT_OLD='https://chatgpt.com/c/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CHAT_ONE='https://chatgpt.com/c/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CHAT_TWO='https://chatgpt.com/c/cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const GOAL_PROMPT='Прочитай журнал проекта, продолжи следующий незавершённый шаг и сохрани проверенный результат.';

async function fixture(t) {
  const dir=await mkdtemp(join(tmpdir(),'launcher-goal-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  let now=Date.parse('2026-01-01T00:00:00.000Z');
  const file=join(dir,'queue.json');
  const queue=new FileQueue(file,{desktop:DEVICE},{now:()=>now});
  await queue.initialize();
  return {queue,file,advance(ms){now+=ms;},now:()=>now};
}

test('persistent goal_prompt text is inserted unchanged',async t=>{
  const f=await fixture(t);
  const goalText='Сначала прочитай мой журнал. Затем выполни следующий незавершённый шаг из него. Не запускай другие проекты.';
  const configured=await f.queue.goalSet({
    goal_id:'independent-project-audit',goal_prompt:goalText,interval_minutes:45,lanes:[{id:'review'}]
  });
  const first=await f.queue.claim('desktop');
  assert.equal(first.id,configured.lanes[0].last_job_id);
  assert.ok(first.own_text.startsWith(goalText+'\n\n'),'the owner-provided text is inserted verbatim');
  assert.match(first.own_text,/постоянная цель independent-project-audit, дорожка review/);
  assert.match(first.own_text,/goal_done=true только когда вся цель в этой дорожке полностью выполнена/);
  for (const foreignText of ['Hippel','Гиппеля','progress.yaml','saved parts','Worklog/журнал','Handoff/текущее общее состояние','main']) {
    assert.ok(!first.own_text.includes(foreignText), 'foreign text not injected: '+foreignText);
  }
});

test('serial goal keeps launching on cadence without routing tab cleanup through Relay',async t=>{
  const f=await fixture(t);
  const configured=await f.queue.goalSet({
    goal_id:'serial-goal',goal_prompt:GOAL_PROMPT,interval_minutes:30,
    lanes:[{id:'main',initial_chat_url:CHAT_OLD}]
  });
  assert.equal(configured.state,'active');
  assert.equal(configured.interval_minutes,30);
  const firstId=configured.lanes[0].last_job_id;
  const first=await f.queue.claim('desktop');
  assert.equal(first.id,firstId);
  assert.equal(first.action,'start','every goal window starts in a fresh chat');
  assert.match(first.own_text, new RegExp(GOAL_PROMPT.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')));
  await f.queue.report('desktop',{job_id:first.id,status:'sent',chat_url:CHAT_ONE});
  await f.queue.modelReport({job_id:first.id,status:'started',summary:'working on saved checkpoint'});

  f.advance(30*60_000);
  await f.queue.tick();
  const afterCadence=f.queue.goalStatus('serial-goal');
  const secondId=afterCadence.lanes[0].last_job_id;
  assert.notEqual(secondId,firstId,'a running predecessor does not block the next interval');
  const second=await f.queue.claim('desktop');
  assert.equal(second.id,secondId);
  assert.equal(second.action,'start');
  await f.queue.report('desktop',{job_id:second.id,status:'sent',chat_url:CHAT_TWO});
  await f.queue.tick();

  assert.equal(await f.queue.claim('desktop'),null,
    'successor delivery does not enqueue a close job or hold the executor');
  const persisted=JSON.parse(await readFile(f.file,'utf8'));
  assert.equal(persisted.jobs.some(job=>job.action==='close'),false,
    'tab housekeeping is never represented in the Relay queue');
  await assert.rejects(
    f.queue.enqueue({action:'close',chat_url:CHAT_ONE,device_id:'desktop'}),
    /Invalid action/,
    'the Relay action contract rejects close'
  );

  await f.queue.modelReport({job_id:second.id,status:'done',summary:'The whole goal is complete and verified in the project.',goal_done:true});
  assert.equal(f.queue.goalStatus('serial-goal').state,'done');
  f.advance(2*60*60_000);
  await f.queue.tick();
  const remaining=f.queue.goalStatus('serial-goal');
  assert.equal(remaining.state,'done');
  assert.equal(remaining.lanes[0].run_count,2,'goal_done prevents a third window');
});

test('persistent goal cadence is serviced while an RKB activity read is still pending',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'launcher-goal-rkb-stall-'));
  const file=join(dir,'queue.json');
  let now=Date.parse('2026-01-01T00:00:00.000Z');
  let resolveReaderStarted;
  const readerStarted=new Promise(resolve=>{resolveReaderStarted=resolve;});
  let inventoryReads=0;
  const {server,queue}=await makeRelay({
    file,mcpToken:'m'.repeat(32),devices:{desktop:DEVICE},
    queueOptions:{now:()=>now},deliveryMs:1000,tickMs:5,
    bookActivityReader:async(...args)=>{
      if(args.length===0) {
        inventoryReads++;
        resolveReaderStarted();
        return await new Promise(()=>{}); // simulate an RKB inventory request that never returns
      }
      return {state:'unavailable'};
    },
    bookNotifier:null,
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{
    await new Promise(resolve=>server.close(resolve));
    await rm(dir,{recursive:true,force:true});
  });
  await Promise.race([readerStarted,new Promise((_,reject)=>setTimeout(()=>reject(new Error('RKB poll did not start')),1000))]);

  const configured=await queue.goalSet({goal_id:'rkb-stall-independent',goal_prompt:GOAL_PROMPT,interval_minutes:12,lanes:[{id:'main'}]});
  const first=await queue.claim('desktop');
  assert.equal(first.id,configured.lanes[0].last_job_id);
  await queue.report('desktop',{job_id:first.id,status:'sent',chat_url:CHAT_ONE});
  await queue.modelReport({job_id:first.id,status:'started',summary:'First window is active'});

  now+=12*60_000;
  const deadline=Date.now()+1000;
  let status=queue.goalStatus('rkb-stall-independent');
  while(status.lanes[0].last_job_id===first.id&&Date.now()<deadline) {
    await new Promise(resolve=>setTimeout(resolve,5));
    status=queue.goalStatus('rkb-stall-independent');
  }
  assert.notEqual(status.lanes[0].last_job_id,first.id,
    'the next goal window is enqueued even though the previous RKB inventory read has not returned');
  assert.equal(inventoryReads,1,'the stalled RKB reader is not duplicated or overlapped');
  const second=await queue.claim('desktop');
  assert.equal(second.id,status.lanes[0].last_job_id);
  assert.equal(second.status,'claimed');
});

test('persistent goal starts stay on Mayak and outrank ordinary work without taking shared book slots',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'launcher-goal-book-independent-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  let now=Date.parse('2026-01-01T00:00:00.000Z');
  const file=join(dir,'queue.json');
  const devices={
    desktop:{token:DEVICE,name:'Маяк',book_slots:11},
    fregat:{token:'f'.repeat(32),name:'Фрегат',book_slots:11},
  };
  const queue=new FileQueue(file,devices,{now:()=>now});
  await queue.initialize();

  const queuedBook=await queue.enqueue({
    action:'start',prompt:'Continue the queued RKB book import.',device_id:'desktop',
    request_id:'book-before-goal',
    slack_thread_url:'https://app.slack.com/archives/C0C8RT9JB2P/p1798199123337329',
    book:{books:[{ingestion_id:'11111111-2222-4333-8444-555555555555',title:'Queued book'}]},
  });
  const olderMayakJob=await queue.enqueue({
    action:'start',prompt:'Older ordinary Mayak task.',device_id:'desktop',
    request_id:'ordinary-before-goal',
  });
  const goal=await queue.goalSet({
    goal_id:'rkb-comments',goal_prompt:GOAL_PROMPT,interval_minutes:12,
    device_id:'fregat',lanes:[{id:'comments'}],
  });
  assert.equal(goal.device_id,'desktop','persistent goals ignore a requested Fregat destination');

  // Model a legacy queued goal created during the shared-dispatch release.
  // The goal must remain pinned, while the independent book can go to Fregat.
  const persisted=JSON.parse(await readFile(file,'utf8'));
  persisted.jobs.find(job=>job.id===goal.lanes[0].last_job_id).shared_dispatch=true;
  await writeFile(file,JSON.stringify(persisted));
  const resumed=new FileQueue(file,devices,{now:()=>now});
  await resumed.initialize();

  const book=await resumed.claim('fregat');
  assert.equal(book.id,queuedBook.job_id,'Fregat may continue to drain the independent shared book queue');
  await resumed.report('fregat',{job_id:book.id,status:'blocked',message:'fixture only; no browser send'});
  assert.equal(await resumed.claim('fregat'),null,
    'Fregat must not claim the goal or any other Mayak-pinned work');

  const first=await resumed.claim('desktop');
  assert.equal(first.id,goal.lanes[0].last_job_id,
    'Mayak gets the goal window before its older ordinary queued task');
  assert.equal(first.device_id,'desktop');
  await resumed.report('desktop',{job_id:first.id,status:'sent',chat_url:CHAT_ONE});

  const ordinary=await resumed.claim('desktop');
  assert.equal(ordinary.id,olderMayakJob.job_id,'older Mayak work remains queued behind the goal');
  await resumed.report('desktop',{job_id:ordinary.id,status:'sent',chat_url:CHAT_OLD});

  now+=12*60_000;
  const nextGoal=await resumed.goalSet({
    goal_id:'rkb-comments',goal_prompt:GOAL_PROMPT,interval_minutes:12,
    device_id:'fregat',lanes:[{id:'comments'}],
  });
  assert.equal(nextGoal.device_id,'desktop','recurring goal updates remain pinned to Mayak');
  assert.notEqual(nextGoal.lanes[0].last_job_id,goal.lanes[0].last_job_id);
  const second=await resumed.claim('desktop');
  assert.equal(second.id,nextGoal.lanes[0].last_job_id);
  await resumed.report('desktop',{job_id:second.id,status:'sent',chat_url:CHAT_TWO});
  await resumed.tick();

  assert.equal(await resumed.claim('desktop'),null,
    'goal predecessor cleanup is local to Chrome and creates no Relay job');
  assert.equal(JSON.parse(await readFile(file,'utf8')).jobs.some(job=>job.action==='close'),false);
});

test('multi-lane goal becomes done only after every lane reports completion',async t=>{
  const f=await fixture(t);
  const goal=await f.queue.goalSet({goal_id:'parallel-example',goal_prompt:GOAL_PROMPT,interval_minutes:30,
    lanes:[{id:'translation'},{id:'review'}]});
  assert.equal(goal.lanes.length,2);
  const first=await f.queue.claim('desktop');
  assert.equal(first.goal_lane_id,'translation');
  await f.queue.report('desktop',{job_id:first.id,status:'sent',chat_url:CHAT_ONE});
  const second=await f.queue.claim('desktop');
  assert.equal(second.goal_lane_id,'review');
  await f.queue.report('desktop',{job_id:second.id,status:'sent',chat_url:CHAT_TWO});
  await f.queue.modelReport({job_id:first.id,status:'done',goal_done:true,summary:'Translation lane complete'});
  assert.equal(f.queue.goalStatus('parallel-example').state,'active');
  await f.queue.modelReport({job_id:second.id,status:'done',goal_done:true,summary:'Review lane complete'});
  assert.equal(f.queue.goalStatus('parallel-example').state,'done');
  const extended=await f.queue.goalSet({goal_id:'parallel-example',goal_prompt:GOAL_PROMPT,interval_minutes:30,
    lanes:[{id:'translation'},{id:'review'},{id:'pdf'}]});
  assert.equal(extended.state,'active','adding a new lane reopens the goal');
  assert.equal(extended.done_at,null);
  assert.ok(extended.lanes.find(lane=>lane.id==='pdf').last_job_id);
});

test('goal configuration and next launch survive a Relay restart',async t=>{
  const f=await fixture(t);
  const first=await f.queue.goalSet({goal_id:'durable-goal',goal_prompt:GOAL_PROMPT,interval_minutes:30,lanes:[{id:'main'}]});
  const firstId=first.lanes[0].last_job_id;
  const restarted=new FileQueue(f.file,{desktop:DEVICE},{now:f.now});
  await restarted.initialize();
  assert.equal(restarted.goalStatus('durable-goal').lanes[0].last_job_id,firstId);
  assert.equal(restarted.status(firstId).status,'queued');
  f.advance(30*60_000);
  await restarted.tick();
  const secondId=restarted.goalStatus('durable-goal').lanes[0].last_job_id;
  assert.notEqual(secondId,firstId);
  assert.equal(restarted.status(firstId).status,'expired');
  assert.equal(restarted.status(secondId).status,'queued');
});

test('MCP goal_set and goal_status configure and expose the durable goal',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'launcher-goal-mcp-'));
  const file=join(dir,'queue.json');
  const token='m'.repeat(32);
  const {server}=await makeRelay({file,mcpToken:token,devices:{desktop:DEVICE}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{
    await new Promise(resolve=>server.close(resolve));
    await rm(dir,{recursive:true,force:true});
  });
  const base='http://127.0.0.1:'+server.address().port;
  let id=0;
  async function call(name,args){
    const response=await fetch(base+'/mcp',{method:'POST',headers:{
      Authorization:'Bearer '+token,'Content-Type':'application/json'
    },body:JSON.stringify({jsonrpc:'2.0',id:++id,method:'tools/call',params:{name,arguments:args}})});
    assert.equal(response.status,200);
    const body=await response.json();
    assert.equal(body.result.isError,undefined);
    return JSON.parse(body.result.content[0].text);
  }
  const created=await call('chatgpt_goal_set',{
    goal_id:'mcp-goal',goal_prompt:GOAL_PROMPT,interval_minutes:30,lanes:[{id:'main'}]
  });
  assert.equal(created.goal_id,'mcp-goal');
  assert.equal(created.state,'active');
  assert.ok(created.lanes[0].last_job_id);
  const status=await call('chatgpt_goal_status',{goal_id:'mcp-goal'});
  assert.equal(status.goal_prompt,GOAL_PROMPT);
  assert.equal(status.lanes[0].last_job_id,created.lanes[0].last_job_id);
});

test('goal_done cannot be reported by an ordinary job or by a non-done status',async t=>{
  const f=await fixture(t);
  const ordinary=await f.queue.enqueue({action:'start',prompt:'ordinary task',device_id:'desktop',request_id:'ordinary'});
  await assert.rejects(()=>f.queue.modelReport({job_id:ordinary.job_id,status:'done',goal_done:true}),
    /goal_done=true requires a done report for a goal window/);
  const ordinaryClaim=await f.queue.claim('desktop'); // drain the ordinary job queued above
  await f.queue.report('desktop',{job_id:ordinaryClaim.id,status:'blocked',message:'Ordinary job settled without delivery'});
  const goal=await f.queue.goalSet({goal_id:'strict-signal',goal_prompt:GOAL_PROMPT,lanes:[{id:'main'}]});
  const job=await f.queue.claim('desktop');
  assert.equal(job.id,goal.lanes[0].last_job_id);
  await assert.rejects(()=>f.queue.modelReport({job_id:job.id,status:'started',goal_done:true}),
    /goal_done=true requires a done report for a goal window/);
});

test('future goal windows are preloaded only by batch claims and never delivered early to legacy polls',async t=>{
  const f=await fixture(t);
  const goal=await f.queue.goalSet({
    goal_id:'scheduled-batch',goal_prompt:GOAL_PROMPT,interval_minutes:15,lanes:[{id:'main'}]
  });
  const first=await f.queue.claim('desktop');
  assert.equal(first.id,goal.lanes[0].last_job_id);
  await f.queue.report('desktop',{job_id:first.id,status:'sent',chat_url:CHAT_ONE});
  await f.queue.tick();
  const saved=JSON.parse(await readFile(f.file,'utf8'));
  const scheduled=saved.jobs.find(job=>job.goal_id==='scheduled-batch'&&job.status==='queued');
  assert.ok(scheduled?.scheduled_at);
  assert.ok(Date.parse(scheduled.scheduled_at)>f.now());
  const legacy=await f.queue.claim('desktop',{withDecision:true});
  assert.equal(legacy.job,null,'legacy polling never executes future work early');
  assert.equal(legacy.reason,'no_eligible_job');
  const urgent=await f.queue.enqueue({action:'start',prompt:'Urgent user task',device_id:'desktop',request_id:'urgent-now'});
  const batch=await f.queue.claim('desktop',{withDecision:true,batchSize:8,batchMode:true});
  assert.deepEqual(batch.jobs.map(job=>job.id),[urgent.job_id,scheduled.id],
    'runnable foreground work precedes the future schedule in the preload batch');
  assert.equal(batch.jobs[1].scheduled_at,scheduled.scheduled_at);
  await f.queue.modelReport({job_id:first.id,status:'done',goal_done:true,summary:'Goal complete before the next scheduled window'});
  const sync=await f.queue.claim('desktop',{withDecision:true,batchSize:8,batchMode:true,
    knownJobIds:[urgent.job_id,scheduled.id]});
  assert.deepEqual(sync.cancelled_job_ids,[scheduled.id],
    'the next batch sync carries cancellation for a future goal window already copied to Chrome');
  assert.equal(sync.jobs.length,0);
});

test('scheduled claim status distinguishes Relay queue, local preload, and their different expiry windows',async t=>{
  const f=await fixture(t);
  const goal=await f.queue.goalSet({
    goal_id:'scheduled-batch-guidance',goal_prompt:GOAL_PROMPT,interval_minutes:15,lanes:[{id:'main'}]
  });
  const first=await f.queue.claim('desktop');
  assert.equal(first.id,goal.lanes[0].last_job_id);
  assert.match(f.queue.status(first.id).next_step,/15 minutes/,
    'ordinary non-batch claims retain the 15-minute window');
  await f.queue.report('desktop',{job_id:first.id,status:'sent',chat_url:CHAT_ONE});
  await f.queue.tick();

  const saved=JSON.parse(await readFile(f.file,'utf8'));
  const scheduled=saved.jobs.find(job=>job.goal_id==='scheduled-batch-guidance'&&job.status==='queued');
  assert.ok(scheduled?.scheduled_at);
  assert.ok(Date.parse(scheduled.scheduled_at)>f.now());
  const queuedGuidance=f.queue.status(scheduled.id).next_step;
  assert.match(queuedGuidance,/still queued in Relay/);
  assert.ok(queuedGuidance.includes(new Date(Date.parse(scheduled.scheduled_at)).toISOString()));

  const batch=await f.queue.claim('desktop',{withDecision:true,batchSize:8,batchMode:true});
  assert.ok(batch.jobs.some(job=>job.id===scheduled.id));
  const preloaded=f.queue.status(scheduled.id);
  assert.equal(preloaded.local_batch,true);
  assert.match(preloaded.next_step,/3 days/);
  assert.doesNotMatch(preloaded.next_step,/15 minutes/);
  assert.ok(preloaded.next_step.includes(new Date(Date.parse(scheduled.scheduled_at)).toISOString()));

  const activity=f.queue.activityLog({window_minutes:60,limit:100});
  const timelineEntry=activity.timeline.find(item=>item.job_id===scheduled.id);
  assert.equal(timelineEntry.local_batch,true);
  assert.equal(timelineEntry.scheduled_at,scheduled.scheduled_at);

  f.advance(Date.parse(scheduled.scheduled_at)-f.now()+3*24*60*60_000+1);
  const expired=f.queue.status(scheduled.id);
  assert.equal(expired.status,'needs_review');
  assert.match(expired.message,/3-day local batch retention window/);
  assert.doesNotMatch(expired.message,/15 minutes/);
});


test('persistent goal does not enqueue a successor while its previous delivery is needs_review',async t=>{
  const f=await fixture(t);
  const goal=await f.queue.goalSet({
    goal_id:'ambiguous-delivery-goal',goal_prompt:GOAL_PROMPT,interval_minutes:5,lanes:[{id:'main'}]
  });
  const first=await f.queue.claim('desktop');
  assert.equal(first.id,goal.lanes[0].last_job_id);
  await f.queue.report('desktop',{job_id:first.id,status:'needs_review',
    message:'Browser delivery was interrupted; the prompt may or may not have been sent'});
  assert.equal(f.queue.status(first.id).status,'needs_review');

  // A due interval cannot turn the existing uncertain delivery into a second prompt.
  f.advance(5*60_000+1);
  await f.queue.tickGoals();
  const held=f.queue.goalStatus('ambiguous-delivery-goal');
  assert.equal(held.lanes[0].last_job_id,first.id);
  assert.equal(held.lanes[0].run_count,1);
  assert.equal(await f.queue.claim('desktop'),null);

  // The existing model-report path resolves delivery; ordinary cadence then resumes.
  await f.queue.modelReport({job_id:first.id,status:'started',summary:'Original goal prompt is now confirmed in ChatGPT'});
  f.advance(5*60_000+1);
  await f.queue.tickGoals();
  const resumed=f.queue.goalStatus('ambiguous-delivery-goal');
  assert.notEqual(resumed.lanes[0].last_job_id,first.id);
  const second=await f.queue.claim('desktop');
  assert.equal(second.id,resumed.lanes[0].last_job_id);
});


test('deploy preflight accepts claimed local batches using persisted Relay delivery fields',()=>{
  const preloaded={id:'preloaded-goal',action:'start',status:'claimed',local_batch:true,
    goal_id:'scheduled-goal',goal_lane_id:'main',
    scheduled_at:new Date(Date.now()+60_000).toISOString(),
    chat_url:null,result_chat_url:null,slack_thread_url:null};
  const delivered={...preloaded,id:'delivered',chat_url:CHAT_ONE};
  const modelStarted={...preloaded,id:'model-started',model_status:'started'};
  const result=inspectRelayDeployQueue({jobs:[preloaded,delivered,modelStarted]});
  assert.deepEqual(result.localBatch,[preloaded]);
  assert.deepEqual(result.blocking,[delivered,modelStarted]);
  assert.deepEqual(result.queuedWork,[]);
});
