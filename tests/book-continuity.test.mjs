import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {FileQueue} from '../relay/queue.mjs';
import {makeRelay,bookActivityReaderFromEnv,bookNoticeText} from '../relay/server.mjs';

const ING1='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const ING2='11111111-2222-3333-4444-555555555555';
const ING3='99999999-aaaa-bbbb-cccc-dddddddddddd';
const CHAT='https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const NEXT='https://chatgpt.com/c/11111111-2222-3333-4444-555555555555';
const THIRD='https://chatgpt.com/c/99999999-aaaa-bbbb-cccc-dddddddddddd';
const THREAD='https://mira-projects.slack.com/archives/C0C8RT9JB2P/p1792868771439369';
const CONTINUE='Продолжай. Сначала book_ingest(status) по указанному ingestion_id. Принятые страницы не повторяй.';
const DEVICE='test-device-token-00000000000000000000';

test('a completed book rollover without its new address starts the next reader without targeting the old chat',async t=>{
  const f=await fixture(t);const first=await f.start();await f.deliver(first);
  await f.activity(first);await f.q.modelReport({job_id:first.job_id,status:'done'});
  const saved=JSON.parse(await readFile(f.file,'utf8'));saved.chats=[];
  await writeFile(f.file,JSON.stringify(saved));
  const q=new FileQueue(f.file,{desktop:DEVICE},{now:f.now});await q.initialize();
  const activity=pages=>q.bookActivity({book_task_id:first.job_id,state:'staged',next_action:'continue_pages',
    last_operation_at:new Date(f.now()).toISOString(),accepted_pages:pages,next_cursor:String(pages)});
  await activity(15);await q.tick();
  const rollover=await q.claim('desktop');
  assert.equal(rollover.delivery_action,'start');
  await q.report('desktop',{job_id:rollover.id,status:'blocked',
    message:'Composer contents changed before submission; draft left for manual review',
    page_state:{url_kind:'home',composer_text:'our_prompt',answering:false,user_messages:0,assistant_messages:0}});
  await q.modelReport({job_id:rollover.id,status:'started'});
  await activity(18);await q.tick();
  assert.equal(await q.claim('desktop'),null,'a running reader must not be replaced');
  await assert.rejects(q.enqueue({action:'continue',chat_url:CHAT,prompt:'Do not resend',request_id:'manual'}),
    /new chat address still needs review/,'the generic uncertain-address fence stays intact');
  f.advance(21*60_000); // The existing replacement throttle has elapsed during this reader.
  await q.modelReport({job_id:rollover.id,status:'blocked',summary:'MCP images no longer display; current turn ended'});
  await activity(18);await q.tick();
  const next=await q.claim('desktop');
  assert.ok(next,'completed reader with accepted progress must not wait forever for its address');
  assert.equal(next.action,'start');assert.equal(next.chat_url,null);
  assert.equal(next.book_task_id,first.job_id);assert.equal(next.book_index,0);
  assert.match(next.prompt,new RegExp(ING1));
  assert.equal(q.status(rollover.id).chat_url,null,'the missing new address is not fabricated from the old chat');
});

test('model callback proves delivery after a browser composer block without a resend',async t=>{
  const f=await fixture(t);const first=await f.start();
  const claimed=await f.q.claim('desktop');
  await f.q.report('desktop',{job_id:claimed.id,status:'blocked',
    message:'Composer contents changed before submission; draft left for manual review',
    page_state:{url_kind:'home',composer_text:'our_prompt',answering:false,user_messages:0,assistant_messages:0}});
  const before=JSON.parse(await readFile(f.file,'utf8'));
  await f.q.modelReport({job_id:first.job_id,status:'started'});
  const after=JSON.parse(await readFile(f.file,'utf8'));
  assert.equal(f.q.status(first.job_id).status,'sent','the exact conversation callback proves delivery');
  assert.equal(f.q.status(first.job_id).model_status,'started');
  await f.q.report('desktop',{job_id:first.job_id,status:'sent',chat_url:CHAT,
    message:'New chat created via Send button. Reasoning control was not found in this composer.',
    page_state:{url_kind:'conversation',composer:'present',composer_text:'empty',answering:true,user_messages:1,assistant_messages:0}});
  assert.match(f.q.status(first.job_id).message,/Reasoning control was not found/,
    'the late Chrome receipt survives the same sent status');
  assert.equal(f.q.status(first.job_id).page_state.answering,true);
  assert.equal(f.q.status(first.job_id).result_chat_url,CHAT);
  assert.equal(after.jobs.length,before.jobs.length,'no replacement or resend is created');
  const cycle=after.book_cycles[first.job_id];
  assert.equal(cycle.started_at,f.now(),'start the existing work clock on proved delivery');
  f.advance(60_000);await f.q.modelReport({job_id:first.job_id,status:'progress'});
  assert.deepEqual(JSON.parse(await readFile(f.file,'utf8')).book_cycles[first.job_id],cycle,
    'later callbacks preserve the existing work clock');
});

test('book power follows complete TEXT/SEM growth, not launches or status traffic',async t=>{
  const f=await fixture(t);const first=await f.start();await f.deliver(first);
  const sample=async(completed_pages,accepted_pages=completed_pages)=>f.q.bookActivity({
    book_task_id:first.job_id,state:'staged',next_action:'continue_pages',
    last_operation_at:new Date(f.now()).toISOString(),accepted_pages,completed_pages});
  await sample(0);assert.equal(f.q.bookPower().productive_books,0);
  await sample(0,4);assert.equal(f.q.bookPower().productive_books,0,'TEXT alone is not complete');
  await sample(4);assert.equal(f.q.bookPower().productive_books,1);
  assert.equal(f.q.bookPower().target_books,11);
  f.advance(20*60_000+1);await sample(4);
  assert.equal(f.q.bookPower().productive_books,0,'status refresh does not renew page production');
  const notices=f.q.pendingBookNotices().filter(n=>n.kind==='no_progress');
  assert.equal(notices.length,1,'existing notice reports loss of complete-page production');
  await sample(4);assert.equal(f.q.pendingBookNotices().filter(n=>n.kind==='no_progress').length,1);
  await sample(5);assert.equal(f.q.bookPower().productive_books,1);
  assert.equal(f.q.pendingBookNotices().filter(n=>n.kind==='no_progress').length,0);
  await f.activity(first,'finalized');assert.equal(f.q.bookPower().productive_books,0,'a completed book is not a working slot');
});

test('archived completed reader clears a fully served rest before its next book',async t=>{
  const f=await fixture(t);const first=await f.start([{ingestion_id:ING1},{ingestion_id:ING2}]);
  await f.deliver(first);await f.q.modelReport({job_id:first.job_id,status:'done'});
  await f.activity(first,'finalized');
  const saved=JSON.parse(await readFile(f.file,'utf8'));
  const old=saved.jobs.find(j=>j.id===first.job_id);
  saved.jobs=saved.jobs.filter(j=>j.id!==first.job_id);
  saved.request_receipts.push({device_id:old.device_id,request_id:old.request_id,
    action:old.action,job:{...old,archived:true}});
  saved.book_cycles[first.job_id]={started_at:f.now()-4*60*60_000,resume_at:null};
  await writeFile(f.file,JSON.stringify(saved));f.advance(24*60*60_000);
  const restored=new FileQueue(f.file,{desktop:DEVICE},{now:f.now});await restored.initialize();
  await restored.tick();
  const next=await restored.claim('desktop');
  assert.equal(next?.book_index,1,'archival does not turn a completed reader into working time');
  assert.match(next.prompt,new RegExp(ING2));
});

test('a legacy device cycle preserves independent work start and rest for every existing window',async t=>{
  const f=await fixture(t,{random:()=>0});
  const first=await f.start([{ingestion_id:ING1}],'legacy-first');
  const second=await f.start([{ingestion_id:ING2}],'legacy-second');
  await f.deliver(first,CHAT);
  await f.deliver(second,NEXT);
  const started=f.now();
  for(const cycle of [{started_at:started},{started_at:started,resume_at:started+90*60_000}]) {
    const state=JSON.parse(await readFile(f.file,'utf8'));
    state.book_cycles[first.job_id]=cycle;
    state.book_cycles[second.job_id]=cycle;
    await writeFile(f.file,JSON.stringify(state));
    const restored=new FileQueue(f.file,{desktop:DEVICE},{now:f.now,random:()=>0.99});
    await restored.initialize();
    await restored.enqueue({action:'start',prompt:'Persist migrated fixture',request_id:'persist-'+!!cycle.resume_at});
    const saved=JSON.parse(await readFile(f.file,'utf8'));
    assert.deepEqual(saved.book_cycles[first.job_id],cycle);
    assert.deepEqual(saved.book_cycles[second.job_id],cycle);
    assert.equal(saved.book_cycles.desktop,undefined);
    assert.deepEqual(saved.jobs.slice(0,state.jobs.length),state.jobs,'migration does not fabricate job outcomes');
    assert.deepEqual(saved.book_tasks,state.book_tasks,'migration preserves independent books and private prompts');
  }
});


