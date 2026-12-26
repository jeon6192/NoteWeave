// 편집기 경계 시험. 실제 WebView, 입력기, 클립보드는 여기서 확인하지 않아.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EditorState } from "@codemirror/state";
import type { Transaction, TransactionSpec } from "@codemirror/state";
import { history, undo, redo, undoDepth, isolateHistory } from "@codemirror/commands";
import {
  assembleChunks,
  eolField,
  snapshotOf,
  iterateSnapshot,
  SNAPSHOT_CHUNK_UTF16,
  tableToSource,
  markdownToReaderHtml,
  classifyPastedHtml,
  convertPastedHtml,
  planPaste,
  languageDecision,
  displayExtensions,
  LANGUAGE_BUDGET_UTF16,
  createWrapBudgetField,
  createEditor,
} from "./editor.ts";
import { EditorView } from "@codemirror/view";
import { syntaxTree, ensureSyntaxTree } from "@codemirror/language";
import type { LoadedDoc, TableRow, ConvertedHtml } from "./editor.ts";

const stateOf = (loaded: LoadedDoc) =>
  EditorState.create({ doc: loaded.text, extensions: [eolField.init(() => loaded.eol), history()] });

const joined = (state: EditorState, bom = false) => [...snapshotOf(state, bom, 0).chunks].join("");

const split = (s: string, sizes: number[]) => {
  const out: string[] = [];
  let i = 0;
  for (const n of sizes) {
    out.push(s.slice(i, i + n));
    i += n;
  }
  out.push(s.slice(i));
  return out;
};

const ROUNDTRIP = [
  "",
  "a",
  "a\n",
  "a\r\n",
  "a\r",
  "a\r\nb\r\nc",
  "a\nb\r\nc\rd\n",
  "\nA\r\nB",
  "\r\n\r\n",
  "끝에 물음표?",
  "한글\r\n😀이모지\n\n",
  "x\r\r\n\n\r",
];

test("load→snapshot 왕복이 EOL·최종 개행을 그대로 보존해(무편집)", async () => {
  for (const src of ROUNDTRIP) {
    for (const sizes of [[], [1], [1, 1, 1], [2, 1]]) {
      const loaded = await assembleChunks(split(src, sizes));
      const state = stateOf(loaded);
      assert.equal(joined(state), src, JSON.stringify({ src, sizes }));
      assert.equal(snapshotOf(state, false, 0).utf16Length, src.length);
      assert.equal(loaded.stats.utf16Length, src.length);
    }
  }
});

test("chunk 경계에 걸친 CRLF를 하나의 CRLF로 읽어", async () => {
  const loaded = await assembleChunks(["a\r", "\nb\r", "", "\nc"]);
  assert.deepEqual([loaded.stats.lf, loaded.stats.crlf, loaded.stats.cr], [0, 2, 0]);
  assert.equal(loaded.text.lines, 3);
});

test("BOM은 snapshot 첫 글자로만 붙고 길이에 포함돼", async () => {
  const state = stateOf(await assembleChunks(["a\r\nb"]));
  const snap = snapshotOf(state, true, 7);
  assert.equal(snap.version, 7);
  assert.equal([...snap.chunks].join(""), "﻿a\r\nb");
  assert.equal(snap.utf16Length, 5);
});

const apply = (state: EditorState, spec: TransactionSpec) => state.update(spec).state;

test("기존 줄 EOL은 유지하고 새 줄은 그 줄의 EOL을 따라", async () => {
  // LF가 기본이고 둘째 줄만 CRLF인 혼합 문서
  let s = stateOf(await assembleChunks(["a\nb\r\nc\n"]));
  // 줄 끝 앞 입력: 줄 끝 종류 유지
  s = apply(s, { changes: { from: 3, insert: "X" } });
  assert.equal(joined(s), "a\nbX\r\nc\n");
  // CRLF 줄 중간에서 Enter: 새 줄도 CRLF
  s = apply(s, { changes: { from: 3, insert: "\n" } });
  assert.equal(joined(s), "a\nb\r\nX\r\nc\n");
  // LF 줄에서 Enter: LF
  s = apply(s, { changes: { from: 1, insert: "\n" } });
  assert.equal(joined(s), "a\n\nb\r\nX\r\nc\n");
});

