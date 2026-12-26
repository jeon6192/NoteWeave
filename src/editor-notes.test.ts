// 체크리스트와 메모 옆 이미지 계약이야. 실제 CM state/DOM이지만 jsdom이라 화면 그리기·VoiceOver·실제 이미지 decode의 증거는 아니야.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import type { EditorState as State } from "@codemirror/state";
import type { EditKind, TextEdit } from "./text-edit.ts";
const helper = "jsdom";
let dom: any, observers: any[] = [], urls = new Set<string>();
if (helper) {
  const { JSDOM } = await import(helper); dom = new JSDOM("", { pretendToBeVisual: true });
  for (const key of ["HTMLInputElement", "Window", "window", "document", "navigator", "MutationObserver", "HTMLElement", "Element", "Node", "DOMRect", "DOMParser", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
    const value = dom.window[key];
    Object.defineProperty(globalThis, key, { configurable: true, value: typeof value === "function" && ["getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"].includes(key) ? value.bind(dom.window) : value });
  }
  dom.window.Range.prototype.getClientRects = () => [];
  dom.window.Range.prototype.getBoundingClientRect = () => new dom.window.DOMRect();
  // jsdom에 없는 것만 대신해: 화면에 들어왔다는 알림은 시험이 직접 보내고, 우리가 만든 주소만 읽기에 성공해.
  Object.defineProperty(globalThis, "IntersectionObserver", { configurable: true, value: class {
    targets = new Set<Element>(); connected = true; callback: Function;
    constructor(callback: Function, options?: any) { this.callback = callback; if (options?.root?.className === "nw-reader") observers.push(this); }
    observe(target: Element) { this.targets.add(target); } unobserve(target: Element) { this.targets.delete(target); } disconnect() { this.connected = false; this.targets.clear(); }
    show(targets: Element[], isIntersecting = true) { this.callback(targets.map(target => ({ target, isIntersecting }))); }
  } });
  let count = 0;
  Object.defineProperty(URL, "createObjectURL", { configurable: true, value: () => { const url = `blob:test/${++count}`; urls.add(url); return url; } });
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: (url: string) => { assert.ok(urls.delete(url), "만든 주소만 한 번 풀어"); } });
  Object.defineProperty(dom.window.HTMLImageElement.prototype, "src", { configurable: true, get() { return this.getAttribute("src") ?? ""; }, set(value: string) { this.setAttribute("src", value); setTimeout(() => this.dispatchEvent(new dom.window.Event(urls.has(value) ? "load" : "error"))); } });
}
// CodeMirror는 불러올 때 플랫폼을 정하니 DOM을 준비한 뒤에 불러와.
const { EditorState } = await import("@codemirror/state"), { markdown } = await import("@codemirror/lang-markdown"), { toggleChecklist, toggleTasks } = await import("./text-edit.ts");
after(() => dom?.window.close());
const settle = () => new Promise(resolve => setTimeout(resolve, 15));
const text = (editor: any) => [...editor.snapshot().chunks].join("");
async function fixture(run: (c: any) => Promise<void>, options: any = {}) {
  const { createEditor } = await import("./editor.ts"), { EditorView } = await import("@codemirror/view");
  observers = [];
  const parent = document.body.appendChild(document.createElement("section")), messages: string[] = [];
  const editor = createEditor(parent, () => {}, { diagnostics: false, builtInSearchKeys: false, onStatus: message => messages.push(message), ...options }), view = EditorView.findFromDOM(parent.querySelector<HTMLElement>(".cm-editor")!)!;
  const load = (source: string, name = "note.md") => editor.load((async function* () { yield source; })(), { name, bom: false });
  const checks = () => [...parent.querySelectorAll<HTMLInputElement>(".nw-reader input")];
  try { await run({ editor, view, parent, load, checks, messages, reader: parent.querySelector(".nw-reader") }); } finally { editor.clear(); view.destroy(); parent.remove(); assert.equal(urls.size, 0, "닫은 뒤 남은 blob: 주소가 없어야 해"); }
}
const run = (doc: string, command: (state: State, kind: EditKind) => TextEdit, anchor = 0, head = doc.length) => {
  const state = EditorState.create({ doc, selection: { anchor, head }, extensions: markdown() }), result = command(state, "markdown");
  return result.changes ? state.update({ changes: result.changes, selection: result.selection }).state.doc.toString() : null;
};

