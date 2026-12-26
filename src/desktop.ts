import { createDesktopConflict } from "./desktop-conflict.ts";
import { kindIcon, uiIcon } from "./ui-icons.ts";
import { eolField, mixedEolIn } from "./editor.ts";
import { createPanelRefresh } from "./panel-refresh.ts";
import { MATCH_COUNT_LIMIT } from "./search.ts";
import { createDesktopNotes } from "./desktop-notes.ts";
import type { ExitPrepare, ExitCancelled } from "./window-contract.ts";
// 창, 탭, 메뉴, 저장 흐름을 맡아. 본문은 CM state/snapshot 외의 UI 상태나 로그에 복제하지 않아.
import { invoke } from "@tauri-apps/api/core";
import { listen, type Event } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { fileKindOf, safeReaderHref, snapshotOf, createEditor } from "./editor.ts";
import { DOCUMENT_CHANGED_EVENT } from "./change-contract.ts";
import { documentFormatOf, documentKindOf, documentViewOf, FORMAT_LABELS, FILE_COMMAND_EVENT, UI_COMMAND_EVENT } from "./document-target-contract.ts";
import type { DocumentKind, UntitledOpen, FileCommand, DocumentTargetRequest, DocumentTargetSaved, DocumentTargetBegin, DocumentTargetTicket, DocumentTargetAbandoned } from "./document-target-contract.ts";
import type { EditorCheckpoint, NoteEditor } from "./editor.ts";
import { DESKTOP_CHUNK_UTF16, DESKTOP_OPEN_EVENT } from "./desktop-contract.ts";
import type { DesktopMeta, DesktopReadTicket, DesktopReadChunk, DesktopPendingOpen, DesktopPickedFiles, DesktopSaveRequest, DesktopSaved, DesktopSaveBegin } from "./desktop-contract.ts";
import type { DraftRecord, DraftOpen } from "./drafts-contract.ts";
import { memoFileName, memoFolder } from "./memo-folder-contract.ts";
import type { MemoEntry, MemoHit, MemoListing, MemoMoved, MemoSearchResult } from "./memo-folder-contract.ts";
import { findInLine, foldMemoText, locateMemoHit, searchMemoBuffer } from "./memo-search.ts";
import { createDesktopPicker, nameScore } from "./desktop-picker.ts";
import type { PickerRow } from "./desktop-picker.ts";
import { searchBuffers } from "./buffer-search.ts";
import type { BufferSearchHit } from "./unified-search-contract.ts";
import { addTableRow, alignTable, moveListItem, removeDuplicateLines, respaceJson, tidyWhitespace, toggleChecklist, toggleTasks } from "./text-edit.ts";
import type { TextEdit } from "./text-edit.ts";
import type { EditorState } from "@codemirror/state";
import { formatSqlEdit, loadSqlFormatter } from "./sql-format.ts";
import type { SqlFormatter } from "./sql-format.ts";
import { createDesktopMemos, folderLabel, memoTitle, relativeTime } from "./desktop-memos.ts";
import { createDesktopNotesImport } from "./desktop-notes-import.ts";
import { NOTES_IMPORT_EVENT } from "./notes-import-contract.ts";
import type { NotesImportProgress } from "./notes-import-contract.ts";
import { convertNoteHtml } from "./note-html.ts";
import type { RecoveryRecord, RecoveryRequest, RecoveryStored, RecoveryOpen } from "./recovery-contract.ts";
import type { ExportTicket, ExportRequest, ExportSaved } from "./export-contract.ts";
import type { RecentDocument, RecentOpen, DocumentPosition, RecentsCleared } from "./recents-contract.ts";
import type { OutlineSnapshot } from "./display-preferences.ts";
import { applyAppTheme } from "./themes.ts";
import { createDesktopPreferences } from "./desktop-preferences.ts";
import { checkInWorker } from "./problem-checker.ts";
import type { DesktopPreferencesUi } from "./desktop-preferences.ts";
import "./desktop.css";

type DocumentSession = { tempName: string | null; diskStamp: string | null; diskChanged: "changed" | "missing" | null; diskError: { text: string; until: number } | null; diskNoticeDirty: boolean; diskMissingDismissed: boolean; autoSaveSince: number | null; recoverySettledVersion: number | null; targetWarning: string | null; untitledInitialVersion: number | null; untitledId: string | null; bindingGeneration: number; targetPending: { request: DocumentTargetRequest; snapshot: ReturnType<NoteEditor["snapshot"]>; result?: DocumentTargetSaved } | null; editorWarning?: string; ticket: DesktopReadTicket; meta: DesktopMeta; editSessionId: string; savedVersion: number; singleLarge: boolean; recovery: RecoveryRecord | null; storedRecovery: RecoveryRecord | null; recoveryVersion: number | null; recoveryLastAt: number; recoveryEditSessionId: string; staleRecoverySessionIds: string[]; recoveryEpoch: number; recoveryCancelledVersion: number | null; recoveryError: string | null; recoveryWarning: string | null; recoveryFailedSnapshot: ReturnType<NoteEditor["snapshot"]> | null; recentKey: string | null; recentId?: string; positionWarning: string | null; copyNotice: string | null; copyError: string | null; copyFailedSnapshot: ReturnType<NoteEditor["snapshot"]> | null; draft: DraftRecord | null; checkpoint: EditorCheckpoint; error: string | null; cleanupWarning: string | null; failedSnapshot: ReturnType<NoteEditor["snapshot"]> | null };
const SEARCH_PREFILL_MAX = 500;
// 외부 변경 자동 다시 읽기는 작은 문서만 해. 큰 문서는 알림 뒤 사용자가 고르게 해.
const AUTO_RELOAD_MAX_BYTES = 8 * 1024 * 1024;
// 쉬지 않고 입력해도 기록하지 않은 첫 변경에서 이 시간이 지나면 복구 기록·메모 자동 저장을 해.
const AUTO_SAVE_LIMIT_MS = 30_000;
const draftName = (draft: DraftRecord) => draft.title.trim() ? draft.title : "제목 없는 메모";
// 저장 전 문서는 파일 이름이 없어. 사용자가 탭에서 정한 임시 이름을 쓰고, 첫 저장 때 파일 이름 제안으로 넘겨.
const sessionName = (session: DocumentSession) => session.untitledId ? session.tempName ?? "제목 없는 문서" : session.recovery ? `${session.recovery.sourceName} · 복구` : session.draft ? draftName(session.draft) : session.ticket.name;
// revision은 dev:ino:내용 해시야. 다른 프로그램이 같은 내용으로 파일을 새로 만들어 바꿔 넣은 것은 바뀐 것이 아니야.
const sameContent = (a: string, b: string) => a.slice(a.lastIndexOf(":") + 1) === b.slice(b.lastIndexOf(":") + 1);
const sameRecoverySnapshot = (session: DocumentSession, record: RecoveryRecord) => {
  const represented = session.storedRecovery ?? session.recovery;
  return !!session.recovery && represented?.recoveryId === record.recoveryId
    && represented.bufferVersion === record.bufferVersion && represented.editSessionId === record.editSessionId;
};
type Decision = "save" | "discard" | "cancel";

