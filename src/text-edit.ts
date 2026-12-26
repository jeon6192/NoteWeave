// 편집 메뉴 명령의 계산만 맡아. 문서 전체를 복제하지 않고 CodeMirror 상태에서 바꿀 범위만 만들어.
import { ensureSyntaxTree, indentUnit, syntaxTree } from "@codemirror/language";
import { jsonSpacing, parseJson } from "./json-source.ts";
import type { DocumentFormat } from "./document-target-contract.ts";
import type { ChangeSpec, EditorState, Text } from "@codemirror/state";
import { copyDataStart, sqlScans, sqlTooHeavy, SQL_SCAN_LIMIT_UTF16 } from "./sql-format.ts";

// changes가 없으면 문서를 그대로 두고 notice만 보여 줘.
export type TextEdit = { changes?: ChangeSpec; selection?: { anchor: number; head?: number }; notice: string };
export type EditKind = "markdown" | "text" | Exclude<DocumentFormat, "md" | "txt" | "log">;
export const TEXT_EDIT_LIMIT_UTF16 = 4 * 1024 * 1024;

// ---------------------------------------------------------------------------
// 글자 수: 화면에 보이는 글자 하나를 한 자로 세고 줄바꿈은 세지 않아.
export const COUNT_LIMIT_UTF16 = 300_000;
export function countCharacters(doc: Text, from = 0, to = doc.length): { chars: number; nonSpace: number } | null {
  if (to - from > COUNT_LIMIT_UTF16) return null;
  let chars = 0, nonSpace = 0;
  const segments = new Intl.Segmenter("ko", { granularity: "grapheme" });
  const complex = /[\u0300-\u036f\u1100-\u11ff\u200d\ua960-\ua97f\ud7b0-\ud7ff\ud800-\udfff\ufe0f\u20e3]/;
  for (const iter = doc.iterRange(from, to); !iter.next().done;) {
    if (iter.lineBreak) continue;
    const text = iter.value;
    // 대부분의 한글·영문은 UTF-16 단위와 글자 수가 같아. 자모 분리·이모지가 있을 때만 글자 단위로 나눠.
    if (!complex.test(text)) { chars += text.length; nonSpace += text.length - (text.match(/\s/g)?.length ?? 0); continue; }
    for (const { segment } of segments.segment(text)) { chars++; if (!/^\s+$/.test(segment)) nonSpace++; }
  }
  return { chars, nonSpace };
}

// ---------------------------------------------------------------------------
// JSON 정리·한 줄로 만들기: 토큰 사이의 공백만 바꿔서 숫자·문자열·키 순서·중복 키는 글자 그대로 남아.
// 한 줄 결과의 상한은 편집기가 긴 줄을 줄바꿈해 보여 주는 한도와 같아.
export const JSON_LINE_LIMIT_UTF16 = 100_000;
export function respaceJson(state: EditorState, oneLine: boolean): TextEdit {
  const { doc } = state;
  if (doc.length > TEXT_EDIT_LIMIT_UTF16) return { notice: "문서가 너무 커서 정리하지 않았어요" };
  // 여기서는 문법만 확인하니 트리의 항목 수 상한을 쓰지 않아. 크기는 위에서 이미 막았어.
  const text = doc.toString(), { error } = parseJson(text, Infinity);
  if (error) {
    const line = doc.lineAt(error.at);
    return { notice: `JSON 오류가 있어서 그대로 뒀어요 · ${line.number.toLocaleString()}번째 줄 ${(error.at - line.from + 1).toLocaleString()}번째 칸 · ${error.reason}` };
  }
  const changes = jsonSpacing(text, oneLine ? null : state.facet(indentUnit), oneLine ? JSON_LINE_LIMIT_UTF16 : 2 * TEXT_EDIT_LIMIT_UTF16);
  if (!changes) return { notice: oneLine ? `한 줄이 ${JSON_LINE_LIMIT_UTF16.toLocaleString()}자를 넘어서 그대로 뒀어요` : "정리하면 문서가 너무 커져서 그대로 뒀어요" };
  if (!changes.length) return { notice: oneLine ? "이미 한 줄이에요" : "이미 정리돼 있어요" };
  // 긴 줄에 변경을 하나씩 적용하면 매번 그 줄을 통째로 다시 만들어서 멈춰. 바뀐 구간을 변경 하나로 묶고 커서는 직접 옮겨.
  const { from } = changes[0], { to } = changes[changes.length - 1], parts: string[] = [];
  let at = from;
  for (const change of changes) { parts.push(text.slice(at, change.from), change.insert); at = change.to; }
  const moved = (position: number) => {
    let shift = 0;
    for (const change of changes) {
      if (change.from >= position) break;
      if (change.to > position) return change.from + shift + Math.min(position - change.from, change.insert.length);
      shift += change.insert.length - (change.to - change.from);
    }
    return position + shift;
  };
  const { anchor, head } = state.selection.main;
  return { changes: { from, to, insert: parts.join("") }, selection: { anchor: moved(anchor), head: moved(head) }, notice: `${oneLine ? "한 줄로 만들었어요" : "JSON을 정리했어요"} · ⌘Z로 되돌릴 수 있어요` };
}

