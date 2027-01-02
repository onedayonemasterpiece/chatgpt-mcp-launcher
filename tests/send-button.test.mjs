import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';

const src=await readFile(new URL('../extension/page-driver.js',import.meta.url),'utf8');
function fixture({formOnly=false,ambiguous=false,noButton=false,nativeSubmits=true,
                  noForm=false,delayedButtonPolls=0,draft='',href='https://chatgpt.com/',
                  transientUrls=[],answeringPolls=0,enterDelivers=false,reformat=t=>t,pasteAtStart=false,
                  commandResult=true,refuseInput=false,delayedInput=false,expireAfterInsert=false,
                  reasoning='on',reasoningSemantic=true,reasoningVisual=true,
                  reasoningSpaceActivates=true,reasoningClickActivates=true,reasoningDepth=0,
                  reasoningDuplicateLabels=1,reasoningDistinctControls=false,reasoningDelayedPolls=0}={}) {
 // Each read of a transient address counts as time passing; the final one stays.
 let clock=0;
 let current=href; const queue=[];
 const location={get href(){if(queue.length&&queue[0].reads--<=0)queue.shift();
     return queue.length?queue[0].url:current;},
   set href(v){current=v;queue.push(...transientUrls.map(url=>({url,reads:8})));}};
 const state={elapsedMs:0,clicks:0,unrelatedClicks:0,insertions:0,nativeSubmits:0,buttonChecks:0,answerChecks:0,enters:0,pastes:0,spaces:0,
   reasoningFocuses:0,reasoningKeydowns:0,reasoningKeyups:0,reasoningClicks:0,reasoningSearches:0};
 const visible=()=>({width:160,height:34});
 const delivered=()=>{editor.innerText='';location.href='https://chatgpt.com/c/abcd1234';};
 let reasoningOn=reasoning==='on';
 const reasoningButton={disabled:false,isConnected:true,className:'',getBoundingClientRect:visible,
   getAttribute:name=>name==='aria-pressed'&&reasoningSemantic&&reasoning!==undefined&&reasoning!=='unknown'?
     String(reasoningOn):null,
   focus:()=>{state.reasoningFocuses++;document.activeElement=reasoningButton;},
   dispatchEvent:event=>{
     if(event.type==='keydown'&&event.key===' ' )state.reasoningKeydowns++;
     if(event.type==='keyup'&&event.key===' ' ) {
       state.reasoningKeyups++;
       if(reasoningSpaceActivates)reasoningOn=!reasoningOn;
     }
     return true;
   },
   click:()=>{state.reasoningClicks++;if(reasoningClickActivates)reasoningOn=!reasoningOn;}};
 const reasoningButton2={disabled:false,isConnected:true,className:'',getBoundingClientRect:visible,
   getAttribute:()=> 'false',focus(){},dispatchEvent:()=>true,click(){}};
 const reasoningLabels=Array.from({length:Math.max(1,reasoningDuplicateLabels)},(_,index)=>({
   innerText:'Размышление',textContent:'Размышление',className:'',isConnected:true,
   getBoundingClientRect:()=> (++state.reasoningSearches>reasoningDelayedPolls?visible():{width:0,height:0}),
   closest:selector=>selector.includes('button')||selector.includes('role')?
     (reasoningDistinctControls&&index>0?reasoningButton2:reasoningButton):null,
 }));
 const reasoningLabel=reasoningLabels[0];
 const button={disabled:false,isConnected:true,getBoundingClientRect:visible,
   click:()=>{state.clicks++;delivered();}};
 const other={disabled:false,isConnected:true,getBoundingClientRect:visible,
   click:()=>state.unrelatedClicks++};
 const form={isConnected:true,
   contains:b=>b===editor||b===button||b===reasoningButton||b===reasoningButton2||reasoningLabels.includes(b)||(ambiguous&&b===other),
   querySelectorAll:q=>q==='[contenteditable="true"],textarea'?[editor]:
     q==='span'&&reasoning!==undefined&&reasoning!==null?reasoningLabels:
     q==='button[type="submit"]'&&!noButton?[button]:[],
   requestSubmit:()=>{state.nativeSubmits++;if(nativeSubmits)delivered();}};
 let editorParent=form;
 for(let depth=0;depth<reasoningDepth;depth++) {
   editorParent={parentElement:editorParent,querySelectorAll:()=>[],contains:node=>form.contains(node)};
 }
 const editor={id:'prompt-textarea',innerText:draft,textContent:'',isConnected:true,parentElement:editorParent,
   getBoundingClientRect:visible,getAttribute:()=>null,
   matches:selector=>selector==='[data-testid="composer-text-input"]',
   closest:selector=>selector==='form'&&!noForm?form:null,
   focus:()=>{document.activeElement=editor;},
   dispatchEvent:event=>{
     if(event.type==='keydown'&&event.key==='Enter'){state.firstEnterAtMs??=state.elapsedMs;state.enters++;if(enterDelivers)delivered();}
     if(event.type==='keydown'&&event.key===' ')state.spaces++;
     if(event.type==='paste'){
       state.pastes++;
       const text=event.clipboardData.getData('text/plain');
       // pasteAtStart: the editor ignored our caret and pasted before the prompt.
       editor.innerText=pasteAtStart?text+editor.innerText:editor.innerText+text;
       return false;
     }
     return true;
   }};
 const document={
   hasFocus:()=>true,
   activeElement:null,
   createRange:()=>({selectNodeContents(){},collapse(){}}),
   querySelectorAll(selector) {
     if(selector.includes('stop-button')) {
       if(state.answerChecks++<answeringPolls) return [{isConnected:true,getBoundingClientRect:visible}];
       return [];
     }
     if(selector==='[contenteditable="true"],textarea') return [editor];
     if(formOnly||noButton) return [];
     if(selector==='button[data-testid="composer-send-button"]') {
       state.buttonChecks++;
       if(state.buttonChecks<=delayedButtonPolls)return [];
       return ambiguous?[button,other]:[button];
     }
     return [];
   },
   execCommand:(command,_show,text)=>{
     if(command==='insertParagraph'){editor.innerText+='\n';return true;}
     if(command==='delete'){state.deletes=(state.deletes||0)+1;editor.innerText='';return true;}
     assert.equal(command,'insertText');state.insertions++;if(expireAfterInsert)clock=900001;
     if(!refuseInput) {
       const apply=()=>{editor.innerText+=reformat(text);};
       if(delayedInput) Promise.resolve().then(apply); else apply();
     }
     return commandResult;}
 };
 const sandbox={window:{location,getComputedStyle:el=>{
       if(reasoningLabels.includes(el)||el===reasoningButton||el===reasoningButton2) {
         const color=reasoningVisual?(reasoningOn?'rgb(59, 130, 246)':'rgb(160, 160, 160)'):'';
         return {visibility:'visible',display:'block',color,backgroundColor:'rgba(0, 0, 0, 0)',borderColor:'rgba(0, 0, 0, 0)'};
       }
       return {visibility:'visible',display:'block',color:'',backgroundColor:'rgba(0, 0, 0, 0)',borderColor:'rgba(0, 0, 0, 0)'};
     },
     getSelection:()=>({removeAllRanges(){},addRange(){}})},
   DataTransfer:class DataTransfer {constructor(){this.d={};}setData(t,v){this.d[t]=v;}getData(t){return this.d[t];}},
   ClipboardEvent:class ClipboardEvent {constructor(type,init){Object.assign(this,init,{type});}},
   Date:class extends Date {static now(){return clock;}},
   document,globalThis:null,URL,InputEvent:class InputEvent {},
   setTimeout:(cb,ms)=>{state.elapsedMs+=ms;Promise.resolve().then(cb);return 1;}};
 sandbox.KeyboardEvent=class KeyboardEvent {constructor(type,init){Object.assign(this,init,{type});}};
 sandbox.globalThis=sandbox;
 runInNewContext(src,sandbox,{timeout:1500,filename:'page-driver.js'});
 return {run:sandbox.chatGPTLauncherRun,state,editor};
}