test("CHECK 여러 줄을 체크리스트로 만들고 다시 풀어. 제목·표·코드·빈 줄은 그대로야", () => {
  const source = "# 제목\n\n우유\n- 계란\n2. 빵\n> 인용\n| a |\n\n```\n코드\n```";
  const made = "# 제목\n\n- [ ] 우유\n- [ ] 계란\n2. [ ] 빵\n> - [ ] 인용\n| a |\n\n```\n코드\n```";
  assert.equal(run(source, toggleChecklist), made);
  assert.equal(run(made, toggleChecklist), made.replaceAll("[ ] ", ""));
  assert.equal(run("", toggleChecklist), "- [ ] ");
  assert.equal(run("```\n- a\n```", toggleChecklist, 5, 5), null);
});
test("CHECK 밑줄 제목·앞에 |가 없는 표·front matter는 체크리스트로 바꾸지 않아", () => {
  const kept = "---\ntitle: 글\ntags:\n  - a\n\nx: y\n---\n제목\n둘째 줄\n===\n\n이름 | 값\n--- | ---\n가 | 나\n\n";
  assert.equal(run(`${kept}우유`, toggleChecklist), `${kept}- [ ] 우유`);
  assert.equal(run("이름 | 값\n--- | ---\n가 | 나\n다 | 라", toggleChecklist, 20, 20), null);
  assert.equal(run("---\n\n우유\n\n---\n빵 | 잼", toggleChecklist), "---\n\n- [ ] 우유\n\n---\n- [ ] 빵 | 잼");
});
test("CHECK 완료 전환은 대괄호 안 한 글자만 바꾸고 코드 속 표시는 건드리지 않아", () => {
  assert.equal(run("- [ ] a\n- [x] b\n글", toggleTasks), "- [x] a\n- [x] b\n글");
  assert.equal(run("- [x] a\n    * [X] b\n> 1. [x] c", toggleTasks), "- [ ] a\n    * [ ] b\n> 1. [ ] c");
  assert.equal(run("```\n- [ ] a\n```\n\n글 [ ] b", toggleTasks), null);
});
test("CHECK 원문 표시를 누르면 커서는 그대로고 한 글자만 바뀌며 Undo 한 번으로 돌아가", { skip: !helper }, () => fixture(async ({ editor, view, parent, load }) => {
  const source = "- [ ] 하나\r\n- [x] 둘\r\n\r\n    - [ ] 코드";
  await load(source); view.dispatch({ selection: { anchor: 8 } });
  const marks = () => [...parent.querySelectorAll(".cm-content .nw-task")] as HTMLElement[];
  assert.deepEqual(marks().map(mark => [mark.textContent, mark.getAttribute("role"), mark.getAttribute("aria-checked"), mark.getAttribute("aria-label")]).slice(0, 2), [["[ ]", "checkbox", "false", "완료 표시"], ["[x]", "checkbox", "true", "완료 표시"]]);
  const event = new dom.window.MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }); marks()[0].dispatchEvent(event);
  assert.equal(event.defaultPrevented, true); assert.equal(text(editor), source.replace("[ ]", "[x]")); assert.equal(editor.selection.anchor, 8);
  editor.undo(); assert.equal(text(editor), source);
}));
test("CHECK 단축키는 Markdown에서만 받고 Shift로 글자가 바뀌어도 받아", { skip: !helper }, () => fixture(async ({ editor, view, load }) => {
  const press = (key: string, keyCode: number) => { const event = new dom.window.KeyboardEvent("keydown", { key, keyCode, [/Mac/.test(navigator.platform) ? "metaKey" : "ctrlKey"]: true, shiftKey: true, bubbles: true, cancelable: true }); view.contentDOM.dispatchEvent(event); return event.defaultPrevented; };
  await load("우유"); assert.equal(press("(", 57), true); assert.equal(text(editor), "- [ ] 우유");
  assert.equal(press("Enter", 13), true); assert.equal(text(editor), "- [x] 우유");
  editor.undo(); assert.equal(text(editor), "- [ ] 우유"); editor.undo(); assert.equal(text(editor), "우유");
  await load("select 1", "a.sql"); assert.equal(press("(", 57), false); assert.equal(text(editor), "select 1");
}));
test("CHECK 읽기 화면에서 바꾸면 화면을 다시 그리지 않고 원문 한 글자만 바꿔", { skip: !helper }, () => fixture(async ({ editor, view, load, checks, reader }) => {
  const source = "- [ ] **하나** 일\n- 일반\n  1. [x] 둘\n\n> - [ ] 셋\n\n```\n- [ ] 코드\n```\n<ul><li>[ ] html</li></ul>";
  await load(source); editor.setReader(true);
  assert.deepEqual(checks().map((input: HTMLInputElement) => [input.checked, input.getAttribute("aria-label"), input.tabIndex]), [[false, "완료 표시: 하나 일", 0], [true, "완료 표시: 둘", 0], [false, "완료 표시: 셋", 0]]);
  const input = checks()[2]; input.click(); await new Promise(resolve => setTimeout(resolve, 260));
  assert.equal(text(editor), source.replace("> - [ ]", "> - [x]")); assert.strictEqual(checks()[2], input); assert.equal(input.checked, true); assert.strictEqual(document.activeElement, input);
  checks()[1].click(); assert.equal(text(editor), source.replace("> - [ ]", "> - [x]").replace("1. [x]", "1. [ ]"));
  // 읽기 화면에서도 ⌘Z가 한 번에 하나씩 되돌리고, 다시 그린 뒤에도 같은 항목에 초점이 있어.
  const undo = () => reader.querySelector("input").dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "z", code: "KeyZ", metaKey: true, bubbles: true, cancelable: true }));
  undo(); assert.equal(text(editor), source.replace("> - [ ]", "> - [x]")); await new Promise(resolve => setTimeout(resolve, 260));
  assert.equal(checks()[1].checked, true); assert.strictEqual(document.activeElement, checks()[1]);
  undo(); assert.equal(text(editor), source); assert.equal(view.state.doc.lines, 10);
}));
test("CHECK 읽기 화면을 그린 뒤 문서가 바뀌었거나 잠겼으면 어떤 줄도 바꾸지 않아", { skip: !helper }, () => fixture(async ({ editor, load, checks, messages }) => {
  await load("- [ ] 하나\n- [ ] 둘"); editor.setReader(true);
  editor.insert("- [ ] 새 줄\n", 0); const changed = text(editor), old = checks()[0];
  old.click(); assert.equal(text(editor), changed); assert.equal(old.checked, false); assert.match(messages.at(-1)!, /문서가 바뀌었어/);
  await new Promise(resolve => setTimeout(resolve, 260)); assert.equal(checks().length, 3);
  editor.setInteractionSuspended(true); checks()[0].click(); assert.equal(text(editor), changed); assert.equal(checks()[0].checked, false); editor.setInteractionSuspended(false);
}));
test("IMAGE 상대 경로만 loadImage로 읽고 문서에 적힌 blob:·file:·원격 주소는 막아", { skip: !helper }, async () => {
  const asked: string[] = [];
  await fixture(async ({ editor, load, reader, messages }) => {
    await load('![가](<회의 첨부 3f9a2c/1.png>) ![나](%ED%9A%8C/2%20b.png)\n\n![b](blob:null/x) ![f](file:///a.png) ![r](https://a.test/a.png) ![u](../a.png) ![s](/a.png)\n\n<img src="c.png" alt="다"><img src="blob:null/y"><img src="https://a.test/b.png">\n\n<span class="nw-image-0-0">가짜</span>');
    editor.setReader(true); const [observer] = observers, waiting = [...observer.targets] as HTMLElement[];
    assert.equal(waiting.length, 3); assert.deepEqual(asked, []); assert.equal(reader.querySelector("img"), null);
    assert.equal(waiting[0].getAttribute("aria-label"), "가, 불러오는 중");
    observer.show(waiting); await settle();
    for (let turn = 0; turn < 100 && reader.querySelectorAll("img").length < 2; turn++) await settle();
    assert.deepEqual(asked, ["%ED%9A%8C%EC%9D%98%20%EC%B2%A8%EB%B6%80%203f9a2c/1.png", "%ED%9A%8C/2%20b.png", "c.png"]);
    const images = [...reader.querySelectorAll("img")] as HTMLImageElement[];
    assert.deepEqual(images.map(image => image.alt), ["가", "다"]); assert.ok(images.every(image => urls.has(image.getAttribute("src")!)));
    assert.match(reader.textContent, /이미지 미지원: 나/); assert.match(reader.textContent, /가짜/); assert.equal(messages.some((m: string) => /실패/.test(m)), false);
    editor.setReader(false); assert.equal(urls.size, 0);
  }, { loadImage: async (reference: string) => { asked.push(reference); return reference.includes("2%20b") ? null : new Blob(["x"], { type: "image/png" }); } });
});
test("IMAGE loadImage가 없으면 상대 경로도 막힌 이미지로 보이고 링크는 적힌 글자로 남아", { skip: !helper }, () => fixture(async ({ editor, load, reader }) => {
  await load("![가](a.png)\n\n[문서](docs/a.pdf) [첨부](회의%20첨부%203f9a2c/a.pdf)"); editor.setReader(true);
  assert.equal(reader.querySelector("img,.nw-image-pending"), null); assert.match(reader.textContent, /\[이미지 미지원: 가\]/); assert.match(reader.textContent, /\[문서\]\(docs\/a\.pdf\) \[첨부\]\(회의%20첨부%203f9a2c\/a\.pdf\)/);
}));
test("IMAGE 보이는 것부터 셋씩 읽고, 다시 그리면 앞의 주소를 풀고 늦은 응답은 버려", { skip: !helper }, async () => {
  const pending: { reference: string; finish: () => void }[] = [];
  await fixture(async ({ editor, load, reader }) => {
    await load(Array.from({ length: 40 }, (_, i) => `![${i}](${i}.png)`).join("\n\n")); editor.setReader(true);
    const [first] = observers, targets = [...first.targets] as HTMLElement[];
    first.show(targets.slice(10, 16)); assert.deepEqual(pending.map(p => p.reference), ["10.png", "11.png", "12.png"]);
    first.show([targets[13]], false); pending[0].finish(); await settle(); assert.deepEqual(pending.map(p => p.reference).slice(3), ["14.png"]);
    assert.equal(urls.size, 1);
    editor.insert("앞 ", 0); await new Promise(resolve => setTimeout(resolve, 260));
    assert.equal(first.connected, false); assert.equal(urls.size, 0); assert.equal(observers.length, 2);
    // 앞 화면이 맡긴 읽기 셋이 남아 있으면 끝나는 만큼만 새로 읽어.
    observers[1].show([...observers[1].targets].slice(0, 5)); assert.equal(pending.length, 4);
    pending[1].finish(); await settle(); assert.deepEqual(pending.slice(4).map(p => p.reference), ["0.png"]);
    observers[1].show([...observers[1].targets].slice(0, 5), false);
    for (const p of pending.slice(0, 4)) p.finish(); await settle(); assert.equal(urls.size, 0); assert.equal(reader.querySelector("img"), null); assert.equal(pending.length, 5);
  }, { loadImage: (reference: string) => new Promise(resolve => pending.push({ reference, finish: () => resolve(new Blob(["x"], { type: "image/png" })) })) });
});
test("IMAGE 첨부 링크는 onAttachment로만 가고 문서 링크와 섞이지 않아", { skip: !helper }, async () => {
  const files: string[] = [], links: string[] = [];
  await fixture(async ({ editor, load, reader }) => {
    await load('[보고서](회의%20첨부%203f9a2c/a%20b.pdf) [표](<회의 첨부 3f9a2c/표.txt>) [문서](next.md) [밖](../회의%20첨부%203f9a2c/a.pdf) <a data-reader-attachment="x" href="next.md">가짜</a>'); editor.setReader(true);
    for (const anchor of reader.querySelectorAll("a")) anchor.click();
    assert.deepEqual(files, ["%ED%9A%8C%EC%9D%98%20%EC%B2%A8%EB%B6%80%203f9a2c/a%20b.pdf", "%ED%9A%8C%EC%9D%98%20%EC%B2%A8%EB%B6%80%203f9a2c/%ED%91%9C.txt"]); assert.deepEqual(links, ["next.md", "next.md"]);
  }, { onAttachment: (reference: string) => files.push(reference), onReaderLink: (href: string) => links.push(href) });
});
test("IMAGE 상대 경로는 이미지에서만 받고 링크 정의처럼 생긴 글은 화면에 남아", { skip: !helper }, () => fixture(async ({ editor, load, reader }) => {
  await load('[참고]: 내일까지\n\n[a](b.pdf "제목") ![그림 [b](c.pdf) *d*](e.png)\n\n![가][f] [나][f]\n\n[f]: 회%20첨부%203f9a2c/1.png'); editor.setReader(true);
  assert.match(reader.textContent, /\[참고\]: 내일까지/); assert.match(reader.textContent, /\[a\]\(b\.pdf "제목"\)/);
  assert.equal(reader.querySelectorAll(".nw-image-pending").length, 2); assert.equal(reader.querySelector("a").textContent, "나"); assert.ok(reader.querySelector("a[data-reader-attachment]"));
}, { loadImage: async () => null, onAttachment: () => {} }));
test("IMAGE 첨부 링크는 host가 첨부 폴더로 보는 바로 옆 폴더만 받아", { skip: !helper }, async () => {
  const { attachmentReference } = await import("./editor.ts"), encoded = "%ED%9A%8C%EC%9D%98%20%EC%B2%A8%EB%B6%80%20";
  assert.equal(attachmentReference("회의%20첨부%203f9a2c/a.pdf"), `${encoded}3f9a2c/a.pdf`); assert.equal(attachmentReference(`${encoded}3f9a2c/a.pdf`), `${encoded}3f9a2c/a.pdf`);
  assert.equal(attachmentReference("./회의 첨부 3F9A2C/a.pdf"), `./${encoded}3F9A2C/a.pdf`);
  for (const other of ["업무 첨부 202601/메모.md", "업무/회의 첨부 3f9a2c/a.pdf", "../회의 첨부 3f9a2c/a.pdf", ".회의 첨부 3f9a2c/a.pdf", "회의 첨부 3f9a2c/b/a.pdf"]) assert.equal(attachmentReference(other), null, other);
});
const pasteFile = (target: Element, file: any) => {
  const event = new dom.window.Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { files: [file], items: [{ kind: "file", type: file.type }], types: ["Files"], getData: () => "" } }); target.dispatchEvent(event);
};
test("ATTACH 저장된 이미지는 상대 경로 링크로 한 번에 넣고 Undo 한 번으로 돌아가", { skip: !helper }, async () => {
  const stored: any[] = [];
  await fixture(async ({ editor, view, load }) => {
    await load("앞"); editor.selectRange(1, 1, editor.version); const file = new dom.window.File([new Uint8Array(300 * 1024)], "a.jpg", { type: "image/jpeg" });
    pasteFile(view.contentDOM, file); await settle();
    assert.deepEqual(stored, [file]); assert.equal(text(editor), "앞![붙여넣은 이미지](회%20첨부%203f9a2c/%281%29.jpg)"); editor.undo(); assert.equal(text(editor), "앞");
  }, { storeImage: async (file: Blob) => { stored.push(file); return "회 첨부 3f9a2c/(1).jpg"; } });
});
test("ATTACH 이미지를 연달아 붙여서 앞의 것이 빠지면 첨부 폴더에 있다고 알려", { skip: !helper }, async () => {
  const finish: ((value: string) => void)[] = [];
  await fixture(async ({ editor, view, load, messages }) => {
    await load(""); const file = new dom.window.File([new Uint8Array(10)], "a.jpg", { type: "image/jpeg" });
    pasteFile(view.contentDOM, file); pasteFile(view.contentDOM, file); await settle();
    finish[0]("a/1.jpg"); await settle(); assert.equal(text(editor), ""); assert.match(messages.at(-1)!, /첨부 폴더에 저장돼 있어/);
    finish[1]("a/2.jpg"); await settle(); assert.equal(text(editor), "![붙여넣은 이미지](a/2.jpg)");
  }, { storeImage: () => new Promise<string>(resolve => finish.push(resolve)) });
});
test("ATTACH 저장하는 동안 글·선택·문서가 바뀌거나 저장에 실패하면 본문에 넣지 않아", { skip: !helper }, async () => {
  let finish: (value: string | null) => void = () => {}, fail: (error: Error) => void = () => {};
  await fixture(async ({ editor, view, load, messages }) => {
    const file = new dom.window.File([new Uint8Array(10)], "a.jpg", { type: "image/jpeg" });
    for (const change of [() => editor.insert("글"), () => editor.selectRange(0, 1, editor.version), () => editor.setReader(true)]) {
      await load("본문"); pasteFile(view.contentDOM, file); change(); const expected = text(editor); finish("a%20첨부/1.jpg"); await settle(); assert.equal(text(editor), expected); editor.setReader(false);
    }
    await load("본문"); pasteFile(view.contentDOM, file); await load("다른 문서", "b.md"); finish("a/1.jpg"); await settle(); assert.equal(text(editor), "다른 문서");
    pasteFile(view.contentDOM, file); fail(new Error("자리 부족")); await settle(); assert.equal(text(editor), "다른 문서"); assert.match(messages.at(-1)!, /자리 부족/);
    // null이면 본문에 넣는 길로 가는데, 그 길은 256KiB 이하 PNG만 받아.
    pasteFile(view.contentDOM, file); finish(null); await settle(); assert.equal(text(editor), "다른 문서"); assert.match(messages.at(-1)!, /256KiB 이하 PNG/);
  }, { storeImage: () => new Promise((resolve, reject) => { finish = resolve as any; fail = reject; }) });
});
