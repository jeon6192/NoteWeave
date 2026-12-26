// Apple 메모의 본문 HTML을 Markdown으로 바꿔. 붙여넣기와 같은 변환기(paste-html.ts)를 쓰고 메모에서만 다른 모양을 먼저 맞춰.
//
// 지시서로 받은 것: 본문은 div·h1~h3·b·i·u·strike·ul/ol/li·table·object·img·a·font/tt·br 같은 단순한 태그로 와.
//   체크리스트의 완료 여부는 HTML에 없고, host가 이미지 주소를 nw-attachment:<번호>로 바꿔서 줘.
// 공개된 보기로 확인한 것(이 Mac의 메모 앱으로는 아직 확인하지 못했어): 단락 스타일이 없는 제목은 <div><b><span style="font-size: 24px">로,
//   머리말은 같은 모양의 18px로 와. b와 span 사이에 font가 끼기도 해.
//   https://zenn.dev/poko8725/articles/apple-notes-bulk-import · https://github.com/gig3m/applenotes · https://stackoverflow.com/questions/76695216
// 추정(실제 메모 앱의 HTML로는 아직 확인하지 못했어): 한 줄이 div 하나고 빈 줄은 <div><br></div>라는 것, 표가 object 안에 있다는 것,
//   고정 폭 글이 줄마다 tt로 온다는 것. 추정이 틀려도 글자는 남고 줄 나눔이나 서식만 달라져.
import { droppedLinks, HtmlConverter, losesText, plainTextOf, preText } from "./paste-html.ts";

export type ConvertedNote = {
  markdown: string;
  /** 서식을 살리면 빠지는 글자가 있어서 글자만 옮겼거나, 옮기지 못한 글자가 있으면 true야. */
  lossy: boolean;
  notices: string[];
};

const PLACEHOLDER = /^nw-attachment:[1-9]\d{0,8}$/;
const BLOCKS = "p,div,h1,h2,h3,h4,h5,h6,ul,ol,li,table,blockquote,pre,hr";
const unwrap = (el: Element, into: Node, before: Node | null) => { while (el.firstChild) into.insertBefore(el.firstChild, before); };
const texts = (el: Element): string => el.textContent ?? "";

/** 글자가 모두 고정 폭(tt) 안에 있는 줄인지 봐. 링크나 이미지가 있으면 코드로 바꾸지 않아. */
function isFixedWidth(line: Element): boolean {
  if (!line.querySelector("tt") || line.querySelector("a,img") || !texts(line).trim()) return false;
  const outside = line.cloneNode(true) as Element;
  for (const tt of Array.from(outside.querySelectorAll("tt"))) tt.remove();
  return !texts(outside).trim();
}
const nextLine = (line: Element): Element | null => {
  for (let node = line.nextSibling; node; node = node.nextSibling) if (node.nodeType === 1) return node as Element; else if ((node.nodeValue ?? "").trim()) return null;
  return null;
};

/** 줄이 br로 끝나는지 봐. br이 굵게나 글꼴 태그 안에 있을 수도 있어. */
function endsWithBreak(el: Element): boolean {
  let last = el.lastChild;
  while (last && last.nodeType === 3 && !(last.nodeValue ?? "").trim()) last = last.previousSibling;
  return last?.nodeType === 1 && ((last as Element).tagName === "BR" || endsWithBreak(last as Element));
}

const HEADINGS: Record<string, string> = { "24px": "h1", "18px": "h2" };

