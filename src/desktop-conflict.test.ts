import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { createDesktopConflict, COMPARE_LIMIT } from "./desktop-conflict.ts";
const helper = "jsdom";
let dom: any;
if (helper) {
  const { JSDOM } = await import(helper); dom = new JSDOM("", { pretendToBeVisual: true });
  for (const key of ["HTMLInputElement", "Window", "window", "document", "navigator", "MutationObserver", "HTMLElement", "Element", "Node", "DOMRect", "DOMParser", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
    const value = dom.window[key]; Object.defineProperty(globalThis, key, { configurable: true, value: typeof value === "function" && ["getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"].includes(key) ? value.bind(dom.window) : value });
  }
  dom.window.Range.prototype.getClientRects = () => []; dom.window.Range.prototype.getBoundingClientRect = () => new dom.window.DOMRect();
  dom.window.HTMLDialogElement.prototype.showModal = function () { assert.equal(document.querySelectorAll("dialog[open]").length, 0, "dialog를 겹치면 안 돼"); this.open = true; };
  dom.window.HTMLDialogElement.prototype.close = function (value: string) { this.returnValue = value; this.open = false; queueMicrotask(() => this.dispatchEvent(new dom.window.Event("close"))); };
}
after(() => dom?.window.close());

const wait = () => new Promise(resolve => setTimeout(resolve, 20));
const ticket = { documentId: "source", readId: "fresh", name: "x.md", path: "/synthetic/x.md", bytes: 4, bom: false };
const eof = { text: "disk", done: true, metadata: { documentId: "source", revision: "fresh", bytes: 4, bom: false } };
test("COMPARE EOF readonly views/原 Text identity/CRLF chunk and read-only cleanup", {skip:!helper}, async () => {
 const parent=document.body.appendChild(document.createElement("section")), source=Text.of(["dirty", "original"]), cancelled:any[]=[];
 const chunks=[{text:"a\r",done:false},{text:"\nb",done:true,metadata:eof.metadata}];
 const ui=createDesktopConflict({parent,retry:async()=>ticket,read:async()=>chunks.shift()!,cancelRead:async t=>cancelled.push(t.readId)});
 const pending=ui.open({documentId:"source",doc:source,valid:()=>true}); await wait();
 const nodes=parent.querySelectorAll(".cm-editor"); assert.equal(nodes.length,2);
 const a=EditorView.findFromDOM(nodes[0] as HTMLElement)!,b=EditorView.findFromDOM(nodes[1] as HTMLElement)!;
 assert.strictEqual(a.state.doc,source); assert.equal(b.state.doc.toString(),"a\nb"); assert.equal(a.state.readOnly,true); assert.equal(b.state.readOnly,true);
 assert.deepEqual(cancelled,[]); ui.close(); await pending; assert.equal(parent.querySelectorAll(".cm-editor").length,0); ui.dispose(); parent.remove();
});
test("COMPARE prebudget and disk budget refuse without reading/truncation", {skip:!helper}, async()=>{
 const parent=document.body.appendChild(document.createElement("section")); let reads=0,cancels=0;
 const ui=createDesktopConflict({parent,retry:async()=>({...ticket,bytes:COMPARE_LIMIT+1}),read:async()=>{reads++;return eof},cancelRead:async()=>{cancels++}});
 await assert.rejects(ui.open({documentId:"source",doc:Text.of(["x".repeat(COMPARE_LIMIT+1)]),valid:()=>true}),/커서 비교할 수 없어/);
 const pending=ui.open({documentId:"source",doc:Text.of(["old"]),valid:()=>true}); await wait(); assert.equal(reads,0); assert.equal(cancels,1); assert.match(parent.textContent!,/8MB를 넘거나/); assert.equal(parent.querySelectorAll(".cm-editor").length,1);
 ui.close();await pending;ui.dispose();parent.remove();
});
test("COMPARE late read cancel waits drain and never publishes stale disk", {skip:!helper},async()=>{
 const parent=document.body.appendChild(document.createElement("section")); let resolve:any,cancels=0;
 const ui=createDesktopConflict({parent,retry:async()=>ticket,read:()=>new Promise(r=>resolve=r),cancelRead:async()=>{cancels++}});
 let done=false; const pending=ui.open({documentId:"source",doc:Text.of(["old"]),valid:()=>true}).then(()=>done=true);await wait();ui.close();await wait();assert.equal(done,false);
 resolve(eof);await pending;assert.equal(cancels,1);assert.equal(parent.querySelectorAll(".cm-editor").length,0);ui.dispose();parent.remove();
});
test("COMPARE failure/EOF mismatch never publishes partial pane and cancellation before retry still reclaims read", {skip:!helper},async()=>{
 const parent=document.body.appendChild(document.createElement('section'));let next:any,readCount=0,cancels=0;
 const ui=createDesktopConflict({parent,retry:()=>new Promise(r=>next=r),read:async()=>{readCount++;return {...eof,metadata:{...eof.metadata,revision:''}}},cancelRead:async()=>{cancels++}});
 const first=ui.open({documentId:'source',doc:Text.of(['old']),valid:()=>true});ui.close();next(ticket);await first;assert.equal(readCount,0);assert.equal(cancels,1);
 const second=ui.open({documentId:'source',doc:Text.of(['old']),valid:()=>true});next(ticket);await wait();assert.match(parent.textContent!,/디스크의 파일이 바뀌었어/);assert.equal(parent.querySelectorAll('.cm-editor').length,1);assert.equal(cancels,1);ui.close();await second;ui.dispose();parent.remove();
});
test("COMPARE Native EOF retires read: success must not cancel an expired binding",{skip:!helper},async()=>{
 const parent=document.body.appendChild(document.createElement('section'));let expired=false,cancels=0;
 const ui=createDesktopConflict({parent,retry:async()=>ticket,read:async()=>{expired=true;return eof},cancelRead:async()=>{cancels++;if(expired)throw new Error('scope: retired EOF binding')}});
 const pending=ui.open({documentId:'source',doc:Text.of(['old']),valid:()=>true});await wait();assert.equal(cancels,0);assert.doesNotMatch(parent.textContent!,/비교하지 못했어|정리 실패/);ui.close();await pending;ui.dispose();parent.remove();
});
test("COMPARE foreign ticket is never acquired or cancelled",{skip:!helper},async()=>{
 const parent=document.body.appendChild(document.createElement('section'));let cancels=0,reads=0;
 const ui=createDesktopConflict({parent,retry:async()=>({...ticket,documentId:'foreign'}),read:async()=>{reads++;return eof},cancelRead:async()=>{cancels++}});
 const pending=ui.open({documentId:'source',doc:Text.of(['old']),valid:()=>true});await wait();assert.equal(cancels,0);assert.equal(reads,0);assert.match(parent.textContent!,/비교하지 못했어.*다른 문서/);ui.close();await pending;ui.dispose();parent.remove();
});
test("COMPARE empty non-EOF response fails finitely without partial disk pane",{skip:!helper},async()=>{
 const parent=document.body.appendChild(document.createElement('section'));let reads=0,cancels=0;
 const ui=createDesktopConflict({parent,retry:async()=>ticket,read:async()=>{reads++;return {text:'',done:false}},cancelRead:async()=>{cancels++}});
 const pending=ui.open({documentId:'source',doc:Text.of(['old']),valid:()=>true});await wait();assert.equal(reads,1);assert.equal(cancels,1);assert.match(parent.textContent!,/끝까지 읽지 못했어/);assert.equal(parent.querySelectorAll('.cm-editor').length,1);ui.close();await pending;ui.dispose();parent.remove();
});
