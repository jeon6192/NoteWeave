// 메모 HTML 변환 계약이야. HTML은 모두 합성이고 실제 메모 앱의 출력이 아니야.
import { test, after } from "node:test";
import assert from "node:assert/strict";
const helper = "jsdom";
let dom: any;
if (helper) {
  const { JSDOM } = await import(helper); dom = new JSDOM("");
  for (const key of ["window", "document", "DOMParser", "Node", "HTMLElement", "Element"]) Object.defineProperty(globalThis, key, { configurable: true, value: dom.window[key] });
}
after(() => dom?.window.close());
const convert = async (html: string, resolve: (src: string) => string | null = () => null) => (await import("./note-html.ts")).convertNoteHtml(html, resolve);

test("NOTE 이어진 줄은 줄 끝 공백 두 칸으로 붙이고 빈 줄에서만 문단을 나눠", { skip: !helper }, async () => {
  assert.deepEqual(await convert("<div><h1>장보기</h1></div>\n<div>우유</div>\n<div>계란 <b>두 판</b><br></div>\n<div><br></div>\n<div>끝</div>"),
    { markdown: "# 장보기\n\n우유  \n계란 **두 판**\n\n끝", lossy: false, notices: [] });
});
test("NOTE 글 전체가 굵은 24px·18px 줄은 제목이 되고 태그 순서는 가리지 않아", { skip: !helper }, async () => {
  const { markdown, lossy } = await convert('<div><b><span style="font-size: 24px">여행 준비</span></b></div>\n<div>짐 싸기</div>\n<div><span style="font-size: 18px"><b>첫째 </b><b><i>날</i></b></span><br></div>\n<div><b><font face=".AppleSystemUIFontBold"><span style="font-size: 18px">둘째 날</span></font></b></div>\n<div>끝</div>');
  assert.equal(markdown, "# 여행 준비\n\n짐 싸기\n\n## 첫째 *날*\n\n## 둘째 날\n\n끝"); assert.equal(lossy, false);
});
test("NOTE 일부만 크거나 굵지 않거나 크기가 다른 줄, 여러 줄, 목록·표 안은 제목으로 바꾸지 않아", { skip: !helper }, async () => {
  const big = (text: string, size = 24) => `<b><span style="font-size: ${size}px">${text}</span></b>`;
  for (const [html, expected] of [
    [`<div>${big("큰")} 글</div>`, "**큰** 글"], [`<div>${big("큰")}<b> 글</b></div>`, "**큰 글**"], [`<div>${big("큰")}${big("글", 18)}</div>`, "**큰글**"],
    ['<div><span style="font-size: 24px">안 굵음</span></div>', "안 굵음"], [`<div>${big("다른 크기", 20)}</div>`, "**다른 크기**"], ["<div><b>굵게만</b></div>", "**굵게만**"],
    [`<div>${big("위<br>아래")}</div>`, "**위**  \n**아래**"], [`<ul><li><div>${big("항목")}</div></li></ul>`, "- **항목**"],
    [`<table><tr><td><div>${big("칸")}</div></td></tr></table>`, "|  |\n| --- |\n| **칸** |"], [`<div>${big("<br>")}</div><div>글</div>`, "글"],
  ] as const) assert.equal((await convert(html)).markdown, expected, html);
});
test("NOTE 기호로 시작하는 줄은 제목·목록·표로 바뀌지 않아", { skip: !helper }, async () => {
  const { default: MarkdownIt } = await import("markdown-it");
  const lines = ["===", "- 대시", "# 우물", "1. 하나", "| a | b |", "|---|---|", "가", "---", "a_b *c* <b>"];
  const { markdown, lossy } = await convert(lines.map(line => `<div>${line.replaceAll("<", "&lt;")}</div>`).join(""));
  const html = new MarkdownIt({ html: true }).render(markdown);
  assert.equal(lossy, false);
  assert.deepEqual(new DOMParser().parseFromString(html, "text/html").body.textContent!.trim().split("\n"), lines);
  assert.equal(new DOMParser().parseFromString(html, "text/html").querySelector("h1,h2,ul,ol,table,em,b,hr"), null);
});
test("NOTE 체크리스트는 완료 여부를 지어내지 않고 일반 목록으로 둬", { skip: !helper }, async () => {
  assert.equal((await convert("<ul><li>가</li><li>나<br>다</li><ul><li>하위</li></ul></ul><ol><li>하나</li></ol>")).markdown, "- 가\n- 나  \n  다\n  - 하위\n\n1. 하나");
});
test("NOTE 이미지 자리표는 resolve가 몰라도 남기고, 주소를 모르는 이미지는 자리와 안내를 남겨", { skip: !helper }, async () => {
  const seen: string[] = [];
  const result = await convert('<div><img src="nw-attachment:1"></div><div>글 <b>굵게<img src="data:image/png;base64,AAAA" alt="그림"></b> 뒤</div><div><img src="cid:x"></div>',
    src => { seen.push(src); return src.startsWith("data:") ? "회의 첨부 3f9a2c/(1).png" : null; });
  assert.equal(result.markdown, "![](nw-attachment:1)  \n글 **굵게**![그림](회의%20첨부%203f9a2c/%281%29.png) 뒤  \n[이미지: ]");
  assert.deepEqual(result.notices, ["옮기지 못한 이미지는 자리만 표시했어요"]);
  assert.deepEqual(new Set(seen), new Set(["nw-attachment:1", "data:image/png;base64,AAAA", "cid:x"]));
});
test("NOTE object 안의 표는 빈 제목 줄을 더한 Markdown 표가 되고 첫 줄을 제목으로 바꾸지 않아", { skip: !helper }, async () => {
  const { markdown, lossy } = await convert('<div><object><table><tbody><tr><td><div>이름</div></td><td><div>값</div></td></tr><tr><td>a|b</td><td><img src="nw-attachment:2"></td></tr></tbody></table></object><br></div>');
  assert.equal(markdown, "|  |  |\n| --- | --- |\n| 이름 | 값 |\n| a\\|b | ![](nw-attachment:2) |"); assert.equal(lossy, false);
});
test("NOTE 취소선과 고정 폭 글은 살리고 밑줄·색은 글자를 남기며 알려", { skip: !helper }, async () => {
  const { markdown, notices } = await convert('<div><strike>끝난 일</strike> <u>밑줄</u> <font color="#ff0000">빨강</font></div><div><br></div><div><tt>if (a) {</tt></div><div><tt>&nbsp; *p;</tt></div><div><tt>}</tt></div>');
  assert.equal(markdown, "~~끝난 일~~ 밑줄 빨강\n\n```\nif (a) {\n  *p;\n}\n```");
  assert.deepEqual(notices, ["밑줄 친 글(메모 앱이 주소 없이 준 링크일 수도 있어요)은 글자만 남겼어요", "글자 색은 남기지 못했어요"]);
});
test("NOTE 위험한 태그는 버리고 글로 적힌 태그는 글자로 남겨", { skip: !helper }, async () => {
  const { markdown } = await convert('<div>&lt;script&gt;a&lt;/script&gt; <a href="javascript:evil()">글</a> <a href="https://a.test/x">링크</a></div><script>evil()</script>');
  assert.equal(markdown, "\\<script>a\\</script> 글 [링크](<https://a.test/x>)");
});
