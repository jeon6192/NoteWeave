// 검색 시험. 실제 CodeMirror 문서로 경계, 취소, 오래된 결과, 시간 한도를 확인해.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Text } from "@codemirror/state";
import { SearchCursor } from "@codemirror/search";
import { findInText, SEARCH_CHUNK_UTF16, SEARCH_QUERY_MAX_UTF16, SearchAbortedError, SearchStaleError } from "./search.ts";

const textOf = (s: string) => Text.of(s.split("\n"));

// sliceString 호출을 기록해서 chunk 예산과 진행 위치를 확인해.
const recorded = (doc: Text, onSlice?: (count: number) => void) => {
  const slices: Array<[number, number]> = [];
  return {
    slices,
    doc: {
      get length() {
        return doc.length;
      },
      sliceString(from: number, to: number) {
        slices.push([from, to]);
        onSlice?.(slices.length);
        return doc.sliceString(from, to);
      },
    },
  };
};

// 기존 동기 find와 같은 시작점·wrap 규칙의 참조 구현. NFKD 정규화 차이가 없는 입력에서만 비교해.
const referenceFind = (doc: Text, query: string, start: number) => {
  let cur = new SearchCursor(doc, query, start).next();
  if (cur.done) cur = new SearchCursor(doc, query, 0, Math.min(doc.length, start + query.length - 1)).next();
  return cur.done ? null : { from: cur.value.from, to: cur.value.to };
};

test("chunk 경계에 걸친 query를 모든 위치에서 찾는다", async () => {
  const query = "XYZW";
  for (let at = 0; at <= 40 - query.length; at++) {
    const s = "a".repeat(at) + query + "b".repeat(40 - at - query.length);
    const { doc, slices } = recorded(textOf(s));
    const hit = await findInText(doc, query, { chunkChars: 7 });
    assert.deepEqual(hit, { from: at, to: at + query.length }, `at=${at}`);
    for (const [from, to] of slices) assert.ok(to - from <= 7, `slice ${from}-${to}`);
  }
});

test("한글·이모지·줄바꿈이 chunk 경계를 가로질러도 UTF-16 offset을 그대로 돌려준다", async () => {
  const s = "가나\n다😀라마\n😀바사😀\n끝";
  const doc = textOf(s);
  for (const query of ["😀라", "\n😀바", "사😀\n끝", "나\n다", "😀"]) {
    for (const chunkChars of [query.length, query.length + 1, 5, 64]) {
      const hit = await findInText(doc, query, { chunkChars });
      const at = s.indexOf(query);
      assert.deepEqual(hit, { from: at, to: at + query.length }, `${query} / ${chunkChars}`);
      assert.equal(doc.sliceString(hit!.from, hit!.to), query);
    }
  }
});

test("없는 검색과 빈 query는 null이다", async () => {
  const doc = textOf("SELECT 1;\n-- 한글😀\n");
  assert.equal(await findInText(doc, "없음", { chunkChars: 4 }), null);
  assert.equal(await findInText(doc, ""), null);
  assert.equal(await findInText(Text.empty, "a"), null);
});

test("시작점 뒤를 먼저 찾고 없으면 0부터 시작점 앞까지 wrap한다", async () => {
  const s = "ab-ab-ab";
  const doc = textOf(s);
  assert.deepEqual(await findInText(doc, "ab", { from: 1, chunkChars: 3 }), { from: 3, to: 5 });
  assert.deepEqual(await findInText(doc, "ab", { from: 7, chunkChars: 3 }), { from: 0, to: 2 });
  assert.deepEqual(await findInText(doc, "ab", { from: 6, chunkChars: 3 }), { from: 6, to: 8 });
  // 시작점에 걸친 일치는 wrap 구간에서 찾는다(기존 find와 같아).
  assert.deepEqual(await findInText(doc, "b-a", { from: 5, chunkChars: 4 }), { from: 1, to: 4 });
  assert.deepEqual(await findInText(doc, "b-a", { from: 2, chunkChars: 4 }), { from: 4, to: 7 });
});