test('reasoning mode is turned on with focused Space before Send',async()=>{
 const f=fixture({reasoning:'off'});
 const result=await f.run({action:'start',prompt:'reasoning required',effort:'auto'});
 assert.equal(result.status,'sent',JSON.stringify(result));
 assert.equal(f.state.reasoningFocuses,1);
 assert.equal(f.state.reasoningKeydowns,1);
 assert.equal(f.state.reasoningKeyups,1);
 assert.equal(f.state.reasoningClicks,0,'Space activated the control without a second toggle');
 assert.equal(f.state.clicks,1);
 assert.match(result.message,/Reasoning mode enabled and verified/);
});

test('a late reasoning control is found by one 12-second composer recheck',async()=>{
 const f=fixture({reasoning:'off',reasoningDelayedPolls:1});
 const result=await f.run({action:'start',prompt:'wait for hydrated reasoning control',effort:'auto'});
 assert.equal(result.status,'sent',JSON.stringify(result));
 assert.equal(f.state.reasoningSearches,2,'search once immediately and once after the hydration wait');
 assert.ok(f.state.elapsedMs>=12000,'the second search must happen after the bounded wait');
 assert.equal(f.state.reasoningFocuses,1);
 assert.equal(f.state.reasoningKeydowns,1);
 assert.equal(f.state.reasoningKeyups,1);
 assert.equal(f.state.reasoningClicks,0);
 assert.equal(f.state.clicks,1);
});

