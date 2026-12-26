import type { DesktopMeta, DesktopReadTicket } from "./desktop-contract.ts";

// 문서 UX v1: 새 문서는 외부 저장 대상이 없고 native 내부 backing은 사용자 파일이 아니야.
export type DocumentKind = "md" | "sql" | "txt" | "json";
// 파일 이름으로 형식을 정하는 규칙은 여기 한 곳에만 둬. host의 files::kind_of와 같은 답이어야 해. `.json`처럼 확장자로만 된 이름은 확장자가 없는 파일이야. 모르는 이름은 텍스트로 다뤄.
export const documentKindOf = (name: string): DocumentKind =>
  /.\.(?:md|markdown)$/i.test(name) ? "md" : /.\.(?:sql|ddl|dml)$/i.test(name) ? "sql" : /.\.json$/i.test(name) ? "json" : "txt";
// 화면이 쓰는 세부 형식이야. 저장·복구 기록에는 위 네 분류만 적어서 예전 기록도 그대로 읽혀.
export type DocumentFormat = DocumentKind | "jsonl" | "csv" | "tsv" | "yaml" | "xml" | "toml" | "config" | "log";
const FORMATS: [RegExp, DocumentFormat][] = [
  [/.\.(?:jsonl|ndjson)$/i, "jsonl"], [/.\.csv$/i, "csv"], [/.\.tsv$/i, "tsv"], [/.\.ya?ml$/i, "yaml"], [/.\.xml$/i, "xml"],
  [/.\.toml$/i, "toml"], [/.\.(?:ini|conf|cfg|properties)$|^\.env(?:\.|$)|\.env$/i, "config"], [/.\.log$/i, "log"],
];
export const documentFormatOf = (name: string): DocumentFormat => {
  const kind = documentKindOf(name);
  return kind === "txt" ? FORMATS.find(([pattern]) => pattern.test(name))?.[1] ?? "txt" : kind;
};
export const FORMAT_LABELS: Record<DocumentFormat, string> = {
  md: "Markdown", sql: "SQL", json: "JSON", txt: "텍스트", jsonl: "JSON Lines", csv: "CSV", tsv: "TSV", yaml: "YAML", xml: "XML", toml: "TOML", config: "설정 파일", log: "로그",
};
/** 원문 말고 볼 수 있는 화면이야. */
export const documentViewOf = (format: DocumentFormat): "읽기" | "트리" | "표" | null =>
  format === "md" ? "읽기" : format === "json" || format === "jsonl" ? "트리" : format === "csv" || format === "tsv" ? "표" : null;
export type UntitledOpen = { untitledId: string; ticket: DesktopReadTicket };
export type DocumentTargetTicket = { requestId: string; targetName: string; targetPath: string };
export type DocumentTargetRequest = {
  requestId: string; documentId: string; editSessionId: string; bindingGeneration: number;
  bufferVersion: number; expectedUtf16Length: number;
};
export type DocumentTargetBinding = { ticket: DesktopReadTicket; metadata: DesktopMeta };
export type DocumentTargetSaved = {
  requestId: string; savedBufferVersion: number; bindingGeneration: number;
  bytes: number; targetName: string; targetPath: string;
  binding: DocumentTargetBinding | null; warning: string | null; adoptionError: string | null;
};
export type DocumentTargetBegin = { requestId: string; nextSequence: number; completed?: DocumentTargetSaved };
export type DocumentTargetAbandoned = { requestId: string; targetPath: string; preserved: true };
// desktop_new_document({kind:DocumentKind}) -> UntitledOpen
// desktop_target_pick({documentId,bindingGeneration}) -> DocumentTargetTicket|null
// desktop_target_begin({request:DocumentTargetRequest}) -> DocumentTargetBegin
// desktop_target_chunk({documentId,requestId,sequence,text}) -> void
// desktop_target_commit({documentId,requestId}) -> DocumentTargetSaved
// desktop_target_status({documentId,requestId}) -> DocumentTargetSaved|null
// desktop_target_cancel({documentId,requestId}) -> void
// desktop_target_ack({documentId,requestId,savedBufferVersion}) -> void
// desktop_target_abandon({documentId,requestId,savedBufferVersion}) -> DocumentTargetAbandoned
// 확정된 부분 성공을 명시 확인하고 예약만 끝내. 원본/발행 파일/실패 snapshot은 삭제하지 않아.
// 불확정·진행 중 요청은 abandon하지 않으며 status로 먼저 확인해. 호출 뒤 명시 Save As로 새 대상을 선택해.
// snapshotOf의 chunks는 BOM·줄별 EOL을 포함해. 본문을 별도 문자열로 재작성하지 않아.
// native는 대상 선택 때 source/다른 열린 대상/보호 경로를 검사·예약하고 기존 대상은 명시 교체 확인해.
// binding은 이미 EOF 검증·창 소유권 확정된 새 대상이야. ticket.readId는 소비된 읽기 ID이며 재읽지 않아.
// binding=null이면 파일 발행과 대상 채택의 부분 성공이야. source와 버퍼/복구를 보존하고 오류를 지속 표시해.
// 같은 requestId status/commit은 중복 쓰기 없이 같은 결론을 반환해. 불확정 실패를 새 요청으로 재시도하지 않아.
// UI는 같은 CM state/Undo/editSessionId를 유지하고 bindingGeneration을 +1 해. savedBufferVersion 이후 입력은 dirty야.
// native 내부 backing에 대한 일반 Save는 금지해. untitled의 Save는 항상 이 대상 선택 흐름을 사용해.

export type FileCommand = "new-document" | "open" | "save" | "save-as" | "save-copy";
export const FILE_COMMAND_EVENT = "noteweave:file-command";
// native 파일 메뉴와 renderer의 키/버튼은 같은 의도로 라우팅해. 활성 창 한 곳에만 이벤트를 보내.
// 메뉴 막대의 나머지 명령이야. 값은 창 안 단추의 data-action과 같고, 단추가 꺼져 있으면 실행하지 않아.
export const UI_COMMAND_EVENT = "noteweave:ui-command";