test("기존 SearchCursor find와 시작점·wrap 결과가 같다", async () => {
  const s = "SELECT 0001, '한글😀' AS v; -- ab\nSELECT 0002, 'ab😀' AS v;\n한글😀 시험 끝";
  const doc = textOf(s);
  for (const query of ["ab", "한글😀", "SELECT", "😀'", ";\nSELECT", "시험 끝", "없는값"]) {
    for (let start = 0; start <= doc.length; start += 3) {
      assert.deepEqual(await findInText(doc, query, { from: start, chunkChars: 9 }), referenceFind(doc, query, start), `${query}@${start}`);
    }
  }
});

test("큰 한 줄에서도 slice가 기본 예산 이하이고 끝의 일치를 찾는다", async () => {
  const line = "a".repeat(3 * SEARCH_CHUNK_UTF16 + 123) + "한글😀needle";
  const base = textOf(line);
  const { doc, slices } = recorded(base);
  const hit = await findInText(doc, "😀needle");
  assert.deepEqual(hit, { from: line.indexOf("😀needle"), to: line.length });
  assert.ok(slices.length >= 4, `slices=${slices.length}`);
  for (const [from, to] of slices) assert.ok(to - from <= SEARCH_CHUNK_UTF16);
});

test("중간 취소는 다음 chunk 전에 AbortError로 멈추고 결과를 내지 않는다", async () => {
  const controller = new AbortController();
  const { doc, slices } = recorded(textOf("x".repeat(100) + "hit"), (count) => {
    if (count === 2) controller.abort();
  });
  await assert.rejects(findInText(doc, "hit", { chunkChars: 10, signal: controller.signal }), SearchAbortedError);
  assert.equal(slices.length, 2);
  const already = new AbortController();
  already.abort();
  await assert.rejects(findInText(textOf("hit"), "hit", { signal: already.signal }), SearchAbortedError);
});

test("새 쿼리/문서 변경으로 current가 아니면 stale 오류로 버린다", async () => {
  let current = true;
  const { doc, slices } = recorded(textOf("y".repeat(100) + "hit"), (count) => {
    if (count === 3) current = false;
  });
  await assert.rejects(findInText(doc, "hit", { chunkChars: 10, isCurrent: () => current }), SearchStaleError);
  assert.equal(slices.length, 3);
  // 마지막 chunk에서 찾은 직후 무효화돼도 결과를 돌려주지 않아.
  let alive = true;
  const last = recorded(textOf("hit"), () => {
    alive = false;
  });
  await assert.rejects(findInText(last.doc, "hit", { isCurrent: () => alive }), SearchStaleError);
});

test("검색은 버퍼를 바꾸지 않는다", async () => {
  const s = "한글😀\r\n".repeat(50);
  const doc = textOf(s);
  const before = doc.toString();
  await findInText(doc, "없음", { chunkChars: 16 });
  await findInText(doc, "😀", { from: 30, chunkChars: 16 });
  assert.equal(doc.toString(), before);
  assert.equal(doc.length, before.length);
});

test("긴 query는 잘라내지 않고 명시 오류로 거부한다", async () => {
  const doc = textOf("z".repeat(SEARCH_QUERY_MAX_UTF16 + 10));
  assert.deepEqual(await findInText(doc, "z".repeat(SEARCH_QUERY_MAX_UTF16)), { from: 0, to: SEARCH_QUERY_MAX_UTF16 });
  await assert.rejects(findInText(doc, "z".repeat(SEARCH_QUERY_MAX_UTF16 + 1)), RangeError);
  await assert.rejects(findInText(doc, "zzzz", { chunkChars: 3 }), RangeError);
  await assert.rejects(findInText(doc, "z", { chunkChars: SEARCH_CHUNK_UTF16 + 1 }), RangeError);
  await assert.rejects(findInText(doc, "z", { from: doc.length + 1 }), RangeError);
});