test("줄 합치기는 지운 줄 끝만 없애고 나머지 EOL은 그대로야", async () => {
  let s = stateOf(await assembleChunks(["a\r\nb\nc\r\nd"]));
  // 기본 EOL은 CRLF(2개), b 뒤만 LF 마크. a 뒤 줄 끝(위치 1) 삭제
  s = apply(s, { changes: { from: 1, to: 2 } });
  assert.equal(joined(s), "ab\nc\r\nd");
  // LF 줄 끝(위치 2) 삭제 → 마크도 사라지고 남은 줄 끝은 CRLF
  s = apply(s, { changes: { from: 2, to: 3 } });
  assert.equal(joined(s), "abc\r\nd");
  // 백스페이스로 줄 끝 앞 글자 삭제: 줄 끝 유지
  s = apply(s, { changes: { from: 2, to: 3 } });
  assert.equal(joined(s), "ab\r\nd");
});

test("마지막 줄에 추가한 줄은 앞 줄 끝을 따르고, 줄 끝이 없던 문서는 LF야", async () => {
  let s = stateOf(await assembleChunks(["a\r\nb"]));
  s = apply(s, { changes: { from: s.doc.length, insert: "\nc" } });
  assert.equal(joined(s), "a\r\nb\r\nc");
  let t = stateOf(await assembleChunks(["only"]));
  t = apply(t, { changes: { from: 4, insert: "\nnext\n" } });
  assert.equal(joined(t), "only\nnext\n");
});

test("CRLF 텍스트를 붙여넣어도 CM 정규화 뒤 삽입 위치 줄의 EOL 정책을 따라", async () => {
  let s = stateOf(await assembleChunks(["x\ny\n"]));
  s = apply(s, { changes: { from: 1, insert: "1\r\n2\r\n3" } });
  assert.equal(joined(s), "x1\n2\n3\ny\n");
});

test("큰 단일 줄 snapshot은 상한 이하로 나누고 surrogate pair를 자르지 않아", async () => {
  const unit = "가a😀";
  let line = "";
  while (line.length < SNAPSHOT_CHUNK_UTF16 * 3 + 5) line += unit;
  const src = `${line}\r\n${line}`;
  const s = stateOf(await assembleChunks(split(src, [100000, 300001])));
  const chunks = [...snapshotOf(s, true, 0).chunks];
  assert.ok(chunks.length >= 6);
  for (const c of chunks) {
    assert.ok(c.length <= SNAPSHOT_CHUNK_UTF16);
    assert.ok(Buffer.byteLength(c, "utf8") <= 1024 * 1024);
    const last = c.charCodeAt(c.length - 1);
    assert.ok(!(last >= 0xd800 && last <= 0xdbff), "high surrogate로 끝나면 안 돼");
    const first = c.charCodeAt(0);
    assert.ok(!(first >= 0xdc00 && first <= 0xdfff), "low surrogate로 시작하면 안 돼");
  }
  assert.equal(chunks.join(""), `﻿${src}`);
});

test("작은 상한에서도 surrogate 경계를 지켜", () => {
  const s = EditorState.create({ doc: "😀😀😀", extensions: [eolField] });
  for (const cap of [2, 3, 4, 5]) {
    const parts = [...iterateSnapshot(s.doc, s.field(eolField), false, cap)];
    assert.equal(parts.join(""), "😀😀😀");
    for (const p of parts) assert.equal(p.length % 2, 0, `cap ${cap}: ${JSON.stringify(parts)}`);
  }
});

test("snapshot은 캡처 시점 doc/EOL/version으로 고정되고 여러 번 순회할 수 있어", async () => {
  const s0 = stateOf(await assembleChunks(["a\r\nb"]));
  const snap = snapshotOf(s0, false, 3);
  const s1 = apply(s0, { changes: { from: 0, to: s0.doc.length, insert: "changed\n" } });
  assert.equal(joined(s1), "changed\r\n");
  assert.equal([...snap.chunks].join(""), "a\r\nb");
  assert.equal([...snap.chunks].join(""), "a\r\nb");
  assert.equal(snap.version, 3);
});

test("load 입력 스트림이 실패하면 reject하고 부분 결과를 만들지 않아", async () => {
  async function* broken() {
    yield "partial\r\n";
    throw new Error("io");
  }
  await assert.rejects(assembleChunks(broken()), /io/);
});

