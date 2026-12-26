import type { DesktopReadTicket } from "./desktop-contract.ts";
export type DocumentPosition = { anchor: number; head: number; scrollTop: number; scrollLeft: number; readerTop: number; readerOn: boolean };
export type RecentDocument = {
  recentId: string; name: string; path: string; updatedAtMs: number;
  revision: string; position: DocumentPosition;
};
export type RecentOpen = { recent: RecentDocument; ticket: DesktopReadTicket };
export type RecentsCleared = { preservedPath: string | null };
// recents_list() -> RecentDocument[] (최신64개, 본문/Undo를 디스크 JSON에 복제하지 않는다.)
// recents_record({documentId,revision,position}) -> RecentDocument (host 등록 경로만 기록)
// recents_open({recentId}) -> RecentOpen (저장된 경로/파일 identity를 다시 검증)
// recents_forget({recentId}) -> void / recents_clear() -> RecentsCleared (원본/복구본은 삭제하지 않음)
// 위치는 EOF 검증 후 범위를 clamp해 복원한다. 원래 버퍼/Undo의 대체나 복구를 뜻하지 않는다.
