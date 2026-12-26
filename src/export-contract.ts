import type { DesktopReadTicket } from "./desktop-contract.ts";
// native 저장 대화상자에서 고른 새 파일만 허용한다. renderer는 경로를 권한으로 보내지 않는다.
export type ExportTicket = { requestId: string; targetName: string; targetPath: string };
export type ExportRequest = {
  requestId: string; documentId: string; editSessionId: string;
  bufferVersion: number; expectedUtf16Length: number;
};
export type ExportSaved = {
  requestId: string; savedBufferVersion: number; bytes: number;
  targetName: string; targetPath: string;
  ticket: DesktopReadTicket | null; openError: string | null; warning: string | null;
};
// desktop_export_pick({documentId}) -> ExportTicket|null. 기존 대상 덮어쓰기는 첫 구현에서 거부한다.
// desktop_export_begin({request:ExportRequest}) -> {requestId,nextSequence,completed?:ExportSaved}
// desktop_export_chunk({documentId,requestId,sequence,text}) -> void (기존 chunk 상한)
// desktop_export_commit({documentId,requestId}) -> ExportSaved
// desktop_export_cancel({documentId,requestId}) -> void
// desktop_export_ack({documentId,requestId,savedBufferVersion}) -> void
// 성공은 고정 snapshot을 새 파일에 쓴 결과다. 원본 세션의 dirty/savedVersion은 바꾸지 않는다.