/** 글 전체가 굵고 크기가 24px나 18px 하나인 줄을 제목으로 바꿔. 여러 줄이거나 이미지가 있거나 목록·표 안이면 그대로 둬. */
function markHeadings(body: Element): void {
  const doc = body.ownerDocument;
  for (const line of Array.from(body.querySelectorAll("div,p"))) {
    if (line.closest("ul,ol,table") || line.querySelector(`img,${BLOCKS}`)) continue;
    const walker = doc.createTreeWalker(line, 5 /* 요소와 글자 */), sizes = new Set<string>();
    let whole = true, broken = false;
    for (let node = walker.nextNode(); node && whole; node = walker.nextNode()) {
      if (node.nodeType === 1) { if ((node as Element).tagName === "BR" && sizes.size) broken = true; continue; }
      if (!(node.nodeValue ?? "").trim()) continue;
      let bold = false, size = "";
      for (let el = node.parentElement; el; el = el === line ? null : el.parentElement) {
        if (el.tagName === "B" || el.tagName === "STRONG") bold = true;
        size ||= el.style.fontSize;
      }
      sizes.add(size);
      whole = bold && !broken;
    }
    const tag = whole && sizes.size === 1 ? HEADINGS[[...sizes][0]!] : undefined;
    if (!tag) continue;
    // 제목은 이미 굵으니 굵게 표시는 벗겨.
    for (const bold of Array.from(line.querySelectorAll("b,strong"))) { unwrap(bold, bold.parentNode!, bold); bold.remove(); }
    const heading = doc.createElement(tag); unwrap(line, heading, null); line.replaceWith(heading);
  }
}

/** 메모의 한 줄(div)을 글과 br로 풀어서, 이어진 줄은 한 문단이 되고 빈 줄은 문단을 나누게 해. */
function joinLines(body: Element): void {
  const doc = body.ownerDocument;
  const isLine = (el: Element | null): el is Element => el?.tagName === "DIV" && !el.querySelector(BLOCKS);
  for (const line of Array.from(body.querySelectorAll("div"))) {
    if (!line.isConnected || !isLine(line) || !isFixedWidth(line)) continue;
    const lines: Element[] = [line];
    for (let next = nextLine(line), blank: Element[] = []; isLine(next); next = nextLine(next)) {
      if (isFixedWidth(next)) { lines.push(...blank, next); blank = []; } else if (!texts(next).trim() && !next.querySelector("img")) blank.push(next); else break;
    }
    if (lines.length < 2) continue;
    const pre = doc.createElement("pre");
    pre.textContent = lines.map(item => preText(item).replace(/\n$/, "").replace(/\u00a0/g, " ")).join("\n");
    line.before(pre);
    for (const item of lines) item.remove();
  }
  for (const tt of Array.from(body.querySelectorAll("tt"))) {
    if (!texts(tt).trim() || tt.querySelector(`br,img,a,tt,${BLOCKS}`)) continue;
    const code = doc.createElement("code"); code.textContent = texts(tt).replace(/\u00a0/g, " "); tt.replaceWith(code);
  }
  for (const line of Array.from(body.querySelectorAll("div")).reverse()) {
    if (!isLine(line)) continue;
    const ended = endsWithBreak(line);
    // 바로 앞에 줄로 끝나지 않은 글이 있으면 그 글과 붙지 않게 해.
    const before = line.previousSibling, loose = before && (before.nodeType === 3 ? (before.nodeValue ?? "").trim() : (before as Element).tagName !== "BR" && !(before as Element).matches?.(BLOCKS));
    if (loose) line.before(doc.createElement("br"));
    unwrap(line, line.parentNode!, line);
    if (!ended) line.before(doc.createElement("br"));
    line.remove();
  }
}

/** 메모의 표에는 제목 줄이 없어. 첫 줄을 제목으로 바꾸지 않고 빈 제목 줄을 더해서 Markdown 표로 고칠 수 있게 해. */
function addTableHeads(body: Element): void {
  for (const table of Array.from(body.querySelectorAll("table"))) {
    const rows = Array.from(table.rows), width = rows[0]?.cells.length ?? 0;
    if (!width || table.querySelector("th,table,ul,ol,pre,blockquote") || rows.some(row => row.cells.length !== width || Array.from(row.cells).some(cell => cell.rowSpan > 1 || cell.colSpan > 1))) continue;
    const doc = body.ownerDocument, head = doc.createElement("thead"), row = doc.createElement("tr");
    for (let i = 0; i < width; i++) row.append(doc.createElement("th"));
    head.append(row); table.prepend(head);
  }
}

