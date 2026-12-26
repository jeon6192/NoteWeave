// Apple 메모 가져오기(notes_import.rs)의 명령 계약이야. importId는 시작한 창에서만 통해.
export const NOTES_IMPORT_EVENT = "noteweave:notes-import";
/** new는 처음 보는 메모만, changed는 바뀐 메모까지, all은 전에 가져온 메모까지 모두야. 어느 쪽도 있던 파일을 덮지 않아. */
export type NotesImportScope = "new" | "changed" | "all";
export type NotesImportProgress = { importId: string; phase: "reading"; done: number; total: number };
export type NotesImportNote = { index: number; title: string; folder: string; html: string;
  images: { ref: string; fileIndex: number }[]; files: { fileIndex: number; name: string; isImage: boolean }[]; links: { name: string; url: string }[] };
/** note가 없고 pending이면 아직 준비 중이야. 저장이나 건너뛰기 전에 다시 부르면 같은 메모가 와. */
export type NotesImportNext = { note: NotesImportNote | null; pending: boolean };
export type NotesImportIssue = { title: string; reason: string };
export type NotesImportResult = { imported: number; skipped: number; changed: number; locked: string[]; trashed: number;
  failed: NotesImportIssue[]; incomplete: NotesImportIssue[]; remaining: number; notices: string[]; folder: string };