test("isolateHistory paste는 인접 타이핑과 합쳐지지 않고 Undo 한 번에 통째로 돌아가", () => {
  let state = EditorState.create({ doc: "", extensions: [eolField, history()] });
  const run = (tr: Transaction) => {
    state = tr.state;
  };
  run(state.update({ changes: { from: 0, insert: "a" }, userEvent: "input.type" }));
  const pasted = "| 표 | 기호 |\n| --- | --- |\n| 007 | `*#` |";
  run(
    state.update({
      changes: { from: 1, insert: pasted },
      annotations: isolateHistory.of("full"),
      userEvent: "input.paste",
    }),
  );
  run(state.update({ changes: { from: state.doc.length, insert: "b" }, userEvent: "input.type" }));
  const target = { get state() { return state; }, dispatch: run };
  assert.equal(undo(target), true);
  assert.equal(state.doc.toString(), `a${pasted}`);
  assert.equal(undo(target), true);
  assert.equal(state.doc.toString(), "a");
  assert.equal(undo(target), true);
  assert.equal(state.doc.toString(), "");
});

const cell = (text: string, extra: Partial<TableRow["cells"][number]> = {}) => ({ text, header: false, rowspan: 1, colspan: 1, complex: false, ...extra });

test("헤더 있는 단순 표는 GFM으로, 앞자리0·빈 셀·기호·한글·줄바꿈을 보존해", () => {
  const rows: TableRow[] = [
    { section: "thead", cells: [cell("코드", { header: true }), cell("값|파이프", { header: true }), cell("", { header: true })] },
    { section: "tbody", cells: [cell("007"), cell("a*b_c#\\"), cell("")] },
    { section: "tbody", cells: [cell("줄1\n줄2"), cell("😀"), cell(" ")] },
  ];
  const r = tableToSource(rows);
  assert.equal(r.kind, "gfm");
  assert.equal(
    r.source,
    ["| 코드 | 값\\|파이프 |  |", "| --- | --- | --- |", "| 007 | a*b_c#\\ |  |", "| 줄1<br>줄2 | 😀 |   |"].join("\n"),
  );
  assert.ok(r.notices.some((n) => n.includes("<br>")));
});

test("헤더 없는 표는 첫 행을 승격하지 않고 HTML 표로 보존해", () => {
  const r = tableToSource([
    { section: "tbody", cells: [cell("1"), cell("<b>&")] },
    { section: "tbody", cells: [cell("007"), cell("")] },
  ]);
  assert.equal(r.kind, "html");
  assert.ok(!r.source.includes("<th"));
  assert.equal(r.source, "<table>\n<tbody>\n<tr><td>1</td><td>&lt;b&gt;&amp;</td></tr>\n<tr><td>007</td><td></td></tr>\n</tbody>\n</table>");
  assert.ok(!/\n\s*\n/.test(r.source), "HTML 블록 안에 빈 줄이 있으면 Markdown HTML 블록이 끊겨");
  assert.ok(r.notices.some((n) => n.includes("헤더")));
});

test("병합 셀은 헤더가 있어도 rowspan/colspan을 HTML에 보존해", () => {
  const r = tableToSource([
    { section: "thead", cells: [cell("A", { header: true, colspan: 2 })] },
    { section: "tbody", cells: [cell("x", { rowspan: 2 }), cell("y")] },
    { section: "tbody", cells: [cell("z")] },
  ]);
  assert.equal(r.kind, "html");
  assert.ok(r.source.includes('<th colspan="2">A</th>'));
  assert.ok(r.source.includes('<td rowspan="2">x</td>'));
  assert.ok(r.notices.some((n) => n.includes("병합")));
});

test("Reader 변환 단계: 이미지/위험 링크는 요청 가능한 요소로 만들지 않고 원문 줄 번호를 붙여", () => {
  const html = markdownToReaderHtml("# 제목\n\n![원격](https://example.com/x.png)\n\n[js](javascript:alert(1)) [f](file:///etc/passwd) [ok](https://example.com)\n");
  assert.ok(!html.includes("<img"));
  assert.ok(html.includes("이미지 미지원"));
  assert.ok(!html.includes('href="javascript'));
  assert.ok(!html.includes('href="file'));
  assert.ok(html.includes('href="https://example.com"'));
  assert.ok(html.includes('<h1 data-source-line="0">'));
});