test('reasoning label is found beyond eight nested composer wrappers',async()=>{
 const f=fixture({reasoning:'off',noForm:true,reasoningDepth:12});
 const result=await f.run({action:'start',prompt:'deep reasoning footer',effort:'auto'});
 assert.equal(result.status,'sent',JSON.stringify(result));
 assert.equal(f.state.reasoningFocuses,1);
 assert.equal(f.state.reasoningKeydowns,1);
 assert.equal(f.state.reasoningKeyups,1);
 assert.equal(f.state.reasoningClicks,0);
 assert.equal(f.state.clicks,1);
 assert.match(result.message,/Reasoning mode enabled and verified/);
});

test('duplicate visible Размышление spans inside the same button resolve to one control',async()=>{
 const f=fixture({reasoning:'off',reasoningDuplicateLabels:2});
 const result=await f.run({action:'start',prompt:'duplicate label wrapper',effort:'auto'});
 assert.equal(result.status,'sent',JSON.stringify(result));
 assert.equal(f.state.reasoningFocuses,1);
 assert.equal(f.state.reasoningKeydowns,1);
 assert.equal(f.state.reasoningKeyups,1);
 assert.equal(f.state.reasoningClicks,0,'one physical control receives one activation');
 assert.equal(f.state.clicks,1);
});

test('two distinct visible Размышление controls remain safely ambiguous',async()=>{
 const f=fixture({reasoning:'off',reasoningDuplicateLabels:2,reasoningDistinctControls:true});
 const result=await f.run({action:'start',prompt:'do not guess between controls',effort:'auto'});
 assert.equal(result.status,'blocked',JSON.stringify(result));
 assert.match(result.message,/More than one distinct visible «Размышление» control/i);
 assert.equal(f.state.clicks,0);
 assert.equal(f.state.reasoningKeydowns+f.state.reasoningClicks,0);
 assert.equal(f.editor.innerText,'do not guess between controls');
});

