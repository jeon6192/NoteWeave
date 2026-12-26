import type {BufferSearchHit,OpenSearchBuffer} from './unified-search-contract.ts';
export type BufferSearchResult={hits:BufferSearchHit[];complete:boolean;notice:string|null;scannedBuffers:number;scannedChars:number};
const yieldTask=()=>new Promise<void>(resolve=>{const c=new MessageChannel();c.port1.onmessage=()=>{c.port1.close();c.port2.close();resolve();};c.port2.postMessage(null);});
function lines(text:string,end:number,line:number,cr:boolean):[number,boolean]{for(let i=0;i<end;i++){const c=text.charCodeAt(i);if(c===13||(c===10&&!cr))line++;cr=c===13;}return [line,cr];}
export async function searchBuffers(buffers:readonly OpenSearchBuffer[],query:string,options:{signal?:AbortSignal;isCurrent?:()=>boolean;maxChars?:number;maxHits?:number;maxBuffers?:number;deadline?:number;now?:()=>number}={}):Promise<BufferSearchResult>{
 if(!query||query.length>256)throw new RangeError('검색어는 1~256자로 입력해 주세요.');
 const maxChars=Math.min(32*1024*1024,options.maxChars??32*1024*1024),maxHits=Math.min(100,options.maxHits??100),maxBuffers=Math.min(12,options.maxBuffers??12),now=options.now??(()=>performance.now()),deadline=options.deadline??now()+2000;
 if(!Number.isSafeInteger(maxChars)||maxChars<0||!Number.isSafeInteger(maxHits)||maxHits<0||!Number.isSafeInteger(maxBuffers)||maxBuffers<0||!Number.isFinite(deadline))throw new RangeError('열린 문서 검색 설정이 맞지 않아요.');
 const out:BufferSearchResult={hits:[],complete:buffers.length<=maxBuffers,notice:buffers.length>maxBuffers?'열린 문서가 12개를 넘어서 일부는 찾지 못했어요.':null,scannedBuffers:0,scannedChars:0};
 const check=()=>{if(options.signal?.aborted||options.isCurrent?.()===false)throw new DOMException('취소되었거나 문서 버전이 변경됐어요.','AbortError');};
 outer:for(const buffer of buffers.slice(0,maxBuffers)){
  check();if(!Number.isSafeInteger(buffer.doc.length)||buffer.doc.length<0)throw new RangeError('문서 길이가 잘못됐어요.');out.scannedBuffers++;
  let offset=0,tail='',tailLine=1,tailCR=false,nextMatch=0;
  while(offset<buffer.doc.length){
   check();if(now()>=deadline||out.scannedChars>=maxChars||out.hits.length>=maxHits){out.complete=false;out.notice='문서가 크거나 결과가 많아서 일부는 찾지 못했어요.';break outer;}
   const end=Math.min(buffer.doc.length,offset+65536,offset+maxChars-out.scannedChars),chunk=buffer.doc.sliceString(offset,end);
   if(chunk.length!==end-offset)throw new RangeError('찾는 동안 문서가 바뀌었어요.');out.scannedChars+=chunk.length;
   const combined=tail+chunk,base=offset-tail.length;
   for(let at=combined.indexOf(query);at>=0;at=combined.indexOf(query,at+query.length)){
    const from=base+at;if(from<nextMatch)continue;nextMatch=from+query.length;
    const excerpt=Array.from(buffer.doc.sliceString(from,Math.min(buffer.doc.length,from+320))).slice(0,160).join('');
    out.hits.push({documentId:buffer.documentId,bufferVersion:buffer.bufferVersion,from,to:from+query.length,name:buffer.name,path:buffer.path,line:lines(combined,at,tailLine,tailCR)[0],excerpt});
    if(out.hits.length>=maxHits){out.complete=false;out.notice='결과가 많아서 100건까지만 보여 줘요.';break outer;}
   }
   const cut=Math.max(0,combined.length-query.length-2);[tailLine,tailCR]=lines(combined,cut,tailLine,tailCR);tail=combined.slice(cut);offset=end;
   await yieldTask();check();
  }
 }
 check();return out;
}
