// 원문을 읽기만 하고 문법이 어긋난 자리와 이유를 돌려줘. 고치거나 바깥에서 규칙을 가져오지 않아.
import { parse as parseToml, TomlError } from "smol-toml";
import { parseAllDocuments } from "yaml";
import { documentFormatOf } from "./document-target-contract.ts";
import type { DocumentFormat } from "./document-target-contract.ts";
import { JSON_BROKEN, nodeKey, parseJson, parseJsonLines } from "./json-source.ts";
import { cellNear, detectSeparator, parseTable } from "./table-data.ts";
import { checkXml } from "./xml-check.ts";

/** 설정 파일 가운데 규칙이 다른 두 가지를 더 나눠. keys는 같은 이름을 두 번 쓰면 안 되는 .ini와 .properties야. */
export type AidFormat = DocumentFormat | "env" | "keys";
export const aidFormatOf = (name: string): AidFormat => {
  const format = documentFormatOf(name);
  return format !== "config" ? format : /^\.env(?:\.|$)|\.env$/i.test(name) ? "env" : /\.(?:ini|properties)$/i.test(name) ? "keys" : format;
};
export type Problem = { from: number; to: number; message: string; level: "error" | "warning" };
/** more는 상한까지만 찾아서 더 있을 수 있다는 뜻이야. */
export type ProblemReport = { problems: Problem[]; more: boolean };
export const PROBLEM_LIMIT = 100, PROBLEM_TEXT_LIMIT = 2 * 1024 * 1024;
const CHECKED: readonly AidFormat[] = ["json", "jsonl", "yaml", "xml", "toml", "keys", "env", "csv", "tsv"];
export const canCheck = (format: AidFormat) => CHECKED.includes(format);

const YAML_REASONS: Record<string, string> = {
  DUPLICATE_KEY: "같은 이름의 키가 앞에 또 있어요", TAB_AS_INDENT: "들여쓰기에는 탭을 쓸 수 없어요. 공백을 써야 해요",
  BAD_INDENT: "들여쓰기나 닫는 괄호가 맞지 않아요", MISSING_CHAR: "닫는 따옴표나 구분 글자가 빠졌어요", BLOCK_AS_IMPLICIT_KEY: "한 줄에 키를 겹쳐 쓸 수 없어요. 줄을 나누거나 값을 따옴표로 감싸 주세요",
  UNEXPECTED_TOKEN: "여기에 올 수 없는 글자예요", BAD_DQ_ESCAPE: "쓸 수 없는 \\ 표기예요", BAD_SCALAR_START: "값이 이 글자로 시작하면 따옴표로 감싸야 해요",
  BLOCK_IN_FLOW: "대괄호나 중괄호 안에는 여러 줄 묶음을 넣을 수 없어요", MULTILINE_IMPLICIT_KEY: "키 뒤의 콜론(:)이 같은 줄에 없어요", KEY_OVER_1024_CHARS: "키가 너무 길어요",
  MULTIPLE_ANCHORS: "앵커는 하나만 붙일 수 있어요", MULTIPLE_TAGS: "태그는 하나만 붙일 수 있어요", BAD_ALIAS: "별칭 표기가 올바르지 않아요", BAD_DIRECTIVE: "% 지시문이 올바르지 않아요", BAD_COLLECTION_TYPE: "태그와 값의 종류가 맞지 않아요",
};
const TOML_REASONS: [RegExp, string][] = [
  [/redefine/, "같은 이름을 두 번 정했어요"], [/followed by an end-of-line/, "값 뒤에 다른 글자가 있어요. 한 줄에 하나만 적어 주세요"], [/unfinished string/, "문자열이 닫히지 않았어요"],
  [/unfinished (?:array|table)|expected comma|end of table/, "닫는 괄호나 쉼표가 빠졌어요"], [/key/, "키 표기가 올바르지 않아요"], [/escape/, "쓸 수 없는 \\ 표기예요"],
  [/date/, "날짜 표기가 올바르지 않아요"], [/numeric|leading zero|underscore/, "숫자 표기가 올바르지 않아요"], [/control characters.*strings/, "문자열 안에 줄바꿈이나 제어 문자가 있어요"], [/control characters/, "쓸 수 없는 제어 문자가 있어요"], [/nested/, "너무 깊게 겹쳐 있어요"], [/invalid value/, "값 표기가 올바르지 않아요. 글자는 따옴표로 감싸야 해요"],
];