test('an already enabled reasoning mode is left untouched',async()=>{
 const f=fixture({reasoning:'on'});
 const result=await f.run({action:'start',prompt:'already enabled',effort:'auto'});
 assert.equal(result.status,'sent',JSON.stringify(result));
 assert.equal(f.state.reasoningFocuses,0);
 assert.equal(f.state.reasoningKeydowns+f.state.reasoningKeyups+f.state.reasoningClicks,0);
 assert.equal(f.state.clicks,1);
 assert.match(result.message,/Reasoning mode was already enabled/);
});

test('a blue reasoning control is recognized as enabled even without aria state',async()=>{
 const f=fixture({reasoning:'on',reasoningSemantic:false,reasoningVisual:true});
 const result=await f.run({action:'start',prompt:'blue means enabled',effort:'auto'});
 assert.equal(result.status,'sent',JSON.stringify(result));
 assert.equal(f.state.reasoningKeydowns+f.state.reasoningClicks,0);
 assert.equal(f.state.clicks,1);
});

test('one click fallback is used only when Space does not activate the focused control',async()=>{
 const f=fixture({reasoning:'off',reasoningSpaceActivates:false});
 const result=await f.run({action:'start',prompt:'fallback activation',effort:'auto'});
 assert.equal(result.status,'sent',JSON.stringify(result));
 assert.equal(f.state.reasoningFocuses,1);
 assert.equal(f.state.reasoningKeydowns,1);
 assert.equal(f.state.reasoningKeyups,1);
 assert.equal(f.state.reasoningClicks,1);
 assert.equal(f.state.clicks,1,'the prompt is submitted once after the toggle is verified');
});

test('a missing optional reasoning toggle does not block a verified prompt submission',async()=>{
 const f=fixture({reasoning:null});
 const prompt='continue with ChatGPT current reasoning setting';
 const result=await f.run({action:'start',prompt,effort:'auto'});
 assert.equal(result.status,'sent',JSON.stringify(result));
 assert.match(result.message,/Reasoning control was not found in this composer/i);
 assert.equal(f.state.clicks,1,'the existing unique Send control submits exactly once');
 assert.equal(f.state.nativeSubmits,0);
 assert.equal(f.state.reasoningKeydowns+f.state.reasoningClicks,0,'no absent or guessed control is activated');
 assert.ok(f.state.elapsedMs>=12000,'the existing bounded hydration recheck is preserved');
});

test('unknown reasoning toggle state blocks sending instead of guessing',async()=>{
 const f=fixture({reasoning:'unknown',reasoningSemantic:false,reasoningVisual:false});
 const result=await f.run({action:'start',prompt:'do not send blindly',effort:'auto'});
 assert.equal(result.status,'blocked',JSON.stringify(result));
 assert.match(result.message,/Cannot determine whether/);
 assert.equal(f.state.clicks,0);
 assert.equal(f.state.nativeSubmits,0);
 assert.equal(f.state.reasoningKeydowns+f.state.reasoningClicks,0);
 assert.equal(f.editor.innerText,'do not send blindly','the unsent draft is preserved for review');
});

test('ping submits using a unique composer Send button exactly once',async()=>{
 const f=fixture();
 const result=await f.run({action:'start',prompt:'ping',effort:'auto'});
 assert.equal(result.status,'sent',JSON.stringify(result));
 assert.equal(f.state.clicks,1);
 assert.equal(f.state.nativeSubmits,0);
 assert.equal(f.state.insertions,1);
 assert.equal(f.state.unrelatedClicks,0);
});

test('a late Send button is clicked once after the initial Enter was ignored',async()=>{
 const f=fixture({noForm:true,delayedButtonPolls:80});
 const result=await f.run({action:'start',prompt:'late hydrated send',effort:'auto'});
 assert.equal(result.status,'sent',JSON.stringify(result));
 assert.equal(f.state.enters,1,'preserve the existing single early Enter');
 assert.equal(f.state.clicks,1,'click the eventual Send button once');
 assert.equal(f.state.insertions,1,'never reinsert or duplicate the draft');
 assert.equal(f.state.unrelatedClicks,0);
});