// 줄 끝을 지운 뒤 Undo/Redo하면 원래 EOL 종류가 그대로 돌아와야 해.
const historyRun = async (src: string) => {
  let state = stateOf(await assembleChunks([src]));
  const target = {
    get state() {
      return state;
    },
    dispatch: (tr: Transaction) => {
      state = tr.state;
    },
  };
  const edit = (spec: TransactionSpec) => target.dispatch(state.update(spec));
  return { target, edit, bytes: () => joined(state), get state() { return state; } };
};

test("B-EOL-01: LF 기본 문서의 예외 CRLF 줄 끝 삭제→Undo/Redo가 CRLF를 복원해", async () => {
  const src = "a\nb\r\nc\n";
  const h = await historyRun(src);
  assert.equal(h.state.doc.line(2).to, 3);
  h.edit({ changes: { from: 3, to: 4 }, userEvent: "delete.forward" });
  assert.equal(h.bytes(), "a\nbc\n");
  assert.equal(undo(h.target), true);
  assert.equal(h.bytes(), src);
  assert.equal(redo(h.target), true);
  assert.equal(h.bytes(), "a\nbc\n");
  assert.equal(undo(h.target), true);
  assert.equal(h.bytes(), src);
});

test("예외 CR 줄 끝 삭제→Undo/Redo", async () => {
  const src = "a\nb\rc\nd";
  const h = await historyRun(src);
  h.edit({ changes: { from: 3, to: 4 }, userEvent: "delete.backward" });
  assert.equal(h.bytes(), "a\nbc\nd");
  undo(h.target);
  assert.equal(h.bytes(), src);
  redo(h.target);
  assert.equal(h.bytes(), "a\nbc\nd");
});

test("기본 EOL 줄 끝을 예외 EOL 줄 옆에서 지운 뒤 Undo해도 기본 EOL로 돌아와", async () => {
  // 기본 CRLF, b 뒤만 LF. a 뒤 CRLF(위치 1)를 지우면 합쳐진 줄의 끝은 LF라서 근접 규칙만으로는 틀려
  const src = "a\r\nb\nc\r\nd";
  const h = await historyRun(src);
  h.edit({ changes: { from: 1, to: 2 }, userEvent: "delete.forward" });
  assert.equal(h.bytes(), "ab\nc\r\nd");
  undo(h.target);
  assert.equal(h.bytes(), src);
  redo(h.target);
  assert.equal(h.bytes(), "ab\nc\r\nd");
  undo(h.target);
  assert.equal(h.bytes(), src);
});

test("여러 줄 범위를 paste로 바꾼 뒤 Undo/Redo가 원래 bytes와 paste 결과를 각각 복원해", async () => {
  const src = "h\r\nb\nc\rd\r\ne\n";
  const h = await historyRun(src);
  // 정규화 doc "h\nb\nc\nd\ne\n"에서 b..d(2..7) 교체
  assert.equal(h.state.doc.sliceString(2, 7), "b\nc\nd");
  h.edit({ changes: { from: 2, to: 7, insert: "X\nY" }, annotations: isolateHistory.of("full"), userEvent: "input.paste" });
  const pasted = h.bytes();
  assert.equal(pasted, "h\r\nX\r\nY\r\ne\n");
  h.edit({ changes: { from: h.state.doc.length, insert: "z" }, userEvent: "input.type" });
  undo(h.target);
  assert.equal(h.bytes(), pasted);
  undo(h.target);
  assert.equal(h.bytes(), src);
  redo(h.target);
  assert.equal(h.bytes(), pasted);
});

test("예외 EOL 줄에 새 줄 입력→Undo/Redo", async () => {
  const src = "a\nb\r\nc\n";
  const h = await historyRun(src);
  h.edit({ changes: { from: 2, insert: "N\n" }, userEvent: "input" });
  assert.equal(h.bytes(), "a\nN\r\nb\r\nc\n");
  undo(h.target);
  assert.equal(h.bytes(), src);
  redo(h.target);
  assert.equal(h.bytes(), "a\nN\r\nb\r\nc\n");
});

test("Undo 이전에 캡처한 snapshot은 Undo/Redo 뒤에도 변하지 않아", async () => {
  const h = await historyRun("a\nb\r\nc\n");
  h.edit({ changes: { from: 3, to: 4 }, userEvent: "delete.forward" });
  const snap = snapshotOf(h.state, false, 9);
  undo(h.target);
  redo(h.target);
  assert.equal([...snap.chunks].join(""), "a\nbc\n");
  assert.equal(snap.version, 9);
});

