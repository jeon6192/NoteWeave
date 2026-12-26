// 붙여넣은 HTML을 Markdown 원문으로 바꿔. 글자가 빠지거나 읽기 화면에서 다르게 읽히지 않는지 같은 parser로 확인해.
import MarkdownIt from "markdown-it";
import { escapeHtmlText, tableToSource } from "./table-source.ts";
import type { TableRow } from "./table-source.ts";

const SAFE_HREF = /^(?:https?:|mailto:)/i;
const WS = /[ \t\n\r\f]+/g;
const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "TEMPLATE", "HEAD", "META", "TITLE", "NOSCRIPT", "IFRAME", "OBJECT", "EMBED", "LINK", "SVG", "MATH"]);
const BLOCK_TAGS = new Set(["P", "DIV", "SECTION", "ARTICLE", "HEADER", "FOOTER", "MAIN", "ASIDE", "NAV", "FIGURE", "FIGCAPTION", "BODY", "CENTER", "ADDRESS", "FORM", "FIELDSET", "LEGEND",
  "DL", "DT", "DD", "DETAILS", "SUMMARY", "CAPTION", "LI", "UL", "OL", "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE", "PRE", "HR", "TABLE", "THEAD", "TBODY", "TFOOT", "TR"]);
const SKIP_SELECTOR = [...SKIP_TAGS].join(",").toLowerCase();
const BLOCK_SELECTOR = [...BLOCK_TAGS].join(",").toLowerCase();
// 구조 판별: 표/목록/제목/인용/구분선 또는 코드 밖 링크가 있어야 구조 HTML이야. pre/code뿐인 HTML은
// 코드 편집기 색칠 wrapper로 보고 plain을 우선해. VS Code처럼 div/span만 있는 wrapper는 inline이야.
export type PasteHtmlKind = "structure" | "code-wrapper" | "inline";
const STRUCTURE_TAGS = new Set(["TABLE", "UL", "OL", "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE", "HR"]);
const CLASSIFY_SELECTOR = "table,ul,ol,h1,h2,h3,h4,h5,h6,blockquote,hr,pre,code";

export function classifyPastedHtml(tags: ReadonlySet<string>, hasLinkOutsideCode: boolean): PasteHtmlKind {
  for (const t of tags) if (STRUCTURE_TAGS.has(t)) return "structure";
  if (hasLinkOutsideCode) return "structure";
  if (tags.has("PRE") || tags.has("CODE")) return "code-wrapper";
  return "inline";
}

const tagOf = (node: Node) => (node as Element).tagName.toUpperCase();
const isElement = (node: Node): node is Element => node.nodeType === 1;
const holdsBlock = (el: Element) => el.querySelector(BLOCK_SELECTOR) !== null;

