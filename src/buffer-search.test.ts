import {test} from 'node:test';import assert from 'node:assert/strict';
import {Text} from '@codemirror/state';
import {searchBuffers} from './buffer-search.ts';
const buffer=(text:string,extra:any={})=>({documentId:'doc',bufferVersion:3,name:'<script>.txt',path:'/synthetic/a.txt',draftId:null,recovery:false,doc:Text.of(text.split('\n')),...extra});
test('CM immutable chunk boundary·긴줄·발췌160·기호 원문 불변',async()=>{
 const text='x'.repeat(65534)+'🙂needle\nneedle';const b=buffer(text);let largest=0;const doc=b.doc;b.doc={length:doc.length,lineAt:(p:number)=>doc.lineAt(p),sliceString:(a:number,z:number)=>{largest=Math.max(largest,z-a);return doc.sliceString(a,z)}} as any;
 const result=await searchBuffers([b],'🙂needle');assert.equal(result.hits[0].from,65534);assert.equal(result.hits[0].line,1);assert.equal(result.complete,true);assert.ok(largest<=65536);assert.ok(Array.from(result.hits[0].excerpt).length<=160);assert.equal(doc.toString(),text);
 const lines=await searchBuffers([b],'needle');assert.deepEqual(lines.hits.map(h=>h.line),[1,2]);
});
test('누적 예산·yield 취소·stale',async()=>{
 const big=buffer('x'.repeat(200000));const controller=new AbortController();const pending=searchBuffers([big],'missing',{signal:controller.signal});controller.abort();await assert.rejects(pending,{name:'AbortError'});
 let current=true;const stale=searchBuffers([big],'missing',{isCurrent:()=>current});current=false;await assert.rejects(stale,{name:'AbortError'});
 const r=await searchBuffers([buffer('xxxx'),buffer('needle')],'needle',{maxChars:5});assert.equal(r.complete,false);assert.equal(r.scannedChars,5);assert.equal(r.hits.length,0);
 assert.equal((await searchBuffers(Array.from({length:13},()=>buffer('x')),'x')).complete,false);
});
