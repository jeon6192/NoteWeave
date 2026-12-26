// 사용자가 Finder에서도 보는 메모 폴더(기본 ~/Documents/NoteWeave)의 목록 계약이야.
export type MemoKind = "md" | "sql" | "txt" | "json";
/** name은 메모 폴더 기준 상대 경로고(`업무/회의.md`), folder는 그 앞부분이야. 맨 위면 빈 글자야. */
export type MemoEntry = { name: string; folder: string; kind: MemoKind; modifiedAtMs: number; bytes: number; pinned: boolean };
export type MemoListing = { root: string; entries: MemoEntry[]; folders: string[]; truncated: boolean;
  /** 고정 기록을 못 읽었을 때만 있어. 이때 고정·고정 해제는 host가 거부해. */
  pinsError?: string;
  /** 읽지 못해서 목록에서 빠진 하위 폴더야. */
  skippedFolders?: string[] };
/** 메모를 옮긴 결과야. notice는 옮겼지만 따로 알릴 것이 있을 때만 있어. */
export type MemoMoved = MemoEntry & { notice?: string };
/** 파일마다 첫 일치 하나야. line은 1부터고 0이면 제목만 맞아. column·matchFrom·matchTo는 UTF-16 위치야. */
export type MemoHit = { name: string; titleMatched: boolean; line: number; column: number; excerpt: string; matchFrom: number; matchTo: number; count: number };
export type MemoSearchResult = { hits: MemoHit[]; complete: boolean; scannedFiles: number; skippedFiles: number };

export const memoFolder = (name: string) => name.slice(0, Math.max(0, name.lastIndexOf("/")));
export const memoFileName = (name: string) => name.slice(name.lastIndexOf("/") + 1);
