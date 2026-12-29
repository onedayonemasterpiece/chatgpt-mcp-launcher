import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {makeRelay} from '../relay/server.mjs';
import {FileQueue} from '../relay/queue.mjs';

const MCP_TOKEN='shared-mcp-token-000000000000000000000000';
const MAYAK_DEVICE_TOKEN='mayak-device-token-000000000000000000000';
const FREGAT_DEVICE_TOKEN='fregat-device-token-000000000000000000000';
function rpc(method,params,id=1) {return JSON.stringify({jsonrpc:'2.0',id,method,params});}
const auth=token=>({Authorization:'Bearer '+token,'Content-Type':'application/json'});

test('existing desktop device token is preserved and its display name becomes Маяк',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'launcher-mayak-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const queue=new FileQueue(join(dir,'queue.json'),{desktop:'existing-desktop-device-token-0000000000'});
  await queue.initialize();
  const device=queue.deviceStatus('desktop');
  assert.equal(device.name,'Маяк');
  assert.equal(device.book_slots,11);
});

test('new non-book tasks stay on Mayak while existing conversations remain owner-bound',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'launcher-multi-chrome-'));
  const {server,queue}=await makeRelay({
    file:join(dir,'queue.json'),
    mcpToken:MCP_TOKEN,
    devices:{
      desktop:{token:MAYAK_DEVICE_TOKEN,name:'Маяк',book_slots:11},
      fregat:{token:FREGAT_DEVICE_TOKEN,name:'Фрегат',book_slots:3}
    }
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+server.address().port;
  async function call(name,args={}) {
    const response=await fetch(base+'/mcp',{method:'POST',headers:auth(MCP_TOKEN),
      body:rpc('tools/call',{name,arguments:args})});
    const body=await response.json();
    assert.equal(response.status,200);
    return JSON.parse(body.result.content[0].text);
  }
  async function heartbeat(deviceId,deviceToken,revision) {
    const headers={
      ...auth(deviceToken),
      'X-Launcher-Device-Id':deviceId,
      'X-Launcher-Revision':revision
    };
    const response=await fetch(base+'/device/report',{method:'POST',headers,
      body:JSON.stringify({
        type:'heartbeat',schema_version:1,commands_enabled:true,
        active_revision:revision,installed_revision:revision,
        manifest_version:'0.4.0',runtime_integrity:'ok',
        runtime_loaded_at:new Date().toISOString(),updater:{state:'current'}
      })});
    assert.equal(response.status,200);
    const result=await response.json();
    assert.equal(result.ok,true);
    return headers;
  }
  async function claim(headers) {
    const response=await fetch(base+'/device/poll',{headers});
    assert.equal(response.status,200);
    return (await response.json()).job;
  }
  async function sent(headers,job,chatUrl) {
    const response=await fetch(base+'/device/report',{method:'POST',
      headers:{...headers,'Content-Type':'application/json'},
      body:JSON.stringify({job_id:job.id,status:'sent',chat_url:chatUrl,message:'sent'})});
    assert.equal(response.status,200);
  }

  const before=await call('chatgpt_list_devices');
  assert.deepEqual(before.devices.map(device=>device.name),['Маяк','Фрегат']);
  assert.deepEqual(before.devices.map(device=>device.book_slots),[11,3]);
  assert.deepEqual(before.devices.map(device=>device.online),[false,false]);

  const mayakJob=await call('chatgpt_start',{
    prompt:'A task without a device selector',request_id:'two-chrome-mayak'
  });
  const fregatJob=await call('chatgpt_start',{
    prompt:'A non-book task explicitly requesting Fregat',launcher:'Фрегат',device_id:'fregat',
    request_id:'two-chrome-fregat'
  });
  assert.equal(mayakJob.device_id,'desktop');
  assert.equal(fregatJob.device_id,'desktop','an explicit Fregat selector cannot move a non-book task');

  const mayakHeaders=await heartbeat('desktop',MAYAK_DEVICE_TOKEN,'a'.repeat(40));
  const fregatHeaders=await heartbeat('fregat',FREGAT_DEVICE_TOKEN,'b'.repeat(40));
  const mayakStatus=await call('chatgpt_device_status',{launcher:'Маяк'});
  const fregatStatus=await call('chatgpt_device_status',{launcher:'Фрегат'});
  assert.equal(mayakStatus.online,true);
  assert.equal(fregatStatus.online,true);
  assert.equal(mayakStatus.name,'Маяк');
  assert.equal(fregatStatus.name,'Фрегат');
  assert.equal(mayakStatus.active_revision,'a'.repeat(40));
  assert.equal(fregatStatus.active_revision,'b'.repeat(40));

  const mayakClaim=await claim(mayakHeaders);
  assert.equal(mayakClaim.id,mayakJob.job_id);
  assert.equal(mayakClaim.device_id,'desktop');
  assert.equal(await claim(fregatHeaders),null,'Fregat cannot claim queued non-book starts');
  await sent(mayakHeaders,mayakClaim,'https://chatgpt.com/c/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');

  const secondMayakClaim=await claim(mayakHeaders);
  assert.equal(secondMayakClaim.id,fregatJob.job_id,'Mayak drains the next non-book start');
  assert.equal(secondMayakClaim.device_id,'desktop');
  await sent(mayakHeaders,secondMayakClaim,'https://chatgpt.com/c/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');

  const mayakTaskStatus=await call('chatgpt_task_status',{job_id:mayakJob.job_id});
  const fregatTaskStatus=await call('chatgpt_task_status',{job_id:fregatJob.job_id});
  assert.equal(mayakTaskStatus.status,'sent');
  assert.equal(fregatTaskStatus.status,'sent');
  assert.equal(fregatTaskStatus.device_id,'desktop');
  await queue.modelReport({job_id:fregatJob.job_id,status:'done',summary:'Fixture task completed.'});

  const goal=await call('chatgpt_goal_set',{
    goal_id:'explicit-fregat-goal',goal_prompt:'Fixture goal routing check.',
    interval_minutes:60,enabled:false,launcher:'Фрегат',device_id:'fregat',lanes:[{id:'main'}]
  });
  assert.equal(goal.device_id,'desktop','goal_set selectors cannot route a goal to Fregat');

  // The actual profile owner remains authoritative for later conversation work.
  const mayakContinue=await call('chatgpt_continue',{
    chat_url:'https://chatgpt.com/c/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    prompt:'Continue the Mayak conversation',request_id:'two-chrome-mayak-continue'
  });
  assert.equal(mayakContinue.device_id,'desktop');
  const wrongProfile=await call('chatgpt_continue',{
    chat_url:'https://chatgpt.com/c/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    prompt:'Wrong profile must be rejected',launcher:'Фрегат',request_id:'two-chrome-wrong-owner'
  });
  assert.match(wrongProfile.error,/Conversation belongs to Chrome profile desktop/);
  const mayakContinueClaim=await claim(mayakHeaders);
  assert.equal(mayakContinueClaim.id,mayakContinue.job_id);
  await sent(mayakHeaders,mayakContinueClaim,'https://chatgpt.com/c/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
  assert.equal((await call('chatgpt_task_status',{job_id:mayakContinue.job_id})).status,'sent');

  assert.equal((await call('chatgpt_list_chats',{launcher:'Маяк'})).total,2);
  assert.equal((await call('chatgpt_list_chats',{launcher:'Фрегат'})).total,0);
  assert.equal(queue.deviceStatus('desktop').online,true);
  assert.equal(queue.deviceStatus('fregat').online,true);
});


test('foreground user work and due goals dispatch before book turns and tab cleanup',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'launcher-queue-priority-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const queue=new FileQueue(join(dir,'queue.json'),{
    desktop:MAYAK_DEVICE_TOKEN,fregat:FREGAT_DEVICE_TOKEN
  });
  await queue.initialize();
  const book=await queue.enqueue({
    action:'start',prompt:'Read queued test book',device_id:'desktop',
    slack_thread_url:'https://example.slack.com/archives/C0123456789/p1234567890123456',
    book:{books:[{ingestion_id:'aaaaaaaa-bbbb-4aaa-8aaa-aaaaaaaaaaaa',title:'Queue priority book'}],
      continuation_prompt:'Continue the book'}
  });
  await assert.rejects(queue.enqueue({action:'close',chat_url:'https://chatgpt.com/c/cccccccc-cccc-4ccc-8ccc-cccccccccccc',device_id:'desktop'}),
    /Invalid action/,'tab cleanup is local Chrome housekeeping and cannot enter Relay dispatch');
  const standalone=await queue.enqueue({action:'start',prompt:'Owner-requested standalone task',device_id:'desktop'});
  const goal=await queue.goalSet({
    goal_id:'queue-priority-goal',goal_prompt:'Run the due recurring goal.',
    interval_minutes:60,lanes:[{id:'main'}]
  });

  let claimed=await queue.claim('desktop');
  assert.equal(claimed.id,goal.lanes[0].last_job_id,'due goals share the foreground FIFO with standalone tasks');
  await queue.report('desktop',{job_id:claimed.id,status:'sent',
    chat_url:'https://chatgpt.com/c/11111111-1111-4111-8111-111111111111'});
  claimed=await queue.claim('desktop');
  assert.equal(claimed.id,standalone.id,'owner work is not held behind a book backlog');
  await queue.report('desktop',{job_id:claimed.id,status:'sent',
    chat_url:'https://chatgpt.com/c/22222222-2222-4222-8222-222222222222'});
  claimed=await queue.claim('desktop');
  assert.equal(claimed.id,book.id,'book work keeps using the shared reader queue after foreground work');
  await queue.report('desktop',{job_id:claimed.id,status:'sent',
    chat_url:'https://chatgpt.com/c/33333333-3333-4333-8333-333333333333'});
  claimed=await queue.claim('desktop');
  assert.equal(claimed,null,'no Relay close job is left after foreground and book work');
});