test('verified text succeeds even if execCommand returns false',async()=>{
 const f=fixture({commandResult:false});
 const result=await f.run({action:'start',prompt:'verified input'});
 assert.equal(result.status,'sent',JSON.stringify(result));
 assert.equal(f.state.insertions,1);assert.equal(f.state.clicks,1);
});

test('asynchronous editor reconciliation is read before verifying insertion',async()=>{
 const f=fixture({delayedInput:true});
 const result=await f.run({action:'start',prompt:'delayed input'});
 assert.equal(result.status,'sent',JSON.stringify(result));
 assert.equal(f.state.insertions,1);
});

test('refused insertion reports structural diagnostics without prompt text or retry',async()=>{
 const f=fixture({commandResult:false,refuseInput:true});
 const result=await f.run({action:'start',prompt:'private prompt content'});
 assert.equal(result.status,'blocked');
 assert.match(result.message,/editing command refused/);
 assert.match(result.message,/"document_focused":true/);
 assert.match(result.message,/"actual_chars":0/);
 assert.ok(!result.message.includes('private prompt content'));
 assert.equal(f.state.insertions,1);assert.equal(f.state.clicks,0);
});

test('a successful command with different text never submits or inserts again',async()=>{
 const f=fixture({reformat:()=> 'unrelated private text'});
 const result=await f.run({action:'start',prompt:'expected private text'});
 assert.equal(result.status,'blocked');
 assert.match(result.message,/text did not settle/);
 assert.ok(!result.message.includes('private text'));
 assert.equal(f.state.insertions,1);assert.equal(f.state.clicks,0);
 assert.equal(f.editor.innerText,'unrelated private text');
});

test('unlabelled form submit button works when tied to identified composer',async()=>{
 const f=fixture({formOnly:true});
 const result=await f.run({action:'start',prompt:'ping',effort:'auto'});
 assert.equal(result.status,'sent',JSON.stringify(result));
 assert.equal(f.state.clicks,1);
 assert.equal(f.state.nativeSubmits,0);
});

test('ambiguous send controls remain blocked; no attempted fallback submission',async()=>{
 const f=fixture({ambiguous:true});
 const result=await f.run({action:'start',prompt:'ping',effort:'auto'});
 assert.equal(result.status,'blocked',JSON.stringify(result));
 assert.equal(f.state.clicks,0);
 assert.equal(f.state.nativeSubmits,0);
 assert.equal(f.state.unrelatedClicks,0);
 assert.equal(f.editor.innerText,'ping');
});

test('explicit effort picker failure keeps current model, but never repeats send',async()=>{
 const f=fixture();
 const result=await f.run({action:'start',prompt:'ping',effort:'xhigh'});
 assert.equal(result.status,'sent',JSON.stringify(result));
 assert.equal(f.state.clicks,1);
 assert.match(result.message,/Effort left unchanged/);
});

test('an existing user draft is never overwritten',async()=>{
 const f=fixture({draft:'my unsent text',href:'https://chatgpt.com/c/abcd1234'});
 const result=await f.run({action:'continue',prompt:'ping',effort:'auto'});
 assert.equal(result.status,'blocked');
 assert.match(result.message,/draft/);
 assert.equal(f.editor.innerText,'my unsent text');
 assert.equal(f.state.insertions,0);
 assert.equal(f.state.clicks+f.state.nativeSubmits,0);
});

test('a new chat reports the final slug, never a temporary local or intermediate address',async()=>{
 const f=fixture({transientUrls:['https://chatgpt.com/local/abc123456','https://chatgpt.com/c/local-abc123456',
   'https://chatgpt.com/c/ffff0000-temp']});
 const result=await f.run({action:'start',prompt:'ping',effort:'auto'});
 assert.equal(result.status,'sent',JSON.stringify(result));
 assert.equal(result.chat_url,'https://chatgpt.com/c/abcd1234');
 assert.equal(f.state.clicks,1);
});

