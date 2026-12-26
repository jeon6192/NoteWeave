// 원문 편집기와 읽기 화면. 본문은 CodeMirror 문서 하나에만 두고, 저장에 쓸 사본은 요청할 때 나눠서 내보내.
// 원문 정본은 CM6 EditorState 하나이고, EOL 표·읽기 화면·paste 변환은 모두 그 state에서 파생돼.
import { encodeClipboardPng, safeReaderPngDataUri, MAX_CLIPBOARD_PNG_BYTES } from "./clipboard-image.ts";
import { ChangeSet, EditorSelection, EditorState, Text, StateField, StateEffect, RangeSet, RangeSetBuilder, RangeValue, MapMode, Compartment, Prec } from "@codemirror/state";
import type { Extension, Range, Transaction } from "@codemirror/state";
import { Decoration, ViewPlugin, EditorView, keymap, lineNumbers, drawSelection, highlightActiveLine } from "@codemirror/view";
import type { DecorationSet, ViewUpdate } from "@codemirror/view";
import { history, historyKeymap, defaultKeymap, indentLess, indentMore, insertNewline, insertNewlineAndIndent, undo as cmUndo, redo as cmRedo, isolateHistory, invertedEffects } from "@codemirror/commands";
import { SearchCursor, searchKeymap } from "@codemirror/search";
import { syntaxTree, ensureSyntaxTree, syntaxHighlighting, defaultHighlightStyle, indentUnit, StreamLanguage } from "@codemirror/language";
import { insertNewlineContinueMarkupCommand, markdown } from "@codemirror/lang-markdown";
import { sql } from "@codemirror/lang-sql";
import { json } from "@codemirror/lang-json";
import { yaml } from "@codemirror/lang-yaml";
import { xml } from "@codemirror/lang-xml";
import { properties } from "@codemirror/legacy-modes/mode/properties";
import { toml } from "@codemirror/legacy-modes/mode/toml";
import MarkdownIt from "markdown-it";
import DOMPurify from "dompurify";
import { parseFragment, serialize, defaultTreeAdapter } from "parse5";
import type { DefaultTreeAdapterTypes as ReaderAst } from "parse5";
import { getTheme, editorTheme, markdownThemeTags } from "./themes.ts";
import { AID_IDS, DEFAULT_AIDS, DEFAULT_PREFERENCES, READER_COLORS, editorFontCss, fontFamilyValid, readerFontCss } from "./display-preferences.ts";
import type { DocumentPosition } from "./recents-contract.ts";
import type { DisplayPreferences, EditorAids, OutlineSnapshot } from "./display-preferences.ts";
import { aidExtensions, aidSummary, nextProblem } from "./editor-aids.ts";
import type { AidSummary } from "./editor-aids.ts";
import { aidFormatOf } from "./problems.ts";
import type { AidFormat } from "./problems.ts";
import type { ProblemChecker } from "./problem-checker.ts";
import { countInText, findInText, literalMatches, SearchAbortedError, SearchStaleError } from "./search.ts";
import type { MatchCount } from "./search.ts";
import { countCharacters, moveTableCell, taskAt, taskChange, toggleChecklist, toggleTasks } from "./text-edit.ts";
import type { EditKind, TextEdit } from "./text-edit.ts";
import { documentFormatOf } from "./document-target-contract.ts";
import { createDataTable } from "./data-table.ts";
import type { DataTableState } from "./data-table.ts";
import { DATA_VIEW_LIMIT_UTF16 } from "./data-view.ts";
import type { DataView, DataViewOptions } from "./data-view.ts";
import { createJsonTree } from "./json-tree.ts";
import type { JsonTreeState } from "./json-tree.ts";
import { captureSourceVisibleLine, readerElementForLine, READER_NODE_LIMIT, readerVisibleSourceLine } from "./reader-scroll.ts";

export type SyntaxMode = "auto" | "on" | "off";
export type DisplayOptions = { syntax: SyntaxMode; lineWrapping: boolean };
export type DisplayState = {
  requestedSyntax: SyntaxMode;
  languageEnabled: boolean;
  language: FileKind;
  languageBudgetUtf16: number;
  docLengthUtf16: number;
  lineWrapping: boolean;
  requestedLineWrapping: boolean;
  wrapBudgetUtf16: number;
  wrapDegradedReason: string | null;
  highlightStyle: string;
  parsedLength: number;
  viewport: { from: number; to: number };
};

export type EditorCheckpoint = {
  readonly state: EditorState; readonly version: number; readonly bom: boolean; readonly kind: FileKind; readonly aidFormat: AidFormat;
  readonly display: DisplayOptions; readonly displayOverride: DisplayOptions | undefined;
  readonly languageEnabled: boolean; readonly wrapField: ReturnType<typeof createWrapBudgetField>;
  readonly readerOn: boolean; readonly savedScroll: number; readonly savedScrollLeft: number; readonly savedView: SourceScroll | null; readonly scroll: SourceScroll | null; readonly top: number; readonly left: number;
  readonly readerTop: number; readonly readerEntryTop: number; readonly readerNavigation: number | null; readonly status: string | null;
  readonly statusLevel?: "info" | "warning" | "metadata";
  readonly treeState: { readonly version: number; readonly state: DataState } | null;
};

export type NoteEditor = {
  setInteractionSuspended(suspended: boolean): void;
  selectRange(from: number, to: number, expectedVersion: number): boolean;
  getPosition(): DocumentPosition;
  restorePosition(position: DocumentPosition, expectedVersion: number): { restored: boolean; clamped: boolean };
  clear(): void;
  checkpoint(): EditorCheckpoint;
  restore(checkpoint: EditorCheckpoint): void;
  load(chunks: AsyncIterable<string>, meta: { name: string; bom: boolean; display?: DisplayOptions; keepView?: boolean }): Promise<void>;
  adoptName(name: string): void;
  snapshot(): { version: number; utf16Length: number; chunks: Iterable<string> };
  insert(text: string, position?: number): void;
  find(query: string): { from: number; to: number } | null;
  findAsync(query: string, signal?: AbortSignal, direction?: "forward" | "backward"): Promise<{ from: number; to: number } | null>;
  // 찾기 막대 보조: 선택 글자 가져오기, 선택 줄 수, 일치 개수, 바꾸기.
  selectedText(maxLength: number): string | null;
  selectionSummary(): { lines: number; chars: number | null } | null;
  // 줄바꿈을 뺀 글자 수야. 너무 큰 문서는 세지 않고 null을 줘.
  characterCount(): { chars: number; nonSpace: number } | null;
  // 편집 메뉴 명령을 Undo 한 번으로 적용하고 안내 문구를 돌려줘.
  edit(command: (state: EditorState, kind: EditKind) => TextEdit): string;
  countMatches(query: string, signal?: AbortSignal): Promise<MatchCount & { onMatch: boolean }>;
  replaceSelection(query: string, replacement: string): boolean;
  replaceAll(query: string, replacement: string): number | null;
  undo(): boolean;
  redo(): boolean;
  setReader(enabled: boolean): void;
  // 지금 보이는 화면(원문 또는 JSON 트리)에 초점을 줘.
  focus(): void;
  setPreferences(preferences: DisplayPreferences): void;
  /** 상태 줄에 보여 줄 편집 도우미의 요약이야. */
  aidSummary(): AidSummary;
  /** 다음(-1이면 이전) 문법 오류나 로그 오류 줄로 옮기고 이유를 돌려줘. 없으면 null이야. */
  nextProblem(direction: 1 | -1): string;
  getOutline(): OutlineSnapshot;
  navigateOutline(from: number, expectedVersion: number): boolean;
  paste(data: { plain?: string; html?: string }, mode?: "default" | "plain"): { notice?: string };
  readonly version: number;
  readonly length: number;
  readonly selection: { anchor: number; head: number };
  readonly displayState: DisplayState;
};

// ---------------------------------------------------------------------------
// EOL 표: CM6는 \r\n·\r·\n을 모두 줄 구분으로 읽고 내부에서는 길이 1로 다뤄.
// 원래 EOL은 "기본 EOL + 기본과 다른 줄 끝 위치의 마크"로 따로 보존하고 변경마다 ChangeSet으로 매핑해.

export type EolKind = "lf" | "crlf" | "cr";
const EOL_TEXT: Record<EolKind, string> = { lf: "\n", crlf: "\r\n", cr: "\r" };
const KIND_ORDER: EolKind[] = ["lf", "crlf", "cr"];

class EolMark extends RangeValue {
  readonly kind: EolKind;
  constructor(kind: EolKind) {
    super();
    this.kind = kind;
  }
  eq(other: RangeValue): boolean {
    return other instanceof EolMark && other.kind === this.kind;
  }
}
// 줄 끝 바로 앞 위치에 놓인 점 마크야. 그 줄 끝 문자 자체가 지워질 때만 사라지고(TrackAfter),
// 줄 끝 앞에 입력하면 줄 끝과 함께 오른쪽으로 밀려(assoc 1).
EolMark.prototype.startSide = 1;
EolMark.prototype.endSide = 1;
EolMark.prototype.mapMode = MapMode.TrackAfter;
const MARKS: Record<EolKind, EolMark> = { lf: new EolMark("lf"), crlf: new EolMark("crlf"), cr: new EolMark("cr") };

export type EolTable = { readonly defaultKind: EolKind; readonly marks: RangeSet<EolMark> };

/** 이 범위의 줄 끝이 서로 다른지 봐. 줄을 옮기면 줄 끝 방식이 바뀔 수 있는 문서를 가려내. */
export function mixedEolIn(table: EolTable, from: number, to: number): boolean {
  let mixed = false;
  table.marks.between(from, to, (_from, _to, value) => { if (value.kind !== table.defaultKind) { mixed = true; return false; } return undefined; });
  return mixed;
}
export function eolKindAt(table: EolTable, pos: number): EolKind {
  let kind = table.defaultKind;
  table.marks.between(pos, pos, (from, _to, value) => {
    if (from === pos) {
      kind = value.kind;
      return false;
    }
    return undefined;
  });
  return kind;
}

// 새 줄은 삽입 지점이 속한 줄의 기존 EOL을 따르고, 마지막 줄이면 바로 앞 줄 끝을 따라. 줄 끝이 없으면 기본(LF).
function nearestKind(table: EolTable, doc: Text, pos: number): EolKind {
  const line = doc.lineAt(pos);
  if (line.number < doc.lines) return eolKindAt(table, line.to);
  if (line.number > 1) return eolKindAt(table, doc.line(line.number - 1).to);
  return table.defaultKind;
}

export function mapEolTable(table: EolTable, oldDoc: Text, changes: ChangeSet): EolTable {
  let marks = table.marks.map(changes);
  const add: Range<EolMark>[] = [];
  changes.iterChanges((_fromA, toA, fromB, _toB, inserted) => {
    if (inserted.lines < 2) return;
    const kind = nearestKind(table, oldDoc, toA);
    if (kind === table.defaultKind) return;
    for (let i = 1; i < inserted.lines; i++) add.push(MARKS[kind].range(fromB + inserted.line(i).to));
  });
  if (add.length) marks = marks.update({ add, sort: true });
  return { defaultKind: table.defaultKind, marks };
}

// 지운 줄 끝은 마크와 함께 사라져서, Undo/Redo가 같은 위치에 줄 끝을 다시 넣어도 근접 규칙만으로는 원래 종류를 몰라.
// 그래서 줄 끝을 지우는 transaction마다 "지워진 줄 끝 위치(되돌린 뒤 doc 좌표)와 원래 종류"를 history의
// inverted effect로 남기고, 그 effect가 실린 Undo/Redo transaction에서 해당 위치의 종류를 정확히 덮어써.
// 비용은 지운 줄 수에 비례하고 타이핑처럼 지우는 줄 끝이 없는 변경은 effect를 만들지 않아.
type EolRestore = { readonly pos: number; readonly kind: EolKind };

const restoreEol = StateEffect.define<readonly EolRestore[]>({
  map: (value, mapping) => value.map((r) => ({ pos: mapping.mapPos(r.pos, 1), kind: r.kind })),
});

function deletedBreaks(table: EolTable, oldDoc: Text, changes: ChangeSet): EolRestore[] {
  const out: EolRestore[] = [];
  changes.iterChangedRanges((fromA, toA) => {
    if (fromA === toA) return;
    for (let line = oldDoc.lineAt(fromA); line.to < toA && line.number < oldDoc.lines; line = oldDoc.line(line.number + 1)) {
      if (line.to >= fromA) out.push({ pos: line.to, kind: eolKindAt(table, line.to) });
    }
  });
  return out;
}

function applyEolRestore(table: EolTable, doc: Text, restores: readonly EolRestore[]): EolTable {
  const valid = restores.filter((r) => r.pos < doc.length && doc.lineAt(r.pos).to === r.pos);
  if (!valid.length) return table;
  const positions = new Set(valid.map((r) => r.pos));
  let lo = Infinity;
  let hi = -Infinity;
  for (const r of valid) {
    lo = Math.min(lo, r.pos);
    hi = Math.max(hi, r.pos);
  }
  const add = valid.filter((r) => r.kind !== table.defaultKind).map((r) => MARKS[r.kind].range(r.pos));
  const marks = table.marks.update({ add, sort: true, filterFrom: lo, filterTo: hi, filter: (from) => !positions.has(from) });
  return { defaultKind: table.defaultKind, marks };
}

export const eolField = StateField.define<EolTable>({
  create: () => ({ defaultKind: "lf", marks: RangeSet.empty }),
  update: (value, tr) => {
    let next = tr.docChanged ? mapEolTable(value, tr.startState.doc, tr.changes) : value;
    for (const e of tr.effects) if (e.is(restoreEol)) next = applyEolRestore(next, tr.state.doc, e.value);
    return next;
  },
  provide: (field) =>
    invertedEffects.of((tr) => {
      if (!tr.docChanged) return [];
      const restores = deletedBreaks(tr.startState.field(field), tr.startState.doc, tr.changes);
      return restores.length ? [restoreEol.of(restores)] : [];
    }),
});

// ---------------------------------------------------------------------------
// load: chunk 경계에 걸친 \r\n을 이어 읽고, 전부 받은 뒤에만 Text rope를 만들어. 실패하면 아무것도 발행하지 않아.

export type LoadStats = { lf: number; crlf: number; cr: number; finalNewline: boolean; lines: number; utf16Length: number };
export type LoadedDoc = { text: Text; eol: EolTable; stats: LoadStats };

const BREAK_RE = /[\r\n]/g;

