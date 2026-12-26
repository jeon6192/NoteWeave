import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import type {DraftRecord} from './drafts-contract.ts';
const helper = "jsdom";
let dom:any;if(helper){const {JSDOM}=await import(helper);dom=new JSDOM('');const style=dom.window.document.createElement('style');style.textContent=readFileSync(new URL('./desktop.css',import.meta.url),'utf8');dom.window.document.head.append(style);for(const key of ['window','document','HTMLElement','Element','HTMLButtonElement'])Object.defineProperty(globalThis,key,{configurable:true,value:dom.window[key]});}
after(()=>dom?.window.close());
const note=(n:number,overrides:Partial<DraftRecord>={}):DraftRecord=>({draftId:`note-${n}`,title:`메모 ${n}`,category:n%2?'archive':'scratch',path:`/synthetic/${n}.md`,revision:`r-${n}`,updatedAtMs:n,...overrides});
async function fixture(run:(c:any)=>void){const {createDesktopNotes}=await import('./desktop-notes.ts');const parent=document.body.appendChild(document.createElement('div')),opened:DraftRecord[]=[],inserted:DraftRecord[]=[];parent.dataset.drafts='';const ui=createDesktopNotes({parent,onOpen:d=>opened.push(d),onInsertLink:d=>inserted.push(d)});try{run({parent,ui,opened,inserted})}finally{ui.dispose();parent.remove()}}
const click=(p:HTMLElement,s:string)=>(p.querySelector(s) as HTMLButtonElement).click();
const filter=(p:HTMLElement,value:string)=>{const input=p.querySelector('input')!;input.value=value;input.dispatchEvent(new dom.window.Event('input',{bubbles:true}));return input;};
test('NOTES 1000 metadata pages retain all IDs with <=20 rows/40 memo buttons and no callbacks', {skip:!helper},()=>fixture(({parent,ui,opened,inserted}:any)=>{
 const records=Array.from({length:1000},(_,i)=>Object.freeze(note(i)));Object.freeze(records);ui.setNotes(records);const ids=new Set();
 for(let page=1;page<=50;page++){assert.equal(parent.querySelectorAll('[data-note-row]').length,20);assert.equal(parent.querySelectorAll('[data-draft-id],[data-insert-note-link]').length,40);assert.match(parent.querySelector('[data-notes-summary]').textContent,/1000/);assert.match(parent.querySelector('[data-notes-page]').textContent,new RegExp(`${page} / 50`));for(const row of parent.querySelectorAll('[data-note-row]'))ids.add(row.dataset.noteRow);if(page<50)click(parent,'[data-notes-next]');}
 assert.equal(ids.size,1000);assert.equal(parent.querySelector('[data-notes-next]').disabled,true);assert.equal(opened.length+inserted.length,0);
}));
test('NOTES literal Korean/title/ID filtering ignores case only and retains safe empty title/category labels', {skip:!helper},()=>fixture(({parent,ui,opened}:any)=>{
 ui.setNotes([note(1,{title:'한글 [A.*] <img src=x onerror=evil()>',category:'scratch'}),note(2,{title:'',category:'archive'}),note(3,{title:'AB c',draftId:'ABC-opaque'})]);
 filter(parent,'[a.*]');assert.equal(parent.querySelectorAll('[data-note-row]').length,1);assert.equal(parent.querySelector('img'),null);assert.match(parent.textContent,/임시/);
 filter(parent,'ABC-OPAQUE');assert.equal(parent.querySelector('[data-draft-id]').dataset.draftId,'ABC-opaque');filter(parent,'제목 없는 메모');assert.match(parent.querySelector('[data-draft-id]').textContent,/제목 없는 메모/);assert.match(parent.textContent,/보관/);
 filter(parent,'a c');assert.equal(parent.querySelectorAll('[data-note-row]').length,0);assert.match(parent.textContent,/일치하는 메모가 없어/);assert.match(parent.textContent,/기존 앱 문서/);assert.equal(opened.length,0);
}));
test('NOTES metadata refresh preserves input/toolbar/caret/query/page/focus and clamps shrinking pages', {skip:!helper},()=>fixture(({parent,ui}:any)=>{
 const notes=Array.from({length:65},(_,i)=>note(i));ui.setNotes(notes);const input=filter(parent,'메모'),toolbar=parent.querySelector('[data-notes-toolbar]');click(parent,'[data-notes-next]');input.focus();input.setSelectionRange(1,2);
 ui.setNotes([...notes,note(80)]);assert.strictEqual(parent.querySelector('input'),input);assert.strictEqual(parent.querySelector('[data-notes-toolbar]'),toolbar);assert.strictEqual(document.activeElement,input);assert.equal(input.value,'메모');assert.equal(input.selectionStart,1);assert.equal(input.selectionEnd,2);assert.match(parent.querySelector('[data-notes-page]').textContent,/2 \/ 4/);
 ui.setNotes(notes.slice(0,3));assert.match(parent.querySelector('[data-notes-page]').textContent,/1 \/ 1/);filter(parent,'none');assert.match(parent.querySelector('[data-notes-page]').textContent,/1 \/ 1/);ui.setNotes([]);assert.match(parent.textContent,/기존 앱 문서가 없어/);
}));
test('NOTES explicit callbacks retain latest opaque record, row focus, and reject retired DOM/dispose events', {skip:!helper},()=>fixture(({parent,ui,opened,inserted}:any)=>{
 const old=note(1);ui.setNotes([old]);const retired=parent.querySelector('[data-draft-id]');retired.focus();const latest=note(1,{revision:'new',title:'새 제목'});ui.setNotes([latest]);assert.equal((document.activeElement as HTMLElement).dataset.draftId,'note-1');retired.click();assert.equal(opened.length,0);
 click(parent,'[data-draft-id]');click(parent,'[data-insert-note-link]');assert.strictEqual(opened[0],latest);assert.strictEqual(inserted[0],latest);assert.equal(parent.querySelector('[data-insert-note-link]').getAttribute('aria-label'),'새 제목 · 현재 Markdown 문서에 링크 넣기');assert.equal(parent.querySelector('[data-insert-note-link]').title,'현재 Markdown 문서에 링크 넣기');const button=parent.querySelector('[data-draft-id]');ui.dispose();button.click();ui.setNotes([old]);assert.equal(opened.length,1);assert.equal(parent.children.length,0);
}));
test('NOTES duplicate titles remain separate IDs and filtering resets page without trimming or Korean normalization', {skip:!helper},()=>fixture(({parent,ui,opened,inserted}:any)=>{
 const records=Array.from({length:30},(_,i)=>note(i,{title:'같은 제목'}));ui.setNotes(records);click(parent,'[data-notes-next]');filter(parent,'같은');assert.match(parent.querySelector('[data-notes-page]').textContent,/1 \/ 2/);
 click(parent,'[data-draft-id="note-0"]');click(parent,'[data-draft-id="note-2"]');assert.notEqual(opened[0].draftId,opened[1].draftId);assert.equal(opened[0].title,opened[1].title);
 filter(parent,' 같은');assert.equal(parent.querySelectorAll('[data-note-row]').length,0);filter(parent,'같 은');assert.equal(parent.querySelectorAll('[data-note-row]').length,0);
 filter(parent,'NOTE-29');assert.equal(parent.querySelectorAll('[data-note-row]').length,1);click(parent,'[data-insert-note-link="note-29"]');assert.strictEqual(inserted[0],records[29]);
}));
