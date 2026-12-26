import type { DesktopReadTicket } from "./desktop-contract.ts";
export type RecoveryRecord = {
  recoveryId: string; sourceName: string; sourcePath: string; sourceRevision: string;
  editSessionId: string; bufferVersion: number; bytes: number; updatedAtMs: number;
  sourceKind?: "untitled" | "external" | "recovery" | "appNote";
  documentKind?: "md" | "sql" | "txt" | "json";
  /** 열 수 없는 기록에만 붙어. 목록 표시와 삭제는 할 수 있어. */
  damaged?: true;
  /** 권한 오류처럼 지금만 못 읽는 기록에 붙어. 본문은 남아 있을 수 있고 damaged와 함께 오지 않아. */
  unreadable?: true;
};
export type RecoveryRequest = {
  requestId: string; documentId: string; editSessionId: string; bufferVersion: number;
  expectedUtf16Length: number; sourceRevision: string;
};
export type RecoveryStored = { requestId: string; storedBufferVersion: number; record: RecoveryRecord };
export type RecoveryOpen = { record: RecoveryRecord; ticket: DesktopReadTicket };
// recovery_begin({request}) -> {requestId,nextSequence,completed?:RecoveryStored}
// recovery_chunk({documentId,requestId,sequence,text}), recovery_commit({documentId,requestId}) -> RecoveryStored
// recovery_cancel({documentId,requestId}), recovery_ack({documentId,requestId,storedBufferVersion})
// recovery_settle({documentId,editSessionId,savedBufferVersion}) -> null (저장이 확정된 버전까지 그 편집 세션의 복구만 정리)
// recovery_list() -> RecoveryRecord[], recovery_open({recoveryId}) -> RecoveryOpen
// recovery_discard({recoveryId,expectedBufferVersion,editSessionId}) -> void (명시 확인 뒤 해당 복구만)
// 원본 자동 저장가 아닌 별도 app-data snapshot이다. raw 경로는 표시용이며 renderer FS 권한이 아니다.
