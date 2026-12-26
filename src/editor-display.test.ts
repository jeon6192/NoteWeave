import { deflateSync } from 'node:zlib';
import { createHash } from 'node:crypto';
// 실제 CM state/DOM 회귀야. jsdom geometry는 paint/OS 증거가 아니야.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_PREFERENCES } from "./display-preferences.ts";
const helper = "jsdom";
const imeMacWebKit = process.env.NOTEWEAVE_TEST_MAC_WEBKIT === "1";
let dom: any;
if (helper) {
  const { JSDOM } = await import(helper);
  // resources/runScripts를 켜지 않아 외부 리소스 로딩과 삽입 script 실행이 없는 DOM이야.
  dom = new JSDOM("", { pretendToBeVisual: true });
  if (imeMacWebKit) for (const [key,value] of Object.entries({ platform: "MacIntel", vendor: "Apple Computer, Inc.", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)" })) Object.defineProperty(dom.window.navigator,key,{configurable:true,value});
  for (const key of ["HTMLInputElement", "Window", "window", "document", "navigator", "MutationObserver", "HTMLElement", "Element", "Node", "DOMRect", "DOMParser", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
    const value = dom.window[key];
    Object.defineProperty(globalThis, key, { configurable: true, value: typeof value === "function" && ["getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"].includes(key) ? value.bind(dom.window) : value });
  }
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  dom.window.Range.prototype.getClientRects = () => [];
  dom.window.Range.prototype.getBoundingClientRect = () => new dom.window.DOMRect();
}
after(() => dom?.window.close());
test("bounded 이전 찾기는 선택 시작점·literal·Reader 전환·본문과 Undo를 지켜", { skip: !helper }, () => fixture(async (editor, view, parent) => {
  const source = "é x e\u0301 x é";
  await editor.load(chunks(source), { name: "previous.md", bom: true });
  editor.insert("!", source.length); const doc = view.state.doc, version = editor.version;
  assert.deepEqual(await editor.findAsync("é", undefined, "backward"), { from: 9, to: 10 });
  editor.setReader(true);
  assert.deepEqual(await editor.findAsync("é", undefined, "backward"), { from: 0, to: 1 });
  assert.equal(parent.querySelector('.nw-reader').style.display, "none");
  assert.strictEqual(view.state.doc, doc); assert.equal(editor.version, version);
  assert.equal(editor.undo(), true); assert.equal(bytes(editor), "\ufeff" + source);
}));
test("앱용 기본 검색 키맵 차단은 동기 검색 패널을 열지 않아", { skip: !helper }, () => fixture(async (editor, view, parent) => {
  await editor.load(chunks("é e\u0301 é"), { name: "keys.txt", bom: false });
  const doc = view.state.doc;
  for (const key of ["f", "g", "d", "l"]) {
    view.contentDOM.dispatchEvent(new window.KeyboardEvent("keydown", { key, code: "Key" + key.toUpperCase(), keyCode: key.toUpperCase().charCodeAt(0), ctrlKey: true, shiftKey: key === "l", bubbles: true, cancelable: true }));
    assert.equal(parent.querySelector(".cm-search"), null);
  }
  assert.strictEqual(view.state.doc, doc);
}, { builtInSearchKeys: false }));
test("검색 도중 원문·읽기를 전환하면 오래된 결과가 화면을 다시 바꾸지 않아", { skip: !helper }, () => fixture(async (editor, view, parent) => {
  await editor.load(chunks("x".repeat(3 * 65536)), { name: "mode.md", bom: false });
  const doc = view.state.doc, selection = view.state.selection;
  const pending = editor.findAsync("not-present", undefined, "backward");
  editor.setReader(true);
  await assert.rejects(pending, /검색 결과를 버렸어/);
  assert.notEqual(parent.querySelector('.nw-reader').style.display, "none");
  assert.strictEqual(view.state.doc, doc); assert.deepEqual(view.state.selection, selection);
}));
async function fixture(run: (editor: any, view: any, parent: HTMLElement) => Promise<void>, options: any = {}) {
  const { createEditor } = await import("./editor.ts");
  const { EditorView } = await import("@codemirror/view");
  const parent = document.body.appendChild(document.createElement("section"));
  const editor = createEditor(parent, () => {}, options), view = EditorView.findFromDOM(parent.querySelector(".cm-editor")!)!;
  try { await run(editor, view, parent); } finally { editor.setReader(false); view.destroy(); parent.remove(); }
}
async function* chunks(text: string) { yield text; }
const bytes = (editor: any) => [...editor.snapshot().chunks].join("");
test("편집기 Enter는 영문·한글 확정 뒤·들여쓴 줄에 한 번만 줄바꿈해", { skip: !helper }, () => fixture(async (editor, view) => {
  for (const [source, expected] of [["English", "English\n"], ["한글", "한글\n"], ["    문장", "    문장\n    "]]) {
    await editor.load(chunks(source), { name: "enter.txt", bom: false });
    view.dispatch({ selection: { anchor: source.length } });
    const key = new window.KeyboardEvent("keydown", { key: "Enter", keyCode: 13, bubbles: true, cancelable: true });
    view.contentDOM.dispatchEvent(key);
    assert.equal(key.defaultPrevented, true);
    assert.equal(bytes(editor), expected);
    assert.equal(editor.undo(), true); assert.equal(bytes(editor), source);
  }
}));
test("CSV·TSV에서 Enter와 Shift+Tab은 칸 값인 공백과 탭을 지우지 않아", { skip: !helper }, () => fixture(async (editor, view) => {
  const press = (key: string, keyCode: number, shiftKey = false) => view.contentDOM.dispatchEvent(new window.KeyboardEvent("keydown", { key, keyCode, shiftKey, bubbles: true, cancelable: true }));
  for (const [name, source, at, expected] of [["a.tsv", "a\t\tb", 1, "a\n\t\tb"], ["a.tsv", "\tv1", 3, "\tv1\n"], ["a.csv", " a,b", 4, " a,b\n"], ["Makefile", "all:\n\techo", 10, "all:\n\techo\n\t"]] as const) {
    await editor.load(chunks(source), { name, bom: false });
    view.dispatch({ selection: { anchor: at } }); press("Enter", 13);
    assert.equal(bytes(editor), expected);
  }
  await editor.load(chunks("\t\tx"), { name: "a.tsv", bom: false });
  view.dispatch({ selection: { anchor: 3 } }); press("Tab", 9, true); assert.equal(bytes(editor), "\t\tx");
  view.contentDOM.dispatchEvent(new window.KeyboardEvent("keydown", { key: "[", code: "BracketLeft", keyCode: 219, ctrlKey: true, bubbles: true, cancelable: true })); assert.equal(bytes(editor), "\t\tx");
  press("Tab", 9); assert.equal(bytes(editor), "\t\tx\t");
}));
test("편집기 Enter에서 WebKit IME 확정과 네이티브 개행을 한 번만 반영해", { skip: !helper || !imeMacWebKit }, () => fixture(async (editor, view) => {
  await editor.load(chunks("한글"), { name: "enter.txt", bom: false });
  view.focus(); view.dispatch({ selection: { anchor: 2 } });
  const dispatch = (type: string, options: KeyboardEventInit) => {
    const event = new window.KeyboardEvent(type, { key: "Enter", code: "Enter", bubbles: true, cancelable: true, ...options });
    view.contentDOM.dispatchEvent(event); return event;
  };
  view.contentDOM.dispatchEvent(new window.CompositionEvent("compositionstart", { bubbles: true }));
  assert.equal(dispatch("keydown", { keyCode: 13, isComposing: true }).defaultPrevented, false);
  assert.equal(bytes(editor), "한글");
  view.contentDOM.dispatchEvent(new window.CompositionEvent("compositionend", { bubbles: true }));
  const paragraph = new window.InputEvent("beforeinput", { inputType: "insertParagraph", bubbles: true, cancelable: true });
  assert.equal(view.contentDOM.dispatchEvent(paragraph), true);
  const line = view.contentDOM.firstElementChild!.cloneNode(false) as HTMLElement;
  line.append(document.createElement("br")); view.contentDOM.append(line);
  document.getSelection()!.setBaseAndExtent(line, 0, line, 0);
  view.contentDOM.dispatchEvent(new window.InputEvent("input", { inputType: "insertParagraph", bubbles: true }));
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(bytes(editor), "한글\n");
  assert.equal(dispatch("keydown", { keyCode: 229 }).defaultPrevented, false);
  assert.equal(bytes(editor), "한글\n");
  dispatch("keyup", { keyCode: 13 });
  assert.equal(dispatch("keydown", { keyCode: 13 }).defaultPrevented, true);
  assert.equal(view.contentDOM.dispatchEvent(new window.InputEvent("beforeinput", { inputType: "insertParagraph", bubbles: true, cancelable: true })), false);
  assert.equal(bytes(editor), "한글\n\n");
  dispatch("keyup", { keyCode: 13 });
  assert.equal(view.contentDOM.dispatchEvent(new window.InputEvent("beforeinput", { inputType: "insertParagraph", bubbles: true, cancelable: true })), true);
}));
test("편집기 Tab은 4칸·2칸 공백과 선택 줄 들여쓰기·Shift+Tab·Undo를 지원해", { skip: !helper }, () => fixture(async (editor, view) => {
  const { indentUnit } = await import("@codemirror/language");
  const { isolateHistory } = await import("@codemirror/commands");
  const press = (shiftKey = false) => {
    const event = new window.KeyboardEvent("keydown", { key: "Tab", keyCode: 9, shiftKey, bubbles: true, cancelable: true });
    view.contentDOM.dispatchEvent(event);
    assert.equal(event.defaultPrevented, true);
  };
  await editor.load(chunks("ab\r\n\tcd"), { name: "indent.txt", bom: true });
  const original = bytes(editor);
  assert.equal(view.state.tabSize, 4); assert.equal(view.state.facet(indentUnit), "    ");
  view.dispatch({ selection: { anchor: 1 } });
  press(); assert.equal(bytes(editor), "\ufeffa    b\r\n\tcd");
  assert.equal(editor.undo(), true); assert.equal(bytes(editor), original);
  const checkpoint = editor.checkpoint(), doc = view.state.doc, version = editor.version;
  editor.setPreferences({ ...DEFAULT_PREFERENCES, indentSize: 2 });
  assert.strictEqual(view.state.doc, doc); assert.equal(editor.version, version);
  assert.equal(view.state.tabSize, 2); assert.equal(view.state.facet(indentUnit), "  ");
  view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
  press(); assert.equal(bytes(editor), "\ufeff  ab\r\n  \tcd");
  view.dispatch({ annotations: isolateHistory.of("full") });
  press(true); assert.equal(bytes(editor), "\ufeffab\r\n  cd");
  assert.equal(editor.undo(), true); assert.equal(bytes(editor), "\ufeff  ab\r\n  \tcd");
  editor.restore(checkpoint);
  assert.equal(view.state.tabSize, 2);
  assert.equal(bytes(editor), original);
}));
test("편집기 Tab은 Escape 뒤 포커스 이동을 허용하고 IME 조합을 편집하지 않아", { skip: !helper }, () => fixture(async (editor, view) => {
  await editor.load(chunks("한글"), { name: "hangul.md", bom: false });
  const press = (key: string, keyCode: number, isComposing = false, shiftKey = false) => {
    const event = new window.KeyboardEvent("keydown", { key, keyCode, isComposing, shiftKey, bubbles: true, cancelable: true });
    view.contentDOM.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const doc = view.state.doc;
  press("Escape", 27); assert.equal(press("Tab", 9), false);
  press("Escape", 27); assert.equal(press("Tab", 9, false, true), false);
  press("x", 88); // 임시 Tab 포커스 이동 모드를 끝내.
  view.contentDOM.dispatchEvent(new window.CompositionEvent("compositionstart", { bubbles: true }));
  assert.equal(press("Tab", 9, true), false);
  assert.equal(press("Tab", 229), false);
  assert.equal(press("Tab", 9), true, "일반 Tab 기본 동작으로 편집기 초점을 잃지 않아");
  view.contentDOM.dispatchEvent(new window.CompositionEvent("compositionend", { bubbles: true }));
  assert.strictEqual(view.state.doc, doc);
  // WebKit의 조합 종료 직후 키를 CodeMirror가 IME 입력으로 처리할 시간을 지나.
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(press("Tab", 9), true); assert.equal(bytes(editor), "    한글");
}));
test("편집기 설정 v1의 누락 필드는 기본값으로 읽고 잘못된 서체·크기는 거부해", async () => {
  const { checkedDisplayPreferences } = await import("./editor.ts");
  const { editorFont, indentSize, ...legacy } = DEFAULT_PREFERENCES;
  const restored = checkedDisplayPreferences({ ...legacy, readerFont: "IBM Plex Sans KR" });
  assert.equal(restored.editorFont, "monospace"); assert.equal(restored.indentSize, 4);
  assert.equal(restored.readerFont, "IBM Plex Sans KR");
  for (const editorFont of [null, "", ".hidden", " Font", "bad;name", "bad\u0085name", "F".repeat(129)]) {
    assert.throws(() => checkedDisplayPreferences({ ...legacy, editorFont }), /설정/);
  }
  for (const indentSize of [null, "2", 0, 3, 8, 2.5]) {
    assert.throws(() => checkedDisplayPreferences({ ...legacy, indentSize }), /설정/);
  }
});
test("표시 reconfigure는 BOM/EOL·버전·선택·scroll·Undo를 보존하고 글자/줄번호만 바꿔", { skip: !helper }, () => fixture(async (editor, view) => {
  const source = "# 제목\r\n본문😀\r끝";
  await editor.load(chunks(source), { name: "case.md", bom: true });
  editor.insert("!", 0);
  const old = bytes(editor), version = editor.version, selection = editor.selection, doc = view.state.doc;
  view.scrollDOM.scrollTop = 37; view.scrollDOM.scrollLeft = 11;
  editor.setPreferences?.({ ...DEFAULT_PREFERENCES, editorFontSize: 22, lineNumbers: false });
  assert.equal(getComputedStyle(view.dom).fontSize, "22px");
  assert.equal(view.dom.querySelector(".cm-lineNumbers"), null);
  assert.strictEqual(view.state.doc, doc); assert.equal(editor.version, version);
  assert.deepEqual(editor.selection, selection); assert.equal(bytes(editor), old);
  assert.equal(view.scrollDOM.scrollTop, 37); assert.equal(view.scrollDOM.scrollLeft, 11);
  assert.throws(() => editor.setPreferences({ ...DEFAULT_PREFERENCES, editorFontSize: 29 }));
  assert.equal(editor.version, version); assert.equal(getComputedStyle(view.dom).fontSize, "22px");
  assert.equal(editor.undo(), true); assert.equal(bytes(editor), "\ufeff" + source);
  assert.equal(editor.redo(), true); assert.equal(bytes(editor), old);
}));
test("Reader 스타일은 editor와 독립이고 표시 변경에 본문 DOM·reader scroll을 다시 만들지 않아", { skip: !helper }, () => fixture(async (editor, view, parent) => {
  await editor.load(chunks("# 제목\n\n본문"), { name: "reader.md", bom: false });
  editor.setReader(true);
  const reader = parent.querySelector<HTMLElement>(".nw-reader")!, child = reader.querySelector("h1");
  assert.ok(child, "실제 sanitizer/Reader 본문 DOM이 있어야 해");
  reader.scrollTop = 19;
  editor.setPreferences?.({ ...DEFAULT_PREFERENCES, editorFontSize: 20, readerStyle: "night", readerFont: "serif", readerFontSize: 24, readerLineHeight: 2.1, readerWidth: 600 });
  const content = parent.querySelector<HTMLElement>(".nw-reader-content");
  assert.equal(content?.style.fontSize, "24px"); assert.equal(content?.style.maxWidth, "600px");
  assert.equal(content?.style.lineHeight, "2.1"); assert.match(content?.style.fontFamily ?? "", /serif/);
  assert.equal(reader.dataset.readerStyle, "night"); assert.equal(getComputedStyle(view.dom).fontSize, "20px");
  assert.strictEqual(reader.querySelector("h1"), child); assert.equal(reader.scrollTop, 19);
  assert.equal(editor.version, 1); assert.equal(bytes(editor), "# 제목\n\n본문");
}));
test("Reader는 CM 중요 스타일보다 우선해 원문만 숨기고 semantic 표·선택·Undo를 유지해", { skip: !helper }, () => fixture(async (editor, view, parent) => {
  const source = "# 제목\r\n\r\n| 이름 | 값 |\r\n| --- | --- |\r\n| 가 | 나 |\r\n";
  await editor.load(chunks(source), { name: "table.md", bom: true });
  editor.insert("!", 4);
  const doc = view.state.doc, version = editor.version, selection = editor.selection;
  view.scrollDOM.scrollTop = 31;
  editor.setReader(true);
  // 실제 cascade 계산은 별도 headless Chromium 통제에서 검증해.
  assert.equal(view.dom.style.getPropertyValue("display"), "none");
  assert.equal(view.dom.style.getPropertyPriority("display"), "important");
  const table = parent.querySelector(".nw-reader-content table")!;
  assert.ok(table); assert.equal(table.querySelectorAll("th").length, 2); assert.equal(table.querySelectorAll("td").length, 2);
  assert.deepEqual([...table.querySelectorAll("td")].map(cell => cell.textContent), ["가", "나"]);
  editor.setReader(false);
  assert.equal(view.dom.style.getPropertyValue("display"), "");
  assert.strictEqual(view.state.doc, doc); assert.equal(editor.version, version); assert.deepEqual(editor.selection, selection);
  assert.equal(editor.undo(), true); assert.equal(bytes(editor), "\ufeff" + source);
  assert.equal(editor.redo(), true); assert.equal(bytes(editor), "\ufeff" + source.replace("# 제목", "# 제목!"));
}));
test("설정은 새 load에 유지하고 probe 명시 wrap과 긴 줄 guard가 우선해", { skip: !helper }, () => fixture(async (editor, view) => {
  editor.setPreferences?.({ ...DEFAULT_PREFERENCES, editorFontSize: 21, lineWrapping: true, lineNumbers: false });
  await editor.load(chunks("abc"), { name: "a.txt", bom: false });
  assert.equal(editor.displayState.requestedLineWrapping, true);
  assert.equal(getComputedStyle(view.dom).fontSize, "21px");
  await editor.load(chunks("abc"), { name: "probe.txt", bom: false, display: { syntax: "off", lineWrapping: false } });
  assert.equal(editor.displayState.lineWrapping, false);
  editor.setPreferences?.({ ...DEFAULT_PREFERENCES, editorFontSize: 23, lineWrapping: true });
  assert.equal(editor.displayState.requestedLineWrapping, false);
  await editor.load(chunks("x".repeat(100001)), { name: "long.txt", bom: false });
  assert.equal(editor.displayState.requestedLineWrapping, true); assert.equal(editor.displayState.lineWrapping, false);
  assert.ok(editor.displayState.wrapDegradedReason);
}));
test("목차는 ATX/Setext 실제 구문만 수집하고 stale 이동을 거부해", { skip: !helper }, () => fixture(async (editor, view, parent) => {
  const source = "## 첫 제목\n\n두 번째\n===\n\n```md\n# 가짜\n```\n\n<!--\n# 숨김\n-->\n\n본문\n";
  await editor.load(chunks(source), { name: "outline.md", bom: false });
  const outline = editor.getOutline?.() ?? { entries: [], version: editor.version };
  assert.deepEqual(outline.entries.map((e: any) => [e.level, e.title]), [[2, "첫 제목"], [1, "두 번째"]]);
  const version = editor.version;
  assert.equal(editor.navigateOutline(outline.entries[1].from, version), true);
  assert.equal(editor.selection.anchor, source.indexOf("두 번째"));
  editor.setReader(true);
  assert.equal(editor.navigateOutline(0, version), true);
  assert.equal(editor.selection.anchor, 0);
  editor.setReader(false); editor.insert("x", editor.length);
  const before = editor.selection;
  assert.equal(editor.navigateOutline(0, version), false); assert.deepEqual(editor.selection, before);
  assert.equal(editor.version, version + 1);
}));
test("목차 문서/제목 예산과 syntax off는 명시 partial이며 본문을 바꾸지 않아", { skip: !helper }, () => fixture(async (editor) => {
  await editor.load(chunks("# " + "가".repeat(240)), { name: "title.md", bom: false });
  const title = editor.getOutline?.() ?? { entries: [] };
  assert.equal([...title.entries[0]?.title ?? ""].length, 200); assert.ok(title.notice);
  await editor.load(chunks(Array.from({ length: 501 }, (_, i) => `# 제목 ${i}`).join("\n\n")), { name: "many.md", bom: false });
  const many = editor.getOutline(); assert.ok(many.entries.length <= 500); assert.equal(many.complete, false); assert.ok(many.notice);
  await editor.load(chunks("# 제목"), { name: "off.md", bom: false, display: { syntax: "off", lineWrapping: false } });
  assert.equal(editor.getOutline().complete, false);
  await editor.load(chunks("x".repeat(4194305)), { name: "budget.md", bom: false });
  const limited = editor.getOutline(); assert.equal(limited.entries.length, 0); assert.equal(limited.complete, false); assert.ok(limited.notice);
}));

test("탭 checkpoint는 같은 CM state·혼합 EOL/BOM·Undo·선택·Reader·스크롤과 snapshot 불변을 유지해", { skip: !helper }, () => fixture(async (editor, view, parent) => {
  const source = "# 제목\r\n본문\r끝\n";
  await editor.load(chunks(source), { name: "first.md", bom: true });
  editor.insert("!", 0); view.scrollDOM.scrollTop = 31; view.scrollDOM.scrollLeft = 9;
  editor.setReader(true); parent.querySelector(".nw-reader").scrollTop = 24;
  const first = editor.checkpoint(), frozen = editor.snapshot(), expected = bytes(editor);
  await editor.load(chunks("SELECT 1;"), { name: "second.sql", bom: false }); editor.setReader(false);
  editor.insert("-- ", 0); view.scrollDOM.scrollTop = 77; const second = editor.checkpoint();
  editor.restore(first);
  assert.strictEqual(view.state.doc, first.state.doc); assert.deepEqual(editor.selection, { anchor: first.state.selection.main.anchor, head: first.state.selection.main.head });
  assert.equal(editor.version, first.version); assert.equal(bytes(editor), expected);
  assert.equal(parent.querySelector(".nw-reader").style.display, "block");
  assert.equal(parent.querySelector(".nw-reader").scrollTop, 24);
  editor.setReader(false); assert.equal(editor.undo(), true); assert.equal(bytes(editor), "\ufeff" + source);
  assert.equal([...frozen.chunks].join(""), expected);
  editor.restore(second); await new Promise(resolve => setTimeout(resolve, 40)); assert.equal(view.scrollDOM.scrollTop, 77);
  assert.equal(parent.querySelector(".nw-editor-status").textContent, second.status);
  assert.equal(bytes(editor), "-- SELECT 1;"); assert.equal(editor.undo(), true); assert.equal(bytes(editor), "SELECT 1;");
}));

test("restore는 진행 중 load와 검색의 낡은 결과가 활성 탭을 바꾸지 못하게 해", { skip: !helper }, () => fixture(async (editor, view) => {
  await editor.load(chunks("현재 탭"), { name: "first.txt", bom: false });
  const first = editor.checkpoint(); let resume: () => void;
  const blocked = new Promise<void>(resolve => { resume = resolve; });
  const load = editor.load((async function* () { await blocked; yield "낡은 결과"; })(), { name: "stale.txt", bom: false });
  editor.restore(first); resume!(); await assert.rejects(load, /stale/);
  assert.equal(bytes(editor), "현재 탭"); assert.strictEqual(view.state.doc, first.state.doc);
  await editor.load(chunks("x".repeat(200000)), { name: "search.txt", bom: false });
  const search = editor.findAsync("absent"); editor.restore(first);
  await assert.rejects(search, /새 검색|문서 변경|오래|stale/i); assert.equal(bytes(editor), "현재 탭");
}));

test("B02 A→B→A는 본문 재계산 없이 파일명/줄/EOL 상태 안내를 복원해", { skip: !helper }, () => fixture(async (editor, view, parent) => {
  await editor.load(chunks("one\r\ntwo\r"), { name: "A.txt", bom: true });
  const a = editor.checkpoint(), status = parent.querySelector(".nw-editor-status");
  assert.match(status.textContent, /A.txt.*CRLF 1\/CR 1/);
  await editor.load(chunks("other\n"), { name: "B.txt", bom: false }); assert.match(status.textContent, /B.txt/);
  editor.restore(a); assert.equal(status.textContent, a.status); assert.strictEqual(view.state.doc, a.state.doc);
}));

test("THEME 18개 선택 배경·글자 대비와 CM 포커스·구문 토큰 표시를 검증해", { skip: !helper }, () => fixture(async (editor, view) => {
  const { THEMES } = await import("./themes.ts");
  const rgb = (hex: string) => hex.slice(1).match(/../g)!.map(value => parseInt(value, 16));
  const css = (hex: string) => `rgb(${rgb(hex).join(", ")})`;
  const luminance = (hex: string) => rgb(hex).map(value => value / 255)
    .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
    .reduce((result, value, channel) => result + value * [0.2126, 0.7152, 0.0722][channel], 0);
  const contrast = (a: string, b: string) => {
    const values = [luminance(a) + 0.05, luminance(b) + 0.05];
    return Math.max(...values) / Math.min(...values);
  };
  await editor.load(chunks("SELECT 1"), { name: "contrast.sql", bom: false });
  const marker = document.createElement("div"); marker.className = "cm-selectionBackground";
  for (const { id, semantic: s } of THEMES) {
    assert.ok(contrast(s.editorSelection, s.background) >= 3, id);
    assert.ok(contrast(s.editorSelectionText, s.editorSelection) >= 4.5, id);
    editor.setPreferences({ ...DEFAULT_PREFERENCES, appThemeId: id });
    view.dispatch({ selection: { anchor: 0, head: 6 } });
    const selected = view.contentDOM.querySelector(".nw-selection-text");
    assert.equal(selected?.textContent, "SELECT");
    assert.equal(getComputedStyle(selected).color, css(s.editorSelectionText));
    const active = view.contentDOM.querySelector(".cm-activeLine");
    assert.equal(getComputedStyle(active).boxShadow, "none"); // 강조색 세로줄 장식 없음(사용자 AI slop 지적)
    assert.equal(getComputedStyle(active).backgroundColor, "rgba(0, 0, 0, 0)");
    view.scrollDOM.querySelector(".cm-selectionLayer").append(marker);
    for (const focused of [false, true]) {
      view.dom.classList.toggle("cm-focused", focused);
      assert.equal(getComputedStyle(marker).backgroundColor, css(s.editorSelection));
    }
    marker.remove();
    assert.ok([...document.styleSheets].flatMap(sheet => [...sheet.cssRules]).some(rule =>
      rule.cssText.includes(".cm-content") && rule.cssText.includes("::selection") && rule.cssText.includes(css(s.editorSelection))));
    view.dispatch({ selection: { anchor: 0 } });
    assert.equal(view.contentDOM.querySelector(".nw-selection-text"), null);
  }
}));

test("THEME 18개 전환은 본문/BOM/EOL·Undo·선택·버전·Reader를 보존하고 restore에 최신 theme를 적용해", { skip: !helper }, () => fixture(async (editor, view, parent) => {
  const { THEMES } = await import("./themes.ts");
  const { checkedDisplayPreferences } = await import("./editor.ts");
  const { appThemeId: _omitted, ...old } = DEFAULT_PREFERENCES;
  assert.equal(checkedDisplayPreferences(old).appThemeId, "noteweave");
  assert.throws(() => checkedDisplayPreferences({ ...DEFAULT_PREFERENCES, appThemeId: "unknown" }), /테마/);
  await editor.load(chunks("# 제목\r\n본문\r끝\n"), { name: "theme.md", bom: true }); editor.insert("!", 0);
  view.scrollDOM.scrollTop = 37; view.scrollDOM.scrollLeft = 11;
  const checkpoint = editor.checkpoint(), doc = view.state.doc, snapshot = bytes(editor), version = editor.version, selection = editor.selection;
  editor.setReader(true); const reader = parent.querySelector(".nw-reader"), heading = reader.querySelector("h1");
  reader.scrollTop = 19; const readerBackground = reader.style.backgroundColor;
  for (const theme of THEMES) {
    editor.setPreferences({ ...DEFAULT_PREFERENCES, appThemeId: theme.id });
    assert.strictEqual(view.state.doc, doc); assert.equal(bytes(editor), snapshot); assert.equal(editor.version, version); assert.deepEqual(editor.selection, selection);
    assert.strictEqual(reader.querySelector("h1"), heading); assert.equal(reader.style.backgroundColor, readerBackground);
    assert.equal(view.scrollDOM.scrollTop, 37); assert.equal(view.scrollDOM.scrollLeft, 11); assert.equal(reader.scrollTop, 19);
    assert.equal(getComputedStyle(view.dom).backgroundColor, theme.semantic.background.startsWith("#") ? `rgb(${parseInt(theme.semantic.background.slice(1,3),16)}, ${parseInt(theme.semantic.background.slice(3,5),16)}, ${parseInt(theme.semantic.background.slice(5,7),16)})` : theme.semantic.background);
  }
  const latest = THEMES.at(-1); editor.restore(checkpoint);
  assert.strictEqual(view.state.doc, doc); assert.equal(editor.version, version); assert.deepEqual(editor.selection, selection);
  assert.equal(getComputedStyle(view.dom).backgroundColor, `rgb(${parseInt(latest.semantic.background.slice(1,3),16)}, ${parseInt(latest.semantic.background.slice(3,5),16)}, ${parseInt(latest.semantic.background.slice(5,7),16)})`);
  assert.equal(editor.undo(), true); assert.equal(bytes(editor), "\ufeff# 제목\r\n본문\r끝\n");
}));

test("RECENT position은 본문/history/스타일을 유지하고 clamp·잘못된 값·낡은 문서를 가드해", { skip: !helper }, () => fixture(async (editor, view, parent) => {
  await editor.load(chunks("# 제목\r\n본문"), { name: "position.md", bom: true }); editor.insert("!", 0);
  const doc = view.state.doc, version = editor.version, before = bytes(editor);
  editor.setPreferences({ ...DEFAULT_PREFERENCES, appThemeId: "one-dark", readerStyle: "sepia" });
  assert.deepEqual(editor.restorePosition({ anchor: 9999, head: -3, scrollTop: -8, scrollLeft: 4, readerTop: 17, readerOn: true }, version), { restored: true, clamped: true });
  assert.deepEqual(editor.selection, { anchor: doc.length, head: 0 }); assert.equal(editor.getPosition().readerOn, true); assert.equal(editor.getPosition().readerTop, 17);
  assert.strictEqual(view.state.doc, doc); assert.equal(editor.version, version); assert.equal(bytes(editor), before);
  assert.equal(parent.querySelector('.nw-reader').dataset.readerStyle, "sepia");
  assert.equal(editor.restorePosition({ ...editor.getPosition(), scrollTop: Infinity }, version).restored, false);
  assert.equal(editor.restorePosition(editor.getPosition(), version + 1).restored, false);
  editor.setReader(false); assert.equal(editor.undo(), true); assert.equal(bytes(editor), "\ufeff# 제목\r\n본문");
  const pos = { anchor: 0, head: 0, scrollTop: 333, scrollLeft: 4, readerTop: 0, readerOn: false };
  editor.restorePosition(pos, editor.version); await editor.load(chunks("다른 문서"), { name: "other.txt", bom: false }); view.scrollDOM.scrollTop = 7;
  await new Promise(resolve => setTimeout(resolve, 40)); assert.equal(view.scrollDOM.scrollTop, 7);
}));
test("WINDOW 종료 잠금은 준비된 Transaction·insert·Undo·paste·load/restore를 막고 resume은 상태를 보존해", { skip: !helper }, () => fixture(async (editor, view) => {
  await editor.load(chunks("abc\r\n끝"), { name: "lock.md", bom: true });
  editor.insert("!"); const before = bytes(editor), cp = editor.checkpoint(), version = editor.version;
  const prepared = view.state.update({ changes: { from: 0, insert: "late" } });
  editor.setInteractionSuspended(true);
  assert.equal(view.contentDOM.getAttribute("contenteditable"), "false");
  assert.equal(view.state.readOnly, true);
  view.dispatch(prepared); view.dispatch({ changes: { from: 0, insert: "IME" } });
  editor.insert("API"); editor.undo(); editor.redo(); editor.paste({ plain: "paste" });
  assert.throws(() => editor.restore(cp), /종료 준비/);
  assert.throws(() => editor.clear(), /종료 준비/);
  await assert.rejects(editor.load(chunks("late"), { name: "late.txt", bom: false }), /종료 준비/);
  assert.equal(bytes(editor), before); assert.equal(editor.version, version);
  assert.deepEqual(view.state.selection, cp.state.selection);
  editor.setInteractionSuspended(false);
  assert.equal(view.state.readOnly, false); assert.equal(view.contentDOM.getAttribute("contenteditable"), "true");
  assert.equal(editor.undo(), true); assert.equal(bytes(editor), "\uFEFFabc\r\n끝");
  editor.redo(); assert.equal(bytes(editor), before);
}));
test("READER 상대 문서 href는 sanitize 뒤 callback만 호출하고 위험 주소·기본탐색·stale를 막아", { skip: !helper }, async () => {
  const { safeReaderHref } = await import('./editor.ts');
  for (const href of ['next.md', '../next.sql', 'my%20note.txt', 'https://example.test/x', 'mailto:test@example.test', '#part']) assert.equal(safeReaderHref(href), true, href);
  for (const href of ['javascript:alert(1)', 'file:///private/a.md', '//example.test/a.md', '/a.md', 'a\\b.md', '%6aavascript%3aalert(1)', '%68ttps://example.test', '%252f%252fexample.test/a.md', 'a%00.md', 'ftp://example.test/a.md', 'a'.repeat(1025)]) assert.equal(safeReaderHref(href), false, href);
  const clicked: any[] = [];
  await fixture(async (editor, view, parent) => {
    await editor.load(chunks('[다음](next.md) [외부](https://example.test) <a href="javascript&#58;alert(1)" onclick="evil()">위험</a><a href="file:///a.md">파일</a><a href="javascript:evil()" data-reader-href="next.md">위조</a><img src="https://example.test/a.png"><script>evil()</script>'), { name: 'reader.md', bom: false });
    editor.setReader(true); const article = parent.querySelector('.nw-reader-content')!;
    assert.equal(article.querySelector('script,img,[onclick]'), null); assert.equal(article.querySelector('a[href^="javascript"],a[href^="file:"]'), null);
    const anchor = article.querySelector<HTMLAnchorElement>('a[data-reader-href="next.md"]')!; const doc = view.state.doc, version = editor.version;
    anchor.focus(); assert.strictEqual(document.activeElement, anchor);
    const keyboard = new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }); anchor.dispatchEvent(keyboard); assert.equal(keyboard.defaultPrevented, true);
    const event = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }); anchor.dispatchEvent(event);
    assert.equal(event.defaultPrevented, true); assert.deepEqual(clicked, [['next.md', version], ['next.md', version]]); assert.strictEqual(view.state.doc, doc);
    for (const link of article.querySelectorAll('a')) {
      assert.ok(link.getAttribute('href') === '#' || link.getAttribute('href') === null);
      for (const type of ['contextmenu', 'dragstart', 'auxclick']) link.dispatchEvent(new dom.window.Event(type, { bubbles: true, cancelable: true }));
    }
    const spoof = [...article.querySelectorAll('a')].find(link => link.textContent === '위조')!; assert.equal(spoof.getAttribute('data-reader-href'), null);
    assert.equal(clicked.length, 2);
    editor.insert('new'); const stale = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }); anchor.dispatchEvent(stale);
    assert.equal(stale.defaultPrevented, true); assert.equal(clicked.length, 2); assert.match(parent.querySelector('.nw-editor-status')!.textContent!, /문서가 바뀌었어/);
  }, { diagnostics: false, onReaderLink: (href: string, version: number) => clicked.push([href, version]) });
});
test("DIAGNOSTICS desktop 모드는 일상 parser/렌더 측정만 숨기고 로딩 실패·붙여넣기·긴줄 안내를 유지해", { skip: !helper }, () => fixture(async (editor, view, parent) => {
  await editor.load(chunks('# 제목'), { name: 'human.md', bom: true });
  const status = parent.querySelector('.nw-editor-status')!; assert.doesNotMatch(status.textContent!, /parser|UTF-16|렌더.*ms/); assert.match(status.textContent!, /human.md.*EOL/);
  editor.setReader(true); assert.doesNotMatch(status.textContent!, /parser|UTF-16|렌더.*ms/);
  const paste = new dom.window.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(paste, 'clipboardData', { value: { getData: () => '', types: ['Files'] } }); view.contentDOM.dispatchEvent(paste);
  assert.match(status.textContent!, /원문으로 전환/);
  await assert.rejects(editor.load((async function* () { throw new Error('합성 읽기 실패'); })(), { name: 'fail.txt', bom: false })); assert.match(status.textContent!, /불러오지 못했어/);
  editor.setPreferences({ ...DEFAULT_PREFERENCES, lineWrapping: true }); await editor.load(chunks('x'.repeat(100001)), { name: 'long.txt', bom: false });
  assert.equal(parent.querySelector('.nw-wrap-notice')!.hidden, false);
  const version = editor.version; assert.equal(editor.selectRange(1, 3, version), true); assert.deepEqual(editor.selection, { anchor: 1, head: 3 }); assert.equal(editor.selectRange(0, 2, version - 1), false);
}, { diagnostics: false }));
test("READER host 목적지만 보관하고 native context/drag에 노출되는 href는 내부 placeholder야", { skip: !helper }, () => fixture(async (editor, _view, parent) => {
  await editor.load(chunks('[외부](https://example.test) <a href="next.md" data-reader-href="https://spoof.test">원문 위조</a> <a data-reader-href="next.md">주소 없는 위조</a>'), { name: 'host-links.md', bom: false }); editor.setReader(true);
  const anchors = [...parent.querySelectorAll<HTMLAnchorElement>('.nw-reader a')];
  assert.ok(anchors.every(anchor => anchor.getAttribute('href') === '#' || anchor.getAttribute('href') === null));
  assert.equal(anchors[0].getAttribute('data-reader-href'), 'https://example.test');
  assert.equal(anchors[1].getAttribute('data-reader-href'), 'next.md'); assert.equal(anchors[2].getAttribute('data-reader-href'), null);
}));
// 구현 CRC table을 쓰지 않는 합성 PNG 생성기야. 실제 시스템 clipboard/FS는 사용하지 않아.
function pngChunk(type: string, data = Buffer.alloc(0)) {
  const head = Buffer.alloc(8); head.writeUInt32BE(data.length); head.write(type, 4, 'ascii'); const input = Buffer.concat([Buffer.from(type), data]); let crc = 0xffffffff;
  for (const byte of input) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); }
  const tail = Buffer.alloc(4); tail.writeUInt32BE((crc ^ 0xffffffff) >>> 0); return Buffer.concat([head, data, tail]);
}
function pngFixture(width = 1, height = 1, malformed = false) {
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header.set([8, 6, 0, 0, 0], 8);
  const idat = malformed ? Buffer.from([0x78, 0x9c, 1, 2, 3, 4, 5, 6]) : deflateSync(Buffer.alloc((width * 4 + 1) * height), { level: 0 });
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', header), pngChunk('sRGB', Buffer.from([0])), pngChunk('IDAT', idat), pngChunk('IEND')]);
}
function pngFile(bytes: Uint8Array, options: { delayed?: boolean; size?: number; type?: string; actual?: Uint8Array } = {}) {
  const file = new dom.window.File([bytes], 'synthetic.png', { type: options.type ?? 'image/png' }); let reads = 0, finish: Function | undefined, reject: Function | undefined;
  if (options.size !== undefined) Object.defineProperty(file, 'size', { value: options.size });
  Object.defineProperty(file, 'arrayBuffer', { value: () => { reads++; return options.delayed ? new Promise((resolve, fail) => { finish = resolve; reject = fail; }) : Promise.resolve(Uint8Array.from(options.actual ?? bytes).buffer); } });
  return { file, get reads() { return reads; }, finish: () => finish!(Uint8Array.from(options.actual ?? bytes).buffer), reject: (error: Error) => reject!(error) };
}
function pasteFiles(target: Element, files: any[], plain = '', html = '<meta charset="utf-8"><img src="https://alternative.test/a.png" alt="대체">') {
  const event = new dom.window.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { files, items: files.map(file => ({ kind: 'file', type: file.type })), types: ['Files', 'text/plain', 'text/html'], getData: (type: string) => type === 'text/plain' ? plain : html } });
  target.dispatchEvent(event); assert.equal(event.defaultPrevented, true);
}
const settlePng = () => new Promise(resolve => setTimeout(resolve, 20));
test("PNG 명시 File 한개를 bytes 그대로 한번 넣고 BOM/EOL/선택·한번Undo를 보존해", { skip: !helper }, () => fixture(async (editor, view) => {
  const { encodeClipboardPng } = await import('./clipboard-image.ts'); const png = pngFixture(), expected = encodeClipboardPng(png); const beforeBytes = Buffer.from(png);
  await editor.load(chunks('앞\r\n끝\r'), { name: 'image.md', bom: true }); editor.insert('typed', 0); editor.selectRange(0, 5, editor.version); const before = bytes(editor), version = editor.version;
  const file = pngFile(png); pasteFiles(view.contentDOM, [file.file]); await settlePng();
  assert.equal(file.reads, 1); assert.equal(editor.version, version + 1); assert.deepEqual(png, beforeBytes);
  assert.equal(bytes(editor), '\uFEFF' + expected.markdown + '앞\r\n끝\r'); assert.deepEqual(Buffer.from(expected.dataUri.split(',')[1], 'base64'), png);
  assert.equal(editor.undo(), true); assert.equal(bytes(editor), before); assert.equal(editor.undo(), true); assert.equal(bytes(editor), '\uFEFF앞\r\n끝\r');
}));
test("PNG 크기/MIME/개수는 File 읽기 전에 거부하고 실제bytes/실패에도 대체삽입하지 않아", { skip: !helper }, () => fixture(async (editor, view, parent) => {
  await editor.load(chunks('keep'), { name: 'image.md', bom: false }); const original = view.state.doc;
  for (const options of [{ size: 262145 }, { type: 'image/jpeg' }]) { const file = pngFile(pngFixture(), options); pasteFiles(view.contentDOM, [file.file]); await settlePng(); assert.equal(file.reads, 0); assert.strictEqual(view.state.doc, original); }
  const first = pngFile(pngFixture()), second = pngFile(pngFixture()); pasteFiles(view.contentDOM, [first.file, second.file]); await settlePng(); assert.equal(first.reads + second.reads, 0);
  const mismatch = pngFile(pngFixture(), { actual: new Uint8Array(262145) }); pasteFiles(view.contentDOM, [mismatch.file]); await settlePng(); assert.strictEqual(view.state.doc, original);
  const bad = pngFile(new Uint8Array(70)); pasteFiles(view.contentDOM, [bad.file]); await settlePng(); assert.strictEqual(view.state.doc, original); assert.match(parent.querySelector('.nw-editor-status')!.textContent!, /기존 본문.*그대로/);
  const failed = pngFile(pngFixture(), { delayed: true }); pasteFiles(view.contentDOM, [failed.file]); failed.reject(new Error('합성 File 실패')); await settlePng(); assert.strictEqual(view.state.doc, original);
}));
test("PNG 읽기중 입력·선택·설정·조합·Reader·종료잠금 세대변경은 모두 삽입을 거부해", { skip: !helper }, () => fixture(async (editor, view, parent) => {
  for (const mutate of [
    () => editor.insert('new'),
    () => { editor.selectRange(1, 2, editor.version); editor.selectRange(0, 0, editor.version); },
    () => editor.setPreferences({ ...DEFAULT_PREFERENCES, editorFontSize: 16 }),
    () => { view.contentDOM.dispatchEvent(new dom.window.CompositionEvent('compositionstart', { bubbles: true })); view.contentDOM.dispatchEvent(new dom.window.CompositionEvent('compositionend', { bubbles: true })); },
    () => { editor.setReader(true); editor.setReader(false); },
    () => { editor.setInteractionSuspended(true); editor.setInteractionSuspended(false); },
  ]) {
    await editor.load(chunks('keep'), { name: 'image.md', bom: false }); const file = pngFile(pngFixture(), { delayed: true }); pasteFiles(view.contentDOM, [file.file]); assert.equal(file.reads, 1); mutate(); const expected = bytes(editor); file.finish(); await settlePng(); assert.equal(bytes(editor), expected); assert.equal(parent.querySelectorAll('img').length, 0);
  }
  editor.setInteractionSuspended(true); const file = pngFile(pngFixture()); pasteFiles(view.contentDOM, [file.file]); assert.equal(file.reads, 0); editor.setInteractionSuspended(false);
}));
test("PNG 탭 checkpoint 전환·늦은 File 오류는 다른 문서/원래상태에 끼어들지 않아", { skip: !helper }, () => fixture(async (editor, view, parent) => {
  await editor.load(chunks('A'), { name: 'a.md', bom: false }); const a = editor.checkpoint(); const file = pngFile(pngFixture(), { delayed: true }); pasteFiles(view.contentDOM, [file.file]);
  await editor.load(chunks('B'), { name: 'b.md', bom: false }); const b = view.state.doc, status = parent.querySelector('.nw-editor-status')!.textContent; file.reject(new Error('old File error')); await settlePng(); assert.strictEqual(view.state.doc, b); assert.equal(parent.querySelector('.nw-editor-status')!.textContent, status);
  editor.restore(a); const again = pngFile(pngFixture(), { delayed: true }); pasteFiles(view.contentDOM, [again.file]); await editor.load(chunks('B'), { name: 'b.md', bom: false }); editor.restore(a); again.finish(); await settlePng(); assert.equal(bytes(editor), 'A');
}));
test("PNG SQL/TXT는 plain만 유지하고 Reader는 원문 동선 안내만 하며 파일을 읽지 않아", { skip: !helper }, () => fixture(async (editor, view, parent) => {
  for (const name of ['query.sql', 'note.txt']) {
    await editor.load(chunks('source'), { name, bom: false }); const file = pngFile(pngFixture()); pasteFiles(view.contentDOM, [file.file], 'exact\r\nplain', '<b>do not convert</b>'); await settlePng();
    assert.equal(file.reads, 0); assert.equal(bytes(editor), 'exact\nplainsource'); // 기존 삽입 위치의 LF 정책을 유지해.
    assert.match(parent.querySelector('.nw-editor-status')!.textContent!, /SQL\/TXT.*이미지를 넣지/);
  }
  await editor.load(chunks('# Reader'), { name: 'reader.md', bom: false }); editor.setReader(true); const file = pngFile(pngFixture()), doc = view.state.doc; pasteFiles(parent.querySelector('.nw-reader')!, [file.file]); await settlePng(); assert.equal(file.reads, 0); assert.strictEqual(view.state.doc, doc); assert.match(parent.querySelector('.nw-editor-status')!.textContent!, /원문으로 전환/);
}));
test("PNG Reader rawHTML도 같은검사·4개/512KiB를 지키고 원격src/위조속성을 파서에 넘기지 않아", { skip: !helper }, () => fixture(async (editor, _view, parent) => {
  const { encodeClipboardPng } = await import('./clipboard-image.ts'); const uri = encodeClipboardPng(pngFixture()).dataUri;
  const source = `![1](${uri})\n<img src="${uri}" alt="2" srcset="https://remote.test/a" onerror="evil()" data-reader-href="evil" style="background:url(https://remote.test)">\n![3](${uri})\n<img src="${uri}" alt="4">\n![5](${uri})\n<img src="https://remote.test/a.png" alt="remote"><img src="file:///a.png"><img src="data:image/svg+xml,test"><iframe src="https://remote.test/"></iframe><template><img src="https://template.test/a.png"></template><noscript><img src="https://noscript.test/a.png"></noscript>`;
  const parsed: string[] = [], original = dom.window.DOMParser.prototype.parseFromString;
  dom.window.DOMParser.prototype.parseFromString = function (html: string, type: any) { parsed.push(String(html)); return original.call(this, html, type); };
  try { await editor.load(chunks(source), { name: 'budget.md', bom: false }); editor.setReader(true); } finally { dom.window.DOMParser.prototype.parseFromString = original; }
  assert.equal(parent.querySelectorAll('.nw-reader img').length, 4); assert.match(parent.querySelector('.nw-reader')!.textContent!, /한도 초과/); assert.equal(bytes(editor), source);
  assert.equal(parent.querySelector('.nw-reader [srcset],.nw-reader [onerror],.nw-reader img[data-reader-href],.nw-reader iframe'), null);
  assert.ok(parsed.length > 0); assert.ok(parsed.every(html => !/src=["'](?:https?:|file:|data:image\/svg)/i.test(html))); assert.ok(parsed.every(html => !/\bsrcset\s*=/i.test(html)));
  const image = parent.querySelector<HTMLImageElement>('.nw-reader img')!; assert.match(image.style.maxWidth, /100%/); assert.equal(image.style.maxHeight, '320px');
  const large = encodeClipboardPng(pngFixture(200, 200)).dataUri, summed = `![a](${large})\n![b](${large})\n![c](${large})`; await editor.load(chunks(summed), { name: 'sum.md', bom: false }); assert.equal(parent.querySelectorAll('.nw-reader img').length, 2); assert.match(parent.querySelector('.nw-reader')!.textContent!, /합쳐서 512KB/); assert.equal(bytes(editor), summed);
}));
test("PNG Reader decode 오류·옛error·2Mi파서예산은 원문과 다른 문서를 보존해", { skip: !helper }, () => fixture(async (editor, _view, parent) => {
  const { encodeClipboardPng, safeReaderPngDataUri } = await import('./clipboard-image.ts'); const uri = encodeClipboardPng(pngFixture(1, 1, true)).dataUri; assert.equal(safeReaderPngDataUri(uri), true, '구조검사는 semantic decode 성공 보장이 아니야');
  const source = `![decode](${uri})\n![old](${uri})\n![older](${uri})`; await editor.load(chunks(source), { name: 'decode.md', bom: false }); editor.setReader(true); const images = [...parent.querySelectorAll<HTMLImageElement>('.nw-reader img')]; assert.equal(images.length, 3);
  images[0].dispatchEvent(new dom.window.Event('error')); assert.match(parent.querySelector('.nw-editor-status')!.textContent!, /decode.*원문/); assert.equal(bytes(editor), source);
  let resume: Function | undefined; const pending = editor.load((async function* () { await new Promise(resolve => { resume = resolve; }); yield '# Other'; })(), { name: 'other.md', bom: false }); const loadingStatus = parent.querySelector('.nw-editor-status')!.textContent; images[1].dispatchEvent(new dom.window.Event('error')); assert.equal(parent.querySelector('.nw-editor-status')!.textContent, loadingStatus); resume!(); await pending; const status = parent.querySelector('.nw-editor-status')!.textContent; images[2].dispatchEvent(new dom.window.Event('error')); assert.equal(parent.querySelector('.nw-editor-status')!.textContent, status); assert.equal(bytes(editor), '# Other');
  await editor.load(chunks('x'.repeat(2 * 1024 * 1024) + `![large](${uri})`), { name: 'large.md', bom: false }); assert.equal(parent.querySelectorAll('.nw-reader img').length, 0); assert.match(parent.querySelector('.nw-reader')!.textContent!, /큰 문서|문서가 커서/);
}, { diagnostics: false }));
test("PNG Reader 보안파서는 HTML4Mi와 생성노드50000에서 미리 멈추고 throw도 원문을 보존해", { skip: !helper }, () => fixture(async (editor, _view, parent) => {
  const { defaultTreeAdapter } = await import('parse5'); const methods = ['createDocument', 'createDocumentFragment', 'createElement', 'createCommentNode', 'createTextNode'] as const;
  const originals = new Map<string, any>(); let allocated = 0;
  for (const method of methods) { const original = defaultTreeAdapter[method]; originals.set(method, original); (defaultTreeAdapter as any)[method] = (...args: any[]) => { allocated++; return (original as any)(...args); }; }
  try {
    const crowded = '<span>x</span>'.repeat(25000); await editor.load(chunks(crowded), { name: 'nodes.md', bom: true }); const version = editor.version; editor.setReader(true);
    assert.match(parent.querySelector('.nw-reader')!.textContent!, /문서가 길어서 읽기 화면을 만들지 못했어.*원문/); assert.equal(parent.querySelector('.nw-reader span'), null); assert.ok(allocated > 49000 && allocated <= 50000, `실제 생성 ${allocated}`); assert.equal(bytes(editor), '\uFEFF' + crowded); assert.equal(editor.version, version);
    allocated = 0; const expanded = '&'.repeat(900000); await editor.load(chunks(expanded), { name: 'expanded.md', bom: false }); assert.match(parent.querySelector('.nw-reader')!.textContent!, /문서가 길어서 읽기 화면을 만들지 못했어/); assert.equal(allocated, 0); assert.equal(bytes(editor), expanded);
  } finally { for (const method of methods) (defaultTreeAdapter as any)[method] = originals.get(method); }
  editor.setReader(false); await editor.load(chunks('keep'), { name: 'throw.md', bom: false }); const original = defaultTreeAdapter.createElement; defaultTreeAdapter.createElement = () => { throw new Error('합성 parser 예외'); };
  try { editor.setReader(true); assert.match(parent.querySelector('.nw-reader')!.textContent!, /오류.*원문 편집.*유지/); assert.equal(bytes(editor), 'keep'); } finally { defaultTreeAdapter.createElement = original; }
}, { diagnostics: false }));
test("PNG 두 비동기 paste는 마지막 세대만 한번 삽입하고 새 거부 이벤트도 옛삽입을 취소해", { skip: !helper }, () => fixture(async (editor, view, parent) => {
  const { encodeClipboardPng } = await import('./clipboard-image.ts'); await editor.load(chunks('keep'), { name: 'last.md', bom: false });
  const first = pngFile(pngFixture(), { delayed: true }), last = pngFile(pngFixture(), { delayed: true }); pasteFiles(view.contentDOM, [first.file]); pasteFiles(view.contentDOM, [last.file]); last.finish(); await settlePng(); const body = bytes(editor), status = parent.querySelector('.nw-editor-status')!.textContent; first.finish(); await settlePng();
  assert.equal(bytes(editor), encodeClipboardPng(pngFixture()).markdown + 'keep'); assert.equal(bytes(editor), body); assert.equal(parent.querySelector('.nw-editor-status')!.textContent, status); editor.undo(); assert.equal(bytes(editor), 'keep');
  const pending = pngFile(pngFixture(), { delayed: true }), refused = pngFile(pngFixture(), { type: 'image/jpeg' }); pasteFiles(view.contentDOM, [pending.file]); pasteFiles(view.contentDOM, [refused.file]); pending.finish(); await settlePng(); assert.equal(bytes(editor), 'keep'); assert.equal(refused.reads, 0);
}));
test("PNG compositionend 누락 후 load/restore/clear의 새 문서는 붙여넣고 옛File만 취소해", { skip: !helper }, () => fixture(async (editor, view) => {
  const { encodeClipboardPng } = await import('./clipboard-image.ts');
  for (const transition of ['load', 'restore', 'clear']) {
    await editor.load(chunks('B'), { name: 'b.md', bom: false }); const checkpoint = editor.checkpoint(); await editor.load(chunks('A'), { name: 'a.md', bom: false });
    const old = pngFile(pngFixture(), { delayed: true }); pasteFiles(view.contentDOM, [old.file]); view.contentDOM.dispatchEvent(new dom.window.CompositionEvent('compositionstart', { bubbles: true }));
    if (transition === 'restore') editor.restore(checkpoint); else { if (transition === 'clear') editor.clear(); await editor.load(chunks('B'), { name: 'b.md', bom: false }); }
    assert.equal(view.composing, false); const current = pngFile(pngFixture()); pasteFiles(view.contentDOM, [current.file]); await settlePng(); assert.equal(current.reads, 1, transition); assert.equal(bytes(editor), encodeClipboardPng(pngFixture()).markdown + 'B');
    const body = bytes(editor); old.finish(); await settlePng(); assert.equal(bytes(editor), body); editor.undo(); assert.equal(bytes(editor), 'B');
  }
}));

test("READER STYLE paper/sepia/night explicitly isolate color scheme and links from app theme", {skip:!helper},()=>fixture(async(editor,view,parent)=>{
 await editor.load(chunks('[link](noteweave:note/test-1)'),{name:'style.md',bom:true});editor.insert('prefix ',0);const doc=view.state.doc,version=editor.version,selection=editor.selection;
 editor.setReader(true);
 for(const appThemeId of ['one-dark','dracula','monokai'])for(const readerStyle of ['paper','sepia','night']){
  editor.setPreferences({...DEFAULT_PREFERENCES,appThemeId,readerStyle});const reader=parent.querySelector<HTMLElement>('.nw-reader')!;
  assert.equal(reader.style.colorScheme,readerStyle==='night'?'dark':'light');
  const anchor=reader.querySelector('a')!;const color=getComputedStyle(anchor).color;assert.notEqual(color,'rgb(158, 158, 255)');
  const luminance=(value:string)=>{const rgb=value.match(/\d+/g)!.slice(0,3).map(Number).map(v=>{const n=v/255;return n<=0.04045?n/12.92:((n+0.055)/1.055)**2.4});return rgb[0]*0.2126+rgb[1]*0.7152+rgb[2]*0.0722};
  const a=luminance(color),b=luminance(getComputedStyle(reader).backgroundColor);assert.ok((Math.max(a,b)+0.05)/(Math.min(a,b)+0.05)>=4.5);
  assert.strictEqual(view.state.doc,doc);assert.equal(editor.version,version);assert.deepEqual(editor.selection,selection);
 }
 editor.setReader(false);assert.equal(editor.undo(),true);assert.equal(bytes(editor),'\ufeff[link](noteweave:note/test-1)');
}));
test("LANGUAGE auto budget load and paste share boundary; unapplied transaction cannot change global flags",{skip:!helper},()=>fixture(async(editor,view,parent)=>{
 const {LANGUAGE_BUDGET_UTF16}=await import('./editor.ts');const {language}=await import('@codemirror/language');
 await editor.load(chunks('select 1'),{name:'budget.sql',bom:false});assert.equal(editor.displayState.languageEnabled,true);
 const tr=view.state.update({changes:{from:0,insert:'x'.repeat(LANGUAGE_BUDGET_UTF16)}});
 assert.equal(editor.displayState.languageEnabled,true);assert.equal(view.state.doc.toString(),'select 1');
 view.dispatch(tr);assert.equal(editor.displayState.languageEnabled,false);assert.equal(view.state.facet(language),null);
 const notice=parent.querySelector<HTMLElement>('.nw-language-notice')!;assert.equal(notice.hidden,false);assert.match(notice.textContent!,/편집.*저장/);
 assert.equal(editor.undo(),true);assert.equal(editor.displayState.languageEnabled,true);assert.equal(notice.hidden,true);
 await editor.load(chunks('x'.repeat(LANGUAGE_BUDGET_UTF16+1)),{name:'large.sql',bom:false});assert.equal(editor.displayState.languageEnabled,false);assert.equal(notice.hidden,false);
},{diagnostics:false}));
test("LANGUAGE exact auto threshold/paste/Undo and on-off overrides preserve state semantics",{skip:!helper},()=>fixture(async(editor,view,parent)=>{
 const {LANGUAGE_BUDGET_UTF16,languageDecision}=await import('./editor.ts');const {language}=await import('@codemirror/language');
 await editor.load(chunks('x'.repeat(LANGUAGE_BUDGET_UTF16)),{name:'edge.sql',bom:true});assert.equal(editor.displayState.languageEnabled,true);assert.ok(view.state.facet(language));const version=editor.version;
 editor.paste({plain:'!'},'plain');assert.equal(editor.version,version+1);assert.equal(editor.displayState.languageEnabled,false);assert.equal(view.state.doc.length,LANGUAGE_BUDGET_UTF16+1);assert.equal([...editor.snapshot().chunks][0].charCodeAt(0),0xfeff);
 assert.equal(editor.undo(),true);assert.equal(editor.displayState.languageEnabled,true);assert.equal(view.state.doc.length,LANGUAGE_BUDGET_UTF16);
 for(const syntax of ['on','off']){
  await editor.load(chunks('select 1'),{name:'forced.sql',bom:false,display:{syntax,lineWrapping:false}});const actual=editor.displayState.languageEnabled;
  const tr=view.state.update({changes:{from:0,insert:'x'.repeat(LANGUAGE_BUDGET_UTF16)}});assert.equal(!!tr.state.facet(language),syntax==='on');assert.equal(editor.displayState.languageEnabled,actual);assert.equal(parent.querySelector<HTMLElement>('.nw-language-notice')!.hidden,true);
  assert.equal(languageDecision('sql',LANGUAGE_BUDGET_UTF16+1,syntax),syntax==='on');
 }
},{diagnostics:false}));

test("TARGET-NAME 대상 이름 채택은 언어만 바꾸고 BOM/EOL·Undo·선택·scroll·버전을 유지해", {skip:!helper},()=>fixture(async(editor,view)=>{
 await editor.load(chunks('select 1\r\n끝\r'),{name:'before.sql',bom:true});
 editor.insert('!');view.dispatch({selection:{anchor:2}});view.scrollDOM.scrollTop=31;
 const doc=view.state.doc,version=editor.version,selection=editor.selection,source=bytes(editor);
 editor.adoptName('after.md');
 assert.strictEqual(view.state.doc,doc);assert.equal(editor.version,version);assert.deepEqual(editor.selection,selection);assert.equal(bytes(editor),source);assert.equal(view.scrollDOM.scrollTop,31);assert.equal(editor.displayState.language,'markdown');
 const renamed=view.state;editor.adoptName('again.md');assert.strictEqual(view.state,renamed);
 editor.adoptName('after.txt');assert.equal(editor.displayState.language,'text');assert.equal(editor.displayState.languageEnabled,false);
 assert.equal(editor.undo(),true);assert.equal(bytes(editor),'\ufeffselect 1\r\n끝\r');
}));

// 실제 WK 순서: native insertReplacementText가 먼저 반영되고 raw keydown229가 뒤따라.
// 마지막 keydown에 CM 삭제가 추가되면 이 시험이 실패해. Node는 OS IME를 구현하지 않아.
test("IME-WEBKIT native 교체 뒤 raw229 Backspace는 모든 형식에서 직접 삭제하지 않아", {skip:!helper || !imeMacWebKit},async()=>{
 for(const name of ['ime.md','ime.sql','ime.txt']) await fixture(async(editor,view)=>{
  await editor.load(chunks('값'),{name,bom:true});view.focus();view.dispatch({selection:{anchor:1}});
  const line=view.contentDOM.querySelector('.cm-line'),text=line.firstChild;
  view.contentDOM.dispatchEvent(new dom.window.InputEvent('beforeinput',{bubbles:true,cancelable:true,inputType:'insertReplacementText',isComposing:false}));
  text.nodeValue='갑';const selection=document.getSelection();selection.setBaseAndExtent(text,1,text,1);
  view.contentDOM.dispatchEvent(new dom.window.InputEvent('input',{bubbles:true,inputType:'insertReplacementText',isComposing:false}));
  await new Promise(resolve=>setTimeout(resolve,40));
  assert.equal(bytes(editor),'\ufeff갑');const state=view.state,version=editor.version;
  const event=new dom.window.KeyboardEvent('keydown',{key:'Backspace',code:'Backspace',keyCode:229,isComposing:false,bubbles:true,cancelable:true});
  view.contentDOM.dispatchEvent(event);
  assert.equal(event.defaultPrevented,false);assert.strictEqual(view.state,state);assert.equal(editor.version,version);
  assert.equal(editor.undo(),true);assert.equal(bytes(editor),'\ufeff값');assert.equal(editor.redo(),true);assert.equal(bytes(editor),'\ufeff갑');
 });
});
test("IME-WEBKIT Shift·Alt·Cmd Backspace와 Delete의 기존 명령·Undo는 유지해", {skip:!helper || !imeMacWebKit},()=>fixture(async(editor,view)=>{
 for(const modifiers of [{shiftKey:true},{altKey:true},{metaKey:true}]){
  await editor.load(chunks('A beta'),{name:'keys.txt',bom:false});view.dispatch({selection:{anchor:6}});
  const event=new dom.window.KeyboardEvent('keydown',{key:'Backspace',code:'Backspace',keyCode:8,bubbles:true,cancelable:true,...modifiers});view.contentDOM.dispatchEvent(event);
  assert.equal(event.defaultPrevented,true);assert.equal(view.state.doc.toString(),modifiers.shiftKey?'A bet':modifiers.altKey?'A ':'');
  assert.equal(editor.undo(),true);assert.equal(view.state.doc.toString(),'A beta');
 }
 await editor.load(chunks('A😀B'),{name:'keys.txt',bom:false});view.dispatch({selection:{anchor:1}});
 const forward=new dom.window.KeyboardEvent('keydown',{key:'Delete',code:'Delete',keyCode:46,bubbles:true,cancelable:true});view.contentDOM.dispatchEvent(forward);
 assert.equal(forward.defaultPrevented,true);assert.equal(bytes(editor),'AB');assert.equal(editor.undo(),true);assert.equal(bytes(editor),'A😀B');
 // Mac Ctrl-Backspace는 기본 바인딩이 없어서 기존 native 의미를 그대로 둬.
 const before=view.state,ctrl=new dom.window.KeyboardEvent('keydown',{key:'Backspace',keyCode:8,ctrlKey:true,bubbles:true,cancelable:true});view.contentDOM.dispatchEvent(ctrl);
 assert.equal(ctrl.defaultPrevented,false);assert.strictEqual(view.state,before);
}));
test("IME-WEBKIT 다른 브라우저·플랫폼의 기본 Backspace 등록은 바꾸지 않아", {skip:!helper || !imeMacWebKit},async()=>{
 const original={platform:navigator.platform,vendor:navigator.vendor,maxTouchPoints:navigator.maxTouchPoints};
 try{
  for(const [platform,vendor,maxTouchPoints] of [['MacIntel','Google Inc.',0],['Win32','Apple Computer, Inc.',0],['Linux x86_64','',0],['MacIntel','Apple Computer, Inc.',5]]){
   for(const [key,value]of Object.entries({platform,vendor,maxTouchPoints}))Object.defineProperty(navigator,key,{configurable:true,value});
   await fixture(async(editor,view)=>{
    await editor.load(chunks('AB'),{name:'scope.txt',bom:false});view.dispatch({selection:{anchor:2}});
    const event=new dom.window.KeyboardEvent('keydown',{key:'Backspace',keyCode:8,bubbles:true,cancelable:true});view.contentDOM.dispatchEvent(event);
    assert.equal(event.defaultPrevented,true);assert.equal(bytes(editor),'A');assert.equal(editor.undo(),true);assert.equal(bytes(editor),'AB');
   });
  }
 }finally{for(const [key,value]of Object.entries(original))Object.defineProperty(navigator,key,{configurable:true,value});}
});

test("IME-WEBKIT native ASCII·emoji·선택·줄시작 삭제는 CM history와 혼합 EOL을 보존해", {skip:!helper || !imeMacWebKit},()=>fixture(async(editor,view)=>{
 for(const [source,selection] of [['AB',{anchor:2}],['A😀',{anchor:3}],['ABC',{anchor:1,head:3}]] as const){
  await editor.load(chunks(source),{name:'native.txt',bom:true});view.focus();view.dispatch({selection});
  const key=new dom.window.KeyboardEvent('keydown',{key:'Backspace',keyCode:8,bubbles:true,cancelable:true});view.contentDOM.dispatchEvent(key);
  assert.equal(key.defaultPrevented,false);assert.equal(bytes(editor),'\ufeff'+source);
  const text=view.contentDOM.querySelector('.cm-line').firstChild;
  view.contentDOM.dispatchEvent(new dom.window.InputEvent('beforeinput',{bubbles:true,cancelable:true,inputType:'deleteContentBackward'}));
  text.nodeValue='A';document.getSelection().setBaseAndExtent(text,1,text,1);
  view.contentDOM.dispatchEvent(new dom.window.InputEvent('input',{bubbles:true,inputType:'deleteContentBackward'}));
  await new Promise(resolve=>setTimeout(resolve,40));assert.equal(bytes(editor),'\ufeffA');
  assert.equal(editor.undo(),true);assert.equal(bytes(editor),'\ufeff'+source);assert.equal(editor.redo(),true);assert.equal(bytes(editor),'\ufeffA');
 }
 await editor.load(chunks('A\r\nB\rC'),{name:'lines.txt',bom:true});view.focus();view.dispatch({selection:{anchor:2}});
 const key=new dom.window.KeyboardEvent('keydown',{key:'Backspace',keyCode:8,bubbles:true,cancelable:true});view.contentDOM.dispatchEvent(key);assert.equal(key.defaultPrevented,false);
 const lines=view.contentDOM.querySelectorAll('.cm-line'),text=lines[0].firstChild;
 view.contentDOM.dispatchEvent(new dom.window.InputEvent('beforeinput',{bubbles:true,cancelable:true,inputType:'deleteContentBackward'}));
 text.nodeValue='AB';lines[1].remove();document.getSelection().setBaseAndExtent(text,1,text,1);
 view.contentDOM.dispatchEvent(new dom.window.InputEvent('input',{bubbles:true,inputType:'deleteContentBackward'}));
 await new Promise(resolve=>setTimeout(resolve,40));assert.equal(bytes(editor),'\ufeffAB\rC');
 assert.equal(editor.undo(),true);assert.equal(bytes(editor),'\ufeffA\r\nB\rC');assert.equal(editor.redo(),true);assert.equal(bytes(editor),'\ufeffAB\rC');
}));
test("IME-WEBKIT 앱 검색 Mod키 격리와 Ctrl-h 기본 삭제를 보존해", {skip:!helper || !imeMacWebKit},()=>fixture(async(editor,view,parent)=>{
 await editor.load(chunks('AB'),{name:'keys.md',bom:false});view.dispatch({selection:{anchor:2}});const state=view.state;
 for(const key of ['f','g','d','l'])view.contentDOM.dispatchEvent(new dom.window.KeyboardEvent('keydown',{key,keyCode:key.toUpperCase().charCodeAt(0),metaKey:true,bubbles:true,cancelable:true}));
 assert.equal(parent.querySelector('.cm-search'),null);assert.strictEqual(view.state,state);
 const control=new dom.window.KeyboardEvent('keydown',{key:'h',keyCode:72,ctrlKey:true,bubbles:true,cancelable:true});view.contentDOM.dispatchEvent(control);
 assert.equal(control.defaultPrevented,true);assert.equal(bytes(editor),'A');assert.equal(editor.undo(),true);assert.equal(bytes(editor),'AB');
},{builtInSearchKeys:false}));

const pasteHash=(value:string)=>createHash('sha256').update(value).digest('hex');
async function guardedMemoryPaste(run:(counts:Record<string,number>)=>Promise<void>){
 const counts={fetch:0,clipboard:0,xhr:0,open:0};
 const saved:Array<[object,string,PropertyDescriptor|undefined]>=[];
 const set=(object:object,key:string,descriptor:PropertyDescriptor)=>{saved.push([object,key,Object.getOwnPropertyDescriptor(object,key)]);Object.defineProperty(object,key,{configurable:true,...descriptor});};
 const forbidden=(key:keyof typeof counts)=>function(){counts[key]++;throw new Error(`금지된 ${key} 접근`);};
 set(globalThis,'fetch',{get:forbidden('fetch')});set(window,'fetch',{get:forbidden('fetch')});
 set(navigator,'clipboard',{get:forbidden('clipboard')});set(window,'XMLHttpRequest',{value:forbidden('xhr')});set(window,'open',{value:forbidden('open')});
 try{assert.throws(()=>dom.getInternalVMContext(),/not configured/);await run(counts);assert.deepEqual(counts,{fetch:0,clipboard:0,xhr:0,open:0});}
 finally{for(const [object,key,descriptor]of saved.reverse()){if(descriptor)Object.defineProperty(object,key,descriptor);else Reflect.deleteProperty(object,key);}}
}
function memoryPaste(target:Element,payload:Record<string,string>,plainReads=1){
 const reads:string[]=[],event=new dom.window.Event('paste',{bubbles:true,cancelable:true});
 // JSDOM의 Event에 메모리 DataTransfer만 제공해. OS ClipboardEvent/pasteboard 어댑터는 호출하지 않아.
 Object.defineProperty(event,'clipboardData',{value:{files:[],items:[],types:Object.keys(payload),getData:(type:string)=>{reads.push(type);return payload[type]??'';}}});
 target.dispatchEvent(event);assert.equal(event.defaultPrevented,true);assert.deepEqual(reads,plainReads===2?['text/plain','text/plain','text/html']:['text/plain','text/html']);return event;
}
test("PASTE-DATA plain MD SQL TXT·코드 문맥은 실제 handler에서 원문·선택·history를 보존해",{skip:!helper},async t=>guardedMemoryPaste(async counts=>{
 const plain='\t# **원문** ' + '\\' + '\r\n  007;  \t\n',normalized='\t# **원문** ' + '\\' + '\n  007;  \t\n';
 const cases=[{name:'plain.md',code:false},{name:'plain.sql',code:false},{name:'plain.txt',code:false},{name:'code.md',code:true}];
 for(const sample of cases)await fixture(async(editor,view)=>{
  const source=sample.code?'```sql\r\nA\r\n```\r':'A\r\nB\rC',position=sample.code?7:0;
  await editor.load(chunks(source),{name:sample.name,bom:true});editor.insert('x',position);editor.selectRange(position+1,position+2,editor.version);
  const before=bytes(editor),selection=editor.selection,version=editor.version;
  const html=sample.name==='plain.md'?'<pre><code><span>visual</span></code></pre>':'<table><tr><th>convert?</th></tr><tr><td>no</td></tr></table>';
  memoryPaste(view.contentDOM,{'text/plain':plain,'text/html':html},sample.name.endsWith('.md')?2:1);
  const expected='\ufeff'+(sample.code?'```sql\r\nx':'x')+normalized.replace(/\n/g,'\r\n')+(sample.code?'\r\n```\r':'\r\nB\rC');
  assert.equal(bytes(editor),expected);assert.equal(editor.version,version+1);assert.equal(editor.selection.head,position+1+normalized.length);
  const pasted=bytes(editor),pastedVersion=editor.version;
  if(sample.name.endsWith('.md')){editor.setReader(true);assert.equal(bytes(editor),pasted);editor.setReader(false);assert.equal(editor.version,pastedVersion);}
  if(imeMacWebKit){
   const key=new dom.window.KeyboardEvent('keydown',{key:'Backspace',keyCode:229,isComposing:false,bubbles:true,cancelable:true});view.contentDOM.dispatchEvent(key);assert.equal(key.defaultPrevented,false);assert.equal(bytes(editor),pasted);
   editor.selectRange(position,position+1,editor.version);const shifted=new dom.window.KeyboardEvent('keydown',{key:'Backspace',keyCode:8,shiftKey:true,bubbles:true,cancelable:true});view.contentDOM.dispatchEvent(shifted);assert.equal(shifted.defaultPrevented,true);assert.notEqual(bytes(editor),pasted);assert.equal(editor.undo(),true);assert.equal(bytes(editor),pasted);
  }
  assert.equal(editor.undo(),true);assert.equal(bytes(editor),before);assert.deepEqual(editor.selection,selection);assert.equal(editor.redo(),true);assert.equal(bytes(editor),pasted);
  assert.equal(editor.undo(),true);assert.equal(editor.undo(),true);assert.equal(bytes(editor),'\ufeff'+source);
  t.diagnostic(JSON.stringify({case:sample.name,mime:['text/plain','text/html'],inputPlain:pasteHash(plain),inputHtml:pasteHash(html),expected:pasteHash(expected),actual:pasteHash(pasted),versionDelta:1,undoExact:true,access:counts}));
 });
}));
test("PASTE-DATA 표·빈 셀은 실제 HTML 변환과 Reader 경계를 거쳐 한번 Undo로 돌아가",{skip:!helper},async t=>guardedMemoryPaste(async counts=>fixture(async(editor,view,parent)=>{
 const html='<table><thead><tr><th>K</th><th>V</th></tr></thead><tbody><tr><td>007</td><td></td></tr></tbody></table>';
 await editor.load(chunks('old\n# tail\n'),{name:'table.md',bom:true});editor.selectRange(0,3,editor.version);const before=bytes(editor),selection=editor.selection,version=editor.version;
 memoryPaste(view.contentDOM,{'text/plain':'ignored table plain','text/html':html},2);
 const expected='\ufeff| K | V |\n| --- | --- |\n| 007 |  |\n\n# tail\n';assert.equal(bytes(editor),expected);assert.equal(editor.version,version+1);
 editor.setReader(true);const reader=parent.querySelector('.nw-reader');assert.equal(reader.querySelectorAll('table tr').length,2);assert.equal(reader.querySelectorAll('table td').length,2);assert.equal(reader.querySelector('table td').textContent,'007');assert.equal(reader.querySelectorAll('table td')[1].textContent,'');assert.equal(reader.querySelector('h1').textContent,'tail');assert.equal(bytes(editor),expected);editor.setReader(false);
 assert.equal(editor.undo(),true);assert.equal(bytes(editor),before);assert.deepEqual(editor.selection,selection);assert.equal(editor.redo(),true);assert.equal(bytes(editor),expected);
 t.diagnostic(JSON.stringify({case:'table',mime:['text/plain','text/html'],inputHtml:pasteHash(html),actual:pasteHash(expected),rows:2,cells:4,undoExact:true,access:counts}));
})));
test("PASTE-DATA 복잡 표·HTML-only·RTF-only의 손실 안내와 원입력 보존을 검증해",{skip:!helper},async t=>guardedMemoryPaste(async counts=>fixture(async(editor,view,parent)=>{
 const merged='<table><tr><td colspan="2">merged</td></tr><tr><td>007</td><td></td></tr></table>';
 await editor.load(chunks(''),{name:'loss.md',bom:false});const version=editor.version;
 memoryPaste(view.contentDOM,{'text/html':merged});assert.match(bytes(editor),/<td colspan="2">merged<\/td>/);assert.match(parent.querySelector('.nw-editor-status').textContent,/병합|헤더/);
 editor.setReader(true);assert.equal(parent.querySelector('.nw-reader td').getAttribute('colspan'),'2');editor.setReader(false);assert.equal(editor.undo(),true);assert.equal(bytes(editor),'');
 memoryPaste(view.contentDOM,{'text/html':'<pre><code>x  y\tZ</code></pre>'});assert.equal(bytes(editor),'x  y\tZ');assert.match(parent.querySelector('.nw-editor-status').textContent,/plain 없이 HTML/);assert.equal(editor.undo(),true);assert.equal(bytes(editor),'');
 const before=editor.checkpoint(),prior=editor.version;
 memoryPaste(view.contentDOM,{'text/rtf':'{\\rtf1 fixed synthetic}'});assert.strictEqual(view.state.doc,before.state.doc);assert.equal(editor.version,prior);assert.match(parent.querySelector('.nw-editor-status').textContent,/붙여넣을 글이 없어/);
 t.diagnostic(JSON.stringify({case:'loss-paths',mime:['text/html','text/rtf'],merged:pasteHash(merged),versionAdvanced:editor.version>version,rtfUnchanged:true,access:counts}));
})));
test("PASTE-DATA 위험 HTML은 실행·외부자원·file URL 없이 table sanitize 경계를 지켜",{skip:!helper},async t=>guardedMemoryPaste(async counts=>fixture(async(editor,view,parent)=>{
 const html='<style>@import url(https://remote.invalid/a.css);</style><h2>safe</h2><p onclick="window.__pasteDataRan=1"><a href="javascript:alert(1)">JS</a><a href="file:///synthetic/never-read">Local</a><img src="https://remote.invalid/a.png" onerror="window.__pasteDataRan=1" alt="remote"><img src="file:///synthetic/image.png" alt="local"></p><script>window.__pasteDataRan=1;fetch("https://remote.invalid/run")</script><iframe src="https://remote.invalid/frame"></iframe><table><tr><td style="background:url(https://remote.invalid/c.css)" onmouseover="window.__pasteDataRan=1">cell</td></tr></table>';
 await editor.load(chunks('kept'),{name:'unsafe.md',bom:true});editor.selectRange(0,4,editor.version);const before=bytes(editor);
 memoryPaste(view.contentDOM,{'text/html':html},2);const pasted=bytes(editor);assert.notEqual(pasted,before);assert.doesNotMatch(pasted,/<script|onerror=|onclick=|javascript:|file:\/\/|@import/);assert.match(parent.querySelector('.nw-editor-status').textContent,/실행|링크|이미지/);
 editor.setReader(true);const reader=parent.querySelector('.nw-reader-content');assert.equal(reader.querySelectorAll('script,style,link,iframe,img,[style],[onerror],[onclick],[onmouseover],[href^="file:"],[href^="javascript:"]').length,0);assert.equal(reader.querySelectorAll('table td').length,1);assert.equal((window as any).__pasteDataRan,undefined);assert.equal(bytes(editor),pasted);editor.setReader(false);
 assert.equal(editor.undo(),true);assert.equal(bytes(editor),before);assert.equal(editor.redo(),true);assert.equal(bytes(editor),pasted);
 t.diagnostic(JSON.stringify({case:'unsafe',mime:['text/html'],inputHtml:pasteHash(html),actual:pasteHash(pasted),readerCells:1,undoExact:true,access:counts}));
})));
