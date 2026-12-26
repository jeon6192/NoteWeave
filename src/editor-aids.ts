// 편집 도우미: 다른 편집기에서 플러그인으로 많이 쓰는 표시를 켜고 끌 수 있게 모았어.
// 화면 표시만 바꾸고 원문·실행 취소·저장에는 손대지 않아. 원문에 글자를 넣는 것은 괄호 자동 닫기뿐이야.
import { closeBrackets, deleteBracketPair } from "@codemirror/autocomplete";
import { bracketMatching, codeFolding, foldGutter, foldKeymap, foldService, highlightingFor, syntaxTree } from "@codemirror/language";
import { highlightSelectionMatches } from "@codemirror/search";
import { EditorState, Prec, StateEffect, StateField } from "@codemirror/state";
import type { Extension, Range, Text } from "@codemirror/state";
import { Decoration, EditorView, highlightSpecialChars, keymap, layer, RectangleMarker, ViewPlugin, WidgetType } from "@codemirror/view";
import type { DecorationSet, ViewUpdate } from "@codemirror/view";
import { highlightTree } from "@lezer/highlight";
import type { EditorAids } from "./display-preferences.ts";
import type { ProblemChecker } from "./problem-checker.ts";
import { canCheck, closesQuote, PROBLEM_TEXT_LIMIT } from "./problems.ts";
import type { AidFormat, Problem } from "./problems.ts";
import { cellText, columnName, detectSeparator, parseTable } from "./table-data.ts";

// ---------------------------------------------------------------------------
// 보이는 줄만 칠하는 공통 틀. 한글을 조합하는 동안 조합 중인 글자의 꾸밈이 바뀌면 조합이 끊길 수 있어서 자리만 옮기고, 끝난 뒤에 다시 칠해.
const repaint = StateEffect.define<null>();
const painted = (paint: (view: EditorView) => DecorationSet, changed: (update: ViewUpdate) => boolean = () => false, whileComposing = false): Extension => ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  private stale = false;
  constructor(view: EditorView) { this.decorations = paint(view); }
  update(update: ViewUpdate) {
    if (update.view.composing && !whileComposing) { if (update.docChanged) this.decorations = this.decorations.map(update.changes); this.stale = true; return; }
    if (this.stale || update.docChanged || update.viewportChanged || changed(update)) { this.decorations = paint(update.view); this.stale = false; }
  }
}, { decorations: value => value.decorations });
const repaintAfterComposition = ViewPlugin.fromClass(class {
  private timer: ReturnType<typeof setTimeout> | undefined;
  readonly view: EditorView;
  constructor(view: EditorView) { this.view = view; }
  later() { clearTimeout(this.timer); this.timer = setTimeout(() => { if (!this.view.composing) this.view.dispatch({ effects: repaint.of(null) }); }, 250); }
  destroy() { clearTimeout(this.timer); }
}, { eventHandlers: { compositionend() { this.later(); return false; } } });
const treeChanged = (update: ViewUpdate) => syntaxTree(update.startState) !== syntaxTree(update.state);

/** 보이는 줄마다 한 번씩 불러. 매우 긴 줄도 앞의 limit 글자만 읽어. */
function eachLine(view: EditorView, limit: number, visit: (text: string, from: number, to: number) => void): void {
  const { doc } = view.state;
  let done = -1;
  for (const { from, to } of view.visibleRanges) for (let at = from; at <= to;) {
    const line = doc.lineAt(at); at = line.to + 1;
    if (line.from <= done) continue;
    done = line.from;
    visit(line.length > limit ? line.text.slice(0, limit) : line.text, line.from, line.to);
  }
}
const mark = (className: string, title?: string) => Decoration.mark({ class: className, ...title ? { attributes: { title } } : {} });

// ---------------------------------------------------------------------------
// 괄호 짝 색: 문법 분석 결과에서 묶음의 깊이를 세. 문자열이나 주석 안의 괄호는 묶음이 아니라 칠하지 않아.
const GROUPS = new Set(["Object", "Array", "FlowMapping", "FlowSequence", "Parens", "Brackets", "Braces"]);
export const BRACKET_COLORS = 3, COLUMN_COLORS = 6;
const BRACKETS = Array.from({ length: BRACKET_COLORS }, (_, index) => mark(`nw-bracket-${index}`));
const bracketColors = painted(view => {
  const marks: Range<Decoration>[] = [];
  for (const { from, to } of view.visibleRanges) {
    let depth = 0;
    syntaxTree(view.state).iterate({ from, to,
      enter(node) {
        if (GROUPS.has(node.name)) depth++;
        else if (depth && node.to - node.from === 1 && "()[]{}".includes(node.name)) marks.push(BRACKETS[(depth - 1) % BRACKET_COLORS].range(node.from, node.to));
      },
      leave(node) { if (GROUPS.has(node.name)) depth--; },
    });
  }
  return Decoration.set(marks, true);
}, treeChanged);

