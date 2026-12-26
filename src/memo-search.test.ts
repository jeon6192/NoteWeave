import { test } from "node:test";
import assert from "node:assert/strict";
import { Text } from "@codemirror/state";
import { findInLine, foldMemoText, locateMemoHit, searchMemoBuffer } from "./memo-search.ts";

test("대소문자와 풀린 자모를 구분하지 않고 원문 위치를 돌려줘", () => {
  const line = `앞 ${"한글".normalize("NFD")} README`;
  const [korean] = findInLine(line, foldMemoText("한글")), [english] = findInLine(line, foldMemoText("readme"));
  assert.equal(line.slice(korean.from, korean.to).normalize("NFC"), "한글");
  assert.equal(line.slice(english.from, english.to), "README");
  assert.deepEqual(findInLine("aaaa", "aa"), [{ from: 0, to: 2 }, { from: 2, to: 4 }]);
});

test("첫 일치의 줄과 전체 횟수를 세고, 바뀐 문서에서는 다시 찾아", () => {
  const doc = Text.of(["첫 줄", "여기 사과와 사과", "사과"]), hit = searchMemoBuffer(doc, "a.md", "사과")!;
  assert.deepEqual([hit.line, hit.column, hit.count, hit.excerpt.slice(hit.matchFrom, hit.matchTo)], [2, 3, 3, "사과"]);
  assert.deepEqual(locateMemoHit(doc, hit, "사과"), { from: 7, to: 9 });
  assert.deepEqual(locateMemoHit(Text.of(["사과", "없음"]), hit, "사과"), { from: 0, to: 2 });
  assert.equal(locateMemoHit(Text.of(["없음"]), hit, "사과"), null);
});