test("인접 Backspace가 history 한 묶음으로 합쳐져도 지운 줄 끝들의 원래 EOL을 모두 복원해", async () => {
  const src = "a\r\n\n\rb";
  const h = await historyRun(src);
  // 정규화 "a\n\n\nb"의 줄 끝 3, 2, 1을 뒤에서부터 인접하게 지워
  for (const pos of [3, 2, 1]) h.edit({ changes: { from: pos, to: pos + 1 }, userEvent: "delete.backward" });
  assert.equal(h.bytes(), "ab");
  assert.equal(undoDepth(h.state), 1, "세 삭제가 한 Undo 묶음이어야 이 시험이 의미가 있어");
  assert.equal(undo(h.target), true);
  assert.equal(h.bytes(), src);
  assert.equal(redo(h.target), true);
  assert.equal(h.bytes(), "ab");
  assert.equal(undo(h.target), true);
  assert.equal(h.bytes(), src);
});

test("떨어진 줄 끝 삭제 세 번은 Undo 세 번으로 각각 원래 EOL을 복원해", async () => {
  const src = "a\r\nb\nc\rd";
  const h = await historyRun(src);
  for (const pos of [5, 3, 1]) h.edit({ changes: { from: pos, to: pos + 1 }, userEvent: "delete.backward" });
  assert.equal(h.bytes(), "abcd");
  // 마지막 삭제(위치 1)부터 되돌아가
  undo(h.target);
  assert.equal(h.bytes(), "a\r\nbcd");
  undo(h.target);
  assert.equal(h.bytes(), "a\r\nb\ncd");
  undo(h.target);
  assert.equal(h.bytes(), src);
});

// 색칠 코드 HTML+plain 경계. Node에는 DOM이 없어서 DOMParser 결과 대신 같은 모양의 변환 결과 값을 넣어
// 결정 함수만 시험해.
test("pre/code뿐인 색칠 HTML은 code-wrapper이고 구조 태그나 코드 밖 링크가 있을 때만 구조야", () => {
  assert.equal(classifyPastedHtml(new Set(["PRE"]), false), "code-wrapper");
  assert.equal(classifyPastedHtml(new Set(["CODE"]), false), "code-wrapper");
  assert.equal(classifyPastedHtml(new Set(), false), "inline");
  assert.equal(classifyPastedHtml(new Set(["PRE", "TABLE"]), false), "structure");
  assert.equal(classifyPastedHtml(new Set(["UL"]), false), "structure");
  assert.equal(classifyPastedHtml(new Set(["H2"]), false), "structure");
  assert.equal(classifyPastedHtml(new Set(["PRE"]), true), "structure");
});

const converted = (kind: ConvertedHtml["kind"], markdown = "", text = ""): ConvertedHtml => ({ kind, markdown, text, notices: [] });

test("MD 문단에 색칠 코드 HTML+plain을 붙이면 plain 본문·공백을 정확히 넣어", () => {
  const plain = "SELECT 1;\n  -- 주석\tTAB  \n";
  const html = '<pre><span style="color:red">SELECT</span> 1;\n</pre>';
  const seen: string[] = [];
  const plan = planPaste({ plain, html }, false, "default", (h) => {
    seen.push(h);
    return converted("code-wrapper", "```\nSELECT 1;\n```", "SELECT 1;\n");
  });
  assert.deepEqual(seen, [html]);
  assert.equal(plan.insert, plain);
  assert.deepEqual(plan.notices, []);
});

test("실제 구조 HTML은 기존처럼 변환하고, plain 문맥·plain 모드는 HTML을 보지 않아", () => {
  const md = "| a |\n| --- |\n| 1 |";
  const conv = () => converted("structure", md, "a 1");
  assert.equal(planPaste({ plain: "a\t1", html: "<table>" }, false, "default", conv).insert, md);
  let called = false;
  const spy = () => {
    called = true;
    return converted("structure", md);
  };
  assert.equal(planPaste({ plain: "a\t1", html: "<table>" }, true, "default", spy).insert, "a\t1");
  assert.equal(planPaste({ plain: "a\t1", html: "<table>" }, false, "plain", spy).insert, "a\t1");
  assert.equal(called, false);
});