function readFixture({replies=[],streaming=false,historyError=false,frames=[],href='https://chatgpt.com/c/abcd1234'}={}) {
 const visible=()=>({width:160,height:34});
 const state={clicks:0,insertions:0};
 const clock=Date.now();
 const editor={id:'prompt-textarea',innerText:'',textContent:'',isConnected:true,getBoundingClientRect:visible,
   getAttribute:()=>null,matches:()=>false,closest:()=>null,focus:()=>{},dispatchEvent:()=>true};
 const stop={isConnected:true,getBoundingClientRect:visible,click:()=>state.clicks++};
 const document={
   querySelectorAll(selector) {
     if(selector==='[contenteditable="true"],textarea') return [editor];
     if(selector==='[data-message-author-role="assistant"]') return replies.map(text=>({innerText:text}));
     if(selector.includes('stop-button')) return streaming?[stop]:[];
     if(selector==='iframe') return frames;
     if(selector==='[role="alert"],[role="status"]') return historyError?
       [{isConnected:true,getBoundingClientRect:visible,textContent:'Не удалось загрузить историю private-details'}]:[];
     return [];
   },
   execCommand:()=>{state.insertions++;return true;}
 };
 const sandbox={window:{location:{href},getComputedStyle:()=>({visibility:'visible',display:'block'})},
   Date:class extends Date {static now(){return clock;}},
   document,globalThis:null,URL,InputEvent:class InputEvent {},
   setTimeout:cb=>{Promise.resolve().then(cb);return 1;}};
 sandbox.globalThis=sandbox;
 runInNewContext(src,sandbox,{timeout:1500,filename:'page-driver.js'});
 return {read:sandbox.chatGPTLauncherRead,state};
}

test('read returns the last ChatGPT reply and never types or clicks',async()=>{
 const f=readFixture({replies:['PONG','  PONG2  ']});
 const result=await f.read({action:'read'});
 assert.equal(result.status,'read');
 assert.equal(result.reply_text,'PONG2');
 assert.equal(result.reply_generating,false);
 assert.equal(result.chat_url,'https://chatgpt.com/c/abcd1234');
 assert.equal(f.state.clicks+f.state.insertions,0);
});

test('read reports a reply that is still being written, and an empty chat',async()=>{
 const busy=await readFixture({replies:['PO'],streaming:true}).read({action:'read'});
 assert.equal(busy.reply_generating,true);
 assert.match(busy.message,/still writing/);
 const empty=await readFixture().read({action:'read'});
 assert.equal(empty.status,'read');
 assert.equal(empty.reply_text,null);
 const wrong=await readFixture({href:'https://chatgpt.com/'}).read({action:'read'});
  assert.equal(wrong.status,'blocked');
});

test('unreadable chat reports only history-error and bounded frame counts without clicking',async()=>{
 const frames=[{contentDocument:{querySelectorAll:()=>[{innerText:'private-message'},{}]}},
   {get contentDocument(){throw Error('private-cross-origin-url');}},
   {contentDocument:null},{contentDocument:null},{contentDocument:{querySelectorAll:()=>Array(50)}}];
 const f=readFixture({historyError:true,frames,streaming:true});
 const result=await f.read({action:'read'});
 assert.equal(result.reply_text,null);assert.equal(result.reply_generating,true);
 assert.match(result.message,/history_error=true, frame_messages=2, inaccessible_frames=3/);
 assert.equal(result.message.includes('private'),false);
 assert.equal(f.state.clicks+f.state.insertions,0);
});


test('continue waits until ChatGPT finishes answering, then sends once',async()=>{
 const f=fixture({href:'https://chatgpt.com/c/abcd1234',answeringPolls:30});
 const result=await f.run({action:'continue',prompt:'ping',effort:'auto'});
 assert.equal(result.status,'sent',JSON.stringify(result));
 assert.ok(f.state.answerChecks>30);
 assert.equal(f.state.clicks,1);
});