export async function assembleChunks(chunks: AsyncIterable<string> | Iterable<string>): Promise<LoadedDoc> {
  const lines: string[] = [];
  let parts: string[] = [];
  let kinds = new Uint8Array(1024);
  let breaks = 0;
  let pendingCR = false;
  const counts = [0, 0, 0];
  const endLine = (k: number) => {
    lines.push(parts.length === 1 ? parts[0] : parts.join(""));
    parts = [];
    if (breaks === kinds.length) {
      const grown = new Uint8Array(kinds.length * 2);
      grown.set(kinds);
      kinds = grown;
    }
    kinds[breaks++] = k;
    counts[k]++;
  };
  for await (const chunk of chunks) {
    if (typeof chunk !== "string") throw new TypeError("읽은 내용의 형식이 맞지 않아요");
    if (chunk.length === 0) continue;
    let i = 0;
    if (pendingCR) {
      pendingCR = false;
      if (chunk.charCodeAt(0) === 10) {
        endLine(1);
        i = 1;
      } else endLine(2);
    }
    while (i < chunk.length) {
      BREAK_RE.lastIndex = i;
      const m = BREAK_RE.exec(chunk);
      if (!m) {
        parts.push(i === 0 ? chunk : chunk.slice(i));
        break;
      }
      const j = m.index;
      if (j > i) parts.push(chunk.slice(i, j));
      if (chunk.charCodeAt(j) === 10) {
        endLine(0);
        i = j + 1;
      } else if (j + 1 < chunk.length) {
        if (chunk.charCodeAt(j + 1) === 10) {
          endLine(1);
          i = j + 2;
        } else {
          endLine(2);
          i = j + 1;
        }
      } else {
        pendingCR = true;
        i = j + 1;
      }
    }
  }
  if (pendingCR) endLine(2);
  lines.push(parts.join(""));

  let def = 0;
  for (let k = 1; k < 3; k++) if (counts[k] > counts[def]) def = k;
  const builder = new RangeSetBuilder<EolMark>();
  let pos = 0;
  for (let b = 0; b < breaks; b++) {
    pos += lines[b].length;
    if (kinds[b] !== def) builder.add(pos, pos, MARKS[KIND_ORDER[kinds[b]]]);
    pos += 1;
  }
  const text = Text.of(lines);
  return {
    text,
    eol: { defaultKind: KIND_ORDER[def], marks: builder.finish() },
    stats: {
      lf: counts[0],
      crlf: counts[1],
      cr: counts[2],
      finalNewline: breaks > 0 && lines[lines.length - 1] === "",
      lines: lines.length,
      utf16Length: text.length + counts[1],
    },
  };
}

// ---------------------------------------------------------------------------
// snapshot: 캡처한 immutable doc·EOL 표·BOM으로 저장 문자열을 순회해. 문서 전체 문자열을 만들지 않아.
// 262144 UTF-16 code unit 상한이면 UTF-8로 최대 768KiB라서 약 1MiB 이하가 보장돼.

export const SNAPSHOT_CHUNK_UTF16 = 262144;

const isHighSurrogate = (c: number) => c >= 0xd800 && c <= 0xdbff;

export function* iterateSnapshot(doc: Text, eol: EolTable, bom: boolean, cap: number = SNAPSHOT_CHUNK_UTF16): Generator<string> {
  const pending: string[] = [];
  const ready: string[] = [];
  let size = 0;
  const add = (s: string) => {
    let i = 0;
    while (i < s.length) {
      const room = cap - size;
      const rest = s.length - i;
      if (rest <= room) {
        pending.push(i === 0 ? s : s.slice(i));
        size += rest;
        return;
      }
      let cut = i + room;
      if (room > 0 && isHighSurrogate(s.charCodeAt(cut - 1))) cut--;
      if (cut > i) {
        pending.push(s.slice(i, cut));
        size += cut - i;
        i = cut;
      }
      ready.push(pending.join(""));
      pending.length = 0;
      size = 0;
    }
  };
  if (bom) add("﻿");
  const cursor = eol.marks.iter();
  const it = doc.iterLines();
  let pos = 0;
  for (let n = 1; !it.next().done; n++) {
    const line = it.value;
    add(line);
    pos += line.length;
    if (n < doc.lines) {
      while (cursor.value && cursor.from < pos) cursor.next();
      add(EOL_TEXT[cursor.value && cursor.from === pos ? cursor.value.kind : eol.defaultKind]);
      pos += 1;
    }
    while (ready.length) yield ready.shift()!;
  }
  if (size > 0) yield pending.join("");
}

export function snapshotOf(state: EditorState, bom: boolean, version: number): { version: number; utf16Length: number; chunks: Iterable<string> } {
  const doc = state.doc;
  const eol = state.field(eolField);
  let marked = 0;
  let markedCrlf = 0;
  for (const c = eol.marks.iter(); c.value; c.next()) {
    marked++;
    if (c.value.kind === "crlf") markedCrlf++;
  }
  const breaks = doc.lines - 1;
  const crlf = (eol.defaultKind === "crlf" ? breaks - marked : 0) + markedCrlf;
  return {
    version,
    utf16Length: doc.length + crlf + (bom ? 1 : 0),
    chunks: { [Symbol.iterator]: () => iterateSnapshot(doc, eol, bom) },
  };
}

// ---------------------------------------------------------------------------
// paste 변환. 표 출력은 DOM 없이 시험할 수 있게 셀 행렬 → 원문으로 분리했어.

export { tableToSource, escapeHtmlText } from "./table-source.ts";
export type { TableCell, TableRow } from "./table-source.ts";
export { classifyPastedHtml, convertPastedHtml } from "./paste-html.ts";
export type { ConvertedHtml, PasteHtmlKind } from "./paste-html.ts";
import { convertPastedHtml, pastedTextBesideImage } from "./paste-html.ts";
import type { ConvertedHtml } from "./paste-html.ts";

// paste 경로 결정. DOM 변환은 convert로 받아서 이 결정 자체는 DOM 없이 시험할 수 있어.
export function planPaste(
  data: { plain?: string; html?: string },
  plainContext: boolean,
  mode: "default" | "plain",
  convert: (html: string) => ConvertedHtml,
  context?: { before: string; after: string },
): { insert: string | null; notices: string[] } {
  const notices: string[] = [];
  if (data.html && !(plainContext || mode === "plain")) {
    const conv = convert(data.html);
    if (conv.kind === "structure" && conv.lossy) {
      notices.push("서식을 바꾸면 빠지는 글자가 있어서 글자만 넣었어요");
      return { insert: data.plain ?? conv.text, notices };
    }
    if (conv.kind === "structure") {
      let insert = conv.markdown;
      if (conv.block && insert && context) {
        // 앞/뒤 각각 최대 두 글자만 받아 기존 본문을 복제하지 않아.
        // 삽입 문자열에 경계도 포함해 같은 transaction/한 번 Undo로 처리해.
        const leading = /^\n*/.exec(insert.slice(0, 2))![0].length;
        const trailing = /\n*$/.exec(insert.slice(-2))![0].length;
        const before = /\n*$/.exec(context.before)![0].length;
        const after = /^\n*/.exec(context.after)![0].length;
        const prefix = context.before ? "\n".repeat(Math.max(0, 2 - before - leading)) : "";
        const suffix = context.after ? "\n".repeat(Math.max(0, 2 - after - trailing)) : "";
        insert = prefix + insert + suffix;
      }
      return { insert, notices: [...conv.notices] };
    }
    if (data.plain !== undefined) return { insert: data.plain, notices };
    notices.push("plain 없이 HTML만 있어서 글자만 넣었어요(서식/줄 구조 손실 가능)");
    return { insert: conv.text, notices };
  }
  if (data.plain !== undefined) return { insert: data.plain, notices };
  if (data.html) {
    notices.push("plain 없이 HTML만 있어서 글자만 넣었어요(서식/줄 구조 손실 가능)");
    return { insert: convert(data.html).text, notices };
  }
  notices.push("붙여넣을 글이 없어요. 이 형식은 아직 붙여넣을 수 없어요");
  return { insert: null, notices };
}

// ---------------------------------------------------------------------------
// Reader: 같은 미저장 state에서 파생해. 원격 이미지/링크 자동 요청 0, 위험 요소/URL/style 차단.

