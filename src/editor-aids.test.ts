import assert from "node:assert/strict";
import test from "node:test";
import { ensureSyntaxTree } from "@codemirror/language";
import { markdown } from "@codemirror/lang-markdown";
import { Compartment, EditorState, Text } from "@codemirror/state";
import { DEFAULT_AIDS, DEFAULT_PREFERENCES } from "./display-preferences.ts";
import { checkedDisplayPreferences } from "./editor.ts";
import { aidExtensions, BRACKET_COLORS, COLUMN_COLORS, envValues, indentStep, LOG_ERROR, nextProblem, parentLines, scanCells, setProblems } from "./editor-aids.ts";
import { aidFormatOf, checkProblems, PROBLEM_LIMIT } from "./problems.ts";
import { rainbow, THEMES } from "./themes.ts";

const found = (name: string, text: string) => checkProblems(aidFormatOf(name), text).problems.map(({ from, to }) => text.slice(from, to));

test("AIDS 설정은 없는 항목을 처음 값으로 채우고 모르는 항목을 버리며 잘못된 값은 거절해", () => {
  assert.deepEqual(checkedDisplayPreferences({ ...DEFAULT_PREFERENCES, aids: undefined }).aids, DEFAULT_AIDS);
  assert.deepEqual(checkedDisplayPreferences({ ...DEFAULT_PREFERENCES, aids: { folding: false, later: 1 } }).aids, { ...DEFAULT_AIDS, folding: false });
  assert.throws(() => checkedDisplayPreferences({ ...DEFAULT_PREFERENCES, aids: { folding: "no" } }), /편집 도우미/);
});

test("PROBLEMS 형식마다 어긋난 자리를 짚고 맞는 문서에는 아무것도 표시하지 않아", () => {
  assert.deepEqual(found("a.json", '{"a":1,"a":2}'), ['"a"', '"a"']);
  assert.deepEqual(found("a.json", '{"a":[1,]}'), ["]"]);
  assert.deepEqual(found("a.jsonl", '{"a":1}\n{bad}\n\n[2]'), ["b"]);
  assert.deepEqual(found("a.yaml", "a: 1\nb: {{ x }}\n---\n키: 2\n키: 3\n"), ["키"]);
  assert.deepEqual(found("a.toml", "a = 9223372036854775807\nb = x\n"), ["x"]);
  assert.deepEqual(found("a.xml", '<?xml version="1.0"?>\n<!DOCTYPE a [<!ENTITY x "<y>">]>\n<a b="1"><!-- < & --><![CDATA[<z&]]>&x;<가/></a>\n'), []);
  assert.deepEqual(found("a.xml", "<!DOCTYPE a [<!-- don't ]> --><!ENTITY x \"]\">]><a/>"), []);
  assert.deepEqual(found("a.xml", "<a><b></a>"), ["</a>"]);
  assert.deepEqual(found("a.csv", 'a,b\n"1,\n2",3\n\n4\n'), ["4"]);
  assert.deepEqual(found("a.csv", "a;b\n1,5;2\n"), []);
  assert.deepEqual(found(".env", 'A="x\nB=1\n"\nexport B=2\n#A=3\nA=4\n'), ["A"]);
  assert.deepEqual(found(".env", 'A="x \\" y\nB=1\nz"\nB=2\n'), []);
  assert.deepEqual(found("a.ini", "[x]\na=1\n[y]\na=2\n"), []);
  assert.deepEqual(found("a.conf", "a=1\na=2\n"), []);
  for (const name of ["a.json", "a.yaml", "a.toml", "a.xml", "a.csv", "a.jsonl"]) assert.deepEqual(checkProblems(aidFormatOf(name), " \n"), { problems: [], more: false });
});

test("PROBLEMS 상한에 닿으면 더 있다고 알리고 .env 안내에는 값을 넣지 않아", () => {
  const { problems, more } = checkProblems("csv", `a,b\n${"1\n".repeat(PROBLEM_LIMIT + 5)}`);
  assert.equal(problems.length, PROBLEM_LIMIT); assert.equal(more, true);
  assert.equal(checkProblems("env", "KEY=비밀하나\nKEY=비밀둘\n").problems.some(({ message }) => message.includes("비밀")), false);
});

test("CSV 열은 따옴표로 묶여 여러 줄에 걸친 칸에서도 이어져", () => {
  const cells = (text: string, start = 0) => { const out: [number, string][] = []; const next = scanCells(text, start, ",", (column, from, to) => out.push([column, text.slice(from, to)])); return { out, next }; };
  const first = cells('1,"가, ""나""\'');
  assert.deepEqual(first.out, [[0, "1"], [1, '"가, ""나""\'']]); assert.equal(first.next, 3);
  assert.deepEqual(cells('끝, 줄",3,', first.next), { out: [[1, '끝, 줄"'], [2, "3"], [3, ""]], next: 0 });
});

test(".env 값 가리기는 주석으로 막은 값과 여러 줄 값의 모든 줄을 가려", () => {
  const text = "# 설명\nA=1\n#OLD=2\nexport B=\"x\ny=z\nend\"\nEMPTY=\nC = 3";
  assert.deepEqual(envValues(Text.of(text.split("\n"))).map(({ from, to }) => text.slice(from, to)), ["1", "2", '"x', "y=z", 'end"', "3"]);
});