// ---------------------------------------------------------------------------
// 선택한 줄: 다음 줄 맨 앞까지 끌었으면 그 줄은 넣지 않아.
function selectedLines(state: EditorState): { first: number; last: number } {
  const { from, to, empty } = state.selection.main, { doc } = state;
  const first = doc.lineAt(from).number, end = doc.lineAt(to);
  return { first, last: !empty && to === end.from && end.number > first ? end.number - 1 : end.number };
}
// 이어진 줄 묶음을 줄바꿈과 함께 지워. 마지막 줄이면 앞쪽 줄바꿈을 지워서 파일 끝 모양을 지켜.
function removeLines(doc: Text, numbers: number[]): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  for (let i = 0; i < numbers.length; i++) {
    const first = numbers[i];
    while (numbers[i + 1] === numbers[i] + 1) i++;
    const last = numbers[i];
    out.push(last < doc.lines ? { from: doc.line(first).from, to: doc.line(last + 1).from } : { from: doc.line(first - 1).to, to: doc.line(last).to });
  }
  return out;
}

export function removeDuplicateLines(state: EditorState): TextEdit {
  if (state.selection.main.empty) return { notice: "중복을 뺄 줄을 먼저 선택해 주세요" };
  const { doc } = state, { first, last } = selectedLines(state);
  if (doc.line(last).to - doc.line(first).from > TEXT_EDIT_LIMIT_UTF16) return { notice: "선택한 내용이 너무 커서 중복 줄을 빼지 않았어요. 나눠서 선택해 주세요" };
  const seen = new Set<string>(), repeated: number[] = [];
  for (let number = first; number <= last; number++) {
    const text = doc.line(number).text;
    if (!text.trim()) continue; // 빈 줄은 문단 구분이라 남겨.
    if (seen.has(text)) repeated.push(number); else seen.add(text);
  }
  if (!repeated.length) return { notice: "선택한 줄에 똑같은 줄이 없어요" };
  return { changes: removeLines(doc, repeated), notice: `똑같은 줄 ${repeated.length.toLocaleString()}개를 뺐어요 · ⌘Z로 되돌릴 수 있어요` };
}

