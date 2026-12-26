import type { Text } from "@codemirror/state";
import type { MemoHit } from "./memo-folder-contract.ts";
// 메모 찾기에서 저장하지 않은 문서를 지금 편집 중인 내용으로 판정해. 비교 규칙은 host(memo_search.rs)와 같아: 대소문자와 풀린 한글 자모를 구분하지 않아.

export const foldMemoText = (text: string) => text.normalize("NFC").toLowerCase();
const CONTEXT_BEFORE = 40, CONTEXT_AFTER = 120;

/** 한 줄에서 겹치지 않는 일치의 원문 위치를 모두 찾아. needle은 foldMemoText를 거친 값이야. */
export function findInLine(line: string, needle: string): { from: number; to: number }[] {
  if (!needle) return [];
  const folded = foldMemoText(line), found: { from: number; to: number }[] = [];
  let starts: number[] | null = null, ends: number[] | null = null;
  for (let at = folded.indexOf(needle); at >= 0; at = folded.indexOf(needle, at + needle.length)) {
    // 바꾸면서 글자 수가 달라진 줄만 글자마다 원문 위치를 따로 적어.
    if (!starts && (folded.length !== line.length || line.normalize("NFC") !== line)) {
      starts = []; ends = [];
      for (const { segment, index } of new Intl.Segmenter("ko", { granularity: "grapheme" }).segment(line))
        for (let n = foldMemoText(segment).length; n > 0; n--) { starts.push(index); ends.push(index + segment.length); }
    }
    found.push(starts && ends ? { from: starts[at], to: ends[at + needle.length - 1] } : { from: at, to: at + needle.length });
  }
  return found;
}

/** 편집 중인 본문에서 찾은 첫 일치와 전체 횟수야. 없으면 null이야. */
export function searchMemoBuffer(doc: Text, name: string, query: string): MemoHit | null {
  const needle = foldMemoText(query);
  let hit: MemoHit | null = null, number = 0;
  for (const line of doc.iterLines()) {
    number++;
    const matches = findInLine(line, needle);
    if (!matches.length) continue;
    if (hit) { hit.count += matches.length; continue; }
    const { from, to } = matches[0], start = Math.max(0, from - CONTEXT_BEFORE);
    hit = { name, titleMatched: false, line: number, column: from, excerpt: line.slice(start, to + CONTEXT_AFTER), matchFrom: from - start, matchTo: to - start, count: matches.length };
  }
  return hit;
}

/** 찾은 자리가 지금 본문 어디인지 돌려줘. 그 사이 바뀌었으면 가장 앞의 일치로 가고, 없으면 null이야. */
export function locateMemoHit(doc: Text, hit: MemoHit, query: string): { from: number; to: number } | null {
  const needle = foldMemoText(query);
  const at = (number: number, column: number | null) => {
    const line = doc.line(number), matches = findInLine(line.text, needle);
    const match = matches.find(item => item.from === column) ?? matches[0];
    return match ? { from: line.from + match.from, to: line.from + match.to } : null;
  };
  const same = hit.line >= 1 && hit.line <= doc.lines ? at(hit.line, hit.column) : null;
  if (same) return same;
  const moved = searchMemoBuffer(doc, hit.name, query);
  return moved && at(moved.line, moved.column);
}