async function fixture(t,{random=Math.random,bookConcurrency=11,bookWorkMs}={}) {
  const dir=await mkdtemp(join(tmpdir(),'launcher-book-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,'queue.json');
  let time=Date.parse('2026-10-30T06:00:00Z');
  const now=()=>time;
  const q=new FileQueue(file,{desktop:DEVICE},{now,random,bookConcurrency,...(bookWorkMs===undefined?{}:{bookWorkMs})});
  await q.initialize();
  const start=async(books=[{ingestion_id:ING1}],request_id='books-1')=>q.enqueue({
    action:'start',request_id,prompt:'Начни импорт первой книги.',
    slack_thread_url:THREAD,book:{books:books.map((book,index)=>({...book,title:book.title||`Test book ${index+1}`})),continuation_prompt:CONTINUE}
  });
  const deliver=async(job,url=CHAT)=>{
    const claimed=await q.claim('desktop');
    assert.equal(claimed?.id,job.job_id||job.id);
    await q.report('desktop',{job_id:claimed.id,status:'sent',chat_url:url});
    return claimed;
  };
  const activity=async(job,state='staged',last_operation_at=new Date(time).toISOString(),accepted_pages=14,completed_pages=accepted_pages)=>{
    const next_action={staged:'continue_pages',processing:'wait',finalized:'done',failed:'blocker'}[state];
    return q.bookActivity({book_task_id:job.job_id||job.id,state,next_action,last_operation_at,
      total_pages:accepted_pages,accepted_pages,completed_pages,
      semantic_pending_pages:Math.max(0,accepted_pages-completed_pages),next_cursor:'40'});
  };
  return {q,file,now,start,deliver,activity,advance(ms){time+=ms;}};
}


// Owner decision 03.11: one client refusal gets one honest retry in a new chat, silently.
async function refusedOnce(f,taskId,jobId) {
  await f.q.modelReport({job_id:jobId,status:'blocked',failure_kind:'client_safety_rejection',summary:'First refusal'});
  await f.q.tick();
  assert.equal(f.q.status(taskId).book_task.state,'active','a single refusal does not end the book');
  assert.equal(f.q.pendingBookNotices().length,0,'a single refusal is not reported');
  f.advance(19*60_000);
  await f.q.tick();
  assert.equal(await f.q.claim('desktop'),null,'retry waits 20 minutes');
  f.advance(60_000);
  await f.q.tick();
  const retry=await f.q.claim('desktop');
  assert.equal(retry?.action,'start','retry runs in a NEW chat');
  assert.equal(retry.chat_url,null);
  assert.match(retry.own_text,new RegExp(f.q.status(taskId).book_task.ingestion_id));
  await f.q.report('desktop',{job_id:retry.id,status:'sent',chat_url:THIRD});
  return retry;
}

test('a proven unsent draft-blocked first book start resumes without RKB activity',async t=>{
  const f=await fixture(t);const first=await f.start();
  const claimed=await f.q.claim('desktop');
  await f.q.report('desktop',{job_id:claimed.id,status:'blocked',
    message:'An unsent draft already exists; not overwriting it',
    page_state:{url_kind:'home',composer:'present',composer_text:'other_draft',user_messages:0,assistant_messages:0}});
  f.advance(5*60_000);await f.q.tick();
  const next=await f.q.claim('desktop');
  assert.equal(next?.action,'start');
  assert.equal(next.book_task_id,first.job_id);
  assert.equal(next.book_index,0);
  assert.equal(f.q.status(first.job_id).status,'blocked','original evidence is not fabricated as sent or done');
  await f.q.report('desktop',{job_id:next.id,status:'blocked',
    message:'An unsent draft already exists; not overwriting it',
    page_state:{url_kind:'home',composer:'present',composer_text:'other_draft',user_messages:0,assistant_messages:0}});
  f.advance(60_000);await f.q.tick();
  assert.equal(await f.q.claim('desktop'),null,'existing replacement throttle still prevents a retry loop');
});

test('a verified own unsent first-book prompt uses the existing automatic replacement',async t=>{
  const f=await fixture(t);const first=await f.start();
  await f.q.claim('desktop');
  await f.q.report('desktop',{job_id:first.job_id,status:'needs_review',
    message:'Submitted via Enter, but delivery was not verified. Do not retry automatically.',
    page_state:{url_kind:'home',composer:'present',composer_text:'our_prompt',user_messages:0,assistant_messages:0}});
  assert.equal(f.q.status(first.job_id).proven_unsent,true);
  f.advance(60_000);await f.q.tick();
  const next=await f.q.claim('desktop');
  assert.equal(next?.action,'start','known unsent work must not wait for twenty-minute silence');
  assert.equal(next.book_task_id,first.job_id);
  assert.equal(next.book_index,0);
  assert.equal(next.chat_url,null);
  assert.equal(f.q.status(first.job_id).status,'blocked');
  await f.q.report('desktop',{job_id:next.id,status:'needs_review',
    page_state:{url_kind:'home',composer:'present',composer_text:'our_prompt',user_messages:0,assistant_messages:0}});
  f.advance(60_000);await f.q.tick();
  assert.equal(await f.q.claim('desktop'),null,'the existing replacement throttle is retained');
});

test('uncertain delivery and other blocked starts never use the unsent-draft continuation',async t=>{
  for(const changed of [
    {status:'needs_review'},
    {status:'needs_review',message:'failure_kind=client_safety_rejection. Explicit refusal',page_state:{url_kind:'home',composer_text:'our_prompt',user_messages:0,assistant_messages:0}},
    {message:'This call was blocked by OpenAI safety systems'},
    {page_state:{url_kind:'conversation',composer_text:'other_draft',user_messages:1,assistant_messages:0}},
    {proven_unsent:true,page_state:{url_kind:'home',composer_text:'our_prompt',user_messages:0,assistant_messages:0}},
    {status:'needs_review',page_state:{url_kind:'home',composer_text:'our_prompt',user_messages:1,assistant_messages:0}},
  ]) await t.test(JSON.stringify(changed),async t=>{
    const f=await fixture(t);await f.start();const first=await f.q.claim('desktop');
    await f.q.report('desktop',{job_id:first.id,status:'blocked',
      message:'An unsent draft already exists; not overwriting it',
      page_state:{url_kind:'home',composer:'present',composer_text:'other_draft',user_messages:0,assistant_messages:0},
      ...changed});
    f.advance(5*60_000);await f.q.tick();
    assert.equal(await f.q.claim('desktop'),null);
  });
});

test('current book queue time does not consume its browser execution lease',async t=>{
  const f=await fixture(t);const book=await f.start();
  const ordinary=await f.q.enqueue({action:'start',prompt:'Unrelated request',request_id:'ordinary'});
  f.advance(16*60_000);
  assert.equal(f.q.status(book.job_id).status,'queued','an assigned book remains durable while waiting behind another window');
  assert.equal(f.q.status(ordinary.job_id).status,'expired','ordinary request staleness is unchanged');
  const picked=await f.q.claim('desktop');assert.equal(picked?.id,book.job_id);
  assert.equal(picked.claimed_at,new Date(f.now()).toISOString(),'execution lease starts at actual pickup');
  f.advance(16*60_000);
  assert.equal(f.q.status(book.job_id).status,'needs_review','an unreported send remains unknown after the original claim timeout');
});

test('queue wait does not consume a delivered reader silence interval',async t=>{
  const f=await fixture(t);const first=await f.start();const queuedAt=f.now();
  f.advance(16*60_000);await f.deliver(first);await f.q.modelReport({job_id:first.job_id,status:'started'});
  f.advance(5*60_000);await f.activity(first,'staged',new Date(queuedAt).toISOString(),0);
  await f.q.tick();assert.equal(await f.q.claim('desktop'),null,'a freshly started reader must not get a premature replacement');
  f.advance(15*60_000);await f.activity(first,'staged',new Date(queuedAt).toISOString(),0);
  await f.q.tick();const next=await f.q.claim('desktop');
  assert.ok(next);assert.notEqual(next.id,first.job_id);assert.equal(next.book_task_id,first.job_id);
});

test('queue compaction retains the active book current final receipt',async t=>{
  const f=await fixture(t);const first=await f.start();await f.deliver(first);
  await f.q.modelReport({job_id:first.job_id,status:'failed',summary:'Local schema failure'});
  const state=JSON.parse(await readFile(f.file,'utf8'));
  state.jobs.push(...Array.from({length:499},(_,i)=>({id:'old-closed-'+i,action:'close',
    status:'closed',device_id:'desktop',created_at:new Date(f.now()).toISOString()})));
  await writeFile(f.file,JSON.stringify(state));
  const restored=new FileQueue(f.file,{desktop:DEVICE},{now:f.now});await restored.initialize();
  await restored.enqueue({action:'start',prompt:'Independent fixture work',request_id:'unrelated'});
  assert.equal(restored.status(first.job_id)?.model_status,'failed');
  assert.equal((JSON.parse(await readFile(f.file,'utf8'))).jobs.length,500);
});

test('RKB finalized book advances after an archived infrastructure-blocked turn',async t=>{
  const f=await fixture(t);const first=await f.start([{ingestion_id:ING1},{ingestion_id:ING2}]);
  await f.deliver(first);await f.q.modelReport({job_id:first.job_id,status:'blocked',summary:'Target warming'});
  const state=JSON.parse(await readFile(f.file,'utf8'));
  const job=state.jobs.find(j=>j.id===first.job_id);
  state.jobs=state.jobs.filter(j=>j.id!==job.id);
  const {prompt,handoff_prefix,model_summary,model_progress,...receipt}=job;
  state.request_receipts.push({device_id:job.device_id,request_id:job.request_id,
    action:job.action,job:{...receipt,archived:true}});
  await writeFile(f.file,JSON.stringify(state));
  const restored=new FileQueue(f.file,{desktop:DEVICE},{now:f.now});await restored.initialize();
  await restored.bookActivity({book_task_id:first.job_id,state:'finalized',next_action:'done',accepted_pages:132});
  await restored.tick();
  const next=await restored.claim('desktop');
  assert.equal(next?.action,'start');assert.equal(next?.book_index,1);
  assert.equal(next?.book_task_id,first.job_id);
});

test('a pruned final book receipt still drives the existing ordinary handoff',async t=>{
  for(const terminal of ['failed','blocked','unknown','safety']) await t.test('archived '+terminal,async t=>{
    const blocked=terminal!=='failed';
    const f=await fixture(t);const first=await f.start();await f.deliver(first);
    await f.activity(first,'staged',new Date(f.now()).toISOString(),0);
    await f.q.modelReport({job_id:first.job_id,status:['blocked','safety'].includes(terminal)?'blocked':'failed',summary:'Fixture terminal report',
      ...(terminal==='safety'?{failure_kind:'client_safety_rejection'}:{})});
    const state=JSON.parse(await readFile(f.file,'utf8'));
    const job=state.jobs.find(j=>j.id===first.job_id);
    state.jobs=state.jobs.filter(j=>j.id!==job.id);
    state.jobs.push({...job,id:'older-live-predecessor',created_at:new Date(f.now()-60_000).toISOString(),model_status:'started'});
    if(terminal==='unknown'){job.model_status=null;job.status='needs_review';}
    const {prompt,handoff_prefix,model_summary,model_progress,...receipt}=job;
    state.request_receipts.push({device_id:job.device_id,request_id:job.request_id,
      action:job.action,job:{...receipt,archived:true}});
    await writeFile(f.file,JSON.stringify(state));
    f.advance(21*60_000);
    const restored=new FileQueue(f.file,{desktop:DEVICE},{now:f.now});await restored.initialize();
    await restored.bookActivity({book_task_id:first.job_id,state:'staged',next_action:'continue_pages',
      last_operation_at:new Date(f.now()-21*60_000).toISOString(),accepted_pages:0});
    await restored.tick();
    const next=await restored.claim('desktop');
    if(blocked)assert.equal(next,null,'an archived blocked summary cannot be inferred as permission to continue');
    else {
      assert.equal(next?.action,'start','the existing unknown-count rollover remains unchanged');
      assert.equal(next.chat_url,null);
      assert.equal(next.book_task_id,first.job_id);assert.equal(next.book_index,0);
      const saved=JSON.parse(await readFile(f.file,'utf8'));
      assert.equal(saved.jobs.find(j=>j.id===next.id).request_id,'book-next-'+first.job_id,'the newest archived receipt remains authoritative over an older live predecessor');
      assert.equal((JSON.parse(await readFile(f.file,'utf8'))).request_receipts[0].job.model_status,'failed');
    }
  });
});

test('status-only activity is not import progress; accepted pages resume a completed reader',async t=>{
  const f=await fixture(t);
  const first=await f.start();
  await f.deliver(first);
  await f.activity(first);
  await f.q.modelReport({job_id:first.job_id,status:'started'});
  f.advance(60_000);
  await f.activity(first); // status ran, but the original page was unavailable: still 14 accepted.
  await f.q.modelReport({job_id:first.job_id,status:'done',summary:'Page unavailable, no new pages accepted'});
  await f.q.tick();
  assert.equal(await f.q.claim('desktop'),null,'a status timestamp must not immediately repeat the failed read');
  const restored=new FileQueue(f.file,{desktop:DEVICE},{now:f.now});
  await restored.initialize();
  await restored.tick();
  assert.equal(await restored.claim('desktop'),null,'restart preserves the same progress baseline');
  f.advance(60_000);
  await restored.bookActivity({book_task_id:first.job_id,state:'staged',next_action:'continue_pages',
    last_operation_at:new Date(f.now()).toISOString(),accepted_pages:15,next_cursor:'41'});
  await restored.tick();
  const next=await restored.claim('desktop');
  assert.equal(next?.action,'start','a newly accepted page resumes in a fresh chat');
  assert.equal(next.chat_url,null);
});

test('book title survives persistence and appears in prompts/notices; missing title is rejected',async t=>{
  const f=await fixture(t);
  const title='Кёнигсбергский зоопарк';
  const first=await f.start([{ingestion_id:ING1,title}],'titled-book');
  const claimed=await f.deliver(first);
  assert.ok(claimed.own_text.startsWith(`(Книга 1 из 1: «${title}», ingestion_id=${ING1}`));
  assert.equal(JSON.parse(await readFile(f.file,'utf8')).book_tasks[0].books[0].title,title);
  await f.activity(first,'failed');await f.q.tick();
  const reloaded=new FileQueue(f.file,{desktop:DEVICE},{now:f.now});
  await reloaded.initialize();
  const notice=reloaded.pendingBookNotices()[0];
  assert.equal(notice.title,title);
  assert.ok(bookNoticeText(notice).includes(`book=«${title}» 1/1; ingestion_id=${ING1}`));
  await assert.rejects(f.start([{ingestion_id:ING3,title:'x'.repeat(301)}],'too-long-title'),/book.books\[\].title/);

  const legacy=await fixture(t);
  const old=await legacy.start([{ingestion_id:ING2}],'titled-by-test-fixture');
  assert.ok((await legacy.deliver(old)).own_text.startsWith('(Книга 1 из 1: «Test book 1»'));
  await legacy.activity(old,'failed');await legacy.q.tick();
  assert.ok(bookNoticeText(legacy.q.pendingBookNotices()[0]).includes('Test book 1'));
  await assert.rejects(legacy.q.enqueue({action:'start',prompt:'Import',slack_thread_url:THREAD,
    book:{books:[{ingestion_id:ING3}],continuation_prompt:CONTINUE}}),/book.books\[\]\.title/);
});

test('30-minute active reading creates no browser probes; a completed turn starts a fresh chat',async t=>{
  const f=await fixture(t);
  const first=await f.start();
  const initial=await f.deliver(first);
  assert.match(initial.own_text,new RegExp(ING1),'first window receives its book selector');
  assert.doesNotMatch(initial.prompt,/после пяти wait подряд/,'warming must not end a reader before READY');
  await f.activity(first);
  await f.q.modelReport({job_id:first.job_id,status:'started'});
  for(let minute=0;minute<30;minute++) {
    f.advance(60_000);
    await f.activity(first,'staged',new Date(f.now()).toISOString(),15+minute,15+minute);
    await f.q.tick();
    assert.equal(await f.q.claim('desktop'),null,'real TEXT+SEM page growth keeps the current reader');
  }
  await f.activity(first,'staged',new Date(f.now()).toISOString(),45,45);
  await f.q.modelReport({job_id:first.job_id,status:'done',summary:'End of a real working turn'});
  await f.q.tick();
  const next=await f.q.claim('desktop');
  assert.equal(next.action,'start');
  assert.equal(next.chat_url,null);
  assert.match(next.own_text,/book_ingest\(status\)/);
  assert.equal(next.slack_thread_url,null,'no per-turn Slack messages');
  assert.equal(f.q.status(first.job_id).book_task.state,'active');
  await f.q.tick();
  assert.equal(await f.q.claim('desktop'),null,'one in-flight continuation');
});

test('20 minutes only with staged/continue_pages and RKB last_operation_at: one successor',async t=>{
  const f=await fixture(t);
  const first=await f.start();
  await f.deliver(first);
  const previous=new Date(f.now()-60_000).toISOString();
  await f.activity(first,'staged',previous);
  f.advance(21*60_000);
  await f.q.bookActivity({book_task_id:first.job_id,state:'unavailable'});
  await f.q.tick();
  assert.equal(await f.q.claim('desktop'),null,'unavailable RKB cannot start a replacement or browser probe');
  await f.activity(first,'staged',previous);
  await Promise.all([f.q.tick(),f.q.tick()]);
  const replacement=await f.q.claim('desktop');
  assert.equal(replacement.action,'start');
  assert.equal(replacement.previous_chat_url,CHAT);
  assert.equal(replacement.handoff_reason,'book_silent');
  assert.doesNotMatch(replacement.own_text,/Используй предыдущий чат как контекст/);
  assert.doesNotMatch(replacement.own_text,/Продолжение работы из чата|Исходный prompt предыдущего чата/);
  assert.ok(!replacement.own_text.includes(CHAT),'the book driver owns handoff; reader must not inspect the predecessor');
  assert.ok(!replacement.own_text.includes(CONTINUE),'caller text is not forwarded; MCP instructions rule the import');
  assert.equal(replacement.slack_thread_url,null);
  await f.q.tick();
  assert.equal(await f.q.claim('desktop'),null);
  await f.q.report('desktop',{job_id:replacement.id,status:'sent',chat_url:NEXT});
  const recovered=new FileQueue(f.file,{desktop:DEVICE},{now:f.now});
  await recovered.initialize();
  await recovered.tick();
  assert.equal(await recovered.claim('desktop'),null,'no second successor after restart');
  assert.equal(recovered.status(first.job_id).book_task.current_job_id,replacement.id);
});

test('finished turn waits for RKB readiness and then starts a fresh chat after a cold interval',async t=>{
  const f=await fixture(t);
  const first=await f.start();
  await f.deliver(first);
    await f.activity(first,'staged',new Date(f.now()).toISOString(),13);
  f.advance(1);
  const oldOperation=new Date(f.now()).toISOString();
  await f.activity(first,'processing',oldOperation);
  await f.q.modelReport({job_id:first.job_id,status:'done',summary:'Ordinary native wait'});
  f.advance(35*60_000);
  await f.activity(first,'processing',oldOperation);
  await f.q.tick();
  assert.equal(await f.q.claim('desktop'),null,'backend wait must not create short reading turns');
  await f.q.bookActivity({book_task_id:first.job_id,state:'unavailable'});
  await f.q.tick();
  assert.equal(await f.q.claim('desktop'),null,'unavailable backend must not create short reading turns');
  await f.activity(first,'staged',oldOperation);
  await f.q.tick();
  const next=await f.q.claim('desktop');
  assert.equal(next.action,'start','known completed turn resumes in a fresh chat');
  assert.equal(next.chat_url,null);
  assert.equal(f.q.status(first.job_id).book_task.state,'active');
});


test('ordered books: only RKB finalized/done moves to next NEW chat, finally stops',async t=>{
  const f=await fixture(t);
  const first=await f.start([{ingestion_id:ING1},{ingestion_id:ING2,telegram_original:'t.me/c/1/2'}]);
  assert.equal((await f.start([{ingestion_id:ING1},{ingestion_id:ING2,telegram_original:'t.me/c/1/2'}])).job_id,
    first.job_id);
  await f.deliver(first);
  await f.activity(first);
  await f.q.modelReport({job_id:first.job_id,status:'done',book_completed:true,summary:'Модель утверждает что дочитала'});
  await f.q.tick();
  assert.equal(f.q.status(first.job_id).book_task.state,'active','model is not RKB source of truth');
  await f.activity(first,'finalized');
  await f.q.tick();
  const next=await f.q.claim('desktop');
  assert.equal(next.action,'start','next book always new chat');
  assert.match(next.prompt,new RegExp(ING2));
  assert.equal(f.q.status(first.job_id).book_task.current_book_index,1);
  assert.equal(f.q.pendingBookNotices().length,0,'no terminal message between books');
  await f.q.report('desktop',{job_id:next.id,status:'sent',chat_url:NEXT});
  await f.activity(first,'processing');
  f.advance(25*60_000);
  await f.activity(first,'processing');
  await f.q.tick();
  assert.equal(await f.q.claim('desktop'),null,'RKB processing/wait cannot start a stale chat or browser probe');
  await f.activity(first,'finalized');
  await f.q.tick();
  assert.equal(f.q.status(first.job_id).book_task.state,'done');
  assert.equal(await f.q.claim('desktop'),null);
  const notice=f.q.pendingBookNotices();
  assert.equal(notice.length,1);
  assert.equal(notice[0].kind,'terminal');
  await f.q.bookNoticeSent(first.job_id,notice[0].notice_id);
  const recovered=new FileQueue(f.file,{desktop:DEVICE},{now:f.now});
  await recovered.initialize();
  assert.equal(recovered.pendingBookNotices().length,0);
});

test('retired book tab cleanup is local; Relay never creates or reports close jobs',async t=>{
  const f=await fixture(t);
  const first=await f.start();
  await f.deliver(first);
  const oldOp=new Date(f.now()).toISOString();
  f.advance(21*60_000);
  await f.activity(first,'staged',oldOp);
  await f.q.tick();
  const replacement=await f.q.claim('desktop');
  assert.equal(replacement.action,'start');
  assert.equal(await f.q.claim('desktop'),null,'the browser executor remains exclusive in legacy poll mode');
  await f.q.report('desktop',{job_id:replacement.id,status:'sent',chat_url:NEXT});
  await f.q.bookActivity({book_task_id:first.job_id,state:'finalized',next_action:'done'});
  await f.q.tick();
  assert.equal(await f.q.claim('desktop'),null,'finalization does not enqueue a browser housekeeping task');
  await assert.rejects(
    f.q.enqueue({action:'close',chat_url:CHAT,device_id:'desktop'}),
    /Invalid action/,
    'close is not part of the Relay action contract'
  );
  const saved=JSON.parse(await readFile(f.file,'utf8'));
  assert.equal(saved.jobs.some(job=>job.action==='close'),false);
  assert.equal(typeof f.q.closeRetiredBookChats,'undefined');
});

test('two confirmed replacements without a new RKB operation emit ONE warning, stay active, throttle 20min',async t=>{
  const f=await fixture(t);
  const first=await f.start();
  await f.deliver(first);
  const oldOp=new Date(f.now()-60_000).toISOString();
  await f.activity(first,'staged',oldOp);
  for(const [index,url] of [[1,NEXT],[2,THIRD]]) {
    f.advance(21*60_000);
    await f.activity(first,'staged',oldOp);
    await f.q.tick();
    const replacement=await f.q.claim('desktop');
    assert.equal(replacement.action,'start');
    assert.equal(replacement.handoff_reason,'book_silent');
    await f.q.report('desktop',{job_id:replacement.id,status:'sent',chat_url:url});
    await f.q.tick();
    const observed=f.q.status(first.job_id).book_task;
    assert.equal(observed.no_progress_new_chats,index);
    assert.equal(observed.state,'active');
  }
  // An earlier book of the list failed; the warning is about the current one.
  const saved=JSON.parse(await readFile(f.file,'utf8'));
  saved.book_tasks[0].terminal_summary='\nold-book: failure_kind=client_safety_rejection';
  const view=new FileQueue(f.file+'.view',{desktop:DEVICE},{now:f.now});
  await writeFile(f.file+'.view',JSON.stringify(saved));await view.initialize();
  assert.equal(view.pendingBookNotices()[0].terminal_summary,null,'an earlier book outcome is not repeated in a current-book warning');
  const notices=f.q.pendingBookNotices();
  assert.equal(notices.length,1);
  assert.equal(notices[0].kind,'no_progress');
  assert.equal(notices[0].no_progress_new_chats,2);
  await f.q.bookNoticeSent(first.job_id,notices[0].notice_id);
  await f.q.tick();
  assert.equal(f.q.pendingBookNotices().length,0);
  const recovered=new FileQueue(f.file,{desktop:DEVICE},{now:f.now});
  await recovered.initialize();
  assert.equal(recovered.pendingBookNotices().length,0,'receipt survives reboot');
  await f.activity(first,'staged',new Date(f.now()).toISOString());
  assert.equal(f.q.status(first.job_id).book_task.no_progress_new_chats,2,
    'status-only activity preserves the no-progress warning');
  await f.activity(first,'staged',new Date(f.now()).toISOString(),15);
  assert.equal(f.q.status(first.job_id).book_task.no_progress_new_chats,0,
    'newly accepted page resets the no-progress streak');
});

test('retry of an unsent silent-book handoff keeps book ownership and automatic continuation',async t=>{
  const f=await fixture(t);
  const first=await f.start();
  await f.deliver(first);
  await f.q.modelReport({job_id:first.job_id,status:'started'});
  const oldOp=new Date(f.now()).toISOString();
  f.advance(21*60_000);
  await f.activity(first,'staged',oldOp);
  await f.q.tick();
  const handoff=await f.q.claim('desktop');
  assert.equal(handoff.action,'start');
  assert.equal(handoff.handoff_reason,'book_silent');
  await f.q.report('desktop',{job_id:handoff.id,status:'blocked',
    message:'ChatGPT composer unavailable after 90 seconds'});
  const retry=await f.q.retry(handoff.id,'book-handoff-retry');
  assert.equal(retry.book_task_id,first.job_id);
  assert.equal(retry.book_task.current_job_id,retry.job_id);
  assert.equal((await f.q.retry(handoff.id,'book-handoff-retry')).job_id,retry.job_id);
  const delivered=await f.q.claim('desktop');
  assert.equal(delivered.id,retry.job_id);
  assert.equal(delivered.action,'start');
  assert.match(delivered.own_text,new RegExp(ING1));
  await f.q.report('desktop',{job_id:delivered.id,status:'sent',chat_url:NEXT});
  await f.q.modelReport({job_id:delivered.id,status:'done',summary:'Real reader turn complete'});
  await f.activity(first,'staged',new Date(f.now()).toISOString(),15);
  await f.q.tick();
  const next=await f.q.claim('desktop');
  assert.equal(next.action,'start');
  assert.equal(next.chat_url,null);
  assert.equal(next.previous_chat_url,NEXT);
  assert.equal(next.book_task_id,first.job_id);
  await assert.rejects(f.q.retry(handoff.id,'different-obsolete-retry'),/current book turn/);
});

test('completed book turns always start a fresh chat; empty turns wait for silence recovery',async t=>{
  const f=await fixture(t);
  const first=await f.start();
  await f.deliver(first);
  await f.activity(first,'staged',new Date(f.now()).toISOString(),14,14);
  await f.q.modelReport({job_id:first.job_id,status:'started'});
  let current={id:first.job_id};
  let currentChat=CHAT;
  let completed=14;
  for(let turn=0;turn<3;turn++) {
    f.advance(60_000);
    await f.q.modelReport({job_id:current.id,status:'done'});
    await f.activity(first,'staged',new Date(f.now()).toISOString(),completed+1,completed+1);
    await f.q.tick();
    const next=await f.q.claim('desktop');
    assert.equal(next?.action,'start','each completed reader turn gets a new ChatGPT chat');
    assert.equal(next.chat_url,null);
    assert.equal(next.previous_chat_url,currentChat);
    assert.equal(next.book_task_id,first.job_id);
    const nextChat='https://chatgpt.com/c/reader-'+turn;
    await f.q.report('desktop',{job_id:next.id,status:'sent',chat_url:nextChat});
    await f.q.modelReport({job_id:next.id,status:'started'});
    current=next;
    currentChat=nextChat;
    completed++;
  }
  const lastOperation=new Date(f.now()).toISOString();
  f.advance(2*60_000);
  await f.q.modelReport({job_id:current.id,status:'done'});
  await f.activity(first,'staged',lastOperation,completed,completed);
  await f.q.tick();
  assert.equal(await f.q.claim('desktop'),null,'no immediate empty continuation loop');
  f.advance(19*60_000);
  await f.activity(first,'staged',lastOperation,completed,completed);
  await f.q.tick();
  const replacement=await f.q.claim('desktop');
  assert.equal(replacement.action,'start');
  assert.equal(replacement.handoff_reason,'book_silent');
  assert.equal(replacement.previous_chat_url,currentChat);
});
test('queued legacy book continuations are claimed as fresh-chat starts',async t=>{
  const f=await fixture(t);
  const first=await f.start();
  await f.deliver(first);
  const state=JSON.parse(await readFile(f.file,'utf8'));
  const original=state.jobs.find(job=>job.id===first.job_id);
  const legacyId='33333333-3333-4333-8333-333333333333';
  state.jobs.push({...original,id:legacyId,action:'continue',status:'queued',
    request_id:'legacy-queued-book-continue',chat_url:CHAT,result_chat_url:null,
    delivery_action:undefined,previous_chat_url:undefined,handoff_prefix:undefined,handoff_reason:undefined,
    model_status:undefined,model_started_at:undefined,model_last_report_at:undefined,model_finished_at:undefined,
    reported_at:undefined,claimed_at:undefined,book_completed_pages_at_creation:14,
    created_at:new Date(f.now()).toISOString()});
  state.book_tasks[0].job_id=legacyId;
  await writeFile(f.file,JSON.stringify(state));
  const recovered=new FileQueue(f.file,{desktop:DEVICE},{now:f.now});
  await recovered.initialize();
  const next=await recovered.claim('desktop');
  assert.equal(next.id,legacyId);
  assert.equal(next.action,'start');
  assert.equal(next.delivery_action,'start');
  assert.equal(next.chat_url,null);
  assert.equal(next.previous_chat_url,CHAT);
  assert.match(next.own_text,new RegExp(ING1));
  assert.equal(recovered.status(legacyId).status,'claimed');
});

test('one ingestion belongs to at most one live list, including its future books',async t=>{
  const f=await fixture(t);
  const first=await f.start([{ingestion_id:ING1},{ingestion_id:ING2}]);
  await assert.rejects(f.start([{ingestion_id:ING1},{ingestion_id:ING3}],'another-key'),/active book task/);
  await assert.rejects(f.start([{ingestion_id:ING2}],'other-future-key'),/active book task/);
  await assert.rejects(f.start([{ingestion_id:ING1},{ingestion_id:ING3}],'books-1'),/Idempotency/);
  await assert.rejects(f.start([{telegram_original:'t.me/only'}],'locator-only'),
    /canonical ingestion_id/,'RKB endpoint cannot resolve locator-only');
  await assert.rejects(f.start([{ingestion_id:ING1},{ingestion_id:ING1}],'duplicate'),/Duplicate ingestion_id/);
  await assert.rejects(f.q.enqueue({action:'start',prompt:'Import without report destination',
    book:{books:[{ingestion_id:ING3,title:'Book three'}],continuation_prompt:CONTINUE}}),/requires slack_thread_url/);
  assert.equal(f.q.activeBooks().length,1);
  assert.equal(f.q.activeBooks()[0].book_task_id,first.job_id);
});


test('the owner queue accepts up to eleven independent book slots and rejects a larger capacity',async t=>{
  for(const capacity of [5,10,11]) {
    const f=await fixture(t,{bookConcurrency:capacity});
    assert.equal(f.q.bookConcurrency,capacity);
  }
  assert.throws(()=>new FileQueue('unused',{}, {bookConcurrency:12}),/book concurrency must be0–11/);
  const f=await fixture(t,{bookConcurrency:11});
  const ids=Array.from({length:12},(_,index)=>
    'aaaaaaaa-bbbb-4ccc-8ddd-'+String(index+1).padStart(12,'0'));
  const jobs=[];
  for(let index=0;index<ids.length;index++)
    jobs.push(await f.start([{ingestion_id:ids[index]}],'capacity-'+index));
  assert.deepEqual(f.q.activeBooks().map(book=>book.ingestion_id),ids.slice(0,11));
  assert.equal(f.q.activeBooks().length,11);
  assert.equal(f.q.status(jobs[11].job_id).book_task.state,'active',
    'the twelfth durable task waits without being merged into another book');
  assert.equal(f.q.bookPower().target_books,11);
});

test('shared claim admits an in-slot book when overflow task records exceed device capacity',async t=>{
  const f=await fixture(t,{bookConcurrency:11});
  const ids=Array.from({length:12},(_,index)=>
    'bbbbbbbb-cccc-4ddd-8eee-'+String(index+1).padStart(12,'0'));
  const jobs=[];
  for(let index=0;index<ids.length;index++)
    jobs.push(await f.start([{ingestion_id:ids[index]}],'over-capacity-'+index));

  assert.equal(f.q.activeBooks().length,11);
  assert.deepEqual(f.q.activeBooks().map(book=>book.ingestion_id),ids.slice(0,11));
  assert.equal(f.q.status(jobs[11].job_id).book_task.state,'active',
    'the overflow task stays durable and unmerged');

  // Relay restart migrates every unclaimed internal book start into the
  // shared pool. The first 11 occupy real slots; the 12th is an overflow waiter.
  const recovered=new FileQueue(f.file,{desktop:DEVICE},{now:f.now,bookConcurrency:11});
  await recovered.initialize();
  assert.equal(recovered.status(jobs[0].job_id).status,'queued');
  assert.equal(recovered.status(jobs[11].job_id).status,'queued');

  const claimed=await recovered.claim('desktop');
  assert.equal(claimed.id,jobs[0].job_id,
    'an overflow record must not consume capacity reserved by the admitted 11');
  assert.equal(recovered.status(jobs[0].job_id).status,'claimed');
  assert.equal(recovered.activeBooks().length,11,
    'claiming a start does not exceed the 11-book slot limit');
  assert.equal(recovered.activeBooks().some(book=>book.ingestion_id===ids[11]),false,
    'the twelfth book still waits for a real slot');
  assert.equal(await recovered.claim('desktop'),null,
    'one Chrome profile remains a serial browser executor');
});

test('two Chrome devices split one common RKB pool across 11+11 slots',async t=>{
  let time=Date.parse('2026-10-30T06:00:00Z');
  const devices={
    desktop:{token:'d'.repeat(32),name:'Маяк',book_slots:11},
    fregat:{token:'f'.repeat(32),name:'Фрегат',allowed_workloads:['rkb_book_import'],book_slots:11}
  };
  const dir=await mkdtemp(join(tmpdir(),'launcher-multi-device-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const q=new FileQueue(join(dir,'queue.json'),devices,{now:()=>time});
  await q.initialize();
  assert.equal(q.deviceStatus('desktop').book_slots,11);
  assert.equal(q.deviceStatus('fregat').book_slots,11);
  const books=Array.from({length:23},(_,index)=>({
    ingestion_id:'aaaaaaaa-bbbb-4ccc-8ddd-'+String(index+1).padStart(12,'0'),
    title:'Book '+(index+1),state:'staged',next_action:'continue_pages',
    last_operation_at:new Date(time-2*60*60_000).toISOString()
  }));
  const discovered=await q.discoverBooks({books});
  assert.equal(discovered.queued,22);
  const assigned=discovered.job_ids.map(id=>q.status(id));
  assert.equal(assigned.filter(job=>job.device_id==='desktop').length,11);
  assert.equal(assigned.filter(job=>job.device_id==='fregat').length,11);
  assert.equal(q.bookPower().target_books,22);
  assert.equal(q.activeBooks().filter(item=>item.device_id==='desktop').length,11);
  assert.equal(q.activeBooks().filter(item=>item.device_id==='fregat').length,11);
  const saved=JSON.parse(await readFile(q.file,'utf8'));
  assert.equal(saved.book_tasks.length,22,'the 23rd source remains in the RKB inventory rather than being over-assigned');
  assert.equal(saved.book_tasks.some(task=>task.books[0].ingestion_id===books[22].ingestion_id),false);
  assert.equal(q.deviceStatus('desktop').name,'Маяк');
  assert.equal(q.deviceStatus('fregat').name,'Фрегат');
});

test('a shared RKB start can be claimed by the other ready profile without exceeding 11 slots',async t=>{
  let time=Date.parse('2026-10-30T06:00:00Z');
  const devices={
    desktop:{token:DEVICE,name:'Маяк',book_slots:11},
    fregat:{token:DEVICE,name:'Фрегат',book_slots:11}
  };
  const dir=await mkdtemp(join(tmpdir(),'launcher-shared-book-queue-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const q=new FileQueue(join(dir,'queue.json'),devices,{now:()=>time});
  await q.initialize();
  for(const [deviceId,revision] of [['desktop','a'.repeat(40)],['fregat','b'.repeat(40)]]) {
    const status=await q.observeHeartbeat(deviceId,{
      type:'heartbeat',schema_version:1,commands_enabled:true,
      active_revision:revision,installed_revision:revision,
      manifest_version:'0.4.0',runtime_integrity:'ok',
      runtime_loaded_at:new Date(time).toISOString(),updater:{state:'current'}
    },revision);
    assert.equal(status.online,true);
    assert.equal(status.commands_enabled,true);
  }
  const books=Array.from({length:2},(_,index)=>({
    ingestion_id:'dddddddd-bbbb-4ccc-8ddd-'+String(index+1).padStart(12,'0'),
    title:'Shared queue book '+(index+1),state:'staged',next_action:'continue_pages',
    last_operation_at:new Date(time-2*60*60_000).toISOString()
  }));
  const discovered=await q.discoverBooks({books});
  assert.equal(discovered.queued,2);
  const [preferredMayak,preferredFregat]=discovered.job_ids.map(id=>q.status(id));
  assert.equal(preferredMayak.device_id,'desktop','the first equally loaded task prefers Mayak');
  assert.equal(preferredFregat.device_id,'fregat','the next task is balanced to Fregat');

  // Fregat takes the older Mayak-preferred start; the task follows the actual claimant.
  const fregatClaim=await q.claim('fregat');
  assert.equal(fregatClaim.id,preferredMayak.job_id);
  assert.equal(q.status(preferredMayak.job_id).device_id,'fregat');
  assert.equal(await q.claim('fregat'),null,
    'Fregat cannot claim a second browser action while its first remains in flight');
  assert.ok(q.activeBooks().some(book=>book.book_task_id===preferredMayak.job_id&&book.device_id==='fregat'));

  // Mayak then takes Fregat's remaining start; each profile still owns only one slot.
  const mayakClaim=await q.claim('desktop');
  assert.equal(mayakClaim.id,preferredFregat.job_id);
  assert.equal(q.status(preferredFregat.job_id).device_id,'desktop');
  assert.ok(q.activeBooks().some(book=>book.book_task_id===preferredFregat.job_id&&book.device_id==='desktop'));
  assert.equal(q.activeBooks().filter(book=>book.device_id==='desktop').length,1);
  assert.equal(q.activeBooks().filter(book=>book.device_id==='fregat').length,1);
  assert.equal(q.bookPower().active_books,2);
});

test('restart migrates only queued legacy RKB turns into the shared claim pool',async t=>{
  let time=Date.parse('2026-10-30T06:00:00Z');
  const devices={
    desktop:{token:DEVICE,name:'Маяк',book_slots:11},
    fregat:{token:DEVICE,name:'Фрегат',book_slots:11}
  };
  const dir=await mkdtemp(join(tmpdir(),'launcher-legacy-shared-books-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,'queue.json');
  const first=new FileQueue(file,devices,{now:()=>time});
  await first.initialize();
  for(const [deviceId,revision] of [['desktop','a'.repeat(40)],['fregat','b'.repeat(40)]]) {
    await first.observeHeartbeat(deviceId,{
      type:'heartbeat',schema_version:1,commands_enabled:true,
      active_revision:revision,installed_revision:revision,
      manifest_version:'0.4.0',runtime_integrity:'ok',
      runtime_loaded_at:new Date(time).toISOString(),updater:{state:'current'}
    },revision);
  }
  const discovered=await first.discoverBooks({books:Array.from({length:2},(_,index)=>({
    ingestion_id:'eeeeeeee-bbbb-4ccc-8ddd-'+String(index+1).padStart(12,'0'),
    title:'Legacy queue book '+(index+1),state:'staged',next_action:'continue_pages',
    last_operation_at:new Date(time-2*60*60_000).toISOString()
  }))});
  const [preferredMayak,preferredFregat]=discovered.job_ids.map(id=>first.status(id));
  assert.equal(preferredMayak.device_id,'desktop');
  assert.equal(preferredFregat.device_id,'fregat');
  const alreadyClaimed=await first.claim('fregat');
  assert.equal(alreadyClaimed.id,preferredMayak.job_id);
  assert.equal(first.status(preferredMayak.job_id).device_id,'fregat',
    'the first book is already owned by the profile that actually claimed it');

  // Simulate the durable queue written by the previous Relay, which had no
  // shared_dispatch marker on its still-queued, device-pinned RKB start.
  const legacy=JSON.parse(await readFile(file,'utf8'));
  delete legacy.jobs.find(job=>job.id===preferredFregat.job_id).shared_dispatch;
  await writeFile(file,JSON.stringify(legacy));

  const recovered=new FileQueue(file,devices,{now:()=>time});
  await recovered.initialize();
  assert.equal(recovered.status(preferredMayak.job_id).status,'claimed',
    'startup migration never moves an action that a poller already claimed');
  assert.equal(recovered.status(preferredMayak.job_id).device_id,'fregat');
  assert.equal(recovered.status(preferredFregat.job_id).status,'queued',
    'startup migration leaves the legacy RKB turn queued until a poller claims it');

  for(const [deviceId,revision] of [['desktop','a'.repeat(40)],['fregat','b'.repeat(40)]]) {
    await recovered.observeHeartbeat(deviceId,{
      type:'heartbeat',schema_version:1,commands_enabled:true,
      active_revision:revision,installed_revision:revision,
      manifest_version:'0.4.0',runtime_integrity:'ok',
      runtime_loaded_at:new Date(time).toISOString(),updater:{state:'current'}
    },revision);
  }
  assert.equal(await recovered.claim('fregat'),null,
    'the previous Fregat claim still occupies its single browser executor');
  const peerClaim=await recovered.claim('desktop');
  assert.equal(peerClaim.id,preferredFregat.job_id,
    'Mayak can claim the legacy start previously pinned to busy Fregat');
  assert.equal(recovered.status(preferredFregat.job_id).device_id,'desktop');
  const taskId=recovered.status(preferredFregat.job_id).book_task.book_task_id;
  assert.ok(recovered.activeBooks().some(book=>book.book_task_id===taskId&&book.device_id==='desktop'));
  assert.equal(recovered.activeBooks().filter(book=>book.device_id==='desktop').length,1);
  assert.equal(recovered.activeBooks().filter(book=>book.device_id==='fregat').length,1);
});

test('an unavailable failed reader releases its profile to the next book in the common pool',async t=>{
  let time=Date.parse('2026-10-30T06:00:00Z');
  const devices={
    desktop:{token:DEVICE,name:'Маяк',book_slots:11},
    fregat:{token:'test-fregat-token-00000000000000000000',name:'Фрегат',book_slots:11}
  };
  const dir=await mkdtemp(join(tmpdir(),'launcher-common-pool-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const q=new FileQueue(join(dir,'queue.json'),devices,{now:()=>time});
  await q.initialize();
  const books=Array.from({length:3},(_,index)=>({
    ingestion_id:'bbbbbbbb-bbbb-4ccc-8ddd-'+String(index+1).padStart(12,'0'),
    title:'Pool book '+(index+1),state:'staged',next_action:'continue_pages',
    last_operation_at:new Date(time-2*60*60_000).toISOString()
  }));
  const first=await q.discoverBooks({books:books.slice(0,2)});
  const statuses=first.job_ids.map(id=>q.status(id));
  const mayak=statuses.find(job=>job.device_id==='desktop');
  const fregat=statuses.find(job=>job.device_id==='fregat');
  assert.ok(mayak&&fregat,'the two oldest books are initially balanced across both profiles');
  assert.equal((await q.claim('desktop')).id,mayak.id,'Mayak takes its oldest preferred job first');
  const claimed=await q.claim('fregat');
  assert.equal(claimed.id,fregat.id);
  await q.report('fregat',{job_id:claimed.id,status:'sent',chat_url:NEXT});
  await q.modelReport({job_id:claimed.id,status:'failed',summary:'RKB original page unavailable'});
  await q.bookActivity({book_task_id:claimed.book_task_id,state:'unavailable'});
  assert.equal(q.activeBooks().some(book=>book.book_task_id===claimed.book_task_id),false,
    'an unavailable final reader no longer reserves a ChatGPT slot');
  assert.equal(q.activityBooks().some(book=>book.book_task_id===claimed.book_task_id),true,
    'the same checkpoint is still polled for recovery');
  const next=await q.discoverBooks({books});
  assert.equal(next.queued,1);
  assert.equal(q.status(next.job_ids[0]).device_id,'fregat',
    'the free Fregat slot takes the next book without a manual assignment');
  assert.equal(q.status(claimed.book_task_id).book_task.state,'active',
    'the failed ingestion remains resumable and is not discarded');
});

test('a book moves to the less-loaded profile at its next turn',async t=>{
  let time=Date.parse('2026-10-30T06:00:00Z');
  const devices={
    desktop:{token:DEVICE,name:'Маяк',book_slots:11},
    fregat:{token:'test-fregat-token-00000000000000000000',name:'Фрегат',book_slots:11}
  };
  const dir=await mkdtemp(join(tmpdir(),'launcher-pool-handoff-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const q=new FileQueue(join(dir,'queue.json'),devices,{now:()=>time});
  await q.initialize();
  const books=Array.from({length:2},(_,index)=>({
    ingestion_id:'cccccccc-bbbb-4ccc-8ddd-'+String(index+1).padStart(12,'0'),
    title:'Handoff book '+(index+1),state:'staged',next_action:'continue_pages',
    last_operation_at:new Date(time-2*60*60_000).toISOString()
  }));
  const discovered=await q.discoverBooks({books});
  const statuses=discovered.job_ids.map(id=>q.status(id));
  const first=statuses.find(job=>job.device_id==='fregat');
  const mayak=statuses.find(job=>job.device_id==='desktop');
  assert.ok(first&&mayak);
  const mayakClaim=await q.claim('desktop');
  assert.equal(mayakClaim.id,mayak.id,'claim the older Mayak-preferred book before the Fregat book');
  await q.report('desktop',{job_id:mayakClaim.id,status:'sent',chat_url:CHAT});
  await q.modelReport({job_id:mayakClaim.id,status:'done'});
  const claimed=await q.claim('fregat');
  assert.equal(claimed.id,first.id);
  await q.report('fregat',{job_id:claimed.id,status:'sent',chat_url:THIRD});
  await q.bookActivity({book_task_id:claimed.book_task_id,state:'staged',next_action:'continue_pages',
    last_operation_at:new Date(time).toISOString(),accepted_pages:5,completed_pages:5,
    semantic_pending_pages:0,next_cursor:'6'});
  await q.modelReport({job_id:claimed.id,status:'done'});
  time+=60_000;
  await q.bookActivity({book_task_id:claimed.book_task_id,state:'staged',next_action:'continue_pages',
    last_operation_at:new Date(time).toISOString(),accepted_pages:6,completed_pages:6,
    semantic_pending_pages:0,next_cursor:'7'});
  await q.tick();
  const task=q.status(first.id).book_task;
  assert.notEqual(task.current_job_id,first.id,'the completed turn receives its next page turn');
  const next=q.status(task.current_job_id);
  assert.equal(next.device_id,'desktop',
    'the shared dispatcher initially prefers the less-loaded Mayak profile');
  assert.equal(next.status,'queued');
  const claimedNext=await q.claim('desktop');
  assert.equal(claimedNext.id,next.job_id);
  assert.equal(q.status(next.job_id).device_id,'desktop',
    'the next turn is bound to the profile that actually claims it');
});

test('RKB failed/blocker completes a one-book list with error; processing/wait never means stale',async t=>{
  const f=await fixture(t);
  const first=await f.start();
  await f.deliver(first);
  f.advance(22*60_000);
  await f.activity(first,'processing',new Date(f.now()-22*60_000).toISOString());
  await f.q.tick();
  assert.equal(await f.q.claim('desktop'),null,'RKB processing creates no short browser tasks');
  await f.activity(first,'failed');
  await f.q.tick();
  assert.equal(f.q.status(first.job_id).book_task.state,'failed');
  assert.equal(f.q.pendingBookNotices()[0].kind,'book_failure');
});

test('loopback RKB GET supports per-book snapshots and discovery inventory with one dedicated principal',async t=>{
  const received=[];
  const remote=createServer((req,res)=>{
    received.push({url:req.url,method:req.method,headers:req.headers});
    res.setHeader('Content-Type','application/json');
    const respond=()=>res.end(JSON.stringify(req.url==='/internal/import/activity'
      ? {books:[]}
      : {state:'staged',next_action:'continue_pages',
        last_operation_at:'2026-10-30T06:00:00Z',accepted_pages:14,completed_pages:14,next_cursor:'40'}));
    if(req.url==='/internal/import/activity')setTimeout(respond,3_500);
    else respond();
  });
  await new Promise(resolve=>remote.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>remote.close(resolve)));
  const keys=['LAUNCHER_RKB_ACTIVITY_URL','LAUNCHER_RKB_ACTIVITY_TOKEN',
    'LAUNCHER_RKB_SERVICE_CREDENTIAL_ID','LAUNCHER_RKB_SERVICE_CREDENTIAL_EPOCH'];
  const previous=keys.map(k=>process.env[k]);
  t.after(()=>keys.forEach((k,i)=>previous[i]===undefined?delete process.env[k]:process.env[k]=previous[i]));
  process.env.LAUNCHER_RKB_ACTIVITY_URL='http://127.0.0.1:'+remote.address().port+'/internal/import/activity';
  process.env.LAUNCHER_RKB_ACTIVITY_TOKEN='read-only-service-token'.repeat(2);
  process.env.LAUNCHER_RKB_SERVICE_CREDENTIAL_ID=ING1;
  process.env.LAUNCHER_RKB_SERVICE_CREDENTIAL_EPOCH='1';
  const reader=bookActivityReaderFromEnv();
  const data=await reader(ING2);
  assert.equal(data.next_action,'continue_pages');
  assert.equal(received.length,1);
  assert.equal(received[0].url,'/internal/import/activity?ingestion_id='+ING2);
  assert.equal(received[0].method,'GET');
  assert.equal(received[0].headers['x-rkb-service'],'launcher-import-watch');
  assert.equal(received[0].headers['x-rkb-service-credential'],ING1);
  assert.equal(received[0].headers['x-rkb-service-epoch'],'1');
  assert.equal(received[0].headers.authorization,'Bearer '+process.env.LAUNCHER_RKB_ACTIVITY_TOKEN);
  const inventory=await reader();
  assert.deepEqual(inventory,{books:[]});
  assert.equal(received.length,2);
  assert.equal(received[1].url,'/internal/import/activity',
    'discovery uses the same protected endpoint without an ingestion_id');
  assert.equal(received[1].headers.authorization,'Bearer '+process.env.LAUNCHER_RKB_ACTIVITY_TOKEN);
  process.env.LAUNCHER_RKB_ACTIVITY_URL='http://public.example/internal/import/activity';
  assert.throws(()=>bookActivityReaderFromEnv(),/loopback/);
});

test('existing relay timer invokes injected RKB test double only for active ingestion',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'launcher-poll-double-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const calls=[];
  const {queue,server}=await makeRelay({
    file:join(dir,'state.json'),mcpToken:'mcp-'.repeat(9),devices:{desktop:DEVICE},
    tickMs:15,deliveryMs:100_000,bookNotifier:null,
    bookActivityReader:async ingestion_id=>{
      if(ingestion_id===undefined)return {books:[]};
      calls.push(ingestion_id);
      return {state:'staged',next_action:'continue_pages',
        last_operation_at:new Date().toISOString(),accepted_pages:2,next_cursor:'5'};
    }
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const first=await queue.enqueue({action:'start',prompt:'Import',request_id:'poll-double',
    slack_thread_url:THREAD,book:{books:[{ingestion_id:ING1,title:'Book one'}],continuation_prompt:CONTINUE}});
  await new Promise(resolve=>setTimeout(resolve,120));
  assert.deepEqual(calls,[ING1],'only one activity poll in initial five-minute interval');
  assert.equal(queue.status(first.job_id).book_task.activity_state,'staged');
});

test('existing relay poll discovers finalization within a minute without a model callback',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'launcher-minute-progress-'));
  let now=Date.now(),finalized=false,calls=0;
  t.mock.method(Date,'now',()=>now);
  const {queue,server}=await makeRelay({file:join(dir,'state.json'),mcpToken:'mcp-'.repeat(9),
    devices:{desktop:DEVICE},tickMs:15,deliveryMs:100_000,bookNotifier:null,
    bookActivityReader:async ingestion_id=>{
      if(ingestion_id===undefined)return {books:[]};
      calls++;
      return {state:finalized&&ingestion_id===ING1?'finalized':'staged',
        next_action:finalized&&ingestion_id===ING1?'done':'continue_pages',
        last_operation_at:new Date(now).toISOString(),accepted_pages:2,next_cursor:'5'};
    }});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{
    await new Promise(resolve=>server.close(resolve));
    await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:20});
  });
  const first=await queue.enqueue({action:'start',prompt:'Import',request_id:'minute-progress',
    slack_thread_url:THREAD,book:{books:[{ingestion_id:ING1,title:'Book one'},{ingestion_id:ING2,title:'Book two'}],continuation_prompt:CONTINUE}});
  await queue.claim('desktop');await queue.report('desktop',{job_id:first.job_id,status:'sent',chat_url:CHAT});
  await queue.modelReport({job_id:first.job_id,status:'started'});
  for(let i=0;i<30&&!calls;i++)await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(calls,1);
  now+=60_001;finalized=true;
  for(let i=0;i<30&&queue.status(first.job_id).book_task.current_book_index!==1;i++)await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(calls,2,'the existing timer must refresh progress after one minute');
  assert.equal(queue.status(first.job_id).book_task.current_book_index,1);
  assert.equal(queue.status(first.job_id).model_status,'started','no terminal model callback is invented');
});

test('a completed book report refreshes stale activity before another continuation',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'launcher-terminal-activity-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  let now=Date.now(),finalized=false,calls=0;
  const mcpToken='mcp-'.repeat(9);
  const {queue,server}=await makeRelay({file:join(dir,'state.json'),mcpToken,
    devices:{desktop:DEVICE},queueOptions:{now:()=>now},tickMs:15,deliveryMs:100_000,
    bookNotifier:null,bookActivityReader:async ingestion_id=>{
      if(ingestion_id===undefined)return {books:[]};
      calls++;
      return {state:finalized?'finalized':'staged',next_action:finalized?'done':'continue_pages',
        last_operation_at:new Date(now).toISOString(),accepted_pages:475,next_cursor:finalized?null:'478'};
    }});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const first=await queue.enqueue({action:'start',prompt:'Import',request_id:'terminal-activity',
    slack_thread_url:THREAD,book:{books:[{ingestion_id:ING1,title:'Book one'}],continuation_prompt:CONTINUE}});
  const claimed=await queue.claim('desktop');
  await queue.report('desktop',{job_id:claimed.id,status:'sent',chat_url:CHAT});
  for(let i=0;i<100&&!calls;i++)await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(calls,1);
  now+=1000;finalized=true;
  // The timer may already be using its cached snapshot when the report arrives.
  await queue.modelReport({job_id:first.job_id,status:'done'});
  await queue.tick();
  assert.equal(queue.status(first.job_id).book_task.current_job_id,first.job_id,
    'a snapshot preceding the terminal report cannot authorize continuation');
  const response=await fetch(`http://127.0.0.1:${server.address().port}/mcp`,{
    method:'POST',headers:{Authorization:'Bearer '+mcpToken,'Content-Type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',
      params:{name:'chatgpt_report',arguments:{job_id:first.job_id,status:'done'}}})});
  assert.equal(response.status,200);await response.json();
  for(let i=0;i<100&&queue.status(first.job_id).book_task.state!=='done';i++)
    await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(calls,2,'existing timer refreshes without waiting five minutes');
  assert.equal(queue.status(first.job_id).book_task.state,'done');
  assert.equal(await queue.claim('desktop'),null,
    'completed reader tab housekeeping is local to Chrome and never consumes a Relay claim');
  const persisted=JSON.parse(await readFile(join(dir,'state.json'),'utf8'));
  assert.equal(persisted.jobs.some(job=>job.action==='close'),false,
    'completed reader tabs are never represented as Relay close jobs');
});


test('cached-schema repeated safety refusal stops a sent successor, including after restart with a stored blocked report',async t=>{
  for(const persisted of [false,true]) {
    const f=await fixture(t);
    const first=await f.start();
    await f.deliver(first);
    await f.activity(first,'staged',new Date(f.now()).toISOString(),13);
    const reader=await refusedOnce(f,first.job_id,first.job_id);
    f.advance(1);
    await f.activity(first);
    await f.q.modelReport({job_id:reader.id,status:'done'});
    await f.q.tick();
    const successorId=f.q.status(first.job_id).book_task.current_job_id;
    const sent=await f.deliver({job_id:successorId},NEXT);
    await f.q.modelReport({job_id:sent.id,status:'started'});
    const refusal='failure_kind=client_safety_rejection. Script error: OpenAI client blocked book_ingest(status).';
    let q=f.q;
    if(persisted) {
      // A pre-fix relay stored the cached-schema report but left its book active.
      const state=JSON.parse(await readFile(f.file,'utf8'));
      const source=state.jobs.find(j=>j.id===reader.id);
      source.model_status='blocked';source.model_summary=refusal;
      await writeFile(f.file,JSON.stringify(state));
      q=new FileQueue(f.file,{desktop:DEVICE},{now:f.now});
      await q.initialize();
      await q.tick();
    } else {
      await q.modelReport({job_id:reader.id,status:'blocked',summary:refusal});
    }
    await q.tick();
    assert.equal(q.status(first.job_id).book_task.state,'failed',persisted?'stored report':'cached schema');
    assert.match(q.status(first.job_id).book_task.terminal_summary,/client_safety_rejection/);
    const stop=await q.claim('desktop');
    assert.equal(stop?.action,'book_stop','sent successor needs the existing exact Stop');
    assert.equal(stop.after_job_id,sent.id);
    assert.equal(stop.chat_url,NEXT);
    await q.report('desktop',{job_id:stop.id,status:'stopped',chat_url:NEXT});
    const prior=JSON.parse(await readFile(f.file,'utf8')).jobs
      .filter(j=>j.book_task_id===first.job_id&&['start','continue'].includes(j.action)).length;
    f.advance(25*60_000);
    await q.tick();
    const reloaded=new FileQueue(f.file,{desktop:DEVICE},{now:f.now});
    await reloaded.initialize();
    await reloaded.tick();
    const later=JSON.parse(await readFile(f.file,'utf8')).jobs
      .filter(j=>j.book_task_id===first.job_id&&['start','continue'].includes(j.action));
    assert.equal(later.length,prior,'no future book sends after reload');
    assert.equal(await reloaded.claim('desktop'),null);
    assert.equal(reloaded.pendingBookNotices().length,2,'one book error and one list completion notice');
  }
});

test('repeated explicit client safety rejection stops only this book after queued continuation; stale RKB cannot restart it',async t=>{
  const f=await fixture(t);
  const first=await f.start();
  await f.deliver(first);
    await f.activity(first,'staged',new Date(f.now()).toISOString(),13);
  const reader=await refusedOnce(f,first.job_id,first.job_id);
  f.advance(1);
  const oldOperation=new Date(f.now()).toISOString();
  await f.activity(first,'staged',oldOperation); // A prior read arrived; the rejected stage did not.
  await f.q.modelReport({job_id:reader.id,status:'started'});
  await f.q.modelReport({job_id:reader.id,status:'done'});
  await f.q.tick();
  const queuedId=f.q.status(first.job_id).book_task.current_job_id;
  assert.equal(f.q.status(queuedId).status,'queued','finished turn queued continuation before late refusal');

  const other=await f.start([{ingestion_id:ING2}],'unrelated-book');
  const refusal='Script error: Этот вызов инструмента был заблокирован системами безопасности OpenAI. Внимательно проверьте отправляемые данные.';
  const report={job_id:reader.id,status:'blocked',failure_kind:'client_safety_rejection',summary:refusal};
  await f.q.modelReport(report);
  await f.q.modelReport(report); // Duplicate callback must not create a second notice.
  await f.q.tick();
  assert.equal(f.q.status(first.job_id).book_task.state,'failed');
  assert.ok(f.q.status(first.job_id).book_task.terminal_summary.endsWith(refusal));
  assert.equal(f.q.status(queuedId).status,'expired','queued successor was never sent');
  assert.equal(f.q.pendingBookNotices().length,2);
  assert.equal(f.q.pendingBookNotices()[0].kind,'book_failure');

  await f.deliver(other,NEXT);
  await f.activity(other,'staged',new Date(f.now()).toISOString(),13);
  f.advance(1);
  await f.activity(other);
  await f.q.modelReport({job_id:other.job_id,status:'done',summary:'Normal turn completion'});
  await f.q.tick();
  const otherNext=await f.q.claim('desktop');
  assert.equal(otherNext.action,'start','unrelated book also resumes in a fresh chat');
  assert.equal(otherNext.book_task_id,other.job_id);
  await f.q.report('desktop',{job_id:otherNext.id,status:'sent',chat_url:NEXT});
  const initialJobs=JSON.parse(await readFile(f.file,'utf8')).jobs
    .filter(j=>j.book_task_id===first.job_id&&['start','continue'].includes(j.action)).length;

  f.advance(25*60_000);
  await f.activity(first,'staged',oldOperation);
  await Promise.all([f.q.tick(),f.q.tick(),f.q.tick()]);
  const reloaded=new FileQueue(f.file,{desktop:DEVICE},{now:f.now});
  await reloaded.initialize();
  await reloaded.tick();
  const laterJobs=JSON.parse(await readFile(f.file,'utf8')).jobs
    .filter(j=>j.book_task_id===first.job_id&&['start','continue'].includes(j.action));
  assert.equal(laterJobs.length,initialJobs,'no new sends, rollover or retry after stale RKB and restart');
  assert.ok(!laterJobs.some(j=>j.status==='queued'||j.status==='claimed'));
  assert.deepEqual(reloaded.activeBooks(),[{book_task_id:other.job_id,ingestion_id:ING2,device_id:'desktop'}]);
  assert.equal(reloaded.pendingBookNotices().length,2);
  for(const notice of reloaded.pendingBookNotices())await reloaded.bookNoticeSent(first.job_id,notice.notice_id);
  assert.equal(reloaded.pendingBookNotices().length,0,'exactly one terminal notice');
  await reloaded.tick();
  assert.equal(reloaded.pendingBookNotices().length,0);
});

test('generic model blocked/done are only turn outcomes; narrow failure_kind is validated',async t=>{
  const f=await fixture(t);
  const first=await f.start();
  await f.deliver(first);
    await f.activity(first,'staged',new Date(f.now()).toISOString(),13);
  f.advance(1);
  await f.activity(first);
  await assert.rejects(f.q.modelReport({job_id:first.job_id,status:'done',
    failure_kind:'client_safety_rejection',summary:'false'}),/failure_kind requires blocked/);
  await assert.rejects(f.q.modelReport({job_id:first.job_id,status:'blocked',
    failure_kind:'client_safety_rejection',summary:'  '}),/failure_kind requires blocked/);
  await f.q.modelReport({job_id:first.job_id,status:'blocked',summary:'Ordinary error: source text mentions safety and failure_kind=client_safety_rejection. No client refusal'});
  assert.equal(f.q.status(first.job_id).book_task.state,'active');
  await f.q.modelReport({job_id:first.job_id,status:'started'});
  await f.q.modelReport({job_id:first.job_id,status:'done',summary:'Finished turn'});
  await f.q.tick();
  const continued=await f.q.claim('desktop');
  assert.equal(continued.action,'start','book done still resumes the ingestion in a fresh chat');
  assert.equal(f.q.status(first.job_id).book_task.state,'active');
  assert.equal(f.q.pendingBookNotices().length,0);
});

test('late client safety report from prior book cannot stop already advanced ingestion',async t=>{
  const f=await fixture(t);
  const first=await f.start([{ingestion_id:ING1},{ingestion_id:ING2}]);
  await f.deliver(first);
  await f.activity(first,'finalized');
  await f.q.tick();
  const current=f.q.status(first.job_id).book_task.current_job_id;
  assert.equal(f.q.status(first.job_id).book_task.current_book_index,1);
  assert.equal(f.q.status(current).status,'queued');
  await f.q.modelReport({job_id:first.job_id,status:'blocked',
    failure_kind:'client_safety_rejection',summary:'Old page rejected before the prior book finalized'});
  assert.equal(f.q.status(first.job_id).book_task.state,'active');
  assert.equal(f.q.status(current).status,'queued','current book start must not be cancelled');
  assert.equal(f.q.pendingBookNotices().length,0);
  const newBook=await f.q.claim('desktop');
  assert.equal(newBook.id,current);
  assert.equal(newBook.action,'start');
  assert.equal(newBook.book_index,1);
});

test('existing relay tick discovers hour-idle books into separate durable tasks',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'launcher-auto-discovery-'));
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const inventoryCalls=[],bookCalls=[];
  const old=minutes=>new Date(now-minutes*60_000).toISOString();
  const inventory={books:[
    {ingestion_id:ING3,title:'Discovered book three',state:'staged',next_action:'continue_pages',last_operation_at:old(61),
      accepted_pages:18,completed_pages:18,next_cursor:'19'},
    {ingestion_id:ING2,title:'Discovered book two',state:'staged',next_action:'continue_pages',last_operation_at:old(180),
      accepted_pages:50,completed_pages:50,next_cursor:'51'},
    {ingestion_id:ING1,title:'Discovered book one',state:'staged',next_action:'continue_pages',last_operation_at:old(59),
      accepted_pages:12,completed_pages:12,next_cursor:'13'},
    {ingestion_id:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeee04',title:'Processing book',state:'processing',next_action:'wait',
      last_operation_at:old(600),accepted_pages:100,completed_pages:100,next_cursor:'101'},
    {ingestion_id:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeee05',title:'No activity book',state:'staged',next_action:'continue_pages',
      last_operation_at:null,accepted_pages:0,completed_pages:0,next_cursor:null}
  ]};
  const {queue,server}=await makeRelay({
    file:join(dir,'state.json'),mcpToken:'relay-test-token-00000000000000000000',
    devices:{desktop:DEVICE},tickMs:15,deliveryMs:100_000,bookNotifier:null,
    bookActivityReader:async ingestionId=>{
      if(ingestionId===undefined) {
        inventoryCalls.push(now);
        return inventory;
      }
      bookCalls.push(ingestionId);
      return {state:'staged',next_action:'continue_pages',last_operation_at:old(61),
        accepted_pages:18,completed_pages:18,next_cursor:'19'};
    }
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{
    await new Promise(resolve=>server.close(resolve));
    await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:20});
  });
  for(let i=0;i<50&&bookCalls.length<2;i++)
    await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(inventoryCalls.length,1);
  assert.deepEqual(queue.activeBooks().map(book=>book.ingestion_id),[ING3,ING2]);
  assert.deepEqual(new Set(bookCalls),new Set([ING3,ING2]));
  const repeated=await queue.discoverBooks(inventory);
  assert.equal(repeated.queued,0,'the same inventory cannot enqueue a second task');
  const saved=JSON.parse(await readFile(queue.file,'utf8'));
  assert.equal(saved.book_tasks.length,2,'each ingestion gets its own durable book task');
  assert.deepEqual(saved.book_tasks.map(task=>task.books[0].ingestion_id),[ING3,ING2]);
  for(const task of saved.book_tasks) {
    assert.equal(task.books.length,1);
    const job=queue.status(task.id);
    assert.equal(job.status,'queued','offline Chrome leaves each independent task queued for delivery');
    assert.equal(job.effort,'high');
    assert.equal(job.chat_url,null,'each independent book starts in a new ChatGPT chat');
  }
});