test("plain 없는 code-wrapper는 변환기의 원문 글자를 넣고 손실 가능성을 알려", () => {
  const plan = planPaste({ html: "<pre>x  y</pre>" }, false, "default", () => converted("code-wrapper", "", "x  y"));
  assert.equal(plan.insert, "x  y");
  assert.equal(plan.notices.length, 1);
  assert.equal(planPaste({}, false, "default", () => converted("inline")).insert, null);
});

// 표시 설정: 문법 분석을 언제 켜고 끄는지만 시험해.
test("auto는 4Mi 이하만, on은 예산을 넘어도, off는 항상 parser를 붙이지 않아(text는 언어 없음)", () => {
  const B = LANGUAGE_BUDGET_UTF16;
  assert.equal(B, 4 * 1024 * 1024);
  assert.equal(languageDecision("sql", B, "auto"), true);
  assert.equal(languageDecision("sql", B + 1, "auto"), false);
  assert.equal(languageDecision("markdown", B + 1, "on"), true);
  assert.equal(languageDecision("sql", 10, "off"), false);
  assert.equal(languageDecision("text", 10, "on"), false);
  assert.equal(languageDecision("markdown", 10, "auto"), true);
});

test("줄바꿈은 요청한 경우에만 EditorView.lineWrapping을 붙이고 강조 선택과 독립이야", () => {
  assert.ok(displayExtensions("sql", 10, { syntax: "off", lineWrapping: true }).includes(EditorView.lineWrapping));
  assert.equal(displayExtensions("sql", 10, { syntax: "off", lineWrapping: true }).length, 1);
  assert.ok(!displayExtensions("sql", 10, { syntax: "on", lineWrapping: false }).includes(EditorView.lineWrapping));
  assert.equal(displayExtensions("sql", 10, { syntax: "on", lineWrapping: false }).length, 1);
  assert.equal(displayExtensions("text", 10, { syntax: "on", lineWrapping: false }).length, 0);
});

test("parsedLength 관측: off는 0, 작은 문서는 파싱을 끝까지 밀면 문서 길이, 예산 초과 on은 생성 직후 일부만 파싱돼", () => {
  const small = "SELECT 1;\n-- 한글😀\nSELECT '끝';\n";
  const off = EditorState.create({ doc: small, extensions: displayExtensions("sql", small.length, { syntax: "off", lineWrapping: false }) });
  assert.equal(syntaxTree(off).length, 0);
  const on = EditorState.create({ doc: small, extensions: displayExtensions("sql", small.length, { syntax: "on", lineWrapping: false }) });
  assert.equal(ensureSyntaxTree(on, on.doc.length, 5000)?.length, on.doc.length);
  const row = "SELECT 1234567, '한글😀 literal', 42; -- comment\n";
  const big = row.repeat(Math.ceil((LANGUAGE_BUDGET_UTF16 + 1) / row.length));
  const forced = EditorState.create({ doc: big, extensions: displayExtensions("sql", big.length, { syntax: "on", lineWrapping: false }) });
  const parsed = syntaxTree(forced).length;
  assert.ok(big.length > LANGUAGE_BUDGET_UTF16);
  assert.ok(parsed < forced.doc.length, `parsed ${parsed} / ${forced.doc.length}`);
});

// NB-BLOCK-01: 실제 DOM 변환은 release에서 확인하고, 여기서는 변환된 구조 block의
// 원문 결합과 실제 markdown-it Reader 해석/CM history를 함께 확인해.
test("구조 표 paste 뒤 기존 제목이 표 셀로 삼켜지지 않고 한번 Undo로 돌아가", async () => {
  const base = "# 기존 본문\n\n내용\n";
  const table = "| 열 |\n| --- |\n| 값 |";
  let calls = 0;
  const plan = planPaste({ html: "<table>" }, false, "default", () => {
    calls++;
    return { ...converted("structure", table), block: true };
  }, { before: "", after: base.slice(0, 2) });
  const h = await historyRun(base);
  h.edit({ changes: { from: 0, insert: plan.insert! }, annotations: isolateHistory.of("full"), userEvent: "input.paste" });
  const html = markdownToReaderHtml(h.bytes());
  assert.match(html, /<h1[^>]*>기존 본문<\/h1>/, html);
  assert.equal((html.match(/<td\b/g) ?? []).length, 1);
  assert.equal(h.bytes(), `${table}\n\n${base}`);
  assert.equal(calls, 1);
  assert.equal(undo(h.target), true);
  assert.equal(h.bytes(), base);
});

