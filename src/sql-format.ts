// SQL 문장의 낱말 사이 공백과 줄바꿈만 정리해. DB에 접속하거나 쿼리를 실행하지 않아.
// 정리기가 만든 글로 바꿔 넣지 않고, 원문 토큰 사이의 공백 자리만 골라서 바꿔. 그래서 문자열·주석·이름은 손대지 않아.
import { indentUnit } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { TextEdit } from "./text-edit.ts";

export const SQL_FORMAT_LIMIT_UTF16 = 120_000;
export const SQL_SCAN_LIMIT_UTF16 = 1024 * 1024;

type Kind = "string" | "comment" | "bracket" | "word" | "symbol";
export type SqlToken = { text: string; from: number; to: number; kind: Kind };
// DB마다 다르게 읽는 표기야. 파일만으로 어느 쪽인지 알 수 없어서 나올 수 있는 해석을 모두 확인해.
// backslash의 "e"는 PostgreSQL처럼 E로 시작하는 문자열에서만 이스케이프로 보는 해석이야.
type Reading = { backslash: boolean | "e"; hash: boolean; bracket: boolean; nested: boolean; sqlplus: boolean };
const WORD = /[\p{L}\p{N}\p{M}_$@]/u;
const OPERATORS = ["<=>", "->>", "#>>", "!~*", "||/", "**", "::", ":=", "=>", "->", "#>", "@>", "<@", "&&", "||", "<=", ">=", "<>", "!=", "!<", "!>", "^=", "~*", "!~", "+=", "-=", "*=", "/=", "%=", "<<", ">>"];
const CLOSERS: Record<string, string> = { "[": "]", "{": "}", "(": ")", "<": ">" };

function scan(text: string, reading: Reading): SqlToken[] {
  const out: SqlToken[] = [];
  const push = (from: number, to: number, kind: Kind) => { out.push({ text: text.slice(from, to), from, to, kind }); return to; };
  const lineEnd = (from: number) => { const end = text.indexOf("\n", from); return end < 0 ? text.length : end; };
  const lineStart = (at: number) => !text.slice(text.lastIndexOf("\n", at - 1) + 1, at).trim();
  const quoted = (from: number, close: string, escapes: boolean) => {
    for (let at = from + 1; at < text.length; at++) {
      if (escapes && text[at] === "\\") { at++; continue; }
      if (text[at] !== close) continue;
      if (text[at + 1] === close) { at++; continue; }
      return at + 1;
    }
    return text.length;
  };
  const comment = (at: number) => {
    // 줄 끝 공백은 정리해도 주석의 뜻이 같아.
    const end = lineEnd(at), body = text.slice(at, end).trimEnd();
    out.push({ text: body, from: at, to: at + body.length, kind: "comment" }); return end;
  };
  let at = 0;
  while (at < text.length) {
    const c = text[at], pair = text.slice(at, at + 2);
    if (/\s/.test(c)) { at++; continue; }
    if (pair === "--" || reading.hash && c === "#" && !/[{>]/.test(pair[1] ?? "")) { at = comment(at); continue; }
    if (reading.sqlplus && /^(?:rem|remark|prompt)(?:\s|$)/i.test(text.slice(at, at + 8)) && lineStart(at)) { at = comment(at); continue; }
    if (pair === "/*") {
      let depth = 1, end = at + 2;
      while (end < text.length && depth) {
        if (text.startsWith("*/", end)) { depth--; end += 2; }
        else if (reading.nested && text.startsWith("/*", end)) { depth++; end += 2; }
        else end++;
      }
      at = push(at, end, "comment"); continue;
    }
    // Oracle의 q'[ ... ]'는 안쪽 따옴표를 그대로 담아.
    const quote = /^n?q'([^\s])/i.exec(text.slice(at, at + 4));
    if (quote) {
      const end = text.indexOf(`${CLOSERS[quote[1]] ?? quote[1]}'`, at + quote[0].length);
      if (end >= 0) { at = push(at, end + 2, "string"); continue; }
    }
    if (c === "'") { at = push(at, quoted(at, "'", reading.backslash === true || reading.backslash === "e" && out.at(-1)?.to === at && /^e$/i.test(out.at(-1)!.text)), "string"); continue; }
    if (c === '"' || c === "`") { at = push(at, quoted(at, c, reading.backslash === true && c === '"'), "string"); continue; }
    if (c === "[" && reading.bracket) {
      const end = text.slice(at, at + 256).search(/[\]\n]/);
      if (end > 0 && text[at + end] === "]") { at = push(at, at + end + 1, "bracket"); continue; }
    }
    if (c === "$") {
      const tag = /^\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$/u.exec(text.slice(at, at + 64))?.[0];
      const end = tag ? text.indexOf(tag, at + tag.length) : -1;
      if (tag && end >= 0) { at = push(at, end + tag.length, "string"); continue; }
    }
    if ((c === "#" || c === "$") && text[at + 1] === "{") { const end = text.slice(at, at + 256).indexOf("}"); if (end >= 0) { at = push(at, at + end + 1, "string"); continue; } }
    const entity = c === "&" ? /^&(?:lt|gt|amp|quot|apos);/i.exec(text.slice(at, at + 8))?.[0] : undefined;
    if (entity) { at = push(at, at + entity.length, "word"); continue; }
    if (WORD.test(String.fromCodePoint(text.codePointAt(at)!))) {
      let end = at;
      while (end < text.length) { const char = String.fromCodePoint(text.codePointAt(end)!); if (!WORD.test(char)) break; end += char.length; }
      at = push(at, end, "word"); continue;
    }
    const operator = OPERATORS.find(value => text.startsWith(value, at));
    at = push(at, at + (operator?.length ?? 1), "symbol");
  }
  return out;
}

