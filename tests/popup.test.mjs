import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';

const src=await readFile(new URL('../extension/popup.js',import.meta.url),'utf8');
const html=await readFile(new URL('../extension/popup.html',import.meta.url),'utf8');
const manifest=JSON.parse(await readFile(new URL('../extension/manifest.json',import.meta.url),'utf8'));

test('tabGroups remains optional so an update never disables an older installed extension',()=>{
 assert.ok(!manifest.permissions.includes('tabGroups'),'do not add a required permission during automatic update');
 assert.ok(manifest.optional_permissions.includes('tabGroups'),'tab grouping is opt-in');
});

test('popup requests Chrome match-pattern without port, preserves exact fetch origin',async()=>{
 const elements=new Map();
 for(const id of ['url','device','token','enabled','save','poll','status','refresh','deviceName','deviceCapacity','activeRevision','installedRevision','manifestVersion','integrity','updateStatus','heartbeatStatus','tabGroupPermission','enableTabGroups','updateNow','exportLog','logInfo','scheduledTasks']){
   elements.set(id,{value:'',checked:false,disabled:false,textContent:'',handlers:{},children:[],append(...nodes){this.children.push(...nodes);},replaceChildren(...nodes){this.children=[...nodes];},
     addEventListener(event,fn){this.handlers[event]=fn;}});
 }
 const popup=id=>elements.get(id);
 const config={};
 const requests=[];
 let exportedBlob=null,downloadedName=null,downloadClicked=false;
 class TestURL extends URL {
   static createObjectURL(blob){exportedBlob=blob;return 'blob:launcher-log';}
   static revokeObjectURL(){}
 }
 const link={href:'',download:'',click(){downloadClicked=true;downloadedName=this.download;},remove(){}};
 const permissionRequests=[];
 let tabGroupsGranted=false;
 let manualUpdater={state:'current',checked_at:'2026-10-21T13:00:00Z',check_id:'a'.repeat(32),trigger:'scheduled'};
 let runningRevision='a'.repeat(40), installedRevision='a'.repeat(40);
 const callbacks=[];
 const chrome={
   storage:{local:{get:async()=>({}),set:async()=>{}}},
   permissions:{
     request:async(req)=>{
       if(req.permissions?.includes('tabGroups')) {permissionRequests.push('tabGroups');tabGroupsGranted=true;return true;}
       requests.push(req.origins[0]);return true;
     },
     contains:async(req)=>req.permissions?.includes('tabGroups')?tabGroupsGranted:false,
   },
   runtime:{sendMessage:async(msg)=>{
     if(msg.type==='GET_TELEMETRY_EXPORT') return {
       schema_version:1,device_id:'desktop',event_count:2,dropped_events:1,pending_uploads:1,
       events:[{event:'worker_boot',sequence:1},{event:'poll_response',sequence:2}],
     };
     if(msg.type==='GET_UPDATE_STATUS') return manualUpdater;
     if(msg.type==='GET_SCHEDULED_TASKS') return {tasks:[
       {scheduled_at:'2099-01-03T08:30:00.000Z',label:'Цель: rkb-comments · comments'},
       {scheduled_at:'2099-01-03T09:00:00.000Z',label:'Тестовая задача'},
     ]};
     if(msg.type==='GET_VERSION') return {
       active_revision:runningRevision,installed_revision:installedRevision,
       manifest_version:'0.4.1',runtime_integrity:'ok',
       device_name:'Маяк',book_slots:11,
       updater:manualUpdater,
       last_heartbeat_at:'2026-10-21T13:01:00Z'
     };
     if(msg.config) Object.assign(config,msg.config);
     return {ok:true};
   }},
 };
 runInNewContext(src,{chrome,document:{getElementById:popup,createElement:tag=>tag==='a'?link:{tagName:tag,className:'',textContent:'',children:[],append(...nodes){this.children.push(...nodes);}},body:{appendChild:()=>{}}},
   URL:TestURL,Blob,console,setTimeout:fn=>{fn();return 1;},
   setInterval:fn=>{callbacks.push(fn);return callbacks.length;},clearInterval:()=>{}});
 popup('url').value='http://127.0.0.1:8177';
 popup('device').value='desktop';
 popup('token').value='x'.repeat(24);
 popup('enabled').checked=true;
 await popup('save').handlers.click();
 assert.equal(requests[0],'http://127.0.0.1/*');
 assert.equal(config.url,'http://127.0.0.1:8177');
 assert.equal(config.enabled,true);
 assert.match(popup('status').textContent,/Настройки сохранены/);
 assert.equal(popup('activeRevision').textContent,'a'.repeat(40));
 assert.equal(popup('installedRevision').textContent,'a'.repeat(40));
 assert.equal(popup('deviceName').textContent,'Маяк');
 assert.equal(popup('deviceCapacity').textContent,' · 11 слотов РКБ');
 assert.equal(popup('tabGroupPermission').textContent,'не включено');
 await popup('refresh').handlers.click();
 assert.equal(popup('scheduledTasks').children.length,2,'popup lists upcoming scheduled tasks');
 assert.ok(popup('scheduledTasks').children[0].children[0].textContent.length>0,'scheduled time is visible');
 assert.equal(popup('scheduledTasks').children[0].children[1].textContent,'Цель: rkb-comments · comments');
 assert.equal(popup('enableTabGroups').hidden,false);
 popup('url').value='https://relay.example.org:8443/path';
 await popup('save').handlers.click();
 assert.equal(requests[1],'https://relay.example.org/*');
 assert.equal(config.url,'https://relay.example.org:8443/path');
 assert.match(html,/id="updateNow"[^>]+href="chatgpt-mcp-update:\/\/check"/);
 assert.equal(typeof popup('updateNow').handlers.click,'function');
 await popup('enableTabGroups').handlers.click();
 assert.deepEqual(permissionRequests,['tabGroups'],'tab group permission is requested only after an explicit button click');
 assert.equal(popup('tabGroupPermission').textContent,'включено');
 assert.equal(popup('enableTabGroups').hidden,true);
 popup('updateNow').handlers.click();
 assert.match(popup('status').textContent,/Запрашиваю проверку обновлений/);
 assert.equal(callbacks.length,1);
 manualUpdater={state:'current',checked_at:'2026-10-21T13:01:00Z',check_id:'b'.repeat(32),trigger:'scheduled'};
 await callbacks[0]();
 assert.match(popup('status').textContent,/Запрашиваю проверку обновлений/,'scheduled task must not confirm a manual click');
 manualUpdater={state:'current',checked_at:'2026-10-21T13:02:00Z',check_id:'c'.repeat(32),trigger:'manual'};
 await callbacks[0]();
 assert.match(popup('status').textContent,/Обновлений нет/);
 assert.match(popup('updateStatus').textContent,/Ручная проверка/);
 installedRevision='b'.repeat(40);
 await popup('refresh').handlers.click();
 assert.match(popup('updateStatus').textContent,/Файлы обновлены, но Chrome ещё исполняет предыдущую версию/);
 assert.match(popup('integrity').textContent,/ожидается активация/);

 assert.equal(typeof popup('exportLog').handlers.click,'function','popup exposes the local log download');
 await popup('exportLog').handlers.click();
 assert.ok(downloadClicked);
 assert.match(downloadedName,/^chatgpt-launcher-desktop-.*\.jsonl$/);
 assert.ok(exportedBlob);
 assert.equal(exportedBlob.type,'application/x-ndjson;charset=utf-8');
 const lines=(await exportedBlob.text()).trimEnd().split('\n');
 assert.equal(lines.length,3,'export is one metadata line followed by one line per event');
 assert.equal(JSON.parse(lines[0]).record_type,'launcher_log_export');
 assert.equal(JSON.parse(lines[1]).event,'worker_boot');
 assert.equal(JSON.parse(lines[2]).event,'poll_response');
 assert.match(popup('logInfo').textContent,/Событий: 2/);
 assert.match(popup('status').textContent,/Журнал выгружен в JSONL/);
 assert.equal(popup('exportLog').disabled,false);
});
