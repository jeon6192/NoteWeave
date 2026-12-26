// 실제 CM/DOM이지만 layout·지연 measure는 제어 shim이야. 앱 paint/IME 인수가 아니야.
import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {EditorView} from '@codemirror/view';
import {undoDepth} from '@codemirror/commands';
const helper = "jsdom";let dom:any;
if(helper){const {JSDOM}=await import(helper);dom=new JSDOM('',{pretendToBeVisual:true});for(const key of ['window','Window','HTMLInputElement','document','navigator','MutationObserver','HTMLElement','Element','Node','DOMRect','DOMParser','getComputedStyle','requestAnimationFrame','cancelAnimationFrame']){const v=dom.window[key];Object.defineProperty(globalThis,key,{configurable:true,value:typeof v==='function'&&['getComputedStyle','requestAnimationFrame','cancelAnimationFrame'].includes(key)?v.bind(dom.window):v})}dom.window.Range.prototype.getClientRects=()=>[];dom.window.Range.prototype.getBoundingClientRect=()=>new dom.window.DOMRect();}
after(()=>dom?.window.close());
const md='# one\r\n\r\nalpha\n\nneedle beta\r\n\r\nomega';
const rect=(top:number,bottom:number)=>({top,bottom,left:0,right:300,width:300,height:bottom-top,x:0,y:top,toJSON(){return {}}}) as DOMRect;
async function fixture(run:(c:any)=>Promise<void>){const {createEditor}=await import('./editor.ts');const parent=document.body.appendChild(document.createElement('div')),editor=createEditor(parent,()=>{},{diagnostics:false}),view=EditorView.findFromDOM(parent.querySelector('.cm-editor')!)!;const writes:any[]=[],transactions:any[]=[];const originalMeasure=view.requestMeasure.bind(view),originalDispatch=view.dispatch.bind(view);view.requestMeasure=(request:any)=>{if(request?.write)writes.push(request)};view.dispatch=((...specs:any[])=>{originalDispatch(...specs);for(const s of specs)transactions.push(s)}) as any;
 const load=(text:string,name='position.md')=>editor.load((async function*(){yield text})(),{name,bom:true,display:{syntax:'off',lineWrapping:false}});
 const reader=parent.querySelector<HTMLElement>('.nw-reader')!,content=parent.querySelector<HTMLElement>('.nw-reader-content')!;
 const geometry=()=>{reader.getBoundingClientRect=()=>rect(100,300);for(const el of content.querySelectorAll<HTMLElement>('[data-source-line]'))el.getBoundingClientRect=()=>rect(100+Number(el.dataset.sourceLine)*40-reader.scrollTop,140+Number(el.dataset.sourceLine)*40-reader.scrollTop)};
 const flush=(reverse=false)=>{const queue=writes.splice(0);if(reverse)queue.reverse();for(const r of queue)r.write(r.read?.(view),view)};
 const invariant=()=>({doc:view.state.doc,selection:view.state.selection,version:editor.version,depth:undoDepth(view.state),bytes:[...editor.snapshot().chunks].join('')});
 const same=(i:any)=>{assert.strictEqual(view.state.doc,i.doc);assert.deepEqual(view.state.selection,i.selection);assert.equal(editor.version,i.version);assert.equal(undoDepth(view.state),i.depth);assert.equal([...editor.snapshot().chunks].join(''),i.bytes)};
 try{await load(md);writes.length=0;await run({editor,view,parent,reader,content,load,geometry,flush,writes,transactions,invariant,same})}finally{editor.clear();writes.length=0;view.requestMeasure=originalMeasure;view.dispatch=originalDispatch;view.destroy();parent.remove()}}