test(".env 값 가리기는 이름을 알아보지 못한 줄을 통째로 가리고 주석은 이름 뒤의 값만 가려", () => {
  const masked = (text: string) => { let out = "", at = 0; for (const { from, to } of envValues(Text.of(text.split("\n")))) { out += `${text.slice(at, from)}*`; at = to; } return out + text.slice(at); };
  assert.equal(masked('J="{\\"a\\":\\"x\\",\n\\"b\\":1}"\nB=1'), "J=*\n*\nB=*");
  assert.equal(masked('M="{\n "a": 1,\n "b": 2\n}"\nB=1'), "M=*\n*\n*\n*\nB=*");
  assert.equal(masked("A=x\\\ny=z\nK: 1\n이름=1\nA[0]=1\nhttps://a:b@c"), "A=*\n*\nK: *\n이름=*\nA[0]=*\n*");
  assert.equal(masked('# 설명\n# == 구역 ==\n## K=1\n# old K=1\n#P="a\n#b"\n# 끝'), "# 설명\n# == 구역 ==\n## K=*\n# old K=*\n#P=*\n*\n# 끝");
  assert.equal(masked("#K: 1\n# password: 1\n#K==1\n# 설명 글: \nK=-----BEGIN X\nU0VD=\n-----END X\nB=1"), "#K: *\n# password: *\n#K=*\n# 설명 글: \nK=*\n*\n*\nB=*");
});

test("검사하지 않았거나 끝나지 않은 문서를 오류가 없다고 하지 않고 로그는 앞뒤로 돌아가며 찾아", () => {
  const said = (problems: boolean) => nextProblem(EditorState.create({ doc: "{", extensions: aidExtensions({ aids: { ...DEFAULT_AIDS, problems }, format: "json", indentSize: 2, check: async () => null }) }), "json", 1);
  for (const { from, message } of [said(true), said(false)]) { assert.equal(from, null); assert.doesNotMatch(message, /오류가 없어/); }
  // 이름을 바꿔 형식이 달라지면 옛 결과를 이어 쓰지 않아.
  const place = new Compartment(), aidsOf = (format: "json" | "csv") => aidExtensions({ aids: DEFAULT_AIDS, format, indentSize: 2, check: async () => null });
  const done = EditorState.create({ doc: "{}", extensions: place.of(aidsOf("json")) }).update({ effects: setProblems.of({ items: [], more: false, status: "done" }) }).state;
  assert.equal(nextProblem(done, "json", 1).message, "찾은 오류가 없어요");
  assert.doesNotMatch(nextProblem(done.update({ effects: place.reconfigure(aidsOf("csv")) }).state, "csv", 1).message, /오류가 없어/);
  const log = (anchor: number, direction: 1 | -1) => nextProblem(EditorState.create({ doc: "ERROR a\nx\nERROR b\nx", selection: { anchor } }), "log", direction).from;
  assert.deepEqual([log(0, 1), log(10, 1), log(18, 1), log(0, -1), log(18, -1)], [10, 0, 0, 10, 10]);
});

test("고정할 윗줄은 형식의 구조를 따르고 코드 블록 안의 #은 제목으로 보지 않아", () => {
  const lines = (name: string, text: string, number: number) => { const state = EditorState.create({ doc: text, extensions: name.endsWith(".md") ? markdown() : [] }); ensureSyntaxTree(state, text.length, 5_000); /* 끝까지 분석한 결과는 다음 state부터 보여. */ return parentLines(state.update({}).state, aidFormatOf(name), number); };
  assert.deepEqual(lines("a.md", "# 가\n\n```\n# 코드\n```\n\n## 나\n\n글\n\n## 다\n\n글", 13), [1, 11]);
  assert.deepEqual(lines("a.yaml", "a:\n  b:\n  - x: 1\n    y: 2\n  c: 1", 4), [1, 2, 3]);
  assert.deepEqual(lines("a.json", '{\n  "a": [\n    1\n  ],\n  "b": {\n    "c": 1\n  }\n}', 6), [1, 5]);
  assert.deepEqual(lines("a.toml", "x = 1\n[a]\nb = 1\n[c]\nd = 1", 5), [4]);
  assert.deepEqual(lines("a.csv", "a,b\n1,2", 2), [1]);
});

test("들여쓰기 폭은 문서가 쓰는 폭을 따르고 로그 오류는 낱말로만 찾아", () => {
  assert.equal(indentStep(Text.of(["{", '  "a": {', '    "b": 1', "  }", "}"]), 4, 4), 2);
  assert.equal(indentStep(Text.of(["a", "\tb"]), 4, 2), 4);
  assert.equal(LOG_ERROR.test("10:00 ERROR x") && LOG_ERROR.test("[error] x") && LOG_ERROR.test('{"level":"error"}'), true);
  assert.equal(LOG_ERROR.test("no errors, ERROR_COUNT=0"), false);
});

test("테마 18개의 괄호·열 색은 서로 다르고 바탕에서 읽혀", () => {
  const light = (hex: string) => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16) / 255).map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4).reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
  for (const theme of THEMES) for (const count of [BRACKET_COLORS, COLUMN_COLORS]) {
    const colors = rainbow(theme.id, count);
    assert.equal(new Set(colors).size, count, theme.id);
    for (const color of colors) { const [low, high] = [light(color), light(theme.semantic.background)].sort((a, b) => a - b); assert.ok((high + .05) / (low + .05) >= 3, `${theme.id} ${color} ${(high + .05) / (low + .05)}`); }
  }
});