// 공백이 뜻을 가지는 줄이야. SQL 문자열·주석·COPY 자료와 Markdown 코드·<pre>는 건드리지 않아.
function protectedLines(state: EditorState, kind: EditKind): (number: number) => boolean {
  const { doc } = state, lines = new Set<number>();
  if (kind === "sql") {
    const text = doc.toString();
    // 어느 한 해석에서라도 여러 줄 문자열·주석이면 통째로 남겨.
    for (const tokens of sqlScans(text)) for (const token of tokens) {
      if (!token.text.includes("\n") && !/\s$/.test(token.text)) continue; // 닫히지 않은 문자열은 글 끝까지야.
      const last = doc.lineAt(token.to).number;
      for (let number = doc.lineAt(token.from).number; number <= last; number++) lines.add(number);
    }
    const copy = copyDataStart(text);
    if (copy < text.length) for (let number = doc.lineAt(copy).number; number <= doc.lines; number++) lines.add(number);
  } else if (kind === "markdown") {
    let fence: { mark: string; indent: number; quoted: boolean } | null = null, raw: RegExp | null = null, code = 0;
    // 문서 맨 앞 --- 설정 묶음은 닫는 줄이 있을 때만 그대로 둬.
    let start = 1;
    if (/^---[ \t]*$/.test(doc.line(1).text)) for (let number = 2; number <= Math.min(doc.lines, 200); number++) {
      if (!/^(?:---|\.\.\.)[ \t]*$/.test(doc.line(number).text)) continue;
      for (let inside = 1; inside <= number; inside++) lines.add(inside);
      start = number + 1; break;
    }
    for (let number = start; number <= doc.lines; number++) {
      const text = doc.line(number).text;
      if (raw) { lines.add(number); if (raw.test(text)) raw = null; continue; }
      const found = /^([\s>]*(?:(?:[-*+]|\d+[.)])\s+)*)(`{3,}(?=[^`]*$)|~{3,})/.exec(text);
      // 인용문에서 연 코드는 인용이 끝나면 함께 끝나.
      if (fence?.quoted && !/^\s*>/.test(text)) fence = null;
      if (fence) {
        lines.add(number);
        // 닫는 표시가 애매하면 코드가 이어진다고 봐. 덜 정리하는 쪽이 안전해.
        if (found && found[2][0] === fence.mark[0] && found[2].length >= fence.mark.length && columns(found[1]) <= fence.indent + 3 && /^[\s>]*[`~]+\s*$/.test(text)) fence = null;
        continue;
      }
      if (found) { fence = { mark: found[2], indent: columns(found[1]), quoted: found[1].includes(">") }; lines.add(number); continue; }
      const html = /^(?: {0,3}|[\s>]*(?:(?:[-*+]|\d+[.)])\s+)+|[\s>]*>\s*)<(pre|script|style|textarea)\b/i.exec(text);
      if (html) { lines.add(number); const close = new RegExp(`</${html[1]}\\s*>`, "i"); if (!close.test(text.slice(html.index))) raw = close; continue; }
      if (/^(?: {4}|\t)/.test(text)) {
        // 들여쓴 코드 사이의 빈 줄도 코드의 일부야.
        if (code) for (let between = code; between < number; between++) lines.add(between);
        lines.add(number); code = number;
      } else if (text.trim()) code = 0;
    }
  }
  return number => lines.has(number);
}

export function tidyWhitespace(state: EditorState, kind: EditKind): TextEdit {
  // 줄 끝 공백과 빈 줄이 값의 일부일 수 있는 형식이야.
  if (["csv", "tsv", "yaml", "xml", "toml", "config"].includes(kind)) return { notice: "이 형식은 공백이 값일 수 있어서 정리하지 않았어요" };
  const { doc } = state;
  if (doc.length > (kind === "sql" ? SQL_SCAN_LIMIT_UTF16 : TEXT_EDIT_LIMIT_UTF16) || kind === "sql" && sqlTooHeavy(doc.toString())) return { notice: "문서가 너무 커서 공백을 정리하지 않았어요" };
  const whole = state.selection.main.empty, { first, last } = whole ? { first: 1, last: doc.lines } : selectedLines(state);
  const isProtected = protectedLines(state, kind), changes: { from: number; to: number }[] = [], extraBlank: number[] = [];
  let trimmed = 0, previousBlank = false;
  for (let number = first; number <= last; number++) {
    if (isProtected(number)) { previousBlank = false; continue; }
    const line = doc.line(number), tail = /[ \t]+$/.exec(line.text)?.[0] ?? "", blank = tail.length === line.text.length;
    if (blank && previousBlank) { extraBlank.push(number); continue; }
    previousBlank = blank;
    // Markdown에서 글자 뒤 공백 두 칸은 줄바꿈 표시야.
    if (!tail || kind === "markdown" && !blank && tail.endsWith("  ")) continue;
    changes.push({ from: line.to - tail.length, to: line.to }); trimmed++;
  }
  const removed = removeLines(doc, extraBlank);
  if (!trimmed && !removed.length) return { notice: "정리할 공백이 없어요" };
  const parts = [trimmed ? `줄 끝 공백 ${trimmed.toLocaleString()}줄` : "", extraBlank.length ? `겹친 빈 줄 ${extraBlank.length.toLocaleString()}개` : ""].filter(Boolean);
  // 지우는 빈 줄이 바로 앞 빈 줄의 공백 제거와 맞닿을 수 있어서 위치순으로 합쳐.
  const merged: { from: number; to: number }[] = [];
  for (const change of [...changes, ...removed].sort((a, b) => a.from - b.from || a.to - b.to)) {
    const previous = merged.at(-1);
    if (previous && change.from <= previous.to) previous.to = Math.max(previous.to, change.to); else merged.push({ ...change });
  }
  return { changes: merged, notice: `${parts.join(", ")}를 정리했어요 · ⌘Z로 되돌릴 수 있어요` };
}

// ---------------------------------------------------------------------------
// Markdown 목록: 항목과 그 아래 줄을 한 묶음으로 봐.
type ListItem = { first: number; last: number; indent: number; type: string; digits: string };
const columns = (text: string) => { let width = 0; for (const c of text) width += c === "\t" ? 4 - width % 4 : 1; return width; };
const indentOf = (text: string) => columns(/^[ \t]*/.exec(text)![0]);
function listMarker(text: string): { indent: number; type: string; digits: string } | null {
  const match = /^([ \t]*)(?:([-*+])|(\d{1,9})([.)]))(?=[ \t]|$)/.exec(text);
  if (!match || /^[ \t]*(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,})$/.test(text)) return null;
  return { indent: columns(match[1]), type: match[2] ?? match[4], digits: match[3] ?? "" };
}
function listItemAt(doc: Text, number: number): ListItem | null {
  const marker = listMarker(doc.line(number).text);
  if (!marker) return null;
  let last = number;
  for (let next = number + 1; next <= doc.lines; next++) {
    const text = doc.line(next).text;
    if (!text.trim()) continue;
    if (indentOf(text) <= marker.indent) {
      // 들여쓰지 않은 이어 쓴 문장은 바로 앞 줄에 붙어 있을 때만 같은 항목이야.
      if (next !== last + 1 || listMarker(text) || /^[ \t]*(?:#{1,6}(?:\s|$)|>|`{3}|~{3}|\||(?:[-*_][ \t]*){3,}$)/.test(text)) break;
    }
    last = next;
  }
  return { first: number, last, ...marker };
}
const sameList = (a: ListItem, b: ListItem) => a.indent === b.indent && a.type === b.type;