test('new hour-idle discoveries create an independent task beside an active book',async t=>{
  const f=await fixture(t);
  const first=await f.start([{ingestion_id:ING1,title:'Current book'}],'active-owner-book');
  await f.deliver(first,CHAT);
  await f.q.modelReport({job_id:first.job_id,status:'started'});
  await f.activity(first);
  const before=JSON.parse(await readFile(f.file,'utf8'));
  const added=await f.q.discoverBooks({books:[{
    ingestion_id:ING2,title:'Discovered next book',state:'staged',next_action:'continue_pages',
    last_operation_at:new Date(f.now()-61*60_000).toISOString(),
    total_pages:40,accepted_pages:20,completed_pages:20,semantic_pending_pages:0
  }]});
  assert.equal(added.queued,1);
  assert.equal(added.job_ids.length,1);
  const after=JSON.parse(await readFile(f.file,'utf8'));
  assert.equal(after.book_tasks.length,2,'the discovered ingestion receives its own durable task');
  assert.equal(after.jobs.length,before.jobs.length+1,'discovery queues one independent reader start');
  const discovered=after.book_tasks.find(task=>task.books[0].ingestion_id===ING2);
  assert.ok(discovered);
  assert.deepEqual(discovered.books.map(book=>book.ingestion_id),[ING2]);
  assert.equal(after.book_tasks.find(task=>task.id===first.job_id).job_id,first.job_id);
  assert.deepEqual(f.q.activeBooks().map(book=>book.ingestion_id),[ING1,ING2]);
  assert.equal((await f.q.discoverBooks({books:[{
    ingestion_id:ING2,title:'Discovered next book',state:'staged',next_action:'continue_pages',
    last_operation_at:new Date(f.now()-61*60_000).toISOString()
  }]})).queued,0,'the already registered independent ingestion is not duplicated');
});

