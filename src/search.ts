// 큰 문서도 화면을 막지 않고 찾는 검색. 조각마다 양보하고, 본문이 바뀌면 결과를 버려.
// CM6 Text rope를 chunk로 잘라 literal(case-sensitive)만 찾고, chunk마다 event loop에 돌려주며 취소/stale을 확인해.
// SearchCursor와 달리 NFKD 정규화를 하지 않아서 정규화 동치 문자열은 일치로 보지 않아.

export const SEARCH_CHUNK_UTF16 = 65536;
export const SEARCH_QUERY_MAX_UTF16 = 4096;

export type SearchDoc = { readonly length: number; sliceString(from: number, to: number): string };
export type SearchHit = { from: number; to: number };
export type SearchOptions = { from?: number; direction?: "forward" | "backward"; signal?: AbortSignal; isCurrent?: () => boolean; chunkChars?: number };

export class SearchAbortedError extends Error {
  override name = "AbortError";
}

export class SearchStaleError extends Error {
  override name = "SearchStaleError";
}

// rAF/setTimeout은 화면 잠금·백그라운드에서 억제될 수 있어서 MessageChannel macrotask로 양보해.
// 매번 두 포트를 닫아서 Node/WebView에 열린 포트가 남지 않게 해.
const yieldToEventLoop = () =>
  new Promise<void>((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      channel.port2.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });

export async function findInText(doc: SearchDoc, query: string, options: SearchOptions = {}): Promise<SearchHit | null> {
  const { signal, isCurrent } = options;
  const chunkChars = options.chunkChars ?? SEARCH_CHUNK_UTF16;
  const direction = options.direction ?? "forward";
  const start = options.from ?? (direction === "backward" ? doc.length : 0);
  if (direction !== "forward" && direction !== "backward") throw new RangeError("검색 방향은 forward 또는 backward여야 해요");
  if (query.length > SEARCH_QUERY_MAX_UTF16) throw new RangeError(`검색어가 너무 길어요. ${SEARCH_QUERY_MAX_UTF16.toLocaleString()}자까지 찾을 수 있어요`);
  if (!Number.isInteger(chunkChars) || chunkChars < Math.max(1, query.length) || chunkChars > SEARCH_CHUNK_UTF16) {
    throw new RangeError(`chunkChars ${chunkChars}는 검색어 길이 ${query.length} 이상 ${SEARCH_CHUNK_UTF16} 이하여야 해요`);
  }
  if (!Number.isInteger(start) || start < 0 || start > doc.length) throw new RangeError(`시작 위치 ${start}가 문서 범위 밖이에요`);

  const check = () => {
    if (signal?.aborted) throw new SearchAbortedError("검색을 취소했어요");
    if (isCurrent && !isCurrent()) throw new SearchStaleError("새 검색이나 문서 변경으로 이 검색 결과를 버렸어요");
  };
  check();
  if (!query) return null;

  if (direction === "backward") {
    // 일치의 시작점을 [lower, upper)로 제한해. upper 직전 시작해 커서에 걸친 일치도 포함해.
    const scanBack = async (lower: number, upper: number): Promise<number> => {
      if (upper <= lower) return -1;
      let end = Math.min(doc.length, upper + query.length - 1);
      while (end - lower >= query.length) {
        const begin = Math.max(lower, end - chunkChars);
        const at = doc.sliceString(begin, end).lastIndexOf(query, upper - 1 - begin);
        if (at >= 0) return begin + at;
        if (begin === lower) break;
        // chunkChars >= query.length라 매번 최소1 UTF16씩 뒤로 진행해.
        end = begin + query.length - 1;
        await yieldToEventLoop();
        check();
      }
      return -1;
    };
    let at = await scanBack(0, start);
    if (at < 0) {
      await yieldToEventLoop();
      check();
      at = await scanBack(start, doc.length);
    }
    check();
    return at < 0 ? null : { from: at, to: at + query.length };
  }

  // [rangeFrom, rangeTo) 안에 통째로 들어가는 첫 일치를 찾아. 다음 slice는 검색어 길이-1만큼 겹쳐 경계 일치를 놓치지 않아.
  const scan = async (rangeFrom: number, rangeTo: number): Promise<number> => {
    let pos = rangeFrom;
    while (pos + query.length <= rangeTo) {
      const end = Math.min(rangeTo, pos + chunkChars);
      const at = doc.sliceString(pos, end).indexOf(query);
      if (at >= 0) return pos + at;
      if (end >= rangeTo) break;
      pos = end - (query.length - 1);
      await yieldToEventLoop();
      check();
    }
    return -1;
  };

  let at = await scan(start, doc.length);
  // 기존 find처럼 시작점에 걸친 일치까지 포함해 0부터 시작점 앞에서 시작하는 일치를 찾아.
  if (at < 0) {
    await yieldToEventLoop();
    check();
    at = await scan(0, Math.min(doc.length, start + query.length - 1));
  }
  check();
  return at < 0 ? null : { from: at, to: at + query.length };
}

