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

test('two Chrome profiles are online and each claims only its own MCP job',async t=>{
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
    prompt:'A task for the first Chrome profile',launcher:'Маяк',request_id:'two-chrome-mayak'
  });
  const fregatJob=await call('chatgpt_start',{
    prompt:'A task for the second Chrome profile',launcher:'Фрегат',request_id:'two-chrome-fregat'
  });
  assert.equal(mayakJob.device_id,'desktop');
  assert.equal(fregatJob.device_id,'fregat');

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
  const fregatClaim=await claim(fregatHeaders);
  assert.equal(mayakClaim.id,mayakJob.job_id);
  assert.equal(fregatClaim.id,fregatJob.job_id);
  assert.equal(mayakClaim.device_id,'desktop');
  assert.equal(fregatClaim.device_id,'fregat');
  await sent(mayakHeaders,mayakClaim,'https://chatgpt.com/c/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  await sent(fregatHeaders,fregatClaim,'https://chatgpt.com/c/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');

  assert.equal((await call('chatgpt_task_status',{job_id:mayakJob.job_id})).status,'sent');
  assert.equal((await call('chatgpt_task_status',{job_id:fregatJob.job_id})).status,'sent');
  assert.equal((await call('chatgpt_list_chats',{launcher:'Маяк'})).total,1);
  assert.equal((await call('chatgpt_list_chats',{launcher:'Фрегат'})).total,1);
  assert.equal(queue.deviceStatus('desktop').online,true);
  assert.equal(queue.deviceStatus('fregat').online,true);
});