test('silent registered reader is replaced without browser Stop or manual reconciliation',async t=>{
  const f=await fixture(t);
  const first=await f.start();await f.deliver(first);
  await f.q.modelReport({job_id:first.job_id,status:'started'});
  await f.activity(first);f.advance(20*60_000);
  await f.activity(first,'staged',new Date(f.now()-20*60_000).toISOString());
  await f.q.tick();
  const next=await f.q.claim('desktop');
  assert.equal(next?.action,'start');
  assert.equal(next.book_task_id,first.job_id);
  assert.equal(next.book_index,0);
  assert.equal(await f.q.claim('desktop'),null);
  const saved=JSON.parse(await readFile(f.file,'utf8'));
  assert.equal(saved.jobs.some(j=>j.action==='book_stop'||j.action==='reconcile'||j.action==='read'),false);
});



test('recent TEXT+SEM completion and pending RKB save prevent a replacement',async t=>{
  const f=await fixture(t);const first=await f.start();await f.deliver(first);
  await f.q.modelReport({job_id:first.job_id,status:'started'});
  const completedAt=new Date(f.now()).toISOString();
  f.advance(7*60_000);
  await f.q.bookActivity({book_task_id:first.job_id,state:'staged',next_action:'continue_pages',
    last_operation_at:new Date(f.now()).toISOString(),last_completed_page_at:completedAt,
    total_pages:20,accepted_pages:14,completed_pages:14,semantic_pending_pages:0,next_cursor:'15'});
  await f.q.tick();
  assert.equal(await f.q.claim('desktop'),null,'a complete page less than eight minutes old protects the current reader');
  const pending=await fixture(t);const other=await pending.start();await pending.deliver(other);
  await pending.q.modelReport({job_id:other.job_id,status:'started'});
  pending.advance(25*60_000);
  await pending.q.bookActivity({book_task_id:other.job_id,state:'processing',next_action:'wait',
    last_operation_at:new Date(pending.now()).toISOString(),total_pages:20,accepted_pages:14,
    completed_pages:14,semantic_pending_pages:0,next_cursor:null});
  await pending.q.tick();
  assert.equal(await pending.q.claim('desktop'),null,'a pending native RKB save is never replaced');
});