function backtickFence(text: string, min: number): string {
  let longest = 0;
  for (const m of text.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  return "`".repeat(Math.max(min, longest + 1));
}

// ---------------------------------------------------------------------------
// 문장: 같은 서식이 이어진 글자 묶음으로 펴서 다뤄.
// image는 이미지의 상대 경로고 그때 text는 설명이야. strike와 image는 메모를 가져올 때만 생겨.
type Run = { text: string; code: boolean; br: boolean; strong: boolean; em: boolean; strike: boolean; href: string; image: string };
type Marks = Pick<Run, "strong" | "em" | "strike" | "href">;
const PLAIN: Marks = { strong: false, em: false, strike: false, href: "" };
const sameMarks = (a: Marks, b: Marks) => a.strong === b.strong && a.em === b.em && a.strike === b.strike && a.href === b.href;
const sharedMarks = (a: Run | undefined, b: Run | undefined): Marks => a && b ? { strong: a.strong && b.strong, em: a.em && b.em, strike: a.strike && b.strike, href: a.href === b.href ? a.href : "" } : PLAIN;

/** 줄 끝과 이어지는 공백을 정리하고, 서식 가장자리의 공백은 서식 밖으로 빼. `**글자 **`는 굵게로 읽히지 않아. */
function tidyRuns(source: Run[]): Run[] {
  const split: Run[] = [];
  const last = () => split[split.length - 1];
  for (const run of source) {
    if (run.br) { while (last()?.text === " " && !last().code) split.pop(); split.push(run); continue; }
    if (run.image) { split.push(run); continue; }
    if (run.code) {
      // 바로 붙은 코드 둘은 백틱이 이어져서 따로 적을 수 없어.
      if (last()?.code && sameMarks(last(), run)) split[split.length - 1] = { ...last(), text: last().text + run.text }; else if (run.text) split.push(run);
      continue;
    }
    const text = run.text.replace(WS, " "), body = text.replace(/^ | $/g, "");
    const space = () => { if (split.length && !last().br && !(last().text === " " && !last().code)) split.push({ ...run, text: " " }); };
    if (text.startsWith(" ")) space();
    if (body) {
      // 줄바꿈 없는 공백도 서식 가장자리에 있으면 서식이 풀려.
      const [, head, middle, tail] = run.strong || run.em || run.strike ? /^(\s*)([^]*?)(\s*)$/.exec(body)! : ["", "", body, ""], bare = { ...run, strong: false, em: false, strike: false };
      if (head) split.push({ ...bare, text: head });
      if (middle) split.push({ ...run, text: middle });
      if (tail) split.push({ ...bare, text: tail });
      if (text.endsWith(" ")) space();
    }
  }
  const blank = (run: Run | undefined) => !!run && !run.code && !run.image && (run.br || !run.text.trim());
  while (blank(split[0])) split.shift();
  while (blank(last())) split.pop();
  const out: Run[] = [];
  let breaks = 0;
  split.forEach((run, index) => {
    breaks = run.br ? breaks + 1 : 0;
    if (breaks > 2) return;
    const next = run.br || run.text === " " && !run.code && !run.image ? { ...run, ...sharedMarks(split[index - 1], split[index + 1]) } : run;
    const previous = out[out.length - 1];
    if (previous && !previous.br && !next.br && !previous.code && !next.code && !previous.image && !next.image && sameMarks(previous, next)) out[out.length - 1] = { ...previous, text: previous.text + next.text };
    else out.push(next);
  });
  return out;
}

// 읽기 화면에서 뜻이 바뀔 수 있는 글자를 종류별로 찾아. 정말 필요한 종류만 sentence가 골라.
type Spot = { start: boolean; end: boolean; href: boolean };
const ESCAPES: Record<string, (text: string, spot: Spot) => number[]> = {
  code: text => positions(text, /`/g),
  star: text => positions(text, /\*/g),
  // snake_case처럼 낱말 안에 있는 밑줄은 서식이 아니야.
  under: text => positions(text, /_/g).filter(at => !(/[\p{L}\p{N}]/u.test(text[at - 1] ?? "") && /[\p{L}\p{N}]/u.test(text[at + 1] ?? ""))),
  bracket: (text, spot) => positions(text, spot.href ? /[[\]]/g : /\[/g),
  image: text => positions(text, /!(?=\[|$)/g),
  html: text => positions(text, /<(?=[A-Za-z/!?])/g),
  entity: text => positions(text, /&(?=#?\w+;)/g),
  strike: text => positions(text, /~/g).filter(at => text[at - 1] === "~" || text[at + 1] === "~"),
  line: (text, spot) => {
    if (!spot.start) return [];
    const number = /^(\d{1,9})[.)](?=\s|$)/.exec(text);
    return number ? [number[1].length] : /^(?:[#>|:=~]|[-+*](?=\s|$|[-*:|]))/.test(text) ? [0] : [];
  },
  closing: (text, spot) => { const found = spot.end ? /(?:^|\s)(#+)$/.exec(text) : null; return found ? [text.length - 1] : []; },
  // 앞에서부터 빼 보니까 맨 뒤에 둬. 먼저 빼면 다른 종류가 넣은 역슬래시와 우연히 맞아서 별표까지 덮여.
  backslash: text => positions(text, /\\(?=[!-/:-@[-`{-~]|$)/g),
};
const positions = (text: string, pattern: RegExp) => Array.from(text.matchAll(pattern), match => match.index);
const ALL_ESCAPES = Object.keys(ESCAPES);
// ESCAPES가 찾는 글자가 하나도 없는 글은 종류마다 훑지 않아.
const SPECIAL = /[\\`*_[\]<>&~!#|:=+\-.)]/;
function escapeText(text: string, on: ReadonlySet<string>, spot: Spot): string {
  if (!on.size || !SPECIAL.test(text)) return text;
  const marks = new Set<number>();
  for (const name of on) for (const at of ESCAPES[name](text, spot)) marks.add(at);
  if (!marks.size) return text;
  const parts: string[] = [];
  let from = 0;
  for (const at of [...marks].sort((a, b) => a - b)) { parts.push(text.slice(from, at), "\\"); from = at; }
  return parts.join("") + text.slice(from);
}
const spotOf = (runs: Run[], index: number): Spot => ({ start: index === 0 || runs[index - 1].br, end: index === runs.length - 1, href: !!runs[index].href });

// note는 메모를 가져올 때의 문단이야. 줄바꿈을 줄 끝 공백 두 칸으로 적어서 원문도 메모처럼 보이게 해.
type Place = "paragraph" | "note" | "heading" | "cell";
function writeRuns(runs: Run[], on: ReadonlySet<string>, place: Place): string {
  const breaks = place === "cell" ? "<br>" : place === "note" ? "  \n" : "\\\n";
  const leaf = (index: number): string => {
    const run = runs[index];
    if (run.br) return breaks;
    if (run.image) return `![${run.text.replace(/[\\`*_[\]<>&!~]/g, "\\$&")}](${run.image})`;
    if (run.code) {
      const fence = backtickFence(run.text, 1), pad = /^`|`$|^ .* $/.test(run.text) ? " " : "";
      return fence + pad + run.text + pad + fence;
    }
    return escapeText(run.text, on, spotOf(runs, index));
  };
  // 링크가 가장 바깥, 그 안에 굵게와 기울임이야.
  const group = (from: number, to: number, keys: ("href" | "strong" | "em" | "strike")[]): string => {
    const [key, ...rest] = keys;
    let out = "";
    for (let i = from; i < to;) {
      if (!key) { out += leaf(i++); continue; }
      let end = i + 1;
      while (end < to && runs[end][key] === runs[i][key]) end++;
      const inner = group(i, end, rest);
      out += !runs[i][key] ? inner : key === "href" ? `[${inner}](<${runs[i].href}>)` : key === "strong" ? `**${inner}**` : key === "strike" ? `~~${inner}~~` : `*${inner}*`;
      i = end;
    }
    return out;
  };
  const text = group(0, runs.length, ["href", "strong", "em", "strike"]);
  return place === "cell" ? text.replace(/\|/g, "\\|") : text;
}

// 주소 검사는 읽기 화면이 맡아. 여기서는 글자와 서식이 그대로 읽히는지만 봐.
const checker = new MarkdownIt({ html: true });
checker.validateLink = () => true;
const signature = (runs: Run[]) => {
  const out: string[] = [];
  let last = "";
  runs.forEach((run, index) => {
    // 문장 맨 앞뒤의 특수 공백은 읽기 화면이 스스로 지워.
    const text = index && index < runs.length - 1 ? run.text : index ? run.text.trimEnd() : runs.length > 1 ? run.text.trimStart() : run.text.trim();
    if (run.image) { out.push(`image:${checker.normalizeLink(run.image)}`); last = ""; return; }
    const key = `${run.br ? "br" : run.code ? "code" : "text"}${run.strong ? "b" : ""}${run.em ? "i" : ""}${run.strike ? "s" : ""}${run.href ? "a" : ""}`;
    if (key === last && !run.br && !run.code) out[out.length - 1] += text; else out.push(`${key}:${text}`);
    last = key;
  });
  return out.join("\u0001");
};
function readsAs(source: string, place: Place, expected: string): boolean {
  const tokens = checker.parse(place === "cell" ? `| ${source} |\n| --- |` : place === "heading" ? `## ${source}` : source, {});
  const paragraph = ["paragraph_open", "inline", "paragraph_close"], opens = { paragraph, note: paragraph, heading: ["heading_open", "inline", "heading_close"], cell: ["table_open", "thead_open", "tr_open", "th_open", "inline", "th_close", "tr_close", "thead_close", "table_close"] }[place];
  if (tokens.length !== opens.length || tokens.some((token, i) => token.type !== opens[i])) return false;
  const runs: Run[] = [], depth = { strong: 0, em: 0, s: 0, link: 0 }, marked = () => ({ strong: depth.strong > 0, em: depth.em > 0, strike: depth.s > 0, href: depth.link ? "a" : "" });
  for (const token of tokens.find(token => token.type === "inline")!.children ?? []) {
    const mark = /^(strong|em|s|link)_(open|close)$/.exec(token.type);
    if (mark) { depth[mark[1] as keyof typeof depth] += mark[2] === "open" ? 1 : -1; continue; }
    if (token.type === "image") { runs.push({ text: "", br: false, code: false, image: String(token.attrGet("src")), ...marked() }); continue; }
    const br = token.type === "hardbreak" || place === "cell" && token.type === "html_inline" && token.content === "<br>";
    if (!br && token.type !== "text" && token.type !== "code_inline") return false;
    if (!br && !token.content) continue;
    runs.push({ text: br ? "" : token.content, br, code: token.type === "code_inline", image: "", ...marked() });
  }
  return signature(runs) === expected;
}

/** `**주의:**은`처럼 문장 부호 뒤에 글자가 붙으면 굵게가 닫히지 않아. 가장자리의 부호만 서식 밖으로 빼. */
function shiftPunctuation(runs: Run[]): Run[] {
  const out: Run[] = [], edge = (text: string | undefined) => !!text && /[\p{L}\p{N}]/u.test(text);
  runs.forEach((run, index) => {
    if (run.br || run.image || !run.strong && !run.em && !run.strike) { out.push(run); return; }
    const before = runs[index - 1], after = runs[index + 1], bare = { strong: false, em: false, strike: false };
    const opens = before && !before.br && !sameMarks(before, run) && edge(before.text.at(-1)), closes = after && !after.br && !sameMarks(after, run) && edge(after.text[0]);
    if (run.code) { out.push(opens || closes ? { ...run, ...bare } : run); return; }
    const shift = opens || closes, head = shift ? /^[\p{P}\p{S}]+/u.exec(run.text)?.[0] ?? "" : "", rest = run.text.slice(head.length), tail = shift ? /[\p{P}\p{S}]+$/u.exec(rest)?.[0] ?? "" : "";
    if (head) out.push({ ...run, ...bare, text: head });
    if (rest.length > tail.length) out.push({ ...run, text: rest.slice(0, rest.length - tail.length) });
    if (tail) out.push({ ...run, ...bare, text: tail });
  });
  return tidyRuns(out);
}

const TRIM_LIMIT_UTF16 = 50_000;
const sentence = (source: Run[], place: Place): string => compose(source, place).text;
/** 글과, 그 글이 실제로 읽히는 서식을 함께 줘. */
function compose(source: Run[], place: Place): { text: string; runs: Run[] } {
  const runs = tidyRuns(source);
  if (!runs.length) return { text: "", runs };
  const none = new Set<string>(), text = writeRuns(runs, none, place);
  if (runs.every(run => !run.code && !run.br && !run.image && sameMarks(run, PLAIN)) && !/[\\`*_[<&~!]/.test(text) && (place === "cell" || !/^[#>|:=+\-\d]|#$/.test(text))) return { text, runs };
  const bare = () => tidyRuns(runs.map(run => ({ ...run, strong: false, em: false, strike: false })));
  for (const make of [() => runs, () => shiftPunctuation(runs), bare]) {
    const attempt = make(), expected = signature(attempt), plain = writeRuns(attempt, none, place);
    const special = attempt.map((run, index) => [run, index] as const).filter(([run]) => !run.code && !run.br && !run.image && SPECIAL.test(run.text));
    // 아주 긴 문단은 한 번 읽는 데도 오래 걸려서, 필요 없는 역슬래시가 조금 남더라도 줄여 보지 않아.
    const long = plain.length > TRIM_LIMIT_UTF16 && special.length > 0;
    if (!long && readsAs(plain, place, expected)) return { text: plain, runs: attempt };
    // 이 글에 없는 종류까지 하나씩 빼 보면 긴 문장을 열 번 넘게 다시 읽어.
    const all = new Set(ALL_ESCAPES.filter(name => special.some(([run, index]) => ESCAPES[name](run.text, spotOf(attempt, index)).length)));
    if (!readsAs(writeRuns(attempt, all, place), place, expected)) continue;
    // 원문이 역슬래시로 덮이지 않게, 없어도 똑같이 읽히는 종류는 빼.
    const on = new Set(all);
    let kept = writeRuns(attempt, on, place);
    if (long) return { text: kept, runs: attempt };
    for (const name of all) {
      on.delete(name);
      const next = writeRuns(attempt, on, place);
      if (next === kept || readsAs(next, place, expected)) kept = next; else on.add(name);
    }
    return { text: kept, runs: attempt };
  }
  const last = bare();
  return { text: writeRuns(last, new Set(ALL_ESCAPES), place), runs: last };
}
/** 메모의 이어진 줄이야. 줄마다 따로 적어 보고 이어 붙여서, 한 줄의 까다로운 서식 때문에 문단 전체의 서식이 빠지지 않게 해. */
function noteLines(runs: Run[]): string {
  const lines: Run[][] = [[]];
  for (const run of runs) if (run.br) lines.push([]); else lines.at(-1)!.push(run);
  if (lines.length === 1) return sentence(runs, "note");
  const parts = lines.map(line => compose(line, "note")), text = parts.map(part => part.text).join("  \n");
  const joined = parts.flatMap((part, index) => index ? [{ ...PLAIN, text: "", code: false, br: true, image: "" }, ...part.runs] : part.runs);
  return readsAs(text, "note", signature(joined)) ? text : sentence(runs, "note");
}
const htmlOf = (source: Run[]) => tidyRuns(source).map(run => {
  const words = run.br ? "<br>" : run.image ? `<img src="${escapeHtmlText(run.image)}" alt="${escapeHtmlText(run.text)}">` : escapeHtmlText(run.text), text = run.strike ? `<s>${words}</s>` : words;
  return run.href ? `<a href="${escapeHtmlText(run.href)}">${text}</a>` : text;
}).join("");

// pre 안의 줄은 글자 그대로야. 줄마다 div로 감싸거나 br로 나눈 코드도 있어.
export function preText(el: Element): string {
  let out = "", closed = false;
  // 블록을 닫는 줄바꿈은 뒤에 글이 이어질 때만 넣어. 코드 끝에 없던 빈 줄이 생기지 않게 해.
  const newline = () => { if (closed && !out.endsWith("\n")) out += "\n"; closed = false; };
  const walk = (node: Node) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 3 && child.nodeValue) { newline(); out += child.nodeValue; }
      if (!isElement(child) || SKIP_TAGS.has(tagOf(child))) continue;
      if (tagOf(child) === "BR") { newline(); out += "\n"; continue; }
      const block = BLOCK_TAGS.has(tagOf(child));
      if (block && out) { closed = true; newline(); }
      const from = out.length;
      walk(child);
      if (block && out.length === from) out += "\n";
      else if (block) closed = true;
    }
  };
  walk(el);
  return out;
}

type Block = { text: string; kind: "text" | "list" | "code" | "other" };

/** 메모를 가져올 때만 넣어. image는 이미지 주소를 저장될 상대 경로로 바꾸고, 모르는 주소면 null이야. */
type NoteOptions = { image: (source: string) => string | null };
export class HtmlConverter {
  notices = new Set<string>();
  private readonly note: NoteOptions | null;
  constructor(note: NoteOptions | null = null) { this.note = note; }

  // edge는 문장 안에 블록이 들어 있을 때 앞뒤를 띄우는 방법이야. 표 칸은 줄을 나누고 제목·링크는 한 칸 띄워.
  collect(node: Node, marks: Marks, out: Run[], edge: " " | "\n"): void {
    const push = (text: string, more: Partial<Run> = {}) => out.push({ text, code: false, br: false, image: "", ...marks, ...more });
    if (node.nodeType === 3) { push(node.nodeValue ?? ""); return; }
    if (!isElement(node)) return;
    const el = node, tag = tagOf(el);
    if (SKIP_TAGS.has(tag)) {
      if (tag === "SCRIPT" || tag === "IFRAME" || tag === "OBJECT" || tag === "EMBED") this.notices.add("실행/삽입 요소는 버렸어요");
      return;
    }
    const inner = (next = marks) => { for (const child of Array.from(el.childNodes)) this.collect(child, next, out, edge); };
    const boundary = () => { if (edge === "\n") push("", { br: true }); else push(" "); };
    switch (tag) {
      case "BR": push("", { br: true }); return;
      case "STRONG":
      case "B": inner(/^(?:normal|400)$/.test((el as HTMLElement).style?.fontWeight ?? "") ? marks : { ...marks, strong: true }); return; // Google Docs는 글 전체를 굵지 않은 b로 감싸.
      case "EM":
      case "I": inner({ ...marks, em: true }); return;
      case "S":
      case "STRIKE":
      case "DEL": inner(this.note ? { ...marks, strike: true } : marks); return;
      case "CODE": if (holdsBlock(el)) inner(); else push((el.textContent ?? "").replace(WS, " "), { code: true }); return;
      case "INPUT": if (el.getAttribute("type")?.toLowerCase() === "checkbox") push(el.hasAttribute("checked") ? "[x] " : "[ ] "); return;
      case "A": inner(this.link(el, marks)); return;
      case "IMG": {
        const src = (el.getAttribute("src") ?? "").trim();
        const image = this.note?.image(src);
        // 굵게나 취소선 안에 있어도 이미지는 서식 밖에 적어.
        if (image) { push((el.getAttribute("alt") ?? "").replace(/\s+/g, " "), { image, strong: false, em: false, strike: false }); return; }
        this.notices.add(this.note ? "옮기지 못한 이미지는 자리만 표시했어요" : "이미지는 넣지 못해서 설명과 주소만 남겼어요. 이미지만 따로 복사해 붙여넣어 주세요");
        const label = `이미지: ${el.getAttribute("alt") ?? ""}`;
        if (!marks.href && SAFE_HREF.test(src)) push(label, { href: this.address(src) }); else push(`[${label}]`);
        return;
      }
      case "PRE":
        boundary();
        preText(el).replace(/\n$/, "").split("\n").forEach((line, index) => { if (index) boundary(); push(line, { code: !!line.trim() }); });
        boundary();
        return;
      case "TD":
      case "TH": push(" "); inner(); push(" "); return;
      default:
        if (!BLOCK_TAGS.has(tag)) { inner(); return; }
        boundary(); inner(); boundary();
    }
  }
  address(href: string): string { return href.replace(/[<>\\\n\r\t]/g, encodeURIComponent); }
  link(el: Element, marks: Marks): Marks {
    const href = (el.getAttribute("href") ?? "").trim();
    if (SAFE_HREF.test(href)) return { ...marks, href: this.address(href) };
    if (href) this.notices.add("http(s)/mailto가 아닌 링크 주소는 버리고 글자만 남겼어요");
    return marks;
  }

  blocks(el: Element, marks: Marks = PLAIN): Block[] {
    const out: Block[] = [];
    let para: Run[] = [];
    const flush = () => {
      const runs = tidyRuns(para); para = [];
      // 이어진 줄바꿈 두 번은 문단을 나누는 뜻이야.
      let from = 0;
      for (let i = 0; i <= runs.length; i++) {
        if (i < runs.length && !(runs[i].br && runs[i + 1]?.br)) continue;
        const text = this.note ? noteLines(runs.slice(from, i)) : sentence(runs.slice(from, i), "paragraph");
        if (text) out.push({ text, kind: "text" });
        from = i + 2; i++;
      }
    };
    for (const child of Array.from(el.childNodes)) {
      const tag = isElement(child) ? tagOf(child) : "";
      if (!isElement(child) || SKIP_TAGS.has(tag) || !BLOCK_TAGS.has(tag) && !holdsBlock(child)) { this.collect(child, marks, para, " "); continue; }
      // 카드처럼 제목과 문장만 감싼 링크는 한 줄짜리 링크로 남겨.
      if (tag === "A" && SAFE_HREF.test((child.getAttribute("href") ?? "").trim()) && !child.querySelector("table,ul,ol,pre,hr")) { flush(); this.collect(child, marks, para, " "); flush(); continue; }
      flush();
      if (/^H[1-6]$/.test(tag)) {
        const runs: Run[] = []; for (const node of Array.from(child.childNodes)) this.collect(node, marks, runs, " ");
        const text = sentence(runs.map(run => run.br ? { ...run, br: false, text: " " } : run), "heading");
        if (text) out.push({ text: `${"#".repeat(Number(tag[1]))} ${text}`, kind: "other" });
      } else if (tag === "UL" || tag === "OL") {
        // 이어진 두 목록이 하나로 합쳐져 번호가 이어지지 않게 표시를 바꿔.
        const previous = out.at(-1), other = previous?.kind === "list" && (tag === "OL" ? /^\d+\./ : /^-/).test(previous.text);
        const text = this.list(child, marks, other);
        if (text) out.push({ text, kind: "list" });
      } else if (tag === "BLOCKQUOTE") {
        const inner = this.blocks(child, marks);
        if (inner.length) out.push({ text: inner.map(block => block.text).join("\n\n").split("\n").map(line => line ? `> ${line}` : ">").join("\n"), kind: "other" });
      } else if (tag === "PRE") {
        const text = preText(child).replace(/\n$/, ""), fence = backtickFence(text, 3);
        const lang = /language-([\w+-]+)/.exec(`${child.className} ${child.querySelector("code")?.className ?? ""}`)?.[1] ?? "";
        out.push({ text: `${fence}${lang}\n${text}\n${fence}`, kind: "code" });
      } else if (tag === "HR") out.push({ text: "---", kind: "other" });
      else if (tag === "TABLE") {
        const table = child as HTMLTableElement;
        if (table.caption) out.push(...this.blocks(table.caption, marks));
        const r = tableToSource(this.table(table));
        r.notices.forEach(n => this.notices.add(n));
        if (r.source) out.push({ text: r.source, kind: "other" });
      } else {
        if (tag === "A") this.notices.add("표나 목록을 통째로 감싼 링크는 글자만 남겼어요");
        out.push(...this.blocks(child, marks));
      }
    }
    flush();
    return out;
  }

  list(el: Element, marks: Marks, other = false): string {
    const ordered = tagOf(el) === "OL", start = Number.parseInt(el.getAttribute("start") ?? "1", 10);
    let n = start >= 0 ? start : 1;
    const items: { marker: string; blocks: Block[] }[] = [], loose: Block[] = [];
    const add = (li: Element) => {
      const value = Number.parseInt(li.getAttribute("value") ?? "", 10);
      if (value >= 0) n = value;
      items.push({ marker: ordered ? `${n++ % 1_000_000_000}${other ? ")" : "."}` : other ? "*" : "-", blocks: this.blocks(li, marks) });
    };
    const walk = (parent: Element) => {
      for (const child of Array.from(parent.childNodes)) {
        if (isElement(child) && tagOf(child) === "LI") { add(child); continue; }
        if (isElement(child) && !/^(?:UL|OL|TABLE|BLOCKQUOTE)$/.test(tagOf(child)) && child.querySelector("li")) { walk(child); continue; }
        if (!isElement(child) && (child.nodeType !== 3 || !(child.nodeValue ?? "").trim())) continue;
        // li 밖에 바로 들어 있는 하위 목록과 글자는 앞 항목에 붙여.
        const box = el.ownerDocument.createElement("div"); box.append(child.cloneNode(true));
        (items.at(-1)?.blocks ?? loose).push(...this.blocks(box, marks));
      }
    };
    walk(el);
    const body = items.map(({ marker, blocks }) => {
      const pad = " ".repeat(marker.length + 1);
      let text = "";
      blocks.forEach((block, index) => {
        // 표 바로 뒤에 붙이면 표 안의 글로 읽혀.
        const tight = blocks[index - 1]?.kind !== "other" && (block.kind === "code" || block.kind === "list" && /^(?:[-*]|1[.)]) \S/.test(block.text));
        text += `${index ? tight ? "\n" : "\n\n" : ""}${index === 0 && marker === "-" && block.text === "---" ? "***" : block.text}`;
      });
      return `${marker} ${text.replace(/\n(?=[^\n])/g, `\n${pad}`)}`.trimEnd();
    }).join("\n");
    return [...loose.map(block => block.text), body].filter(Boolean).join("\n\n");
  }

  table(table: HTMLTableElement): TableRow[] {
    return Array.from(table.rows, (row) => {
      const parent = row.parentElement?.tagName.toLowerCase();
      const section = parent === "thead" || parent === "tbody" || parent === "tfoot" ? parent : "";
      const cells = Array.from(row.cells, (cell) => {
        const runs: Run[] = [], shape = { header: cell.tagName === "TH", rowspan: cell.rowSpan, colspan: cell.colSpan };
        for (const child of Array.from(cell.childNodes)) this.collect(child, PLAIN, runs, "\n");
        // 큰 표는 대부분 글자뿐인 칸이라, 그런 칸은 안쪽을 다시 훑지 않아.
        if (!cell.firstElementChild) {
          const text = (cell.textContent ?? "").replace(WS, " ").replace(/^ +| +$/g, "");
          return { text, markdown: sentence(runs, "cell"), html: text.trim() && escapeHtmlText(text), complex: false, ...shape };
        }
        return {
          text: plainTextOf(cell),
          markdown: sentence(runs, "cell"),
          html: htmlOf(runs),
          complex: cell.querySelector(this.note ? "table,ul,ol,pre,blockquote" : "table,ul,ol,pre,img,blockquote") !== null,
          ...shape,
        };
      });
      return { section, cells } as TableRow;
    });
  }
}

function cellText(node: Node, out: string[]): void {
  for (const c of Array.from(node.childNodes)) {
    if (c.nodeType === 3) out.push((c.nodeValue ?? "").replace(WS, " "));
    else if (isElement(c)) {
      const tag = tagOf(c);
      if (SKIP_TAGS.has(tag)) continue;
      if (tag === "BR") out.push("\n");
      else if (tag === "PRE") out.push("\n", preText(c), "\n");
      else if (BLOCK_TAGS.has(tag)) {
        out.push("\n");
        cellText(c, out);
        out.push("\n");
      } else {
        if ((tag === "TD" || tag === "TH") && c.previousElementSibling) out.push("\t");
        cellText(c, out);
      }
    }
  }
}

export function plainTextOf(node: Node): string {
  const out: string[] = [];
  cellText(node, out);
  return out.join("").split("\n").map((l) => l.replace(/^ +| +$/g, "")).join("\n").replace(/\n{3,}/g, "\n\n").replace(/^\n+|\n+$/g, "");
}

const OWN_TAGS = /<br>|<\/?(?:table|thead|tbody|tfoot|tr|t[dh](?: (?:row|col)span="\d+")*)>|<a href="[^"<>]*">|<\/a>/g;
/** 변환 결과를 다시 읽었을 때 원래 있던 글자가 모자라면 true야. 기호와 공백은 서식이 될 수 있어서 빼고 세. */
export function losesText(body: Element, markdown: string): boolean {
  const units = new Int32Array(0x10000), wide = new Map<string, number>();
  const count = (text: string, by: number) => {
    for (let at = 0; at < text.length; at++) {
      const unit = text.charCodeAt(at);
      if (unit < 0xd800 || unit > 0xdfff) { units[unit] += by; continue; }
      const char = String.fromCodePoint(text.codePointAt(at)!);
      if (char.length > 1) at++;
      wide.set(char, (wide.get(char) ?? 0) + by);
    }
  };
  const visit = (node: Node, by: number) => {
    if (node.nodeType === 3) count(node.nodeValue ?? "", by);
    else if (isElement(node) && !SKIP_TAGS.has(tagOf(node))) for (const child of Array.from(node.childNodes)) visit(child, by);
  };
  if (body.querySelector(SKIP_SELECTOR)) visit(body, 1); else count(body.textContent ?? "", 1);
  // 태그가 우리가 적은 표와 줄바꿈뿐이면 읽은 결과에서 바로 세. 다른 태그는 뒤의 글까지 삼킬 수 있어서 화면처럼 읽어 봐.
  const texts: string[] = [];
  const known = (tokens: ReturnType<typeof checker.parse>): boolean => tokens.every(token => {
    if (token.type === "image") return true;
    if (token.children) return known(token.children);
    const text = token.type === "html_inline" || token.type === "html_block" ? token.content.replace(OWN_TAGS, "") : token.content;
    if (token.type === "html_inline" && text || token.type === "html_block" && text.includes("<")) return false;
    texts.push(token.type === "html_block" ? text.replace(/&(?:lt|gt|quot|amp);/g, "") : text);
    return true;
  });
  if (known(checker.parse(markdown, {}))) for (const text of texts) count(text, -1);
  else visit(new DOMParser().parseFromString(checker.render(markdown), "text/html").body, -1);
  const letter = /[\p{L}\p{M}\p{N}]/u;
  return units.some((left, unit) => left > 0 && letter.test(String.fromCharCode(unit))) || [...wide].some(([char, left]) => left > 0 && letter.test(char));
}

/** 웹 주소가 있었는데 결과에 남지 않은 링크가 몇 개인지 세. 코드 안의 링크와 글자 없는 링크가 여기에 걸려. */
export function droppedLinks(body: Element, markdown: string, address: (href: string) => string): number {
  const links = Array.from(body.querySelectorAll("a[href]"), link => (link.getAttribute("href") ?? "").trim()).filter(href => SAFE_HREF.test(href));
  if (!links.length) return 0;
  const kept = new Set<string>();
  for (const [, href] of markdown.replace(/\\\|/g, "|").matchAll(/\]\(<([^>\n]*)>\)/g)) kept.add(href);
  for (const [, href] of markdown.matchAll(/<a href="([^"\n]*)">/g)) kept.add(href);
  return links.map(address).filter(href => !kept.has(href) && !kept.has(escapeHtmlText(href))).length;
}

export type ConvertedHtml = { markdown: string; kind: PasteHtmlKind; text: string; notices: string[]; block?: boolean; lossy?: boolean };

export function convertPastedHtml(html: string): ConvertedHtml {
  // DOMParser 문서는 렌더/실행/리소스 로딩이 없는 inert 문서야. 결과 원문은 글자와 우리가 고른 태그로만 다시 만들어.
  const { body } = new DOMParser().parseFromString(html, "text/html");
  const tags = new Set(Array.from(body.querySelectorAll(CLASSIFY_SELECTOR), (el) => el.tagName));
  const hasLink = Array.from(body.querySelectorAll("a[href]")).some((a) => !a.closest("pre,code"));
  const kind = classifyPastedHtml(tags, hasLink);
  const block = [...STRUCTURE_TAGS].some(tag => tags.has(tag));
  const conv = new HtmlConverter();
  const markdown = kind === "structure" ? conv.blocks(body).map(part => part.text).join("\n\n") : "";
  const dropped = kind === "structure" ? droppedLinks(body, markdown, href => conv.address(href)) : 0;
  if (dropped) conv.notices.add(`코드 안에 있거나 글자가 없는 링크 ${dropped.toLocaleString()}개는 주소를 남기지 못했어요`);
  return { markdown, kind, notices: [...conv.notices], block, lossy: kind === "structure" && losesText(body, markdown),
    // 구조를 살리면 쓰지 않아서 필요할 때만 만들어. 코드 wrapper의 글자는 공백을 접지 않고 그대로 꺼내.
    get text() { return kind === "code-wrapper" ? preText(body) : plainTextOf(body); } };
}

const IMAGE_NAME = /^[^\s/\\]+\.(?:png|jpe?g|gif|webp|heic|heif|tiff?|bmp|avif)$/i;
/** 이미지와 함께 온 글이 있는지 봐. 브라우저의 '이미지 복사'는 HTML에 img 하나만 담고, 파일을 복사하면 글 자리에 파일 이름이 올 수 있어. */
export function pastedTextBesideImage(plain: string, html: string, fileNames: readonly string[] = []): boolean {
  if (!html) {
    if (!plain.trim()) return false;
    const names = new Set(fileNames.flatMap(name => [name.normalize(), name.normalize().replace(/\.[^.]+$/, "")]));
    return plain.split(/\r\n?|\n/).map(line => line.trim()).some(line => line && !names.has(line.normalize()) && !IMAGE_NAME.test(line));
  }
  const { body } = new DOMParser().parseFromString(html, "text/html");
  if (plainTextOf(body).trim() || body.querySelector("table")) return true;
  return !!plain.trim() && !body.querySelector("img");
}