test("chunk마다 event loop에 돌려줘서 timer가 검색 도중 실행된다", async () => {
  const doc = textOf("q".repeat(40 * 1024) + "end");
  let timerRan = false;
  let timerBeforeEnd = false;
  setTimeout(() => {
    timerRan = true;
  }, 0);
  const { doc: tracked } = recorded(doc, () => {
    if (timerRan) timerBeforeEnd = true;
  });
  await findInText(tracked, "end", { chunkChars: 256 });
  assert.ok(timerBeforeEnd, "검색 중간에 timer가 실행되지 않았어");
});

test("MessageChannel 포트가 남지 않아 Node 프로세스가 스스로 끝난다", () => {
  const searchUrl = new URL("./search.ts", import.meta.url).href;
  const script = `
    import { Text } from "@codemirror/state";
    const { findInText } = await import(${JSON.stringify(searchUrl)});
    const doc = Text.of(["w".repeat(300000) + "tail"]);
    const ac = new AbortController();
    const p = findInText(doc, "none", { chunkChars: 1000, signal: ac.signal });
    setTimeout(() => ac.abort(), 1);
    await p.catch(() => {});
    console.log(JSON.stringify(await findInText(doc, "tail", { chunkChars: 1000 })));
  `;
  const cwd = fileURLToPath(new URL("..", import.meta.url));
  const run = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], { cwd, timeout: 10000, encoding: "utf8" });
  assert.equal(run.error, undefined, String(run.error));
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), JSON.stringify({ from: 300000, to: 300004 }));
});

