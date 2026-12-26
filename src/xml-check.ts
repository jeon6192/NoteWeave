// XML이 문법에 맞는지만 봐. DTD와 엔티티는 읽거나 펼치지 않아서 바깥 파일이나 주소를 건드리지 않아.
export type XmlProblem = { from: number; to: number; message: string };

const NAME = /[\p{L}_:][\p{L}\p{N}\p{M}_:.·-]*/uy;
const LOOSE_AMPERSAND = /&(?!(?:#\d+|#x[\da-f]+|[\p{L}_:][\p{L}\p{N}_:.-]*);)/giu;
const DOCTYPE_PART = /"[^"]*"|'[^']*'|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|[[\]>]/g;

export function checkXml(text: string, limit: number): XmlProblem[] {
  const problems: XmlProblem[] = [], stack: { name: string; from: number }[] = [];
  let at = 0, roots = 0;
  const add = (from: number, to: number, message: string) => { problems.push({ from, to, message }); };
  const nameAt = (from: number) => { NAME.lastIndex = from; return NAME.exec(text)?.[0] ?? ""; };
  const ampersands = (from: number, to: number) => {
    LOOSE_AMPERSAND.lastIndex = from;
    for (let found = LOOSE_AMPERSAND.exec(text); found && found.index < to && problems.length < limit; found = LOOSE_AMPERSAND.exec(text)) add(found.index, found.index + 1, "& 글자는 &amp;로 적어야 해요");
  };
  // 끝 표시를 찾지 못하면 그 뒤는 읽을 수 없어.
  const skip = (open: string, close: string, what: string) => {
    const end = text.indexOf(close, at + open.length);
    if (end < 0) { add(at, at + open.length, `${what} 닫히지 않았어요`); at = text.length; } else at = end + close.length;
  };
  while (at < text.length && problems.length < limit) {
    const tag = text.indexOf("<", at), end = tag < 0 ? text.length : tag;
    if (stack.length) ampersands(at, end);
    else {
      const stray = text.slice(at, end).search(/[^\s\ufeff]/);
      if (stray >= 0) add(at + stray, at + stray + 1, "맨 바깥 태그 밖에 글자가 있어요");
    }
    if (tag < 0) break;
    at = tag;
    if (text.startsWith("<!--", at)) { skip("<!--", "-->", "주석이"); continue; }
    if (text.startsWith("<![CDATA[", at)) { skip("<![CDATA[", "]]>", "CDATA가"); continue; }
    if (text.startsWith("<?", at)) { skip("<?", "?>", "처리 지시문이"); continue; }
    if (text.startsWith("<!", at)) {
      // 따옴표·주석·대괄호 묶음 안의 >는 DOCTYPE의 끝이 아니야.
      let inside = false, end = 0;
      DOCTYPE_PART.lastIndex = at + 2;
      for (let part = DOCTYPE_PART.exec(text); part; part = DOCTYPE_PART.exec(text)) {
        if (part[0] === "[") inside = true; else if (part[0] === "]") inside = false; else if (part[0] === ">" && !inside) { end = DOCTYPE_PART.lastIndex; break; }
      }
      if (!end) { add(at, at + 2, "DOCTYPE이 닫히지 않았어요"); break; }
      at = end;
      continue;
    }
    if (text[at + 1] === "/") {
      const name = nameAt(at + 2), close = text.indexOf(">", at), to = close < 0 ? at + 2 + name.length : close + 1;
      if (!name || close < 0 || text.slice(at + 2 + name.length, close).trim()) { add(at, Math.max(at + 2, Math.min(to, at + 200)), "닫는 태그 표기가 올바르지 않아요"); at = Math.max(at + 2, close < 0 ? 0 : to); continue; }
      const open = stack.at(-1);
      if (open?.name === name) stack.pop();
      else {
        const matching = stack.map(item => item.name).lastIndexOf(name);
        if (matching < 0) add(at, to, `여는 <${name}>가 없어요`);
        else { add(at, to, `<${open!.name}>를 먼저 닫아야 해요`); stack.length = matching; }
      }
      at = to;
      continue;
    }
    const from = at, name = nameAt(at + 1);
    if (!name) { add(at, at + 1, "< 글자는 &lt;로 적어야 해요"); at++; continue; }
    if (!stack.length && ++roots === 2) add(from, from + 1 + name.length, "맨 바깥 태그는 하나만 둘 수 있어요");
    at += 1 + name.length;
    const seen = new Set<string>();
    for (;;) {
      const spaced = /\s/.test(text[at] ?? "");
      while (at < text.length && /\s/.test(text[at])) at++;
      if (text.startsWith("/>", at)) { at += 2; break; }
      if (text[at] === ">") { at++; stack.push({ name, from }); break; }
      const attribute = nameAt(at), nameFrom = at;
      if (at >= text.length || !attribute || !spaced) { add(from, from + 1 + name.length, `<${name}> 태그 표기가 올바르지 않아요`); const next = text.slice(at).search(/[<>]/); at = next < 0 ? text.length : at + next + (text[at + next] === ">" ? 1 : 0); stack.push({ name, from }); break; }
      if (seen.has(attribute)) add(nameFrom, nameFrom + attribute.length, `${attribute} 속성이 두 번 나와요`);
      seen.add(attribute); at += attribute.length;
      while (/\s/.test(text[at] ?? "")) at++;
      const equals = text[at] === "=";
      if (equals) { at++; while (/\s/.test(text[at] ?? "")) at++; }
      const quote = text[at], close = equals && (quote === "\"" || quote === "'") ? text.indexOf(quote, at + 1) : -1;
      if (close < 0) { add(nameFrom, nameFrom + attribute.length, `${attribute} 속성값을 따옴표로 감싸야 해요`); const next = text.slice(at).search(/[\s<>]/); at = next < 0 ? text.length : at + next; if (text[at] === "<") { stack.push({ name, from }); break; } continue; }
      const less = text.indexOf("<", at);
      if (less >= 0 && less < close) add(less, less + 1, "속성값의 < 글자는 &lt;로 적어야 해요");
      ampersands(at, close); at = close + 1;
    }
  }
  if (problems.length < limit) for (const { name, from } of stack.slice(0, limit - problems.length)) add(from, from + 1 + name.length, `<${name}>가 닫히지 않았어요`);
  if (!roots && !problems.length) add(0, 1, "태그가 없어요");
  return problems;
}
