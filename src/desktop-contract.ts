// 파일 열기와 저장에서 화면과 Rust가 주고받는 형식이야.
export type DocumentEncoding = "utf-8" | "cp949";
export type DesktopMeta = { documentId: string; revision: string; bom: boolean; bytes: number; encoding?: DocumentEncoding };
export type DesktopReadTicket = {
  documentId: string; readId: string; name: string; path: string; bytes: number; bom: boolean;
};
export type DesktopReadChunk = { text: string; done: boolean; metadata?: DesktopMeta };
export type DesktopPendingOpen = { requestId: string; name: string; path: string };
export type DesktopPickedFiles = { pending: DesktopPendingOpen[]; rejected: { name: string; message: string }[] };
export type DesktopSaveRequest = {
  requestId: string; documentId: string; editSessionId: string; bufferVersion: number;
  expectedRevision: string; expectedUtf16Length: number;
};
export type DesktopSaved = { requestId: string; revision: string; savedBufferVersion: number; bytes: number; encoding?: DocumentEncoding };
export type DesktopSaveBegin = { requestId: string; nextSequence: number; completed?: DesktopSaved };
export type DesktopError = { kind: string; message: string };
export const DESKTOP_OPEN_EVENT = "noteweave:open-requested";
export const DESKTOP_CHUNK_UTF16 = 262144;