function readings(text: string): Reading[] {
  const has = {
    backslash: text.includes("\\"), hash: /#(?![{>])/.test(text), bracket: text.includes("["),
    nested: /\/\*(?:(?!\*\/)[^])*?\/\*/.test(text), sqlplus: /^[ \t]*(?:rem|remark|prompt)(?:\s|$)/im.test(text),
  };
  let out: Reading[] = [{ backslash: false, hash: false, bracket: true, nested: false, sqlplus: false }];
  for (const key of ["backslash", "hash", "bracket", "nested", "sqlplus"] as const) {
    if (has[key]) out = [...out, ...out.map(reading => ({ ...reading, [key]: !reading[key] }))];
  }
  if (has.backslash && /(?:^|[^\p{L}\p{N}_])e'/iu.test(text)) out = [...out, ...out.filter(reading => reading.backslash === true).map(reading => ({ ...reading, backslash: "e" as const }))];
  return out;
}
/** 여러 표기가 겹친 큰 파일은 확인할 해석이 많아서 화면이 멈춰. 시작하기 전에 걸러. */
export const sqlTooHeavy = (text: string): boolean => text.length * readings(text).length > 4 * SQL_SCAN_LIMIT_UTF16;
export const sqlScans = (text: string): SqlToken[][] => readings(text).map(reading => scan(text, reading));

/** psql의 COPY 자료는 탭과 줄바꿈이 값의 구분이야. 시작하면 그 뒤는 SQL로 보지 않아. */
export function copyDataStart(text: string): number {
  const found = /\bcopy\b[^;]*?\bfrom\s+stdin\b/i.exec(text);
  return found ? found.index : text.length;
}
// 줄 단위로 읽히는 명령이야. 그 줄과 양쪽 줄바꿈을 그대로 둬.
const LINE_COMMAND = /^\s*(?:go\b.*|\/\s*|\\.*|@.*|:(?:setvar|r|connect|on|out|error|!!)\b.*|(?:rem|remark|prompt|spool|exec|execute|var|variable|col|column|define|undefine|accept|whenever|conn|connect(?!\s+by)|show|desc|describe|pause|host|ttitle|btitle|source|start(?!\s+with)|run|use|add\s+(?:jar|file|archive))\b[^;]*;?\s*(?:--.*)?)$/i;
const LOOSE_HASH = /#(?![{>])/;

// 글자 사이 자리마다 공백을 바꿔도 되는지 표시해. 한 해석에서라도 토큰 안이면 건드리지 않아.
function blockedPositions(text: string, scans: SqlToken[][]): Uint8Array {
  const blocked = new Uint8Array(text.length + 1);
  for (const tokens of scans) for (const token of tokens) blocked.fill(1, token.from + 1, token.to);
  let ended = true; // 앞 문장이 끝나서 이 줄이 새 문장의 시작인지
  for (let from = 0; from <= text.length;) {
    const next = text.indexOf("\n", from), end = next < 0 ? text.length : next, line = text.slice(from, end);
    if (line.trim()) {
      // UPDATE 안의 set 열 = 값은 정리하고, 문장을 시작하는 set은 설정 명령이라 그대로 둬.
      const setting: boolean = /^\s*set\b/i.test(line) && (ended || !line.includes("="));
      const locked: boolean = LOOSE_HASH.test(line) || LINE_COMMAND.test(line) || setting;
      if (locked) blocked.fill(1, from, end + 1);
      if (!/^\s*(?:--|\/\*.*\*\/\s*$)/.test(line)) ended = locked || /;\s*(?:--.*)?$/.test(line);
    }
    from = end + 1;
  }
  // //를 한 줄 주석으로 읽는 DB가 있어. 문자열 안의 주소는 여기 걸리지 않아.
  scans[0].forEach((token, index) => {
    if (token.text !== "/" || scans[0][index + 1]?.text !== "/" || scans[0][index + 1].from !== token.to) return;
    const end = text.indexOf("\n", token.from); blocked.fill(1, text.lastIndexOf("\n", token.from) + 1, (end < 0 ? text.length : end) + 1);
  });
  return blocked;
}

export type SqlStatement = { from: number; to: number; procedural: boolean };
// 모든 해석이 같은 자리에서 문장을 끝낼 때만 나눠. 어긋나면 그 문장부터는 믿을 수 없어서 멈추고 rest에 남겨.
export function sqlStatements(scans: SqlToken[][], from: number, to: number): { statements: SqlStatement[]; rest: boolean } {
  const ends = scans.map(tokens => tokens.filter(token => token.kind === "symbol" && token.text === ";" && token.from >= from && token.to <= to).map(token => token.from));
  let agreed = 0;
  while (agreed < ends[0].length && ends.every(list => list[agreed] === ends[0][agreed])) agreed++;
  const trusted = ends.every(list => list.length === agreed), stop = trusted ? to : (ends[0][agreed - 1] ?? from - 1) + 1;
  const statements: SqlStatement[] = [];
  let tokens: SqlToken[] = [];
  const close = () => {
    if (tokens.length) statements.push({ from: tokens[0].from, to: tokens.at(-1)!.to, procedural: isProcedural(tokens) });
    tokens = [];
  };
  for (const token of scans[0]) {
    if (token.from < from || token.to > stop) continue;
    if (token.kind === "comment" && !tokens.length) continue; // 문장 앞 주석은 그대로 둬.
    tokens.push(token);
    if (token.kind === "symbol" && token.text === ";") close();
  }
  close();
  return { statements, rest: !trusted };
}
// 본문에 세미콜론이 들어가는 문장이면 나눈 경계를 믿을 수 없어.
function isProcedural(tokens: SqlToken[]): boolean {
  const code = tokens.filter(token => token.kind !== "comment");
  // SQL Server의 GO 뒤는 세미콜론이 없어도 새 문장이야.
  return code.some((token, index) => (index === 0 || /^go$/i.test(code[index - 1].text)) && startsProcedure(code, index)
    || token.kind === "word" && /^begin$/i.test(token.text) && !/^(?:;|tran|transaction|work|isolation|read|deferred|immediate|exclusive)$/i.test(code[index + 1]?.text ?? "x"));
}
function startsProcedure(code: SqlToken[], start: number): boolean {
  const words: string[] = [];
  // 열 이름은 첫 괄호 뒤에 나오니 그 앞의 낱말만 봐.
  for (let at = start; at < code.length && words.length < 14 && code[at].text !== "(" && code[at].text !== ";"; at++) if (code[at].kind === "word") words.push(code[at].text.toLowerCase());
  if (/^(?:declare|delimiter|if|while|loop|for|repeat)$/.test(words[0] ?? "")) return true;
  if (words[0] === "with") return /^(?:function|procedure)$/.test(words[1] ?? "");
  if (!/^(?:create|alter)$/.test(words[0] ?? "")) return false;
  const what = words.find(word => /^(?:table|index|view|procedure|proc|function|trigger|package|event|body)$/.test(word));
  return !!what && !/^(?:table|index|view)$/.test(what);
}

type DialectName = "mariadb" | "mysql" | "plsql" | "postgresql" | "sql" | "transactsql";
// 자주 쓰는 고유 표현으로 먼저 시도할 문법만 정해. 틀려도 다음 문법으로 넘어가고 토큰 대조를 거쳐.
const DIALECT_HINTS: [DialectName, RegExp][] = [
  ["transactsql", /\btop\s*\(?\s*\d|\bnolock\b|\bdbo\.|\b(?:getdate|isnull|len|convert)\s*\(|^\s*go\s*$|\[[\p{L}_][^\]\r\n,]*\]|(?:^|[\s(,=])@\w|#\w+\b/imu],
  ["plsql", /\b(?:nvl2?|decode|to_char|to_date|listagg)\s*\(|\bsysdate\b|\brownum\b|\(\+\)|\bconnect\s+by\b|\bfrom\s+dual\b/i],
  ["mariadb", /`|\b(?:ifnull|date_format|group_concat|str_to_date|date_add|date_sub)\s*\(|\blimit\s+\d+\s*,|\bon\s+duplicate\s+key\b/i],
];
function dialectOrder(text: string): DialectName[] {
  const all: DialectName[] = ["postgresql", "mariadb", "transactsql", "plsql", "mysql", "sql"];
  const first = DIALECT_HINTS.filter(([, hint]) => hint.test(text)).map(([name]) => name);
  return [...first, ...all.filter(name => !first.includes(name))];
}
// 한 문장을 여러 문법으로 정리해 본 후보를 차례로 줘.
export type SqlFormatter = (text: string, tabWidth: number) => Iterable<string>;
export async function loadSqlFormatter(): Promise<SqlFormatter> {
  const { formatDialect, mariadb, mysql, plsql, postgresql, sql, transactsql } = await import("sql-formatter");
  const dialects = { mariadb, mysql, plsql, postgresql, sql, transactsql };
  const paramTypes = { named: [":" as const], custom: [{ regex: String.raw`[#$]\{[^}\r\n]+\}` }] };
  return function* (text, tabWidth) {
    for (const name of dialectOrder(text)) {
      let formatted: string;
      try { formatted = formatDialect(text, { dialect: dialects[name], tabWidth, keywordCase: "preserve", linesBetweenQueries: 1, paramTypes }); }
      catch { continue; } // 이 문법으로 읽지 못한 문장이야. 다음 문법을 시도해.
      yield formatted;
    }
  };
}

const SPACED_WORDS = new Set("all and any as between by case distinct else except exists from group having if in intersect into is join key like limit not on or order over partition select set some then top union using values when where with".split(" "));
const COMPARISONS = new Set(["=", "<>", "!=", "<=", ">=", "<", ">"]);
const SPACED_OPERATORS = new Set([...COMPARISONS, "+", "-", "*", "/", "||"]);
const isOperand = (token: SqlToken | undefined) => !!token && (token.kind === "word" || token.kind === "string" || token.kind === "bracket" || token.text === ")");
// 붙어 있던 두 토큰을 벌려도 되는 자리인지 봐. 모르는 기호(%s, &이름, ::, .)는 원문처럼 붙여 둬.
function maySeparate(tokens: SqlToken[], index: number): boolean {
  const before = tokens[index - 1], after = tokens[index];
  // 뒤에 글자가 바로 붙은 -와 /는 my-db나 /tmp/a-b 같은 이름과 경로일 수 있어.
  if (/^[-/]$/.test(before.text)) return false;
  if (/^[-/]$/.test(after.text) && tokens[index + 1]?.from === after.to) return COMPARISONS.has(before.text);
  if (before.kind === "comment" || after.kind === "comment") return true;
  if (after.text === "(") return before.kind === "word" ? SPACED_WORDS.has(before.text.toLowerCase()) : before.kind === "symbol" && SPACED_OPERATORS.has(before.text) && isOperand(tokens[index - 2]) || before.text === ",";
  if ([",", "("].includes(before.text) || [")", ",", ";"].includes(after.text)) return true;
  if (before.text === ")") return after.kind === "word" ? SPACED_WORDS.has(after.text.toLowerCase()) : SPACED_OPERATORS.has(after.text); // %(이름)s는 붙여 둬.
  if (SPACED_OPERATORS.has(after.text)) return isOperand(before) || COMPARISONS.has(before.text) && ["+", "-"].includes(after.text);
  if (!SPACED_OPERATORS.has(before.text) || !isOperand(tokens[index - 2])) return false;
  // 비교 뒤의 ?와 :이름은 값을 넣을 자리야.
  const next = tokens[index + 1], joined = next?.from === after.to;
  return after.kind !== "symbol" || COMPARISONS.has(before.text) && (after.text === "?" && (!joined || [")", ",", ";"].includes(next.text)) || after.text === ":" && joined && next.kind === "word");
}
const sameToken = (a: SqlToken, b: SqlToken) => a.kind === b.kind && (a.kind === "bracket" ? a.text.replace(/\s/g, "") === b.text.replace(/\s/g, "") : a.text === b.text);

type Change = { from: number; to: number; insert: string };
function gapChanges(text: string, source: SqlToken[], formatted: string, target: SqlToken[], blocked: Uint8Array): Change[] {
  const out: Change[] = [];
  for (let i = 1; i < source.length; i++) {
    const before = source[i - 1], after = source[i], from = before.to, to = after.from;
    const old = text.slice(from, to), next = formatted.slice(target[i - 1].to, target[i].from);
    if (old === next || /\S/.test(old) || /\S/.test(next)) continue;
    if (blocked.subarray(from, to + 1).includes(1)) continue;
    // 한 줄 주석 뒤에는 줄바꿈이 남아야 해.
    if (before.kind === "comment" && !before.text.startsWith("/*") && !next.includes("\n")) continue;
    // 나란한 문자열은 줄바꿈이 있어야 이어지는 DB가 있어.
    if (before.kind === "string" && after.kind === "string" && old.includes("\n") !== next.includes("\n")) continue;
    if (!next && !(before.text === "(" || [")", ",", ";"].includes(after.text))) continue;
    if (!old && !maySeparate(source, i)) continue;
    out.push({ from, to, insert: next });
  }
  return out;
}

// 원래 줄에 남은 글, 문장 자체, 정리한 뒤의 첫 줄 중 하나라도 도구 명령처럼 보이면 true야.
function standsAsCommand(text: string, { from, to }: SqlStatement, changes: Change[]): boolean {
  let first = "", at = from;
  for (const change of changes) { first += text.slice(at, change.from) + change.insert; at = change.to; if (first.includes("\n")) break; }
  first += text.slice(at, to);
  const end = text.indexOf("\n", from);
  return [text.slice(from, end < 0 ? text.length : end), text.slice(from, to), first.split("\n", 1)[0]].some(line => LINE_COMMAND.test(line));
}

export type SqlFormatResult = { changes: Change[]; formatted: number; kept: number; unchanged: number };
export function formatSqlText(text: string, tabWidth: number, format: SqlFormatter, range = { from: 0, to: text.length }): SqlFormatResult {
  const result: SqlFormatResult = { changes: [], formatted: 0, kept: 0, unchanged: 0 };
  const options = readings(text), scans = options.map(reading => scan(text, reading)), blocked = blockedPositions(text, scans);
  const copy = copyDataStart(text), limit = Math.min(range.to, copy);
  const { statements, rest } = sqlStatements(scans, range.from, limit);
  const cursors = scans.map(() => 0);
  let procedural = false, previous: SqlStatement | null = null;
  for (const statement of statements) {
    const before = previous; previous = null;
    // 프로시저 본문은 문장 경계를 믿을 수 없어. 그 뒤는 모두 그대로 둬.
    procedural ||= statement.procedural;
    const source = text.slice(statement.from, statement.to);
    // MyBatis 같은 XML이 섞인 글은 SQL로만 읽을 수 없어.
    if (procedural || /<\/[a-z]|\/>|<!\[CDATA\[|&(?:lt|gt|amp|quot|apos);/i.test(source)) { result.kept++; continue; }
    // 문장은 앞에서부터 나오니 해석마다 읽던 자리부터 이어서 찾아.
    const pieces = scans.map((tokens, index) => {
      while (cursors[index] < tokens.length && tokens[cursors[index]].from < statement.from) cursors[index]++;
      const first = cursors[index];
      while (cursors[index] < tokens.length && tokens[cursors[index]].to <= statement.to) cursors[index]++;
      return tokens.slice(first, cursors[index]);
    });
    let changes: Change[] | null = null;
    for (const formatted of format(source, tabWidth)) {
      const match = options.findIndex((reading, index) => {
        const target = scan(formatted, reading);
        if (target.length !== pieces[index].length || !target.every((token, at) => sameToken(token, pieces[index][at]))) return false;
        changes = gapChanges(text, pieces[index], formatted, target, blocked); return true;
      });
      if (match >= 0) break;
    }
    if (!changes) { result.kept++; continue; }
    previous = statement;
    // 한 줄에 이어 쓴 문장은 줄을 나눠. 혼자 한 줄이 되면 도구 명령으로 읽히는 문장(/, go, @파일)은 앞 문장 옆에 그대로 둬.
    const gap = before && text.slice(before.to, statement.from), apart = before && /^[ \t]*$/.test(gap!) && !blocked.subarray(before.to, statement.from + 1).includes(1);
    if (apart && !standsAsCommand(text, statement, changes)) (changes as Change[]).unshift({ from: before.to, to: statement.from, insert: "\n" });
    if (!(changes as Change[]).length) result.unchanged++;
    else { result.formatted++; result.changes.push(...changes as Change[]); }
  }
  if (rest || copy < range.to) result.kept++;
  // 마지막 확인: 바꾼 글을 다시 읽어도 모든 해석에서 토큰이 그대로여야 해.
  let after = "", at = 0;
  for (const change of result.changes) { after += text.slice(at, change.from) + change.insert; at = change.to; }
  after += text.slice(at);
  const intact = options.every((reading, index) => { const tokens = scan(after, reading); return tokens.length === scans[index].length && tokens.every((token, i) => token.kind === scans[index][i].kind && token.text === scans[index][i].text); });
  return intact ? result : { changes: [], formatted: 0, kept: result.formatted + result.kept, unchanged: result.unchanged };
}

/** 선택한 부분만, 선택이 없으면 문서 전체를 정리해. */
export function formatSqlEdit(state: EditorState, format: SqlFormatter): TextEdit {
  const { doc, selection: { main } } = state, whole = main.empty, from = whole ? 0 : main.from, to = whole ? doc.length : main.to;
  if (to - from > SQL_FORMAT_LIMIT_UTF16) return { notice: whole ? "SQL이 길어서 한 번에 정리하지 못해요. 정리할 문장만 선택해 주세요" : "선택한 SQL이 너무 길어요. 나눠서 선택해 주세요" };
  if (doc.length > SQL_SCAN_LIMIT_UTF16 || sqlTooHeavy(doc.toString())) return { notice: "SQL 파일이 너무 커서 정리하지 않았어요" };
  const text = doc.toString(), cuts = (at: number, token: SqlToken) => token.from < at && at < token.to;
  // 문자열이나 주석 중간부터 선택하면 안쪽 공백을 문장 공백으로 잘못 볼 수 있어.
  if (!whole && sqlScans(text).some(tokens => tokens.some(token => cuts(from, token) || cuts(to, token)))) return { notice: "낱말이나 문자열 중간에서 선택이 끊겼어요. 문장 전체를 선택해 주세요" };
  const result = formatSqlText(text, state.facet(indentUnit).length, format, { from, to });
  const kept = result.kept ? "안전하게 정리할 수 없는 부분은 그대로 뒀어요" : "";
  if (!result.changes.length) return { notice: kept || (result.unchanged ? "이미 정리된 SQL이에요" : "정리할 SQL이 없어요") };
  return { changes: result.changes, notice: [`SQL ${result.formatted.toLocaleString()}문장을 정리했어요`, kept || "⌘Z로 되돌릴 수 있어요"].join(" · ") };
}