test('a rejected book reports once and advances independent books without operator state',async t=>{
  for(const safety of [false,true]) {
    const f=await fixture(t);const first=await f.start([{ingestion_id:ING1},{ingestion_id:ING2}]);await f.deliver(first);
    await f.activity(first);
    if(safety) {
      const retry=await refusedOnce(f,first.job_id,first.job_id);
      await f.q.modelReport({job_id:retry.id,status:'blocked',failure_kind:'client_safety_rejection',summary:'Explicit platform rejection'});
    }
    else await f.activity(first,'failed');
    await f.q.tick();
    assert.equal(f.q.status(first.job_id).book_task.state,'active');
    assert.equal(f.q.status(first.job_id).book_task.current_book_index,1);
    const next=await f.q.claim('desktop');assert.equal(next?.action,'start');assert.equal(next.book_index,1);
    assert.doesNotMatch(next.own_text,new RegExp(ING1));
    const issues=f.q.pendingBookNotices().filter(n=>n.kind==='book_failure');assert.equal(issues.length,1);
    assert.equal(issues[0].ingestion_id,ING1);assert.match(bookNoticeText(issues[0]),/BOOK_FAILURE/);
    await f.q.bookNoticeSent(first.job_id,issues[0].notice_id);
    const restored=new FileQueue(f.file,{desktop:DEVICE},{now:f.now});await restored.initialize();
    assert.equal(restored.pendingBookNotices().filter(n=>n.kind==='book_failure').length,0);
    await restored.report('desktop',{job_id:next.id,status:'sent',chat_url:NEXT});
    await restored.bookActivity({book_task_id:first.job_id,state:'finalized',next_action:'done'});await restored.tick();
    assert.equal(restored.status(first.job_id).book_task.state,'failed','a failed book is never labelled imported');
  }
});


