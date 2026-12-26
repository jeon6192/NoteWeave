import type {EditorView} from '@codemirror/view';
export type SourceLineAnchor = {line:number;from:number};
// 짧은 목록 항목만 이어진 가장 느린 문서도 WKWebView에서 2초 안에 나오는 선이야(5만 1.8초, 8만 4.4초).
export const READER_NODE_LIMIT = 50000;
const finiteRect = (r:DOMRect) => [r.top,r.bottom,r.left,r.right,r.height,r.width].every(Number.isFinite) && r.height > 0 && r.width > 0;

/** 실제 보이는 Source 첫 줄만 읽고 선택·state·scroll은 변경하지 않아. */
export function captureSourceVisibleLine(view:EditorView):SourceLineAnchor|null {
  const doc=view.state.doc;
  const anchor=(from:number):SourceLineAnchor|null=>{
    if(!Number.isSafeInteger(from)||from<0||from>doc.length)return null;
    const line=doc.lineAt(from);return{line:line.number-1,from:line.from};
  };
  const fallback=()=>anchor(view.state.selection.main.head);
  const box=view.scrollDOM.getBoundingClientRect(),height=view.scrollDOM.ownerDocument.defaultView?.innerHeight??Infinity;
  if(!finiteRect(box))return fallback();
  const top=Math.max(0,box.top+view.scrollDOM.clientTop),bottom=Math.min(box.bottom,height),documentTop=view.documentTop;
  if(top>=bottom||!Number.isFinite(documentTop))return fallback();
  // height map의 경계값은 직전 줄일 수 있으므로 실제 보이는 첫 픽셀 안쪽을 읽어.
  const sampledTop=Math.min(top+0.5,(top+bottom)/2);
  const from=view.lineBlockAtHeight(Math.max(0,sampledTop-documentTop)).from;
  return view.state.doc===doc?anchor(from):null;
}

type Mapped = {line:number;element:Element};
function mappings(content:HTMLElement,lineCount:number):Mapped[]|null {
  if(!content?.isConnected||!Number.isSafeInteger(lineCount)||lineCount<1)return null;
  const result:Mapped[]=[];
  const walker=content.ownerDocument.createTreeWalker(content,0xffffffff);
  let previous=-1,count=0;
  for(let node=walker.nextNode();node;node=walker.nextNode()){
    if(++count>READER_NODE_LIMIT)return null;
    if(node.nodeType!==1)continue;
    const element=node as Element,raw=element.getAttribute('data-source-line');if(raw===null)continue;
    if(raw.length>10||!/^(?:0|[1-9][0-9]*)$/.test(raw))return null;
    const line=Number(raw);
    if(!Number.isSafeInteger(line)||line>=lineCount||line<previous)return null;
    if(line===previous){
      // 현재 parser가 blockquote/p·ul/li/p에 같은 줄을 정상적으로 붙여. 바깥 요소로 접어.
      if(!result.at(-1)!.element.contains(element))return null;
      continue;
    }
    result.push({line,element});previous=line;
  }
  return result.length?result:null;
}
/** 기존 mapping만 유한하게 읽어. 중복/역순/위조 범위는 추측하지 않아. */
export function readerElementForLine(content:HTMLElement,line:number,lineCount:number):Element|null {
  if(!Number.isSafeInteger(line)||line<0||line>=lineCount)return null;
  const rows=mappings(content,lineCount);if(!rows)return null;
  let target:Element|null=null;
  for(const row of rows){if(row.line>line)break;target=row.element;}
  return target;
}
/** Reader에서 현재 보이는 문단의 0-based 원문 줄만 반환해. hook의 version/Reader guard는 호출자 책임이야. */
export function readerVisibleSourceLine(reader:HTMLElement,content:HTMLElement,lineCount:number):number|null {
  if(!reader?.isConnected||!reader.contains(content))return null;
  const rows=mappings(content,lineCount);if(!rows)return null;
  const box=reader.getBoundingClientRect();if(!finiteRect(box))return null;
  const windowHeight=reader.ownerDocument.defaultView?.innerHeight??Infinity;
  const top=Math.max(0,box.top+reader.clientTop),bottom=Math.min(box.bottom,windowHeight);
  if(top>=bottom)return null;
  let crossing:Mapped|null=null,below:Mapped|null=null,crossDistance=Infinity,belowTop=Infinity;
  for(const row of rows){
    const r=row.element.getBoundingClientRect();
    if(!finiteRect(r)||r.bottom<=top||r.top>=bottom||r.right<=box.left||r.left>=box.right)continue;
    if(r.top<=top){const distance=top-r.top;if(distance<crossDistance){crossing=row;crossDistance=distance;}}
    else if(r.top<belowTop){below=row;belowTop=r.top;}
  }
  return(crossing??below)?.line??null;
}