/**
 * 메모 하나를 바꿔. resolve는 본문 이미지의 원래 주소를 저장될 상대 경로로 바꾸고, 저장하지 못한 이미지면 null을 줘.
 * host가 넣은 nw-attachment:<번호>는 resolve가 null을 줘도 그대로 남겨. 저장할 때 host가 실제 경로로 바꿔.
 */
export function convertNoteHtml(html: string, resolve: (src: string) => string | null): ConvertedNote {
  // 그려지거나 실행되지 않는 문서야. 결과는 글자와 우리가 고른 표시로만 다시 만들어.
  const { body } = new DOMParser().parseFromString(html, "text/html"), notices: string[] = [];
  if (Array.from(body.querySelectorAll("u")).some(el => texts(el).trim() && !el.closest("a") && !el.querySelector("a"))) notices.push("밑줄 친 글(메모 앱이 주소 없이 준 링크일 수도 있어요)은 글자만 남겼어요");
  if (Array.from(body.querySelectorAll<HTMLElement>("font[color],[style*=color]")).some(el => texts(el).trim() && (el.hasAttribute("color") || el.style.color || el.style.backgroundColor))) notices.push("글자 색은 남기지 못했어요");
  const unread = Array.from(body.querySelectorAll("svg,math,noscript,template")).some(el => {
    const inside = (el.tagName === "TEMPLATE" ? (el as HTMLTemplateElement).content : el).cloneNode(true) as Element | DocumentFragment;
    for (const code of Array.from(inside.querySelectorAll("style,script"))) code.remove();
    return !!(inside.textContent ?? "").trim();
  });
  if (unread) notices.push("그림이나 수식 태그 안의 글자는 옮기지 못했어요");
  // object는 표를 감싼 껍데기라서 안쪽만 남겨. 뒤에서부터 풀어야 안쪽 것이 먼저 풀려.
  for (const box of Array.from(body.querySelectorAll("object")).reverse()) { const plain = body.ownerDocument.createElement("div"); unwrap(box, plain, null); box.replaceWith(plain); }
  const original = body.cloneNode(true) as HTMLElement;
  markHeadings(body);
  joinLines(body);
  addTableHeads(body);
  const image = (source: string) => {
    const reference = resolve(source) ?? (PLACEHOLDER.test(source) ? source : null);
    return reference && reference.replace(/[\s()<>"\\]/g, char => char === "(" ? "%28" : char === ")" ? "%29" : encodeURIComponent(char));
  };
  const write = (root: Element) => { const converter = new HtmlConverter({ image }); return { converter, markdown: converter.blocks(root).map(block => block.text).join("\n\n") }; };
  const { converter, markdown } = write(body);
  if (!losesText(original, markdown)) {
    const dropped = droppedLinks(original, markdown, href => converter.address(href));
    if (dropped) notices.push(`코드 안에 있거나 글자가 없는 링크 ${dropped.toLocaleString()}개는 주소를 남기지 못했어요`);
    return { markdown, lossy: unread, notices: [...notices, ...converter.notices] };
  }
  // 서식을 살리지 못한 메모야. 글자만 줄 그대로 옮기고, 이미지는 자리표가 없으니 host가 끝에 붙여.
  const plain = body.ownerDocument.createElement("div"), text = plainTextOf(original);
  text.split("\n").forEach((line, index) => { if (index) plain.append(body.ownerDocument.createElement("br")); plain.append(line); });
  const again = write(plain).markdown;
  return { markdown: losesText(plain, again) ? text : again, lossy: true, notices: [...notices, "서식을 바꾸면 빠지는 글자가 있어서 글자만 옮겼어요"] };
}