export const READER_BUDGET_UTF16 = 2 * 1024 * 1024;
const READER_URL_LIMIT = 8192;
export function safeReaderHref(value: string): boolean {
  if (!value || value.trim() !== value) return false;
  // 웹 주소는 %25나 %0A가 들어 있어도 정상이라 풀어 보지 않아.
  if (/^https?:\/\//i.test(value)) {
    if (value.length > READER_URL_LIMIT || /[\u0000-\u0020\u007f-\u009f\\]/.test(value)) return false;
    try { return !!new URL(value).hostname; } catch { return false; }
  }
  if (value.length > 1024) return false;
  if (/^noteweave:note\/[A-Za-z0-9-]{1,128}$/.test(value)) return true;
  let decoded = value;
  for (let i = 0; i < 3; i++) {
    let next: string; try { next = decodeURIComponent(decoded); } catch { return false; }
    if (next === decoded) break; decoded = next;
  }
  if (/[\u0000-\u001f\u007f-\u009f\\]/.test(decoded) || /%[0-9a-f]{2}/i.test(decoded)) return false;
  if (/^mailto:/i.test(decoded)) return /^mailto:/i.test(value) && decoded.length > 7;
  if (decoded.startsWith("#")) return true;
  return !decoded.startsWith("/") && !decoded.includes("//") && !decoded.includes(":") && /\.(md|sql|txt|json)$/i.test(decoded.split(/[?#]/, 1)[0]);
}
/** 문서 옆의 파일을 가리키는 상대 경로만 퍼센트 인코딩된 모양으로 돌려줘. 실제로 읽어도 되는 자리인지는 host가 다시 확인해. */
export function relativeReference(value: string): string | null {
  if (!value || value.length > 4096) return null;
  let reference: string, decoded: string;
  try { reference = reader.normalizeLink(value); decoded = decodeURIComponent(reference); } catch { return null; }
  if (/[\u0000-\u001f\u007f-\u009f\\]/.test(decoded) || /^[a-z][a-z\d+.-]*:/i.test(decoded) || /[?#]/.test(reference)) return null;
  return decoded.split("/").some(part => !part || part === "..") ? null : reference;
}
/** 문서 바로 옆 첨부 폴더(`<이름> 첨부 <16진수 6자리>/`)의 파일을 가리키는 링크인지 봐. host의 attachment_tail처럼 a~f가 있어야 첨부야. */
export function attachmentReference(value: string): string | null {
  const reference = relativeReference(value);
  return reference && /^(?:\.\/)?(?!\.)[^/:]+ 첨부 (?=\d*[a-f])[\da-f]{6}\/(?!\.)[^/:]+$/i.test(decodeURIComponent(reference).normalize("NFC")) ? reference : null;
}
const SAFE_READER_URI = /^(?:https?:|mailto:|#|[^:/\\\s])/i;
const READER_TAGS = ["img", "p", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "blockquote", "pre", "code", "em", "strong", "s", "del", "a", "hr", "br", "table", "thead", "tbody", "tfoot", "tr", "th", "td", "span"];
const READER_ATTRS = ["src", "alt", "href", "title", "colspan", "rowspan", "start", "class", "data-source-line"];

const reader = new MarkdownIt({ html: true, linkify: false, typographer: false });
// 상대 경로는 이미지에서만 모두 받아. 링크와 링크 정의까지 받으면 `[참고]: 내일까지` 같은 글이 화면에서 사라져.
let inImage = false, attachmentLinks = false;
reader.validateLink = (url: string) => safeReaderHref(url) || safeReaderPngDataUri(url) || (inImage ? !!relativeReference(url) : attachmentLinks && !!attachmentReference(url));
for (const name of ["image", "link"]) {
  const { ruler } = new MarkdownIt().inline; ruler.enableOnly(name);
  const [rule] = ruler.getRules("");
  reader.inline.ruler.at(name, (state, silent) => {
    const outer = inImage; inImage = name === "image";
    try { return rule(state, silent); } finally { inImage = outer; }
  });
}
/** 이번에 그리는 화면에서만 통하는 자리표야. 문서에 적힌 글은 nonce를 알 수 없어서 흉내 낼 수 없어. */
type ReaderTask = { line: number; checked: boolean; label: string };
type ReaderImage = { reference: string; alt: string };
export type ReaderSlots = { nonce: string; tasks: ReaderTask[]; images: ReaderImage[] | null; attachments: boolean };
type ReaderEnv = { slots?: ReaderSlots };
reader.renderer.rules.image = (tokens, idx, _options, env) => {
  const source = String(tokens[idx].attrGet("src") ?? ""), alt = reader.utils.escapeHtml(tokens[idx].content);
  return safeReaderPngDataUri(source) || (env as ReaderEnv | undefined)?.slots?.images && relativeReference(source) ? `<img src="${reader.utils.escapeHtml(source)}" alt="${alt}">`
    : `<span class="nw-image-blocked">[이미지 미지원: ${alt}]</span>`;
};
reader.core.ruler.push("nw_tasks", state => {
  const { slots } = state.env as ReaderEnv, { tokens } = state;
  if (!slots) return;
  for (let i = 0; i + 2 < tokens.length; i++) {
    const inline = tokens[i + 2], first = inline.children?.[0];
    if (tokens[i].type !== "list_item_open" || tokens[i + 1].type !== "paragraph_open" || first?.type !== "text" || !inline.map) continue;
    const mark = /^\[([ xX])\](?=[ \t\n]|$)/.exec(inline.content);
    if (!mark || !first.content.startsWith(mark[0])) continue;
    first.content = first.content.slice(mark[0].length).trimStart();
    const slot = new state.Token("html_inline", "", 0), label = inline.children!.map(token => token.type === "softbreak" ? " " : token.type === "html_inline" ? "" : token.content).join("").trim();
    slot.content = `<span class="nw-task-${slots.nonce}-${slots.tasks.length}"></span>`;
    slots.tasks.push({ line: inline.map[0], checked: mark[1] !== " ", label: Array.from(label.slice(0, 400)).slice(0, 80).join("") });
    inline.children!.unshift(slot);
    tokens[i].attrJoin("class", "nw-task-item");
  }
});
reader.core.ruler.push("nw_source_line", (state) => {
  for (const t of state.tokens) if (t.map && t.block && t.type !== "inline") t.attrSet("data-source-line", String(t.map[0]));
  return true;
});

export function markdownToReaderHtml(src: string, slots?: ReaderSlots): string {
  attachmentLinks = !!slots?.attachments;
  return reader.render(src, { slots } satisfies ReaderEnv);
}

class ReaderMediaBudgetError extends Error {}
const READER_HTML_LIMIT = 4 * 1024 * 1024;
// 브라우저 HTML parser에 외부 src가 들어가기 전, 이미 설치된 pure parser로 URI를 거둬.
function stageReaderMedia(html: string, slots?: ReaderSlots): string {
  if (html.length > READER_HTML_LIMIT) throw new ReaderMediaBudgetError();
  let nodes = 0;
  const allocate = () => { if (++nodes > READER_NODE_LIMIT) throw new ReaderMediaBudgetError(); };
  const adapter: typeof defaultTreeAdapter = { ...defaultTreeAdapter,
    createDocument() { allocate(); return defaultTreeAdapter.createDocument(); },
    createDocumentFragment() { allocate(); return defaultTreeAdapter.createDocumentFragment(); },
    createElement(...args) { allocate(); return defaultTreeAdapter.createElement(...args); },
    createCommentNode(data) { allocate(); return defaultTreeAdapter.createCommentNode(data); },
    createTextNode(value) { allocate(); return defaultTreeAdapter.createTextNode(value); },
    setDocumentType(document, ...args) { if (!document.childNodes.some(node => node.nodeName === "#documentType")) allocate(); defaultTreeAdapter.setDocumentType(document, ...args); },
    // 기본 insertText는 defaultTreeAdapter.createTextNode를 직접 불러 wrapper를 우회해.
    insertText(parent, text) {
      const previous = parent.childNodes[parent.childNodes.length - 1];
      if (previous && defaultTreeAdapter.isTextNode(previous)) previous.value += text;
      else defaultTreeAdapter.appendChild(parent, adapter.createTextNode(text));
    },
    insertTextBefore(parent, text, reference) {
      const previous = parent.childNodes[parent.childNodes.indexOf(reference) - 1];
      if (previous && defaultTreeAdapter.isTextNode(previous)) previous.value += text;
      else defaultTreeAdapter.insertBefore(parent, adapter.createTextNode(text), reference);
    },
  };
  const fragment = parseFragment(html, { treeAdapter: adapter }); let images = 0, chars = 0;
  const forbidden = new Set(["style", "script", "iframe", "svg", "math", "object", "embed", "link", "meta", "base", "template", "noscript", "noembed", "noframes", "xmp", "plaintext"]);
  const clean = (parent: ReaderAst.ParentNode) => {
    const children: ReaderAst.ChildNode[] = [];
    for (const node of parent.childNodes) {
      if (!("tagName" in node)) { children.push(node); continue; }
      if (forbidden.has(node.tagName)) continue;
      const attrs = node.attrs.filter(attr => !attr.namespace && READER_ATTRS.includes(attr.name) && (attr.name !== "src" || node.tagName === "img"));
      if (node.tagName === "img") {
        const source = attrs.find(attr => attr.name === "src")?.value ?? "", alt = (attrs.find(attr => attr.name === "alt")?.value || "이미지").slice(0, 160);
        const reference = slots?.images ? relativeReference(source) : null;
        if (reference) {
          // 주소는 문서 밖에 따로 두고 자리만 남겨. 브라우저는 우리가 만든 blob: 주소만 받아.
          node.tagName = "span"; node.nodeName = "span"; node.attrs = [{ name: "class", value: `nw-image-${slots!.nonce}-${slots!.images!.length}` }];
          slots!.images!.push({ reference, alt }); children.push(node); continue;
        }
        const safe = safeReaderPngDataUri(source), withinBudget = images < 4 && chars + source.length <= 512 * 1024;
        if (!safe || !withinBudget) {
          const notice = adapter.createTextNode(`[${alt}: ${safe ? "읽기 이미지 4개/합쳐서 512KB 표시 한도 초과" : "허용된 PNG가 아니어서 표시하지 않았어요"}]`); notice.parentNode = parent; children.push(notice); continue;
        }
        images++; chars += source.length;
      }
      node.attrs = node.tagName === "img" ? attrs.filter(attr => attr.name === "src" || attr.name === "alt") : attrs; clean(node); children.push(node);
    }
    parent.childNodes = children;
  };
  clean(fragment); const staged = serialize(fragment);
  if (staged.length > READER_HTML_LIMIT) throw new ReaderMediaBudgetError();
  return staged;
}

function sanitizeReader(html: string, slots?: ReaderSlots): DocumentFragment | null {
  if (!DOMPurify.isSupported) return null;
  const frag = DOMPurify.sanitize(stageReaderMedia(html, slots), {
    ALLOWED_TAGS: READER_TAGS,
    ALLOWED_ATTR: READER_ATTRS,
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    ALLOWED_URI_REGEXP: SAFE_READER_URI,
    // URL이 아닌 숫자 속성은 URI 정규식 대신 아래의 태그/정수/범위 검사로 제한해.
    ADD_URI_SAFE_ATTR: ["rowspan", "colspan", "start", "data-source-line"],
    FORBID_TAGS: ["style", "script", "iframe", "svg", "math", "form", "object", "embed", "link", "meta", "base", "input"],
    FORBID_ATTR: ["style", "srcset"],
    RETURN_DOM_FRAGMENT: true,
  }) as unknown as DocumentFragment;
  let images = 0, imageChars = 0;
  for (const image of frag.querySelectorAll("img")) {
    const source = image.getAttribute("src") ?? "", alt = Array.from((image.getAttribute("alt") || "이미지").slice(0, 320)).slice(0, 160).join("");
    image.removeAttribute("src");
    const safe = safeReaderPngDataUri(source), withinBudget = images < 4 && imageChars + source.length <= 512 * 1024;
    if (!safe || !withinBudget) {
      const notice = document.createElement("span"); notice.className = "nw-image-blocked";
      notice.textContent = `[${alt}: ${safe ? "읽기 이미지 4개/합쳐서 512KB 표시 한도 초과" : "허용된 PNG가 아니어서 표시하지 않았어요"}]`; image.replaceWith(notice); continue;
    }
    images++; imageChars += source.length; image.setAttribute("src", source); image.setAttribute("alt", alt);
    image.classList.add("nw-pasted-image"); image.style.cssText = "display:block;max-width:min(100%,480px);max-height:320px;width:auto;height:auto;object-fit:contain";
  }
  for (const anchor of frag.querySelectorAll("a")) {
    const href = anchor.getAttribute("href") ?? "";
    anchor.removeAttribute("data-reader-href");
    const attachment = slots?.attachments ? attachmentReference(href) : null;
    if (attachment) { anchor.setAttribute("data-reader-attachment", attachment); anchor.setAttribute("href", "#"); continue; }
    if (!safeReaderHref(href)) { anchor.removeAttribute("href"); continue; }
    anchor.setAttribute("data-reader-href", href); anchor.setAttribute("href", "#");
  }
  for (const el of Array.from(frag.querySelectorAll("[class]"))) {
    const keep = Array.from(el.classList).filter((c) => /^(?:language-[\w+-]+|nw-[\w-]+)$/.test(c));
    if (keep.length) el.className = keep.join(" ");
    else el.removeAttribute("class");
  }
  for (const el of Array.from(frag.querySelectorAll("[rowspan],[colspan],[start],[data-source-line]"))) {
    for (const a of ["rowspan", "colspan", "start", "data-source-line"]) {
      const v = el.getAttribute(a);
      if (v === null) continue;
      const valid = a === "rowspan" || a === "colspan"
        ? /^(?:TD|TH)$/.test(el.tagName) && /^[1-9][0-9]{0,3}$/.test(v) && Number(v) <= 1000
        : a === "start"
          ? el.tagName === "OL" && /^-?[0-9]{1,10}$/.test(v) && Math.abs(Number(v)) <= 1_000_000_000
          : /^(?:0|[1-9][0-9]{0,9})$/.test(v) && Number(v) <= 1_000_000_000;
      if (!valid) el.removeAttribute(a);
    }
  }
  return frag;
}

// ---------------------------------------------------------------------------

// host 응답과 직접 API 호출을 모두 검증한 뒤에만 표시를 바꿔.
export function checkedDisplayPreferences(value: unknown): DisplayPreferences {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("표시 설정 형식이 올바르지 않아요");
  const p = value as Record<string, unknown>;
  const editorFont = p.editorFont === undefined ? DEFAULT_PREFERENCES.editorFont : p.editorFont;
  const indentSize = p.indentSize === undefined ? DEFAULT_PREFERENCES.indentSize : p.indentSize;
  const memoAutoSave = p.memoAutoSave === undefined ? DEFAULT_PREFERENCES.memoAutoSave : p.memoAutoSave;
  const integer = (key: string, min: number, max: number) => typeof p[key] === "number" && Number.isInteger(p[key]) && (p[key] as number) >= min && (p[key] as number) <= max;
  if (p.schemaVersion !== 1 || !integer("editorFontSize", 12, 28) || !integer("readerFontSize", 12, 28) || !integer("readerWidth", 480, 1040)
    || typeof editorFont !== "string" || !fontFamilyValid(editorFont) || (indentSize !== 2 && indentSize !== 4)
    || typeof p.readerLineHeight !== "number" || !Number.isFinite(p.readerLineHeight) || p.readerLineHeight < 1.3 || p.readerLineHeight > 2.2
    || !["paper", "night", "sepia"].includes(p.readerStyle as string) || typeof p.readerFont !== "string" || (!["system", "serif"].includes(p.readerFont) && !fontFamilyValid(p.readerFont))
    || ["lineWrapping", "lineNumbers", "outlineVisible"].some(key => typeof p[key] !== "boolean") || typeof memoAutoSave !== "boolean") throw new Error("표시 설정의 범위/선택값이 올바르지 않아요");
  const appThemeId = p.appThemeId === undefined ? "noteweave" : p.appThemeId;
  // 모르는 항목은 버리고 없는 항목은 처음 값으로 채워. 버전이 달라도 설정 전체가 막히지 않아.
  const saved = p.aids === undefined ? {} : p.aids as Record<string, unknown>;
  if (!saved || typeof saved !== "object" || Array.isArray(saved) || AID_IDS.some(id => saved[id] !== undefined && typeof saved[id] !== "boolean")) throw new Error("편집 도우미 설정이 올바르지 않아요");
  const aids = Object.fromEntries(AID_IDS.map(id => [id, saved[id] ?? DEFAULT_AIDS[id]])) as EditorAids;
  if (typeof appThemeId !== "string") throw new Error("앱 테마 선택값이 올바르지 않아요");
  getTheme(appThemeId);
  return { ...Object.fromEntries(Object.keys(DEFAULT_PREFERENCES).map(key => [key, p[key]])), appThemeId, editorFont, indentSize, memoAutoSave, aids } as DisplayPreferences;
}
const editorPreferenceExtensions = (preferences: DisplayPreferences): Extension => [
  EditorView.theme({
    "&": { fontSize: `${preferences.editorFontSize}px` },
    ".cm-content, .cm-gutters, .nw-sticky": { fontFamily: editorFontCss(preferences.editorFont) },
  }),
  indentUnit.of(" ".repeat(preferences.indentSize)),
  EditorState.tabSize.of(preferences.indentSize),
];
const requestWrapping = StateEffect.define<boolean>();
export const LANGUAGE_BUDGET_UTF16 = 4 * 1024 * 1024;
export const DEFAULT_DISPLAY: DisplayOptions = { syntax: "auto", lineWrapping: false };
// 이 크기를 넘으면 자동 줄바꿈이 화면을 오래 막아서 줄여.
export const WRAP_LINE_BUDGET_UTF16 = 100000;
const WRAP_REASON = "한 줄이 10만 자를 넘어서 자동 줄바꿈만 껐어요. 편집·찾기·저장·실행 취소는 그대로 쓸 수 있어요";
type WrapBudgetState = { requested: boolean; effective: boolean; reason: string | null };
function exceedsWrapBudget(doc: Text, from = 0, to = doc.length): boolean {
  let length = 0;
  const cursor = doc.iterRange(from, to);
  for (cursor.next(); !cursor.done; cursor.next()) {
    if (cursor.lineBreak) length = 0;
    else if ((length += cursor.value.length) > WRAP_LINE_BUDGET_UTF16) return true;
  }
  return false;
}
// StateField→contentAttributes는 View가 해당 transaction을 그리기 전에 결정돼.
// Undo/Redo·native 키 입력도 같은 경로를 타고, 완화된 state는 load 전까지 다시 켜지 않아.
export function createWrapBudgetField(requested: boolean): StateField<WrapBudgetState> {
  return StateField.define<WrapBudgetState>({
    create: state => {
      const degraded = requested && exceedsWrapBudget(state.doc);
      return { requested, effective: requested && !degraded, reason: degraded ? WRAP_REASON : null };
    },
    update: (value, tr) => {
      for (const effect of tr.effects) if (effect.is(requestWrapping)) {
        const degraded = effect.value && exceedsWrapBudget(tr.newDoc);
        return { requested: effect.value, effective: effect.value && !degraded, reason: degraded ? WRAP_REASON : null };
      }
      if (!value.effective || !tr.docChanged) return value;
      let degraded = false, from = -1, to = -1;
      const scan = () => { if (from >= 0 && !degraded) degraded = exceedsWrapBudget(tr.newDoc, from, to); };
      tr.changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
        // 삽입/삭제/줄 합치기의 양쪽 연결 문맥만 유한하게 살펴. lineAt은 긴 줄 문자열을 만들 수 있어 쓰지 않아.
        // 한꺼번에 많이 바꾸면 문맥이 겹치니 이어 붙여서 한 번만 훑어.
        const start = Math.max(0, fromB - WRAP_LINE_BUDGET_UTF16 - 1), end = Math.min(tr.newDoc.length, toB + WRAP_LINE_BUDGET_UTF16 + 1);
        if (from < 0 || start > to) { scan(); from = start; }
        to = end;
      });
      scan();
      return degraded ? { ...value, effective: false, reason: WRAP_REASON } : value;
    },
    provide: field => EditorView.contentAttributes.from(field, (value): Record<string, string> => value.effective ? {class:"cm-lineWrapping"} : {}),
  });
}
const HIGHLIGHT_STYLE = "defaultHighlightStyle(fallback)";
export type FileKind = EditKind;
// 보던 줄을 기준으로 적은 스크롤 위치야. 본문이 그대로일 때만 써.
type SourceScroll = { readonly doc: Text; readonly effect: StateEffect<unknown> };
// 트리와 표는 같은 문서에 함께 쓰이지 않아. 형식이 바뀌면 남긴 자리를 버려.
type DataState = JsonTreeState | DataTableState;
export const fileKindOf = (name: string): FileKind => {
  const format = documentFormatOf(name);
  return format === "md" ? "markdown" : format === "txt" || format === "log" ? "text" : format;
};
const isTable = (kind: FileKind) => kind === "csv" || kind === "tsv";
/** 읽기 화면 대신 트리나 표로 보는 형식이야. */
const isData = (kind: FileKind) => isTable(kind) || kind === "json" || kind === "jsonl";

// 언어 파서 연결 여부만 정해. auto는 기존 4Mi 예산, on은 크기와 상관없이 연결, off는 항상 없음.
// 켜짐은 "parser 확장을 붙였다"는 뜻이고 전체 파싱 완료나 화면 강조 성공을 뜻하지 않아.
export function languageDecision(kind: FileKind, length: number, syntax: SyntaxMode): boolean {
  if (kind === "text" || isTable(kind) || syntax === "off") return false;
  return syntax === "on" || length <= LANGUAGE_BUDGET_UTF16;
}

// 원문의 [ ]·[x]를 누를 수 있는 자리로 표시해. 보이는 줄만 보고 원문 글자는 그대로 보여 줘.
const TASK_NAME = "완료 표시";
const taskMark = (checked: boolean) => Decoration.mark({ class: "nw-task", attributes: { role: "checkbox", "aria-checked": String(checked), "aria-label": TASK_NAME } });
const TASK_MARKS = { open: taskMark(false), done: taskMark(true) };
const taskMarks = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) { this.decorations = this.mark(view); }
  update(update: ViewUpdate) {
    if (update.docChanged || update.viewportChanged || syntaxTree(update.startState) !== syntaxTree(update.state)) this.decorations = this.mark(update.view);
  }
  private mark(view: EditorView): DecorationSet {
    const marks: Range<Decoration>[] = [], { doc } = view.state, tree = syntaxTree(view.state);
    let seen = 0;
    for (const { from, to } of view.visibleRanges) for (let at = from; at <= to;) {
      const line = doc.lineAt(at); at = line.to + 1;
      if (line.number <= seen) continue;
      seen = line.number;
      const task = taskAt(view.state, line, tree);
      if (task) marks.push((task.checked ? TASK_MARKS.done : TASK_MARKS.open).range(task.position - 1, task.position + 2));
    }
    return Decoration.set(marks);
  }
}, { decorations: value => value.decorations });
const taskMarkStyle = EditorView.baseTheme({ ".nw-task": { cursor: "pointer" } });

const LANGUAGES = {
  sql: () => sql(), json: () => json(), jsonl: () => json(), yaml: () => yaml(), xml: () => xml(),
  toml: () => StreamLanguage.define(toml), config: () => StreamLanguage.define(properties),
};
export function displayExtensions(kind: FileKind, length: number, display: DisplayOptions): Extension[] {
  const out: Extension[] = [];
  if (languageDecision(kind, length, display.syntax)) out.push(kind === "markdown" ? [markdown({ extensions: markdownThemeTags }), taskMarks, taskMarkStyle] : LANGUAGES[kind as keyof typeof LANGUAGES]());
  if (display.lineWrapping) out.push(EditorView.lineWrapping);
  return out;
}

function inCodeBlock(state: EditorState, pos: number): boolean {
  for (let node: ReturnType<typeof syntaxTree>["topNode"] | null = syntaxTree(state).resolveInner(pos, -1); node; node = node.parent) {
    if (node.name === "FencedCode" || node.name === "CodeBlock") return true;
  }
  return false;
}

// 목록·인용에서 Enter를 누르면 표시를 이어 붙이고, 빈 항목에서 누르면 목록을 끝내.
const insertContinuedMarkup = insertNewlineContinueMarkupCommand({ nonTightLists: false });
const continueMarkup = (target: { state: EditorState; dispatch: (transaction: Transaction) => void }): boolean => insertContinuedMarkup({
  state: target.state,
  dispatch(transaction) {
    // 라이브러리는 줄 끝 공백을 지워. 공백 두 칸부터는 Markdown의 줄바꿈 표시라 원래 자리에 되돌려.
    const breaks: { from: number; insert: string }[] = [];
    transaction.changes.iterChanges((from, to, start, _end, inserted) => {
      const removed = target.state.sliceDoc(from, to), before = target.state.sliceDoc(target.state.doc.lineAt(from).from, from);
      if (inserted.lines > 1 && /^ {2,}$/.test(removed) && /[^\s>]/.test(before)) breaks.push({ from: start, insert: removed });
    });
    if (!breaks.length) { target.dispatch(transaction); return; }
    const restore = ChangeSet.of(breaks, transaction.newDoc.length);
    target.dispatch(target.state.update({ changes: transaction.changes.compose(restore), selection: transaction.newSelection.map(restore, 1), scrollIntoView: true, userEvent: "input" }));
  },
});

// 긴 줄에 변경을 하나씩 적용하면 매번 그 줄을 통째로 다시 만들어서 멈춰. 한 줄 안의 일치는 변경 하나로 묶고 커서는 직접 옮겨.
export function replaceMatches(state: EditorState, found: readonly number[], length: number, replacement: string): { changes: { from: number; to: number; insert: string }[]; selection: { anchor: number; head: number } } {
  const { doc, selection: { main } } = state, changes: { from: number; to: number; insert: string }[] = [], size = state.toText(replacement).length;
  for (let i = 0; i < found.length;) {
    const from = found[i], lineEnd = doc.lineAt(from).to, parts = [replacement];
    let to = from + length;
    for (i++; i < found.length && found[i] + length <= lineEnd; i++) { parts.push(doc.sliceString(to, found[i]), replacement); to = found[i] + length; }
    changes.push({ from, to, insert: parts.join("") });
  }
  const moved = (position: number) => {
    let low = 0, high = found.length;
    while (low < high) { const middle = (low + high) >> 1; if (found[middle] < position) low = middle + 1; else high = middle; }
    // 바뀐 글자 안에 있던 커서는 그 앞으로 가.
    const inside = low > 0 && position < found[low - 1] + length;
    return (inside ? found[low - 1] : position) + (inside ? low - 1 : low) * (size - length);
  };
  return { changes, selection: { anchor: moved(main.anchor), head: moved(main.head) } };
}

export type EditorOptions = {
  diagnostics?: boolean; builtInSearchKeys?: boolean;
  onReaderLink?: (href: string, version: number) => void;
  onCopy?: (text: string, label: string) => void;
  onTreeLeft?: () => void;
  onStatus?: (message: string, level: "info" | "warning" | "metadata") => void;
  /** 읽기 화면의 상대 경로 이미지가 화면에 들어올 때 불러. reference는 퍼센트 인코딩된 경로야. null이면 막힌 이미지로 보여 줘. */
  loadImage?: (reference: string) => Promise<Blob | null>;
  /** 이미지를 붙여 넣을 때 불러. 퍼센트 인코딩된 상대 경로를 주면 링크로 넣고, null이면 본문에 넣어. */
  storeImage?: (file: Blob) => Promise<string | null>;
  /** 읽기 화면에서 첨부 폴더 안의 파일 링크를 눌렀을 때 불러. */
  onAttachment?: (reference: string) => void;
  /** 문법 오류를 찾는 일을 맡아. 없으면 검사하지 않아. */
  checkProblems?: ProblemChecker;
};
// 들여쓴 글자를 그대로 이어. 탭으로 들여쓴 Makefile 같은 글이 공백으로 바뀌지 않아.
const insertNewlineKeepText: typeof insertNewline = ({ state, dispatch }) => {
  dispatch(state.update(state.changeByRange(({ from, to }) => {
    const indent = /^[ \t]*/.exec(state.sliceDoc(state.doc.lineAt(from).from, from))![0];
    return { changes: { from, to, insert: Text.of(["", indent]) }, range: EditorSelection.cursor(from + 1 + indent.length) };
  }), { scrollIntoView: true, userEvent: "input" }));
  return true;
};
// 표 자료에서는 앞뒤 공백과 탭도 칸의 값이라 줄바꿈만 넣어.
const newlineFor = (kind: FileKind) => isTable(kind) ? insertNewline : kind === "text" || kind === "config" ? insertNewlineKeepText : insertNewlineAndIndent;
export function createEditor(parent: HTMLElement, onChange: () => void, options: EditorOptions = {}): NoteEditor {
  const includeSearchKeys = options.builtInSearchKeys !== false;
  // CM browser.ts의 Mac/Apple vendor·iOS 제외 경계와 맞춰. WK 한글의 native 교체 뒤 keydown229를 다시 삭제하지 않아.
  const macWebKit = typeof navigator !== "undefined" && /Mac/.test(navigator.platform)
    && /Apple Computer/.test(navigator.vendor) && !/Mobile\/\w+/.test(navigator.userAgent) && !(navigator.maxTouchPoints > 2);
  const editorKeymap = macWebKit ? defaultKeymap.flatMap(binding => {
    if (binding.key === "Enter") return [];
    if (binding.key !== "Backspace") return [binding];
    return binding.shift ? [{ ...binding, key: "Shift-Backspace", run: binding.shift, shift: undefined }] : [];
  }) : defaultKeymap.map(binding => binding.key === "Enter" ? { ...binding, run: (view: EditorView) => newlineFor(kind)(view) } : binding);
  const language = new Compartment();
  const editable = new Compartment();
  const interaction = new Compartment();
  let interactionSuspended = false;
  const editorOptions = new Compartment(), gutter = new Compartment(), colorTheme = new Compartment(), aids = new Compartment();
  let preferences: DisplayPreferences = { ...DEFAULT_PREFERENCES };
  let displayOverride: DisplayOptions | undefined;
  let readerNavigation: number | null = null;
  let wrapField = createWrapBudgetField(false);
  let version = 0;
  let bom = false;
  let kind: FileKind = "text", aidFormat: AidFormat = "txt";
  let loadToken = 0;
  let readerOn = false, readerVersion = -1;
  let pasteEpoch = 0, compositionEpoch = 0, compositionActive = false, readerRenderEpoch = 0;
  // 직전에 CM이 직접 처리한 Enter인지와 마지막 IME 조합 종료 시각. 한글 확정 직후 Enter는 WebKit이 따로 보내.
  let handledEnter = false, compositionEndedAt = 0;
  let readerTimer: ReturnType<typeof setTimeout> | undefined;
  let savedScroll = 0, savedScrollLeft = 0, savedView: SourceScroll | null = null, readerEntryTop = 0, scrollRestoreEpoch = 0;
  let searchEpoch = 0;
  let display: DisplayOptions = DEFAULT_DISPLAY;
  // 적용된 CM state의 parser 연결 상태야. transaction 생성만으로 바꾸지 않아.
  let languageEnabled = false;

  const root = document.createElement("div");
  root.className = "nw-editor";
  root.style.cssText = "display:flex;flex-direction:column;height:100%;min-height:0";
  const status = document.createElement("div");
  status.className = "nw-editor-status";
  status.setAttribute("role", "status");
  status.style.cssText = "font:12px system-ui;padding:2px 6px;min-height:1.4em";
  const wrapNotice = document.createElement("div");
  wrapNotice.className = "nw-wrap-notice";
  wrapNotice.setAttribute("role", "status");
  wrapNotice.hidden = true;
  const languageNotice = document.createElement("div");
  languageNotice.className = "nw-language-notice"; languageNotice.setAttribute("role", "status"); languageNotice.hidden = true;
  const readerStyleRules = document.createElement("style");
  readerStyleRules.textContent = `.nw-reader[data-reader-style="paper"] a, .nw-reader[data-reader-style="paper"] a:visited { color: #0645ad !important; }
.nw-reader[data-reader-style="sepia"] a, .nw-reader[data-reader-style="sepia"] a:visited { color: #68358c !important; }
.nw-reader[data-reader-style="night"] a, .nw-reader[data-reader-style="night"] a:visited { color: #9ecbff !important; }`;
  const readerEl = document.createElement("div");
  readerEl.className = "nw-reader";
  readerEl.style.cssText = "display:none;flex:1;min-height:0;overflow:auto;padding:12px 20px";
  const readerContent = document.createElement("article");
  readerContent.className = "nw-reader-content";
  readerEl.append(readerContent);
  const applyReaderPreferences = () => {
    const colors = READER_COLORS[preferences.readerStyle];
    readerEl.dataset.readerStyle = preferences.readerStyle;
    readerEl.style.colorScheme = preferences.readerStyle === "night" ? "dark" : "light";
    readerEl.style.backgroundColor = colors[0]; readerEl.style.color = colors[1];
    readerContent.style.fontFamily = readerFontCss(preferences.readerFont);
    readerContent.style.fontSize = `${preferences.readerFontSize}px`;
    readerContent.style.lineHeight = String(preferences.readerLineHeight);
    readerContent.style.maxWidth = `${preferences.readerWidth}px`;
    readerContent.style.margin = "0 auto";
  };
  applyReaderPreferences();
  // JSON은 읽기 화면 자리에 트리를 보여 줘. readerOn과 전환 흐름은 Markdown과 같이 써.
  let treeState: EditorCheckpoint["treeState"] = null;
  const dataOptions: DataViewOptions = {
    onCopy: (text, label) => options.onCopy?.(text, label),
    onOpenSource: position => {
      if (interactionSuspended || !readerOn || !isData(kind)) return;
      if (readerVersion !== version) { renderDerived(null); setStatus("문서가 바뀌어서 화면을 갱신했어요. 다시 선택해 주세요"); return; }
      api.setReader(false);
      view.dispatch({ selection: { anchor: position }, effects: EditorView.scrollIntoView(position, { y: "center" }), userEvent: "select.json" });
      options.onTreeLeft?.();
    },
  };
  const tree = createJsonTree(dataOptions), table = createDataTable(dataOptions);
  const dataView = () => (isTable(kind) ? table : tree) as DataView<DataState>;
  const clearDataViews = () => { tree.clear(); table.clear(); };
  const showDerived = (on: boolean) => {
    readerEl.style.display = on && !isData(kind) ? "block" : "none";
    tree.element.hidden = !(on && isData(kind) && !isTable(kind)); table.element.hidden = !(on && isTable(kind));
  };
  const readerAnchor = (target: EventTarget | null) => (target instanceof Element ? target : target instanceof Node ? target.parentElement : null)?.closest("a");
  const followReaderAnchor = (anchor: Element) => {
    const href = anchor.getAttribute("data-reader-href") ?? "", attachment = anchor.getAttribute("data-reader-attachment");
    if (interactionSuspended || readerVersion !== version) { setStatus("문서가 바뀌었어요. 읽기 화면을 갱신한 뒤 다시 선택해 주세요"); return; }
    if (attachment) { options.onAttachment?.(attachment); return; }
    if (!safeReaderHref(href)) { setStatus("안전한 문서 링크가 아니어서 열지 않았어요"); return; }
    if (options.onReaderLink) options.onReaderLink(href, readerVersion);
    else setStatus("읽기 화면에서는 이 링크를 열 수 없어요");
  };
  readerEl.addEventListener("click", event => {
    const anchor = readerAnchor(event.target); if (!anchor) return;
    event.preventDefault(); followReaderAnchor(anchor);
  });
  readerEl.addEventListener("keydown", event => {
    // 읽기 화면에서 바꾼 완료 표시도 원문과 같은 실행 취소 기록을 써.
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.code === "KeyZ") { event.preventDefault(); if (event.shiftKey) api.redo(); else api.undo(); return; }
    const anchor = readerAnchor(event.target); if (!anchor || event.key !== "Enter") return;
    event.preventDefault(); followReaderAnchor(anchor);
  });
  // 완료 표시: 그린 뒤 문서가 바뀌었으면 줄이 어긋날 수 있어서 바꾸지 않아.
  let readerTasks = new Map<HTMLInputElement, ReaderTask>();
  readerEl.addEventListener("change", event => {
    const input = event.target as HTMLInputElement, task = readerTasks.get(input);
    if (!task) return;
    const undo = (message: string) => { input.checked = task.checked; setStatus(message); };
    if (interactionSuspended || readerVersion !== version) { undo("문서가 바뀌었어요. 읽기 화면을 갱신한 뒤 다시 눌러 주세요"); return; }
    const { state } = view, found = task.line < state.doc.lines ? taskAt(state, state.doc.line(task.line + 1)) : null;
    if (!found || found.checked !== task.checked) { undo("원문에서 이 항목을 찾지 못해서 바꾸지 않았어요. 원문 화면에서 바꿔 주세요"); return; }
    view.dispatch({ changes: taskChange(found), userEvent: "input.task", annotations: isolateHistory.of("full") });
    if (view.state.doc === state.doc) { undo("지금은 문서를 바꿀 수 없어요"); return; }
    task.checked = !task.checked; input.checked = task.checked;
    // 바뀐 것은 이 표시뿐이라 화면을 다시 그리지 않아. 초점과 읽던 자리, 불러온 이미지가 그대로 남아.
    if (readerTimer !== undefined) clearTimeout(readerTimer);
    readerTimer = undefined; readerVersion = version;
    input.focus({ preventScroll: true });
  });
  readerEl.addEventListener("auxclick", event => { if (readerAnchor(event.target)) event.preventDefault(); });
  readerEl.addEventListener("paste", event => {
    event.preventDefault(); setStatus("읽기 화면에는 이미지를 붙이지 않았어요. 원문으로 전환한 뒤 명시적으로 붙여넣어 주세요");
  });
  parent.append(root);
  root.append(status, wrapNotice, languageNotice, readerStyleRules);

  const setStatus = (msg: string, level: "info" | "warning" | "metadata" = "warning") => {
    status.textContent = msg;
    status.dataset.level = level;
    options.onStatus?.(msg, level);
  };

  // 본문에 직접 넣을 수 없는 파일이면 까닭을 줘. 파일을 읽기 전에 확인해.
  const inlineRefusal = (file: File): string | null => file.type === "image/png" && Number.isSafeInteger(file.size) && file.size > 0 && file.size <= MAX_CLIPBOARD_PNG_BYTES ? null
    : options.storeImage ? "첨부 폴더를 쓸 수 없는 문서에는 256KiB 이하 PNG만 넣을 수 있어요. 아무것도 넣지 않았어요" : "PNG는 256KiB 이하만 지원해요. 파일을 읽거나 본문에 넣지 않았어요";
  const pasteImage = async (file: File) => {
    const state = view.state, targetVersion = version, token = loadToken, epoch = pasteEpoch, composing = compositionEpoch;
    const selection = state.selection.main;
    const current = () => view.state === state && version === targetVersion && token === loadToken && epoch === pasteEpoch
      && compositionEpoch === composing && !compositionActive && !view.composing && !interactionSuspended && !readerOn && kind === "markdown"
      && view.state.selection.main.anchor === selection.anchor && view.state.selection.main.head === selection.head;
    const sameDocument = () => token === loadToken && !interactionSuspended && !readerOn && kind === "markdown";
    const insert = (markdown: string) => view.dispatch({ changes: { from: selection.from, to: selection.to, insert: markdown },
      selection: { anchor: selection.from + markdown.length }, annotations: isolateHistory.of("full"), userEvent: "input.paste", scrollIntoView: true });
    if (options.storeImage) {
      try {
        const stored = await options.storeImage(file);
        if (!current()) {
          if (stored !== null) setStatus("이미지를 저장하는 동안 글이나 선택이 바뀌었거나 다른 것을 붙여서 본문에 넣지 않았어요. 이미지 파일은 첨부 폴더에 저장돼 있어요");
          else if (sameDocument() && epoch === pasteEpoch) setStatus("붙여넣는 동안 문서가 바뀌어서 이미지를 넣지 않았어요");
          return;
        }
        if (stored !== null) {
          // 공백·괄호가 그대로 오면 Markdown 링크가 끊겨. 한글은 원문에서 읽히게 그대로 둬.
          const reference = stored.replace(/[\s()<>]/g, char => char === "(" ? "%28" : char === ")" ? "%29" : encodeURIComponent(char));
          if (!relativeReference(reference)) { setStatus("이미지 파일은 첨부 폴더에 저장했지만 그 위치를 본문에 적을 수 없어서 넣지 않았어요"); return; }
          insert(`![붙여넣은 이미지](${reference})`);
          setStatus("이미지를 첨부 폴더에 저장하고 본문에 넣었어요", "info"); return;
        }
      } catch (error) {
        if (current()) setStatus(`이미지를 저장하지 못해서 넣지 않았어요: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
    }
    const refused = inlineRefusal(file);
    if (refused) { setStatus(refused); return; }
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (!current()) { if (sameDocument() && epoch === pasteEpoch) setStatus("붙여넣기 대상 상태가 바뀌어 PNG 삽입을 취소했어요. 원문과 clipboard는 그대로예요"); return; }
      if (bytes.byteLength > MAX_CLIPBOARD_PNG_BYTES || bytes.byteLength !== file.size) throw new Error("이미지 크기가 파일 정보와 달라요");
      const encoded = encodeClipboardPng(bytes); if (!current()) return;
      insert(encoded.markdown);
      if (sameDocument()) setStatus("이미지를 본문에 직접 넣었어요. 따로 만든 파일은 없어요", "info");
    } catch (error) {
      if (current()) setStatus(`PNG를 넣지 않았어요: ${error instanceof Error ? error.message : String(error)}. 기존 본문과 clipboard는 그대로예요`);
    }
  };
  // 엑셀·워드는 글과 함께 그 모습을 찍은 이미지도 넣어 줘. 글이 있으면 글을, 이미지만 있으면 이미지를 붙여.
  const handleFilePaste = (event: ClipboardEvent): boolean => {
    const dt = event.clipboardData;
    if (!dt || !(dt.files?.length || dt.types.includes("Files"))) return false;
    event.preventDefault(); pasteEpoch++;
    if (interactionSuspended) { setStatus("종료 준비 중에는 이미지를 붙일 수 없어요"); return true; }
    if (readerOn) { setStatus("읽기 화면에는 이미지를 붙이지 않았어요. 원문으로 전환한 뒤 다시 붙여넣어 주세요"); return true; }
    if (kind === "markdown") {
      const plain = dt.getData("text/plain"), html = dt.getData("text/html");
      if (pastedTextBesideImage(plain, html, Array.from(dt.files ?? [], file => file.name))) {
        const { notice } = api.paste({ plain: plain || undefined, html: html || undefined });
        if (notice) setStatus(notice);
        return true;
      }
    } else {
      const plain = dt.getData("text/plain"); if (plain) api.paste({ plain });
      setStatus("SQL/TXT 같은 형식에는 이미지를 넣지 않았어요. 제공된 plain 원문만 유지해요"); return true;
    }
    const file = dt.files?.[0];
    const storable = !!options.storeImage, accepted = (type: string) => storable ? /^image\/(?!svg)/i.test(type) : type === "image/png";
    let fileItems = 0, invalidItem = false;
    if (dt.items) for (const item of dt.items) if (item.kind === "file") { fileItems++; if (!accepted(item.type)) invalidItem = true; if (fileItems > 1) break; }
    if (dt.files?.length !== 1 || !file || !accepted(file.type) || invalidItem || fileItems > 1) { setStatus(storable ? "이미지는 한 번에 파일 한 개만 붙일 수 있어요. 아무것도 넣지 않았어요" : "이미지는 image/png 파일 한 개만 지원해요. 아무것도 넣지 않았어요"); return true; }
    const refused = storable ? null : inlineRefusal(file);
    if (refused) { setStatus(refused); return true; }
    if (compositionActive || view.composing) { setStatus("조합 입력이 끝난 뒤 PNG를 다시 붙여넣어 주세요. 아무것도 넣지 않았어요"); return true; }
    void pasteImage(file); return true;
    };
  // 체크리스트 단축키는 Markdown에서만 받아. 다른 형식에서는 원래 키 동작에 맡겨. ⇧⌘L은 검색 쪽 키라서 쓰지 않아.
  const runTaskCommand = (command: typeof toggleTasks): boolean => {
    if (kind !== "markdown") return false;
    setStatus(api.edit(command), "info");
    return true;
  };
  // 원문의 완료 표시를 눌렀을 때야. 커서와 스크롤은 그대로 두고 글자 하나만 바꿔.
  const clickTask = (event: MouseEvent, view: EditorView): boolean => {
    const mark = event.target instanceof Element ? event.target.closest(".nw-task") : null;
    if (!mark || event.button !== 0 || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey || view.state.readOnly || !view.state.facet(EditorView.editable)) return false;
    if (compositionActive || view.composing) { setStatus("글자 입력을 마친 뒤 다시 눌러 주세요", "info"); return true; }
    const task = taskAt(view.state, view.state.doc.lineAt(view.posAtDOM(mark)));
    if (!task) return false;
    event.preventDefault();
    view.dispatch({ changes: taskChange(task), userEvent: "input.task", annotations: isolateHistory.of("full") });
    return true;
  };
  const aidsFor = (format: AidFormat, value = preferences) => aidExtensions({ aids: value.aids, format, indentSize: value.indentSize, check: options.checkProblems });
  // 찾은 이유는 상태 줄에 적고 화면 읽기에도 알려.
  const goToProblem = (direction: 1 | -1): string => {
    if (interactionSuspended || compositionActive || view.composing) return "글자 입력을 마친 뒤 다시 눌러 주세요";
    if (readerOn) return "원문 보기에서 쓸 수 있어요";
    const { from, message } = nextProblem(view.state, aidFormat, direction);
    if (from !== null) view.dispatch({ selection: { anchor: from }, effects: EditorView.scrollIntoView(from, { y: "center" }), userEvent: "select.problem" });
    view.focus();
    return message;
  };
  const runProblemKey = (direction: 1 | -1): boolean => { setStatus(goToProblem(direction), "info"); return true; };
  const extensions = (text: Text, name: string, eol?: EolTable, options: DisplayOptions = DEFAULT_DISPLAY): Extension[] => {
    wrapField = createWrapBudgetField(options.lineWrapping);
    return [
    wrapField,
    eol ? eolField.init(() => eol) : eolField,
    history(),
    gutter.of(preferences.lineNumbers ? lineNumbers() : []),
    colorTheme.of(editorTheme(preferences.appThemeId)),
    editorOptions.of(editorPreferenceExtensions(preferences)),
    drawSelection(),
    highlightActiveLine(),
    aids.of(aidsFor(aidFormatOf(name))),
    syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
    language.of(displayExtensions(fileKindOf(name), text.length, { ...options, lineWrapping: false })),
    EditorState.transactionExtender.of(tr => {
      if (!tr.docChanged) return null;
      const fileKind = kind;
      if (languageDecision(fileKind, tr.startState.doc.length, options.syntax) === languageDecision(fileKind, tr.newDoc.length, options.syntax)) return null;
      return { effects: language.reconfigure(displayExtensions(fileKind, tr.newDoc.length, { ...options, lineWrapping: false })) };
    }),
    editable.of(EditorView.editable.of(true)),
    interaction.of([EditorView.editable.of(!interactionSuspended), EditorState.readOnly.of(interactionSuspended)]),
    EditorState.transactionFilter.of(tr => interactionSuspended && tr.docChanged ? [] : tr),
    EditorView.contentAttributes.of({ "aria-label": "문서 본문" }),
    Prec.high(keymap.of([
      { key: "Shift-Mod-9", run: () => runTaskCommand(toggleChecklist) },
      { key: "Shift-Mod-Enter", run: () => runTaskCommand(toggleTasks) },
      { key: "F8", run: () => runProblemKey(1), shift: () => runProblemKey(-1) },
    ])),
    // 표 자료에서는 줄 앞의 공백과 탭이 칸의 값이라 들여쓰기 명령을 쓰지 않아.
    Prec.high(keymap.of([
      { key: "Mod-[", run: () => isTable(kind) }, { key: "Mod-]", run: () => isTable(kind) },
      { key: "Mod-Enter", run: view => {
        if (!isTable(kind) || view.state.readOnly) return false;
        const { to } = view.state.doc.lineAt(view.state.selection.main.head);
        view.dispatch({ changes: { from: to, insert: Text.of(["", ""]) }, selection: { anchor: to + 1 }, scrollIntoView: true, userEvent: "input" });
        return true;
      } },
    ])),
    keymap.of([...editorKeymap, ...historyKeymap, ...(includeSearchKeys ? searchKeymap : [])]),
    EditorView.theme({ "&": { flex: "1", minHeight: "0" }, ".cm-scroller": { overflow: "auto" } }),
    Prec.highest(EditorView.domEventHandlers({
      paste: handleFilePaste,
      keydown(event, view) {
        handledEnter = false;
        if (!macWebKit || event.key !== "Enter" || event.altKey || event.ctrlKey || event.metaKey
          || event.isComposing || event.keyCode === 229 || compositionActive || view.composing
          || !view.state.facet(EditorView.editable)) return false;
        // 한글 조합 확정 직후 따라오는 Enter는 WebKit의 개행 하나에 맡겨. 여기서도 넣으면 두 줄이 돼.
        if (Date.now() - compositionEndedAt < 100) return false;
        // WKWebView IME의 확정과 native 입력은 위에서 양보하고 일반 Enter만 CM 명령으로 처리해.
        if (!(kind === "markdown" && !event.shiftKey && continueMarkup(view)) && !newlineFor(kind)(view)) return false;
        handledEnter = true;
        return true;
      },
      beforeinput(event, view) {
        // 이미 CM이 처리한 Enter에 뒤따르는 WebKit의 개행만 취소해.
        // 조합 확정으로 상태가 바뀌어도 같은 Enter의 개행이면 취소해야 하므로 상태가 아니라 처리 여부로 판단해.
        if (!handledEnter || event.isComposing || !(event.inputType === "insertParagraph" || event.inputType === "insertLineBreak")) return false;
        handledEnter = false;
        if (!event.cancelable) return false;
        event.preventDefault();
        return true;
      },
      keyup(event) { if (event.key === "Enter") handledEnter = false; return false; },
      blur() { handledEnter = false; return false; },
    })),
    // 한글을 조합하던 중의 Enter는 WebKit이 넣은 개행으로 들어와. 그 개행도 목록이면 표시를 이어 붙여.
    EditorView.inputHandler.of((view, from, to, text) => {
      if (kind !== "markdown" || !macWebKit || Date.now() - compositionEndedAt > 300 || text.indexOf("\n") < 0 || text.indexOf("\n") !== text.length - 1) return false;
      const typed = view.state.update({ changes: { from, to, insert: text.slice(0, -1) }, selection: { anchor: from + text.length - 1 }, userEvent: "input.type" });
      const next: Transaction[] = [];
      if (!continueMarkup({ state: typed.state, dispatch: transaction => { next.push(transaction); } })) return false;
      if (!typed.changes.empty || !typed.state.selection.eq(view.state.selection)) view.dispatch(typed);
      view.dispatch({ changes: next[0]!.changes, selection: next[0]!.selection, scrollIntoView: true, userEvent: "input" });
      return true;
    }),
    EditorView.domEventHandlers({
      keydown(event, view) {
        // CodeMirror가 Escape 뒤의 Tab을 먼저 포커스 이동으로 처리해.
        if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey || event.isComposing || event.keyCode === 229) return false;
        if (compositionActive || view.composing) return true;
        const { state } = view;
        if (state.readOnly || !state.facet(EditorView.editable)) return false;
        // Markdown 표 안에서는 칸을 옮겨. Escape 뒤의 Tab은 위에서 이미 초점 이동으로 빠졌어.
        const cell = kind === "markdown" ? moveTableCell(state, event.shiftKey ? -1 : 1) : null;
        if (cell) {
          if (cell.changes || cell.selection) view.dispatch({ changes: cell.changes, selection: cell.selection, scrollIntoView: true, userEvent: cell.changes ? "input.table" : "select.table", annotations: cell.changes ? isolateHistory.of("full") : undefined });
          return true;
        }
        // 표 자료에서는 줄 앞의 공백과 탭이 칸의 값이라 들여쓰기를 바꾸지 않아.
        if (isTable(kind) && (event.shiftKey || state.selection.ranges.some(range => !range.empty))) return true;
        if (event.shiftKey) return indentLess(view);
        if (state.selection.ranges.some(range => !range.empty)) return indentMore(view);
        // TSV에서는 탭이 칸을 나누는 글자야. 탭으로 들여쓴 줄이 있는 글(Makefile 등)은 줄 앞에서만 탭을 넣어.
        const { head } = state.selection.main, before = state.sliceDoc(state.doc.lineAt(head).from, head);
        const tab = kind === "tsv" || kind === "text" && !before.trim() && /^\t/m.test(state.sliceDoc(0, 65_536));
        view.dispatch(state.replaceSelection(tab ? "\t" : state.facet(indentUnit)), { scrollIntoView: true, userEvent: "input.indent" });
        return true;
      },
      mousedown: clickTask,
      compositionstart() { handledEnter = false; compositionActive = true; compositionEpoch++; return false; },
      compositionupdate() { compositionEpoch++; return false; },
      compositionend() { compositionActive = false; compositionEndedAt = Date.now(); compositionEpoch++; return false; },
      paste(event) {
        const dt = event.clipboardData;
        if (!dt) return false;
        event.preventDefault();
        const plain = dt.getData("text/plain");
        const html = dt.getData("text/html");
        const result = api.paste({ plain: plain || undefined, html: html || undefined });
        if (result.notice) setStatus(result.notice);
        return true;
      },
    }),
  ];
  };
  // WebKit은 초점이 있는 채로 contenteditable이 꺼졌다 켜지면 키만 받고 글자를 넣지 않아. 다시 눌러도 안 풀려서 초점을 놓아.
  // 부르는 쪽이 초점을 돌려줘.
  const releaseStaleFocus = () => {
    if (view.root.activeElement !== view.contentDOM) return false;
    view.contentDOM.blur(); return true;
  };
  const updateWrapNotice = (state: EditorState) => {
    const wrap = state.field(wrapField);
    wrapNotice.textContent = wrap.reason ? `줄바꿈 요청 켬 / 실제 끔: ${wrap.reason}` : "";
    wrapNotice.hidden = !wrap.reason;
    const degraded = kind !== "text" && display.syntax === "auto" && state.doc.length > LANGUAGE_BUDGET_UTF16;
    languageNotice.textContent = degraded ? "큰 문서라 문법 색상 표시를 쉬고 있어요. 원문 편집·검색·저장은 그대로예요" : "";
    languageNotice.hidden = !degraded;
  };

  const view = new EditorView({
    parent: root,
    state: EditorState.create({ doc: "", extensions: extensions(Text.empty, "") }),
    dispatchTransactions(trs, v) {
      // 이미 만들어진 Transaction을 dispatch해도 종료 승인 뒤에는 본문을 바꾸지 않아.
      if (interactionSuspended && trs.some(tr => tr.docChanged)) return;
      v.update(trs);
      // 더 새 입력·검색·선택·위치 요청 뒤에는 이전 지연 스크롤을 적용하지 않아.
      if (trs.some(tr => tr.docChanged || tr.selection || tr.scrollIntoView)) ++scrollRestoreEpoch;
      languageEnabled = languageDecision(kind, v.state.doc.length, display.syntax);
      updateWrapNotice(v.state);
      if (trs.some((tr) => tr.docChanged)) {
        version++;
        if (readerOn) scheduleReader();
      }
      onChange();
    },
  });
  root.append(readerEl, tree.element, table.element);

  // 읽기 화면의 상대 경로 이미지: 화면에 들어온 것부터 몇 개씩만 읽고, 만든 blob: 주소는 다시 그리거나 닫을 때 모두 풀어.
  const IMAGE_LOADS = 3, IMAGE_SPACE = 160;
  type ImageSlot = ReaderImage & { element: HTMLElement };
  // imageLoads는 지금 화면의 자리 수고, imageReads는 앞 화면이 맡긴 것까지 아직 끝나지 않은 host 읽기 수야.
  let imageEpoch = 0, imageLoads = 0, imageReads = 0, imageObserver: IntersectionObserver | null = null;
  let imageUrls: string[] = [], imageSources = new Map<string, Promise<string | null>>();
  const imageWaiting = new Set<ImageSlot>(), imageHeights = new Map<string, number>();
  const releaseReaderImages = () => {
    imageEpoch++; imageLoads = 0; imageObserver?.disconnect(); imageObserver = null; imageWaiting.clear(); imageSources = new Map();
    for (const url of imageUrls) URL.revokeObjectURL(url);
    imageUrls = [];
  };
  const imageUrl = async (reference: string, epoch: number): Promise<string | null> => {
    let blob: Blob | null;
    imageReads++;
    try { blob = await options.loadImage!(reference); } finally { imageReads--; loadWaitingImages(); }
    if (!blob || epoch !== imageEpoch || blob.type && !/^image\/(?!svg)/i.test(blob.type)) return null;
    const url = URL.createObjectURL(blob);
    imageUrls.push(url); return url;
  };
  const showImage = async (slot: ImageSlot) => {
    const epoch = imageEpoch, { reference, alt } = slot;
    // 읽던 자리보다 위에 있는 이미지의 높이가 달라지면 그만큼 스크롤을 옮겨서 글이 밀리지 않게 해.
    const replace = (next: HTMLElement) => {
      const before = slot.element.getBoundingClientRect(), above = before.bottom <= readerEl.getBoundingClientRect().top;
      slot.element.replaceWith(next); slot.element = next;
      const { height } = next.getBoundingClientRect();
      if (above) readerEl.scrollTop += height - before.height;
      return height;
    };
    const block = (text: string) => { const notice = document.createElement("span"); notice.className = "nw-image-blocked"; notice.textContent = text; replace(notice); };
    try {
      let source = imageSources.get(reference);
      if (!source) imageSources.set(reference, source = imageUrl(reference, epoch));
      const url = await source;
      if (epoch !== imageEpoch) return;
      if (!url) { block(`[이미지 미지원: ${alt}]`); return; }
      const image = document.createElement("img");
      image.className = "nw-attached-image"; image.alt = alt; image.style.cssText = "display:block;max-width:100%;height:auto";
      const loaded = new Promise<boolean>(resolve => { image.onload = () => resolve(true); image.onerror = () => resolve(false); });
      image.src = url;
      const ok = await loaded;
      if (epoch !== imageEpoch) return;
      if (ok) imageHeights.set(reference, replace(image)); else block(`[${alt}: 이미지를 표시할 수 없어요]`);
    } catch (error) {
      if (epoch === imageEpoch) block(`[${alt}: 이미지를 읽지 못했어요 · ${error instanceof Error ? error.message : String(error)}]`);
    } finally {
      if (epoch === imageEpoch) { imageLoads--; loadWaitingImages(); }
    }
  };
  const loadWaitingImages = () => {
    const free = IMAGE_LOADS - Math.max(imageLoads, imageReads);
    if (free <= 0 || !imageWaiting.size) return;
    const { top, bottom } = readerEl.getBoundingClientRect();
    const away = ({ element }: ImageSlot) => { const box = element.getBoundingClientRect(); return Math.max(0, top - box.bottom, box.top - bottom); };
    for (const { slot } of Array.from(imageWaiting, slot => ({ slot, away: away(slot) })).sort((a, b) => a.away - b.away).slice(0, free)) {
      imageWaiting.delete(slot); imageObserver?.unobserve(slot.element); imageLoads++; void showImage(slot);
    }
  };
  const watchReaderImages = (frag: DocumentFragment, slots: ReaderSlots) => {
    if (!slots.images?.length) return;
    const found = new Map<Element, ImageSlot>();
    imageObserver = new IntersectionObserver(entries => {
      for (const { target, isIntersecting } of entries) { const slot = found.get(target); if (slot) { if (isIntersecting) imageWaiting.add(slot); else imageWaiting.delete(slot); } }
      loadWaitingImages();
    }, { root: readerEl, rootMargin: "300px 0px" });
    for (const mark of frag.querySelectorAll(`[class^="nw-image-${slots.nonce}-"]`)) {
      const image = slots.images[Number(mark.className.split("-").at(-1))]; if (!image) continue;
      const element = document.createElement("span"); element.className = "nw-image-pending"; element.textContent = "이미지 불러오는 중…";
      element.setAttribute("role", "img"); element.setAttribute("aria-label", `${image.alt}, 불러오는 중`);
      element.style.cssText = `display:block;min-height:${imageHeights.get(image.reference) ?? IMAGE_SPACE}px`;
      mark.replaceWith(element); found.set(element, { ...image, element }); imageObserver.observe(element);
    }
  };
  const placeReaderTasks = (frag: DocumentFragment, slots: ReaderSlots) => {
    const focused = readerTasks.get(document.activeElement as HTMLInputElement)?.line;
    let focus: HTMLInputElement | null = null;
    readerTasks = new Map();
    for (const mark of frag.querySelectorAll(`[class^="nw-task-${slots.nonce}-"]`)) {
      const task = slots.tasks[Number(mark.className.split("-").at(-1))]; if (!task) continue;
      const input = document.createElement("input");
      input.type = "checkbox"; input.className = "nw-task-check"; input.checked = task.checked; input.tabIndex = 0;
      input.setAttribute("aria-label", `${TASK_NAME}: ${task.label || "빈 항목"}`);
      mark.replaceWith(input); readerTasks.set(input, task);
      if (task.line === focused) focus = input;
    }
    return focus;
  };
  const renderReader = () => {
    readerTimer = undefined;
    const state = view.state; readerVersion = version; const renderEpoch = ++readerRenderEpoch, renderToken = loadToken;
    if (state.doc.length > READER_BUDGET_UTF16) {
      readerContent.replaceChildren();
      readerContent.textContent = options.diagnostics === false ? "큰 문서라 읽기 표시를 생략했어요. 원문 편집·검색·저장은 그대로예요." : `문서가 커서(${READER_BUDGET_UTF16.toLocaleString()}자 초과) 읽기 화면을 보여 줄 수 없어요. 원문에서는 그대로 편집할 수 있어요.`;
      return;
    }
    const t0 = performance.now();
    let frag: DocumentFragment | null;
    const slots: ReaderSlots = { nonce: Math.random().toString(36).slice(2) + Date.now().toString(36), tasks: [], images: options.loadImage ? [] : null, attachments: !!options.onAttachment };
    try { frag = sanitizeReader(markdownToReaderHtml(state.doc.toString(), slots), slots); }
    catch (error) {
      const notice = error instanceof ReaderMediaBudgetError ? "문서가 길어서 읽기 화면을 만들지 못했어요. 원문으로 돌아가면 편집·검색·저장은 그대로 할 수 있어요" : "읽기 보안 처리 중 오류가 났어요. 읽기 전체 표시를 생략했어요. 원문 편집·검색·저장은 유지해요";
      readerContent.replaceChildren(); readerContent.textContent = notice; setStatus(notice); return;
    }
    if (!frag) {
      readerContent.textContent = "sanitizer를 쓸 수 없어서 읽기 화면을 막았어요";
      return;
    }
    for (const image of frag.querySelectorAll("img")) image.addEventListener("error", () => {
      if (renderToken !== loadToken || renderEpoch !== readerRenderEpoch || readerVersion !== version || view.state.doc !== state.doc || !readerOn || !readerContent.contains(image)) return;
      const notice = document.createElement("span"); notice.className = "nw-image-blocked";
      notice.textContent = `[${image.getAttribute("alt") || "이미지"}: 이미지를 표시할 수 없어요]`; image.replaceWith(notice);
      setStatus("PNG 구조 검사와 실제 이미지 decode는 달라요. 표시하지 못했지만 원문·편집·저장은 유지해요");
    }, { once: true });
    const focus = placeReaderTasks(frag, slots);
    watchReaderImages(frag, slots);
    readerContent.replaceChildren(frag);
    if (focus) {
      // WebKit은 막 끼운 요소에 초점을 주면 preventScroll이어도 맨 위로 올려. 배치를 먼저 계산시키고 읽던 자리를 되돌려.
      const top = readerEl.scrollTop;
      focus.focus({ preventScroll: true }); readerEl.scrollTop = top;
    }
    if (options.diagnostics !== false) setStatus(`읽기 렌더 ${Math.round(performance.now() - t0)}ms (동기, 취소 불가)`, "info");
  };
  const scheduleReader = () => {
    if (readerTimer === undefined) readerTimer = setTimeout(() => renderDerived(null), 200);
  };
  // 파생 화면은 모두 여기로 와. focusAt이 null이면 트리의 펼침·선택을 이어 가.
  const renderDerived = (focusAt: number | null, state: DataState | null = null) => {
    releaseReaderImages();
    if (!isData(kind)) { renderReader(); return; }
    if (readerTimer !== undefined) clearTimeout(readerTimer);
    readerTimer = undefined; readerVersion = version;
    const { doc } = view.state;
    tree.setLines(kind === "jsonl"); table.setTabs(kind === "tsv");
    dataView().show(doc.length > DATA_VIEW_LIMIT_UTF16 ? null : doc.toString(), focusAt, state);
  };
  // 커서가 화면에 보이면 커서, 아니면 보이는 첫 줄의 글자 위치야.
  const sourceFocus = () => {
    const { head } = view.state.selection.main, { scrollTop, clientHeight } = view.scrollDOM;
    const start = view.lineBlockAtHeight(scrollTop).from, end = view.lineBlockAtHeight(scrollTop + clientHeight).to;
    if (head >= start && head <= end) return head;
    return start + (/\S/.exec(view.state.sliceDoc(start, Math.min(end, start + 1_000)))?.index ?? 0);
  };

  const sourceScroll = (): SourceScroll => ({ doc: view.state.doc, effect: view.scrollSnapshot() });
  const currentTreeState = () => {
    if (!readerOn || !isData(kind)) return treeState;
    const state = readerVersion === version ? dataView().state() : null;
    return state && { version, state };
  };

  const api: NoteEditor = {
    selectRange(from, to, expectedVersion) {
      if (interactionSuspended || version !== expectedVersion || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from || to > view.state.doc.length) return false;
      if (readerOn) api.setReader(false);
      view.dispatch({ selection: { anchor: from, head: to }, scrollIntoView: true }); return true;
    },
    setInteractionSuspended(suspended) {
      if (interactionSuspended === suspended) return;
      interactionSuspended = suspended; ++searchEpoch; ++loadToken;
      view.dispatch({ effects: [editable.reconfigure(EditorView.editable.of(!suspended)), interaction.reconfigure([EditorView.editable.of(!suspended), EditorState.readOnly.of(suspended)])] });
      if (!suspended && releaseStaleFocus()) view.focus();
    },
    getPosition() {
      const { anchor, head } = view.state.selection.main;
      return { anchor, head, scrollTop: readerOn ? savedScroll : view.scrollDOM.scrollTop, scrollLeft: readerOn ? savedScrollLeft : view.scrollDOM.scrollLeft, readerTop: readerEl.scrollTop, readerOn };
    },
    restorePosition(position, expectedVersion) {
      if (interactionSuspended) return { restored: false, clamped: false };
      if (version !== expectedVersion || !position || typeof position.readerOn !== "boolean"
        || [position.anchor, position.head, position.scrollTop, position.scrollLeft, position.readerTop].some(value => typeof value !== "number" || !Number.isFinite(value))) return { restored: false, clamped: false };
      const clamp = (value: number, max = Number.MAX_SAFE_INTEGER) => Math.min(max, Math.max(0, Math.floor(value)));
      const anchor = clamp(position.anchor, view.state.doc.length), head = clamp(position.head, view.state.doc.length);
      const top = clamp(position.scrollTop), left = clamp(position.scrollLeft), readerTop = clamp(position.readerTop);
      const enabled = position.readerOn && (kind === "markdown" || isData(kind));
      const clamped = anchor !== position.anchor || head !== position.head || top !== position.scrollTop || left !== position.scrollLeft || readerTop !== position.readerTop || enabled !== position.readerOn;
      const entering = enabled && !readerOn;
      view.dispatch({ selection: { anchor, head } }); api.setReader(enabled);
      // 스크롤을 되돌리기 전이라 화면에 보이는 줄로는 항목을 고를 수 없어. 저장된 커서로 골라.
      // 이미 트리면 다시 읽으면서 이어 온 선택을 그대로 둬.
      if (entering && isData(kind)) dataView().reveal(head);
      view.scrollDOM.scrollTop = top; view.scrollDOM.scrollLeft = left; readerEl.scrollTop = readerTop;
      if (enabled) { savedScroll = top; savedScrollLeft = left; savedView = null; readerEntryTop = readerTop; }
      const token = loadToken, doc = view.state.doc, epoch = ++scrollRestoreEpoch;
      view.requestMeasure({ read: () => null, write: () => {
        if (token === loadToken && version === expectedVersion && view.state.doc === doc && epoch === scrollRestoreEpoch) {
          view.scrollDOM.scrollTop = top; view.scrollDOM.scrollLeft = left; readerEl.scrollTop = readerTop;
        }
      } });
      return { restored: true, clamped };
    },
    clear() {
      if (interactionSuspended) throw new Error("종료 준비 중에는 문서를 바꿀 수 없어요");
      ++loadToken; ++searchEpoch;
      if (readerTimer !== undefined) clearTimeout(readerTimer);
      readerTimer = undefined;
      version = 0; bom = false; kind = "text"; aidFormat = "txt"; readerOn = false; readerNavigation = null; savedScroll = 0; savedScrollLeft = 0; savedView = null; readerEntryTop = 0;
      displayOverride = undefined;
      display = { syntax: DEFAULT_DISPLAY.syntax, lineWrapping: preferences.lineWrapping };
      languageEnabled = false;
      releaseReaderImages(); imageHeights.clear();
      readerContent.replaceChildren(); showDerived(false); clearDataViews(); treeState = null; readerEl.scrollTop = 0;
      view.dom.style.removeProperty("display");
      view.setState(EditorState.create({ doc: Text.empty, extensions: extensions(Text.empty, "", undefined, display) }));
      compositionEpoch++; pasteEpoch++; compositionActive = view.composing;
      view.scrollDOM.scrollTop = 0; view.scrollDOM.scrollLeft = 0;
      updateWrapNotice(view.state); setStatus("열린 문서 없음", "metadata"); onChange();
    },
    checkpoint() {
      return { state: view.state, version, bom, kind, aidFormat, display, displayOverride, languageEnabled, wrapField,
        readerOn, savedScroll, savedScrollLeft, savedView, scroll: readerOn ? null : sourceScroll(), top: view.scrollDOM.scrollTop, left: view.scrollDOM.scrollLeft,
        readerTop: readerEl.scrollTop, readerEntryTop, readerNavigation, status: status.textContent, statusLevel: status.dataset.level === "warning" ? "warning" : status.dataset.level === "metadata" ? "metadata" : "info",
        treeState: currentTreeState() };
    },
    restore(checkpoint) {
      if (interactionSuspended) throw new Error("종료 준비 중에는 문서를 바꿀 수 없어요");
      ++loadToken; ++searchEpoch;
      if (readerTimer !== undefined) clearTimeout(readerTimer);
      readerTimer = undefined;
      ({ version, bom, kind, aidFormat, display, displayOverride, languageEnabled, wrapField, readerOn, savedScroll, savedScrollLeft, savedView, readerEntryTop, readerNavigation, treeState } = checkpoint);
      view.setState(checkpoint.state);
      compositionEpoch++; pasteEpoch++; compositionActive = view.composing;
      updateWrapNotice(view.state);
      const hadFocus = root.contains(document.activeElement);
      releaseReaderImages(); imageHeights.clear();
      showDerived(readerOn);
      if (readerOn) { view.dom.style.setProperty("display", "none", "important"); renderDerived(view.state.selection.main.head, treeState?.version === version ? treeState.state : null); }
      else { view.dom.style.removeProperty("display"); clearDataViews(); }
      // 숨긴 화면에 있던 초점은 사라지니 새로 보이는 화면으로 넘겨.
      if (hadFocus) api.focus();
      view.scrollDOM.scrollTop = checkpoint.top; view.scrollDOM.scrollLeft = checkpoint.left;
      readerEl.scrollTop = checkpoint.readerTop;
      setStatus(checkpoint.status ?? "", checkpoint.statusLevel ?? "info");
      api.setPreferences(preferences);
      // 새로 붙인 문서는 줄 높이를 아직 재지 않아서 픽셀 위치로 되돌리면 다른 줄로 밀려. 보던 줄을 기준으로 되돌려.
      if (checkpoint.scroll) view.dispatch({ effects: checkpoint.scroll.effect });
      const restoredToken = loadToken, restoredEpoch = scrollRestoreEpoch;
      view.requestMeasure({ read: () => null, write: () => {
        if (loadToken === restoredToken && view.state.doc === checkpoint.state.doc && scrollRestoreEpoch === restoredEpoch) readerEl.scrollTop = checkpoint.readerTop;
      } });
      onChange();
    },
    async load(chunks, meta) {
      if (interactionSuspended) throw new Error("종료 준비 중에는 문서를 바꿀 수 없어요");
      const token = ++loadToken;
      view.dispatch({ effects: editable.reconfigure(EditorView.editable.of(false)) });
      setStatus(`${meta.name} 불러오는 중`, "metadata");
      let loaded: LoadedDoc;
      try {
        loaded = await assembleChunks(chunks);
      } catch (err) {
        if (token === loadToken) {
          view.dispatch({ effects: editable.reconfigure(EditorView.editable.of(true)) });
          releaseStaleFocus();
          setStatus(`${meta.name} 불러오지 못했어요. 편집 중인 내용은 그대로예요`);
        }
        throw err;
      }
      if (interactionSuspended || token !== loadToken) throw new Error("stale: 더 새 load가 시작돼서 이 결과를 버렸어요");
      bom = meta.bom;
      kind = fileKindOf(meta.name); aidFormat = aidFormatOf(meta.name);
      displayOverride = meta.display;
      readerNavigation = null; readerEntryTop = 0; savedScroll = 0; savedScrollLeft = 0; savedView = null;
      display = { syntax: meta.display?.syntax ?? DEFAULT_DISPLAY.syntax, lineWrapping: meta.display?.lineWrapping ?? preferences.lineWrapping };
      languageEnabled = languageDecision(kind, loaded.text.length, display.syntax);
      const state = EditorState.create({
        doc: loaded.text,
        extensions: extensions(loaded.text, meta.name, loaded.eol, display),
      });
      view.setState(state);
      // 앞 문서의 스크롤이나 줄 높이를 재며 생기는 움직임이 새 문서로 넘어오지 않게 첫 줄부터 보여 줘. 다시 읽기는 부르는 쪽이 보던 자리로 되돌려.
      if (!meta.keepView) {
        view.scrollDOM.scrollTop = 0; view.scrollDOM.scrollLeft = 0;
        view.dispatch({ effects: view.scrollSnapshot() });
      }
      releaseStaleFocus();
      compositionEpoch++; pasteEpoch++; compositionActive = view.composing;
      updateWrapNotice(state);
      version++;
      const s = loaded.stats;
      const mixed = [s.lf, s.crlf, s.cr].filter((n) => n > 0).length > 1;
      setStatus(
        `${meta.name}: ${s.lines}줄, EOL LF ${s.lf}/CRLF ${s.crlf}/CR ${s.cr}${mixed ? " (혼합, 줄별 보존)" : ""}, 끝 개행 ${s.finalNewline ? "있음" : "없음"}${bom ? ", BOM" : ""}` +
          (options.diagnostics === false ? "" : `, 문법 parser ${languageEnabled ? "연결" : "끔"}(요청 ${display.syntax}, 예산 ${LANGUAGE_BUDGET_UTF16} UTF-16), 줄바꿈 요청 ${display.lineWrapping ? "켬" : "끔"}`), "metadata",
      );
      showDerived(readerOn);
      if (readerOn) renderDerived(meta.keepView ? null : 0);
      onChange();
    },
    adoptName(name) {
      const next = fileKindOf(name), format = aidFormatOf(name);
      // .ini를 .env로 바꾸는 것처럼 문법은 같아도 도우미가 달라지는 이름이 있어.
      if (format !== aidFormat) { aidFormat = format; view.dispatch({ effects: aids.reconfigure(aidsFor(format)) }); }
      if (next === kind) return;
      // 형식이 바뀌면 보던 화면이 새 형식과 맞지 않으니 먼저 원문으로 돌려.
      if (readerOn) api.setReader(false);
      kind = next; treeState = null;
      view.dispatch({ effects: language.reconfigure(displayExtensions(kind, view.state.doc.length, { ...display, lineWrapping: false })) });
      languageEnabled = languageDecision(kind, view.state.doc.length, display.syntax);
      updateWrapNotice(view.state);
    },
    snapshot() {
      return snapshotOf(view.state, bom, version);
    },
    insert(text, position) {
      if (interactionSuspended) return;
      const pos = position ?? view.state.selection.main.head;
      if (pos < 0 || pos > view.state.doc.length) throw new RangeError(`위치 ${pos}가 문서 범위 밖이에요`);
      const len = view.state.toText(text).length;
      view.dispatch({ changes: { from: pos, insert: text }, selection: { anchor: pos + len }, userEvent: "input.type", scrollIntoView: true });
    },
    find(query) {
      if (interactionSuspended) return null;
      searchEpoch++;
      if (!query) return null;
      const { doc, selection } = view.state;
      const start = selection.main.to;
      let cur = new SearchCursor(doc, query, start).next();
      if (cur.done) cur = new SearchCursor(doc, query, 0, Math.min(doc.length, start + query.length - 1)).next();
      if (cur.done) return null;
      const { from, to } = cur.value;
      view.dispatch({ selection: { anchor: from, head: to }, scrollIntoView: true, userEvent: "select.search" });
      return { from, to };
    },
    async findAsync(query, signal, direction = "forward") {
      if (interactionSuspended) throw new SearchStaleError("종료 준비 중 검색을 중단했어요");
      // 시작 시점의 doc·selection·version·epoch를 고정해. 새 검색·문서 변경 뒤 도착한 결과는 selection을 바꾸지 않고 버려.
      const epoch = ++searchEpoch;
      const doc = view.state.doc;
      const selection = view.state.selection.main;
      const from = direction === "backward" ? selection.from : selection.to;
      const startVersion = version;
      const isCurrent = () => epoch === searchEpoch && version === startVersion && view.state.doc === doc
        && view.state.selection.main.anchor === selection.anchor && view.state.selection.main.head === selection.head;
      const hit = await findInText(doc, query, { from, direction, signal, isCurrent });
      if (signal?.aborted) throw new SearchAbortedError("검색을 취소했어요");
      if (!isCurrent()) throw new SearchStaleError("새 검색이나 문서 변경으로 이 검색 결과를 버렸어요");
      if (!hit) return null;
      if (readerOn) api.setReader(false);
      view.dispatch({ selection: { anchor: hit.from, head: hit.to }, scrollIntoView: true, userEvent: "select.search" });
      return hit;
    },
    selectedText(maxLength) {
      const { from, to } = view.state.selection.main;
      if (from === to || to - from > maxLength) return null;
      const text = view.state.sliceDoc(from, to);
      return /[\r\n]/.test(text) ? null : text;
    },
    selectionSummary() {
      const { from, to } = view.state.selection.main;
      if (from === to) return null;
      const doc = view.state.doc, first = doc.lineAt(from), last = doc.lineAt(to);
      // 다음 줄 맨 앞까지 끌어 선택한 경우 그 줄은 세지 않아.
      const lines = last.number - first.number + (to === last.from && last.number > first.number ? 0 : 1);
      return { lines, chars: countCharacters(doc, from, to)?.chars ?? null };
    },
    characterCount() {
      return countCharacters(view.state.doc);
    },
    edit(command) {
      if (interactionSuspended || compositionActive || view.composing) return "글자 입력을 마친 뒤 다시 눌러 주세요";
      if (readerOn) return "원문 보기에서 쓸 수 있어요";
      const result = command(view.state, kind);
      if (result.changes) view.dispatch({ changes: result.changes, selection: result.selection, scrollIntoView: true, userEvent: "input.command", annotations: isolateHistory.of("full") });
      return result.notice;
    },
    async countMatches(query, signal) {
      const doc = view.state.doc, { from, to } = view.state.selection.main, startVersion = version;
      const onMatch = to - from === query.length && view.state.sliceDoc(from, to) === query;
      const result = await countInText(doc, query, { at: onMatch ? from : undefined, signal, isCurrent: () => version === startVersion && view.state.doc === doc });
      return { ...result, onMatch };
    },
    replaceSelection(query, replacement) {
      if (interactionSuspended || !query) return false;
      const { from, to } = view.state.selection.main;
      if (view.state.sliceDoc(from, to) !== query) return false;
      if (readerOn) api.setReader(false);
      view.dispatch({ changes: { from, to, insert: replacement }, selection: { anchor: from + view.state.toText(replacement).length }, scrollIntoView: true, userEvent: "input.replace" });
      return true;
    },
    replaceAll(query, replacement) {
      if (interactionSuspended || !query) return 0;
      const found = literalMatches(view.state.doc, query);
      if (found === null) return null;
      if (!found.length) return 0;
      if (readerOn) api.setReader(false);
      // 한 번의 transaction이라 Undo 한 번에 모두 되돌려.
      view.dispatch({ ...replaceMatches(view.state, found, query.length, replacement), scrollIntoView: true, userEvent: "input.replace.all" });
      return found.length;
    },
    undo() {
      return cmUndo(view);
    },
    redo() {
      return cmRedo(view);
    },
    setReader(enabled) {
      if (enabled === readerOn) return;
      // 가시 위치는 Source를 숨기기 전에 읽어. 큰 문서에서는 줄 문자열 생성도 생략해.
      const jsonFocus = enabled && isData(kind) ? sourceFocus() : null;
      const jsonTarget = !enabled && isData(kind) && readerVersion === version ? dataView().movedTo() : null;
      if (!enabled) treeState = currentTreeState();
      const sourceAnchor = enabled && !isData(kind) && view.state.doc.length <= READER_BUDGET_UTF16 ? captureSourceVisibleLine(view) : null;
      const returnLine = !enabled && !isData(kind) && readerVersion === version && view.state.doc.length <= READER_BUDGET_UTF16
        && Math.abs(readerEl.scrollTop - readerEntryTop) > 0.5
        ? readerVisibleSourceLine(readerEl, readerContent, view.state.doc.lines) : null;
      readerOn = enabled; pasteEpoch++; searchEpoch++; ++scrollRestoreEpoch;
      if (enabled) {
        savedScroll = view.scrollDOM.scrollTop; savedScrollLeft = view.scrollDOM.scrollLeft; savedView = sourceScroll();
        // CM 기본 display:flex !important보다 우선해. state/DOM을 재생성하지 않아.
        view.dom.style.setProperty("display", "none", "important");
        showDerived(true);
        if (isData(kind)) {
          renderDerived(jsonFocus, treeState?.version === version ? treeState.state : null);
          if (treeState?.version === version) dataView().reveal(jsonFocus!);
          readerNavigation = null; dataView().focus();
          return;
        }
        renderDerived(null);
        readerNavigation = null;
        const target = sourceAnchor ? readerElementForLine(readerContent, sourceAnchor.line, view.state.doc.lines) : null;
        if (target) readerEl.scrollTop += target.getBoundingClientRect().top - readerEl.getBoundingClientRect().top;
        readerEntryTop = readerEl.scrollTop;
      } else {
        if (readerTimer !== undefined) clearTimeout(readerTimer);
        readerTimer = undefined;
        releaseReaderImages();
        showDerived(false); clearDataViews();
        view.dom.style.removeProperty("display");
        // 숨은 동안 탭을 바꾸면 줄 높이가 0으로 남아. 다음 화면을 그리기 전에 큰 변경이 오면 문서 전체를 그리다 멈추니 지금 다시 재.
        if (isData(kind) && view.dom.offsetHeight) { view.requestMeasure(); view.elementAtHeight(0); }
        if (jsonTarget !== null) view.dispatch({ selection: { anchor: jsonTarget }, effects: EditorView.scrollIntoView(jsonTarget, { y: "center" }), userEvent: "select.json" });
        else if (readerNavigation !== null || returnLine !== null) {
          const from = readerNavigation ?? view.state.doc.line(returnLine! + 1).from;
          view.dispatch({ effects: EditorView.scrollIntoView(from, { y: "start" }) });
          readerNavigation = null;
        } else if (savedView?.doc === view.state.doc) {
          view.dispatch({ effects: savedView.effect });
          view.scrollDOM.scrollLeft = savedScrollLeft;
        }
        else {
          const token = loadToken, top = savedScroll, left = savedScrollLeft, epoch = scrollRestoreEpoch;
          view.requestMeasure({ read: () => null, write: () => {
            if (token === loadToken && !readerOn && epoch === scrollRestoreEpoch) {
              view.scrollDOM.scrollTop = top; view.scrollDOM.scrollLeft = left;
            }
          } });
        }
        view.focus();
      }
    },
    focus() {
      if (!readerOn) view.focus(); else if (isData(kind)) dataView().focus();
    },
    setPreferences(value) {
      const next = checkedDisplayPreferences(value);
      const top = view.scrollDOM.scrollTop, left = view.scrollDOM.scrollLeft, readerTop = readerEl.scrollTop;
      const requested = displayOverride?.lineWrapping ?? next.lineWrapping;
      const effects: StateEffect<unknown>[] = [
        colorTheme.reconfigure(editorTheme(next.appThemeId)),
        editorOptions.reconfigure(editorPreferenceExtensions(next)),
        gutter.reconfigure(next.lineNumbers ? lineNumbers() : []),
        aids.reconfigure(aidsFor(aidFormat, next)),
        view.scrollSnapshot(),
      ];
      if (requested !== display.lineWrapping) effects.push(requestWrapping.of(requested));
      preferences = next; display = { ...display, lineWrapping: requested };
      view.dispatch({ effects });
      applyReaderPreferences();
      for (const item of [tree, table]) item.setStyle(editorFontCss(preferences.editorFont), preferences.editorFontSize);
      view.scrollDOM.scrollTop = top; view.scrollDOM.scrollLeft = left; readerEl.scrollTop = readerTop;
    },
    aidSummary() {
      return aidSummary(view);
    },
    nextProblem(direction) {
      return goToProblem(direction);
    },
    getOutline() {
      const state = view.state, entries: OutlineSnapshot["entries"] = [], notices: string[] = [];
      const result = (complete: boolean): OutlineSnapshot => ({ version, entries, complete, notice: notices.length ? notices.join(" / ") : null });
      if (kind !== "markdown") return result(true);
      if (state.doc.length > 4 * 1024 * 1024) { notices.push("문서가 커서 목차를 만들지 않았어요"); return result(false); }
      if (!languageEnabled) { notices.push("문법 분석이 꺼져 목차를 만들지 않았어요"); return result(false); }
      const ensured = ensureSyntaxTree(state, state.doc.length, 5), tree = ensured ?? syntaxTree(state);
      let complete = ensured !== null;
      if (!complete) notices.push("분석 중인 부분 목차예요 · 새로고침으로 다시 확인해 주세요");
      const cursor = tree.cursor(); let visited = 0, titleLimited = false, descend = true;
      do {
        if (++visited > 20000) { complete = false; notices.push("문서가 복잡해서 목차를 일부만 보여 줘요"); break; }
        descend = !["FencedCode", "CodeBlock", "HTMLBlock"].includes(cursor.name);
        if (!descend) continue;
        const match = /^(ATX|Setext)Heading([1-6])$/.exec(cursor.name);
        if (!match) continue;
        if (entries.length >= 500) { complete = false; notices.push("목차는 제목 500개까지 보여 줘요"); break; }
        const node = cursor.node;
        let from = node.from, to = node.to;
        if (match[1] === "ATX" && node.firstChild?.name === "HeaderMark") from = node.firstChild.to;
        if (node.lastChild?.name === "HeaderMark" && node.lastChild.from >= from) to = node.lastChild.from;
        let end = Math.min(to, from + 402);
        if (end < to) {
          const boundary = state.doc.sliceString(end - 1, end + 1);
          if (boundary.charCodeAt(0) >= 0xd800 && boundary.charCodeAt(0) <= 0xdbff && boundary.charCodeAt(1) >= 0xdc00 && boundary.charCodeAt(1) <= 0xdfff) end--;
        }
        const raw = state.doc.sliceString(from, end).trim().replace(/\s+/g, " ");
        const chars = Array.from(raw);
        const limited = chars.length > 200 || to - from > 402;
        if (limited) { complete = false; titleLimited = true; }
        entries.push({ from: node.from, level: Number(match[2]), title: (limited ? chars.slice(0, 199).join("") + "…" : raw) || "제목 없음" });
      } while (cursor.next(descend));
      if (titleLimited) notices.push("긴 제목은 200자까지만 보여 줘요");
      return result(complete);
    },
    navigateOutline(from, expectedVersion) {
      if (expectedVersion !== version || !Number.isInteger(from) || from < 0 || from > view.state.doc.length
        || !api.getOutline().entries.some(entry => entry.from === from)) return false;
      if (readerOn && view.state.doc.length > READER_BUDGET_UTF16) return false;
      view.dispatch({ selection: { anchor: from }, effects: readerOn ? [] : EditorView.scrollIntoView(from, { y: "start" }), userEvent: "select.outline" });
      if (readerOn) {
        if (readerTimer !== undefined) { clearTimeout(readerTimer); renderDerived(null); }
        const line = view.state.doc.slice(0, from).lines - 1;
        let target: Element | null = null;
        for (const element of Array.from(readerContent.querySelectorAll("[data-source-line]"))) {
          if (Number(element.getAttribute("data-source-line")) <= line) target = element; else break;
        }
        if (target) readerEl.scrollTop += target.getBoundingClientRect().top - readerEl.getBoundingClientRect().top;
        readerNavigation = from;
      } else view.focus();
      return true;
    },
    paste(data, mode = "default") {
      if (interactionSuspended) return { notice: "종료 준비 중에는 붙여넣을 수 없어요" };
      const notices: string[] = [];
      if (readerOn) {
        api.setReader(false);
        notices.push("읽기 화면에서 붙여넣어서 원문 화면의 기존 커서 위치에 넣었어요");
      }
      const state = view.state;
      const sel = state.selection.main;
      const plainContext = kind !== "markdown" || inCodeBlock(state, sel.from);
      const plan = planPaste(data, plainContext, mode, convertPastedHtml, {
        before: state.doc.sliceString(Math.max(0, sel.from - 2), sel.from),
        after: state.doc.sliceString(sel.to, Math.min(state.doc.length, sel.to + 2)),
      });
      notices.push(...plan.notices);
      const insert = plan.insert;
      if (insert === null) return { notice: notices.join(" / ") };
      const len = state.toText(insert).length;
      view.dispatch({
        changes: { from: sel.from, to: sel.to, insert },
        selection: { anchor: sel.from + len },
        annotations: isolateHistory.of("full"),
        userEvent: "input.paste",
        scrollIntoView: true,
      });
      return notices.length ? { notice: notices.join(" / ") } : {};
    },
    get version() {
      return version;
    },
    get length() {
      return view.state.doc.length;
    },
    get selection() {
      const m = view.state.selection.main;
      return { anchor: m.anchor, head: m.head };
    },
    get displayState() {
      // 본문은 돌려주지 않아. parsedLength는 현재 syntax tree가 덮는 길이(파서 진행)이고 paint 범위가 아니야.
      const length = view.state.doc.length;
      return {
        requestedSyntax: display.syntax,
        languageEnabled,
        language: kind,
        languageBudgetUtf16: LANGUAGE_BUDGET_UTF16,
        docLengthUtf16: length,
        lineWrapping: view.state.field(wrapField).effective,
        requestedLineWrapping: display.lineWrapping,
        wrapBudgetUtf16: WRAP_LINE_BUDGET_UTF16,
        wrapDegradedReason: view.state.field(wrapField).reason,
        highlightStyle: `theme(${preferences.appThemeId}) + ${HIGHLIGHT_STYLE}`,
        parsedLength: syntaxTree(view.state).length,
        viewport: { from: view.viewport.from, to: view.viewport.to },
      };
    },
  };
  return api;
}