// 작은 문자열에서 겹치는 모든 시작점을 세는 oracle야. 제품 검색에는 배열을 만들지 않아.
const previousOracle = (s: string, query: string, start: number) => {
  if (!query) return null;
  const positions: number[] = [];
  for (let i = 0; i + query.length <= s.length; i++) if (s.startsWith(query, i)) positions.push(i);
  const before = positions.filter(i => i < start);
  const at = before.length ? before.at(-1)! : positions.filter(i => i >= start).at(-1);
  return at === undefined ? null : { from: at, to: at + query.length };
};
test('backward는 strict 시작점·커서 걸침·wrap·overlap·astral 경계를 작은 oracle와 맞춰', async () => {
  for (const s of ['ab-ab-ab','aaaaa','가😀나\n😀끝😀','é e\u0301','', 'xyz']) {
    const base = textOf(s), original = base.toString();
    for (const query of ['ab','aaa','😀','나\n😀','é','e\u0301','없는값','']) {
      for (let start = 0; start <= s.length; start++) for (const chunkChars of [Math.max(1,query.length),Math.max(2,query.length+1),9]) {
        const {doc,slices}=recorded(base);
        assert.deepEqual(await findInText(doc,query,{direction:'backward',from:start,chunkChars}),previousOracle(s,query,start),`${JSON.stringify(s)}/${query}@${start}/${chunkChars}`);
        assert.ok(slices.every(([a,b])=>b-a<=chunkChars));
      }
      assert.deepEqual(await findInText(base,query,{direction:'backward'}),previousOracle(s,query,s.length));
    }
    assert.equal(base.toString(),original);
  }
});
test('backward는 뒤의 한 chunk에서 즉시 찾고 앞을 순회하지 않아',async()=>{
 const s='a'.repeat(3*SEARCH_CHUNK_UTF16)+'tail';const {doc,slices}=recorded(textOf(s));
 assert.deepEqual(await findInText(doc,'tail',{direction:'backward'}),{from:s.length-4,to:s.length});
 assert.equal(slices.length,1);assert.equal(slices[0][1],s.length);assert.equal(slices[0][1]-slices[0][0],SEARCH_CHUNK_UTF16);
 const reverse=recorded(textOf('hit'+'x'.repeat(100)));
 assert.deepEqual(await findInText(reverse.doc,'hit',{direction:'backward',chunkChars:10}),{from:0,to:3});
 for(let i=1;i<reverse.slices.length;i++){assert.ok(reverse.slices[i][0]<reverse.slices[i-1][0]);assert.equal(reverse.slices[i][1]-reverse.slices[i-1][0],2);}
});
test('backward 취소·stale·빈 문서·범위와 query/chunk 예산은 결과를 조용히 바꾸지 않아',async()=>{
 const ac=new AbortController();const tracked=recorded(textOf('hit'+'x'.repeat(100)),n=>{if(n===2)ac.abort();});
 await assert.rejects(findInText(tracked.doc,'hit',{direction:'backward',chunkChars:10,signal:ac.signal}),SearchAbortedError);assert.equal(tracked.slices.length,2);
 let alive=true;const stale=recorded(textOf('hit'+'x'.repeat(100)),n=>{if(n===3)alive=false;});
 await assert.rejects(findInText(stale.doc,'hit',{direction:'backward',chunkChars:10,isCurrent:()=>alive}),SearchStaleError);assert.equal(stale.slices.length,3);
 alive=true;const last=recorded(textOf('hit'),()=>{alive=false;});await assert.rejects(findInText(last.doc,'hit',{direction:'backward',isCurrent:()=>alive}),SearchStaleError);
 const pre=new AbortController();pre.abort();await assert.rejects(findInText(Text.empty,'',{direction:'backward',signal:pre.signal}),SearchAbortedError);
 assert.equal(await findInText(Text.empty,'a',{direction:'backward'}),null);
 for(const from of [-1,0.5,4,NaN])await assert.rejects(findInText(textOf('hit'),'h',{direction:'backward',from}),RangeError);
 await assert.rejects(findInText(textOf('hit'),'h'.repeat(SEARCH_QUERY_MAX_UTF16+1),{direction:'backward'}),RangeError);
 await assert.rejects(findInText(textOf('hit'),'hit',{direction:'backward',chunkChars:2}),RangeError);
 await assert.rejects(findInText(textOf('hit'),'h',{direction:'backward',chunkChars:SEARCH_CHUNK_UTF16+1}),RangeError);
});
test('backward는 실제 timer 취소를 받고 MessageChannel 포트를 남기지 않아',()=>{
 const searchUrl=new URL('./search.ts',import.meta.url).href;
 const script=`import {Text} from '@codemirror/state';const {findInText}=await import(${JSON.stringify(searchUrl)});const doc=Text.of(['head'+'x'.repeat(300000)]);const ac=new AbortController();let cancelled=false;const p=findInText(doc,'none',{direction:'backward',chunkChars:1000,signal:ac.signal});setTimeout(()=>ac.abort(),0);try{await p;}catch(e){cancelled=e.name==='AbortError';}console.log(JSON.stringify({cancelled,hit:await findInText(doc,'head',{direction:'backward',chunkChars:1000})}));`;
 const run=spawnSync(process.execPath,['--experimental-strip-types','--input-type=module','-e',script],{cwd:fileURLToPath(new URL('..',import.meta.url)),timeout:10000,encoding:'utf8'});
 assert.equal(run.error,undefined,String(run.error));assert.equal(run.status,0,run.stderr);assert.deepEqual(JSON.parse(run.stdout.trim()),{cancelled:true,hit:{from:0,to:4}});
});
test('backward 기본64Ki 경계와 최대query도 한정 slice로 처리해',async()=>{
 const query='😀\nneedle';
 for(const offset of [-2,-1,0,1,2]){
  const tail=SEARCH_CHUNK_UTF16-query.length+offset;
  const s='prefix'+query+'x'.repeat(tail);const {doc,slices}=recorded(textOf(s));
  assert.deepEqual(await findInText(doc,query,{direction:'backward'}),{from:6,to:6+query.length});assert.ok(slices.every(([a,b])=>b-a<=SEARCH_CHUNK_UTF16));
 }
 const q='z'.repeat(SEARCH_QUERY_MAX_UTF16),s='x'+q+'x';const tracked=recorded(textOf(s));assert.deepEqual(await findInText(tracked.doc,q,{direction:'backward',chunkChars:q.length}),{from:1,to:1+q.length});assert.ok(tracked.slices.every(([a,b])=>b-a<=q.length));
});