test('an answer that never ends blocks the continue without sending anything',async()=>{
 const f=fixture({href:'https://chatgpt.com/c/abcd1234',answeringPolls:1e9});
 const result=await f.run({action:'continue',prompt:'ping',effort:'auto'});
 assert.equal(result.status,'blocked');
 assert.match(result.message,/nothing was sent/);
 assert.equal(f.state.insertions+f.state.clicks+f.state.nativeSubmits,0);
});

test('no Send button and no composer form: one Enter into the composer submits',async()=>{
 const f=fixture({noButton:true,noForm:true,enterDelivers:true});
 const result=await f.run({action:'start',prompt:'ping',effort:'auto'});
 assert.equal(result.status,'sent',JSON.stringify(result));
 assert.match(result.message,/Enter/);
 assert.equal(f.state.enters,1);
 assert.equal(f.state.clicks+f.state.nativeSubmits,0);
});

test('an Enter that does not deliver is never repeated',async()=>{
 const f=fixture({noButton:true,noForm:true});
 const result=await f.run({action:'start',prompt:'ping',effort:'auto'});
 assert.equal(result.status,'needs_review');
 assert.equal(f.state.enters,1);
});

test('the launcher app is pasted on a new line, picked with a space, then sent once',async()=>{
 const f=fixture();
 let seen='';
 const result=await f.run({action:'start',prompt:'ping',effort:'auto',mention:'Chatgpt task lancher'});
 assert.equal(result.status,'sent',JSON.stringify(result));
 assert.equal(f.state.pastes,1,'pasted like a person, not typed');
 assert.equal(f.state.spaces,1,'a space picks the app');
 assert.equal(f.state.insertions,2,'prompt, then the space');
 assert.equal(f.state.clicks,1);
});

test('a malformed app name is never typed',async()=>{
 const f=fixture();
 const result=await f.run({action:'start',prompt:'ping',effort:'auto',mention:'x<script>'});
 assert.equal(result.status,'sent');
 assert.equal(f.state.insertions,1);
});