// 찾기 막대의 "현재 / 전체" 표시와 모두 바꾸기용이야. 앞에서부터 겹치지 않는 일치만 세.
// chunk 경계에 걸친 일치는 다음 chunk를 검색어 길이-1만큼 겹쳐 읽어 세고, 이미 센 일치와 겹치는 시작점은 건너뛰어.
export const MATCH_COUNT_LIMIT = 100000;
export type MatchCount = { total: number; before: number; capped: boolean };

const scanWindow = (doc: SearchDoc, query: string, pos: number, end: number, next: number, visit: (from: number) => boolean): number => {
  const text = doc.sliceString(pos, end);
  for (let i = text.indexOf(query, Math.max(0, next - pos)); i >= 0; i = text.indexOf(query, next - pos)) {
    next = pos + i + query.length;
    if (!visit(pos + i)) return -1;
  }
  return next;
};

export async function countInText(doc: SearchDoc, query: string, options: { at?: number; limit?: number; signal?: AbortSignal; isCurrent?: () => boolean; chunkChars?: number } = {}): Promise<MatchCount> {
  const { signal, isCurrent, at } = options;
  const limit = options.limit ?? MATCH_COUNT_LIMIT, chunkChars = Math.max(options.chunkChars ?? SEARCH_CHUNK_UTF16, query.length);
  const check = () => {
    if (signal?.aborted) throw new SearchAbortedError("검색을 취소했어요");
    if (isCurrent && !isCurrent()) throw new SearchStaleError("새 검색이나 문서 변경으로 이 검색 결과를 버렸어요");
  };
  check();
  if (query.length > SEARCH_QUERY_MAX_UTF16) throw new RangeError(`검색어가 너무 길어요. ${SEARCH_QUERY_MAX_UTF16.toLocaleString()}자까지 찾을 수 있어요`);
  let total = 0, before = 0, next = 0, pos = 0, capped = false;
  while (query && pos + query.length <= doc.length) {
    const end = Math.min(doc.length, pos + chunkChars);
    next = scanWindow(doc, query, pos, end, next, from => {
      if (total === limit) { capped = true; return false; }
      total++; if (at !== undefined && from < at) before++;
      return true;
    });
    if (capped || end >= doc.length) break;
    pos = end - (query.length - 1);
    await yieldToEventLoop();
    check();
  }
  check();
  return { total, before, capped };
}

// 모두 바꾸기용 동기 목록이야. 상한을 넘으면 일부만 바꾸지 않도록 null을 돌려줘.
export function literalMatches(doc: SearchDoc, query: string, limit = MATCH_COUNT_LIMIT): number[] | null {
  if (!query) return [];
  if (query.length > SEARCH_QUERY_MAX_UTF16) throw new RangeError(`검색어가 너무 길어요. ${SEARCH_QUERY_MAX_UTF16.toLocaleString()}자까지 찾을 수 있어요`);
  const found: number[] = [];
  let next = 0, pos = 0, over = false;
  const chunkChars = Math.max(SEARCH_CHUNK_UTF16, query.length);
  while (pos + query.length <= doc.length) {
    const end = Math.min(doc.length, pos + chunkChars);
    next = scanWindow(doc, query, pos, end, next, from => { if (found.length === limit) { over = true; return false; } found.push(from); return true; });
    if (over) return null;
    if (end >= doc.length) break;
    pos = end - (query.length - 1);
  }
  return found;
}