export function moveListItem(state: EditorState, direction: -1 | 1): TextEdit {
  const { doc, selection: { main } } = state, { first, last } = selectedLines(state);
  let item: ListItem | null = null;
  // 커서가 하위 설명 줄에 있으면 그 줄을 품은 가장 가까운 항목을 옮겨.
  for (let number = first; number >= 1 && !item; number--) {
    const found = listItemAt(doc, number);
    if (found && found.last >= first) item = found;
    else if (first - number > 2000 || number < first && doc.line(number).text.trim() && !found && indentOf(doc.line(number).text) === 0 && !doc.line(number + 1).text.trim()) break;
  }
  if (!item) return { notice: "옮길 목록 항목에 커서를 놓아 주세요" };
  if (last > item.last) return { notice: "한 번에 목록 항목 하나만 옮길 수 있어요" };
  let sibling: ListItem | null = null;
  if (direction > 0) {
    let next = item.last + 1;
    while (next <= doc.lines && !doc.line(next).text.trim()) next++;
    if (next <= doc.lines) sibling = listItemAt(doc, next);
  } else {
    let end = item.first - 1;
    while (end >= 1 && !doc.line(end).text.trim()) end--;
    for (let number = end; number >= 1; number--) {
      const found = listItemAt(doc, number);
      if (found && found.indent <= item.indent) { sibling = found.last >= end ? found : null; break; }
    }
  }
  if (!sibling || !sameList(item, sibling)) return { notice: direction > 0 ? "이 목록의 마지막 항목이에요" : "이 목록의 첫 항목이에요" };
  const [upper, lower] = direction > 0 ? [item, sibling] : [sibling, item];
  const textOf = ({ first: a, last: b }: ListItem) => doc.sliceString(doc.line(a).from, doc.line(b).to);
  // 번호 목록은 자리의 번호를 지켜. 자릿수가 다르면 하위 줄 들여쓰기가 어긋나니 그대로 옮겨.
  const renumber = upper.digits.length === lower.digits.length && upper.digits !== lower.digits;
  const take = (source: ListItem, digits: string) => renumber ? textOf(source).replace(/^([ \t]*)\d+/, `$1${digits}`) : textOf(source);
  const from = doc.line(upper.first).from, to = doc.line(lower.last).to;
  const gap = doc.sliceString(doc.line(upper.last).to, doc.line(lower.first).from);
  const top = take(lower, upper.digits), bottom = take(upper, lower.digits);
  const start = direction > 0 ? from + top.length + gap.length : from, origin = doc.line(item.first).from, length = (direction > 0 ? bottom : top).length;
  // 다음 줄 맨 앞까지 선택했으면 항목 끝으로 줄여.
  const moved = (at: number) => start + Math.min(length, Math.max(0, at - origin));
  return { changes: { from, to, insert: top + gap + bottom }, selection: { anchor: moved(main.anchor), head: moved(main.head) },
    notice: direction > 0 ? "목록 항목을 아래로 옮겼어요" : "목록 항목을 위로 옮겼어요" };
}