const scrollFrom=(t:any)=>[t.effects].flat(Infinity).find((e:any)=>e?.value?.range)?.value.range.from;
test('POSITION checkpoint/restore keeps independent Reader entry and same dirty Text/selection/history/version',{skip:!helper},()=>fixture(async({editor,view,reader,load,geometry,transactions,invariant,same}:any)=>{
 editor.insert('!',1);view.scrollDOM.scrollTop=91;editor.setReader(true);geometry();reader.scrollTop=120;const cp=editor.checkpoint(),i=invariant();assert.equal(cp.readerEntryTop,0);assert.equal(cp.readerTop,120);
 await load('other','other.txt');editor.restore(cp);same(i);assert.equal(editor.checkpoint().readerEntryTop,cp.readerEntryTop);geometry();transactions.length=0;editor.setReader(false);same(i);assert.ok(transactions.some((t:any)=>scrollFrom(t)===view.state.doc.line(5).from));
}));
test('POSITION restorePosition seeds Reader entry: unchanged Reader falls back to restored Source scroll',{skip:!helper},()=>fixture(async({editor,view,reader,geometry,flush,transactions,invariant,same}:any)=>{
 editor.insert('!',1);const v=editor.version;editor.restorePosition({anchor:1,head:2,scrollTop:222,scrollLeft:9,readerTop:120,readerOn:true},v);geometry();assert.equal(editor.checkpoint().readerEntryTop,120);const i=invariant();transactions.length=0;editor.setReader(false);same(i);assert.equal(transactions.some((t:any)=>scrollFrom(t)!==undefined),false);view.scrollDOM.scrollTop=999;flush();assert.equal(view.scrollDOM.scrollTop,222);assert.equal(reader.scrollTop,120);
}));
test('POSITION newer restorePosition defeats an older delayed write even when drained out of order',{skip:!helper},()=>fixture(async({editor,view,flush,invariant,same}:any)=>{
 const v=editor.version,p={anchor:0,head:0,scrollTop:10,scrollLeft:1,readerTop:0,readerOn:false};editor.restorePosition(p,v);editor.restorePosition({...p,scrollTop:80,scrollLeft:8},v);const i=invariant();flush(true);same(i);assert.equal(view.scrollDOM.scrollTop,80);assert.equal(view.scrollDOM.scrollLeft,8);
}));
test('POSITION pending checkpoint/Reader restoration cannot override a newer successful search',{skip:!helper},()=>fixture(async({editor,view,flush,transactions}:any)=>{
 editor.insert('!',1);editor.setReader(true);const cp=editor.checkpoint();editor.restore(cp);const doc=view.state.doc,version=editor.version,depth=undoDepth(view.state),bytes=[...editor.snapshot().chunks].join('');transactions.length=0;const hit=await editor.findAsync('needle');assert.ok(hit);assert.equal(view.state.selection.main.from,hit.from);assert.equal(view.state.selection.main.to,hit.to);assert.equal(transactions.at(-1).scrollIntoView,true);view.scrollDOM.scrollTop=777;flush();assert.equal(view.scrollDOM.scrollTop,777);assert.strictEqual(view.state.doc,doc);assert.equal(editor.version,version);assert.equal(undoDepth(view.state),depth);assert.equal([...editor.snapshot().chunks].join(''),bytes);
}));
test('POSITION clear/load invalidate old checkpoint writes and reset Reader entry across equal buffer versions',{skip:!helper},()=>fixture(async({editor,view,reader,load,flush}:any)=>{
 editor.setReader(true);reader.scrollTop=120;const cp=editor.checkpoint();editor.restore(cp);editor.clear();assert.equal(editor.checkpoint().readerEntryTop,0);assert.equal(reader.scrollTop,0);view.scrollDOM.scrollTop=17;flush();assert.equal(view.scrollDOM.scrollTop,17);
 editor.restore(cp);editor.clear();await load('# new\n\nfresh');assert.equal(editor.version,cp.version);assert.equal(editor.checkpoint().readerEntryTop,0);const doc=view.state.doc;view.scrollDOM.scrollTop=33;flush();assert.equal(view.scrollDOM.scrollTop,33);assert.strictEqual(view.state.doc,doc);
}));
test('POSITION over2Mi Reader skips new DOM mapping reads and preserves exact buffer',{skip:!helper},()=>fixture(async({editor,view,reader,content,load,flush,invariant,same}:any)=>{
 await load('x'.repeat(2*1024*1024+1));const i=invariant();let reads=0;const walk=document.createTreeWalker.bind(document);document.createTreeWalker=((root:any,...args:any[])=>{if(root===content){reads++;throw new Error('unexpected overbudget mapping read')}return walk(root,...args as [any])}) as any;
 try{editor.setReader(true);const p=document.createElement('p');p.dataset.sourceLine='0';content.append(p);reader.scrollTop=100;editor.setReader(false);same(i);flush();assert.equal(reads,0);assert.match(content.textContent,/큰 문서/)}finally{document.createTreeWalker=walk}
}));
test('POSITION getPosition returns saved Source top while Reader hides the actual scroll getter',{skip:!helper},()=>fixture(async({editor,view,reader,invariant,same}:any)=>{
 let sourceTop=444;Object.defineProperty(view.scrollDOM,'scrollTop',{configurable:true,get:()=>view.dom.style.display==='none'?0:sourceTop,set:(value:number)=>{sourceTop=value}});const i=invariant();editor.setReader(true);reader.scrollTop=60;assert.equal(view.scrollDOM.scrollTop,0,'실브라우저 hidden getter 경계를 재현하는 shim');assert.equal(editor.getPosition().scrollTop,444);assert.equal(editor.getPosition().readerTop,60);same(i);
}));
test('POSITION hidden Source horizontal position survives getPosition and checkpoint restore',{skip:!helper},()=>fixture(async({editor,view,load,flush}:any)=>{
 let sourceLeft=17;Object.defineProperty(view.scrollDOM,'scrollLeft',{configurable:true,get:()=>view.dom.style.display==='none'?0:sourceLeft,set:(value:number)=>{sourceLeft=value}});editor.setReader(true);assert.equal(view.scrollDOM.scrollLeft,0);assert.equal(editor.getPosition().scrollLeft,17);const cp=editor.checkpoint();await load('other','other.txt');editor.restore(cp);assert.equal(editor.getPosition().scrollLeft,17);editor.setReader(false);flush();assert.equal(view.scrollDOM.scrollLeft,17);editor.clear();assert.equal(editor.getPosition().scrollLeft,0);
}));
test('POSITION effect-only background transaction does not cancel a valid pending position restore',{skip:!helper},()=>fixture(async({editor,view,flush,invariant,same}:any)=>{
 const {StateEffect}=await import('@codemirror/state');editor.restorePosition({anchor:0,head:0,scrollTop:80,scrollLeft:0,readerTop:0,readerOn:false},editor.version);const i=invariant();view.dispatch({effects:StateEffect.define<number>().of(1)});view.scrollDOM.scrollTop=0;flush();assert.equal(view.scrollDOM.scrollTop,80);same(i);
}));