export async function startDesktop(parent: HTMLElement = document.getElementById("app") ?? document.body): Promise<() => void> {
  const root = document.createElement("main");
  root.className = "nw-desktop";
  root.innerHTML = `<header class="desktop-toolbar" aria-label="파일 작업" data-tauri-drag-region="deep">
    <div class="desktop-brand-group"><button class="nw-icon-button" type="button" data-action="navigation" aria-label="메모 목록" title="메모 목록" aria-expanded="true" aria-controls="desktop-navigation">${uiIcon("sidebar")}</button></div>
    <div class="desktop-tabbar"><nav class="desktop-tabs" aria-label="열린 문서 탭"></nav>
      <div class="toolbar-actions" role="group" aria-label="파일 명령"><button class="nw-icon-button" type="button" data-action="new-document" aria-label="새 문서" title="새 문서 (⌘N)">${uiIcon("plus")}</button><button class="nw-icon-button" type="button" data-action="open" aria-label="파일 열기" title="파일 열기 (⌘O)">${uiIcon("folder")}</button></div></div>
    <div class="desktop-toolbar-context">
    <div class="desktop-view-switch" role="group" aria-label="문서 보기"><button type="button" data-action="source" aria-label="원문" title="원문" aria-pressed="true" disabled>원문</button><button type="button" data-action="reader-view" aria-label="읽기 화면" title="읽기 화면" aria-pressed="false" disabled>읽기</button></div>
    <input type="checkbox" data-action="reader" aria-label="읽기 화면 상태" hidden disabled>
    <button class="nw-icon-button" type="button" data-action="context" aria-label="목차" title="목차" aria-expanded="false">${uiIcon("outline")}</button>
    <button class="nw-icon-button" type="button" data-action="find" aria-label="파일에서 찾기" title="파일에서 찾기 (⌘F)">${uiIcon("search")}</button>
    <details class="desktop-more" data-edit-menu data-tauri-drag-region="false"><summary class="nw-icon-button" aria-label="편집 메뉴" title="편집 메뉴">${uiIcon("edit")}</summary><div class="desktop-more-menu">
      <div class="desktop-menu-group" role="group" aria-labelledby="edit-group-text"><span id="edit-group-text">글</span><button type="button" data-edit="tidy"><span>공백 정리</span></button><button type="button" data-edit="dedupe" data-edit-except="json"><span>선택한 줄에서 중복 빼기</span></button></div>
      <div class="desktop-menu-group" role="group" aria-label="편집 도우미"><button type="button" data-action="next-problem" aria-keyshortcuts="F8"><span>다음 오류로</span><kbd aria-hidden="true">F8</kbd></button><button type="button" data-action="editor-aids"><span>편집 도우미 켜고 끄기…</span></button></div>
      <div class="desktop-menu-group" role="group" aria-labelledby="edit-group-sql" data-edit-kind="sql"><span id="edit-group-sql">SQL</span><button type="button" data-edit="sql" aria-keyshortcuts="Alt+Shift+F"><span>SQL 정리</span><kbd aria-hidden="true">⌥⇧F</kbd></button></div>
      <div class="desktop-menu-group" role="group" aria-labelledby="edit-group-json" data-edit-kind="json"><span id="edit-group-json">JSON</span><button type="button" data-edit="json" aria-keyshortcuts="Alt+Shift+F"><span>JSON 정리</span><kbd aria-hidden="true">⌥⇧F</kbd></button><button type="button" data-edit="json-line"><span>한 줄로 만들기</span></button></div>
      <div class="desktop-menu-group" role="group" aria-labelledby="edit-group-table" data-edit-kind="markdown"><span id="edit-group-table">표</span><button type="button" data-edit="table-align" aria-keyshortcuts="Alt+Shift+F"><span>표 세로줄 맞추기</span><kbd aria-hidden="true">⌥⇧F</kbd></button><button type="button" data-edit="table-row"><span>아래에 행 넣기</span></button></div>
      <div class="desktop-menu-group" role="group" aria-labelledby="edit-group-list" data-edit-kind="markdown"><span id="edit-group-list">목록</span><button type="button" data-edit="checklist" aria-keyshortcuts="Shift+Meta+9"><span>체크리스트 만들기/풀기</span><kbd aria-hidden="true">⇧⌘9</kbd></button><button type="button" data-edit="toggle-task" aria-keyshortcuts="Shift+Meta+Enter"><span>완료 켜기/끄기</span><kbd aria-hidden="true">⇧⌘↩</kbd></button><button type="button" data-edit="list-up" aria-keyshortcuts="Alt+Meta+ArrowUp"><span>하위 줄까지 위로 옮기기</span><kbd aria-hidden="true">⌥⌘↑</kbd></button><button type="button" data-edit="list-down" aria-keyshortcuts="Alt+Meta+ArrowDown"><span>하위 줄까지 아래로 옮기기</span><kbd aria-hidden="true">⌥⌘↓</kbd></button></div>
    </div></details>
    <button class="nw-icon-button" type="button" data-action="preferences" aria-label="표시 설정" title="표시 설정 (⌘,)">${uiIcon("settings")}</button>
    <details class="desktop-more" data-file-menu data-tauri-drag-region="false"><summary class="nw-icon-button" aria-label="파일 메뉴" title="파일 메뉴">${uiIcon("more")}</summary><div class="desktop-more-menu">
      <div class="desktop-menu-group" role="group" aria-labelledby="file-group-new"><span id="file-group-new">새 문서</span><div class="desktop-kind-grid"><button type="button" data-new-kind="md">${kindIcon("md")}<span>Markdown</span></button><button type="button" data-new-kind="sql">${kindIcon("sql")}<span>SQL</span></button><button type="button" data-new-kind="json">${kindIcon("json")}<span>JSON</span></button><button type="button" data-new-kind="txt">${kindIcon("txt")}<span>텍스트</span></button></div></div>
      <div class="desktop-menu-group" role="group" aria-labelledby="file-group-document"><span id="file-group-document">열기 · 저장</span><button type="button" data-action="quick-open" aria-keyshortcuts="Meta+P" disabled><span>이름으로 열기…</span><kbd aria-hidden="true">⌘P</kbd></button><button type="button" data-action="reopen-tab" aria-keyshortcuts="Meta+Shift+T" disabled><span>닫은 탭 다시 열기</span><kbd aria-hidden="true">⇧⌘T</kbd></button><button type="button" data-action="new-window" disabled><span>새 창</span></button><button type="button" data-action="save-as" aria-keyshortcuts="Meta+Shift+S" disabled><span>다른 이름으로 저장…</span><kbd aria-hidden="true">⇧⌘S</kbd></button><button type="button" data-action="export" disabled><span>사본 저장…</span></button><button type="button" data-action="cancel-export" disabled><span>사본 저장 취소</span></button></div>
      <div class="desktop-menu-group" role="group" aria-labelledby="file-group-memos"><span id="file-group-memos">메모 폴더</span><button type="button" data-action="new-folder" disabled><span>새 폴더…</span></button><button type="button" data-action="import-apple-notes" disabled><span>Apple 메모 가져오기…</span></button></div>
      <div class="desktop-menu-group" role="group" aria-labelledby="file-group-disk"><span id="file-group-disk">이 파일</span><button type="button" data-action="compare" disabled><span>디스크와 비교</span></button><button type="button" data-action="reload-file" disabled><span>디스크에서 다시 읽기</span></button><button type="button" data-action="copy-path" aria-keyshortcuts="Alt+Meta+C" disabled><span>파일 경로 복사</span><kbd aria-hidden="true">⌥⌘C</kbd></button><button type="button" data-action="rename-tab" disabled><span>탭 임시 이름 정하기…</span></button></div>
    </div></details>
    <button type="button" data-action="save" aria-label="저장" title="저장 (⌘S)" disabled><span data-label="save-action">저장</span></button>
    </div>
  </header>
  <div class="desktop-layout"><aside class="desktop-navigation" aria-label="메모 목록">
  <nav class="desktop-nav-tabs" aria-label="탐색 화면"><button type="button" data-nav="library" aria-label="메모" title="메모" aria-pressed="true">메모</button><button type="button" data-nav="recent" aria-label="최근 문서" title="최근 문서" aria-pressed="false">최근</button><button type="button" data-nav="recovery" aria-label="복구 기록" title="복구 기록" aria-pressed="false">복구</button></nav>
  <section class="desktop-nav-pane" data-nav-pane="library"><section class="desktop-section"><div class="desktop-section-heading" data-memo-place><h2>메모 폴더</h2><button type="button" data-action="list-new-folder" disabled>새 폴더</button><button class="nw-icon-button" type="button" data-action="refresh-memos" aria-label="메모 목록 새로고침" title="메모 목록 새로고침">${uiIcon("refresh")}</button></div><p data-memo-where></p><p data-memo-notice role="status"></p><div data-memos></div></section><section class="desktop-section" data-legacy-drafts hidden><div class="desktop-section-heading"><h2>이전 앱 메모</h2><button class="nw-icon-button" type="button" data-action="refresh-drafts" aria-label="이전 앱 메모 새로고침" title="이전 앱 메모 새로고침" disabled>${uiIcon("refresh")}</button></div><p data-draft-notice role="status"></p><div data-drafts></div></section></section>
  <section class="desktop-nav-pane" data-nav-pane="recent" hidden><div class="desktop-section-heading"><h2>어느 폴더에서든 최근에 연 파일</h2><button class="nw-icon-button" type="button" data-action="refresh-recents" aria-label="최근 새로고침" title="최근 새로고침">${uiIcon("refresh")}</button></div><p data-recent-notice role="status"></p><div data-recents></div><button type="button" data-action="clear-recents">최근 기록 지우기</button></section>
  <section class="desktop-nav-pane" data-nav-pane="recovery" hidden><div class="desktop-section-heading"><h2>저장하지 않은 편집의 사본</h2><button class="nw-icon-button" type="button" data-action="refresh-recovery" aria-label="복구 목록 새로고침" title="복구 목록 새로고침">${uiIcon("refresh")}</button></div><p data-recovery-notice role="status"></p><div data-recovery-list></div></section>
  </aside><div class="desktop-main"><section class="desktop-center"><section class="desktop-document" aria-label="문서 알림"><div class="desktop-editor-warning" hidden><p data-editor-warning role="status"></p><button class="nw-icon-button" type="button" data-action="dismiss-editor-warning" aria-label="편집 경고 닫기" title="편집 경고 닫기">${uiIcon("close")}</button></div><p data-label="save-error" role="alert"></p><p data-label="save-warning" role="status"></p><button type="button" data-action="save-elsewhere" hidden>다른 위치에 저장…</button><p data-label="copy-notice" role="status"></p><p data-label="copy-error" role="alert"></p><p data-label="position-warning" role="status"></p><div class="desktop-disk-notice" data-disk-notice hidden>${uiIcon("warning")}<p data-disk-notice-text role="status"></p><button type="button" data-action="reload-disk">디스크 내용으로 다시 읽기</button><button type="button" data-action="dismiss-disk">닫기</button></div><section data-recovery-state hidden><p data-recovery-error role="alert"></p><p data-recovery-warning role="status"></p></section></section>
  <form class="desktop-search" role="search" hidden><div class="desktop-search-row"><label for="desktop-query">찾기</label><input id="desktop-query" type="search" autocomplete="off" spellcheck="false" disabled><span class="desktop-search-count" data-search-count role="status" aria-atomic="true" aria-live="polite"></span><button class="nw-icon-button" type="button" data-action="previous-search" aria-label="이전 (⇧⌘G)" title="이전 (⇧⌘G)" disabled>${uiIcon("up")}</button><button class="nw-icon-button" type="submit" aria-label="다음 (⌘G)" title="다음 (⌘G)" disabled>${uiIcon("down")}</button><button type="button" data-action="cancel-search" hidden disabled>검색 취소</button><button type="button" data-action="toggle-replace" aria-expanded="false" aria-controls="desktop-replace-row" title="바꾸기 (⌘R)">바꾸기</button><button type="button" data-action="search-tabs" title="열린 탭 모두에서 찾기 (⇧⌘F)">열린 탭에서</button><button class="nw-icon-button" type="button" data-action="close-find" aria-label="찾기 닫기" title="찾기 닫기 (Esc)">${uiIcon("close")}</button></div><div class="desktop-search-row" id="desktop-replace-row" hidden><label for="desktop-replace">바꿀 내용</label><input id="desktop-replace" type="text" autocomplete="off" spellcheck="false"><button type="button" data-action="replace-one" title="현재 일치를 바꾸고 다음으로 (Enter)">바꾸기</button><button type="button" data-action="replace-all" title="문서 안의 모든 일치를 한 번에 바꿔요. 실행 취소 한 번으로 되돌려요">모두 바꾸기</button></div></form>
  <div class="desktop-workspace"><aside class="desktop-outline" aria-label="목차" hidden>
    <div class="outline-heading"><nav class="desktop-context-tabs" aria-label="문서 정보 화면"><button type="button" data-context="outline" aria-pressed="true">목차</button></nav><button class="nw-icon-button" type="button" data-action="outline-refresh" aria-label="목차 새로고침" title="목차 새로고침">${uiIcon("refresh")}</button><button class="nw-icon-button" type="button" data-action="outline-close" aria-label="목차 닫기" title="목차 닫기">${uiIcon("close")}</button></div>
    <section data-context-pane="outline"><p data-outline-notice role="status"></p><ol data-outline-entries></ol></section></aside>
    <section class="desktop-empty" aria-labelledby="desktop-empty-title"><h1 id="desktop-empty-title">열린 문서 없음</h1><div class="desktop-empty-actions">
      <button type="button" data-action="empty-new" aria-keyshortcuts="Meta+N" title="새 문서 (⌘N)">새 문서 <kbd aria-hidden="true">⌘N</kbd></button>
      <button type="button" data-action="empty-open" aria-keyshortcuts="Meta+O" title="파일 열기 (⌘O)">파일 열기… <kbd aria-hidden="true">⌘O</kbd></button>
    </div><div class="desktop-empty-kinds" role="group" aria-label="형식을 골라 새 문서"><button type="button" data-new-kind="md">${kindIcon("md")}<span>Markdown</span></button><button type="button" data-new-kind="sql">${kindIcon("sql")}<span>SQL</span></button><button type="button" data-new-kind="json">${kindIcon("json")}<span>JSON</span></button><button type="button" data-new-kind="txt">${kindIcon("txt")}<span>텍스트</span></button></div><section class="desktop-empty-recents" aria-labelledby="empty-recents-title" hidden><h2 id="empty-recents-title">최근 문서</h2><ul data-empty-recents></ul></section></section><section class="desktop-editor" aria-label="문서 편집기" aria-busy="false"></section></div>
  </section>
  <footer class="desktop-statusbar" aria-label="문서 상태"><button type="button" class="desktop-status-name" data-action="status-document" hidden disabled><span data-document-name></span><span data-path-copied aria-hidden="true" hidden>경로 복사됨</span></button><span class="desktop-feedback-chip" data-disk-reloaded aria-hidden="true" hidden>외부 변경 반영됨</span><span data-document-format></span><span class="desktop-character-count" data-character-count></span><span class="desktop-selection-info" data-selection-info aria-live="polite"></span><span class="desktop-column-info" data-column-info></span><button type="button" class="desktop-problem-info" data-action="status-problem" title="다음 오류로 (F8)" hidden></button><div class="desktop-status-actions"><strong data-label="save-status" data-save-state="empty" role="status" aria-live="polite">열린 문서 없음</strong><button class="nw-icon-button" type="button" data-action="activity" aria-label="최근 작업 안내" title="최근 작업 안내">${uiIcon("history")}</button><span class="desktop-activity" role="status" aria-live="polite" data-label="message"></span><details class="desktop-document-info"><summary aria-label="문서 정보" title="문서 정보">${uiIcon("info")}</summary><div class="desktop-document-details"><h3>문서 정보</h3><p data-document-bytes></p><h4>저장 위치</h4><p data-label="path"></p><button type="button" data-action="copy-path-info" disabled>경로 복사</button><p data-label="state"></p><div data-draft-actions hidden><span data-draft-category></span><button type="button" data-action="edit-draft">메모 제목·분류 변경</button><p>앱에 저장되는 메모 · 입력을 멈추면 자동 저장</p></div><section data-recovery-tools hidden><details class="desktop-recovery-details"><summary>외부 파일의 별도 복구 사본</summary><p data-recovery-status role="status"></p><button type="button" data-action="store-recovery">복구 사본 만들기</button><button type="button" data-action="cancel-recovery" disabled>복구 사본 기록 취소</button></details></section></div></details></div></footer>
  </div></div>
  <section data-exit-wait hidden role="status"><span data-exit-message></span><button type="button" data-action="cancel-exit">종료 준비 취소</button></section>
  <dialog aria-labelledby="desktop-confirm-title" aria-describedby="desktop-confirm-message"><form method="dialog">
    <h2 id="desktop-confirm-title">미저장 변경 사항</h2><p id="desktop-confirm-message"></p>
    <div class="desktop-dialog-actions"><button value="save">저장</button><button value="discard">저장 안 함</button><button value="cancel" autofocus>취소</button></div>
  </form></dialog>
  <dialog data-reload-dialog aria-labelledby="reload-dialog-title"><form method="dialog"><h2 id="reload-dialog-title">디스크 내용으로 다시 읽을까요?</h2><p>다른 프로그램이 바꾼 내용으로 바꿔요. 이 탭에서 저장하지 않은 편집은 사라져요. 남기려면 취소한 뒤 파일 메뉴의 ‘사본 저장…’으로 남기거나 ‘디스크와 비교’로 확인해 주세요.</p><div class="desktop-dialog-actions"><button value="cancel" autofocus>취소</button><button value="reload">내 변경 버리고 다시 읽기</button></div></form></dialog>
  <dialog data-draft-dialog aria-labelledby="draft-dialog-title"><form method="dialog">
    <h2 id="draft-dialog-title">메모 제목·분류</h2><label>제목 <input name="draft-title" maxlength="200"></label>
    <label>분류 <select name="draft-category"><option value="scratch">임시</option><option value="archive">보관</option></select></label>
    <p>제목과 분류만 바꿔요. 파일 이름이나 외부 위치는 이동하지 않아요.</p>
    <div class="desktop-dialog-actions"><button type="button" data-action="cancel-draft">취소</button><button value="apply">변경 적용</button></div>
  </form></dialog>
  <dialog data-clear-recents-dialog aria-labelledby="clear-recents-title"><form method="dialog">
    <h2 id="clear-recents-title">최근 기록을 지울까요?</h2><p>최근 파일·위치 기록만 지워요. 원본·메모·복구본은 삭제하지 않아요. 읽을 수 없는 기록도 비울 수 있어요.</p>
    <div class="desktop-dialog-actions"><button value="cancel" autofocus>취소</button><button value="clear">최근 기록 지우기</button></div>
  </form></dialog>
  <dialog data-trash-memo-dialog aria-labelledby="trash-memo-title" aria-describedby="trash-memo-name trash-memo-help"><form method="dialog"><h2 id="trash-memo-title">휴지통으로 이동할까요?</h2><p id="trash-memo-name" data-trash-memo-description></p><p id="trash-memo-help">Finder의 휴지통에서 복원할 수 있어요.</p><div class="desktop-dialog-actions"><button value="cancel" autofocus>취소</button><button value="trash">휴지통으로 이동</button></div></form></dialog>
  <dialog data-folder-dialog aria-labelledby="folder-dialog-title"><form><h2 id="folder-dialog-title">새 폴더</h2><label>이름 <input name="folder-name" maxlength="120" autocomplete="off" spellcheck="false" required></label><label data-folder-parent hidden>위치 <select name="folder-parent"></select></label><p data-folder-error role="alert"></p><div class="desktop-dialog-actions"><button type="button" data-action="cancel-folder">취소</button><button value="apply">만들기</button></div></form></dialog>
  <dialog data-discard-recovery-dialog aria-labelledby="discard-recovery-title"><form method="dialog"><h2 id="discard-recovery-title">이 복구 기록을 삭제할까요?</h2><p data-discard-recovery-description></p><p>선택한 복구 기록만 삭제해요. 원본·다른 세션의 복구·열린 버퍼는 유지해요.</p><div class="desktop-dialog-actions"><button value="cancel" autofocus>취소</button><button value="discard">이 복구 삭제</button></div></form></dialog>`;
  applyAppTheme(root, "noteweave");
  parent.replaceChildren(root);
  // close/OS listener 적재 전 파일 작업을 시작하지 않아.
  root.querySelector<HTMLButtonElement>('[data-action="open"]')!.disabled = true;
  const el = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  const navigation = el<HTMLElement>(".desktop-navigation");
  navigation.id = "desktop-navigation";
  const host = el<HTMLElement>(".desktop-editor");
  host.inert = true;
  const openButton = el<HTMLButtonElement>('[data-action="open"]');
  const saveButton = el<HTMLButtonElement>('[data-action="save"]');
  const readerButton = el<HTMLInputElement>('[data-action="reader"]');
  const query = el<HTMLInputElement>("#desktop-query");
  const searchButton = el<HTMLButtonElement>('.desktop-search button[type="submit"]');
  const previousSearchButton = el<HTMLButtonElement>('[data-action="previous-search"]');
  const cancelSearchButton = el<HTMLButtonElement>('[data-action="cancel-search"]');
  const statusDocument = el<HTMLButtonElement>('[data-action="status-document"]');
  const statusDocumentName = el<HTMLElement>("[data-document-name]");
  const pathCopied = el<HTMLElement>("[data-path-copied]");
  const diskReloaded = el<HTMLElement>("[data-disk-reloaded]");
  const replaceRow = el<HTMLElement>("#desktop-replace-row"), replaceInput = el<HTMLInputElement>("#desktop-replace"), searchCount = el<HTMLElement>("[data-search-count]");
  const reloadDialog = el<HTMLDialogElement>("dialog[data-reload-dialog]");
  const dialog = el<HTMLDialogElement>("dialog");
  const settingsButton = el<HTMLButtonElement>('[data-action="preferences"]');
  const outlinePanel = el<HTMLElement>(".desktop-outline"), outlineNotice = el<HTMLElement>("[data-outline-notice]");
  let preferencesUi: DesktopPreferencesUi | null = null;
  let outline: OutlineSnapshot | null = null;
  let linksDocumentId: string | null = null, linksVersion = -1, linksMetadata = "";
  const appWindow = getCurrentWindow();
  const unlisten: (() => void)[] = [];
  let current: DocumentSession | null = null;
  const sessions: DocumentSession[] = [];
  const comparison = createDesktopConflict({ parent: root,
    retry: documentId => invoke<DesktopReadTicket>("desktop_retry_read", { documentId }),
    read: ticket => invoke<DesktopReadChunk>("desktop_read_chunk", { documentId: ticket.documentId, readId: ticket.readId }),
    cancelRead: ticket => invoke("desktop_cancel_read", { documentId: ticket.documentId, readId: ticket.readId }),
  });
  const MAX_OPEN_DOCUMENTS = 12, MAX_OPEN_BYTES = 64 * 1024 * 1024;
  let contextVisible = false;
  let contextPane = "outline", composing = false, focusInvalidationPending = false;
  let outlineRefresh: ReturnType<typeof createPanelRefresh> | null = null;
  let fileSearchVisible = false, replaceVisible = false, renaming = false;
  // 상단 탭 끌어 옮기기. moved 전에는 일반 클릭으로 남겨 둬.
  let tabDrag: { session: DocumentSession; item: HTMLElement; list: HTMLElement; pointerId: number; startX: number; grab: number; moved: boolean; order: DocumentSession[] } | null = null;
  let suppressTabClick = false;
  let operation = false, loading = false, disposed = false, closing = false, initialized = false;
  // 자동 저장은 사용자가 시킨 일이 아니라서 화면을 막지 않아. 그동안 들어온 동작은 마지막 하나만 기다렸다가 이어서 해.
  let autoSaving = false, waiting: { action: () => Promise<void>; done: () => void } | null = null;
  const held = () => operation && !autoSaving;
  // 닫기 응답을 기다리는 탭이야. 있는 동안 본문 입력을 막아.
  let releasing: DocumentSession | null = null;
  type ExitRound = ExitPrepare;
  let pendingExit: ExitRound | null = null, activeExit: ExitRound | null = null;
  let preparingExit = false;
  const retiredExitRounds = new Set<string>();
  let savingSession: DocumentSession | null = null;
  let drafts: DraftRecord[] = [];
  let memosReady = false;
  let draftsMetadataEpoch = 0;
  const draftTimers = new Map<DocumentSession, { timer: ReturnType<typeof setTimeout>; version: number }>();
  const draftDialog = el<HTMLDialogElement>('[data-draft-dialog]');
  const recoveryDiscardDialog = el<HTMLDialogElement>('[data-discard-recovery-dialog]');
  let discardRecovery: RecoveryRecord | null = null;
  const recentClearDialog = el<HTMLDialogElement>('[data-clear-recents-dialog]');
  const trashDialog = el<HTMLDialogElement>("[data-trash-memo-dialog]");
  let draftEditSession: DocumentSession | null = null;
  let restoreDraftFilterSelection: (() => void) | null = null;
  let exportJob: { requestId: string; session: DocumentSession; cancelled: boolean; committing: boolean } | null = null;
  let recentEpoch = 0, recentListEpoch = 0;
  let recentRecords: RecentDocument[] = [];
  // 이 창에서 닫은 저장된 문서의 순서야. 본문은 보관하지 않고 최근 기록으로 다시 열어.
  const closedTabs: { recentId: string; name: string; path: string }[] = [];
  // 사용자가 최근 기록을 지웠거나 이미 열려 있으면 다시 열 대상이 아니야.
  const reopenable = (closed: (typeof closedTabs)[number]) => recentRecords.some(record => record.recentId === closed.recentId) && !sessions.some(session => session.ticket.path === closed.path);
  let recentPaused = false;
  let recoveryRecords: RecoveryRecord[] = [], recoveryListEpoch = 0;
  const recoveryTimers = new Map<DocumentSession, { timer: ReturnType<typeof setTimeout>; version: number }>();
  let recoveryJob: { session: DocumentSession; requestId: string; version: number; cancelled: boolean; userCancelled: boolean; committing: boolean; done: Promise<boolean> } | null = null;
  const recentTimers = new Map<DocumentSession, { timer: ReturnType<typeof setTimeout>; key: string }>();
  const recentWrites = new Map<DocumentSession, Promise<void>>();
  const recentPending = new Map<DocumentSession, { position: DocumentPosition; key: string; revision: string }>();
  let pendingWake = false, draining = false;
  let searchController: AbortController | null = null;
  // 실패한 저장 snapshot 하나는 명시 discard/성공 저장/성공한 문서 교체 전까지 유지해.
  let failedSnapshot: ReturnType<NoteEditor["snapshot"]> | null = null;
  // 문서 저장 오류는 검색/설정 등 일반 안내가 바뀌어도 남겨.
  let saveError: string | null = null;
  let messageTimer: ReturnType<typeof setTimeout> | undefined;
  const showActivity = () => {
    root.dataset.activity = "visible";
    clearTimeout(messageTimer);
    messageTimer = setTimeout(() => { if (!disposed) root.dataset.activity = "quiet"; }, 5000);
  };
  const message = (text: string) => { el<HTMLElement>('[data-label="message"]').textContent = text; showActivity(); };
  // 화면만 봐도 아는 일은 띄우지 않고 '최근 작업 안내'에만 남겨. 앞서 뜬 안내는 닫아.
  const note = (text: string) => { el<HTMLElement>('[data-label="message"]').textContent = text; clearTimeout(messageTimer); root.dataset.activity = "quiet"; };
  let statusFeedbackTimer: ReturnType<typeof setTimeout> | undefined;
  let statusFeedback: { session: DocumentSession; ticket: DesktopReadTicket; kind: "path" | "reload" } | null = null;
  const renderStatusFeedback = () => {
    const kind = statusFeedback?.session === current && statusFeedback.ticket === current?.ticket ? statusFeedback.kind : null;
    pathCopied.hidden = kind !== "path";
    statusDocumentName.hidden = !pathCopied.hidden;
    diskReloaded.hidden = kind !== "reload";
  };
  const showStatusFeedback = (session: DocumentSession, kind: "path" | "reload") => {
    if (disposed || current !== session) return;
    clearTimeout(statusFeedbackTimer);
    statusFeedback = { session, ticket: session.ticket, kind };
    renderStatusFeedback();
    statusFeedbackTimer = setTimeout(() => { statusFeedback = null; renderStatusFeedback(); }, 3000);
  };
  const errorText = (error: unknown) => {
    if (typeof error === "string") return error;
    if (error instanceof Error) return error.message;
    if (error && typeof error === "object" && "message" in error && typeof error.message === "string") return error.message;
    return "파일 작업에 실패했어요. 현재 본문을 유지했어요";
  };
  const sessionDirty = (session: DocumentSession) => {
    const version = session === current ? editor.version : session.checkpoint.version;
    return version !== session.untitledInitialVersion && version !== session.savedVersion;
  };
  const isDirty = () => current !== null && sessionDirty(current);
  // 글자 수는 입력을 잠깐 멈췄을 때 세. 짧은 글은 바로 세서 숫자가 밀리지 않아.
  let characterTimer: ReturnType<typeof setTimeout> | undefined, characterKey = "";
  const refreshCharacterCount = () => {
    const key = current && !readerButton.checked ? `${current.ticket.documentId}:${editor.version}` : "";
    if (key === characterKey) return;
    characterKey = key; clearTimeout(characterTimer);
    const label = el<HTMLElement>("[data-character-count]");
    const render = () => {
      const count = key ? editor.characterCount() : null;
      label.textContent = count ? `${count.chars.toLocaleString()}자 · 공백 제외 ${count.nonSpace.toLocaleString()}자` : "";
      label.title = count ? "줄바꿈은 세지 않아요" : "";
    };
    if (!key || editor.length < 20_000) render(); else characterTimer = setTimeout(() => { if (!disposed) render(); }, 250);
  };
  const renderEditorWarning = () => {
    const text = current?.editorWarning ?? "";
    el<HTMLElement>(".desktop-editor-warning").hidden = !text;
    el<HTMLElement>("[data-editor-warning]").textContent = text;
  };
  const update = () => {
    if (disposed || loading) return;
    refreshCharacterCount();
    renderEditorWarning();
    comparison.checkCurrent();
    const documentId = current?.ticket.documentId ?? null, bufferVersion = current ? editor.version : -1;
    const metadataKey = `${draftsMetadataEpoch}:${current?.draft?.draftId ?? ""}:${current?.draft?.revision ?? ""}`;
    if (documentId !== linksDocumentId || bufferVersion !== linksVersion || metadataKey !== linksMetadata) {
      linksMetadata = metadataKey; linksDocumentId = documentId; linksVersion = bufferVersion; outlineRefresh?.request();
    }
    el<HTMLButtonElement>('[data-action="compare"]').disabled = !current || !!current.untitledId || !!current.draft || !!current.recovery || held() || closing || !initialized || !!pendingExit || !!activeExit || !!preferencesUi?.isOpen;
    const dirty = isDirty(), saving = !!current && (savingSession === current || !!current.recovery && recoveryJob?.session === current), draft = current?.draft, recovery = current?.recovery;
    const activeSaveError = saveError ?? (recovery ? current!.recoveryError : null);
    const draftActions = el<HTMLElement>("[data-draft-actions]"); draftActions.hidden = !draft;
    el<HTMLElement>("[data-draft-category]").textContent = draft ? `${draftName(draft)} · ${draft.category === "scratch" ? "임시" : "보관"}` : "";
    for (const button of root.querySelectorAll<HTMLButtonElement>("[data-action=refresh-drafts], [data-action=edit-draft]")) button.disabled = !initialized || held() || closing || !!pendingExit || !!activeExit || !!preferencesUi?.isOpen || !!preferencesUi?.busy;
    if (memosReady) { memosUi.setDisabled(!initialized || held() || closing || !!pendingExit || !!activeExit || !!preferencesUi?.isOpen || !!preferencesUi?.busy); syncActiveMemo(); }
    el<HTMLElement>("[data-drafts]").inert = !initialized || held() || closing || !!pendingExit || !!activeExit || !!preferencesUi?.isOpen || !!preferencesUi?.busy;
    const saveState = !current ? "empty" : saving ? "saving" : activeSaveError !== null ? "failed" : dirty ? "dirty" : current?.untitledId ? "untitled" : "saved";
    const badge = el<HTMLElement>('[data-label="save-status"]');
    badge.dataset.saveState = saveState; saveButton.dataset.saveState = saveState;
    const saveStatus = !current ? "열린 문서 없음" : saving ? "저장 중" : activeSaveError !== null ? `저장 실패${dirty ? " · 저장 필요" : ""}` : dirty ? "저장 필요" : "저장됨";
    const displayedStatus = current?.untitledId && !saving && activeSaveError === null ? "아직 저장하지 않음" : draft ? ({ "저장됨": "메모 저장됨" }[saveStatus] ?? saveStatus) : recovery ? saveStatus.replace("저장", "복구 사본 기록") : saveStatus;
    if (badge.textContent !== displayedStatus) badge.textContent = displayedStatus;
    el<HTMLElement>('[data-label="save-action"]').textContent = saving ? "저장 중" : activeSaveError ? "다시 저장" : "저장";
    saveButton.title = current?.untitledId ? "이름과 저장 위치 선택 (⌘S)" : draft ? "메모를 앱에 저장 (⌘S) · 입력을 멈추면 자동 저장" : recovery ? "편집한 복구 사본을 기록 (⌘S) · 원본 파일은 바꾸지 않음" : "현재 파일에 저장 (⌘S)";
    const failure = el<HTMLElement>('[data-label="save-error"]');
    const failureText = saveError === null ? "" : `${draft ? "메모 저장" : "문서 저장"} 실패: ${saveError}. 현재 편집 내용을 유지했어요`;
    if (failure.textContent !== failureText) failure.textContent = failureText;
    el<HTMLElement>('[data-label="save-warning"]').textContent = [current?.targetWarning, current?.cleanupWarning].filter(Boolean).join(" · ");
    el<HTMLElement>('[data-label="path"]').textContent = current?.untitledId ? "저장 위치 없음 · 첫 저장에서 위치를 선택해요" : draft ? "앱 문서" : recovery ? `${recovery.sourcePath} · 별도 복구 본문` : current?.ticket.path ?? "저장 위치 없음";
    const name = current ? sessionName(current) : "";
    const nameAction = current?.untitledId ? "탭 임시 이름 정하기" : recovery ? "원본 파일 경로 복사" : draft ? "" : "파일 경로 복사";
    statusDocumentName.textContent = name;
    statusDocument.hidden = !current;
    // 경로 복사는 메뉴의 경로 복사와 같은 조건으로 두고, 이름 변경만 작업 중에 막아.
    statusDocument.disabled = !current || !nameAction || closing
      || (!!current.untitledId && (held() || !!pendingExit || !!activeExit || !!preferencesUi?.isOpen || !!preferencesUi?.busy));
    statusDocument.title = nameAction && !current?.untitledId ? `${nameAction} (⌥⌘C)` : nameAction;
    statusDocument.setAttribute("aria-label", nameAction ? `${name} · ${nameAction}` : name);
    renderStatusFeedback();
    const kind = current ? documentKindOf(current.ticket.name) : null;
    const format = current ? documentFormatOf(current.ticket.name) : null, viewName = format && documentViewOf(format);
    const state = editor.checkpoint().state, eol = state.field(eolField);
    const newline = state.doc.lines < 2 ? "줄바꿈 없음" : eol.marks.size === 0 ? eol.defaultKind.toUpperCase() : eol.marks.size < state.doc.lines - 1 ? "줄바꿈 섞임" : "줄마다 원래대로 저장";
    el<HTMLElement>("[data-document-format]").textContent = current ? `${FORMAT_LABELS[format!]} · ${current.meta.encoding === "cp949" ? "CP949" : "UTF-8"}${current.meta.bom ? " BOM" : ""} · ${state.doc.lines.toLocaleString()}줄 · ${newline}` : "";
    el<HTMLElement>("[data-document-bytes]").textContent = current?.untitledId ? "아직 파일에 저장하지 않음" : current ? `마지막 저장본 ${current.meta.bytes.toLocaleString()} B${dirty ? " · 현재 편집 내용은 저장 전" : ""}` : "";
    el<HTMLElement>('[data-label="state"]').textContent = current
      ? `${current.untitledId ? dirty ? "저장 위치 없음 · 미저장 변경" : "아직 저장하지 않음" : dirty ? "미저장 변경" : draft ? "메모 저장됨" : recovery ? "복구 사본 기록됨" : "저장됨"}${saving ? " · 저장 중" : ""}${current.singleLarge ? " · 대형 단일 모드: 추가 탭은 이 문서를 닫은 뒤 열어 주세요" : ""}`
      : "열린 문서 없음";
    el<HTMLButtonElement>('[data-action="new-window"]').disabled = !initialized || held() || closing || !!pendingExit || !!activeExit;
    el<HTMLElement>("[data-exit-wait]").hidden = !activeExit && !pendingExit || dialog.open;
    el<HTMLElement>("[data-exit-message]").textContent = closing ? "종료 준비 완료 · 다른 창의 확인을 기다리는 중이에요" : "작업이 끝나면 종료를 확인해 주세요. 대기 중 취소할 수 있어요";
    const settingsActive = !!preferencesUi?.isOpen || !!preferencesUi?.busy;
    const external = current && !draft;
    el<HTMLElement>("[data-recovery-state]").hidden = !external;
    el<HTMLElement>("[data-recovery-tools]").hidden = !external;
    if (external) {
      const record = current!.storedRecovery ?? (current!.savedVersion < 0 ? null : current!.recovery);
      const pending = current!.recoveryVersion !== editor.version && dirty;
      el<HTMLElement>("[data-recovery-status]").textContent = `${recovery ? "복구 본문 편집 · 원본에 자동 적용하지 않아요" : "원본과 별도인 복구"} · ${recoveryJob?.session === current ? `기록 중 v${recoveryJob.version}` : record ? `${pending ? "추가 기록 필요 · " : ""}마지막 기록 v${record.bufferVersion}` : dirty ? "아직 복구 기록 안 됨" : "미저장 변경 없음"}${editor.length > 4 * 1024 * 1024 ? " · 큰 문서는 30초마다 기록" : " · 5초 쉬거나 30초마다 기록"}`;
      el<HTMLElement>("[data-recovery-error]").textContent = current!.recoveryError ?? "";
      el<HTMLElement>("[data-recovery-warning]").textContent = current!.recoveryWarning ?? "";
    }
    el<HTMLButtonElement>('[data-action="store-recovery"]').disabled = !external || held() || closing || !!pendingExit || !!activeExit || settingsActive || recoveryJob !== null;
    el<HTMLButtonElement>('[data-action="cancel-recovery"]').disabled = recoveryJob ? recoveryJob.committing || recoveryJob.cancelled : !current || !recoveryTimers.has(current);
    el<HTMLButtonElement>('[data-action="refresh-recovery"]').disabled = !initialized || held() || closing || !!pendingExit || !!activeExit || settingsActive;
    el<HTMLElement>("[data-recovery-list]").inert = held() || closing || !!pendingExit || !!activeExit || settingsActive;
    openButton.disabled = !initialized || held() || closing || !!pendingExit || !!activeExit || settingsActive;
    settingsButton.disabled = !initialized || held() || closing || !!pendingExit || !!activeExit || !!preferencesUi?.busy;
    el<HTMLButtonElement>('[data-action="export"]').disabled = !current || !initialized || held() || closing || !!pendingExit || !!activeExit || settingsActive;
    el<HTMLButtonElement>('[data-action="cancel-export"]').disabled = !exportJob || exportJob.committing || exportJob.cancelled;
    for (const button of root.querySelectorAll<HTMLButtonElement>('[data-action="refresh-recents"], [data-action="clear-recents"]')) button.disabled = !initialized || held() || closing || !!pendingExit || !!activeExit || settingsActive;
    el<HTMLElement>("[data-recents]").inert = held() || closing || !!pendingExit || !!activeExit || settingsActive;
    el<HTMLElement>("[data-empty-recents]").inert = openButton.disabled;
    el<HTMLElement>('[data-label="copy-notice"]').textContent = current?.copyNotice ?? "";
    el<HTMLElement>('[data-label="copy-error"]').textContent = current?.copyError ?? "";
    el<HTMLElement>('[data-label="position-warning"]').textContent = current?.positionWarning ?? "";
    // 여러 줄을 끌어 선택하면 하단바에 줄 수와 글자 수를 보여 줘.
    const selection = current && !readerButton.checked ? editor.selectionSummary() : null;
    el<HTMLElement>("[data-selection-info]").textContent = selection ? `${selection.lines.toLocaleString()}줄${selection.chars === null ? "" : ` · ${selection.chars.toLocaleString()}자`} 선택` : "";
    // 커서가 있는 CSV 열과 찾은 문법 오류야. 검사하지 못한 문서를 오류가 없는 것처럼 두지 않아.
    const aids = current && !readerButton.checked ? editor.aidSummary() : null, problemButton = el<HTMLButtonElement>('[data-action="status-problem"]');
    el<HTMLElement>("[data-column-info]").textContent = aids?.column ?? "";
    problemButton.hidden = !aids || !aids.problems && !aids.more && aids.status !== "large" && aids.status !== "failed"; problemButton.disabled = !aids?.problems;
    problemButton.dataset.level = aids?.errors ? "error" : "warning";
    problemButton.textContent = !aids ? "" : aids.status === "large" ? "문서가 커서 오류를 찾지 않았어요" : aids.status === "failed" ? "오류를 확인하지 못했어요" : aids.problems ? `${aids.errors ? "문법 오류" : "확인할 곳"} ${aids.problems.toLocaleString()}곳${aids.more ? " 이상" : ""}` : "앞부분까지만 오류를 찾았어요";
    el<HTMLButtonElement>('[data-action="next-problem"]').disabled = !current || readerButton.checked;
    const busy = !current || held() || closing || !!pendingExit || !!activeExit || settingsActive;
    el<HTMLButtonElement>('[data-action="quick-open"]').disabled = openButton.disabled;
    el<HTMLButtonElement>('[data-action="new-folder"]').disabled = el<HTMLButtonElement>('[data-action="list-new-folder"]').disabled = openButton.disabled;
    el<HTMLButtonElement>('[data-action="import-apple-notes"]').disabled = openButton.disabled || notesImport.running;
    el<HTMLButtonElement>('[data-action="reopen-tab"]').disabled = openButton.disabled || !closedTabs.some(reopenable);
    el<HTMLButtonElement>('[data-action="search-tabs"]').disabled = openButton.disabled || !current;
    const editKind = current ? fileKindOf(current.ticket.name) : "";
    for (const group of root.querySelectorAll<HTMLElement>("[data-edit-kind]")) group.hidden = group.dataset.editKind !== editKind;
    for (const button of root.querySelectorAll<HTMLElement>("[data-edit-except]")) button.hidden = button.dataset.editExcept === editKind;
    for (const button of root.querySelectorAll<HTMLButtonElement>("[data-edit]")) button.disabled = busy || readerButton.checked;
    el<HTMLButtonElement>('[data-action="rename-tab"]').disabled = busy || !current?.untitledId;
    for (const button of root.querySelectorAll<HTMLButtonElement>('[data-action="copy-path"], [data-action="copy-path-info"]')) button.disabled = !current || !!current.untitledId || !!current.draft || closing;
    el<HTMLButtonElement>('[data-action="reload-file"]').disabled = busy || !!current?.untitledId || !!current?.draft || !!current?.recovery || savingSession === current;
    const diskNotice = el<HTMLElement>("[data-disk-notice]"), diskChanged = current?.diskChanged ?? null;
    diskNotice.hidden = !diskChanged;
    el<HTMLElement>("[data-disk-notice-text]").textContent = diskChanged === "missing" ? "원본 파일을 찾을 수 없어요. 다른 프로그램이 옮기거나 지웠을 수 있어요. 이 탭의 본문은 그대로 유지해요" : diskChanged ? `다른 프로그램이 이 파일을 바꿨어요. ${dirty ? "이 탭에 저장하지 않은 편집이 있어서 자동으로 다시 읽지 않았어요. 이대로는 저장되지 않아요. 파일 메뉴의 ‘디스크와 비교’로 확인하거나 ‘사본 저장…’으로 내 편집을 남겨 주세요" : "자동으로 다시 읽지 못했어요. ‘디스크 내용으로 다시 읽기’를 눌러 주세요"}` : "";
    el<HTMLButtonElement>('[data-action="reload-disk"]').hidden = diskChanged !== "changed";
    el<HTMLButtonElement>('[data-action="reload-disk"]').disabled = busy;
    saveButton.disabled = !current || held() || closing || !!pendingExit || !!activeExit || settingsActive;
    const sourceButton = el<HTMLButtonElement>('[data-action="source"]');
    sourceButton.disabled = !current || held() || closing || !!pendingExit || !!activeExit || settingsActive;
    sourceButton.setAttribute("aria-pressed", String(!readerButton.checked));
    readerButton.disabled = !current || held() || closing || !!pendingExit || !!activeExit || settingsActive || !viewName;
    const readerView = el<HTMLButtonElement>('[data-action="reader-view"]');
    readerView.disabled = readerButton.disabled;
    readerView.setAttribute("aria-pressed", String(readerButton.checked));
    readerView.textContent = viewName ?? "읽기";
    readerView.title = `${readerView.textContent} 화면`; readerView.setAttribute("aria-label", readerView.title);
    el<HTMLButtonElement>('[data-action="find"]').disabled = !current || loading || closing || !!pendingExit || !!activeExit || settingsActive;
    el<HTMLElement>(".desktop-search").hidden = !fileSearchVisible;
    query.disabled = !current || loading || closing;
    searchButton.disabled = !current || loading || closing || searchController !== null;
    previousSearchButton.disabled = searchButton.disabled;
    if (!searchController && document.activeElement === cancelSearchButton && fileSearchVisible) query.focus();
    cancelSearchButton.hidden = cancelSearchButton.disabled = searchController === null;
    replaceRow.hidden = !replaceVisible;
    el<HTMLButtonElement>('[data-action="toggle-replace"]').setAttribute("aria-expanded", String(replaceVisible));
    replaceInput.disabled = query.disabled;
    for (const button of root.querySelectorAll<HTMLButtonElement>('[data-action="replace-one"], [data-action="replace-all"]')) button.disabled = searchButton.disabled || !query.value || held() || settingsActive;
    host.inert = !current || loading || closing || releasing === current;
    host.style.visibility = current || loading ? "visible" : "hidden";
    const markdown = kind === "md";
    el<HTMLElement>(".desktop-view-switch").hidden = !viewName;
    el<HTMLButtonElement>('[data-action="context"]').hidden = !markdown;
    el<HTMLElement>(".desktop-empty").hidden = !!current || loading;
    outlinePanel.hidden = !contextVisible || !markdown;
    for (const button of root.querySelectorAll<HTMLButtonElement>('[data-action="new-document"], [data-action="empty-new"], [data-action="empty-open"], [data-new-kind]')) button.disabled = openButton.disabled;
    el<HTMLButtonElement>('[data-action="save-as"]').disabled = saveButton.disabled;
    const elsewhere = el<HTMLButtonElement>('[data-action="save-elsewhere"]');
    elsewhere.hidden = !current?.targetPending;
    elsewhere.disabled = saveButton.disabled;
    el<HTMLButtonElement>('[data-action="context"]').setAttribute("aria-expanded", String(contextVisible));
    renderTabs();
    outlinePanel.inert = held() || closing || !!pendingExit || !!activeExit || settingsActive;
    if (outline && outline.version !== editor.version && outlinePanel.dataset.stale !== "true") {
      outlinePanel.dataset.stale = "true";
      outlineNotice.textContent = "문서가 바뀌었어요. 새로고침으로 현재 목차를 확인해 주세요";
      for (const button of outlinePanel.querySelectorAll<HTMLButtonElement>("[data-outline-entries] button")) button.disabled = true;
    }
    document.title = `${current ? sessionName(current) : "파일 열기"}${dirty ? " •" : ""} — NoteWeave`;
    if (focusInvalidationPending && !root.querySelector("dialog[open]") && !operation && !closing) { focusInvalidationPending = false; invalidatePanels(); }
    outlineRefresh?.resume();
  };
  let importListedAt = 0;
  const notesImport = createDesktopNotesImport({ parent: root, convert: convertNoteHtml,
    canOpen: () => canOpenPicker(), typing: () => host.contains(document.activeElement), autoSaveOn: () => !!preferencesUi?.memoAutoSave,
    enableAutoSave: async () => { if (!preferencesUi) throw new Error("표시 설정을 아직 읽지 못했어요"); await preferencesUi.enableMemoAutoSave(); },
    // 가져온 메모가 하나씩 보이되, 메모마다 목록 전체를 다시 읽지는 않아.
    stored: () => { if (Date.now() - importListedAt > 5000) { importListedAt = Date.now(); void refreshMemos(); } },
    finished: () => { importListedAt = 0; void refreshMemos(); },
    showList: () => { navigation.hidden = false; el<HTMLButtonElement>('[data-action="navigation"]').setAttribute("aria-expanded", "true"); el<HTMLButtonElement>('[data-nav="library"]').click(); memosUi.showAll(); },
    changed: () => { memosUi.setImporting(notesImport.running); update(); } });
  const editor = createEditor(host, () => { if (!loading) { update(); if (fileSearchVisible) scheduleCount(); if (current?.draft) scheduleDraft(current); else if (current) { scheduleRecent(current); scheduleRecovery(current); scheduleDraft(current); } } }, { diagnostics: false, builtInSearchKeys: false, checkProblems: checkInWorker, onReaderLink: (href, version) => followReaderLink(href, version), loadImage: reference => loadMemoImage(reference), storeImage: file => storeMemoImage(file), onAttachment: reference => revealAttachment(reference), onCopy: (text, label) => writeClipboard(text, () => message(label), "복사 실패"), onTreeLeft: () => { readerButton.checked = false; update(); if (current) scheduleRecent(current); }, onStatus: (text, level) => { if (disposed || loading) return; if (level === "warning") { if (current) { current.editorWarning = text; renderEditorWarning(); } } else if (level === "info" && text) message(text); } });
  // 평상시의 형식 통계도 하단으로 모아. 편집/붙여넣기 오류 안내는 기존 status 노드를 유지해.
  const editorStatus = host.querySelector<HTMLElement>(".nw-editor-status")!;
  editorStatus.classList.add("desktop-editor-detail");
  el<HTMLElement>(".desktop-document-details").append(editorStatus);

  el<HTMLButtonElement>('[data-action="dismiss-editor-warning"]').onclick = () => { if (current) { current.editorWarning = undefined; renderEditorWarning(); focusEditor(); } };

  const stopSearch = () => { searchController?.abort(); searchController = null; };

  const remember = () => {
    if (current) { current.checkpoint = editor.checkpoint(); current.error = saveError; current.failedSnapshot = failedSnapshot; }
  };
  const activate = (session: DocumentSession) => {
    if (session === current) return;
    if (current) void recordRecent(current);
    remember(); stopSearch(); resetSearchCount(); outline = null; statusFeedback = null;
    current = session; saveError = session.error; failedSnapshot = session.failedSnapshot;
    loading = true;
    editor.restore(session.checkpoint); readerButton.checked = session.checkpoint.readerOn;
    loading = false; update(); refreshOutline(); revealTab();
    if (fileSearchVisible) scheduleCount(0);
    // 탭 전환은 대개 exclusive 안이라 끝난 뒤 다음 차례에 확인해.
    setTimeout(() => { void checkDisk(); }, 0);
  };
  const tabList = el<HTMLElement>(".desktop-tabs");
  const tabRows = new Map<DocumentSession, { item: HTMLDivElement; tab: HTMLButtonElement; label: HTMLSpanElement; close: HTMLButtonElement }>();
  const renderTabs = () => {
    if (renaming) return;
    for (const [session, { item }] of tabRows) if (!sessions.includes(session)) { item.remove(); tabRows.delete(session); }
    for (const session of sessions) {
      let row = tabRows.get(session);
      if (!row) {
        const item = document.createElement("div"), tab = document.createElement("button"), close = document.createElement("button");
        const dot = document.createElement("span"), label = document.createElement("span");
        item.className = "desktop-tab"; tab.type = close.type = "button";
        tab.className = "desktop-tab-open";
        dot.className = "desktop-tab-dot"; dot.setAttribute("aria-hidden", "true");
        label.className = "desktop-tab-name";
        tab.append(dot, label);
        tab.onclick = () => { if (suppressTabClick) { suppressTabClick = false; return; } if (session !== current || waiting) void exclusive(async () => activate(session)); };
        tab.addEventListener("keydown", () => { suppressTabClick = false; });
        close.className = "desktop-tab-close"; close.innerHTML = uiIcon("close");
        close.onclick = () => closeSession(session);
        // 첫 클릭에서 요소를 교체하면 두 번째 클릭이 같은 탭에 도착하지 않아.
        tab.ondblclick = () => { if (!tab.disabled && session.untitledId) renameUntitled(session, item, tab); };
        item.addEventListener("mousedown", event => { if (event.button === 1) event.preventDefault(); });
        item.addEventListener("auxclick", event => { if (event.button !== 1 || close.disabled) return; event.preventDefault(); closeSession(session); });
        tab.addEventListener("pointerdown", event => startTabDrag(event, session, item, tabList, tab));
        item.append(tab, close); tabList.append(item);
        row = { item, tab, label, close }; tabRows.set(session, row);
      }
      const { item, tab, label, close } = row;
      const dirty = sessionDirty(session);
      const name = sessionName(session);
      item.toggleAttribute("data-untitled", !!session.untitledId);
      item.toggleAttribute("data-dirty", dirty);
      if (label.textContent !== name) label.textContent = name;
      const tabKind = documentFormatOf(session.ticket.name);
      if (tab.dataset.kind !== tabKind) { tab.dataset.kind = tabKind; tab.querySelector(".nw-kind")?.remove(); label.insertAdjacentHTML("beforebegin", kindIcon(tabKind)); }
      tab.title = session.untitledId ? "저장 위치 없음 · 두 번 눌러 임시 이름 정하기" : session.draft ? "앱 문서" : session.ticket.path;
      tab.setAttribute("aria-label", `${name}${dirty || session.untitledId ? " · 미저장" : ""}`);
      tab.setAttribute("aria-current", String(session === current));
      tab.disabled = close.disabled = held() || closing || !!preferencesUi?.isOpen || !!preferencesUi?.busy;
      close.setAttribute("aria-label", `${name} 닫기`);
    }
    // 끌어 옮기는 동안의 상단 탭 순서는 끌기 처리가 소유해. 놓을 때 sessions에 반영한 뒤 여기서 맞춰.
    if (tabDrag) return;
    sessions.forEach((session, index) => {
      const item = tabRows.get(session)!.item;
      if (tabList.children[index] !== item) tabList.insertBefore(item, tabList.children[index] ?? null);
    });
  };
  // 탭이 많아 줄이 넘칠 때 고른 탭을 보이는 곳으로 가져와.
  const revealTab = () => el<HTMLElement>(".desktop-tabs").querySelector('[aria-current="true"]')?.parentElement?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  // 탭이 자리를 바꿀 때 보이던 위치에서 새 자리로 미끄러지게 해.
  const slideTabs = (items: HTMLElement[], reorder: () => void) => {
    const visual = items.map(item => item.getBoundingClientRect().left);
    reorder();
    items.forEach((item, index) => {
      item.classList.remove("is-shifting"); item.style.transform = "";
      const delta = visual[index] - item.getBoundingClientRect().left;
      if (!delta) return;
      item.style.transform = `translateX(${delta}px)`;
      void item.offsetWidth;
      item.classList.add("is-shifting"); item.style.transform = "";
      // 움직임 줄이기·중간 취소로 끝 신호가 오지 않을 수 있어 취소 신호에서도 정리해.
      const done = (event: TransitionEvent) => {
        if (event.target !== item) return;
        if (event.type === "transitionend") item.classList.remove("is-shifting");
        item.removeEventListener("transitionend", done); item.removeEventListener("transitioncancel", done);
      };
      item.addEventListener("transitionend", done); item.addEventListener("transitioncancel", done);
    });
  };
  const moveTabDrag = (event: PointerEvent) => {
    const drag = tabDrag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    // 떼는 신호를 놓쳐도(우클릭 메뉴 등) 단추가 눌려 있지 않으면 끌기를 끝내.
    if (!(event.buttons & 1)) { finishTabDrag(false); return; }
    if (!drag.moved) {
      if (Math.abs(event.clientX - drag.startX) < 4) return;
      if (renaming || !drag.item.isConnected) { finishTabDrag(false); return; }
      drag.moved = true; drag.item.classList.add("is-dragging");
      try { drag.item.setPointerCapture(event.pointerId); } catch { /* 이미 놓인 포인터면 document 수신으로 충분해 */ }
    }
    event.preventDefault();
    const { item, list } = drag;
    const origin = list.getBoundingClientRect().left - list.scrollLeft;
    const left = Math.max(0, Math.min(list.scrollWidth - item.offsetWidth, event.clientX - origin - drag.grab));
    const center = left + item.offsetWidth / 2;
    // 끄는 탭은 DOM에 그대로 두고 이웃 탭만 옮겨. 끄는 요소를 다시 끼우면 pointer capture가 풀릴 수 있어.
    for (let next = item.nextElementSibling as HTMLElement | null; next && center > next.offsetLeft + next.offsetWidth / 2; next = item.nextElementSibling as HTMLElement | null) {
      const neighbor = next; slideTabs([neighbor], () => list.insertBefore(neighbor, item));
    }
    for (let previous = item.previousElementSibling as HTMLElement | null; previous && center < previous.offsetLeft + previous.offsetWidth / 2; previous = item.previousElementSibling as HTMLElement | null) {
      const neighbor = previous; slideTabs([neighbor], () => list.insertBefore(neighbor, item.nextSibling));
    }
    item.style.transform = `translateX(${left - item.offsetLeft}px)`;
  };
  const endTabDrag = (event: PointerEvent) => { if (tabDrag && event.pointerId === tabDrag.pointerId) finishTabDrag(event.type === "pointerup"); };
  const cancelTabDragKey = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || !tabDrag?.moved) return;
    event.preventDefault(); event.stopImmediatePropagation(); finishTabDrag(false);
  };
  const cancelTabDrag = () => { if (tabDrag) finishTabDrag(false); };
  const startTabDrag = (event: PointerEvent, session: DocumentSession, item: HTMLElement, list: HTMLElement, tab: HTMLButtonElement) => {
    suppressTabClick = false;
    if (event.button !== 0 || event.ctrlKey || tab.disabled || renaming || tabDrag || sessions.length < 2) return;
    tabDrag = { session, item, list, pointerId: event.pointerId, startX: event.clientX, grab: event.clientX - item.getBoundingClientRect().left, moved: false, order: [...sessions] };
    document.addEventListener("pointermove", moveTabDrag);
    document.addEventListener("pointerup", endTabDrag);
    document.addEventListener("pointercancel", endTabDrag);
    document.addEventListener("contextmenu", cancelTabDrag, true);
    // 찾기 닫기 같은 전역 Esc보다 먼저 받아서 끌기 취소만 해.
    window.addEventListener("keydown", cancelTabDragKey, true);
    window.addEventListener("blur", cancelTabDrag);
  };
  const finishTabDrag = (requested: boolean) => {
    const drag = tabDrag;
    if (!drag) return;
    tabDrag = null;
    document.removeEventListener("pointermove", moveTabDrag);
    document.removeEventListener("pointerup", endTabDrag);
    document.removeEventListener("pointercancel", endTabDrag);
    document.removeEventListener("contextmenu", cancelTabDrag, true);
    window.removeEventListener("keydown", cancelTabDragKey, true);
    window.removeEventListener("blur", cancelTabDrag);
    if (!drag.moved) return;
    // 저장·전환·종료 확인 같은 배타 작업 중에는 sessions 순서를 바꾸지 않고 되돌려.
    const commit = requested && !disposed && !held() && !closing && !pendingExit && !activeExit;
    const { item, list } = drag, rows = tabRows;
    if (drag.item.hasPointerCapture?.(drag.pointerId)) drag.item.releasePointerCapture(drag.pointerId);
    // 끌기 뒤 따라오는 click 한 번은 탭 전환으로 처리하지 않아. 다음 pointerdown·keydown에서 풀려.
    suppressTabClick = true;
    slideTabs([...list.children] as HTMLElement[], () => {
      item.classList.remove("is-dragging");
      if (!commit) for (const session of drag.order) { const row = rows.get(session); if (row) list.append(row.item); }
    });
    if (disposed) return;
    if (commit) {
      const owner = new Map<Element, DocumentSession>([...rows].map(([session, row]) => [row.item, session] as const));
      const order = [...list.children].map(child => owner.get(child)).filter((session): session is DocumentSession => !!session && sessions.includes(session));
      for (const session of sessions) if (!order.includes(session)) order.push(session);
      sessions.splice(0, sessions.length, ...order);
    }
    update();
    if (commit && drag.session !== current && sessions.includes(drag.session)) void exclusive(async () => activate(drag.session));
  };
  const unlockRelease = () => { if (releasing) { releasing = null; editor.setInteractionSuspended(closing); } };
  const closeSession = (session: DocumentSession) => { void exclusive(async () => {
    const viewed = current;
    // 저장을 물어야 하는 탭만 앞으로 가져와. 물을 것이 없으면 보던 탭을 그대로 둬.
    if (session !== current && (session.targetPending || sessionDirty(session))) activate(session);
    if (session === current && !await mayLeave("문서를 닫을까요")) { if (viewed && viewed !== session) activate(viewed); return; }
    const version = sessionVersion(session), hadFocus = host.contains(document.activeElement);
    cancelDraftTimer(session); cancelRecoveryTimer(session); await recordRecent(session); cancelRecentTimer(session);
    if (sessionVersion(session) !== version) { message("닫는 동안 새 입력이 생겨서 닫지 않았어요. 현재 문서를 유지해요"); return; }
    // 닫기 응답을 기다리는 동안 친 글자는 갈 곳이 없어서 입력을 막아.
    if (session === current) { releasing = session; editor.setInteractionSuspended(true); update(); }
    try { await release(session.ticket.documentId); }
    catch (error) { if (releasing) { unlockRelease(); update(); if (hadFocus) focusEditor(); } throw error; }
    unlockRelease();
    const index = sessions.indexOf(session); sessions.splice(index, 1);
    if (session.recentId && !session.untitledId && !session.draft && !session.recovery) {
      closedTabs.push({ recentId: session.recentId, name: session.ticket.name, path: session.ticket.path });
      if (closedTabs.length > MAX_OPEN_DOCUMENTS) closedTabs.shift();
    }
    if (session !== current) return;
    current = null; saveError = null; failedSnapshot = null; stopSearch(); resetSearchCount(); outline = null;
    if (sessions.length) activate(viewed && viewed !== session ? viewed : sessions[Math.min(index, sessions.length - 1)]);
    else { readerButton.checked = false; editor.clear(); refreshOutline(); }
    if (hadFocus) focusEditor();
  }); };
  // 저장 전 문서의 탭 이름만 바꿔. 파일은 만들지 않고, 첫 저장 창의 파일 이름 제안으로 넘겨.
  const renameUntitled = (session: DocumentSession, item: HTMLElement, tab: HTMLButtonElement) => {
    if (renaming || !session.untitledId) return;
    renaming = true;
    const input = document.createElement("input");
    input.className = "desktop-tab-rename"; input.value = session.tempName ?? ""; input.placeholder = "제목 없는 문서"; input.maxLength = 120;
    input.setAttribute("aria-label", "탭 임시 이름 · 저장할 때 파일 이름으로 제안해요");
    let done = false;
    const finish = (apply: boolean) => {
      if (done) return; done = true; renaming = false;
      if (apply) { const name = input.value.replace(/\s+/g, " ").trim(); session.tempName = name || null; }
      input.replaceWith(tab); item.classList.remove("is-renaming");
      update();
      if (apply) message(session.tempName ? `탭 이름을 ‘${session.tempName}’로 정했어요. 저장할 때 파일 이름으로 제안해요` : "탭 이름을 기본값으로 되돌렸어요");
      if (session === current) editor.focus();
    };
    input.onkeydown = event => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Enter") { event.preventDefault(); finish(true); }
      else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); finish(false); }
    };
    input.onblur = () => finish(true);
    tab.replaceWith(input); item.classList.add("is-renaming");
    input.focus(); input.select();
  };
  const refreshOutline = () => {
    if (!contextVisible) return;
    const entries = el<HTMLOListElement>("[data-outline-entries]"); entries.replaceChildren();
    outlinePanel.dataset.stale = "false";
    if (!current || documentKindOf(current.ticket.name) !== "md") { outline = null; outlineNotice.textContent = "Markdown 파일을 열면 제목을 보여 줘요"; return; }
    outline = editor.getOutline();
    const snapshot = outline;
    outlineNotice.textContent = snapshot.notice ?? (snapshot.entries.length ? `${snapshot.entries.length}개 제목` : "제목이 없어요");
    for (const entry of snapshot.entries) {
      const item = document.createElement("li"), button = document.createElement("button");
      button.type = "button"; button.textContent = entry.title;
      button.style.paddingInlineStart = `${8 + (entry.level - 1) * 12}px`;
      button.onclick = () => {
        if (!editor.navigateOutline(entry.from, snapshot.version)) { refreshOutline(); message("목차를 갱신했어요. 현재 항목을 다시 선택해 주세요"); }
      };
      item.append(button); entries.append(item);
    }
  };
  el<HTMLButtonElement>('[data-action="outline-refresh"]').onclick = refreshOutline;
  el<HTMLButtonElement>('[data-action="outline-close"]').onclick = () => { contextVisible = false; update(); focusEditor(); };

  const confirmChanges = (action: string): Promise<Decision> => {
    el<HTMLElement>("#desktop-confirm-message").textContent = `‘${current ? sessionName(current) : "현재 문서"}’의 변경 사항을 저장할까요? 저장하지 않은 내용은 사라져요.`; void action;
    dialog.returnValue = "cancel";
    return new Promise(resolve => {
      const closed = () => { dialog.removeEventListener("close", closed); const value = dialog.returnValue; if (value === "save" || value === "discard") update(); resolve(value === "save" || value === "discard" ? value : "cancel"); };
      dialog.addEventListener("close", closed);
      dialog.showModal(); update();
    });
  };
  const validateSaved = (saved: DesktopSaved, request: DesktopSaveRequest) => {
    if (!saved || saved.requestId !== request.requestId || saved.savedBufferVersion !== request.bufferVersion
      || typeof saved.revision !== "string" || !saved.revision || !Number.isSafeInteger(saved.bytes) || saved.bytes < 0) {
      throw new Error("저장 응답의 요청/완료 버전이 달라요. 현재 본문을 유지했어요");
    }
  };
  const validateTargetSaved = (saved: DocumentTargetSaved | null, request: DocumentTargetRequest): DocumentTargetSaved => {
    if (!saved || saved.requestId !== request.requestId || saved.savedBufferVersion !== request.bufferVersion || saved.bindingGeneration !== request.bindingGeneration + 1
      || !Number.isSafeInteger(saved.bytes) || saved.bytes < 0 || typeof saved.targetPath !== "string" || !saved.targetPath || typeof saved.targetName !== "string" || !saved.targetName) throw new Error("대상 저장 결과를 확정하지 못했어요. 같은 요청을 유지해요");
    return saved;
  };
  // 저장이 확정된 내용까지의 복구 기록만 정리해. 정리하지 못해도 저장 결과는 그대로야. 남은 기록이 있을 때만 false야.
  const settleRecovery = async (session: DocumentSession, documentId: string, currentId: string, savedBufferVersion: number): Promise<boolean> => {
    let clean = true;
    for (const editSessionId of [...session.staleRecoverySessionIds, currentId]) {
      const settled = (record: RecoveryRecord) => record.editSessionId === editSessionId && record.bufferVersion <= savedBufferVersion;
      try { await invoke("recovery_settle", { documentId, editSessionId, savedBufferVersion }); }
      catch { if (recoveryRecords.some(settled)) clean = false; continue; }
      if (disposed) return true;
      session.staleRecoverySessionIds = session.staleRecoverySessionIds.filter(id => id !== editSessionId);
      if (session.storedRecovery && settled(session.storedRecovery)) { session.storedRecovery = null; session.recoveryVersion = null; }
      if (session.recoveryEditSessionId === editSessionId) session.recoverySettledVersion = savedBufferVersion;
      if (recoveryRecords.some(settled)) { recoveryListEpoch++; recoveryRecords = recoveryRecords.filter(record => !settled(record)); renderRecovery(); }
    }
    return clean;
  };
  const SETTLE_NOTICE = "이전 복구 기록은 정리하지 못해서 복구 목록에 남아 있을 수 있어요";
  // 대상 선택 이전에 기존 native 쓰기를 끝내. 응답 무시만으로는 이전 파일 쓰기를 막을 수 없어.
  const saveTarget = async (session: DocumentSession): Promise<void> => {
    savingSession = session;
    cancelDraftTimer(session); cancelRecoveryTimer(session); cancelRecentTimer(session);
    if (recoveryJob?.session === session) { recoveryJob.cancelled = true; await recoveryJob.done; }
    recentPending.delete(session); await recentWrites.get(session);
    update();
    let committing = !!session.targetPending;
    let pending = session.targetPending;
    let recoveryFailure: string | null = null;
    try {
      if (!pending) {
        const head = (session === current ? editor.checkpoint().state : session.checkpoint.state).doc.sliceString(0, 2000);
        const picked = await invoke<DocumentTargetTicket | null>("desktop_target_pick", { documentId: session.ticket.documentId, bindingGeneration: session.bindingGeneration, suggestedStem: session.untitledId ? session.tempName ?? head : null });
        if (!picked) { message("저장 위치 선택을 취소했어요. 현재 문서를 유지해요"); return; }
        if (!picked.requestId || typeof picked.requestId !== "string") throw new Error("저장 대상 요청 ID가 올바르지 않아요");
        const snapshot = session === current ? editor.snapshot() : snapshotOf(session.checkpoint.state, session.checkpoint.bom, session.checkpoint.version);
        const request: DocumentTargetRequest = { requestId: picked.requestId, documentId: session.ticket.documentId, editSessionId: session.editSessionId, bindingGeneration: session.bindingGeneration, bufferVersion: snapshot.version, expectedUtf16Length: snapshot.utf16Length };
        pending = { request, snapshot }; session.targetPending = pending;
      }
      const { request, snapshot } = pending;
      let saved: DocumentTargetSaved | null = null;
      if (committing) {
        saved = await invoke<DocumentTargetSaved | null>("desktop_target_status", { documentId: request.documentId, requestId: request.requestId });
        if (!saved) {
          await invoke("desktop_target_cancel", { documentId: request.documentId, requestId: request.requestId });
          session.targetPending = null;
          throw new Error("저장을 취소했어요. 편집 중인 내용은 그대로예요. 다시 저장하면 위치를 고를 수 있어요");
        }
      } else {
        // 선택한 immutable n을 복구와 target에 그대로 사용해. await 뒤 최신 버전을 재캡처하지 않아.
        // 복구 기록은 보조 수단이라 실패해도 저장은 계속하고, 실패한 사실만 저장 뒤에 알려.
        if (!await storeRecovery(session, { targetSnapshot: snapshot })) recoveryFailure = session.recoveryError;
        if (disposed) throw new Error("저장을 취소했어요");
        const begin = await invoke<DocumentTargetBegin>("desktop_target_begin", { request });
        if (begin.requestId !== request.requestId || begin.nextSequence !== 0 && !begin.completed) throw new Error("대상 저장 시작 응답의 요청/순서가 달라요");
        if (begin.completed) { committing = true; saved = begin.completed; }
        else {
          let sequence = 0, sent = 0;
          for (const text of snapshot.chunks) {
            if (!text.length) continue;
            if (text.length > DESKTOP_CHUNK_UTF16) throw new Error("저장할 내용이 한 번에 보낼 크기를 넘었어요");
            await invoke("desktop_target_chunk", { documentId: request.documentId, requestId: request.requestId, sequence, text });
            sequence++; sent += text.length;
          }
          if (sent !== request.expectedUtf16Length) throw new Error("저장할 내용의 길이가 달라요");
          committing = true;
          try { saved = await invoke<DocumentTargetSaved>("desktop_target_commit", { documentId: request.documentId, requestId: request.requestId }); }
          catch { saved = await invoke<DocumentTargetSaved | null>("desktop_target_status", { documentId: request.documentId, requestId: request.requestId }); }
        }
      }
      saved = validateTargetSaved(saved, request); pending.result = saved;
      if (!saved.binding) throw new Error(`파일은 ${saved.targetPath}에 저장했지만 이 문서와 연결하지 못했어요: ${saved.adoptionError ?? "이유를 확인하지 못했어요"}. 편집 중인 내용은 그대로예요. 다른 이름으로 저장해 주세요`);
      const { ticket, metadata } = saved.binding;
      if (!ticket.documentId || metadata.documentId !== ticket.documentId || !metadata.revision || ticket.bytes !== saved.bytes || ticket.path !== saved.targetPath || ticket.name !== saved.targetName || metadata.bytes !== saved.bytes || metadata.bom !== ticket.bom || !sessions.includes(session) || session.bindingGeneration !== request.bindingGeneration || session.editSessionId !== request.editSessionId) throw new Error("저장한 결과를 확인하지 못했어요. 편집 중인 내용은 그대로예요");
      // EOF 검증된 binding만 채택해. load/restore/setState 없이 Undo·커서·scroll·편집 세션을 유지해.
      const recoveryEditSessionId = session.recoveryEditSessionId;
      cancelDraftTimer(session); cancelRecoveryTimer(session); cancelRecentTimer(session);
      session.recoveryEpoch++; session.recoveryEditSessionId = crypto.randomUUID();
      const converted = session.meta.encoding === "cp949" && metadata.encoding !== "cp949";
      session.ticket = ticket; session.meta = metadata; session.bindingGeneration = saved.bindingGeneration;
      session.untitledId = null; session.untitledInitialVersion = null; session.draft = null; session.recovery = null; session.tempName = null; session.diskStamp = null; session.diskChanged = null; session.diskMissingDismissed = false;
      if (session === current) { editor.adoptName(ticket.name); readerButton.checked = editor.getPosition().readerOn; }
      session.storedRecovery = null; session.recoveryVersion = null; session.recoveryCancelledVersion = null; session.recoverySettledVersion = null; session.recoveryFailedSnapshot = null; session.autoSaveSince = null;
      session.recoveryError = null; session.recoveryWarning = null; session.recentKey = null; session.positionWarning = null;
      session.savedVersion = saved.savedBufferVersion; session.targetPending = null; session.failedSnapshot = null; session.error = null;
      session.targetWarning = [session.targetWarning, converted ? "CP949 문서를 UTF-8로 저장했어요. 원래 파일은 CP949 그대로예요" : null, saved.warning, saved.adoptionError].filter(Boolean).join(" · ") || null;
      if (session === current) { failedSnapshot = null; saveError = null; }
      invalidatePanels();
      const settled = await settleRecovery(session, request.documentId, recoveryEditSessionId, saved.savedBufferVersion);
      // 저장한 내용보다 새 기록이나 정리하지 못한 기록은 옛 복구 세션에 남아. 다음 저장 때 같이 정리해.
      if (sessionVersion(session) !== saved.savedBufferVersion || recoveryRecords.some(record => record.editSessionId === recoveryEditSessionId)) session.staleRecoverySessionIds.push(recoveryEditSessionId);
      try {
        await invoke("desktop_target_ack", { documentId: request.documentId, requestId: request.requestId, savedBufferVersion: saved.savedBufferVersion });
        if (request.documentId !== ticket.documentId) {
          try { await release(request.documentId); }
          catch (error) { session.targetWarning = [session.targetWarning, `이전 문서 권한 정리 경고: ${errorText(error)}`].filter(Boolean).join(" · "); }
        }
      }
      catch (error) { session.targetWarning = [session.targetWarning, `저장은 성공했지만 요청 정리 경고: ${errorText(error)}`].filter(Boolean).join(" · "); }
      await recordRecent(session);
      message([sessionVersion(session) !== session.savedVersion ? "저장 완료. 이후 변경 사항은 미저장 상태예요." : "문서 저장됨", recoveryFailure, settled ? null : SETTLE_NOTICE].filter(Boolean).join(" · "));
    } catch (error) {
      session.error = errorText(error); session.failedSnapshot ??= pending?.snapshot ?? null;
      if (session === current) { saveError = session.error; failedSnapshot = session.failedSnapshot; }
      if (pending && !committing) {
        try { await invoke("desktop_target_cancel", { documentId: pending.request.documentId, requestId: pending.request.requestId }); session.targetPending = null; }
        catch { session.error += " · 요청 정리도 확인하지 못해 같은 요청을 유지해요"; if (session === current) saveError = session.error; }
      }
      throw error;
    } finally {
      savingSession = null; update();
      // 저장을 시작하며 멈춘 자동 기록을 되살려. 취소·실패 뒤에 입력이 없어도 미저장 내용을 기록해.
      if (sessions.includes(session)) { scheduleRecent(session); scheduleDraft(session); if (!session.draft) scheduleRecovery(session); }
    }
  };
  const saveElsewhere = async (session: DocumentSession) => {
    const pending = session.targetPending;
    if (!pending) return;
    try {
      const { request } = pending;
      const saved = pending.result ?? await invoke<DocumentTargetSaved | null>("desktop_target_status", { documentId: request.documentId, requestId: request.requestId });
      if (saved) {
        const result = validateTargetSaved(saved, request); pending.result = result;
        const abandoned = await invoke<DocumentTargetAbandoned>("desktop_target_abandon", { documentId: request.documentId, requestId: request.requestId, savedBufferVersion: result.savedBufferVersion });
        if (!abandoned || abandoned.requestId !== request.requestId || abandoned.targetPath !== result.targetPath || abandoned.preserved !== true) throw new Error("저장을 마무리하지 못했어요. 편집 중인 내용은 그대로예요");
        session.targetWarning = [session.targetWarning, `먼저 저장한 파일은 지우지 않았어요: ${result.targetPath}`, result.warning, result.adoptionError].filter(Boolean).join(" · ");
      } else {
        // status=null도 미전송을 단정하지 않아. native의 안전 취소 성공 후에만 예약을 해제해.
        await invoke("desktop_target_cancel", { documentId: request.documentId, requestId: request.requestId });
      }
      session.targetPending = null;
      await saveTarget(session);
    } catch (error) {
      session.error = [errorText(error), pending.result ? `저장된 파일: ${pending.result.targetPath}` : "저장 결과를 확인하지 못했어요. 편집 중인 내용은 그대로예요"].join(" · ");
      session.failedSnapshot ??= pending.snapshot;
      if (session === current) { saveError = session.error; failedSnapshot = session.failedSnapshot; }
      throw error;
    } finally { update(); }
  };
  const saveCurrent = async (): Promise<void> => { if (current) await saveSession(current); };
  // 자동 저장은 상태줄에 이미 보여서, 안내는 띄우지 않고 최근 작업 안내에만 남겨.
  const saveSession = async (session: DocumentSession, say = message): Promise<void> => {
    if (session.untitledId || session.targetPending) { await saveTarget(session); return; }
    if (sessionVersion(session) === session.savedVersion) {
      // 다른 이름 저장 실패 표시가 저장할 것이 없는 문서에 계속 남지 않게 해.
      session.error = null; session.failedSnapshot = null; if (session === current) { saveError = null; failedSnapshot = null; }
      message("저장할 변경 사항 없음"); return;
    }
    if (session.recovery) { if (!await storeRecovery(session)) throw new Error(session.recoveryError ?? "복구 사본을 남기지 못했어요. 편집 중인 내용은 그대로예요"); return; }
    const snapshot = session === current ? editor.snapshot() : snapshotOf(session.checkpoint.state, session.checkpoint.bom, session.checkpoint.version);
    const request: DesktopSaveRequest = { requestId: crypto.randomUUID(), documentId: session.ticket.documentId,
      editSessionId: session.editSessionId, bufferVersion: snapshot.version, expectedRevision: session.meta.revision, expectedUtf16Length: snapshot.utf16Length };
    let begun = false;
    savingSession = session; session.autoSaveSince = null; memoUnsavedSince.delete(session); session.error = null; if (session === current) saveError = null; update(); say(session.draft ? `${draftName(session.draft)} · 저장 중. 이후 입력은 다음 저장에 반영돼요.` : "문서 저장 중. 이후 입력은 미저장으로 남아요.");
    try {
      const begin = await invoke<DesktopSaveBegin>("desktop_save_begin", { request });
      begun = true;
      if (begin.requestId !== request.requestId || !Number.isSafeInteger(begin.nextSequence) || begin.nextSequence !== 0 && !begin.completed) throw new Error("저장 시작 응답의 순서가 달라요");
      let saved: DesktopSaved;
      if (begin.completed) saved = begin.completed;
      else {
        let sequence = 0, sent = 0;
        for (const text of snapshot.chunks) {
          if (!text.length) continue;
          if (text.length > DESKTOP_CHUNK_UTF16) throw new Error("저장할 내용이 한 번에 보낼 크기를 넘었어요");
          await invoke("desktop_save_chunk", { documentId: request.documentId, requestId: request.requestId, sequence, text });
          sequence++; sent += text.length;
        }
        if (sent !== request.expectedUtf16Length) throw new Error("저장할 내용의 길이가 달라요");
        saved = await invoke<DesktopSaved>("desktop_save_commit", { documentId: request.documentId, requestId: request.requestId });
      }
      validateSaved(saved, request);
      if (!sessions.includes(session)) throw new Error("저장하는 동안 문서가 닫혔어요");
      session.meta = { ...session.meta, revision: saved.revision, bytes: saved.bytes, encoding: saved.encoding ?? session.meta.encoding };
      session.savedVersion = saved.savedBufferVersion; void recordRecent(session);
      session.failedSnapshot = null; if (session === current) failedSnapshot = null;
      say(session.draft ? `${draftName(session.draft)} · 메모 저장됨` : isDirty() ? "저장 완료. 이후 변경 사항은 미저장 상태예요." : "저장됨");
      try {
        await invoke("desktop_save_ack", { documentId: request.documentId, requestId: saved.requestId, revision: saved.revision, savedBufferVersion: saved.savedBufferVersion });
        session.cleanupWarning = null;
      } catch (error) {
        session.cleanupWarning = `${session.draft ? "메모 저장" : "원본 저장"}은 성공했지만 저장 작업 자원 정리를 확인하지 못했어요: ${errorText(error)}. 메모나 원본 파일을 삭제하는 작업은 아니에요`;
      }
      if (sessionVersion(session) === session.savedVersion) { session.recoveryError = null; session.recoveryFailedSnapshot = null; }
      if (!await settleRecovery(session, request.documentId, session.recoveryEditSessionId, saved.savedBufferVersion)) message(`저장됨 · ${SETTLE_NOTICE}`);
    } catch (error) {
      session.failedSnapshot ??= snapshot; session.error = errorText(error);
      if (session === current) { failedSnapshot = session.failedSnapshot; saveError = session.error; }
      if (begun) {
        try { await invoke("desktop_save_cancel", { documentId: request.documentId, requestId: request.requestId }); }
        catch { message("저장을 정리하지 못했어요. 편집 중인 내용은 그대로예요"); }
      }
      throw error;
    } finally { savingSession = null; update(); }
  };
  const mayLeave = async (action: string): Promise<boolean> => {
    if (current?.targetPending) throw new Error("저장 결과를 확인한 뒤에 닫을 수 있어요. 편집 중인 내용은 그대로예요");
    if (!isDirty()) return true;
    // 자동 저장하는 메모는 묻지 않고 저장해. 저장하지 못하면 오류를 보여 주고, 다음에는 물어.
    if (current && autoSavesMemo(current)) { const version = editor.version; await saveSession(current, note); if (editor.version === version) return !isDirty(); message("저장 중 새 입력이 생겼어요. 현재 문서를 유지해요"); return false; }
    const choice = await confirmChanges(action);
    if (choice === "cancel") return false;
    if (choice === "discard") return true;
    const version = editor.version;
    await saveCurrent();
    // 저장 창을 취소했으면 saveTarget이 이미 안내했어. 그 안내를 덮지 않아.
    if (isDirty()) { if (editor.version !== version) message("저장 중 새 입력이 생겼어요. 현재 문서를 유지해요"); return false; }
    return true;
  };
  const release = (documentId: string) => invoke("desktop_release", { documentId });
  const loadTicket = async (initialTicket: DesktopReadTicket, draft: DraftRecord | null = null, recovery: RecoveryRecord | null = null, untitledId: string | null = null) => {
    untitledId ??= recovery?.sourceKind === "untitled" ? initialTicket.documentId : null;
    let ticket = initialTicket;
    const previous = current;
    const duplicate = sessions.find(session => session.ticket.path === ticket.path && (!recovery || !session.recovery || sameRecoverySnapshot(session, recovery)));
    if (duplicate) {
      await invoke("desktop_cancel_read", { documentId: ticket.documentId, readId: ticket.readId });
      if (duplicate.ticket.documentId !== ticket.documentId) await release(ticket.documentId);
      if (recovery && !duplicate.recovery) throw new Error("이 복구 사본이 다른 탭에 이미 열려 있어요");
      if (draft && duplicate.draft?.draftId !== draft.draftId) throw new Error("이 메모 경로가 일반 파일로 이미 열려 있어요. 기존 탭을 유지했어요. 저장 의미를 자동 변경하지 않아요");
      activate(duplicate); message("이미 열린 문서로 이동했어요"); return;
    }
    if (sessions.length >= MAX_OPEN_DOCUMENTS || sessions.length > 0 && (sessions.some(session => session.singleLarge) || sessions.reduce((sum, session) => sum + Math.max(session.meta.bytes, session === current ? editor.length * 2 : session.checkpoint.state.doc.length * 2), 0) + ticket.bytes * 2 > MAX_OPEN_BYTES)) {
      await invoke("desktop_cancel_read", { documentId: ticket.documentId, readId: ticket.readId });
      await release(ticket.documentId);
      throw new Error("문서는 12개, 모두 합쳐 약 64MB까지 열 수 있어요. 다른 탭을 닫고 다시 열어 주세요");
    }
    if (current) void recordRecent(current);
    remember();
    const beforeLoad = editor.checkpoint();
    let metadata: DesktopMeta | undefined, readDone = false;
    const chunks = async function* () {
      for (;;) {
        if (disposed) throw new Error("읽기를 취소했어요. 기존 본문을 유지해요");
        const chunk = await invoke<DesktopReadChunk>("desktop_read_chunk", { documentId: ticket.documentId, readId: ticket.readId });
        if (disposed) throw new Error("읽기를 취소했어요. 기존 본문을 유지해요");
        if (typeof chunk.text !== "string" || typeof chunk.done !== "boolean") throw new Error("파일 읽기 응답이 올바르지 않아요");
        if (chunk.done) {
          metadata = chunk.metadata;
          if (!metadata || metadata.documentId !== ticket.documentId || !metadata.revision || metadata.bom !== ticket.bom || metadata.bytes !== ticket.bytes) throw new Error("읽는 동안 파일이 바뀌었어요. 다시 열어 주세요");
          readDone = true;
        }
        if (chunk.text) yield chunk.text;
        if (chunk.done) return;
      }
    };
    loading = true; host.inert = true; host.setAttribute("aria-busy", "true"); stopSearch();
    // 금방 열리는 파일에서는 깜빡이지 않게 조금 기다렸다가 알려 줘.
    note(`${ticket.name} 불러오는 중`);
    const slowLoad = setTimeout(() => { if (loading && !disposed) showActivity(); }, 400);
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        metadata = undefined; readDone = false;
        try { await editor.load(chunks(), { name: ticket.name, bom: ticket.bom }); break; }
        catch (error) {
          const conflict = error !== null && typeof error === "object" && "kind" in error && error.kind === "conflict"
            && errorText(error).includes("읽는 동안 파일이 바뀌었어요")
            && ["stamp", "digest", "bom", "length", "descriptor", "target"].every(flag => new RegExp(`${flag}=(true|false)`).test(errorText(error)));
          if (attempt !== 0 || disposed || initialTicket.bytes > 8 * 1024 * 1024 || !conflict) throw error;
          const retry = await invoke<DesktopReadTicket>("desktop_retry_read", { documentId: initialTicket.documentId });
          if (!retry || retry.documentId !== initialTicket.documentId || retry.path !== initialTicket.path || typeof retry.readId !== "string" || !retry.readId || retry.readId === ticket.readId
            || !Number.isSafeInteger(retry.bytes) || retry.bytes < 0 || typeof retry.bom !== "boolean") throw new Error("다시 읽은 파일의 정보를 확인하지 못했어요");
          ticket = retry;
          if (disposed || ticket.bytes > 8 * 1024 * 1024) throw new Error("파일이 8MB를 넘거나 읽기를 취소해서 다시 읽지 않았어요. 필요하면 파일을 다시 열어 주세요");
          message("읽는 동안 파일이 바뀌어서 한 번 더 읽고 있어요");
        }
      }
      if (!metadata) throw new Error("파일 읽기 완료 정보가 없어요");
      current = { tempName: null, diskStamp: null, diskChanged: null, diskError: null, diskNoticeDirty: false, diskMissingDismissed: false, autoSaveSince: null, recoverySettledVersion: null, staleRecoverySessionIds: [], targetWarning: null, untitledInitialVersion: untitledId && !recovery ? editor.version : null, untitledId, bindingGeneration: 0, targetPending: null, ticket, meta: metadata, editSessionId: crypto.randomUUID(), savedVersion: untitledId ? -1 : editor.version, recentKey: null, positionWarning: null, copyNotice: null, copyError: null, copyFailedSnapshot: null, draft, recovery, storedRecovery: null, recoveryVersion: null, recoveryLastAt: 0, recoveryEditSessionId: crypto.randomUUID(), recoveryEpoch: 0, recoveryCancelledVersion: null, recoveryError: null, recoveryWarning: null, recoveryFailedSnapshot: null, singleLarge: Math.max(ticket.bytes * 2, editor.length * 2) > MAX_OPEN_BYTES, checkpoint: editor.checkpoint(), error: null, cleanupWarning: null, failedSnapshot: null };
      sessions.push(current);
      stopCount(); resetSearchCount();
      failedSnapshot = null;
      saveError = null;
      readerButton.checked = false; editor.setReader(false);
      refreshOutline();
      if (current.singleLarge) message(`${ticket.name}을 대형 단일 모드로 열었어요. 추가 탭은 이 문서를 닫은 뒤 열어 주세요`);
      else if (metadata.encoding === "cp949") message("CP949(한국어 Windows) 파일이에요. 저장해도 CP949로 저장해요. 글자가 이상하게 보이면 다른 인코딩일 수 있으니 저장하지 마세요");
      else if (/^\.env(?:\.|$)|\.env$/i.test(ticket.name)) message("비밀값이 들어 있을 수 있는 파일이에요. 저장하지 않은 편집은 복구 기록에도 남아요");
      else note(`${ticket.name}을 열었어요`);
    } catch (error) {
      current = previous; editor.restore(beforeLoad);
      if (!readDone) {
        try { await invoke("desktop_cancel_read", { documentId: ticket.documentId, readId: ticket.readId }); } catch { /* 기존 본문을 유지하고 host 오류를 표시해. */ }
      }
      if (previous?.ticket.documentId !== ticket.documentId) {
        try { await release(ticket.documentId); } catch { /* 실패한 새 문서 정리만 시도해. */ }
      }
      throw new Error(`${errorText(error)}. 기존 본문을 유지했어요. 필요하면 파일을 명시적으로 다시 열어 주세요`);
    } finally {
      clearTimeout(slowLoad); loading = false; host.setAttribute("aria-busy", "false"); update();
      // 읽는 동안 host를 inert로 막으면 초점이 풀려. 다른 곳을 고르지 않았으면 바로 이어서 쓸 수 있게 돌려줘.
      if (!document.activeElement || document.activeElement === document.body) focusEditor();
      if (current) scheduleRecent(current);
      if (fileSearchVisible) scheduleCount(0);
    }
  };
  const exclusive = async (action: () => Promise<void>, auto = false): Promise<void> => {
    if (pendingExit || activeExit && !preparingExit || held() || closing || disposed || draftDialog.open || recentClearDialog.open || recoveryDiscardDialog.open || trashDialog.open || reloadDialog.open || preferencesUi?.isOpen || preferencesUi?.busy) return;
    if (operation) { waiting?.done(); return new Promise(done => { waiting = { action, done }; }); }
    operation = true; autoSaving = auto; update();
    try { if (recoveryJob) { recoveryJob.cancelled = true; await recoveryJob.done; } await action(); } catch (error) { message(errorText(error)); }
    finally {
      operation = autoSaving = false; update(); void drainExit();
      const next = waiting; waiting = null;
      // 종료가 시작됐으면 exclusive가 거절해서 기다리던 동작은 버려져.
      if (next) void exclusive(next.action).then(next.done);
      if (pendingWake && !pendingExit && !activeExit && !closing && !disposed) void drainPending();
    }
  };
  // 여러 파일 열기가 종료 확인으로 멈추면, 그때까지 못 연 파일을 남은 파일까지 연 뒤에 알려 줘.
  let interruptedFailures: DesktopPickedFiles["rejected"] = [];
  const failureText = (failed: DesktopPickedFiles["rejected"]) =>
    `못 연 파일: ${failed.slice(0, 3).map(file => file.name).join(", ")}${failed.length > 3 ? ` 외 ${failed.length - 3}개` : ""}. 이유: ${[...new Set(failed.map(file => file.message))].slice(0, 2).join(" / ")}`;
  // 앱이 아예 받지 못한 파일(지원하지 않는 형식 등)의 안내야. 바로 뒤에 다른 파일이 열려도 묻히지 않게 잠깐 기억해.
  let openRefusal: { text: string; at: number } | null = null;
  const drainPending = async () => {
    if (!initialized || pendingExit || activeExit || draining || operation || closing || disposed || preferencesUi?.isOpen || preferencesUi?.busy) return;
    draining = true;
    let attempts = 0;
    const failed: DesktopPickedFiles["rejected"] = [];
    try {
      let hadPending: boolean;
      const consumed = new Set<string>();
      do {
        pendingWake = false; hadPending = false;
        await exclusive(async () => {
          try {
            const pending = await invoke<DesktopPendingOpen | null>("desktop_pending_open");
            if (!pending || consumed.has(pending.requestId)) return;
            consumed.add(pending.requestId); attempts++; hadPending = true;
            try { await loadTicket(await invoke<DesktopReadTicket>("desktop_open_pending", { requestId: pending.requestId })); }
            catch (error) { failed.push({ name: pending.name, message: errorText(error) }); message(errorText(error)); }
          } catch (error) { message(errorText(error)); }
        });
      } while (attempts < 32 && (hadPending || pendingWake) && !pendingExit && !activeExit && !closing && !disposed);
    } finally { draining = false; }
    if (disposed) return;
    // 뒤이어 열린 파일의 안내가 앞선 실패를 덮지 않게, 다 연 뒤에 못 연 파일을 모아 다시 알려.
    const rejected = [...interruptedFailures, ...failed];
    if (pendingExit || activeExit || closing) { interruptedFailures = rejected; return; }
    interruptedFailures = [];
    const refused = attempts > 0 && openRefusal && Date.now() - openRefusal.at < 5000 ? openRefusal.text : "";
    if (attempts > 0) openRefusal = null;
    if (refused || rejected.length > 1 || rejected.length && (attempts > 1 || !failed.length)) message([refused, rejected.length ? failureText(rejected) : ""].filter(Boolean).join(" "));
  };
  el<HTMLButtonElement>('[data-action="compare"]').onclick = () => {
    const focus = document.activeElement as HTMLElement | null;
    void exclusive(async () => {
    const source = current; if (!source || source.draft || source.recovery) return;
    const state = editor.checkpoint().state, version = editor.version;
    stopSearch();
    await comparison.open({ documentId: source.ticket.documentId, doc: state.doc,
      valid: () => !disposed && current === source && editor.version === version && !pendingExit && !activeExit });
    }).finally(() => { if (!disposed && !pendingExit && !activeExit && !closing && focus?.isConnected) focus.focus(); });
  };
  const pickFile = () => exclusive(async () => {
    const picked = await invoke<DesktopPickedFiles | null>("desktop_pick_files");
    if (!picked) return;
    const total = picked.pending.length + picked.rejected.length, failed = [...picked.rejected];
    for (const pending of picked.pending) {
      // 종료가 시작되면 멈춰. 남은 파일은 대기열에 있어서 종료를 취소하면 이어서 열어.
      if (disposed || closing || pendingExit || activeExit) { pendingWake = true; interruptedFailures = failed; return; }
      try { await loadTicket(await invoke<DesktopReadTicket>("desktop_open_pending", { requestId: pending.requestId })); }
      catch (error) { failed.push({ name: pending.name, message: errorText(error) }); }
    }
    if (total === 1) { if (failed.length) throw new Error(failed[0].message); return; }
    if (!failed.length) { note(`파일 ${total}개를 열었어요`); return; }
    message(`파일 ${total}개 중 ${total - failed.length}개를 열었어요. ${failureText(failed)}`);
  });
  const cancelExit = async () => {
    const round = activeExit ?? pendingExit;
    if (!round) return;
    try { await invoke("desktop_exit_cancel", { roundId: round.roundId }); }
    catch (error) { message(`종료 취소 요청 실패: ${errorText(error)}. 다시 취소할 수 있어요`); }
  };
  const drainExit = async () => {
    if (!initialized || !pendingExit || activeExit || preparingExit || operation || loading || disposed || recoveryJob || preferencesUi?.busy || preferencesUi?.isOpen || draftDialog.open || recentClearDialog.open || recoveryDiscardDialog.open || trashDialog.open || reloadDialog.open || dialog.open) return;
    const round = pendingExit; pendingExit = null; activeExit = round; preparingExit = true;
    await exclusive(async () => {
      const original = current, approved = new Map<DocumentSession, number>();
      try {
        remember();
        for (const session of sessions) {
          if (activeExit !== round) return;
          activate(session);
          if (!await mayLeave(round.intent === "app" ? "앱을 종료할까요" : "이 창을 닫을까요")) { await cancelExit(); return; }
          if (activeExit !== round) return;
          approved.set(session, sessionVersion(session));
        }
        if (original) activate(original);
        for (const session of sessions) await recordRecent(session);
        if (activeExit !== round || disposed) return;
        closing = true; stopSearch(); editor.setInteractionSuspended(true); update();
        if (approved.size !== sessions.length || sessions.some(session => approved.get(session) !== sessionVersion(session))) {
          message("확인 뒤 입력이 바뀌었어요. 종료를 취소하고 다시 확인해 주세요"); await cancelExit(); return;
        }
        await invoke("desktop_exit_ready", { roundId: round.roundId });
      } catch (error) {
        message(`종료 준비 실패: ${errorText(error)}`); await cancelExit();
      } finally {
        // host의 취소 이벤트가 오기 전에는 잠금을 임의 승인/해제하지 않아.
        if (!closing && original && sessions.includes(original)) activate(original);
      }
    });
    preparingExit = false; void drainExit();
  };
  const requestExit = async () => {
    if (disposed || activeExit || pendingExit) return;
    try { await invoke("desktop_request_exit", { intent: "window" }); }
    catch (error) { message(`종료 요청 실패: ${errorText(error)}`); }
  };
  const prepareExit = (round: ExitRound) => {
    if (!round || retiredExitRounds.has(round.roundId) || typeof round.roundId !== "string" || !round.roundId || !["window", "app"].includes(round.intent) || disposed) return;
    if (activeExit || pendingExit) return;
    pendingExit = round; comparison.close(); quickOpen.close(); tabSearch.close(); folderPicker.close(); if (folderDialog.open) folderDialog.close(); notesImport.close(); stopSearch();
    for (const session of draftTimers.keys()) cancelDraftTimer(session);
    for (const session of recoveryTimers.keys()) cancelRecoveryTimer(session);
    if (!preferencesUi?.busy) preferencesUi?.cancel();
    update(); void drainExit();
  };
  for (const modal of [draftDialog, recentClearDialog, recoveryDiscardDialog, trashDialog, reloadDialog]) modal.addEventListener("close", () => queueMicrotask(() => { void drainExit(); }));
  el<HTMLButtonElement>('[data-action="cancel-exit"]').onclick = () => { void cancelExit(); };
  el<HTMLButtonElement>('[data-action="new-window"]').onclick = () => { void exclusive(async () => {
    await invoke("desktop_new_window"); message("새 창을 열었어요");
  }); };
  const followReaderLink = (href: string, version: number) => {
    if (!current || disposed || version !== editor.version || !safeReaderHref(href)) { message("문서 또는 링크가 바뀌었어요. 다시 선택해 주세요"); return; }
    if (/^(?:https?:|mailto:)/i.test(href)) { message("외부 주소는 자동으로 열지 않아요. 외부 브라우저 실행은 지원하지 않아요"); return; }
    if (href.startsWith("#")) { message("읽기 화면의 내부 anchor 이동은 아직 지원하지 않아요"); return; }
    message("문서 연결 열기는 준비 중이에요. 파일 열기로 원하는 문서를 선택해 주세요");
  };

  const cancelDraftTimer = (session: DocumentSession) => {
    const pending = draftTimers.get(session); if (pending) clearTimeout(pending.timer); draftTimers.delete(session);
  };
  const sessionVersion = (session: DocumentSession) => session === current ? editor.version : session.checkpoint.version;
  // 입력이 이어지는 중의 자동 기록은 한글 조합이 끝난 직후에 해.
  const afterComposition = new Map<DocumentSession, () => void>();
  const autoSaveBusy = () => pendingExit || activeExit || operation || closing || recoveryJob || preferencesUi?.isOpen || preferencesUi?.busy || dialog.open || draftDialog.open || recentClearDialog.open || recoveryDiscardDialog.open || trashDialog.open || reloadDialog.open;
  const autoSaveLimit = (session: DocumentSession) => Math.max(0, (session.autoSaveSince ??= Date.now()) + AUTO_SAVE_LIMIT_MS - Date.now());
  // 메모 폴더에 저장된 문서만 자동으로 저장해. 외부 변경이나 저장 실패가 풀리기 전에는 덮지 않게 멈춰.
  const memoUnsavedSince = new WeakMap<DocumentSession, number>();
  const autoSavesMemo = (session: DocumentSession) => !!preferencesUi?.memoAutoSave && diskEligible(session) && memoNameOf(session) !== null && !session.diskChanged && session.error === null;
  const autoSaves = (session: DocumentSession) => !!session.draft || autoSavesMemo(session);
  const memoSaveLimit = (session: DocumentSession) => {
    const since = memoUnsavedSince.get(session) ?? Date.now(); memoUnsavedSince.set(session, since);
    return Math.max(0, since + AUTO_SAVE_LIMIT_MS - Date.now());
  };
  const scheduleDraft = (session: DocumentSession, retryDelay?: number) => {
    if (disposed || pendingExit || activeExit || !autoSaves(session) || session.targetPending || !sessions.includes(session) || sessionVersion(session) === session.savedVersion) return;
    const version = sessionVersion(session), idle = 2000, limit = session.draft ? autoSaveLimit(session) : memoSaveLimit(session);
    if (retryDelay === undefined && draftTimers.get(session)?.version === version) return;
    cancelDraftTimer(session);
    const timer = setTimeout(() => {
      draftTimers.delete(session);
      if (retryDelay === undefined && limit < idle && composing && session === current) {
        afterComposition.set(session, () => saveDraftNow(session)); scheduleDraft(session, idle - limit); return;
      }
      saveDraftNow(session);
    }, retryDelay ?? Math.min(idle, limit));
    draftTimers.set(session, { timer, version });
  };
  const saveDraftNow = (session: DocumentSession) => {
    if (disposed || !autoSaves(session) || !sessions.includes(session) || sessionVersion(session) === session.savedVersion) return;
    if (autoSaveBusy()) { scheduleDraft(session, 250); return; }
    void exclusive(async () => {
      try {
        if (session.draft) { await saveSession(session); return; }
        // 다른 프로그램이 바꾼 것을 아직 모르는 채로 저장해도 host가 revision을 비교해 거부하고, 여기서 저장 실패로 알려.
        if (autoSavesMemo(session)) await saveSession(session, note);
      } catch (error) { throw session === current ? error : new Error(`${sessionName(session)} · ${errorText(error)}`); }
    }, true);
  };
  const notesUi = createDesktopNotes({ parent: el<HTMLElement>("[data-drafts]"),
    onOpen: draft => {
      if (!initialized || disposed) return;
      void exclusive(async () => {
        const existing = sessions.find(session => session.draft?.draftId === draft.draftId);
        if (existing) { activate(existing); return; }
        const opened = await invoke<DraftOpen>("draft_open", { draftId: draft.draftId }); await loadTicket(opened.ticket, opened.draft);
      });
    },
    onInsertLink: draft => {
      if (!initialized || disposed) return;
      void exclusive(async () => {
        if (!current || documentKindOf(current.ticket.name) !== "md") { message("메모 링크 삽입은 현재 Markdown 원문에서만 가능해요. 다른 형식은 그대로 유지해요"); return; }
        if (!/^[A-Za-z0-9-]{1,128}$/.test(draft.draftId) || !drafts.some(item => item.draftId === draft.draftId)) throw new Error("알려진 메모 ID가 아니에요");
        const label = draftName(draft).replace(/[\\`*_{}\[\]()<>!#|&~]/g, "\\$&").replace(/[\r\n]/g, " ");
        readerButton.checked = false; editor.setReader(false); editor.paste({ plain: `[${label}](noteweave:note/${draft.draftId})` });
      });
    },
  });
  const refreshDrafts = async () => {
    const notice = el<HTMLElement>("[data-draft-notice]");
    try {
      const records = await invoke<DraftRecord[]>("draft_list");
      if (disposed) return;
      drafts = records; draftsMetadataEpoch++;
      for (const session of sessions) if (session.draft) { const latest = drafts.find(d => d.draftId === session.draft!.draftId); if (latest) session.draft = latest; }
      notesUi.setNotes(drafts); notice.textContent = "";
      el<HTMLElement>("[data-legacy-drafts]").hidden = drafts.length === 0;
    } catch (error) { if (!disposed) { notice.textContent = `이전 앱 메모 목록 오류: ${errorText(error)}`; el<HTMLElement>("[data-legacy-drafts]").hidden = false; } }
  };
  el<HTMLButtonElement>('[data-action="refresh-drafts"]').onclick = () => { void exclusive(refreshDrafts); };
  let memoListing: MemoListing = { root: "", entries: [], folders: [], truncated: false };
  let trashTarget: MemoEntry | null = null;
  const memoNotice = el<HTMLElement>("[data-memo-notice]"), memoWhere = el<HTMLElement>("[data-memo-where]"), memoPlace = el<HTMLElement>("[data-memo-place]");
  const memoPath = (entry: Pick<MemoEntry, "name">) => memoListing.root ? `${memoListing.root}/${entry.name}` : "";
  const openMemoSession = (entry: Pick<MemoEntry, "name">) => sessions.find(session => !session.untitledId && !session.recovery && session.ticket.path === memoPath(entry));
  const showMemoPlace = () => {
    const title = memoPlace.querySelector("h2")!, home = /\/Documents\/(NoteWeave)$/.exec(memoListing.root);
    title.textContent = home ? `문서 › ${folderLabel(home[1])}` : folderLabel(memoFileName(memoListing.root)) || "메모 폴더"; title.title = memoListing.root;
  };
  const syncActiveMemo = () => {
    const prefix = memoListing.root ? `${memoListing.root}/` : null;
    const path = current && !current.untitledId && !current.recovery ? current.ticket.path : "", inside = !!prefix && path.startsWith(prefix);
    memosUi.setActive(inside ? path.slice(prefix.length) : null);
    // 지금 문서가 목록에 없으면 이유를 적어. 탭마다 읽어 주면 시끄러워서 role은 두지 않아.
    const where = !current || inside ? "이 폴더에 저장한 파일이 모여 있어요" : current.recovery ? "지금 문서는 복구 사본이에요" : current.untitledId ? "⌘S로 여기에 저장하면 목록에 나와요" : "지금 문서는 다른 폴더에 있어요";
    if (memoWhere.textContent !== where) memoWhere.textContent = where;
  };
  /** 메모 폴더 안에 저장된 문서의 상대 이름이야. 저장 전·복구·앱 메모는 null이야. */
  const memoNameOf = (session: DocumentSession) => {
    const prefix = `${memoListing.root}/`;
    return memoListing.root && !session.untitledId && !session.recovery && !session.draft && session.ticket.path.startsWith(prefix) ? session.ticket.path.slice(prefix.length) : null;
  };
  let memoListEpoch = 0;
  let memoListTimer: ReturnType<typeof setTimeout> | undefined;
  const refreshMemos = async () => {
    if (disposed) return;
    const epoch = ++memoListEpoch;
    clearTimeout(memoListTimer);
    memosUi.setLoading("reading");
    if (navigator.platform.startsWith("Mac")) {
      memoListTimer = setTimeout(() => {
        if (!disposed && epoch === memoListEpoch) memosUi.setLoading("waiting");
      }, 3000);
    }
    try {
      const listing = await invoke<MemoListing>("memo_list");
      if (disposed || epoch !== memoListEpoch) return;
      memoListing = listing; showMemoPlace(); memoNotice.textContent = listing.pinsError ?? ""; memosUi.setListing(listing); syncActiveMemo(); quickOpen.refresh();
    } catch (error) { if (!disposed && epoch === memoListEpoch) memoNotice.textContent = `메모 목록을 읽지 못했어요: ${errorText(error)}`; }
    finally {
      if (!disposed && epoch === memoListEpoch) {
        clearTimeout(memoListTimer);
        memosUi.setLoading(null);
      }
    }
  };
  const showMemo = async (entry: Pick<MemoEntry, "name">) => {
    const existing = openMemoSession(entry);
    if (existing) { activate(existing); return; }
    await loadTicket(await invoke<DesktopReadTicket>("memo_open", { name: entry.name }));
  };
  const openMemo = (entry: MemoEntry) => {
    if (!initialized || disposed) return;
    void exclusive(() => showMemo(entry));
  };
  const MAX_MEMO_IMAGE_BYTES = 32 * 1024 * 1024;
  // 이미지와 첨부는 메모 폴더에 저장된 문서에서만 다뤄. 그 밖의 문서는 지금까지처럼 편집기가 처리해.
  const memoDocumentId = () => current && memoNameOf(current) !== null ? current.ticket.documentId : null;
  const loadMemoImage = async (reference: string): Promise<Blob | null> => {
    const documentId = memoDocumentId();
    if (documentId === null) return null;
    try { return new Blob([await invoke<ArrayBuffer>("memo_image", { documentId, reference })]); }
    catch (error) { throw new Error(errorText(error)); }
  };
  const storeMemoImage = async (file: Blob): Promise<string | null> => {
    const documentId = memoDocumentId();
    if (documentId === null) return null;
    if (file.size > MAX_MEMO_IMAGE_BYTES) throw new Error("이미지가 32MB를 넘어요");
    const bytes = new Uint8Array(await file.arrayBuffer());
    // 명령 인자는 JSON이라 base64로 보내. 한꺼번에 넘기면 인자 수 한도에 걸려서 나눠서 바꿔.
    let binary = "";
    for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
    try { return (await invoke<{ reference: string }>("memo_attach_image", { documentId, data: btoa(binary) })).reference; }
    catch (error) { throw new Error(errorText(error)); }
  };
  const revealAttachment = (reference: string) => {
    const documentId = memoDocumentId();
    if (documentId === null) { message("메모 폴더에 저장한 문서의 첨부만 Finder에서 보여 줄 수 있어요"); return; }
    void invoke("memo_reveal_attachment", { documentId, reference }).catch(error => message(`첨부 파일을 보여 주지 못했어요: ${errorText(error)}`));
  };
  // host가 결과를 여기서 끊어(memo_search.rs의 MAX_HITS). 목록이 덜 읽힌 것은 검색어를 좁혀도 나오지 않아서 구분해.
  const MEMO_SEARCH_LIMIT = 500;
  const searchMemos = async (needle: string, signal: AbortSignal) => {
    const requestId = crypto.randomUUID();
    // 취소하지 못해도 이 결과는 쓰지 않아. host는 찾기를 끝까지 하고 끝나.
    const cancel = () => { void invoke("memo_search_cancel", { requestId }).catch(() => {}); };
    signal.addEventListener("abort", cancel, { once: true });
    let result: MemoSearchResult;
    try { result = await invoke<MemoSearchResult>("memo_search", { requestId, query: needle }); }
    finally { signal.removeEventListener("abort", cancel); }
    // 저장하지 않은 문서는 디스크가 아니라 지금 편집 중인 내용으로 판정해.
    const edited = new Map<string, MemoHit | null>();
    for (const session of sessions) {
      const name = memoNameOf(session);
      if (name === null || !sessionDirty(session)) continue;
      const doc = (session === current ? editor.checkpoint() : session.checkpoint).state.doc;
      const titleMatched = findInLine(memoTitle({ name, kind: documentKindOf(name) }), foldMemoText(needle)).length > 0;
      const hit = searchMemoBuffer(doc, name, needle);
      edited.set(name, hit ? { ...hit, titleMatched } : titleMatched ? { name, titleMatched, line: 0, column: 0, excerpt: "", matchFrom: 0, matchTo: 0, count: 0 } : null);
    }
    const unsaved = [...edited.values()].filter((hit): hit is MemoHit => hit !== null);
    return { hits: [...unsaved, ...result.hits.filter(hit => !edited.has(hit.name))],
      notice: [result.complete || result.hits.length < MEMO_SEARCH_LIMIT ? "" : `먼저 찾은 ${result.hits.length.toLocaleString()}개만 보여요. 검색어를 더 적어서 좁혀 주세요`, result.skippedFiles ? `읽지 못한 파일 ${result.skippedFiles.toLocaleString()}개에서는 찾지 못했어요` : "",
        memoListing.skippedFolders?.length ? `읽지 못한 폴더에서는 찾지 못했어요: ${memoListing.skippedFolders.map(folderLabel).join(", ")}` : ""].filter(Boolean).join(". ") };
  };
  const openMemoHit = (hit: MemoHit, needle: string) => {
    if (!initialized || disposed) return;
    void exclusive(async () => {
      await showMemo(hit);
      const doc = editor.checkpoint().state.doc, found = locateMemoHit(doc, hit, needle);
      if (!found || !editor.selectRange(found.from, found.to, editor.version)) { message("그 사이 문서가 바뀌어서 찾은 자리로 가지 못했어요. 다시 찾아 주세요"); return; }
      // 이어서 ⌘G로 찾을 수 있게 넘겨. 문서 안 찾기는 대소문자를 구분해서 본문에 적힌 그대로 넣어.
      stopSearch(); readerButton.checked = false; fileSearchVisible = true; query.value = doc.sliceString(found.from, found.to); resetSearchCount(); scheduleCount(0);
    }).then(focusEditor);
  };
  const focusEditor = () => { if (!disposed && current && !host.inert && !root.querySelector("dialog[open]")) editor.focus(); };
  const folderOf = (path: string) => path.slice(0, path.lastIndexOf("/")).replace(/^\/Users\/[^/]+/, "~") || "/";
  // 이름으로 열기: 열린 탭, 메모 폴더, 최근 문서를 한 번에 찾아. 같은 파일은 먼저 나온 묶음에만 보여.
  const QUICK_OPEN_LIMIT = 50;
  const quickOpen = createDesktopPicker({ parent: root, name: "quick-open", title: "이름으로 열기", placeholder: "탭 · 메모 · 최근 문서 이름", delay: 0,
    search: needle => {
      const paths = new Set(sessions.filter(session => !session.untitledId && !session.recovery).map(session => session.ticket.path));
      const memos = memoListing.entries.filter(entry => !paths.has(memoPath(entry)));
      for (const entry of memos) paths.add(memoPath(entry));
      const groups: (PickerRow & { name: string })[][] = [
        // 검색어가 없을 때 지금 보는 탭은 갈 곳이 아니라서 빼.
        sessions.filter(session => needle.trim() || session !== current).map(session => ({ key: `tab:${session.ticket.documentId}`, group: "열린 탭", kind: documentFormatOf(session.ticket.name), name: sessionName(session), title: sessionName(session),
          detail: session.untitledId ? "저장 전" : session.draft ? "앱 문서" : session === current ? "보는 중" : folderOf(session.ticket.path), hint: session.untitledId || session.draft ? undefined : session.ticket.path })),
        memos.map(entry => ({ key: `memo:${entry.name}`, group: "메모", kind: documentFormatOf(entry.name), name: entry.name, title: memoFileName(entry.name), detail: [memoFolder(entry.name) && folderLabel(memoFolder(entry.name)), entry.pinned ? "고정" : "", relativeTime(entry.modifiedAtMs)].filter(Boolean).join(" · "), hint: entry.name })),
        recentRecords.filter(record => !paths.has(record.path)).map(record => ({ key: `recent:${record.recentId}`, group: "최근 문서", kind: documentFormatOf(record.name), name: record.name, title: record.name, detail: folderOf(record.path), hint: record.path })),
      ];
      const ranked = groups.map(rows => rows.map(row => ({ row, score: nameScore(row.name, needle) })).filter((item): item is { row: typeof item.row; score: number } => item.score !== null).sort((a, b) => a.score - b.score))
        .filter(rows => rows.length).sort((a, b) => a[0].score - b[0].score).flat().map(item => item.row);
      const notice = !ranked.length ? needle.trim() ? "맞는 이름이 없어요" : "열 수 있는 다른 문서가 없어요"
        : [ranked.length > QUICK_OPEN_LIMIT ? `${ranked.length.toLocaleString()}개 중 ${QUICK_OPEN_LIMIT}개만 보여요. 이름을 더 적어서 좁혀 주세요` : "", memoListing.truncated ? "메모가 많아서 일부는 찾지 못할 수 있어요" : ""].filter(Boolean).join(" · ");
      return { rows: ranked.slice(0, QUICK_OPEN_LIMIT), notice };
    },
    pick: key => {
      const kind = key.slice(0, key.indexOf(":")), id = key.slice(kind.length + 1);
      if (kind === "recent") { openRecent(id); return; }
      if (kind === "memo") { const entry = memoListing.entries.find(item => item.name === id); if (entry) openMemo(entry); return; }
      const session = sessions.find(item => item.ticket.documentId === id);
      if (session) void exclusive(async () => activate(session)).then(focusEditor);
    },
    closed: update,
  });
  // 열린 탭에서 찾기: 디스크가 아니라 지금 편집 중인 내용에서 찾아.
  let tabHits = new Map<string, BufferSearchHit>();
  const tabSearch = createDesktopPicker({ parent: root, name: "search-tabs", title: "열린 탭에서 찾기", placeholder: "열린 탭의 글에서 찾기", delay: 150,
    search: async (needle, signal) => {
      tabHits = new Map();
      if (!needle) return { rows: [], notice: "저장하지 않은 내용도 함께 찾아요" };
      const labels = new Map<string, string>(), used = new Map<string, number>();
      const buffers = sessions.map(session => {
        const { state, version } = session === current ? editor.checkpoint() : session.checkpoint, name = sessionName(session), count = (used.get(name) ?? 0) + 1;
        used.set(name, count); labels.set(session.ticket.documentId, count > 1 ? `${name} (${count})` : name);
        return { documentId: session.ticket.documentId, bufferVersion: version, name, path: null, draftId: null, recovery: !!session.recovery, doc: state.doc };
      });
      const result = await searchBuffers(buffers, needle, { signal });
      const rows = result.hits.map((hit): PickerRow => {
        const doc = buffers.find(buffer => buffer.documentId === hit.documentId)!.doc, line = doc.lineAt(hit.from), key = `${hit.documentId}:${hit.from}`;
        const start = Math.max(line.from, hit.from - 30), lead = doc.sliceString(start, hit.from), before = `${start > line.from ? "…" : ""}${start > line.from ? lead : lead.trimStart()}`;
        const found = doc.sliceString(hit.from, hit.to), after = doc.sliceString(hit.to, Math.min(line.to, hit.to + 120));
        tabHits.set(key, hit);
        return { key, group: labels.get(hit.documentId)!, title: `${line.number.toLocaleString()}줄`, detail: before + found + after, mark: { from: before.length, to: before.length + found.length } };
      });
      return { rows, notice: !result.complete ? `먼저 찾은 ${rows.length.toLocaleString()}곳만 보여요. 검색어를 더 적어서 좁혀 주세요` : rows.length ? `${new Set(result.hits.map(hit => hit.documentId)).size}개 탭에서 ${rows.length.toLocaleString()}곳` : noMatch(needle) };
    },
    pick: (key, needle) => {
      const hit = tabHits.get(key), session = hit && sessions.find(item => item.ticket.documentId === hit.documentId);
      if (!hit || !session) return;
      void exclusive(async () => {
        activate(session);
        if (!editor.selectRange(hit.from, hit.to, hit.bufferVersion)) { message("그 사이 문서가 바뀌었어요. 다시 찾아 주세요"); return; }
        // 이어서 ⌘G로 같은 말을 계속 찾을 수 있게 검색어를 넘겨.
        readerButton.checked = false; query.value = needle; resetSearchCount(); scheduleCount(0);
      }).then(focusEditor);
    },
    closed: update,
  });
  // 메모를 옮길 폴더 고르기: 있는 폴더를 고르거나, 없는 이름을 적으면 새로 만들어 옮겨.
  let moveTarget: MemoEntry | null = null;
  // 옮기거나 이름을 바꾸면 host가 최근 기록의 경로도 바꿔. 이 창의 최근 목록과 닫은 탭도 새 경로를 따라가게 해.
  const followMoved = async (from: string, to: string): Promise<string> => {
    const [oldPath, newPath] = [from, to].map(name => memoPath({ name }));
    const stale = () => recentRecords.some(record => record.path === oldPath);
    // 다른 문서의 위치 기록과 겹치면 받은 목록을 버려서 한 번 더 읽어.
    for (let attempt = 0; attempt < 2 && !disposed && stale(); attempt++) await refreshRecents();
    const record = recentRecords.find(item => item.path === newPath);
    for (let index = closedTabs.length - 1; index >= 0; index--) {
      if (closedTabs[index].path !== oldPath) continue;
      if (record) closedTabs[index] = { recentId: record.recentId, name: record.name, path: record.path }; else closedTabs.splice(index, 1);
    }
    update();
    return stale() ? "최근 문서에는 옛 위치가 남아 있어요" : "";
  };
  const moveMemo = async (entry: MemoEntry, folder: string, create = false) => {
    if (openMemoSession(entry)) { message("열려 있는 메모는 탭을 닫은 뒤 옮겨 주세요"); return; }
    try {
      const target = create ? (await invoke<{ folder: string }>("memo_create_folder", { name: folder })).folder : folder;
      const moved = await invoke<MemoMoved>("memo_move", { name: entry.name, folder: target });
      message([`${memoTitle(entry)} · ${target ? `${folderLabel(target)} 폴더로` : "맨 위로"} 옮겼어요`, moved.notice, await followMoved(entry.name, moved.name)].filter(Boolean).join(". "));
      if (target) memosUi.openFolder(target);
    } catch (error) { message(`메모를 옮기지 못했어요: ${errorText(error)}`); }
    await refreshMemos();
  };
  const folderPicker = createDesktopPicker({ parent: root, name: "move-memo", title: "폴더로 옮기기", placeholder: "폴더 이름", delay: 0,
    search: needle => {
      const here = moveTarget ? memoFolder(moveTarget.name) : "", name = needle.trim();
      const rows: PickerRow[] = here && !name ? [{ key: "to:", group: "폴더", title: "맨 위로", detail: "어느 폴더에도 넣지 않아요" }] : [];
      rows.push(...memoListing.folders.map(folder => ({ folder, score: nameScore(folder, needle) })).filter((item): item is { folder: string; score: number } => item.score !== null && item.folder !== here)
        .sort((a, b) => a.score - b.score || a.folder.localeCompare(b.folder, "ko", { numeric: true })).map(({ folder }): PickerRow => ({ key: `to:${folder}`, group: "폴더", icon: "folder", title: folderLabel(folder), detail: "" })));
      if (name && !memoListing.folders.some(folder => foldMemoText(folder) === foldMemoText(name))) rows.push({ key: `new:${name}`, group: "새 폴더", icon: "plus", title: `‘${name}’ 만들고 옮기기`, detail: "" });
      const what = moveTarget ? `‘${memoTitle(moveTarget)}’ 메모를 옮길 폴더를 골라 주세요` : "";
      if (name && foldMemoText(name) === foldMemoText(here)) return { rows, notice: "이미 이 폴더에 있어요" };
      return { rows, notice: rows.length && memoListing.folders.length ? `${what}. 없는 이름을 적으면 새로 만들어요` : rows.length ? what : "아직 폴더가 없어요. 이름을 적으면 새로 만들어서 옮겨요" };
    },
    pick: key => { const entry = moveTarget; if (entry) void moveMemo(entry, key.slice(key.indexOf(":") + 1), key.startsWith("new:")); },
    closed: update,
  });
  const folderDialog = el<HTMLDialogElement>("[data-folder-dialog]"), folderName = el<HTMLInputElement>('[name="folder-name"]'), folderParent = el<HTMLSelectElement>('[name="folder-parent"]'), folderError = el<HTMLElement>("[data-folder-error]");
  const openNewFolder = () => {
    if (!canOpenPicker()) return;
    folderName.value = ""; folderError.textContent = "";
    folderParent.replaceChildren(...["", ...memoListing.folders].map(folder => { const option = document.createElement("option"); option.value = folder; option.textContent = folder ? folderLabel(folder) : "메모 폴더 맨 위"; return option; }));
    el<HTMLElement>("[data-folder-parent]").hidden = !memoListing.folders.length;
    folderDialog.showModal(); folderName.focus();
  };
  folderDialog.querySelector("form")!.onsubmit = event => {
    event.preventDefault();
    const name = folderName.value.trim(), submit = folderDialog.querySelector<HTMLButtonElement>('button[value="apply"]')!;
    if (!name || submit.disabled) return;
    submit.disabled = true; folderError.textContent = "";
    void (async () => {
      try {
        const { folder } = await invoke<{ folder: string }>("memo_create_folder", { name: folderParent.value ? `${folderParent.value}/${name}` : name });
        folderDialog.close(); await refreshMemos(); memosUi.openFolder(folder); message(`${folderLabel(folder)} 폴더를 만들었어요`);
      } catch (error) { folderError.textContent = `폴더를 만들지 못했어요: ${errorText(error)}`; folderName.focus(); }
      finally { submit.disabled = false; }
    })();
  };
  el<HTMLButtonElement>('[data-action="cancel-folder"]').onclick = () => folderDialog.close();
  el<HTMLButtonElement>('[data-action="new-folder"]').onclick = el<HTMLButtonElement>('[data-action="list-new-folder"]').onclick = openNewFolder;
  const canOpenPicker = () => initialized && !held() && !loading && !closing && !disposed && !pendingExit && !activeExit && !root.querySelector("dialog[open]") && !preferencesUi?.isOpen && !preferencesUi?.busy;
  const openQuickOpen = () => { if (canOpenPicker()) quickOpen.open(""); };
  const openTabSearch = () => { if (canOpenPicker() && current) tabSearch.open((readerButton.checked ? null : editor.selectedText(256)) ?? (query.value.slice(0, 256) || undefined)); };
  // 편집 메뉴: 한 번 실행한 것은 ⌘Z 한 번으로 되돌아가.
  let sqlFormatter: Promise<SqlFormatter> | null = null;
  const formatSql = async () => {
    const session = current, version = editor.version;
    let format: SqlFormatter;
    try { format = await (sqlFormatter ??= loadSqlFormatter()); }
    catch (error) { sqlFormatter = null; message(`SQL 정리 기능을 불러오지 못했어요: ${errorText(error)}`); return; }
    if (disposed || current !== session || editor.version !== version || held() || closing || pendingExit || activeExit) { message("그 사이 문서가 바뀌어서 정리하지 않았어요. 다시 눌러 주세요"); return; }
    message(editor.edit(state => formatSqlEdit(state, format)));
  };
  const moveList = (state: EditorState, direction: -1 | 1): TextEdit => {
    const result = moveListItem(state, direction), change = result.changes as { from: number; to: number } | undefined;
    return change && mixedEolIn(state.field(eolField), change.from, change.to) ? { notice: "줄 끝 방식이 섞인 목록이라 옮기지 않았어요" } : result;
  };
  const runEdit = (command: string) => {
    if (!current || !canOpenPicker()) return;
    if (command === "sql") { void formatSql().then(focusEditor); return; }
    if (command === "json" || command === "json-line") {
      message(editor.edit(state => mixedEolIn(state.field(eolField), 0, state.doc.length) ? { notice: "줄 끝 방식이 섞인 문서라 정리하지 않았어요" } : respaceJson(state, command === "json-line")));
      focusEditor(); return;
    }
    message(editor.edit((state, kind): TextEdit => command === "tidy" ? tidyWhitespace(state, kind) : command === "dedupe" ? removeDuplicateLines(state)
      : command === "table-align" ? alignTable(state) : command === "table-row" ? addTableRow(state) : command === "checklist" ? toggleChecklist(state, kind) : command === "toggle-task" ? toggleTasks(state, kind) : moveList(state, command === "list-up" ? -1 : 1)));
    focusEditor();
  };
  const memosUi = createDesktopMemos({ parent: el<HTMLElement>("[data-memos]"), place: memoPlace,
    onOpen: entry => openMemo(entry),
    onRename: async (entry, stem) => {
      if (openMemoSession(entry)) { message("열려 있는 메모는 탭을 닫은 뒤 이름을 바꿔 주세요"); return false; }
      try {
        const renamed = await invoke<MemoEntry>("memo_rename", { name: entry.name, newStem: stem });
        const notice = await followMoved(entry.name, renamed.name);
        // 이름은 바뀌었지만 고정 기록을 옮기지 못하면 고정이 풀린 이유를 함께 알려.
        message([entry.pinned && !renamed.pinned ? `이름을 ${memoFileName(renamed.name)}(으)로 바꿨지만 고정 상태는 옮기지 못했어요. 다시 고정해 주세요` : `이름을 ${memoFileName(renamed.name)}(으)로 바꿨어요`, notice].filter(Boolean).join(". "));
        await refreshMemos(); return true;
      } catch (error) { message(`이름을 바꾸지 못했어요: ${errorText(error)}`); return false; }
    },
    onTogglePin: entry => {
      void (async () => {
        try { await invoke("memo_set_pinned", { name: entry.name, pinned: !entry.pinned }); await refreshMemos(); }
        catch (error) { message(`고정 상태를 바꾸지 못했어요: ${errorText(error)}`); }
      })();
    },
    onTrash: entry => {
      if (openMemoSession(entry)) { message("열려 있는 메모는 탭을 닫은 뒤 휴지통으로 옮겨 주세요"); return; }
      if (trashDialog.open) return;
      trashTarget = entry;
      el<HTMLElement>("[data-trash-memo-description]").textContent = entry.name;
      trashDialog.returnValue = "cancel"; trashDialog.showModal();
    },
    onMove: (entry, folder) => {
      if (folder !== undefined) { void moveMemo(entry, folder); return; }
      if (openMemoSession(entry)) { message("열려 있는 메모는 탭을 닫은 뒤 옮겨 주세요"); return; }
      if (canOpenPicker()) { moveTarget = entry; folderPicker.open(""); }
    },
    onImport: () => notesImport.open(),
    search: searchMemos, onOpenHit: openMemoHit,
  });
  memosReady = true;
  trashDialog.addEventListener("close", () => {
    const entry = trashTarget; trashTarget = null;
    if (trashDialog.returnValue !== "trash" || !entry) return;
    void (async () => {
      try { const trashed = await invoke<{ notice?: string } | null>("memo_trash", { name: entry.name }); message([`휴지통으로 이동 · ${memoTitle(entry)}`, trashed?.notice].filter(Boolean).join(". ")); }
      catch (error) { message(`휴지통으로 옮기지 못했어요: ${errorText(error)}`); }
      await refreshMemos();
    })();
  });
  el<HTMLButtonElement>('[data-action="import-apple-notes"]').onclick = () => notesImport.open();
  el<HTMLButtonElement>('[data-action="refresh-memos"]').onclick = () => { void refreshMemos(); };
  el<HTMLButtonElement>('[data-action="cancel-draft"]').onclick = () => draftDialog.close("cancel");
  el<HTMLButtonElement>('[data-action="edit-draft"]').onclick = () => {
    if (!current?.draft || held() || closing || draftDialog.open) return;
    const filter = el<HTMLInputElement>('[data-desktop-notes] input');
    restoreDraftFilterSelection = null;
    if (document.activeElement === filter && filter.selectionStart !== null && filter.selectionEnd !== null) {
      const value = filter.value, start = filter.selectionStart, end = filter.selectionEnd, direction = filter.selectionDirection;
      restoreDraftFilterSelection = () => {
        if (!disposed && filter.isConnected && filter.value === value) filter.setSelectionRange(start, end, direction ?? undefined);
      };
    }
    draftEditSession = current;
    el<HTMLInputElement>('[name="draft-title"]').value = current.draft.title;
    el<HTMLSelectElement>('[name="draft-category"]').value = current.draft.category;
    draftDialog.returnValue = "cancel"; draftDialog.showModal();
  };
  draftDialog.addEventListener("close", () => {
    const session = draftEditSession; draftEditSession = null;
    const restore = restoreDraftFilterSelection; restoreDraftFilterSelection = null;
    if (draftDialog.returnValue !== "apply" || !session?.draft || !sessions.includes(session)) { restore?.(); return; }
    const expectedRevision = session.draft.revision, draftId = session.draft.draftId;
    const title = el<HTMLInputElement>('[name="draft-title"]').value.trim();
    const category = el<HTMLSelectElement>('[name="draft-category"]').value === "archive" ? "archive" : "scratch";
    void exclusive(async () => {
      session.draft = await invoke<DraftRecord>("draft_update", { draftId, expectedRevision, title, category });
      await refreshDrafts(); message("메모 제목·분류를 갱신했어요. 파일 이름과 위치는 그대로예요");
    }).finally(() => restore?.());
  });
  const sessionPosition = (session: DocumentSession): DocumentPosition => {
    if (session === current) return editor.getPosition();
    const cp = session.checkpoint, { anchor, head } = cp.state.selection.main;
    return { anchor, head, scrollTop: cp.top, scrollLeft: cp.left, readerTop: cp.readerTop, readerOn: cp.readerOn };
  };
  const cancelRecentTimer = (session: DocumentSession) => {
    const pending = recentTimers.get(session); if (pending) clearTimeout(pending.timer); recentTimers.delete(session);
  };
  const scheduleRecent = (session: DocumentSession) => {
    if (session.untitledId || session.draft || session.recovery || savingSession === session || disposed || closing || recentPaused) return;
    const position = sessionPosition(session), key = JSON.stringify([session.meta.revision, position]);
    if (key === session.recentKey && !recentWrites.has(session) || recentTimers.get(session)?.key === key) return;
    cancelRecentTimer(session);
    const timer = setTimeout(() => { recentTimers.delete(session); void recordRecent(session); }, 2000);
    recentTimers.set(session, { timer, key });
  };
  const recordRecent = (session: DocumentSession): Promise<void> => {
    if (session.untitledId || session.draft || session.recovery || disposed || recentPaused || !sessions.includes(session)) return Promise.resolve();
    cancelRecentTimer(session);
    const position = sessionPosition(session), revision = session.meta.revision, key = JSON.stringify([revision, position]);
    if (key === session.recentKey && !recentWrites.has(session)) return Promise.resolve();
    recentPending.set(session, { position, revision, key });
    const existing = recentWrites.get(session); if (existing) return existing;
    const epoch = recentEpoch;
    const task = (async () => {
      while (!disposed && recentEpoch === epoch && recentPending.has(session)) {
        const pending = recentPending.get(session)!; recentPending.delete(session);
        if (pending.key === session.recentKey) continue;
        try {
          const recorded = await invoke<RecentDocument>("recents_record", { documentId: session.ticket.documentId, revision: pending.revision, position: pending.position });
          if (disposed || recentEpoch !== epoch) return;
          session.recentKey = pending.key; session.recentId = recorded.recentId; session.positionWarning = null;
          recentRecords = [recorded, ...recentRecords.filter(item => item.recentId !== recorded.recentId)].sort((a, b) => b.updatedAtMs - a.updatedAtMs).slice(0, 64);
          recentListEpoch++; renderRecents();
        } catch (error) { if (!disposed && recentEpoch === epoch) session.positionWarning = `최근 위치 기록 실패: ${errorText(error)}. 본문 저장 상태는 그대로예요`; }
      }
    })().finally(() => { recentWrites.delete(session); if (!disposed) update(); });
    recentWrites.set(session, task); return task;
  };
  const openRecentNow = async (recentId: string) => {
    const opened = await invoke<RecentOpen>("recents_open", { recentId });
    const duplicate = sessions.some(session => session.ticket.path === opened.ticket.path);
    await loadTicket(opened.ticket);
    if (!duplicate && current?.ticket.documentId === opened.ticket.documentId) {
      const session = current, version = editor.version;
      loading = true; const restored = editor.restorePosition(opened.recent.position, version); readerButton.checked = editor.getPosition().readerOn; loading = false;
      if (current === session && editor.version === version) {
        message(!restored.restored ? "파일은 열었지만 저장 위치가 올바르지 않아 복원하지 않았어요" : restored.clamped || !sameContent(session.meta.revision, opened.recent.revision) ? "파일을 열고 기록 위치를 현재 문서 범위에 맞췄어요" : "최근 파일과 읽던 위치를 복원했어요");
        scheduleRecent(session); update();
      }
    }
  };
  const openRecent = (recentId: string) => { void exclusive(() => openRecentNow(recentId)); };
  const reopenClosedTab = () => { void exclusive(async () => {
    while (closedTabs.length && !reopenable(closedTabs.at(-1)!)) closedTabs.pop();
    const closed = closedTabs.at(-1);
    if (!closed) { message("다시 열 탭이 없어요"); return; }
    // 탭이 가득 차서 못 여는 것은 파일 문제가 아니라서 순서를 남겨 둬.
    if (sessions.length >= MAX_OPEN_DOCUMENTS) { message(`탭은 ${MAX_OPEN_DOCUMENTS}개까지 열 수 있어요. 하나를 닫고 다시 눌러 주세요`); return; }
    closedTabs.pop();
    try { await openRecentNow(closed.recentId); }
    catch (error) { throw new Error(`${closed.name} 다시 열기 실패: ${errorText(error)}`); }
  }); };
  const renderRecents = () => {
    const records = recentRecords, notice = el<HTMLElement>("[data-recent-notice]");
    const list = el<HTMLElement>("[data-recents]");
    const emptyList = el<HTMLElement>("[data-empty-recents]");
    list.replaceChildren(); emptyList.replaceChildren();
    el<HTMLElement>(".desktop-empty-recents").hidden = !records.length;
    notice.textContent = records.length ? "64개까지 보여요. 목록에서 빼도 파일은 지워지지 않아요" : "아직 연 파일이 없어요. ⌘O로 파일을 열면 여기에 나와요";
    for (const [index, record] of records.slice(0, 64).entries()) {
      const row = document.createElement("div"), open = document.createElement("button"), forget = document.createElement("button");
      open.type = forget.type = "button"; open.innerHTML = kindIcon(documentFormatOf(record.name));
      const title = document.createElement("span"), folder = document.createElement("small"); title.textContent = record.name; folder.textContent = folderOf(record.path); open.append(title, folder);
      open.title = record.path; open.dataset.recentId = record.recentId;
      forget.dataset.recentForget = record.recentId; forget.innerHTML = uiIcon("close"); forget.title = "기록 제거"; forget.className = "nw-icon-button"; forget.setAttribute("aria-label", `${record.name} 최근 기록 제거`);
      open.onclick = () => openRecent(record.recentId);
      forget.onclick = () => { void exclusive(async () => {
        await mutateRecents(() => invoke("recents_forget", { recentId: record.recentId }));
      }); };
      row.append(open, forget); list.append(row);
      if (index < 5) {
        const item = document.createElement("li"), button = document.createElement("button");
        const name = document.createElement("span"), where = document.createElement("span"), time = document.createElement("span");
        button.type = "button"; button.title = record.path; button.innerHTML = kindIcon(documentFormatOf(record.name));
        name.textContent = record.name; where.textContent = folderOf(record.path); time.textContent = relativeTime(record.updatedAtMs);
        button.onclick = () => { if (!openButton.disabled) openRecent(record.recentId); };
        button.append(name, " ", where, " ", time); item.append(button); emptyList.append(item);
      }
    }
  };
  const refreshRecents = async () => {
    const epoch = ++recentListEpoch, notice = el<HTMLElement>("[data-recent-notice]");
    try {
      const records = await invoke<RecentDocument[]>("recents_list");
      if (disposed || epoch !== recentListEpoch) return;
      recentRecords = records; renderRecents();
    } catch (error) { if (!disposed && epoch === recentListEpoch) notice.textContent = `최근 목록 오류: ${errorText(error)}. 전체 기록 지우기로 기록만 비울 수 있어요. 원본·복구본은 삭제하지 않아요`; }
  };
  const stopRecentWrites = async () => {
    recentEpoch++; recentListEpoch++; recentPending.clear(); for (const session of recentTimers.keys()) cancelRecentTimer(session);
    await Promise.all([...recentWrites.values()]);
  };
  const mutateRecents = async <T>(action: () => Promise<T>): Promise<T> => {
    recentPaused = true;
    try { await stopRecentWrites(); const result = await action(); await refreshRecents(); return result; }
    finally { recentPaused = false; }
  };
  const scrollPosition = () => { if (current && !loading) scheduleRecent(current); };
  host.addEventListener("scroll", scrollPosition, true);
  el<HTMLButtonElement>('[data-action="refresh-recents"]').onclick = () => { void exclusive(refreshRecents); };
  el<HTMLButtonElement>('[data-action="clear-recents"]').onclick = () => {
    if (!initialized || held() || closing || recentClearDialog.open) return;
    recentClearDialog.returnValue = "cancel"; recentClearDialog.showModal();
  };
  recentClearDialog.addEventListener("close", () => {
    if (recentClearDialog.returnValue !== "clear") return;
    void exclusive(async () => {
      const cleared = await mutateRecents(() => invoke<RecentsCleared>("recents_clear"));
      if (!cleared || !(cleared.preservedPath === null || typeof cleared.preservedPath === "string" && !!cleared.preservedPath)) throw new Error("최근 기록 초기화 결과를 확인하지 못했어요. 원본·복구본은 삭제하지 않아요");
      message(cleared.preservedPath ? "손상된 최근 기록은 따로 보존하고 최근 목록을 초기화했어요. 원본·메모·복구 파일은 유지해요" : "최근 기록만 지웠어요. 원본·메모·복구본은 유지해요");
    });
  });
  const exportCopy = () => exclusive(async () => {
    if (!current) return;
    const source = current, picked = await invoke<ExportTicket | null>("desktop_export_pick", { documentId: source.ticket.documentId });
    if (!picked) { message("사본 저장을 취소했어요. 원본과 편집 상태는 그대로예요"); return; }
    if (typeof picked.requestId !== "string" || !picked.requestId || typeof picked.targetName !== "string" || !picked.targetName || typeof picked.targetPath !== "string" || !picked.targetPath) throw new Error("사본 대상 선택 응답이 올바르지 않아요");
    if (disposed) { await invoke("desktop_export_cancel", { documentId: source.ticket.documentId, requestId: picked.requestId }); return; }
    const snapshot = editor.snapshot();
    const request: ExportRequest = { requestId: picked.requestId, documentId: source.ticket.documentId, editSessionId: source.editSessionId, bufferVersion: snapshot.version, expectedUtf16Length: snapshot.utf16Length };
    exportJob = { session: source, requestId: request.requestId, cancelled: false, committing: false };
    source.copyError = null; source.copyNotice = "사본 저장 중 · 원본 탭은 그대로 유지해요"; update();
    let saved: ExportSaved;
    try {
      const begin = await invoke<{ requestId: string; nextSequence: number; completed?: ExportSaved }>("desktop_export_begin", { request });
      if (begin.requestId !== request.requestId || begin.nextSequence !== 0 && !begin.completed) throw new Error("사본 저장 시작 응답의 요청/순서가 달라요");
      if (begin.completed) saved = begin.completed;
      else {
        let sequence = 0, sent = 0;
        for (const text of snapshot.chunks) {
          if (exportJob.cancelled) throw new Error("사본 저장 취소");
          if (!text.length) continue;
          if (text.length > DESKTOP_CHUNK_UTF16) throw new Error("저장할 내용이 한 번에 보낼 크기를 넘었어요");
          await invoke("desktop_export_chunk", { documentId: request.documentId, requestId: request.requestId, sequence, text }); sequence++; sent += text.length;
        }
        if (exportJob.cancelled) throw new Error("사본 저장 취소");
        if (sent !== request.expectedUtf16Length) throw new Error("저장할 내용의 길이가 달라요");
        exportJob.committing = true; update();
        saved = await invoke<ExportSaved>("desktop_export_commit", { documentId: request.documentId, requestId: request.requestId });
      }
      if (!saved || saved.requestId !== request.requestId || saved.savedBufferVersion !== snapshot.version || !Number.isSafeInteger(saved.bytes) || saved.bytes < 0
        || saved.targetName !== picked.targetName || saved.targetPath !== picked.targetPath || !(saved.ticket === null || typeof saved.ticket === "object")
        || !(saved.warning === null || typeof saved.warning === "string") || !(saved.openError === null || typeof saved.openError === "string")) throw new Error("사본 저장 완료 응답의 요청/버전/대상이 달라요. 파일 저장 여부를 확인해 주세요");
    } catch (error) {
      const cancelled = exportJob.cancelled;
      source.copyFailedSnapshot ??= snapshot;
      let preserved: string | null = null, cleanupWarning: string | null = null;
      try { await invoke("desktop_export_cancel", { documentId: request.documentId, requestId: request.requestId }); }
      catch (cleanup) {
        if (cleanup && typeof cleanup === "object" && "kind" in cleanup && cleanup.kind === "cancel_preserved") preserved = errorText(cleanup);
        else cleanupWarning = errorText(cleanup);
      }
      const recovery = preserved ? ` · 부분 자료 보존 안내: ${preserved}` : "";
      const cleanup = cleanupWarning ? ` · 취소 정리 경고: ${cleanupWarning}` : "";
      if (cancelled) { source.copyError = null; source.copyNotice = `사본 저장을 취소했어요. 편집 중인 내용은 그대로예요${recovery}${cleanup}`; }
      else { source.copyError = `${errorText(error)}. 편집 중인 내용은 그대로예요`; source.copyNotice = recovery || cleanup ? `사본 작업 자료 안내${recovery}${cleanup}` : null; }
      exportJob = null; update(); message([source.copyError, source.copyNotice].filter(Boolean).join(" · ")); return;
    }
    exportJob = null; source.copyFailedSnapshot = null; source.copyError = null;
    const notices = [`사본 파일 저장 성공: ${saved.targetPath}. 원본 저장 상태는 그대로예요`, saved.warning, saved.openError].filter((value): value is string => !!value);
    try { await invoke("desktop_export_ack", { documentId: source.ticket.documentId, requestId: saved.requestId, savedBufferVersion: saved.savedBufferVersion }); }
    catch (error) { notices.push(`사본 저장은 성공했지만 작업 자원 정리 경고: ${errorText(error)}`); }
    if (saved.ticket) {
      try {
        if (typeof saved.ticket.documentId !== "string" || !saved.ticket.documentId || saved.ticket.documentId === source.ticket.documentId || saved.ticket.path !== saved.targetPath || typeof saved.ticket.readId !== "string" || !saved.ticket.readId || typeof saved.ticket.name !== "string" || !Number.isSafeInteger(saved.ticket.bytes) || saved.ticket.bytes < 0 || typeof saved.ticket.bom !== "boolean") throw new Error("저장한 사본을 열지 못했어요");
        await loadTicket(saved.ticket);
      } catch (error) { notices.push(`자동 열기 보류: ${errorText(error)}`); }
    }
    if (source.meta.encoding === "cp949") notices.push("CP949 문서의 사본이라 UTF-8로 저장했어요");
    source.copyNotice = notices.join(" · "); update(); message(source.copyNotice);
  });
  el<HTMLButtonElement>('[data-action="cancel-export"]').onclick = () => { if (exportJob && !exportJob.committing) { exportJob.cancelled = true; update(); } };
  const cancelRecoveryTimer = (session: DocumentSession) => {
    const pending = recoveryTimers.get(session); if (pending) clearTimeout(pending.timer); recoveryTimers.delete(session);
  };
  const recoveryNeeded = (session: DocumentSession) => {
    const version = sessionVersion(session);
    return !disposed && !session.draft && sessions.includes(session) && sessionDirty(session) && version !== session.recoveryVersion && version !== session.recoveryCancelledVersion;
  };
  const scheduleRecovery = (session: DocumentSession, retryDelay?: number) => {
    if (closing || pendingExit || activeExit || !recoveryNeeded(session)) return;
    const version = sessionVersion(session), limit = autoSaveLimit(session);
    if (retryDelay === undefined && recoveryTimers.get(session)?.version === version) return;
    cancelRecoveryTimer(session);
    const length = session === current ? editor.length : session.checkpoint.state.doc.length;
    const idle = Math.max(5000, length > 4 * 1024 * 1024 && session.recoveryLastAt ? 30000 - (Date.now() - session.recoveryLastAt) : 0);
    const timer = setTimeout(() => {
      recoveryTimers.delete(session);
      if (retryDelay === undefined && limit < idle && composing && session === current) {
        afterComposition.set(session, () => recordRecovery(session)); scheduleRecovery(session, idle - limit); return;
      }
      recordRecovery(session);
    }, retryDelay ?? Math.min(idle, limit));
    recoveryTimers.set(session, { timer, version }); update();
  };
  const recordRecovery = (session: DocumentSession) => {
    if (!recoveryNeeded(session)) return;
    if (autoSaveBusy()) { scheduleRecovery(session, 250); return; }
    void storeRecovery(session);
  };
  const storeRecovery = (session: DocumentSession, protection?: { targetSnapshot: ReturnType<NoteEditor["snapshot"]> }): Promise<boolean> => {
    if (disposed || !sessions.includes(session) || recoveryJob || !protection && (session.draft || session.untitledInitialVersion === sessionVersion(session))) return Promise.resolve(false);
    const snapshot = protection?.targetSnapshot ?? (session === current ? editor.snapshot() : snapshotOf(session.checkpoint.state, session.checkpoint.bom, session.checkpoint.version));
    const expectedSourceName = session.recovery?.sourceName ?? session.ticket.name, expectedSourcePath = session.recovery?.sourcePath ?? session.ticket.path;
    // 복구 pin에 종류가 없으면 host가 등록한 recovery 종류를 사용해.
    const expectedSourceKind = session.recovery?.sourceKind ?? (session.untitledId ? "untitled" : session.draft ? "appNote" : session.recovery ? "recovery" : "external");
    const expectedDocumentKind = session.recovery?.documentKind ?? documentKindOf(expectedSourceName);
    if (session.recoveryVersion === snapshot.version) {
      if (protection && (session.storedRecovery?.sourceKind !== expectedSourceKind || session.storedRecovery?.documentKind !== expectedDocumentKind)) {
        session.recoveryError = "기존 복구 기록의 문서 종류·형식을 확인하지 못했어요. 현재 본문은 그대로예요";
        return Promise.resolve(false);
      }
      return Promise.resolve(true);
    }
    // 정리한 버전을 다시 기록하면 host가 늦게 온 옛 요청으로 보고 거절해. 새 복구 세션으로 기록해.
    if (session.recoverySettledVersion === snapshot.version) { session.recoveryEditSessionId = crypto.randomUUID(); session.recoverySettledVersion = null; }
    const since = session.autoSaveSince; session.autoSaveSince = null;
    cancelRecoveryTimer(session); session.recoveryCancelledVersion = null; session.recoveryLastAt = Date.now();
    const request: RecoveryRequest = { requestId: crypto.randomUUID(), documentId: session.ticket.documentId, editSessionId: session.recoveryEditSessionId, bufferVersion: snapshot.version, expectedUtf16Length: snapshot.utf16Length, sourceRevision: session.recovery?.sourceRevision ?? session.meta.revision };
    const epoch = session.recoveryEpoch;
    const job = { session, requestId: request.requestId, version: snapshot.version, cancelled: false, userCancelled: false, committing: false, done: Promise.resolve(false) };
    recoveryJob = job; session.recoveryError = null; update();
    job.done = (async () => {
      try {
        const begin = await invoke<{ requestId: string; nextSequence: number; completed?: RecoveryStored }>("recovery_begin", { request });
        if (begin.requestId !== request.requestId || begin.nextSequence !== 0 && !begin.completed) throw new Error("복구 시작 응답의 요청/순서가 달라요");
        let stored: RecoveryStored;
        if (begin.completed) stored = begin.completed;
        else {
          let sequence = 0, sent = 0;
          for (const text of snapshot.chunks) {
            if (job.cancelled || disposed) throw new Error("복구 기록 취소");
            if (!text.length) continue;
            if (text.length > DESKTOP_CHUNK_UTF16) throw new Error("복구할 내용이 한 번에 보낼 크기를 넘었어요");
            await invoke("recovery_chunk", { documentId: request.documentId, requestId: request.requestId, sequence, text }); sequence++; sent += text.length;
          }
          if (job.cancelled || disposed) throw new Error("복구 기록 취소");
          if (sent !== request.expectedUtf16Length) throw new Error("복구할 내용의 길이가 달라요");
          job.committing = true; update(); stored = await invoke<RecoveryStored>("recovery_commit", { documentId: request.documentId, requestId: request.requestId });
        }
        if (!stored || stored.requestId !== request.requestId || stored.storedBufferVersion !== request.bufferVersion || !stored.record || typeof stored.record.recoveryId !== "string" || !stored.record.recoveryId || stored.record.editSessionId !== request.editSessionId || stored.record.bufferVersion !== request.bufferVersion
          || !Number.isSafeInteger(stored.record.bytes) || stored.record.bytes < 0 || stored.record.sourceRevision !== request.sourceRevision || stored.record.sourcePath !== expectedSourcePath || stored.record.sourceName !== expectedSourceName || !Number.isSafeInteger(stored.record.updatedAtMs) || stored.record.updatedAtMs < 0
          || protection && (stored.record.sourceKind !== expectedSourceKind || stored.record.documentKind !== expectedDocumentKind)) throw new Error("복구 완료 응답의 요청/기록 버전·원본 설명·형식·시각이 달라요");
        const live = !disposed && sessions.includes(session) && session.recoveryEpoch === epoch && session.recoveryEditSessionId === request.editSessionId;
        if (live) {
          session.recoveryVersion = stored.storedBufferVersion; session.storedRecovery = stored.record; session.recoveryFailedSnapshot = null;
          if (session.recovery) session.savedVersion = stored.storedBufferVersion;
          recoveryListEpoch++; recoveryRecords = [stored.record, ...recoveryRecords.filter(record => record.recoveryId !== stored.record.recoveryId)]; renderRecovery();
        }
        try { await invoke("recovery_ack", { documentId: request.documentId, requestId: request.requestId, storedBufferVersion: stored.storedBufferVersion }); if (live) session.recoveryWarning = null; }
        catch (error) { if (live) session.recoveryWarning = `복구 기록은 성공했지만 요청 정리 경고: ${errorText(error)}. 현재 복구 본문을 삭제하는 작업은 아니에요`; }
        return live;
      } catch (error) {
        const live = !disposed && sessions.includes(session) && session.recoveryEpoch === epoch && session.recoveryEditSessionId === request.editSessionId;
        if (live) {
          session.recoveryFailedSnapshot ??= snapshot;
          if (job.userCancelled) session.recoveryCancelledVersion = snapshot.version;
          // 저장·탭 전환이 잠깐 멈춘 기록은 곧 다시 예약하니까 사용자가 직접 취소한 때만 알려.
          if (job.userCancelled) session.recoveryWarning = "복구 사본 만들기를 취소했어요. 편집 중인 내용은 그대로예요"; else if (job.cancelled) session.autoSaveSince = since ?? session.autoSaveSince;
          // 목록을 바꾼 뒤 확인만 실패하면 새 사본이 남아 있을 수 있어.
          const uncertain = (error as { kind?: unknown } | null)?.kind === "state_store_uncertain";
          if (!job.cancelled) session.recoveryError = `${uncertain ? "복구 사본이 남았는지 확인하지 못했어요" : "복구 사본을 남기지 못했어요"}: ${errorText(error)}. 편집 중인 내용은 그대로예요`;
        }
        try { await invoke("recovery_cancel", { documentId: request.documentId, requestId: request.requestId }); }
        catch (cleanup) { if (live) session.recoveryWarning = `복구 사본 작업을 정리하지 못했어요: ${errorText(cleanup)}. 편집 중인 내용은 그대로예요`; }
        return false;
      } finally {
        if (recoveryJob === job) recoveryJob = null;
        queueMicrotask(() => { if (!disposed) void drainExit(); });
        if (!disposed) { update(); if (session.recoveryEpoch === epoch && (job.cancelled || sessionVersion(session) !== snapshot.version)) scheduleRecovery(session); }
      }
    })();
    return job.done;
  };
  const renderRecovery = () => {
    const list = el<HTMLElement>("[data-recovery-list]"); list.replaceChildren();
    el<HTMLElement>("[data-recovery-notice]").textContent = recoveryRecords.length ? "열어서 확인한 뒤 저장해 주세요. 원본 파일은 바뀌지 않아요" : "되찾을 사본이 없어요. 저장하지 않고 쓰던 글은 여기에 자동으로 남아요";
    for (const record of recoveryRecords) {
      const row = document.createElement("div"), description = document.createElement("p"), open = document.createElement("button"), discard = document.createElement("button");
      description.textContent = `${record.sourceName} · ${new Date(record.updatedAtMs).toLocaleString("ko-KR")} · ${record.sourceKind === "untitled" ? "저장한 적 없는 문서" : folderOf(record.sourcePath)}`; description.title = record.sourcePath;
      open.type = discard.type = "button"; open.textContent = "사본 열기"; open.dataset.recoveryOpen = record.recoveryId;
      if (record.damaged) { open.disabled = true; description.append(document.createElement("br"), "내용이 손상돼 열 수 없어요. 필요 없으면 삭제해 주세요"); }
      if (record.unreadable) { open.disabled = true; description.append(document.createElement("br"), "지금은 읽을 수 없어요. 잠시 뒤 새로고침해 주세요"); }
      discard.textContent = "사본 삭제"; discard.dataset.recoveryDiscard = record.recoveryId;
      open.onclick = () => { void exclusive(async () => {
        const existing = sessions.find(session => sameRecoverySnapshot(session, record));
        if (existing) { activate(existing); return; }
        const opened = await invoke<RecoveryOpen>("recovery_open", { recoveryId: record.recoveryId });
        // 기록한 큰 분류와 이름이 맞으면 .yaml 같은 원래 확장자를 그대로 둬.
        const keepName = opened.record.sourceKind !== "untitled" && documentKindOf(opened.record.sourceName) === opened.record.documentKind;
        const name = opened.record.documentKind && !keepName ? `${opened.record.sourceName.replace(/\.[^.]*$/, "")}.${opened.record.documentKind}` : opened.record.sourceName;
        await loadTicket({ ...opened.ticket, name }, null, opened.record);
        message(opened.record.sourceKind === "untitled" ? "미저장 문서를 복구했어요. 저장할 때 이름과 위치를 정해 주세요" : "별도 복구 본문을 열었어요. 원본에 자동 적용하지 않아요. 다른 이름으로 저장할 수 있어요");
      }); };
      discard.onclick = () => {
        if (held() || closing || recoveryDiscardDialog.open) return;
        discardRecovery = record; el<HTMLElement>("[data-discard-recovery-description]").textContent = `${record.sourceName} · ${record.sourceKind === "untitled" ? "저장한 적 없는 문서" : record.sourcePath}`;
        recoveryDiscardDialog.returnValue = "cancel"; recoveryDiscardDialog.showModal();
      };
      row.append(description, open, discard); list.append(row);
    }
  };
  const refreshRecovery = async () => {
    const epoch = ++recoveryListEpoch;
    try { const records = await invoke<RecoveryRecord[]>("recovery_list"); if (!disposed && epoch === recoveryListEpoch) { recoveryRecords = records; renderRecovery(); } }
    catch (error) { if (!disposed && epoch === recoveryListEpoch) el<HTMLElement>("[data-recovery-notice]").textContent = `복구 목록 오류: ${errorText(error)}. 원본에 대신 저장하지 않아요`; }
  };
  el<HTMLButtonElement>('[data-action="refresh-recovery"]').onclick = () => { void exclusive(refreshRecovery); };
  el<HTMLButtonElement>('[data-action="store-recovery"]').onclick = () => { void exclusive(async () => { if (current && !current.draft) await storeRecovery(current); }); };
  el<HTMLButtonElement>('[data-action="cancel-recovery"]').onclick = () => {
    if (recoveryJob && !recoveryJob.committing) { recoveryJob.cancelled = true; recoveryJob.userCancelled = true; }
    else if (!recoveryJob && current) { cancelRecoveryTimer(current); current.autoSaveSince = null; current.recoveryCancelledVersion = editor.version; current.recoveryWarning = "예정된 복구 기록을 취소했어요. 새 편집이나 명시 기록으로 다시 시작해 주세요"; }
    update();
  };
  recoveryDiscardDialog.addEventListener("close", () => {
    const record = discardRecovery; discardRecovery = null;
    if (recoveryDiscardDialog.returnValue !== "discard" || !record) return;
    void exclusive(async () => {
      await invoke("recovery_discard", { recoveryId: record.recoveryId, expectedBufferVersion: record.bufferVersion, editSessionId: record.editSessionId });
      for (const session of sessions) {
        const latestId = session.storedRecovery?.recoveryId ?? session.recovery?.recoveryId;
        if (latestId === record.recoveryId) {
          cancelRecoveryTimer(session); session.recoveryEpoch++; session.recoveryEditSessionId = crypto.randomUUID();
          session.recoveryVersion = null; session.storedRecovery = null; session.recoveryError = null; session.recoverySettledVersion = null; session.autoSaveSince = null; session.recoveryCancelledVersion = sessionVersion(session);
          if (session.recovery) session.savedVersion = -1;
          session.recoveryWarning = "복구 기록을 삭제했어요. 열린 내용은 그대로니 필요하면 닫기 전에 저장해 주세요";
        }
      }
      await refreshRecovery(); update();
    });
  });
  // 목차는 설정값이 바뀔 때만 따라가. 테마 미리보기가 직접 연 목차를 닫지 않게 해.
  let outlinePreference = false;
  preferencesUi = createDesktopPreferences({ parent: root, editor,
    canOpen: () => initialized && !held() && !closing && !disposed && !dialog.open && !draftDialog.open && !recentClearDialog.open && !recoveryDiscardDialog.open && !trashDialog.open && !reloadDialog.open && !comparison.isOpen,
    report: message, changed: update,
    applied: preferences => {
      applyAppTheme(root, preferences.appThemeId);
      if (preferences.outlineVisible !== outlinePreference) outlinePreference = contextVisible = preferences.outlineVisible;
      update(); refreshOutline();
    },
    closed: () => { update(); for (const session of sessions) scheduleDraft(session); void drainExit(); if (initialized && pendingWake) void drainPending(); },
  });
  const showPreferences = (section?: "aids") => {
    if (!initialized || comparison.isOpen || dialog.open || draftDialog.open || recentClearDialog.open || recoveryDiscardDialog.open || trashDialog.open || reloadDialog.open || held() || closing || disposed || preferencesUi?.busy) return;

    if (recoveryJob) { recoveryJob.cancelled = true; void recoveryJob.done.then(() => { if (!disposed && !held() && !closing) { stopSearch(); update(); preferencesUi?.open(section); } }); return; }
    stopSearch(); update(); preferencesUi?.open(section);
  };
  const panelEnabled = () => initialized && !!current && !disposed && !loading && !operation && !closing && !pendingExit && !activeExit && !composing && document.visibilityState !== "hidden" && !root.querySelector("dialog[open]") && !preferencesUi?.busy && contextVisible;
  outlineRefresh = createPanelRefresh({ enabled: () => panelEnabled() && contextPane === "outline", run: async () => { refreshOutline(); }, onError: error => message(`목차 갱신 실패: ${errorText(error)}`) });
  function invalidatePanels() {
    void refreshMemos();
    outlineRefresh?.request();
  }
  const compositionStart = () => { composing = true; };
  const compositionEnd = () => {
    composing = false; outlineRefresh?.resume();
    // 조합한 글자가 본문에 들어간 뒤에 기록해.
    const waiting = [...afterComposition.values()]; afterComposition.clear();
    if (waiting.length) setTimeout(() => { for (const run of waiting) run(); }, 0);
  };
  root.addEventListener("compositionstart", compositionStart, true);
  root.addEventListener("compositionend", compositionEnd, true);
  const resumePanels = () => { if (focusInvalidationPending && !root.querySelector("dialog[open]") && !operation && !closing) { focusInvalidationPending = false; invalidatePanels(); } outlineRefresh?.resume(); };
  root.addEventListener("close", resumePanels, true);
  const regainFocus = () => {
    if (disposed || document.visibilityState === "hidden") return;
    void preferencesUi?.sync();
    if (root.querySelector("dialog[open]") || operation || closing) { focusInvalidationPending = true; return; }
    invalidatePanels();
  };
  window.addEventListener("focus", regainFocus);
  document.addEventListener("visibilitychange", regainFocus);
  el<HTMLButtonElement>('[data-action="navigation"]').onclick = event => {
    if (disposed) return;
    const button = event.currentTarget as HTMLButtonElement;
    if (!navigation.hidden && navigation.contains(document.activeElement)) button.focus();
    navigation.hidden = !navigation.hidden;
    button.setAttribute("aria-expanded", String(!navigation.hidden));
    memosUi.shown();
  };
  for (const button of root.querySelectorAll<HTMLButtonElement>("[data-nav]")) button.onclick = () => {
    for (const tab of root.querySelectorAll<HTMLButtonElement>("[data-nav]")) tab.setAttribute("aria-pressed", String(tab === button));
    for (const pane of root.querySelectorAll<HTMLElement>("[data-nav-pane]")) pane.hidden = pane.dataset.navPane !== button.dataset.nav;
    memosUi.shown();
  };
  const selectContext = (name: string) => {
    contextPane = name;
    for (const tab of root.querySelectorAll<HTMLButtonElement>("[data-context]")) tab.setAttribute("aria-pressed", String(tab.dataset.context === name));
    for (const pane of root.querySelectorAll<HTMLElement>("[data-context-pane]")) pane.hidden = pane.dataset.contextPane !== name;
    outlineRefresh?.request();
  };
  for (const button of root.querySelectorAll<HTMLButtonElement>("[data-context]")) button.onclick = () => selectContext(button.dataset.context!);
  el<HTMLButtonElement>('[data-action="context"]').onclick = event => {
    if (contextVisible) {

      (event.currentTarget as HTMLButtonElement).focus();
    }
    if (!contextVisible) selectContext("outline");
    contextVisible = !contextVisible; update(); refreshOutline();
  };
  settingsButton.onclick = () => showPreferences();
  const goToProblem = () => { message(editor.nextProblem(1)); };
  el<HTMLButtonElement>('[data-action="editor-aids"]').onclick = () => { el<HTMLDetailsElement>("[data-edit-menu]").open = false; showPreferences("aids"); };
  el<HTMLButtonElement>('[data-action="next-problem"]').onclick = () => { el<HTMLDetailsElement>("[data-edit-menu]").open = false; goToProblem(); };
  el<HTMLButtonElement>('[data-action="status-problem"]').onclick = goToProblem;
  el<HTMLButtonElement>('[data-action="activity"]').onclick = showActivity;
  // 메모 기본 저장 형식은 TXT야. Markdown·SQL은 파일 메뉴의 새 문서에서 고르게 해.
  const dispatchFileCommand = (command: FileCommand, kind: DocumentKind = "txt") => {
    if (!initialized || held() || closing || disposed || pendingExit || activeExit || root.querySelector("dialog[open]") || preferencesUi?.isOpen || preferencesUi?.busy) return;
    // 적던 탭 이름을 먼저 확정해야 저장 창이 그 이름을 제안해.
    if (renaming) (document.activeElement as HTMLElement | null)?.blur();
    if (command === "open") { void pickFile(); return; }
    if (command === "save-copy") { void exportCopy(); return; }
    void exclusive(async () => {
      if (command === "new-document") {
        const opened = await invoke<UntitledOpen>("desktop_new_document", { kind });
        await loadTicket(opened.ticket, null, null, opened.untitledId);
        focusEditor();
        note("새 문서를 시작했어요. 저장할 때 이름과 위치를 정해 주세요");
      } else if (command === "save-as") { if (current) await saveTarget(current); }
      else await saveCurrent();
    });
  };
  openButton.onclick = () => dispatchFileCommand("open");
  saveButton.onclick = () => dispatchFileCommand("save");
  el<HTMLButtonElement>('[data-action="new-document"]').onclick = () => dispatchFileCommand("new-document");
  el<HTMLButtonElement>('[data-action="empty-new"]').onclick = () => dispatchFileCommand("new-document");
  el<HTMLButtonElement>('[data-action="empty-open"]').onclick = () => dispatchFileCommand("open");
  el<HTMLButtonElement>('[data-action="save-as"]').onclick = () => dispatchFileCommand("save-as");
  el<HTMLButtonElement>('[data-action="save-elsewhere"]').onclick = () => { void exclusive(async () => { if (current) await saveElsewhere(current); }); };
  el<HTMLButtonElement>('[data-action="export"]').onclick = () => dispatchFileCommand("save-copy");
  for (const button of root.querySelectorAll<HTMLButtonElement>("[data-new-kind]")) button.onclick = () => dispatchFileCommand("new-document", button.dataset.newKind as DocumentKind);
  readerButton.onchange = () => { editor.setReader(readerButton.checked); update(); if (current) scheduleRecent(current); };
  el<HTMLButtonElement>('[data-action="reader-view"]').onclick = () => { if (editor.getPosition().readerOn) editor.focus(); readerButton.checked = true; editor.setReader(true); update(); if (current) scheduleRecent(current); };
  el<HTMLButtonElement>('[data-action="source"]').onclick = () => { readerButton.checked = false; editor.setReader(false); update(); if (current) scheduleRecent(current); };
  // 드래그로 고른 한 줄 글자가 있으면 찾기 칸에 채워. 여러 줄·너무 긴 선택은 기존 검색어를 유지해.
  const openFind = (withReplace = false) => {
    const picked = current && !readerButton.checked ? editor.selectedText(SEARCH_PREFILL_MAX) : null;
    if (picked) { stopSearch(); if (picked !== query.value) resetSearchCount(); query.value = picked; }
    fileSearchVisible = true; replaceVisible = withReplace || replaceVisible; update();
    if (withReplace && query.value) { replaceInput.focus(); replaceInput.select(); }
    else { query.focus(); query.select(); }
    scheduleCount(0);
  };
  const closeFind = () => { stopSearch(); stopCount(); resetSearchCount(); fileSearchVisible = false; replaceVisible = false; update();
    // 닫은 뒤 바로 이어 쓰도록 편집기로 초점을 돌려. 읽기 화면이면 찾기 단추로, 좁은 창이라 그 단추가 없으면 읽기 단추로 가.
    if (current && (!readerButton.checked || documentKindOf(current.ticket.name) !== "md")) { editor.focus(); return; }
    const find = el<HTMLButtonElement>('[data-action="find"]');
    (getComputedStyle(find).display === "none" ? el<HTMLButtonElement>('[data-action="reader-view"]') : find).focus(); };
  // 검색 결과 개수는 찾기와 별도로 세. 문서·검색어가 바뀌면 이전 결과를 버려.
  let countController: AbortController | null = null, countTimer: ReturnType<typeof setTimeout> | undefined;
  let replaceFeedbackTimer: ReturnType<typeof setTimeout> | undefined;
  let latestSearchCount = { text: "", title: "" };
  // 영문처럼 대소문자가 있는 검색어일 때만 못 찾은 까닭일 수 있는 구분을 알려.
  const noMatch = (needle: string) => `일치하는 내용이 없어요${needle.toLowerCase() !== needle.toUpperCase() ? ". 대소문자를 구분해서 찾으니 글자를 확인해 주세요" : ""}`;
  const renderSearchCount = () => {
    searchCount.textContent = latestSearchCount.text;
    searchCount.title = latestSearchCount.title;
  };
  const resetSearchCount = () => {
    clearTimeout(replaceFeedbackTimer); replaceFeedbackTimer = undefined;
    latestSearchCount = { text: "", title: "" }; renderSearchCount();
  };
  const stopCount = () => { clearTimeout(countTimer); countController?.abort(); countController = null; };
  const scheduleCount = (delay = 150) => {
    stopCount();
    if (!fileSearchVisible || !current) return;
    countTimer = setTimeout(() => {
      const needle = query.value, session = current;
      if (!needle) { resetSearchCount(); return; }
      const controller = new AbortController(); countController = controller;
      void editor.countMatches(needle, controller.signal).then(result => {
        if (countController !== controller || query.value !== needle || current !== session) return;
        const total = `${result.total.toLocaleString()}${result.capped ? "+" : ""}`;
        latestSearchCount = {
          text: !result.total ? "결과 없음" : result.onMatch ? `${(result.before + 1).toLocaleString()} / ${total}` : `${total}개`,
          title: result.capped ? `일치가 ${result.total.toLocaleString()}개를 넘어 세기를 멈췄어요` : result.total ? "" : noMatch(needle),
        };
        if (replaceFeedbackTimer === undefined) renderSearchCount();
      }, () => { /* 문서 변경·새 검색으로 버린 결과야. */ }).finally(() => { if (countController === controller) countController = null; });
    }, delay);
  };
  el<HTMLButtonElement>('[data-action="quick-open"]').onclick = openQuickOpen;
  el<HTMLButtonElement>('[data-action="reopen-tab"]').onclick = reopenClosedTab;
  el<HTMLButtonElement>('[data-action="search-tabs"]').onclick = openTabSearch;
  for (const button of root.querySelectorAll<HTMLButtonElement>("[data-edit]")) button.onclick = () => runEdit(button.dataset.edit!);
  el<HTMLButtonElement>('[data-action="find"]').onclick = () => openFind();
  el<HTMLButtonElement>('[data-action="close-find"]').onclick = closeFind;
  const menus = [...root.querySelectorAll<HTMLDetailsElement>(".desktop-more")];
  for (const menu of menus) menu.addEventListener("click", event => {
    if ((event.target as Element).closest("button")) { menu.querySelector("summary")!.focus(); menu.open = false; }
  }, true);
  const closeMoreOutside = (event: PointerEvent) => { for (const menu of menus) if (!menu.contains(event.target as Node)) menu.open = false; };
  document.addEventListener("pointerdown", closeMoreOutside);
  const searchInFile = (direction: "forward" | "backward" = "forward") => {
    if (!current || loading || closing || disposed || pendingExit || activeExit || comparison.isOpen || dialog.open || draftDialog.open || recentClearDialog.open || recoveryDiscardDialog.open || trashDialog.open || reloadDialog.open || preferencesUi?.isOpen || preferencesUi?.busy || searchController || !query.value) return;
    const session = current, needle = query.value;
    // 이동하면 지난 "N곳 바꿈" 대신 새 위치·개수를 바로 보여 줘.
    if (replaceFeedbackTimer !== undefined) { clearTimeout(replaceFeedbackTimer); replaceFeedbackTimer = undefined; }
    const controller = new AbortController(); searchController = controller; update();
    const isCurrentSearch = () => searchController === controller && !controller.signal.aborted
      && current === session && query.value === needle;
    void editor.findAsync(needle, controller.signal, direction).then(hit => {
      if (!isCurrentSearch()) return;
      readerButton.checked = editor.getPosition().readerOn;
      if (!hit) message(noMatch(needle));
      scheduleCount(0);
    }, error => { if (isCurrentSearch()) message(errorText(error)); }).finally(() => {
      if (searchController === controller) searchController = null;
      update();
    });
  };
  el<HTMLFormElement>(".desktop-search").onsubmit = event => { event.preventDefault(); searchInFile(); };
  previousSearchButton.onclick = () => searchInFile("backward");
  query.onkeydown = event => { if (event.key === "Enter" && event.shiftKey && !event.isComposing) { event.preventDefault(); searchInFile("backward"); } };
  query.oninput = () => { stopSearch(); resetSearchCount(); update(); scheduleCount(); };
  const replaceOne = () => {
    if (!current || !query.value || searchController || held() || closing || pendingExit || activeExit) return;
    // 현재 선택이 검색어와 같으면 바꾸고, 아니면 먼저 다음 일치로 이동만 해.
    if (editor.replaceSelection(query.value, replaceInput.value)) readerButton.checked = false;
    searchInFile("forward");
  };
  const replaceAll = () => {
    if (!current || !query.value || searchController || held() || closing || pendingExit || activeExit) return;
    try {
      const count = editor.replaceAll(query.value, replaceInput.value);
      if (count === null) { message(`일치가 ${MATCH_COUNT_LIMIT.toLocaleString()}개를 넘어 모두 바꾸기를 하지 않았어요. 문서는 그대로예요`); return; }
      if (count) {
        readerButton.checked = false;
        clearTimeout(replaceFeedbackTimer);
        latestSearchCount = { text: "", title: "" };
        searchCount.textContent = `${count.toLocaleString()}곳 바꿈`;
        searchCount.title = "⌘Z 한 번으로 모두 되돌릴 수 있어요";
        replaceFeedbackTimer = setTimeout(() => { replaceFeedbackTimer = undefined; renderSearchCount(); }, 3000);
        message(`${count.toLocaleString()}곳을 바꿨어요 · ⌘Z 한 번으로 모두 되돌릴 수 있어요`);
      } else message(noMatch(query.value));
    } catch (error) { message(errorText(error)); }
    update(); scheduleCount(0);
  };
  el<HTMLButtonElement>('[data-action="replace-one"]').onclick = replaceOne;
  el<HTMLButtonElement>('[data-action="replace-all"]').onclick = replaceAll;
  el<HTMLButtonElement>('[data-action="toggle-replace"]').onclick = () => { replaceVisible = !replaceVisible; update(); (replaceVisible ? replaceInput : query).focus(); };
  replaceInput.onkeydown = event => {
    if (event.isComposing || event.keyCode === 229 || event.key !== "Enter") return;
    event.preventDefault();
    if (event.metaKey || event.ctrlKey) replaceAll(); else replaceOne();
  };
  // 클립보드에는 사용자가 복사를 누른 때만 써. 읽지는 않아.
  const writeClipboard = (text: string, done: () => void, failure: string) => {
    // WebView가 비동기 clipboard API를 막으면 사용자 동작 안의 copy 명령으로 한 번만 대신 써.
    const fallback = (reason: unknown) => {
      const area = document.createElement("textarea"), focused = document.activeElement as HTMLElement | null;
      area.value = text; area.setAttribute("readonly", ""); area.style.position = "fixed"; area.style.opacity = "0";
      root.append(area); area.select();
      const copied = document.execCommand("copy");
      area.remove(); focused?.focus();
      if (copied) done(); else message(`${failure}: ${errorText(reason)}`);
    };
    if (typeof navigator.clipboard?.writeText !== "function") { fallback(new Error("클립보드 API를 쓸 수 없어요")); return; }
    try { void navigator.clipboard.writeText(text).then(done, fallback); } catch (error) { fallback(error); }
  };
  const copyPath = () => {
    if (!current || current.untitledId || current.draft) return;
    const session = current, ticket = session.ticket;
    const path = session.recovery ? session.recovery.sourcePath : ticket.path;
    const done = () => {
      if (disposed) return;
      if (session.ticket === ticket) showStatusFeedback(session, "path");
      message(`파일 경로를 복사했어요 · ${path}`);
    };
    writeClipboard(path, done, "경로 복사 실패");
  };
  for (const button of root.querySelectorAll<HTMLButtonElement>('[data-action="copy-path"], [data-action="copy-path-info"]')) button.onclick = copyPath;
  const renameCurrentTab = () => {
    const session = current, index = session ? sessions.indexOf(session) : -1;
    const item = el<HTMLElement>(".desktop-tabs").children[index] as HTMLElement | undefined, tab = item?.querySelector("button");
    if (session?.untitledId && item && tab) renameUntitled(session, item, tab);
  };
  el<HTMLButtonElement>('[data-action="rename-tab"]').onclick = renameCurrentTab;
  statusDocument.onclick = () => { if (current?.untitledId) renameCurrentTab(); else copyPath(); };
  cancelSearchButton.onclick = () => { stopSearch(); update(); message("검색을 취소했어요"); };
  // 외부 변경 감시: 보고 있는 파일만 짧은 주기로 stat해. 바뀐 경우에만 내용 revision을 계산해.
  // 미저장 편집이 없으면 자동으로 다시 읽고, 있으면 버퍼를 지키고 알림과 다시 읽기 버튼만 보여 줘.
  let diskChecking = false;
  const diskEligible = (session: DocumentSession | null): session is DocumentSession => !!session && !session.untitledId && !session.draft && !session.recovery && !session.targetPending;
  const checkDisk = async () => {
    const session = current;
    if (!diskEligible(session) || diskChecking || (session.diskError && Date.now() < session.diskError.until) || !initialized || disposed || loading || operation || closing || pendingExit || activeExit || savingSession || composing || preferencesUi?.isOpen || root.querySelector("dialog[open]") || document.visibilityState === "hidden") return;
    diskChecking = true;
    const revision = session.meta.revision, ticket = session.ticket, known = session.diskStamp;
    try {
      const probe = await invoke<{ stamp: string; revision: string | null }>("desktop_disk_probe", { documentId: session.ticket.documentId, knownStamp: known });
      // 확인하는 사이 저장·다시 읽기·탭 전환이 있었으면 이 결과를 버려.
      if (session.meta.revision !== revision || session.diskStamp !== known || !sessions.includes(session)) return;
      // 응답이 오는 사이 저장·다시 읽기가 시작됐으면 우리 쓰기일 수 있어. 판정하지 않고 다음 주기에 다시 봐.
      if (operation || loading || savingSession || session.targetPending) return;
      session.diskMissingDismissed = false;
      if (session.diskChanged === "missing") { session.diskChanged = null; update(); }
      session.diskStamp = probe.stamp; session.diskError = null;
      if (probe.revision !== null && sameContent(probe.revision, revision)) { if (session.diskChanged) { session.diskChanged = null; update(); } return; }
      if (probe.revision === null) {
        // 알림 뒤 편집을 되돌려 깨끗해졌으면 다음 주기에 다시 판정해 자동으로 다시 읽어.
        // 크기 초과·실패로 거부한 알림은 다시 시도하지 않아. 파일이 또 바뀌면 stamp가 달라져 다시 판정해.
        if (session.diskChanged === "changed" && session.diskNoticeDirty && !sessionDirty(session)) { session.diskNoticeDirty = false; session.diskStamp = null; }
        return;
      }
      if (!sessionDirty(session)) {
        // 열린 창·한글 조합처럼 잠깐 막힌 것이면 알리지 않고 다음 주기에 다시 판정해.
        let started = false;
        if (session === current && !composing && !root.querySelector("dialog[open]")) await exclusive(async () => { started = true; await reloadFromDisk(session, "auto"); });
        if (!started) { session.diskStamp = known; return; }
        // 다른 작업 중이었거나 다시 읽기에 실패하면 버퍼를 그대로 두고 수동 다시 읽기 알림으로 넘겨.
        if (session.ticket === ticket && sessions.includes(session)) { session.diskChanged = "changed"; session.diskNoticeDirty = sessionDirty(session); update(); }
      } else if (session.diskChanged !== "changed") { session.diskChanged = "changed"; session.diskNoticeDirty = sessionDirty(session); update(); }
    } catch (error) {
      const text = errorText(error);
      if (/No such file|찾을 수 없|not found|os error 2\b/i.test(text)) { if (session.diskChanged !== "missing" && !session.diskMissingDismissed) { session.diskChanged = "missing"; update(); } }
      else {
        // 비 UTF-8 저장·hardlink처럼 확인 자체가 실패하면 한 번 알리고 30초 뒤에 다시 봐.
        if (session.diskError?.text !== text) message(`외부 변경을 확인하지 못했어요: ${text}. 이 탭의 본문은 그대로예요`);
        session.diskError = { text, until: Date.now() + 30000 }; session.diskStamp = null;
      }
    } finally { diskChecking = false; }
  };
  const reloadFromDisk = async (session: DocumentSession, reason: "auto" | "user") => {
    if (session !== current || !diskEligible(session)) return;
    // 읽기 요청을 기다리는 동안 들어온 입력이 교체로 사라지지 않게 편집을 먼저 막고, 교체 직전에 다시 확인해.
    const hadFocus = host.contains(document.activeElement);
    // inert를 푸는 update()는 exclusive가 끝난 뒤라 다음 차례에 편집기 초점을 돌려줘.
    const restoreFocus = () => setTimeout(() => { if (hadFocus && current === session && !host.inert && !root.querySelector("dialog[open]")) editor.focus(); }, 0);
    host.inert = true;
    const startVersion = editor.version;
    const position = editor.getPosition(), before = editor.checkpoint(), wasReader = readerButton.checked;
    let ticket: DesktopReadTicket;
    try { ticket = await invoke<DesktopReadTicket>("desktop_retry_read", { documentId: session.ticket.documentId }); }
    catch (error) { restoreFocus(); throw error; }
    if (!ticket || ticket.documentId !== session.ticket.documentId || typeof ticket.readId !== "string" || !ticket.readId || !Number.isSafeInteger(ticket.bytes) || ticket.bytes < 0 || typeof ticket.bom !== "boolean") throw new Error("디스크의 파일을 다시 읽지 못했어요. 편집 중인 내용은 그대로예요");
    const others = sessions.reduce((sum, other) => other === session ? sum : sum + Math.max(other.meta.bytes, other.checkpoint.state.doc.length * 2), 0);
    const overBudget = (sessions.length > 1 && others + ticket.bytes * 2 > MAX_OPEN_BYTES) || (reason === "auto" && ticket.bytes > AUTO_RELOAD_MAX_BYTES);
    const changedMeanwhile = editor.version !== startVersion || session !== current || composing || reason === "auto" && sessionDirty(session);
    if (overBudget || changedMeanwhile) {
      try { await invoke("desktop_cancel_read", { documentId: ticket.documentId, readId: ticket.readId }); } catch { /* 현재 본문을 유지하고 알림으로 넘겨. */ }
      session.diskChanged = "changed"; session.diskNoticeDirty = sessionDirty(session); restoreFocus();
      if (overBudget) message(reason === "auto" ? `바뀐 파일이 ${Math.round(ticket.bytes / 1048576)}MiB라 자동으로 다시 읽지 않았어요. 필요하면 다시 읽기를 눌러 주세요` : "열린 문서가 모두 합쳐 약 64MB를 넘어서 다시 읽지 않았어요. 다른 탭을 닫은 뒤 다시 시도해 주세요");
      return;
    }
    let metadata: DesktopMeta | undefined, readDone = false;
    const chunks = async function* () {
      for (;;) {
        const chunk = await invoke<DesktopReadChunk>("desktop_read_chunk", { documentId: ticket.documentId, readId: ticket.readId });
        if (disposed) throw new Error("다시 읽기를 취소했어요. 기존 본문을 유지해요");
        if (typeof chunk.text !== "string" || typeof chunk.done !== "boolean") throw new Error("파일 읽기 응답이 올바르지 않아요");
        if (chunk.done) {
          metadata = chunk.metadata;
          if (!metadata || metadata.documentId !== ticket.documentId || !metadata.revision || metadata.bom !== ticket.bom || metadata.bytes !== ticket.bytes) throw new Error("읽는 동안 파일이 바뀌었어요. 다시 열어 주세요");
          readDone = true;
        }
        if (chunk.text) yield chunk.text;
        if (chunk.done) return;
      }
    };
    loading = true; host.inert = true; host.setAttribute("aria-busy", "true"); stopSearch();
    try {
      await editor.load(chunks(), { name: ticket.name, bom: ticket.bom, keepView: true });
      if (!metadata) throw new Error("파일 읽기 완료 정보가 없어요");
    } catch (error) {
      editor.restore(before);
      if (!readDone) { try { await invoke("desktop_cancel_read", { documentId: ticket.documentId, readId: ticket.readId }); } catch { /* 기존 본문을 유지하고 오류를 표시해. */ } }
      restoreFocus();
      throw new Error(`디스크에서 다시 읽지 못했어요: ${errorText(error)}. 현재 본문을 유지했어요`);
    } finally { loading = false; host.setAttribute("aria-busy", "false"); }
    cancelRecoveryTimer(session); cancelRecentTimer(session);
    session.ticket = ticket; session.meta = metadata!; session.savedVersion = editor.version; session.editSessionId = crypto.randomUUID();
    session.singleLarge = Math.max(ticket.bytes * 2, editor.length * 2) > MAX_OPEN_BYTES;
    session.diskStamp = null; session.diskChanged = null; session.autoSaveSince = null; session.error = null; session.failedSnapshot = null; saveError = null; failedSnapshot = null;
    editor.restorePosition({ ...position, readerOn: wasReader }, editor.version);
    readerButton.checked = editor.getPosition().readerOn;
    session.checkpoint = editor.checkpoint();
    update(); invalidatePanels();
    restoreFocus();
    resetSearchCount(); if (fileSearchVisible) scheduleCount(0);
    if (reason === "auto") showStatusFeedback(session, "reload");
    message(reason === "auto" ? `다른 프로그램에서 바뀐 ${ticket.name} 내용을 다시 불러왔어요` : `${ticket.name}을 디스크 내용으로 다시 읽었어요`);
  };
  const reloadByUser = () => {
    const session = current;
    if (!diskEligible(session)) return;
    const run = () => { void exclusive(async () => { await reloadFromDisk(session, "user"); }); };
    if (!sessionDirty(session)) { run(); return; }
    reloadDialog.returnValue = "cancel";
    reloadDialog.addEventListener("close", () => { if (reloadDialog.returnValue === "reload" && current === session) run(); }, { once: true });
    reloadDialog.showModal();
  };
  el<HTMLButtonElement>('[data-action="reload-disk"]').onclick = reloadByUser;
  el<HTMLButtonElement>('[data-action="reload-file"]').onclick = reloadByUser;
  el<HTMLButtonElement>('[data-action="dismiss-disk"]').onclick = () => { if (current) { if (current.diskChanged === "missing") current.diskMissingDismissed = true; current.diskChanged = null; update(); } };
  const diskTimer = setInterval(() => { void checkDisk(); }, 2000);
  const focusDiskCheck = () => { void checkDisk(); };
  window.addEventListener("focus", focusDiskCheck);
  const keydown = (event: KeyboardEvent) => {
    if (event.isComposing) return;
    // 탭 이름 입력칸의 Enter·Esc는 그 칸이 처리해.
    if ((event.target as Element | null)?.classList?.contains("desktop-tab-rename")) return;
    // 메모 이름 칸의 Esc는 이름 바꾸기 취소야. 찾기 닫기로 받으면 초점이 옮겨 가면서 이름이 확정돼.
    if (event.key === "Escape" && (event.target as Element | null)?.closest?.(".memo-rename")) return;
    // 메모 검색 칸의 Esc는 검색어를 먼저 지워. 비어 있으면 원래대로 찾기를 닫아.
    if (event.key === "Escape" && (event.target as Element | null)?.matches?.(".memo-filter") && (event.target as HTMLInputElement).value) return;
    // 크롬처럼 Ctrl+Tab/Ctrl+Shift+Tab·Cmd+Shift+]/[는 다음/이전, Cmd 또는 Ctrl+1~8은 해당 탭, +9는 마지막 탭.
    // macOS 관례인 Cmd+숫자와 함께 Ctrl+숫자도 받아.
    if (!event.altKey && event.ctrlKey !== event.metaKey) {
      const bracket = event.metaKey && event.shiftKey
        ? (event.code === "BracketRight" || ["]", "}"].includes(event.key) ? 1
          : event.code === "BracketLeft" || ["[", "{"].includes(event.key) ? -1 : 0) : 0;
      const step = event.ctrlKey && event.key === "Tab" ? (event.shiftKey ? -1 : 1) : bracket;
      const digit = /^Digit[1-9]$/.test(event.code) ? event.code.slice(5) : /^[1-9]$/.test(event.key) ? event.key : "";
      const number = !event.shiftKey && digit ? Number(digit) : 0;
      if (step || number) {
        if (!initialized || disposed || loading || held() || closing || pendingExit || activeExit
          || composing || event.keyCode === 229 || root.querySelector("dialog[open]") || preferencesUi?.busy) return;
        const index = current ? sessions.indexOf(current) : -1;
        const target = sessions[number === 9 ? sessions.length - 1 : number ? number - 1
          : (index + step + sessions.length) % sessions.length];
        if (!target) return;
        event.preventDefault(); event.stopPropagation();
        if (target !== current || waiting) void exclusive(async () => activate(target));
        return;
      }
    }
    if (event.key === "Escape" && !root.querySelector("dialog[open]")) {
      const menu = menus.find(item => item.open);
      if (menu) { event.preventDefault(); menu.open = false; menu.querySelector("summary")!.focus(); return; }
      if (fileSearchVisible) { event.preventDefault(); event.stopPropagation(); closeFind(); return; }
    }
    if (event.key === "Escape" && searchController && !root.querySelector("dialog[open]")) {
      event.preventDefault(); event.stopPropagation(); stopSearch(); update(); message("검색을 취소했어요"); return;
    }
    if (event.altKey && (event.metaKey || event.ctrlKey) && !event.shiftKey && event.code === "KeyC") {
      event.preventDefault(); event.stopPropagation();
      if (initialized && !root.querySelector("dialog[open]")) copyPath();
      return;
    }
    // 편집기 안에서만 받는 단축키야. ⌥⇧F는 문서 형식에 맞는 정리, ⌥⌘↑↓는 목록 묶음 옮기기.
    if (event.altKey && !event.ctrlKey && current && !readerButton.checked && event.keyCode !== 229 && host.contains(event.target as Node)) {
      const kind = documentKindOf(current.ticket.name), markdown = kind === "md";
      const command = event.shiftKey && !event.metaKey && event.code === "KeyF" ? kind === "md" ? "table-align" : kind === "txt" ? "" : kind
        : event.metaKey && !event.shiftKey && markdown && (event.key === "ArrowUp" || event.key === "ArrowDown") ? event.key === "ArrowUp" ? "list-up" : "list-down" : "";
      if (command) { event.preventDefault(); event.stopPropagation(); runEdit(command); return; }
    }
    // ⌃⌘S(메모 목록)·⌃⌘F(전체 화면)는 메뉴 단축키야. 여기서 저장·찾기로 받지 않아.
    if (event.metaKey && event.ctrlKey) return;
    const f3 = event.key === "F3" && !event.metaKey && !event.ctrlKey;
    if (!(event.metaKey || event.ctrlKey || f3) || event.altKey) return;
    // 한글 자판에서는 ⌘와 함께 눌러도 자모가 올 수 있어서 자판 위치로 바꿔.
    const key = f3 ? "g" : /^[ㄱ-ㅣ가-힣]$/.test(event.key) && /^Key[A-Z]$/.test(event.code) ? event.code.slice(3).toLowerCase() : event.key.toLowerCase();
    if (!["n", "o", "s", ",", "f", "g", "r", "p", "t"].includes(key) || (key === "r" || key === "p") && event.shiftKey || key === "t" && !event.shiftKey) return;
    // ⌃N(아랫줄)·⌃P(윗줄)·⌃F(다음 글자)·⌃O(줄 넣기)·⌃T(글자 바꾸기)는 macOS 편집 키라서 ⌘일 때만 받아.
    if (["n", "p", "f", "o", "t"].includes(key) && !event.metaKey) return;
    event.preventDefault(); event.stopPropagation();
    if (quickOpen.isOpen || tabSearch.isOpen) { if (key === "p") quickOpen.close(); return; }
    if (key === "p") { openQuickOpen(); return; }
    if (key === "t") { if (canOpenPicker()) reopenClosedTab(); return; }
    if (key === "f" && event.shiftKey) { openTabSearch(); return; }
    if (!initialized || comparison.isOpen || dialog.open || draftDialog.open || recentClearDialog.open || recoveryDiscardDialog.open || trashDialog.open || reloadDialog.open || held() || closing) return;
    if (key === ",") { showPreferences(); return; }
    if (preferencesUi?.isOpen || preferencesUi?.busy) return;
    // ⌘R은 WebView 새로고침 대신 바꾸기를 열어.
    if (key === "f" || key === "g" || key === "r") {
      if (!current || loading) return;

      if (key === "r") openFind(true);
      else if (key === "f" || !query.value) { if (key === "f") stopSearch(); openFind(); }
      else searchInFile(event.shiftKey ? "backward" : "forward");
      return;
    }
    dispatchFileCommand(key === "n" ? "new-document" : key === "o" ? "open" : event.shiftKey ? "save-as" : "save");
  };
  document.addEventListener("keydown", keydown, true);
  // 메뉴 막대 명령은 창 안 단추와 같은 길로 보내서 허용 조건을 두 곳에 두지 않아.
  const runUiCommand = (command: string) => {
    if (!initialized || disposed || closing || root.querySelector("dialog[open]")) return;
    // 이름을 적던 중이면 먼저 끝내. 그대로 두면 탭 줄을 다시 그리지 않아 닫힌 탭이 남아 보여.
    if (renaming) (document.activeElement as HTMLElement | null)?.blur();
    if (command === "close-window" || command === "close-tab" && !current) { void requestExit(); return; }
    if (command === "close-tab") { closeSession(current!); return; }
    if (command === "replace") { if (current && !loading) openFind(true); return; }
    const kind = current ? documentKindOf(current.ticket.name) : null;
    const edit = command === "tidy" ? "tidy" : command === "format" ? { md: "table-align", sql: "sql", json: "json", txt: "tidy" }[kind ?? "txt"] : command === "checklist" || command === "toggle-task" ? kind === "md" ? command : "" : "";
    const button = root.querySelector<HTMLButtonElement>(edit ? `[data-edit="${edit}"]` : `[data-action="${command}"]`);
    if (!button || button.disabled || button.hidden) return;
    // 메뉴 안 단추를 click하면 접힌 메뉴로 초점이 가서 처리기만 불러.
    if (button.closest(".desktop-more")) button.onclick?.(new MouseEvent("click") as PointerEvent); else button.click();
  };
  // 전체 화면에서는 신호등 단추가 없어서 그 자리를 비워 두지 않아.
  const syncFullscreen = () => { void appWindow.isFullscreen().then(on => { root.toggleAttribute("data-fullscreen", on === true); }, () => { /* 확인하지 못하면 자리를 비워 둬. */ }); };
  const dispose = () => {
    if (disposed) return;
    disposed = true; cancelTabDrag(); clearTimeout(messageTimer); clearTimeout(statusFeedbackTimer); clearTimeout(replaceFeedbackTimer);
    outlineRefresh?.dispose(); comparison.dispose(); stopSearch(); stopCount(); clearInterval(diskTimer); window.removeEventListener("focus", focusDiskCheck);
    root.removeEventListener("compositionstart", compositionStart, true); root.removeEventListener("compositionend", compositionEnd, true);
    root.removeEventListener("close", resumePanels, true); window.removeEventListener("focus", regainFocus); document.removeEventListener("visibilitychange", regainFocus);
    clearTimeout(memoListTimer); clearTimeout(characterTimer); notesUi.dispose(); memosUi.dispose(); quickOpen.dispose(); tabSearch.dispose(); folderPicker.dispose(); notesImport.dispose(); preferencesUi?.dispose();
    recentEpoch++; recentListEpoch++; recoveryListEpoch++; recentPending.clear(); for (const session of recentTimers.keys()) cancelRecentTimer(session);
    for (const session of recoveryTimers.keys()) cancelRecoveryTimer(session); if (recoveryJob) recoveryJob.cancelled = true;
    if (recoveryDiscardDialog.open) recoveryDiscardDialog.close("cancel");
    if (trashDialog.open) trashDialog.close("cancel");
    if (reloadDialog.open) reloadDialog.close("cancel");
    if (folderDialog.open) folderDialog.close();
    host.removeEventListener("scroll", scrollPosition, true);
    for (const session of draftTimers.keys()) cancelDraftTimer(session);
    if (draftDialog.open) draftDialog.close("cancel");
    if (recentClearDialog.open) recentClearDialog.close("cancel");
    if (dialog.open) dialog.close("cancel");
    for (const remove of unlisten) remove();
    document.removeEventListener("keydown", keydown, true);
    document.removeEventListener("pointerdown", closeMoreOutside);
  };
  try {
    // 초기 IPC보다 먼저 라운드 listener를 설치해 초기화 중 요청도 보관해.
    // 전역 listen은 다른 창에 보낸 명령까지 받아. 저장·탭 닫기가 옆 창에서도 실행되지 않게 이 창 앞으로 온 것만 받아.
    const listenHere = <T>(event: string, handler: (event: Event<T>) => void) => listen<T>(event, handler, { target: { kind: "Window", label: appWindow.label } });
    unlisten.push(await listenHere<ExitRound>("noteweave:prepare-exit", event => prepareExit(event.payload)));
    unlisten.push(await listenHere<ExitCancelled>("noteweave:exit-cancelled", event => {
      const round = activeExit ?? pendingExit;
      if (!round || event.payload?.roundId !== round.roundId) return;
      retiredExitRounds.add(round.roundId);
      if (retiredExitRounds.size > 32) retiredExitRounds.delete(retiredExitRounds.values().next().value!);
      activeExit = null; pendingExit = null; closing = false; editor.setInteractionSuspended(!!releasing);
      if (dialog.open) dialog.close("cancel");
      message(event.payload.reason); update();
      // inert는 update()가 풀어. 그 전에는 편집기가 초점을 못 받아.
      if (!document.activeElement || document.activeElement === document.body) focusEditor();
      for (const session of sessions) { scheduleDraft(session); if (!session.draft) scheduleRecovery(session); }
      pendingWake = true;
      if (!operation) void drainPending();
    }));
    unlisten.push(await appWindow.onCloseRequested(event => { event.preventDefault(); if (!closing) void requestExit(); }));
    unlisten.push(await listenHere(DOCUMENT_CHANGED_EVENT, () => invalidatePanels()));
    unlisten.push(await listenHere<string>("noteweave:open-error", event => {
      if (typeof event.payload === "string") { openRefusal = { text: event.payload, at: Date.now() }; message(event.payload); }
      void invoke("desktop_take_open_errors").catch(error => message(errorText(error)));
    }));
    unlisten.push(await listenHere(DESKTOP_OPEN_EVENT, () => { pendingWake = true; void drainPending(); }));
    unlisten.push(await listenHere<FileCommand>(FILE_COMMAND_EVENT, ({ payload }) => {
      if (["new-document", "open", "save", "save-as", "save-copy"].includes(payload)) dispatchFileCommand(payload);
    }));
    // 웹의 resize는 전체 화면에서 나오는 동작이 끝나기 전에 와서, 창이 끝난 뒤 한 번 더 보내는 크기 이벤트를 써.
    unlisten.push(await listenHere("tauri://resize", syncFullscreen));
    unlisten.push(await listenHere<NotesImportProgress>(NOTES_IMPORT_EVENT, ({ payload }) => notesImport.progress(payload)));
    unlisten.push(await listenHere<string>(UI_COMMAND_EVENT, ({ payload }) => { if (typeof payload === "string") runUiCommand(payload); }));
    const startupErrors = await invoke<string[]>("desktop_take_open_errors");
    if (startupErrors.length) message(startupErrors.join("\n"));
    await preferencesUi.load();
    // 문서 폴더 접근 응답을 기다리는 동안에도 창 준비와 파일 명령을 진행해.
    void refreshMemos();
    await refreshDrafts(); await refreshRecents(); await refreshRecovery(); initialized = true; update(); await invoke("desktop_window_ready"); await drainExit(); pendingWake = true; await drainPending();
  } catch (error) { dispose(); throw error; }
  return dispose;
}