test('legacy blocked book tasks become terminal errors without sending requests',async t=>{
  const f=await fixture(t);const first=await f.start();await f.deliver(first);
  const state=JSON.parse(await readFile(f.file,'utf8'));state.book_tasks[0].state='blocked';
  state.book_tasks[0].terminal_summary='Original failure retained';await writeFile(f.file,JSON.stringify(state));
  const restored=new FileQueue(f.file,{desktop:DEVICE},{now:f.now});await restored.initialize();await restored.tick();
  assert.equal(restored.status(first.job_id).book_task.state,'failed');
  assert.equal(restored.status(first.job_id).book_task.terminal_summary,'Original failure retained');
  assert.equal(await restored.claim('desktop'),null);
});


test('an undelivered initial reader with zero RKB operations recovers without an operator',async t=>{
  for(const uncertain of [false,true]) {
    const f=await fixture(t);const first=await f.start();
    if(uncertain){const claimed=await f.q.claim('desktop');await f.q.report('desktop',{job_id:claimed.id,status:'needs_review',message:'Browser delivery outcome unavailable'});}
    f.advance(21*60_000);
    await f.q.bookActivity({book_task_id:first.job_id,state:'staged',next_action:'continue_pages',last_operation_at:null,accepted_pages:0,next_cursor:'0'});
    await f.q.tick();const next=await f.q.claim('desktop');
    assert.equal(next?.action,'start');
    if(uncertain)assert.notEqual(next.id,first.job_id);
    else assert.equal(next.id,first.job_id,'reuse the still-queued book request instead of expiring and replacing it');
    assert.equal(next.book_task_id,first.job_id);assert.match(next.own_text,new RegExp(ING1));
    await f.q.tick();assert.equal(await f.q.claim('desktop'),null);
  }
});