test("구조 제목과 목록은 중간 문맥 양쪽에 필요한 빈 줄만 넣어", () => {
  for (const block of ["## 새 제목", "- 첫 항목\n- 둘째 항목"]) {
    const convert = () => ({ ...converted("structure", block), block: true });
    assert.equal(planPaste({ html: "<h2>" }, false, "default", convert, { before: "앞", after: "뒤" }).insert, `\n\n${block}\n\n`);
    assert.equal(planPaste({ html: "<ul>" }, false, "default", convert, { before: "앞\n", after: "\n뒤" }).insert, `\n${block}\n`);
    assert.equal(planPaste({ html: "<ul>" }, false, "default", convert, { before: "\n\n", after: "\n\n" }).insert, block);
    assert.equal(planPaste({ html: "<ul>" }, false, "default", convert, { before: "", after: "" }).insert, block);
  }
});

test("inline 링크 구조HTML과 plain 원문에는 block 빈줄을 강제하지 않아", () => {
  const context = { before: "앞", after: "뒤" };
  const link = () => ({ ...converted("structure", "[링크](<https://example.invalid>)"), block: false });
  assert.equal(planPaste({ html: "<a>" }, false, "default", link, context).insert, "[링크](<https://example.invalid>)");
  const block = () => ({ ...converted("structure", "## 제목"), block: true });
  assert.equal(planPaste({ html: "<h2>", plain: "**원문**\n" }, true, "default", block, context).insert, "**원문**\n");
  assert.equal(planPaste({ html: "<h2>", plain: "**원문**\n" }, false, "plain", block, context).insert, "**원문**\n");
  assert.equal(planPaste({ plain: "# 원문\n" }, false, "default", block, context).insert, "# 원문\n");
});

for (const fixture of [
  { label: "인용", html: "<blockquote>인용</blockquote>", source: "> 인용", readerTag: "blockquote" },
  { label: "구분선", html: "<hr>", source: "---", readerTag: "hr" },
]) {
  test(`NB-BLOCK-02 실제 HTML ${fixture.label} 뒤 기존 제목과 한번 Undo를 보존해`, async () => {
    const { JSDOM } = await import("jsdom");
    const dom = new JSDOM("");
    const previous = Object.getOwnPropertyDescriptor(globalThis, "DOMParser");
    Object.defineProperty(globalThis, "DOMParser", { value: dom.window.DOMParser, configurable: true });
    try {
      const base = "# 기존 본문\n\n내용\n";
      let calls = 0;
      const plan = planPaste({ html: fixture.html }, false, "default", html => {
        calls++;
        return convertPastedHtml(html);
      }, { before: "", after: base.slice(0, 2) });
      const h = await historyRun(base);
      h.edit({ changes: { from: 0, insert: plan.insert! }, annotations: isolateHistory.of("full"), userEvent: "input.paste" });
      const reader = markdownToReaderHtml(h.bytes());
      assert.match(reader, /<h1[^>]*>기존 본문<\/h1>/, reader);
      assert.ok(reader.includes(`<${fixture.readerTag}`), reader);
      assert.equal(h.bytes(), `${fixture.source}\n\n${base}`);
      assert.equal(calls, 1);
      assert.equal(undo(h.target), true);
      assert.equal(h.bytes(), base);
    } finally {
      if (previous) Object.defineProperty(globalThis, "DOMParser", previous);
      else Reflect.deleteProperty(globalThis, "DOMParser");
      dom.window.close();
    }
  });
}

