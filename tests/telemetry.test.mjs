import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {makeRelay} from '../relay/server.mjs';

const MCP_TOKEN='mcp-test-token-for-telemetry-0000000000';
const DEVICE_TOKEN='mayak-test-device-token-000000000';
const REV='a'.repeat(40);

test('Relay logs poll decisions and accepts only safe extension telemetry metadata',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'launcher-telemetry-test-'));
  const file=join(dir,'queue.json');
  const logged=[];
  const {server,queue}=await makeRelay({
    file,
    mcpToken:MCP_TOKEN,
    devices:{desktop:{token:DEVICE_TOKEN,name:'Маяк',book_slots:1}},
    telemetryLogger:event=>logged.push(event),
    bookActivityReader:null,
    bookNotifier:null,
    deliveryMs:1000000,
    tickMs:1000000,
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{
    await new Promise(resolve=>server.close(resolve));
    await rm(dir,{recursive:true,force:true});
  });
  const base=`http://127.0.0.1:${server.address().port}`;
  const deviceHeaders={
    Authorization:'Bearer '+DEVICE_TOKEN,
    'X-Launcher-Device-Id':'desktop',
    'X-Launcher-Revision':REV,
    'Content-Type':'application/json',
  };
  async function request(path,method='GET',body=null,extraHeaders={}) {
    const response=await fetch(base+path,{
      method,headers:{...deviceHeaders,...extraHeaders},body:body===null?undefined:JSON.stringify(body),
    });
    return {status:response.status,data:await response.json()};
  }

  const unverified=await request('/device/poll');
  assert.equal(unverified.status,200);
  assert.equal(unverified.data.job,null);
  assert.equal(logged.at(-1).reason,'heartbeat_not_current_session');

  const heartbeat=await request('/device/report','POST',{
    type:'heartbeat',schema_version:1,commands_enabled:true,
    active_revision:REV,installed_revision:REV,manifest_version:'0.4.0',
    runtime_integrity:'ok',runtime_loaded_at:new Date().toISOString(),
    updater:{state:'current'},
  });
  assert.equal(heartbeat.status,200);

  let polled=await request('/device/poll');
  assert.equal(polled.status,200);
  assert.equal(polled.data.job,null);
  assert.equal(logged.at(-1).event,'device_poll');
  assert.equal(logged.at(-1).reason,'queue_empty');

  const job=await queue.enqueue({
    action:'start',prompt:'PRIVATE PROMPT MUST NEVER ENTER TELEMETRY',device_id:'desktop',
  });
  const pollId='22222222-3333-4444-8555-666666666666';
  polled=await request('/device/poll','GET',null,{
    'X-Launcher-Poll-Id':pollId,'X-Launcher-Worker-Id':'mayak-worker-1',
  });
  assert.equal(polled.data.job.id,job.id);
  assert.equal(logged.at(-1).reason,'job_claimed');
  assert.equal(logged.at(-1).job_id,job.id);
  assert.equal(logged.at(-1).poll_id,pollId);
  assert.equal(logged.at(-1).worker_id,'mayak-worker-1');

  polled=await request('/device/poll');
  assert.equal(polled.data.job,null);
  assert.equal(logged.at(-1).reason,'device_has_claimed_job');
  assert.equal(logged.at(-1).blocking_job_id,job.id);

  const telemetry=await request('/device/report','POST',{
    type:'heartbeat',schema_version:1,commands_enabled:true,active_revision:REV,installed_revision:REV,
    manifest_version:'0.4.0',runtime_integrity:'ok',runtime_loaded_at:new Date().toISOString(),updater:{state:'current'},
    telemetry_events:[{
      event_id:'11111111-2222-4333-8444-555555555555',
      worker_id:'mayak-worker-1',
      worker_loaded_at:new Date().toISOString(),
      revision:REV,
      at:new Date().toISOString(),
      event:'poll_skipped_busy',
      poll_id:'poll-17',
      claimed_job_id:job.id,
      duration_ms:5,
      prompt:'PRIVATE PROMPT MUST NEVER ENTER TELEMETRY',
      chat_url:'https://chatgpt.com/c/private-chat-id',
      token:DEVICE_TOKEN,
    },{
      event_id:'22222222-3333-4444-8555-666666666666',
      worker_id:'mayak-worker-1',
      worker_loaded_at:new Date().toISOString(),
      revision:REV,
      at:new Date().toISOString(),
      event:'goal_tab_cleanup_closed',
      goal_id:'goal-memory-mcp',
      goal_lane_id:'main',
      tab_id:77,
      count:2,
      removed_count:1,
      outcome:'removed',
      prompt:'PRIVATE PROMPT MUST NEVER ENTER TELEMETRY',
      chat_url:'https://chatgpt.com/c/private-chat-id',
      token:DEVICE_TOKEN,
    }],
  });
  assert.equal(telemetry.status,200);
  assert.equal(telemetry.data.telemetry_accepted,2);
  assert.equal(logged.findLast(item=>item.event==='device_heartbeat').telemetry_received,2);
  assert.equal(logged.findLast(item=>item.event==='device_heartbeat').telemetry_accepted,2);
  const events=logged.filter(item=>item.event==='extension_telemetry');
  const event=events.find(item=>item.telemetry_event==='poll_skipped_busy');
  assert.equal(event.device_id,'desktop');
  assert.equal(event.worker_id,'mayak-worker-1');
  assert.equal(event.claimed_job_id,job.id);
  const close=events.find(item=>item.telemetry_event==='goal_tab_cleanup_closed');
  assert.equal(close.goal_id,'goal-memory-mcp');
  assert.equal(close.goal_lane_id,'main');
  assert.equal(close.tab_id,77);
  assert.equal(close.count,2);
  assert.equal(close.removed_count,1);
  assert.equal(close.outcome,'removed');
  const serialized=JSON.stringify(logged);
  assert.equal(serialized.includes('PRIVATE PROMPT MUST NEVER ENTER TELEMETRY'),false);
  assert.equal(serialized.includes('private-chat-id'),false);
  assert.equal(serialized.includes(DEVICE_TOKEN),false);

  const bounded=await request('/device/report','POST',{
    type:'heartbeat',schema_version:1,commands_enabled:true,active_revision:REV,installed_revision:REV,
    manifest_version:'0.4.0',runtime_integrity:'ok',runtime_loaded_at:new Date().toISOString(),updater:{state:'current'},
    telemetry_events:Array.from({length:101},()=>({event:'poll_start'})),
  });
  assert.equal(bounded.status,200,'oversized optional telemetry must not suppress the heartbeat');
  assert.equal(bounded.data.telemetry_accepted,100);
});