test('assigned book rest survives restart and resumes without changing jobs, prompts or cycle clocks',async t=>{
  const f=await fixture(t);
  const first=await f.start();await f.deliver(first);await f.activity(first);
  await f.q.modelReport({job_id:first.job_id,status:'done'});
  const saved=JSON.parse(await readFile(f.file,'utf8'));
  const cycle={started_at:f.now()-4*60*60_000,resume_at:f.now()+90*60_000};
  saved.book_cycles[first.job_id]=cycle;
  await writeFile(f.file,JSON.stringify(saved));
  const restored=new FileQueue(f.file,{desktop:DEVICE},{now:f.now});await restored.initialize();
  assert.equal(restored.status(first.job_id).book_task.rest_until,new Date(cycle.resume_at).toISOString());
  await restored.bookActivity({book_task_id:first.job_id,state:'staged',next_action:'continue_pages',
    last_operation_at:new Date(f.now()).toISOString(),accepted_pages:15,next_cursor:'41'});
  await restored.tick();
  assert.equal(await restored.claim('desktop'),null,'no continuation during assigned rest');
  const after=JSON.parse(await readFile(f.file,'utf8'));
  assert.deepEqual(after.book_cycles[first.job_id],cycle,'owner suspension does not reset cycle history');
  assert.equal(after.book_tasks[0].continuation_prompt,saved.book_tasks[0].continuation_prompt);
  assert.deepEqual(after.book_tasks[0].books,saved.book_tasks[0].books);
  assert.deepEqual(after.jobs.find(j=>j.id===first.job_id),saved.jobs.find(j=>j.id===first.job_id));
  f.advance(90*60_000);
  await restored.bookActivity({book_task_id:first.job_id,state:'staged',next_action:'continue_pages',
    last_operation_at:new Date(f.now()).toISOString(),accepted_pages:15,next_cursor:'41'});
  await restored.tick();
  const next=await restored.claim('desktop');
  assert.equal(next.book_task_id,first.job_id);assert.equal(next.action,'start');
  assert.equal(next.chat_url,null);
});


test('a settled book poll observes exact completion before the silence handoff',async t=>{
  const f=await fixture(t);const first=await f.start();await f.deliver(first);
  await f.q.modelReport({job_id:first.job_id,status:'started'});
  await f.activity(first);
  f.advance(5_000);const last=new Date(f.now()).toISOString();
  await f.activity(first,'staged',last,15);
  assert.equal(await f.q.claim('desktop'),null,'new activity does not probe a busy reader');
  await assert.rejects(f.q.reconcile(first.job_id,'manual-early'),/needs_review|unconfirmed/i,
    'the public reconciliation admission is unchanged');
  f.advance(60_000);await f.activity(first,'staged',last,15);
  const busy=await f.q.claim('desktop');
  assert.equal(busy?.action,'reconcile','ordinary unchanged poll reuses read-only observation');
  assert.equal(busy.reconcile_of,first.job_id);
  f.advance(60_000);await f.activity(first,'staged',last,15);
  assert.equal(await f.q.claim('desktop'),null,'pending observation is not duplicated');
  await f.q.report('desktop',{job_id:busy.id,status:'read',chat_url:CHAT,
    delivery_evidence:'sent',evidence_kind:'user_message_marker',execution_evidence:'unknown'});
  await f.q.tick();
  assert.equal(await f.q.claim('desktop'),null,'an unfinished answer never permits a second writer');
  assert.equal(f.q.status(first.job_id).page_completed_at,undefined);
  f.advance(60_000);await f.activity(first,'staged',last,15);
  assert.equal(await f.q.claim('desktop'),null,'minute metadata polls must not increase Chrome observation cadence');
  f.advance(4*60_000);await f.activity(first,'staged',last,15);
  const finished=await f.q.claim('desktop');assert.equal(finished?.action,'reconcile');
  f.advance(1_000);
  await f.q.report('desktop',{job_id:finished.id,status:'read',chat_url:CHAT,
    delivery_evidence:'sent',evidence_kind:'user_message_marker',execution_evidence:'page_completed'});
  await f.q.tick();
  assert.equal(await f.q.claim('desktop'),null,'completion still requires a fresh RKB activity snapshot');
  f.advance(60_000);await f.activity(first,'staged',last,15);
  await f.q.tick();const next=await f.q.claim('desktop');
  assert.equal(next?.action,'start');assert.equal(next.chat_url,null);
  assert.equal(next.book_task_id,first.job_id);assert.equal(next.book_index,0);
  assert.equal(f.q.status(first.job_id).model_status,'started','DOM proof does not fabricate a model callback');
  assert.ok(f.q.status(first.job_id).page_completed_at);
});

test('eight-hour reader cycle waits for issued work and then gives a full one-hour rest',async t=>{
  const f=await fixture(t,{random:()=>0});
  const first=await f.start();await f.deliver(first);
  await f.q.modelReport({job_id:first.job_id,status:'started'});
  await f.activity(first,'processing');
  f.advance(8*60*60_000);await f.activity(first,'processing');await f.q.tick();
  assert.equal(f.q.status(first.job_id).book_task.rest_until,null,'issued work keeps its original turn');
  assert.equal(await f.q.claim('desktop'),null);
  await f.q.modelReport({job_id:first.job_id,status:'done'});
  await f.activity(first,'staged',new Date(f.now()).toISOString(),15);await f.q.tick();
  assert.equal(f.q.status(first.job_id).book_task.rest_until,new Date(f.now()+60*60_000).toISOString());
  f.advance(59*60_000);await f.activity(first,'staged',new Date(f.now()).toISOString(),15);await f.q.tick();
  assert.equal(await f.q.claim('desktop'),null,'the full rest is not shortened');
  f.advance(60_000);await f.activity(first,'staged',new Date(f.now()).toISOString(),15);await f.q.tick();
  const resumed=await f.q.claim('desktop');assert.equal(resumed.book_task_id,first.job_id);
  await f.q.report('desktop',{job_id:resumed.id,status:'sent',chat_url:CHAT});
  await f.q.modelReport({job_id:resumed.id,status:'started'});
  f.advance(8*60*60_000);
  await f.q.modelReport({job_id:resumed.id,status:'done'});
  await f.activity(first,'staged',new Date(f.now()).toISOString(),16);await f.q.tick();
  assert.equal(f.q.status(first.job_id).book_task.rest_until,new Date(f.now()+60*60_000).toISOString(),
    'the eight-hour work window restarts after the first full break');
});

test('a single refusal is retried once; progress after the retry keeps the book without notices',async t=>{
  const f=await fixture(t);
  const first=await f.start([{ingestion_id:ING1},{ingestion_id:ING2}]);
  await f.deliver(first);
  await f.activity(first);
  const retry=await refusedOnce(f,first.job_id,first.job_id);
  await f.q.modelReport({job_id:retry.id,status:'started'});
  f.advance(60_000);
  await f.activity(first,'staged',new Date(f.now()).toISOString(),15);
  await f.q.modelReport({job_id:retry.id,status:'done',summary:'Read on'});
  await f.q.tick();
  const next=await f.q.claim('desktop');
  assert.equal(next?.action,'start','the completed retry also moves to a fresh chat');
  assert.equal(next.chat_url,null);
  assert.equal(next.previous_chat_url,THIRD);
  assert.equal(next.book_index,0);
  assert.equal(f.q.pendingBookNotices().length,0);
});

for(const slots of [1,5,10,11])test(`${slots} independent RKB book slots preserve the waiting queue`,async t=>{
  const f=await fixture(t,{bookConcurrency:slots});const tasks=[];
  const ids=Array.from({length:slots+1},(_,n)=>
    'aaaaaaaa-bbbb-4ccc-8ddd-'+String(n+1).padStart(12,'0'));
  for(const [n,id] of ids.entries())
    tasks.push(await f.start([{ingestion_id:id}],'capacity-'+slots+'-'+n));
  assert.equal(f.q.activeBooks().length,slots);
  for(let n=0;n<slots;n++)await f.deliver(tasks[n],'https://chatgpt.com/c/capacity-'+slots+'-'+n);
  assert.equal(await f.q.claim('desktop'),null,'the next independent book waits while every configured slot is occupied');
  await f.q.modelReport({job_id:tasks[0].job_id,status:'done'});
  await f.activity(tasks[0],'finalized');await f.q.tick();
  assert.equal((await f.q.claim('desktop')).id,tasks[slots].job_id,
    'the next durable ingestion uses the first slot released by authoritative finalization');
  const persisted=JSON.parse(await readFile(f.file,'utf8'));
  assert.equal(persisted.book_tasks.length,slots+1,'no book or prompt is discarded to enforce capacity');
});





for(const mode of ['pre_send','unknown','model_started'])test(`book fresh-chat delivery ${mode} keeps exact delivery fences`,async t=>{
  const f=await fixture(t,{bookConcurrency:1});const first=await f.start();
  await f.deliver(first);await f.activity(first);await f.q.modelReport({job_id:first.job_id,status:'done'});
  await f.activity(first,'staged',new Date(f.now()).toISOString(),15);await f.q.tick();
  const next=await f.q.claim('desktop');
  assert.equal(next.action,'start');
  assert.equal(next.chat_url,null);
  assert.equal(next.previous_chat_url,CHAT);
  await f.q.report('desktop',{job_id:next.id,status:mode==='unknown'||mode==='pre_send'?'needs_review':'blocked',
    message:mode==='pre_send'?'Composer contents changed before submission; draft left for manual review':'Browser delivery outcome unavailable',
    page_state:{url_kind:'home',composer:'present',composer_text:mode==='pre_send'?'our_prompt':'empty',answering:false,user_messages:0,assistant_messages:0}});
  if(mode==='model_started')await f.q.modelReport({job_id:next.id,status:'started'});
  f.advance(60_000);await f.activity(first,'staged',new Date(f.now()).toISOString(),15);await f.q.tick();
  const replacement=await f.q.claim('desktop');
  if(mode!=='pre_send'){assert.equal(replacement,null);return;}
  assert.equal(replacement.book_task_id,first.job_id);assert.equal(replacement.book_index,0);
  assert.equal(replacement.action,'start');assert.equal(replacement.chat_url,null);
  assert.equal(f.q.status(next.id).status,'blocked','do not invent successful submission');
});


test('a fully idle maximum rest is already served before a delayed scheduler observes the book',async t=>{
  for(const assigned of [false,true]) await t.test(String(assigned),async t=>{
    const f=await fixture(t);const first=await f.start();await f.deliver(first);await f.activity(first);
    await f.q.modelReport({job_id:first.job_id,status:'done'});
    const saved=JSON.parse(await readFile(f.file,'utf8'));
    saved.book_cycles[first.job_id]={started_at:f.now()-4*60*60_000,
      ...(assigned?{resume_at:f.now()-60*60_000}:{})};
    await writeFile(f.file,JSON.stringify(saved));
    f.advance(24*60*60_000);
    const restored=new FileQueue(f.file,{desktop:DEVICE},{now:f.now});await restored.initialize();
    await restored.bookActivity({book_task_id:first.job_id,state:'staged',next_action:'continue_pages',
      last_operation_at:new Date(f.now()-24*60*60_000).toISOString(),accepted_pages:14,next_cursor:'40'});
    await restored.tick();
    const next=await restored.claim('desktop');
    assert.equal(next?.book_task_id,first.job_id,'full off time must not schedule a second rest');
    assert.equal(next?.action,'start','book tasks always dispatch into a fresh chat');
  });
});


test('the one-hour rest begins only after the issued reader turn has settled',async t=>{
  const f=await fixture(t,{random:()=>0});
  const first=await f.start();await f.deliver(first);
  await f.q.modelReport({job_id:first.job_id,status:'started'});
  f.advance(8*60*60_000);
  await f.q.modelReport({job_id:first.job_id,status:'blocked',summary:'RKB target warming; waiting for service'});
  const lastWork=new Date(f.now()).toISOString();
  await f.activity(first,'processing',lastWork,15);await f.q.tick();
  assert.equal(f.q.status(first.job_id).book_task.rest_until,null,'pending RKB processing is not yet a rest');
  f.advance(60*60_000);await f.activity(first,'staged',lastWork,15);await f.q.tick();
  assert.equal(f.q.status(first.job_id).book_task.rest_until,new Date(f.now()+60*60_000).toISOString());
  assert.equal(await f.q.claim('desktop'),null);
  f.advance(59*60_000);await f.activity(first,'staged',lastWork,15);await f.q.tick();
  assert.equal(await f.q.claim('desktop'),null,'runtime waiting before rest cannot shorten the scheduled break');
  f.advance(60_000);await f.activity(first,'staged',lastWork,15);await f.q.tick();
  assert.ok(await f.q.claim('desktop'),'resume after the full one-hour import rest');
});


test('zero book capacity pauses new delivery and preserves sent jobs and rest clocks',async t=>{
  const f=await fixture(t,{bookConcurrency:1});
  const first=await f.start();await f.deliver(first);await f.activity(first);
  const second=await f.start([{ingestion_id:ING2}],'pause-second');
  const before=JSON.parse(await readFile(f.file,'utf8'));
  const paused=new FileQueue(f.file,{desktop:DEVICE},{now:f.now,bookConcurrency:0});
  await paused.initialize();await paused.tick();
  assert.deepEqual(paused.activeBooks(),[]);
  assert.equal(await paused.claim('desktop'),null);
  assert.equal(paused.status(first.job_id).status,'sent');
  const after=JSON.parse(await readFile(f.file,'utf8'));
  assert.deepEqual(after.book_tasks,before.book_tasks);
  assert.deepEqual(after.book_cycles,before.book_cycles);
  const resumed=new FileQueue(f.file,{desktop:DEVICE},{now:f.now,bookConcurrency:1});
  await resumed.initialize();
  assert.equal(await resumed.claim('desktop'),null,'the next ingestion waits until the current owner import finishes');
  await resumed.bookActivity({book_task_id:first.job_id,state:'finalized',next_action:'done',
    last_operation_at:new Date(f.now()).toISOString(),total_pages:14,accepted_pages:14,
    completed_pages:14,semantic_pending_pages:0,next_cursor:null});
  await resumed.modelReport({job_id:first.job_id,status:'done'});
  await resumed.tick();
  assert.equal((await resumed.claim('desktop')).id,second.job_id);
});