// ---------------------------------------------------------------------------
// 들여쓰기 안내선: 글자 뒤에 따로 그려서 본문의 글자 배치와 입력을 건드리지 않아.
const INDENT_TEXT = 400;
/** 줄 앞의 빈칸 폭이야. 글자가 없는 줄은 -1이야. */
export function indentOf(text: string, tabSize: number): number {
  let column = 0;
  for (const char of text) {
    if (char === " ") column++; else if (char === "\t") column += tabSize - column % tabSize; else return column;
  }
  return -1;
}
/** 문서가 실제로 쓰는 들여쓰기 폭을 앞부분에서 골라. JSON처럼 두 칸을 쓰는 문서도 설정과 상관없이 맞춰. */
export function indentStep(doc: Text, tabSize: number, fallback: number): number {
  const counts = new Map<number, number>();
  let before = 0;
  for (let number = 1; number <= Math.min(doc.lines, 300); number++) {
    const text = doc.line(number).text.slice(0, INDENT_TEXT);
    if (text[0] === "\t") return tabSize;
    const column = indentOf(text, tabSize);
    if (column < 0) continue;
    const step = column - before; before = column;
    if (step >= 2 && step <= 8) counts.set(step, (counts.get(step) ?? 0) + 1);
  }
  let best = fallback, most = 0;
  for (const [step, count] of counts) if (count > most || count === most && step < best) { best = step; most = count; }
  return best;
}
const guideMarkers = (fallback: number) => (view: EditorView): RectangleMarker[] => {
  const { state } = view, tabSize = state.tabSize, blocks = view.viewportLineBlocks;
  const columns = blocks.map(block => indentOf(state.sliceDoc(block.from, Math.min(block.to, block.from + INDENT_TEXT)), tabSize));
  // 빈 줄에서는 위아래 가운데 얕은 쪽까지만 이어.
  for (let index = 0; index < columns.length; index++) if (columns[index] < 0) {
    let end = index; while (end < columns.length && columns[end] < 0) end++;
    const level = Math.min(index ? columns[index - 1] : Infinity, end < columns.length ? columns[end] : blocks[end - 1].to === state.doc.length ? 0 : Infinity);
    columns.fill(Number.isFinite(level) ? level : 0, index, end); index = end;
  }
  const sample = columns.findIndex((column, index) => column > 0 && /^[ \t]/.test(state.sliceDoc(blocks[index].from, blocks[index].from + 1)));
  if (sample < 0) return [];
  const { from } = blocks[sample], width = /^[ \t]*/.exec(state.sliceDoc(from, from + INDENT_TEXT))![0].length;
  const start = view.coordsAtPos(from, 1), end = view.coordsAtPos(from + width, -1);
  if (!start || !end || end.left <= start.left) return [];
  const space = (end.left - start.left) / columns[sample], box = view.scrollDOM.getBoundingClientRect();
  const left = start.left - box.left + view.scrollDOM.scrollLeft, top = view.documentTop - box.top + view.scrollDOM.scrollTop;
  const step = indentStep(state.doc, tabSize, fallback), { head } = state.selection.main, at = blocks.findIndex(block => head >= block.from && head <= block.to);
  // 여는 줄에 커서가 있으면 그 안쪽 선을, 아니면 커서가 들어 있는 가장 안쪽 선을 진하게 해.
  const active = at < 0 ? -1 : at + 1 < columns.length && columns[at + 1] > columns[at] ? columns[at] : (Math.ceil(columns[at] / step) - 1) * step;
  const markers: RectangleMarker[] = [];
  for (let column = 0, deepest = Math.max(...columns); column < deepest; column += step) for (let first = 0; first < columns.length; first++) {
    if (columns[first] <= column) continue;
    let last = first; while (last + 1 < columns.length && columns[last + 1] > column) last++;
    const on = column === active && at >= first - 1 && at <= last;
    markers.push(new RectangleMarker(on ? "nw-guide nw-guide-on" : "nw-guide", left + column * space, top + blocks[first].top, 1, blocks[last].bottom - blocks[first].top));
    first = last;
  }
  return markers;
};
const indentGuides = (fallback: number): Extension => layer({ above: false, class: "nw-guides", markers: guideMarkers(fallback), update: update => update.docChanged || update.viewportChanged || update.selectionSet || update.geometryChanged });

// ---------------------------------------------------------------------------
// 보이지 않는 문자와 줄 끝 공백
const CHARACTER_NAMES: Record<number, string> = { 0xa0: "줄바꿈 없는 공백", 0x3000: "전각 공백", 0x200b: "폭 없는 공백", 0xfeff: "폭 없는 공백", 0x200e: "방향 표시", 0x200f: "방향 표시", 0xad: "숨은 붙임표", 0x3164: "한글 채움 문자" };
const hiddenChars = highlightSpecialChars({
  addSpecialChars: /[\u00a0\u3000\u3164]/g,
  render(code, _description, placeholder) {
    const element = document.createElement("span"), name = `${CHARACTER_NAMES[code] ?? "보이지 않는 문자"} (U+${code.toString(16).toUpperCase().padStart(4, "0")})`;
    element.className = "nw-hidden-char"; element.title = name; element.setAttribute("aria-label", name);
    element.textContent = code === 0xa0 ? "·" : code === 0x3000 ? "□" : placeholder;
    return element;
  },
});
const trailingMark = mark("nw-trailing", "줄 끝 공백");
const trailingSpace = (format: AidFormat) => painted(view => {
  const marks: Range<Decoration>[] = [], { doc, selection } = view.state;
  eachLine(view, Infinity, (text, from, to) => {
    let size = 0; while (size < text.length && " \t".includes(text[text.length - 1 - size])) size++;
    // 쓰고 있는 줄은 띄어쓰기마다 깜빡여서 빼고, Markdown의 공백 두 칸은 줄바꿈 표시라서 빼.
    if (!size || selection.ranges.some(range => range.to >= from && range.from <= to) || format === "md" && size === 2 && text.length > 2) return;
    marks.push(trailingMark.range(to - size, to));
  });
  return doc.length ? Decoration.set(marks) : Decoration.none;
}, update => update.selectionSet);