test('a multi-line prompt reformatted by the editor is still recognised and sent',async()=>{
 const f=fixture({reformat:t=>t.replace(/\n/g,'\n\n').replace(/->/g,'→').replace(/"/g,'«')});
 const result=await f.run({action:'start',prompt:'Line one -> "x"\nLine two',effort:'auto'});
 assert.equal(result.status,'sent',JSON.stringify(result));
 assert.equal(f.state.clicks,1);
});

test('our own earlier unsent prompt is replaced, then sent once',async()=>{
 const f=fixture({href:'https://chatgpt.com/c/abcd1234',
   draft:'Next task: review the dataset (Служебное: old job id)'});
 const result=await f.run({action:'continue',prompt:'Next task: review the dataset (Служебное: new job id)',
   own_text:'Next task: review the dataset',effort:'auto'});
 assert.equal(result.status,'sent',JSON.stringify(result));
 assert.equal(f.state.deletes,1);
 assert.equal(f.state.clicks,1);
});

test('start clears any draft in its dedicated tab before inserting the task prompt',async()=>{
 const f=fixture({draft:'extra text typed into the fresh launcher tab'});
 const result=await f.run({action:'start',prompt:'the actual task prompt',effort:'auto'});
 assert.equal(result.status,'sent',JSON.stringify(result));
 assert.equal(f.state.deletes,1,'the task tab draft is cleared before insertion');
 assert.equal(f.state.insertions,1,'only the requested task prompt is inserted');
 assert.equal(f.state.clicks,1,'the task is submitted once');
});

test('someone else\'s draft is still never touched',async()=>{
 const f=fixture({href:'https://chatgpt.com/c/abcd1234',draft:'my own notes'});
 const result=await f.run({action:'continue',prompt:'Next task: review the dataset',own_text:'Next task: review the dataset',effort:'auto'});
 assert.equal(result.status,'blocked');
 assert.equal(f.editor.innerText,'my own notes');
});

test('a mention pasted before the prompt is undone and the prompt alone is sent once',async()=>{
 const f=fixture({pasteAtStart:true});
 const result=await f.run({action:'start',prompt:'Review the dataset',effort:'auto',mention:'Chatgpt task lancher'});
 assert.equal(result.status,'sent',JSON.stringify(result));
 assert.match(result.message,/App mention skipped/);
 assert.equal(f.state.deletes,1);
 assert.equal(f.state.clicks,1);
});

test('a stuck earlier attempt with the mention in front is recognised as our own and resent',async()=>{
 const f=fixture({href:'https://chatgpt.com/c/abcd1234',
   draft:'\n@Chatgpt task lancherReview the dataset (Служебное: old job)'});
 const result=await f.run({action:'continue',prompt:'Review the dataset (Служебное: new job)',
   own_text:'Review the dataset',effort:'auto'});
 assert.equal(result.status,'sent',JSON.stringify(result));
 assert.equal(f.state.clicks,1);
});

test('a blocked job describes the window in plain fields for the coordinator',async()=>{
 const f=fixture({href:'https://chatgpt.com/c/abcd1234',draft:'my own notes'});
 const result=await f.run({action:'continue',prompt:'Review the dataset',own_text:'Review the dataset',effort:'auto'});
 assert.equal(result.status,'blocked');
 assert.equal(result.page_state.composer,'present');
 assert.equal(result.page_state.composer_text,'other_draft');
 assert.equal(result.page_state.url_kind,'conversation');
 assert.equal(JSON.stringify(result.page_state).includes('my own notes'),false,'no page text');
});

test('an ignored Enter is followed by exactly one click once the Send button is enabled',async()=>{
 // The button becomes findable only after the Enter fallback has fired.
 const f=fixture({noForm:true,delayedButtonPolls:13});
 const result=await f.run({action:'start',prompt:'long prompt',effort:'auto'});
 assert.equal(result.status,'sent',JSON.stringify(result));
 assert.equal(f.state.enters,1);
 assert.equal(f.state.clicks,1);
 assert.match(result.message,/after an ignored Enter/);
});

for(const late of [false,true]) test(`expired send cannot click after a delayed browser action (after insert=${late})`,async()=>{
 const f=fixture({expireAfterInsert:late});
 const result=await f.run({action:'start',prompt:'do not send expired work',effort:'auto',claimed_at:late?'1970-01-01T00:00:00.000Z':'1969-12-31T23:00:00.000Z'});
 assert.equal(result.status,'blocked');
 assert.match(result.message,/expired/i);
 assert.equal(f.state.clicks,0);
 assert.equal(f.state.enters,0);
 if(!late)assert.equal(f.state.insertions,0);
});


test('absent Send button uses the existing single Enter fallback after three seconds',async()=>{
 const f=fixture({noButton:true,noForm:true,enterDelivers:true});
 const result=await f.run({action:'start',prompt:'ping',effort:'auto'});
 assert.equal(result.status,'sent');
 assert.equal(f.state.firstEnterAtMs,3100,'100ms editor reconciliation plus twelve250ms polls');
 assert.equal(f.state.enters,1);
 assert.equal(f.state.clicks+f.state.nativeSubmits,0);
});

test('a Send button hydrated within three seconds still submits through one button click',async()=>{
 const f=fixture({noForm:true,delayedButtonPolls:8});
 const result=await f.run({action:'start',prompt:'long prompt',effort:'auto'});
 assert.equal(result.status,'sent');
 assert.equal(f.state.clicks,1);
 assert.equal(f.state.enters+f.state.nativeSubmits,0);
});
