export const DOCUMENT_CHANGED_EVENT = "noteweave:document-changed";
export type DocumentChanged = {
  sequence: number; kind: "saved" | "renamed" | "released";
  documentId: string; revision?: string; savedBufferVersion?: number; notice: string | null;
};
// host의 성공 결과만 알린다. 본문을 싣지 않고 검색/관계 표시가 재조회 필요 상태로 바뀌게 한다.
// 이벤트가 도착했다고 dirty 버퍼/현재 savedVersion을 강제로 디스크 값으로 바꾸지 않는다.