// ---------------------------------------------------------------------------
// TODO와 색상 코드
const todoMark = mark("nw-todo");
const todoMarks = (format: AidFormat) => painted(view => {
  const marks: Range<Decoration>[] = [], everywhere = format === "md" || format === "txt", tree = syntaxTree(view.state);
  for (const { from, to } of view.visibleRanges) for (const found of view.state.sliceDoc(from, to).matchAll(/(?<![\w-])(?:TODO|FIXME|HACK|XXX)(?![\w-])/g)) {
    const at = from + found.index;
    // 문법이 있는 형식에서는 주석 안만 봐. 데이터 값이 할 일로 보이지 않게 해.
    if (everywhere || tree.resolveInner(at, 1).name.toLowerCase().includes("comment")) marks.push(todoMark.range(at, at + found[0].length));
  }
  return Decoration.set(marks);
}, treeChanged);

class Swatch extends WidgetType {
  readonly color: string;
  constructor(color: string) { super(); this.color = color; }
  eq(other: Swatch) { return other.color === this.color; }
  toDOM() { const element = document.createElement("span"); element.className = "nw-swatch"; element.setAttribute("aria-hidden", "true"); element.style.backgroundColor = this.color; return element; }
  ignoreEvent() { return false; }
}
const COLOR = /(?<![\w&#/-])#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{3,4})(?![\w-])|\b(?:rgb|hsl)a?\([\d.,%/\s]{5,48}\)/gi;
const colorSwatches = (format: AidFormat) => painted(view => {
  const marks: Range<Decoration>[] = [], prose = format === "md" || format === "txt";
  for (const { from, to } of view.visibleRanges) for (const found of view.state.sliceDoc(from, to).matchAll(COLOR)) {
    // 글에서는 #123 같은 번호와 #add 같은 꼬리표가 흔해서 짧은 표기는 빼.
    if (prose && found[0][0] === "#" && found[0].length < 7) continue;
    marks.push(Decoration.widget({ widget: new Swatch(found[0]), side: 1 }).range(from + found.index));
  }
  return Decoration.set(marks);
});

// ---------------------------------------------------------------------------
// CSV·TSV 원문의 열마다 다른 색. 줄이 따옴표로 묶인 칸 안에서 시작할 수 있어서 줄마다 시작 상태를 기억해.
const COLUMNS = Array.from({ length: COLUMN_COLORS }, (_, index) => mark(`nw-column-${index}`));
export const TABLE_AID_LIMIT = 4 * 1024 * 1024;
// 한 줄이 이보다 길면 앞부분의 칸만 봐. 입력할 때마다 줄 전체를 읽으면 느려져.
const ROW_LIMIT = 100_000;
/** 줄 시작 상태는 열 번호 × 2 + 따옴표 안 여부야. 다음 줄의 시작 상태를 돌려줘. */
export function scanCells(text: string, start: number, separator: string, visit?: (column: number, from: number, to: number) => void): number {
  let column = start >> 1, quoted = (start & 1) === 1;
  for (let at = 0; ;) {
    const from = at;
    if (quoted || text[at] === "\"") {
      if (!quoted) at++;
      for (;;) {
        at = text.indexOf("\"", at);
        if (at < 0) { visit?.(column, from, text.length); return column * 2 + 1; }
        if (text[at + 1] !== "\"") { at++; break; }
        at += 2;
      }
      quoted = false;
    }
    at = text.indexOf(separator, at);
    visit?.(column, from, at < 0 ? text.length : at);
    if (at < 0) return 0;
    at++; column++;
  }
}
class TableLines {
  decorations: DecorationSet = Decoration.none;
  separator = ",";
  private starts: number[] = [0];
  private stale = false;
  private header: { doc: Text; names: string[] } | null = null;
  readonly tabs: boolean;
  constructor(view: EditorView, tabs: boolean) { this.tabs = tabs; this.separator = this.findSeparator(view.state); this.paint(view); }
  private findSeparator(state: EditorState) { return this.tabs ? "\t" : detectSeparator(state.sliceDoc(0, 64 * 1024)); }
  update(update: ViewUpdate) {
    if (update.docChanged) {
      let first = Infinity;
      update.changes.iterChangedRanges(from => { first = Math.min(first, from); });
      const separator = first < 64 * 1024 ? this.findSeparator(update.state) : this.separator;
      this.starts.length = separator === this.separator ? Math.min(this.starts.length, update.startState.doc.lineAt(first).number) : 1;
      this.separator = separator;
    }
    if (update.view.composing) { if (update.docChanged) this.decorations = this.decorations.map(update.changes); this.stale = true; return; }
    if (this.stale || update.docChanged || update.viewportChanged) { this.paint(update.view); this.stale = false; }
  }
  startOf(doc: Text, line: number): number {
    if (this.starts.length < line) {
      const lines = doc.iterLines(this.starts.length, line);
      let start = this.starts[this.starts.length - 1];
      for (const text of lines) this.starts.push(start = scanCells(text, start, this.separator));
    }
    return this.starts[line - 1];
  }
  private paint(view: EditorView) {
    const { doc } = view.state, marks: Range<Decoration>[] = [];
    if (doc.length <= TABLE_AID_LIMIT) for (const range of view.visibleRanges) for (let at = range.from; at <= range.to;) {
      const line = doc.lineAt(at); at = line.to + 1;
      scanCells(line.text.slice(0, ROW_LIMIT), this.startOf(doc, line.number), this.separator, (column, from, to) => {
        const start = Math.max(range.from, line.from + from), end = Math.min(range.to, line.from + to);
        if (start < end) marks.push(COLUMNS[column % COLUMN_COLORS].range(start, end));
      });
    }
    this.decorations = Decoration.set(marks);
  }
  /** 커서가 있는 칸의 열 번호와 첫 행에 적힌 이름이야. */
  columnAt(state: EditorState, position: number): string | null {
    const { doc } = state;
    if (doc.length > TABLE_AID_LIMIT || !doc.length) return null;
    const line = doc.lineAt(position), offset = position - line.from;
    if (offset > ROW_LIMIT) return null;
    let found = 0;
    scanCells(line.text.slice(0, offset), this.startOf(doc, line.number), this.separator, column => { found = column; });
    if (this.header?.doc !== doc) {
      const first = parseTable(state.sliceDoc(0, 64 * 1024), this.separator, 1);
      this.header = { doc, names: Array.from({ length: first.rows ? Math.min(first.rowStart[1], 1_000) : 0 }, (_, cell) => cellText(first, cell, 40).replace(/\s+/g, " ").trim()) };
    }
    const name = this.header.names[found];
    return `${columnName(found)}열${name && line.number > 1 ? ` · ${name}` : ""}`;
  }
}
const tablePlugins = { csv: ViewPlugin.define(view => new TableLines(view, false), { decorations: value => value.decorations }), tsv: ViewPlugin.define(view => new TableLines(view, true), { decorations: value => value.decorations }) };

// ---------------------------------------------------------------------------
// 로그 단계
const LEVELS: [RegExp, Decoration][] = [[/^(?:FATAL|CRITICAL|SEVERE|ERROR|ERR)$/i, mark("nw-log-error")], [/^WARN/i, mark("nw-log-warning")], [/^(?:INFO|NOTICE)$/i, mark("nw-log-info")], [/./, mark("nw-log-quiet")]];
const LEVEL = /(?<![\w.-])(?:FATAL|CRITICAL|SEVERE|ERROR|ERR|WARNING|WARN|INFO|NOTICE|DEBUG|TRACE|VERBOSE)(?![\w-])|(?<=\[|\blevel["']?[=:]\s?["']?)(?:fatal|critical|error|err|warning|warn|info|notice|debug|trace)(?![\w-])/;
const TIME = /^\[?(?:\d{4}[-/.]\d\d[-/.]\d\d[T ])?\d\d:\d\d(?::\d\d(?:[.,]\d+)?)?(?:Z|\s?[+-]\d\d:?\d\d)?\]?/;
const logTime = mark("nw-log-time"), logStack = mark("nw-log-stack"), logException = mark("nw-log-error");
export const LOG_ERROR = /(?<![\w.-])(?:FATAL|CRITICAL|SEVERE|ERROR)(?![\w-])|(?<=\[|\blevel["']?[=:]\s?["']?)(?:fatal|critical|error)(?![\w-])/;
const logLevels = painted(view => {
  const marks: Range<Decoration>[] = [];
  eachLine(view, 600, (text, from) => {
    if (/^\s+at\s|^\s+File "|^\s+\.\.\. \d+ more/.test(text)) { marks.push(logStack.range(from, from + text.length)); return; }
    const time = TIME.exec(text)?.[0].length ?? 0; if (time) marks.push(logTime.range(from, from + time));
    const level = LEVEL.exec(text); if (level) marks.push(LEVELS.find(([pattern]) => pattern.test(level[0]))![1].range(from + level.index, from + level.index + level[0].length));
    const exception = /\b[A-Za-z_][\w.$]*(?:Exception|Error)\b/.exec(text.slice(level ? level.index + level[0].length : 0));
    if (exception) { const at = from + (level ? level.index + level[0].length : 0) + exception.index; marks.push(logException.range(at, at + exception[0].length)); }
  });
  return Decoration.set(marks, true);
});

// ---------------------------------------------------------------------------
// .env 값 가리기: 화면에서만 가려. 커서를 값에 두면 그 줄만 보여.
class Hidden extends WidgetType {
  eq() { return true; }
  toDOM() { const element = document.createElement("span"); element.className = "nw-masked"; element.textContent = "••••••••"; element.setAttribute("aria-label", "가린 값"); element.title = "누르면 이 줄만 보여요"; return element; }
  ignoreEvent() { return false; }
}
const hidden = Decoration.replace({ widget: new Hidden() });
const ENV_TRACK_LIMIT = 256 * 1024;
const ENV_KEY = /^\s*(?:export\s+)?[\p{L}\p{N}_.[\]-]+\s*(?:=(?!=)|:(?=\s))\s*/u;
// 주석에 "이름: 값"이나 "이름=값" 꼴이 있으면 막아 둔 값으로 봐. ==== 같은 구분선은 값이 아니야.
const ENV_COMMENT = /^\s*#[#\s]*(?:export\s+)?[\p{L}\p{N}_.[\]-]+\s*(?:=|:(?=\s))\s*|^\s*#(?:[^=]|={2,})*(?:=\s*)?/u;
/** 가려야 할 값의 범위야. 이름을 알아보지 못한 줄은 여러 줄 값의 일부일 수 있어서 줄 전체를 가려. 주석은 이름 뒤의 값만 가려. */
export function envValues(doc: Text): { from: number; to: number }[] {
  const values: { from: number; to: number }[] = [], lines = doc.iterLines();
  let at = 0, quote = "", inComment = false, continued = false, pem = false;
  for (const text of lines) {
    const start = at; at += text.length + 1;
    const comment = /^\s*#/.test(text);
    // 주석으로 막은 여러 줄 값은 주석이 끝나면 함께 끝나.
    if (inComment && !comment) { quote = ""; inComment = false; }
    let from = 0;
    if (quote) { if (closesQuote(text, quote)) { quote = ""; inComment = false; } }
    else if (!continued && !pem) {
      const key = (comment ? ENV_COMMENT : ENV_KEY).exec(text)?.[0] ?? "";
      from = key.length;
      const opened = /^["'`]/.exec(text.slice(from, from + 1))?.[0];
      if (opened && key && !closesQuote(text.slice(from + 1), opened)) { quote = opened; inComment = comment; }
      // 따옴표 없이 붙여 넣은 키의 끝줄은 "이름="처럼 보일 수 있어서 끝 표시까지 통째로 가려.
      if (!opened && text.includes("-----BEGIN")) pem = true;
    }
    if (text.includes("-----END")) pem = false;
    continued = !quote && !comment && /(?:^|[^\\])(?:\\\\)*\\$/.test(text);
    if (text.slice(from).trim()) values.push({ from: start + from, to: start + text.length });
  }
  return values;
}
const envCache = new WeakMap<Text, { from: number; to: number }[]>();
const maskEnv = painted(view => {
  const { doc, selection } = view.state, marks: Range<Decoration>[] = [];
  // 커서를 값에 둔 줄만 보여 줘. 여러 줄을 선택하면 모두 가린 채로 둬.
  const add = (from: number, to: number) => { if (!view.hasFocus || !selection.ranges.some(range => range.head >= from && range.to <= to && range.from >= doc.lineAt(from).from)) marks.push(hidden.range(from, to)); };
  if (doc.length <= ENV_TRACK_LIMIT) {
    const { from: top, to: bottom } = view.viewport, values = envCache.get(doc) ?? envValues(doc);
    envCache.set(doc, values);
    for (const { from, to } of values) if (to >= top && from <= bottom) add(from, to);
  }
  // 너무 길면 여러 줄 값을 앞에서부터 따라갈 수 없어서 = 뒤나 줄 전체를 모두 가려.
  else eachLine(view, 4_096, (text, from, to) => { const start = from + (ENV_KEY.exec(text)?.[0].length ?? 0); if (start < to) add(start, to); });
  return Decoration.set(marks);
  // 한글을 조합하는 동안에도 새로 보이는 값은 바로 가려. 조합 중인 줄은 커서가 있어서 바뀌지 않아.
}, update => update.selectionSet || update.focusChanged, true);

// ---------------------------------------------------------------------------
// 문법 오류: 입력을 쉬면 따로 검사하고, 그 사이 바뀐 문서의 결과는 버려.
/** off는 검사하지 않는 형식이거나 끈 것, large는 문서가 커서 건너뛴 것, failed는 시간이 넘거나 검사기가 실패한 것이야. 오류가 없다는 말은 done일 때만 할 수 있어. */
export type ProblemStatus = "off" | "checking" | "done" | "large" | "failed";
type ProblemState = { readonly items: readonly Problem[]; readonly more: boolean; readonly status: ProblemStatus; readonly decorations: DecorationSet };
const NO_PROBLEMS: ProblemState = { items: [], more: false, status: "off", decorations: Decoration.none };
export const setProblems = StateEffect.define<Omit<ProblemState, "decorations">>();
class Reason extends WidgetType {
  readonly text: string; readonly level: Problem["level"];
  constructor(text: string, level: Problem["level"]) { super(); this.text = text; this.level = level; }
  eq(other: Reason) { return other.text === this.text && other.level === this.level; }
  toDOM() { const element = document.createElement("span"); element.className = `nw-reason nw-reason-${this.level}`; element.textContent = this.text; return element; }
  ignoreEvent() { return false; }
}
const problemField = (withText: boolean) => StateField.define<ProblemState>({
  create: () => ({ ...NO_PROBLEMS, status: "checking" }),
  update(value, transaction) {
    for (const effect of transaction.effects) if (effect.is(setProblems)) {
      const { doc } = transaction.state, marks: Range<Decoration>[] = [], lines = new Set<number>();
      for (const { from, to, message, level } of effect.value.items) {
        if (from < to) marks.push(mark(`nw-problem nw-problem-${level}`, message).range(from, to));
        const line = doc.lineAt(from);
        if (withText && !lines.has(line.from)) { lines.add(line.from); marks.push(Decoration.widget({ widget: new Reason(message, level), side: 2 }).range(line.to)); }
      }
      return { ...effect.value, decorations: Decoration.set(marks, true) };
    }
    if (!transaction.docChanged) return value;
    const { changes } = transaction, status = value.status === "large" && transaction.newDoc.length > PROBLEM_TEXT_LIMIT ? "large" : "checking";
    return { ...value, status, items: value.items.map(item => ({ ...item, from: changes.mapPos(item.from, 1), to: Math.max(changes.mapPos(item.from, 1), changes.mapPos(item.to, -1)) })), decorations: value.decorations.map(changes) };
  },
  provide: field => EditorView.decorations.from(field, value => value.decorations),
});
// 형식마다 따로 둬. 함께 쓰면 이름을 바꾼 뒤에 옛 형식의 결과가 남아서 새 형식의 결과로 보여.
const PROBLEM_FIELDS = new Map<string, StateField<ProblemState>>();
const problemsIn = (format: AidFormat, withText: boolean) => {
  const key = `${format} ${withText}`, field = PROBLEM_FIELDS.get(key) ?? problemField(withText);
  PROBLEM_FIELDS.set(key, field);
  return field;
};
const problemsOf = (state: EditorState): ProblemState => {
  for (const field of PROBLEM_FIELDS.values()) { const value = state.field(field, false); if (value) return value; }
  return NO_PROBLEMS;
};
const watchProblems = (format: AidFormat, check: ProblemChecker): Extension => ViewPlugin.fromClass(class {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: AbortController | null = null;
  private readonly view: EditorView;
  constructor(view: EditorView) { this.view = view; this.later(150); }
  update(update: ViewUpdate) { if (update.docChanged) this.later(700); }
  destroy() { clearTimeout(this.timer); this.running?.abort(); }
  private later(wait: number) { clearTimeout(this.timer); this.running?.abort(); this.running = null; this.timer = setTimeout(() => { void this.run(); }, wait); }
  private async run() {
    const { view } = this, { doc } = view.state;
    if (view.composing) { this.later(400); return; }
    if (doc.length > PROBLEM_TEXT_LIMIT) { view.dispatch({ effects: setProblems.of({ items: [], more: false, status: "large" }) }); return; }
    const running = this.running = new AbortController();
    let report: Awaited<ReturnType<ProblemChecker>>;
    try { report = await check(format, doc.toString(), running.signal); }
    catch (error) { if (running.signal.aborted) return; throw error; }
    if (running.signal.aborted || view.state.doc !== doc) return;
    this.running = null;
    // 조합 중에 밑줄을 바꾸면 한글 입력이 끊길 수 있어. 끝난 뒤에 다시 검사해.
    if (view.composing) { this.later(400); return; }
    view.dispatch({ effects: setProblems.of(report ? { items: report.problems, more: report.more, status: "done" } : { items: [], more: false, status: "failed" }) });
  }
});

// ---------------------------------------------------------------------------
// 위쪽 제목 고정: 보이는 첫 줄이 어디에 속하는지 위에 겹쳐 보여 줘. 본문의 자리는 옮기지 않아.
const STICKY_LINES = 3, STICKY_SEARCH = 3_000;
const SECTION = /^\s*\[.*\]\s*(?:[#;].*)?$/;
/** 그 줄을 감싸는 윗줄의 번호를 바깥쪽부터 돌려줘. */
export function parentLines(state: EditorState, format: AidFormat, number: number): number[] {
  const { doc, tabSize } = state, textAt = (line: number) => { const { from, to } = doc.line(line); return doc.sliceString(from, Math.min(to, from + INDENT_TEXT)); };
  if (format === "csv" || format === "tsv") return number > 1 ? [1] : [];
  const parents: number[] = [], end = Math.max(1, number - STICKY_SEARCH);
  if (format === "md") {
    // 코드 블록 안의 # 은 제목이 아니라서 문법 분석 결과를 써.
    let level = 7, visited = 0;
    const own = syntaxTree(state).topNode.childBefore(doc.line(number).to + 1);
    for (let node = own; node && level > 1 && visited++ < STICKY_SEARCH; node = node.prevSibling) {
      const heading = /Heading([1-6])$/.exec(node.name), line = heading ? doc.lineAt(node.from).number : number;
      if (!heading || Number(heading[1]) >= level) continue;
      level = Number(heading[1]);
      if (line < number) parents.unshift(line);
    }
    return parents;
  }
  if (format === "toml" || format === "config" || format === "keys") {
    if (SECTION.test(textAt(number))) return [];
    for (let line = number - 1; line >= end; line--) if (SECTION.test(textAt(line))) return [line];
    return [];
  }
  let text = textAt(number), column = indentOf(text, tabSize);
  for (let line = number + 1; column < 0 && line <= Math.min(doc.lines, number + 50); line++) { text = textAt(line); column = indentOf(text, tabSize); }
  // YAML의 목록은 부모 키와 같은 자리에서 시작할 수 있어.
  let item = format === "yaml" && /^\s*-(?:\s|$)/.test(text);
  for (let line = number - 1; line >= end && (column > 0 || item); line--) {
    const above = textAt(line), level = indentOf(above, tabSize), aboveItem = format === "yaml" && /^\s*-(?:\s|$)/.test(above);
    if (level < 0 || /^\s*(?:[\])}][\])},;]*|<\/[^>]*>|#.*)$/.test(above) || !(level < column || item && level === column && !aboveItem)) continue;
    parents.unshift(line); column = level; item = aboveItem;
  }
  return parents;
}
const STICKY_FORMATS: readonly AidFormat[] = ["md", "json", "yaml", "xml", "toml", "config", "keys", "csv", "tsv"];
class StickyLines {
  readonly dom = document.createElement("div");
  height = 0;
  private lines: number[] = [];
  private readonly rows = document.createElement("div");
  private readonly view: EditorView;
  private readonly format: AidFormat;
  private readonly scrolled = () => this.measure();
  constructor(view: EditorView, format: AidFormat) {
    this.view = view; this.format = format;
    this.dom.className = "nw-sticky"; this.dom.setAttribute("aria-hidden", "true"); this.dom.hidden = true; this.dom.append(this.rows);
    this.dom.addEventListener("mousedown", event => {
      const row = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-line]") : null, line = Number(row?.dataset.line);
      event.preventDefault();
      if (!row || line > view.state.doc.lines) return;
      const { from } = view.state.doc.line(line);
      view.dispatch({ selection: { anchor: from }, effects: EditorView.scrollIntoView(from, { y: "start" }), userEvent: "select.pointer" }); view.focus();
    });
    view.dom.append(this.dom); view.scrollDOM.addEventListener("scroll", this.scrolled, { passive: true });
    this.measure();
  }
  update(update: ViewUpdate) { if (update.docChanged || update.viewportChanged || update.geometryChanged || treeChanged(update)) this.measure(); }
  destroy() { this.view.scrollDOM.removeEventListener("scroll", this.scrolled); this.dom.remove(); }
  private measure() {
    this.view.requestMeasure({ key: this, read: view => {
      const { state, defaultLineHeight: size } = view, scroller = view.scrollDOM.getBoundingClientRect(), top = scroller.top - view.documentTop;
      let lines: number[] = [];
      // 위에 겹친 줄이 가리는 만큼 아래에서 다시 찾아.
      while (top > 0 && lines.length < STICKY_LINES) {
        const number = state.doc.lineAt(view.lineBlockAtHeight(top + lines.length * size + 1).from).number;
        const parents = parentLines(state, this.format, number).filter(line => view.lineBlockAt(state.doc.line(line).from).top < top + lines.length * size);
        if (parents.length <= lines.length) { if (parents.length < lines.length) lines.pop(); break; }
        lines = parents.slice(0, lines.length + 1);
      }
      return { lines, size, left: view.contentDOM.getBoundingClientRect().left - scroller.left + view.scrollDOM.scrollLeft, scrollLeft: view.scrollDOM.scrollLeft, width: view.scrollDOM.clientWidth, offset: scroller.top - view.dom.getBoundingClientRect().top, doc: state.doc };
    }, write: ({ lines, size, left, scrollLeft, width, offset, doc }, view) => {
      if (doc !== view.state.doc) return;
      this.height = lines.length * size; this.dom.hidden = !lines.length;
      if (!lines.length) { this.lines = lines; this.rows.replaceChildren(); return; }
      this.dom.style.top = `${offset}px`; this.dom.style.width = `${width}px`; this.dom.style.paddingLeft = `${left}px`;
      this.rows.replaceChildren(...lines.map(line => this.row(line, size)));
      this.rows.style.transform = `translateX(${-scrollLeft}px)`; this.lines = lines;
    } });
  }
  private row(number: number, size: number): HTMLElement {
    const { state } = this.view, line = state.doc.line(number), text = line.text.slice(0, 2_000), row = document.createElement("div");
    row.className = "cm-line nw-sticky-line"; row.dataset.line = String(number); row.style.height = `${size}px`;
    let at = 0;
    const put = (from: number, to: number, classes: string) => {
      if (from > at) row.append(text.slice(at, from));
      const span = document.createElement("span"); span.className = classes; span.textContent = text.slice(from, to); row.append(span); at = to;
    };
    const table = this.view.plugin(tablePlugins.csv) ?? this.view.plugin(tablePlugins.tsv);
    if (table) scanCells(text, 0, table.separator, (column, from, to) => { if (from < to) put(from, to, `nw-column-${column % COLUMN_COLORS}`); });
    else highlightTree(syntaxTree(state), { style: tags => highlightingFor(state, tags) }, (from, to, classes) => { const start = Math.max(at, from - line.from), end = Math.min(text.length, to - line.from); if (start < end) put(start, end, classes); }, line.from, line.from + text.length);
    row.append(text.slice(at));
    return row;
  }
}
const stickyLines = (format: AidFormat): Extension => {
  const plugin = ViewPlugin.define(view => new StickyLines(view, format));
  return [plugin, EditorView.scrollMargins.of(view => ({ top: view.plugin(plugin)?.height ?? 0 }))];
};

// ---------------------------------------------------------------------------
// 접기: 문법에 접기 규칙이 없는 설정 파일은 [구역] 단위로 접어.
// 화면이 바뀔 때마다 구역 끝을 다시 찾으니, 이보다 긴 구역은 접지 않아.
const FOLD_SECTION_LINES = 20_000;
const foldSections = foldService.of((state, from, to) => {
  if (!SECTION.test(state.sliceDoc(from, Math.min(to, from + INDENT_TEXT)))) return null;
  const { doc } = state, first = doc.lineAt(from).number + 1;
  if (first > doc.lines) return null;
  let last = to, at = to + 1, count = 0;
  for (const text of doc.iterLines(first, doc.lines + 1)) {
    if (SECTION.test(text.slice(0, INDENT_TEXT))) break;
    if (++count > FOLD_SECTION_LINES) return null;
    if (text.trim()) last = at + text.length;
    at += text.length + 1;
  }
  return last > to ? { from: to, to: last } : null;
});
const FOLD_FORMATS: readonly AidFormat[] = ["md", "sql", "json", "jsonl", "yaml", "xml", "toml", "config", "keys"];
const folding = (format: AidFormat): Extension => [
  codeFolding({ placeholderText: "…" }), foldGutter({ openText: "⌄", closedText: "›" }), keymap.of(foldKeymap),
  format === "toml" || format === "config" || format === "keys" ? foldSections : [],
];
const PHRASES = EditorState.phrases.of({ "Folded lines": "접은 줄", "Unfolded lines": "펼친 줄", to: "~", "folded code": "접힌 내용", unfold: "펼치기", "Fold line": "접기", "Unfold line": "펼치기" });

const CLOSE_FORMATS: readonly AidFormat[] = ["json", "jsonl", "yaml", "sql", "toml", "xml"];
const autoClose: Extension = [closeBrackets(), Prec.high(EditorView.domEventHandlers({
  // 한글 조합을 지우는 Backspace는 WebKit이 직접 처리하니 끼어들지 않아.
  keydown: (event, view) => event.key === "Backspace" && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey && !event.isComposing && event.keyCode !== 229 && !view.composing && deleteBracketPair(view),
}))];

// ---------------------------------------------------------------------------
export type AidContext = { aids: EditorAids; format: AidFormat; indentSize: number; check?: ProblemChecker };
export function aidExtensions({ aids, format, indentSize, check }: AidContext): Extension {
  const table = format === "csv" || format === "tsv";
  return [
    PHRASES, repaintAfterComposition,
    aids.maskEnv && format === "env" ? maskEnv : [],
    aids.bracketColors ? bracketColors : [],
    aids.bracketMatch ? bracketMatching() : [],
    aids.indentGuides && !table ? indentGuides(indentSize) : [],
    aids.sameText ? highlightSelectionMatches({ minSelectionLength: 2, maxMatches: 1_000 }) : [],
    aids.folding && FOLD_FORMATS.includes(format) ? folding(format) : [],
    aids.hiddenChars ? hiddenChars : [],
    aids.trailingSpace && !table ? trailingSpace(format) : [],
    aids.todoMarks && !table && format !== "log" ? todoMarks(format) : [],
    // 가린 값의 색을 옆에 보여 주면 안 돼.
    aids.colorSwatches && !table && format !== "log" && !(aids.maskEnv && format === "env") ? colorSwatches(format) : [],
    aids.csvColumns && table ? tablePlugins[format] : [],
    aids.stickyLines && STICKY_FORMATS.includes(format) ? stickyLines(format) : [],
    aids.logLevels && format === "log" ? logLevels : [],
    aids.closeBrackets && CLOSE_FORMATS.includes(format) ? autoClose : [],
    aids.problems && check && canCheck(format) ? [problemsIn(format, aids.problemText), watchProblems(format, check)] : [],
  ];
}

/** 상태 줄에 보여 줄 요약이야. */
export type AidSummary = { problems: number; errors: number; more: boolean; status: ProblemStatus; column: string | null };
export function aidSummary(view: EditorView): AidSummary {
  const { items, more, status } = problemsOf(view.state), table = view.plugin(tablePlugins.csv) ?? view.plugin(tablePlugins.tsv);
  return { problems: items.length, errors: items.filter(item => item.level === "error").length, more, status, column: table?.columnAt(view.state, view.state.selection.main.head) ?? null };
}
/** first번째부터 last번째 줄까지에서 처음이나 마지막 오류 줄의 번호를 찾아. 없으면 0이야. */
function logErrorLine(doc: Text, first: number, last: number, latest: boolean): number {
  if (first > last) return 0;
  let number = first, found = 0;
  for (const text of doc.iterLines(first, last + 1)) {
    if (LOG_ERROR.test(text.slice(0, 600))) { found = number; if (!latest) break; }
    number++;
  }
  return found;
}
const NOTHING_FOUND: Record<ProblemStatus, string> = {
  off: "이 문서는 오류를 찾고 있지 않아요", checking: "아직 오류를 찾고 있어요. 잠시 뒤에 다시 눌러 주세요", done: "찾은 오류가 없어요",
  large: "문서가 커서 오류를 찾지 않았어요", failed: "오류를 확인하지 못했어요. 검사가 오래 걸리거나 실패했어요",
};
/** 커서 다음 문제의 자리와 이유야. 끝까지 가면 처음으로 돌아가. 로그에서는 다음 오류 줄을 찾아. 갈 곳이 없으면 from이 null이고 message에 까닭을 담아. */
export function nextProblem(state: EditorState, format: AidFormat, direction: 1 | -1): { from: number | null; message: string } {
  const { doc } = state, { head } = state.selection.main;
  if (format === "log") {
    const here = doc.lineAt(head).number;
    const line = direction > 0 ? logErrorLine(doc, here + 1, doc.lines, false) || logErrorLine(doc, 1, here, false) : logErrorLine(doc, 1, here - 1, true) || logErrorLine(doc, here, doc.lines, true);
    return line ? { from: doc.line(line).from, message: `${line}번째 줄의 오류예요` } : { from: null, message: "오류로 적힌 줄이 없어요" };
  }
  const { items, more, status } = problemsOf(state);
  if (!items.length) return { from: null, message: status === "done" && more ? "앞부분까지만 찾았고 거기에는 오류가 없어요" : NOTHING_FOUND[status] };
  const item = direction > 0 ? items.find(({ from }) => from > head) ?? items[0] : [...items].reverse().find(({ from }) => from < head) ?? items[items.length - 1];
  return { from: item.from, message: `${doc.lineAt(item.from).number}번째 줄: ${item.message}` };
}
