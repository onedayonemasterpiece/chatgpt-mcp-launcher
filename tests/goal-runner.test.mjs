import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {FileQueue} from '../relay/queue.mjs';
import {makeRelay} from '../relay/server.mjs';

const DEVICE='d'.repeat(32);
const CHAT_OLD='https://chatgpt.com/c/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CHAT_ONE='https://chatgpt.com/c/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CHAT_TWO='https://chatgpt.com/c/cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const GOAL_REF='https://github.com/example/project/blob/main/GOAL.yaml';

async function fixture(t,options={}) {
  const dir=await mkdtemp(join(tmpdir(),'launcher-goal-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  let now=Date.parse('2026-01-01T00:00:00.000Z');
  const file=join(dir,'queue.json');
  const queue=new FileQueue(file,{desktop:DEVICE},{...options,now:()=>now});
  await queue.initialize();
  return {queue,file,advance(ms){now+=ms;},now:()=>now};
}

test('serial goal chains immediately after done, never overlaps, closes predecessors, and stops only on goal_done',async t=>{
  const f=await fixture(t);
  const configured=await f.queue.goalSet({
    goal_id:'hippel-ru',goal_ref:GOAL_REF,interval_minutes:30,
    lanes:[{id:'main',initial_chat_url:CHAT_OLD}]
  });
  assert.equal(configured.state,'active');
  assert.equal(configured.interval_minutes,30);
  const firstId=configured.lanes[0].last_job_id;
  const first=await f.queue.claim('desktop');
  assert.equal(first.id,firstId);
  assert.equal(first.action,'start','every goal window starts in a fresh chat');
  assert.match(first.own_text, new RegExp(GOAL_REF.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')));
  await f.queue.report('desktop',{job_id:first.id,status:'sent',chat_url:CHAT_ONE});
  await f.queue.modelReport({job_id:first.id,status:'started',summary:'working on saved checkpoint'});

  f.advance(30*60_000);
  await f.queue.tick();
  const stillRunning=f.queue.goalStatus('hippel-ru');
  assert.equal(stillRunning.lanes[0].last_job_id,firstId,
    'an elapsed interval never starts a duplicate while the predecessor is active');
  const closeOld=await f.queue.claim('desktop');
  assert.equal(closeOld.action,'close');
  assert.equal(closeOld.chat_url,CHAT_OLD);
  await f.queue.report('desktop',{job_id:closeOld.id,status:'closed',chat_url:closeOld.chat_url});

  await f.queue.modelReport({job_id:first.id,status:'done',summary:'One complete work window saved and verified.'});
  const afterDone=f.queue.goalStatus('hippel-ru');
  const secondId=afterDone.lanes[0].last_job_id;
  assert.notEqual(secondId,firstId,'confirmed done immediately queues the successor');
  const second=await f.queue.claim('desktop');
  assert.equal(second.id,secondId);
  assert.equal(second.action,'start');
  await f.queue.report('desktop',{job_id:second.id,status:'sent',chat_url:CHAT_TWO});
  await f.queue.tick();

  const closeOne=await f.queue.claim('desktop');
  assert.equal(closeOne.action,'close');
  assert.equal(closeOne.chat_url,CHAT_ONE,'only the completed predecessor in this lane is retired');
  await f.queue.report('desktop',{job_id:closeOne.id,status:'blocked',chat_url:closeOne.chat_url,
    message:'Tab left open: ChatGPT still answering; try again later'});
  f.advance(5*60_000+1);
  await f.queue.tick();
  const closeRetry=await f.queue.claim('desktop');
  assert.equal(closeRetry.action,'close');
  assert.equal(closeRetry.chat_url,closeOne.chat_url,'busy predecessor is retried using a new close receipt');
  await f.queue.report('desktop',{job_id:closeRetry.id,status:'closed',chat_url:closeRetry.chat_url});

  await f.queue.modelReport({job_id:second.id,status:'done',summary:'The whole goal is complete and verified in the project.',goal_done:true});
  assert.equal(f.queue.goalStatus('hippel-ru').state,'done');
  f.advance(2*60*60_000);
  await f.queue.tick();
  const remaining=f.queue.goalStatus('hippel-ru');
  assert.equal(remaining.state,'done');
  assert.equal(remaining.lanes[0].run_count,2,'goal_done prevents a third window');
});

test('page completion evidence does not chain a successor; model done bypasses the old interval',async t=>{
  const f=await fixture(t,{silenceMs:1,confirmMs:1});
  const goal=await f.queue.goalSet({goal_id:'page-only',goal_ref:GOAL_REF,interval_minutes:30,
    lanes:[{id:'main'}]});
  const first=await f.queue.claim('desktop');
  assert.equal(first.id,goal.lanes[0].last_job_id);
  await f.queue.report('desktop',{job_id:first.id,status:'sent',chat_url:CHAT_ONE});
  await f.queue.modelReport({job_id:first.id,status:'started',summary:'working'});
  f.advance(2);
  const check=await f.queue.reconcile(first.id,'page-only-proof');
  const reconcileJob=await f.queue.claim('desktop');
  assert.equal(reconcileJob.id,check.id);
  await f.queue.report('desktop',{job_id:check.id,status:'read',chat_url:CHAT_ONE,
    delivery_evidence:'sent',evidence_kind:'user_message_marker',execution_evidence:'page_completed'});
  await f.queue.tick();
  assert.ok(f.queue.status(first.id).page_completed_at);
  assert.equal(f.queue.goalStatus('page-only').lanes[0].run_count,1,
    'page evidence alone is not model done and must not create another window');

  await f.queue.modelReport({job_id:first.id,status:'done',summary:'model completion confirmed'});
  const completed=f.queue.goalStatus('page-only');
  assert.equal(completed.lanes[0].run_count,2,
    'confirmed done chains immediately even though the old 30-minute launch time is in the future');
  const successor=await f.queue.claim('desktop');
  assert.equal(successor.id,completed.lanes[0].last_job_id);
  assert.equal(successor.action,'start');
});

test('proven transport failure observes interval before retrying the lane',async t=>{
  const f=await fixture(t);
  const goal=await f.queue.goalSet({goal_id:'retry-goal',goal_ref:GOAL_REF,interval_minutes:5,
    lanes:[{id:'main'}]});
  const first=await f.queue.claim('desktop');
  assert.equal(first.id,goal.lanes[0].last_job_id);
  await f.queue.report('desktop',{job_id:first.id,status:'blocked',message:'Nothing was sent'});
  await f.queue.tick();
  assert.equal(f.queue.goalStatus('retry-goal').lanes[0].run_count,1,
    'a proven failed send waits for the retry delay');
  f.advance(5*60_000-1);
  await f.queue.tick();
  assert.equal(f.queue.goalStatus('retry-goal').lanes[0].run_count,1);
  f.advance(2);
  await f.queue.tick();
  const retried=f.queue.goalStatus('retry-goal');
  assert.equal(retried.lanes[0].run_count,2);
  assert.equal((await f.queue.claim('desktop')).id,retried.lanes[0].last_job_id);
});

test('multi-lane goal becomes done only after every lane reports completion',async t=>{
  const f=await fixture(t);
  const goal=await f.queue.goalSet({goal_id:'parallel-example',goal_ref:GOAL_REF,interval_minutes:30,
    lanes:[{id:'translation'},{id:'review'}]});
  assert.equal(goal.lanes.length,2);
  const first=await f.queue.claim('desktop');
  const second=await f.queue.claim('desktop');
  assert.equal(first.goal_lane_id,'translation');
  assert.equal(second.goal_lane_id,'review');
  await f.queue.report('desktop',{job_id:first.id,status:'sent',chat_url:CHAT_ONE});
  await f.queue.report('desktop',{job_id:second.id,status:'sent',chat_url:CHAT_TWO});
  await f.queue.modelReport({job_id:first.id,status:'done',goal_done:true,summary:'Translation lane complete'});
  assert.equal(f.queue.goalStatus('parallel-example').state,'active');
  await f.queue.modelReport({job_id:second.id,status:'done',goal_done:true,summary:'Review lane complete'});
  assert.equal(f.queue.goalStatus('parallel-example').state,'done');
  const extended=await f.queue.goalSet({goal_id:'parallel-example',goal_ref:GOAL_REF,interval_minutes:30,
    lanes:[{id:'translation'},{id:'review'},{id:'pdf'}]});
  assert.equal(extended.state,'active','adding a new lane reopens the goal');
  assert.equal(extended.done_at,null);
  assert.ok(extended.lanes.find(lane=>lane.id==='pdf').last_job_id);
});

test('goal state survives a Relay restart and still chains immediately on done',async t=>{
  const f=await fixture(t);
  const first=await f.queue.goalSet({goal_id:'durable-goal',goal_ref:GOAL_REF,interval_minutes:30,lanes:[{id:'main'}]});
  const firstId=first.lanes[0].last_job_id;
  const firstJob=await f.queue.claim('desktop');
  await f.queue.report('desktop',{job_id:firstJob.id,status:'sent',chat_url:CHAT_ONE});
  await f.queue.modelReport({job_id:firstJob.id,status:'started',summary:'working'});
  const restarted=new FileQueue(f.file,{desktop:DEVICE},{now:f.now});
  await restarted.initialize();
  assert.equal(restarted.goalStatus('durable-goal').lanes[0].last_job_id,firstId);
  assert.equal(restarted.status(firstId).status,'sent');
  f.advance(60_000);
  await restarted.modelReport({job_id:firstId,status:'done',summary:'saved and verified after restart'});
  const secondId=restarted.goalStatus('durable-goal').lanes[0].last_job_id;
  assert.notEqual(secondId,firstId,'a recovered Relay chains on completion without waiting for the old cadence');
  assert.equal(restarted.status(firstId).model_status,'done');
  assert.equal(restarted.status(secondId).status,'queued');
});

test('task status still resolves jobs after they move into compact request receipts',async t=>{
  const f=await fixture(t);
  let firstId=null;
  for(let i=0;i<501;i++) {
    const job=await f.queue.enqueue({
      action:'open',chat_url:CHAT_OLD,device_id:'desktop',request_id:'archived-open-'+i
    });
    if(i===0) firstId=job.job_id;
    const claimed=await f.queue.claim('desktop');
    await f.queue.report('desktop',{job_id:claimed.id,status:'opened',chat_url:CHAT_OLD});
  }
  const archived=f.queue.status(firstId);
  assert.equal(archived.archived,true);
  assert.equal(archived.status,'opened');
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
    goal_id:'mcp-goal',goal_ref:GOAL_REF,interval_minutes:30,lanes:[{id:'main'}]
  });
  assert.equal(created.goal_id,'mcp-goal');
  assert.equal(created.state,'active');
  assert.ok(created.lanes[0].last_job_id);
  const status=await call('chatgpt_goal_status',{goal_id:'mcp-goal'});
  assert.equal(status.goal_ref,GOAL_REF);
  assert.equal(status.lanes[0].last_job_id,created.lanes[0].last_job_id);
});

test('goal_done cannot be reported by an ordinary job or by a non-done status',async t=>{
  const f=await fixture(t);
  const ordinary=await f.queue.enqueue({action:'start',prompt:'ordinary task',device_id:'desktop',request_id:'ordinary'});
  await assert.rejects(()=>f.queue.modelReport({job_id:ordinary.job_id,status:'done',goal_done:true}),
    /goal_done=true requires a done report for a goal window/);
  await f.queue.claim('desktop'); // drain the ordinary job queued above
  const goal=await f.queue.goalSet({goal_id:'strict-signal',goal_ref:GOAL_REF,lanes:[{id:'main'}]});
  const job=await f.queue.claim('desktop');
  assert.equal(job.id,goal.lanes[0].last_job_id);
  await assert.rejects(()=>f.queue.modelReport({job_id:job.id,status:'started',goal_done:true}),
    /goal_done=true requires a done report for a goal window/);
});