// ---------------------------------------------------------------------------
// 체크리스트: 목록 표시 바로 뒤의 [ ]·[x]만 봐. 완료를 바꿀 때는 그 안의 글자 하나만 바꿔.
const TASK = /^((?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t])))*[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+)\[([ xX])\](?=[ \t]|$)/;
const TASK_PREFIX_LIMIT = 400;
const LITERAL_BLOCKS = new Set(["FencedCode", "CodeBlock", "HTMLBlock", "CommentBlock"]);
/** 목록 표시를 붙이면 뜻이 깨지는 블록이야. 밑줄로 만든 제목은 문단과 밑줄이 한 묶음이야. */
const SKIPPED_BLOCKS = new Set([...LITERAL_BLOCKS, "SetextHeading1", "SetextHeading2"]);
type SyntaxTree = ReturnType<typeof syntaxTree>;
/** to까지 분석한 문법이야. 시간 안에 못 끝내면 지금까지 분석한 것을 줘. */
const syntaxUpTo = (state: EditorState, to: number): SyntaxTree => ensureSyntaxTree(state, to, 100) ?? syntaxTree(state);
/** 코드나 HTML 안의 글인지 봐. 문법 분석을 쉬는 큰 문서에서는 알 수 없어서 false야. */
function inLiteralBlock(tree: SyntaxTree, position: number, blocks = LITERAL_BLOCKS): boolean {
  for (let node: SyntaxTree["topNode"] | null = tree.resolveInner(position, 1); node; node = node.parent) if (blocks.has(node.name)) return true;
  return false;
}
/** 문법을 분석하지 못한 자리까지 바꿨으면 덧붙이는 안내야. */
const unparsed = (tree: SyntaxTree, to: number) => tree.length < to ? ". 큰 문서라 코드 블록 안인지는 확인하지 못했어요" : "";
export type Task = { position: number; checked: boolean };
/** 줄이 체크리스트 항목이면 완료 글자의 자리를 줘. */
export function taskAt(state: EditorState, line: { from: number; to: number }, tree = syntaxUpTo(state, line.to)): Task | null {
  const match = TASK.exec(state.sliceDoc(line.from, Math.min(line.to, line.from + TASK_PREFIX_LIMIT)));
  if (!match || inLiteralBlock(tree, line.from + match[1].length)) return null;
  return { position: line.from + match[1].length + 1, checked: match[2] !== " " };
}
export const taskChange = (task: Task) => ({ from: task.position, to: task.position + 1, insert: task.checked ? " " : "x" });