// N-FG-WRAP-01: native timeout 해결 주장이 아니라 첫 state의 실제 wrap facet/history 검증이야.
test("wrap 예산: load 경계/원문 보존·재열기로 요청 상태를 다시 판정해", () => {
  const field = createWrapBudgetField(true);
  let below = EditorState.create({doc:"x".repeat(99999),extensions:[field]});
  below = below.update({changes:{from:0,insert:"x"}}).state;
  assert.equal(below.field(field).effective,true);
  below = below.update({changes:{from:0,insert:"x"}}).state;
  assert.equal(below.field(field).effective,false);
  for (const [length, effective] of [[99999, true], [100000, true], [100001, false]] as const) {
    const field = createWrapBudgetField(true), source = "가".repeat(length);
    const state = EditorState.create({doc:source, extensions:[field,eolField]});
    assert.equal(state.field(field).effective, effective);
    assert.equal(state.facet(EditorView.contentAttributes).some(a => typeof a === "object" && a.class === "cm-lineWrapping"), effective);
    assert.equal(joined(state), source);
  }
});
test("wrap 예산: 입력·paste·줄 합치기·Undo/Redo에서 첫 state부터 끄고 sticky로 보존해", () => {
  for (const mode of ["type", "paste", "join", "undo"] as const) {
    const field = createWrapBudgetField(true);
    const source = "x".repeat(100000) + (mode === "join" ? "\ny" : "");
    let state = EditorState.create({doc:source, extensions:[field,eolField, history()]});
    const target = {get state(){return state;}, dispatch(tr: Transaction){state=tr.state;}};
    if(mode === "undo") {
      state=state.update({changes:{from:50000,insert:"\n"},userEvent:"input"}).state;
      assert.equal(undo(target),true); // 100000 길이로 복귀는 허용해.
      assert.equal(state.field(field).effective,true);
    }
    state=state.update({changes:mode === "join" ? {from:100000,to:100001} : {from:0,insert:"y"}, userEvent:mode === "paste"?"input.paste":"input.type",annotations:isolateHistory.of("full")}).state;
    assert.equal(state.field(field).effective,false);
    assert.equal(state.doc.lines,1);
    assert.equal(undo(target),true);
    assert.equal(joined(state),source);
    assert.equal(state.field(field).effective,false);
    assert.equal(redo(target),true);
    assert.equal(state.field(field).effective,false);
  }
});

test("wrap 예산 DOM 연결: 실제 load/paste/Undo/reload의 요청·효과·안내와 snapshot을 보존해", async () => {
  const {JSDOM}=await import("jsdom");
  const dom=new JSDOM("<main></main>",{pretendToBeVisual:true});
  const globals=["window","document","navigator","MutationObserver","HTMLElement","Element","Node","DOMRect","getComputedStyle","requestAnimationFrame","cancelAnimationFrame"];
  const previous=globals.map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)] as const);
  for(const key of globals) Object.defineProperty(globalThis,key,{configurable:true,value:typeof dom.window[key]==="function" && ["getComputedStyle","requestAnimationFrame","cancelAnimationFrame"].includes(key)?dom.window[key].bind(dom.window):dom.window[key]});
  let view:EditorView|undefined;
  try {
    const host=dom.window.document.querySelector("main")!;
    const editor=createEditor(host,()=>{});
    view=EditorView.findFromDOM(host.querySelector(".cm-editor")!)!;
    async function* chunks(text:string){yield text;}
    const original="가".repeat(100000);
    await editor.load(chunks(original),{name:"guard.txt",bom:false,display:{syntax:"off",lineWrapping:true}});
    assert.equal(editor.displayState.requestedLineWrapping,true);
    assert.equal(editor.displayState.lineWrapping,true);
    assert.equal(view.contentDOM.classList.contains("cm-lineWrapping"),true);
    editor.paste({plain:"끝"},"plain");
    assert.equal(editor.displayState.lineWrapping,false);
    assert.equal(view.contentDOM.classList.contains("cm-lineWrapping"),false);
    assert.match(host.querySelector(".nw-wrap-notice")!.textContent!,/10만 자를 넘어서/);
    assert.doesNotMatch(host.querySelector(".nw-editor-status")!.textContent!, /실제 켬/);
    assert.equal([...editor.snapshot().chunks].join(""),"끝"+original);
    assert.equal(editor.undo(),true);
    assert.equal([...editor.snapshot().chunks].join(""),original);
    assert.equal(editor.displayState.lineWrapping,false);
    assert.deepEqual(await editor.findAsync("가"),{from:0,to:1});
    await editor.load(chunks(original),{name:"guard.txt",bom:false,display:{syntax:"off",lineWrapping:true}});
    assert.equal(editor.displayState.lineWrapping,true);
    assert.equal((host.querySelector(".nw-wrap-notice") as HTMLElement).hidden,true);
    await editor.load(chunks(original+"끝"),{name:"guard.txt",bom:false,display:{syntax:"off",lineWrapping:true}});
    assert.equal(editor.displayState.lineWrapping,false);
    assert.equal([...editor.snapshot().chunks].join(""),original+"끝");
  } finally {
    view?.destroy();dom.window.close();
    for(const [key,descriptor] of previous) {if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);}
  }
});