test('the default reader schedule is eight hours on and one full hour off',async t=>{
  const f=await fixture(t,{random:()=>0});
  const first=await f.start();await f.deliver(first);
  await f.q.modelReport({job_id:first.job_id,status:'started'});
  await f.activity(first,'processing');
  f.advance(4*60*60_000);
  await f.q.modelReport({job_id:first.job_id,status:'done'});
  await f.activity(first,'staged',new Date(f.now()).toISOString(),15);await f.q.tick();
  const next=await f.q.claim('desktop');
  assert.equal(next?.book_task_id,first.job_id,'the reader continues inside the eight-hour window');
  assert.equal(next.action,'start','the next reader turn always uses a fresh chat');
  assert.equal(next.chat_url,null);
  assert.equal(next.previous_chat_url,CHAT);
  await f.q.report('desktop',{job_id:next.id,status:'sent',chat_url:NEXT});
  await f.q.modelReport({job_id:next.id,status:'started'});
  f.advance(4*60*60_000);
  await f.q.modelReport({job_id:next.id,status:'done'});
  await f.activity(first,'staged',new Date(f.now()).toISOString(),16);await f.q.tick();
  assert.equal(f.q.status(first.job_id).book_task.rest_until,new Date(f.now()+60*60_000).toISOString());
  assert.equal(await f.q.claim('desktop'),null);
});

 test('TEXT acceptance alone does not finish a reader turn before SEM publication',async t=>{
  const f=await fixture(t);const first=await f.start();await f.deliver(first);
  await f.q.modelReport({job_id:first.job_id,status:'started'});
  const snapshot=(completed_pages,stamp=new Date(f.now()).toISOString())=>f.q.bookActivity({
    book_task_id:first.job_id,state:'staged',next_action:'continue_pages',last_operation_at:stamp,
    total_pages:10,accepted_pages:5,completed_pages,semantic_pending_pages:5-completed_pages,next_cursor:'6'});
  await snapshot(4);
  await f.q.modelReport({job_id:first.job_id,status:'done'});
  f.advance(1);
  await snapshot(4);await f.q.tick();
  assert.equal(await f.q.claim('desktop'),null,'TEXT-only acceptance does not release the reader for a new turn');
  await snapshot(5);await f.q.tick();
  const next=await f.q.claim('desktop');
  assert.equal(next?.action,'start','the turn resumes in a fresh chat only after a new TEXT+SEM-complete page');
  assert.equal(next.chat_url,null);
  assert.equal(f.q.status(first.job_id).book_task.total_pages,10);
  assert.equal(f.q.status(first.job_id).book_task.semantic_pending_pages,0);
});


test('SEM-only completion between replacement assignment and delivery is real progress',async t=>{
  const f=await fixture(t);const first=await f.start();await f.deliver(first);
  await f.q.modelReport({job_id:first.job_id,status:'started'});
  const sample=(completed_pages,stamp)=>f.q.bookActivity({book_task_id:first.job_id,state:'staged',
    next_action:'continue_pages',last_operation_at:stamp,total_pages:10,accepted_pages:5,
    completed_pages,semantic_pending_pages:5-completed_pages,next_cursor:'6'});
  const initial=new Date(f.now()).toISOString();await sample(3,initial);
  f.advance(21*60_000);await sample(3,initial);await f.q.tick();
  const replacement=await f.q.claim('desktop');assert.equal(replacement?.action,'start');
  await sample(4,new Date(f.now()).toISOString());
  await f.q.report('desktop',{job_id:replacement.id,status:'sent',chat_url:NEXT});
  await f.q.tick();
  assert.equal(f.q.status(first.job_id).book_task.no_progress_new_chats,0,
    'an SEM receipt arriving before delivery prevents a false no-progress increment');
  assert.equal(f.q.status(first.job_id).book_task.completed_pages,4);
  assert.equal(f.q.status(first.job_id).book_task.semantic_pending_pages,1);
});


test('two empty successor chats yield their slot for an independent book, then resume',async t=>{
  const f=await fixture(t,{bookConcurrency:1});
  const first=await f.start();await f.deliver(first);
  await f.q.modelReport({job_id:first.job_id,status:'started'});
  const lastOperation=new Date(f.now()).toISOString();
  const sample=()=>f.q.bookActivity({book_task_id:first.job_id,state:'staged',next_action:'continue_pages',
    last_operation_at:lastOperation,total_pages:10,accepted_pages:5,completed_pages:3,
    semantic_pending_pages:2,next_cursor:'6'});
  await sample();
  let lastSuccessorId=null;
  for(const [index,url] of [[1,NEXT],[2,THIRD]]) {
    f.advance(21*60_000);await sample();await f.q.tick();
    const replacement=await f.q.claim('desktop');
    lastSuccessorId=replacement.id;
    assert.equal(replacement?.action,'start');
    assert.equal(replacement.handoff_reason,'book_silent');
    await f.q.report('desktop',{job_id:replacement.id,status:'sent',chat_url:url});
    await f.q.tick();
    assert.equal(f.q.status(first.job_id).book_task.no_progress_new_chats,index);
    await f.q.modelReport({job_id:replacement.id,status:'started'});
    await f.q.modelReport({job_id:replacement.id,status:'done'});
    await sample();await f.q.tick();
  }
  f.advance(21*60_000);await sample();await f.q.tick();
  const waiting=f.q.status(first.job_id).book_task;
  assert.equal(waiting.state,'active','lack of page progress is not an authoritative RKB failure');
  assert.equal(waiting.terminal_reason,null);
  assert.equal(waiting.no_progress_new_chats,2);
  assert.equal(waiting.total_pages,10);
  assert.equal(waiting.accepted_pages,5);
  assert.equal(waiting.completed_pages,3);
  assert.equal(waiting.semantic_pending_pages,2);
  assert.equal(await f.q.claim('desktop'),null,'do not churn replacement windows inside the cooldown');
  const second=await f.start([{ingestion_id:ING2}],'yield-independent-book');
  assert.deepEqual(f.q.activeBooks().map(book=>book.ingestion_id),[ING2],
    'the stalled first book yields its only slot to another durable ingestion');
  assert.equal(f.q.status(first.job_id).book_task.state,'active',
    'yielding a slot does not terminally fail the original task');
  f.advance(9*60_000);
  assert.deepEqual(f.q.activeBooks().map(book=>book.ingestion_id),[ING2],
    'the full cooldown survives an activity snapshot ageing beyond the normal seven-minute freshness window');
  f.advance(30*60_000);await sample();await f.q.tick();
  const resumed=f.q.status(first.job_id).book_task;
  assert.equal(resumed.current_book_index,0);
  assert.notEqual(resumed.current_job_id,lastSuccessorId,
    'after the existing one-hour cooldown the same ingestion receives a new reader');
  assert.equal(f.q.status(resumed.current_job_id).status,'queued');
  assert.equal(f.q.status(first.job_id).book_task.no_progress_new_chats,0);
  assert.deepEqual(f.q.activeBooks().map(book=>book.ingestion_id),[ING1],
    'the yielded task becomes eligible again without changing its ingestion ID');
  assert.equal(f.q.status(second.job_id).book_task.ingestion_id,ING2);
});




test('a legacy no-progress failed task is reactivated in place after one discovery hour',async t=>{
  const f=await fixture(t);const first=await f.start();await f.deliver(first);
  const state=JSON.parse(await readFile(f.file,'utf8'));
  const savedTask=state.book_tasks.find(task=>task.id===first.job_id);
  savedTask.state='failed';
  savedTask.terminal_reason='no_progress_after_two_replacements';
  savedTask.terminal_summary='Legacy automatic no-progress stop';
  savedTask.no_progress_new_chats=2;
  savedTask.activity=null;
  savedTask.last_replacement_at=new Date(f.now()-61*60_000).toISOString();
  state.jobs.find(job=>job.id===first.job_id).book_failure_reason='rkb_failed';
  await writeFile(f.file,JSON.stringify(state));
  const resumed=new FileQueue(f.file,{desktop:DEVICE},{now:f.now,bookConcurrency:1});
  await resumed.initialize();
  const result=await resumed.discoverBooks({books:[{ingestion_id:ING1,title:'Recovered title',
    state:'staged',next_action:'continue_pages',
    last_operation_at:new Date(f.now()-61*60_000).toISOString()}]});
  assert.equal(result.queued,1);
  assert.deepEqual(result.job_ids,[]);
  assert.equal(resumed.status(first.job_id).book_task.state,'active');
  assert.equal(resumed.status(first.job_id).book_task.terminal_reason,null);
  assert.equal(resumed.status(first.job_id).book_task.no_progress_new_chats,0);
  assert.deepEqual(resumed.activeBooks().map(book=>book.ingestion_id),[ING1]);
  assert.equal(JSON.parse(await readFile(f.file,'utf8')).book_tasks.length,1,
    'reuse the old durable task; do not create a duplicate ingestion');
  assert.equal((await resumed.discoverBooks({books:[{ingestion_id:ING1,title:'Recovered title',
    state:'staged',next_action:'continue_pages',
    last_operation_at:new Date(f.now()-61*60_000).toISOString()}]})).queued,0);
});


test('an explicit client safety rejection is never revived by a later staged RKB snapshot',async t=>{
  const f=await fixture(t);const first=await f.start();await f.deliver(first);
  const state=JSON.parse(await readFile(f.file,'utf8'));
  const task=state.book_tasks.find(item=>item.id===first.job_id);
  const job=state.jobs.find(item=>item.id===first.job_id);
  task.state='failed';
  task.terminal_reason='no_progress_after_two_replacements';
  task.terminal_summary='\nEarlier attempt: failure_kind=client_safety_rejection. Explicit refusal';
  task.activity=null;
  task.last_replacement_at=new Date(f.now()-61*60_000).toISOString();
  job.model_status='progress';
  job.model_finished_at=new Date(f.now()-61*60_000).toISOString();
  job.model_summary='Later progress callback after the refusal';
  job.book_failure_reason=null;
  await writeFile(f.file,JSON.stringify(state));
  const resumed=new FileQueue(f.file,{desktop:DEVICE},{now:f.now,bookConcurrency:1});
  await resumed.initialize();
  const result=await resumed.discoverBooks({books:[{ingestion_id:ING1,title:'Safety-refused book',
    state:'staged',next_action:'continue_pages',
    last_operation_at:new Date(f.now()-61*60_000).toISOString()}]});
  assert.equal(result.queued,0);
  assert.deepEqual(result.job_ids,[]);
  assert.equal(resumed.status(first.job_id).book_task.state,'failed');
  assert.equal(JSON.parse(await readFile(f.file,'utf8')).book_tasks.length,1,
    'safety refusal does not create another durable task for the same ingestion');
});
test('the default queue keeps eleven distinct ingestion IDs in eleven independent slots',async t=>{
  const f=await fixture(t);
  const ids=Array.from({length:11},(_,index)=>
    'bbbbbbbb-bbbb-4ccc-8ddd-'+String(index+1).padStart(12,'0'));
  for(let index=0;index<ids.length;index++)
    await f.start([{ingestion_id:ids[index]}],'default-capacity-'+index);
  assert.deepEqual(f.q.activeBooks().map(book=>book.ingestion_id),ids);
  assert.equal(f.q.bookPower().target_books,11);
});

test('eight-minute handoff ignores status polls, but waits for fresh model progress and TEXT+SEM growth',async t=>{
  const f=await fixture(t);
  const first=await f.start();await f.deliver(first);
  await f.q.modelReport({job_id:first.job_id,status:'started'});
  const activity=()=>f.q.bookActivity({book_task_id:first.job_id,state:'staged',
    next_action:'continue_pages',last_operation_at:new Date(f.now()).toISOString(),
    accepted_pages:20,completed_pages:10,semantic_pending_pages:10,next_cursor:'20'});
  await activity();
  f.advance(7*60_000);
  await f.q.modelReport({job_id:first.job_id,status:'progress',summary:'Still reviewing the current batch'});
  await activity();await f.q.tick();
  assert.equal(await f.q.claim('desktop'),null,'recent model progress prevents takeover');
  f.advance(8*60_000);
  await activity();await f.q.tick();
  const next=await f.q.claim('desktop');
  assert.equal(next?.action,'start','status operations alone do not renew the page-production clock');
  assert.equal(next.handoff_reason,'book_silent');
  assert.equal(next.previous_chat_url,CHAT);
  assert.match(next.prompt,/«Test book 1»/,'the readable title is in the successor prompt');
  assert.match(next.prompt,/book_pages\(batch_size=4\)/,'the packet recommendation is present');
  assert.match(next.prompt,/уменьши пакет до 1–2 страниц/,'the model can reduce packet size for difficult pages');
});

test('the first owner-scoped activity title is retained and used by a silent replacement prompt',async t=>{
  const f=await fixture(t);
  const first=await f.start([{ingestion_id:ING1,title:'Initial title'}]);await f.deliver(first);
  await f.q.modelReport({job_id:first.job_id,status:'started'});
  const snapshot=()=>f.q.bookActivity({book_task_id:first.job_id,title:'Authoritative RKB title',
    state:'staged',next_action:'continue_pages',last_operation_at:new Date(f.now()).toISOString(),
    total_pages:20,accepted_pages:10,completed_pages:10,semantic_pending_pages:0,next_cursor:'11'});
  await snapshot();
  assert.equal(f.q.status(first.job_id).book_task.title,'Authoritative RKB title');
  f.advance(9*60_000);await snapshot();await f.q.tick();
  const next=await f.q.claim('desktop');
  assert.equal(next?.action,'start');
  assert.match(next.prompt,/«Authoritative RKB title»/);
});

test('an elapsed book work window lets an issued turn finish before starting its rest',async t=>{
  const f=await fixture(t,{bookWorkMs:60_000});
  const first=await f.start();await f.deliver(first);
  await f.q.modelReport({job_id:first.job_id,status:'started'});
  await f.activity(first,'processing');
  f.advance(60_001);
  await f.q.tick();

  assert.equal(f.q.bookPower().active_books,1,
    'an outstanding issued reader remains visible to #driveBooks after the work window expires');
  let saved=JSON.parse(await readFile(f.file,'utf8'));
  assert.equal(saved.book_cycles[first.job_id].resume_at,undefined,
    'rest must not start while the exact reader turn is still processing');

  await f.q.modelReport({job_id:first.job_id,status:'done'});
  await f.activity(first,'staged',new Date(f.now()).toISOString(),14,14);
  f.advance(1);
  await f.q.tick();
  saved=JSON.parse(await readFile(f.file,'utf8'));
  assert.ok(saved.book_cycles[first.job_id].resume_at>f.now(),
    'the existing one-hour rest begins only after the issued turn becomes idle');
  assert.equal(f.q.bookPower().active_books,0);
});