/** 선택한 줄의 체크리스트 항목을 완료로 바꿔. 모두 완료였으면 모두 풀어. */
export function toggleTasks(state: EditorState, kind: EditKind): TextEdit {
  if (kind !== "markdown") return { notice: "체크리스트는 Markdown 문서에서 쓸 수 있어요" };
  const { doc } = state, { first, last } = selectedLines(state), tasks: Task[] = [];
  const tree = syntaxUpTo(state, doc.line(last).to);
  for (let number = first; number <= last; number++) { const task = taskAt(state, doc.line(number), tree); if (task) tasks.push(task); }
  if (!tasks.length) return { notice: "체크리스트 항목에 커서를 놓아 주세요" };
  const open = tasks.filter(task => !task.checked), changed = open.length ? open : tasks;
  return { changes: changed.map(taskChange), notice: `${changed.length > 1 ? `${changed.length.toLocaleString()}개를 ` : ""}${open.length ? "완료로 표시했어요" : "완료 표시를 풀었어요"}${unparsed(tree, doc.line(last).to)}` };
}

/** 문서 맨 앞 front matter의 마지막 줄 번호야. 없으면 0이야. 구분선으로 시작한 글과 헷갈리지 않게 둘째 줄이 `이름:`이나 주석일 때만 봐. */
function frontMatterEnd(doc: Text): number {
  if (doc.lines < 3 || !/^---[ \t]*$/.test(doc.line(1).text) || !/^(?:#|[^\s:][^:]*:(?:[ \t]|$))/.test(doc.line(2).text)) return 0;
  for (let number = 3; number <= doc.lines; number++) if (/^(?:---|\.\.\.)[ \t]*$/.test(doc.line(number).text)) return number;
  return 0;
}

/** 선택한 줄을 체크리스트로 만들어. 모두 체크리스트였으면 표시만 빼고 목록으로 남겨. 제목·표·코드·front matter 줄은 건너뛰어. */
export function toggleChecklist(state: EditorState, kind: EditKind): TextEdit {
  if (kind !== "markdown") return { notice: "체크리스트는 Markdown 문서에서 쓸 수 있어요" };
  const { doc, selection: { main } } = state, { first, last } = selectedLines(state);
  const tree = syntaxUpTo(state, doc.line(last).to), unsure = unparsed(tree, doc.line(last).to);
  const tasks: Task[] = [], added: { from: number; insert: string }[] = [];
  for (let number = Math.max(first, frontMatterEnd(doc) + 1); number <= last; number++) {
    // 표는 문법 분석에 없어서 글자로 가려. 표의 첫 줄이거나 선택이 표 중간에서 시작할 때만 찾아.
    if ((number === first || number < doc.lines && DELIMITER.test(doc.line(number + 1).text)) && tableAt(doc, number)) {
      while (number < last && tableRow(doc, number + 1)) number++;
      continue;
    }
    const line = doc.line(number), task = taskAt(state, line, tree);
    if (task) { tasks.push(task); continue; }
    const text = line.text.slice(0, TASK_PREFIX_LIMIT), lead = /^(?:[ \t]*>)*[ \t]*/.exec(text)![0], rest = text.slice(lead.length);
    if (!rest && first !== last || /^(?:#{1,6}(?:[ \t]|$)|\||`{3}|~{3}|(?:[-*_=][ \t]*){3,}$)/.test(rest) || inLiteralBlock(tree, line.from + lead.length, SKIPPED_BLOCKS)) continue;
    const marker = /^(?:(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$))+/.exec(rest)?.[0] ?? "";
    added.push({ from: line.from + lead.length + marker.length, insert: marker ? `${/[ \t]$/.test(marker) ? "" : " "}[ ] ` : `${lead.endsWith(">") ? " " : ""}- [ ] ` });
  }
  if (!tasks.length && !added.length) return { notice: "체크리스트로 만들 줄이 없어요" };
  if (!added.length) return {
    changes: tasks.map(({ position }) => ({ from: position - 1, to: Math.min(position + 3, doc.lineAt(position).to) })),
    notice: `체크리스트 ${tasks.length.toLocaleString()}줄을 일반 목록으로 바꿨어요${unsure}`,
  };
  const moved = state.changes(added);
  return { changes: added, selection: { anchor: moved.mapPos(main.anchor, 1), head: moved.mapPos(main.head, 1) }, notice: `${added.length.toLocaleString()}줄을 체크리스트로 만들었어요${unsure}` };
}

// ---------------------------------------------------------------------------
// Markdown 표: 가운데 구분선이 있는 표만 다뤄. 칸은 이스케이프하지 않은 |로만 나눠.
// start는 칸을 여는 |의 바로 뒤, from·to는 앞뒤 공백을 뺀 글자 자리야.
type Cell = { start: number; from: number; to: number; text: string };
type TableRow = { line: number; indent: string; cells: Cell[]; open: boolean; close: boolean };
type Table = { first: number; last: number; rows: TableRow[] };
const DELIMITER = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

function tableRow(doc: Text, number: number): TableRow | null {
  const line = doc.line(number), text = line.text, indent = /^[ \t]*/.exec(text)![0];
  if (columns(indent) > 3 || !text.includes("|")) return null;
  // 목록·인용·제목·코드로 시작하는 줄은 |가 있어도 표가 아니야.
  if (/^[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+(?![-:|])|>|#{1,6}[ \t]|`{3}|~{3})/.test(text)) return null;
  const bars: number[] = [];
  for (let at = indent.length; at < text.length; at++) if (text[at] === "|" && text[at - 1] !== "\\") bars.push(at);
  if (!bars.length) return null;
  const end = text.replace(/[ \t]+$/, "").length, open = bars[0] === indent.length, close = bars.at(-1) === end - 1 && (bars.length > 1 || !open);
  const edges = [...open ? [] : [indent.length - 1], ...bars, ...close ? [] : [end]], cells: Cell[] = [];
  for (let i = 0; i + 1 < edges.length; i++) {
    const raw = text.slice(edges[i] + 1, edges[i + 1]), lead = /^[ \t]*/.exec(raw)![0].length, body = raw.slice(lead).replace(/[ \t]+$/, "");
    const from = line.from + edges[i] + 1 + (body ? lead : Math.min(1, raw.length));
    cells.push({ start: line.from + edges[i] + 1, from, to: from + body.length, text: body });
  }
  return { line: number, indent, cells, open, close };
}
const TABLE_LIMIT = 5000;
// 너무 긴 표는 일부만 고치지 않게 "large"로 알려.
export function tableAt(doc: Text, number: number): Table | "large" | null {
  if (!tableRow(doc, number)) return null;
  let first = number;
  while (first > 1 && number - first <= TABLE_LIMIT && tableRow(doc, first - 1)) first--;
  if (number - first > TABLE_LIMIT) return "large";
  // 위쪽 문장에 |가 있어도 구분선 바로 윗줄을 머리글로 봐.
  let delimiter = 0;
  for (let at = first + 1; at <= Math.min(doc.lines, number + 1) && !delimiter; at++) if (DELIMITER.test(doc.line(at).text) && tableRow(doc, at)) delimiter = at;
  if (!delimiter || number < delimiter - 1) return null;
  const header = tableRow(doc, delimiter - 1), rule = tableRow(doc, delimiter);
  if (!header || !rule || header.cells.length !== rule.cells.length) return null;
  const rows = [header, rule];
  for (let at = delimiter + 1; at <= doc.lines; at++) {
    const row = tableRow(doc, at); if (!row) break;
    if (rows.length >= TABLE_LIMIT) return "large";
    rows.push(row);
  }
  return { first: header.line, last: rows.at(-1)!.line, rows };
}
// 고정폭 글꼴에서 한글·한자·전각은 두 칸을 차지해.
const WIDE = /[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]/u;
export function displayWidth(text: string): number {
  let width = 0;
  for (const { segment } of new Intl.Segmenter("ko", { granularity: "grapheme" }).segment(text)) width += WIDE.test(segment) ? 2 : 1;
  return width;
}

const LARGE_TABLE = `표가 ${TABLE_LIMIT.toLocaleString()}줄을 넘어서 바꾸지 않았어요`;
export function alignTable(state: EditorState): TextEdit {
  const { doc, selection: { main } } = state, number = doc.lineAt(main.head).number, table = tableAt(doc, number);
  if (!table) return { notice: "맞출 표 안에 커서를 놓아 주세요" };
  if (table === "large") return { notice: LARGE_TABLE };
  const { rows } = table, count = Math.max(...rows.map(row => row.cells.length));
  const widths = Array.from({ length: count }, (_, column) => Math.max(3, ...rows.map((row, index) => index === 1 ? 0 : displayWidth(row.cells[column]?.text ?? ""))));
  const marks = rows[1].cells.map(cell => ({ left: cell.text.startsWith(":"), right: cell.text.length > 1 && cell.text.endsWith(":") }));
  const lines = rows.map((row, index) => {
    // 칸 수가 머리글과 다른 줄은 칸을 새로 만들거나 버리지 않고 있는 칸만 맞춰.
    const cells = row.cells.map(({ text }, column) => {
      const width = widths[column], mark = marks[column];
      if (index === 1) return `${mark.left ? ":" : "-"}${"-".repeat(width - 2)}${mark.right ? ":" : "-"}`;
      const space = width - displayWidth(text), before = mark?.right ? mark.left ? Math.floor(space / 2) : space : 0;
      return " ".repeat(before) + text + " ".repeat(space - before);
    });
    return `${rows[0].indent}| ${cells.join(" | ")} |`;
  });
  // 줄마다 따로 바꿔서 줄 끝 방식은 건드리지 않아.
  const from = doc.line(table.first).from, changes: { from: number; to: number; insert: string }[] = [];
  lines.forEach((insert, at) => { const line = doc.line(table.first + at); if (line.text !== insert) changes.push({ from: line.from, to: line.to, insert }); });
  if (!changes.length) return { notice: "표가 이미 맞춰져 있어요" };
  // 커서는 같은 칸의 시작으로 옮겨.
  const row = number - table.first, column = cellIndex(rows[row], main.head);
  const prefix = lines.slice(0, row).reduce((sum, line) => sum + line.length + 1, 0);
  const next = state.toText(lines[row]), moved = tableRow(next, 1)!.cells[column];
  return { changes, selection: { anchor: from + prefix + (moved?.from ?? 0) }, notice: "표 세로줄을 맞췄어요 · ⌘Z로 되돌릴 수 있어요" };
}
function cellIndex(row: TableRow, position: number): number {
  let index = 0;
  for (const [at, cell] of row.cells.entries()) if (position >= cell.start) index = at;
  return index;
}
const blankRow = (table: Table) => `${table.rows[0].indent}|${"     |".repeat(table.rows[0].cells.length)}`;
export function addTableRow(state: EditorState): TextEdit {
  const { doc } = state, number = doc.lineAt(state.selection.main.head).number, table = tableAt(doc, number);
  if (!table) return { notice: "행을 넣을 표 안에 커서를 놓아 주세요" };
  if (table === "large") return { notice: LARGE_TABLE };
  // 머리글이나 구분선에서 부르면 첫 본문 행으로 넣어.
  const after = doc.line(Math.max(number, table.first + 1)), insert = `\n${blankRow(table)}`;
  return { changes: { from: after.to, insert }, selection: { anchor: after.to + 1 + table.rows[0].indent.length + 2 }, notice: "아래에 행을 넣었어요" };
}
// Tab은 다음 칸, Shift+Tab은 이전 칸이야. 표 밖이거나 여러 줄을 선택했으면 null이라 평소 들여쓰기가 돼.
export function moveTableCell(state: EditorState, direction: -1 | 1): TextEdit | null {
  const { doc, selection: { main } } = state, line = doc.lineAt(main.from);
  if (main.to > line.to) return null;
  const table = tableAt(doc, line.number);
  if (!table || table === "large") return null;
  const index = line.number - table.first;
  let row = index, column = cellIndex(table.rows[index], main.from) + direction;
  if (index === 1) { row = direction > 0 ? 2 : 0; column = direction > 0 ? 0 : table.rows[0].cells.length - 1; }
  else if (column < 0) { row = index === 2 ? 0 : index - 1; column = row < 0 ? -1 : table.rows[row].cells.length - 1; }
  else if (column >= table.rows[index].cells.length) { row = index === 0 ? 2 : index + 1; column = 0; }
  if (row < 0) return { notice: "" };
  if (row >= table.rows.length) return addTableRow(state);
  const cell = table.rows[row].cells[column];
  return { selection: { anchor: cell.from, head: cell.to }, notice: "" };
}