function lineStarts(text: string): (line: number) => number {
  const starts = [0];
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) starts.push(at + 1);
  return line => starts[Math.min(line, starts.length) - 1];
}
/** 따옴표로 연 값이 이 글자들 안에서 닫히는지 봐. 큰따옴표 안의 \" 는 닫는 따옴표가 아니야. */
export const closesQuote = (text: string, quote: string) => (quote === "\"" ? text.replace(/\\./g, "") : text).includes(quote);
/** 같은 이름의 키를 찾아. 줄 이어쓰기와 여러 줄 값은 키로 보지 않아. 값은 안내에 넣지 않아. */
function duplicateKeys(text: string, env: boolean, add: (from: number, to: number, message: string) => boolean): void {
  let seen = new Set<string>(), at = 0, continued = false, quote = "";
  for (const line of text.split("\n")) {
    const start = at; at += line.length + 1;
    if (quote) { if (closesQuote(line, quote)) quote = ""; continue; }
    const wasContinued = continued;
    continued = !env && /(?:^|[^\\])(?:\\\\)*\\$/.test(line);
    if (wasContinued || /^\s*(?:[#;!]|$)/.test(line)) { if (!wasContinued) continued = false; continue; }
    if (!env && /^\s*\[.*\]\s*$/.test(line)) { seen = new Set(); continue; }
    const found = (env ? /^(\s*(?:export\s+)?)([\w.-]+)\s*=\s*(["'`]?)/ : /^(\s*)([^\s=:](?:[^=:]*[^\s=:])?)\s*[=:]/).exec(line);
    if (!found) continue;
    if (found[3] && !closesQuote(line.slice(found[0].length), found[3])) quote = found[3];
    const from = start + found[1].length;
    if (seen.has(found[2]) && !add(from, from + found[2].length, `${found[2]} 이름이 앞에 또 있어요`)) return;
    seen.add(found[2]);
  }
}

export function checkProblems(format: AidFormat, text: string): ProblemReport {
  const problems: Problem[] = [];
  let more = false;
  const add = (from: number, to: number, message: string, level: Problem["level"] = "error"): boolean => {
    if (problems.length >= PROBLEM_LIMIT) { more = true; return false; }
    // 문서 끝이나 줄바꿈 자리에서 난 오류는 바로 앞 글자에 표시해.
    let start = Math.max(0, Math.min(from, text.length)), end = Math.max(start, Math.min(to, text.length));
    const line = text.indexOf("\n", start); if (line >= 0 && line < end) end = line;
    if (start === end) { if (start < text.length && text[start] !== "\n") end = start + 1; else { while (start > 0 && /\s/.test(text[start - 1])) start--; end = start; start = Math.max(0, start - 1); } }
    problems.push({ from: start, to: end, message, level });
    return true;
  };
  if (!text.trim()) return { problems, more };
  if (format === "json") {
    const doc = parseJson(text);
    if (doc.error?.limited) more = true; else if (doc.error) add(doc.error.at, doc.error.at + 1, doc.error.reason);
    for (let node = 0; node < doc.count; node++) if (doc.duplicate[node] && !add(doc.keyFrom[node], doc.keyTo[node], `${nodeKey(doc, node)!.slice(0, 60)} 키가 이 묶음에 두 번 이상 있어요`, "warning")) break;
  } else if (format === "jsonl") {
    const doc = parseJsonLines(text);
    if (doc.error?.limited) more = true;
    if (doc.brokenLines) for (let node = 1; node < doc.count; node++) if (doc.kind[node] === JSON_BROKEN) {
      const { error } = parseJson(text.slice(doc.from[node], doc.to[node]));
      if (error && !error.limited && !add(doc.from[node] + error.at, doc.from[node] + error.at + 1, error.reason)) break;
    }
  } else if (format === "yaml") {
    let last = -1;
    outer: for (const { errors } of parseAllDocuments(text, { prettyErrors: false, logLevel: "silent" })) for (const { code, pos } of errors) {
      // 한 번 어긋나면 같은 줄에서 오류가 줄줄이 나와. 줄마다 첫 이유만 남겨.
      const line = text.lastIndexOf("\n", Math.max(0, pos[0] - 1));
      if (line === last && code === "UNEXPECTED_TOKEN") continue;
      last = line;
      // 빈칸에서 난 오류는 그 줄의 첫 글자로, 중복 키는 이름 전체로 옮겨서 눈에 보이게 해.
      const from = pos[0] + /^[ \t]*(?=\S)|^/.exec(text.slice(pos[0], pos[0] + 400))![0].length, to = code === "DUPLICATE_KEY" ? from + /^(?:"[^"\n]*"|'[^'\n]*'|[^\s:]+)?/.exec(text.slice(from, from + 400))![0].length : Math.max(pos[1], from + 1);
      if (!add(from, to, YAML_REASONS[code] ?? "YAML 문법에 맞지 않아요", code === "DUPLICATE_KEY" ? "warning" : "error")) break outer;
    }
  } else if (format === "toml") {
    try { parseToml(text, { integersAsBigInt: "asNeeded" }); } catch (error) {
      if (!(error instanceof TomlError)) throw error;
      const from = lineStarts(text)(error.line) + error.column - 1;
      add(from, from + 1, TOML_REASONS.find(([pattern]) => pattern.test(error.message.split("\n", 1)[0].replace("Invalid TOML document: ", "")))?.[1] ?? "TOML 문법에 맞지 않아요");
    }
  } else if (format === "xml") {
    const found = checkXml(text, PROBLEM_LIMIT + 1);
    for (const { from, to, message } of found.sort((a, b) => a.from - b.from)) if (!add(from, to, message)) break;
  } else if (format === "keys" || format === "env") duplicateKeys(text, format === "env", (from, to, message) => add(from, to, message, "warning"));
  else if (format === "csv" || format === "tsv") {
    const doc = parseTable(text, format === "tsv" ? "\t" : detectSeparator(text)), width = doc.rows ? doc.rowStart[1] : 0;
    more = doc.limited;
    if (doc.unclosed >= 0) { const { row } = cellNear(doc, doc.unclosed); add(doc.unclosed, doc.unclosed + 1, `${row + 1}행의 따옴표가 닫히지 않았어요`); }
    if (doc.uneven.count) for (let row = doc.uneven.first; row < doc.rows; row++) {
      const first = doc.rowStart[row], size = doc.rowStart[row + 1] - first;
      if (size === width || size === 1 && doc.from[first] === doc.to[first]) continue;
      if (!add(doc.from[first], doc.to[first + size - 1], `칸이 ${size}개예요. 첫 행은 ${width}개예요`, "warning")) break;
    }
  }
  return { problems: problems.sort((a, b) => a.from - b.from), more };
}
