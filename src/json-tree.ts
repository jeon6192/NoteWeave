// JSON 트리 화면이야. 원문에서 읽은 위치만 보여 주고 원문은 바꾸지 않아. 모든 글자는 textContent로만 넣어.
import { JSON_ARRAY, JSON_BROKEN, JSON_NUMBER, JSON_OBJECT, JSON_STRING, isContainer, jsonCopyText, jsonPath, nodeKey, nodeNear, nodeStart, parseJson, parseJsonLines } from "./json-source.ts";
import type { JsonDoc } from "./json-source.ts";
import { make, makeButton as button, shorten, visible } from "./data-view.ts";
import type { DataView, DataViewOptions } from "./data-view.ts";

// 보이는 행만 만들어도 전체 높이는 브라우저 한계(약 3300만 px) 안이어야 해. 항목 상한 50만 개는 가장 큰 글자에서도 그 안이야.
const EXPAND_ROW_LIMIT = 200_000, FIRST_ROWS = 1_000, OVERSCAN = 12;
const VALUE_CHARS = 200, PREVIEW_CHARS = 80, CARRY_LIMIT = 50_000;

// 탭을 바꿀 때 남기는 것은 펼침·선택·스크롤뿐이야. 분석 결과는 다시 만들어.
export type JsonTreeState = { readonly expanded: Uint8Array; readonly selected: number; readonly entry: number; readonly top: number };
export type JsonTree = DataView<JsonTreeState> & { setLines(lines: boolean): void };

export function createJsonTree(options: DataViewOptions): JsonTree {
  const element = make("section", "nw-json"); element.hidden = true; element.setAttribute("aria-label", "JSON 트리");
  const bar = make("div", "nw-json-bar"), path = make("code", "nw-json-path"), alert = make("div", "nw-json-alert"), alertText = make("p", "");
  const note = make("p", "nw-json-note"); note.setAttribute("role", "status");
  const scroller = make("div", "nw-json-scroller"), spacer = make("div", "nw-json-rows");
  scroller.tabIndex = 0; scroller.setAttribute("role", "tree"); scroller.setAttribute("aria-label", "JSON 항목");
  spacer.setAttribute("role", "presentation");
  const rowPrefix = `nw-json-${Math.random().toString(36).slice(2, 8)}-`;

  let doc: JsonDoc | null = null, expanded = new Uint8Array(0), rows = new Int32Array(0), rowCount = 0;
  let lines = false, selected = -1, entry = -1, rowHeight = 22, first = -1, last = -1;

  const goSource = button("원문에서 보기", () => { if (doc && selected >= 0) options.onOpenSource(nodeStart(doc, selected)); });
  goSource.title = "선택한 항목의 원문 위치로 가기 (Enter)";
  const copyPath = button("경로 복사", () => { if (doc && selected >= 0) { const value = jsonPath(doc, selected); options.onCopy(value, `경로를 복사했어요 · ${value}`); } });
  const copyValue = () => { if (doc && selected >= 0) options.onCopy(jsonCopyText(doc, selected), !doc.open[selected] ? "값을 복사했어요" : doc.error?.limited ? "값을 읽은 데까지만 복사했어요" : "값을 오류 앞까지만 복사했어요"); };
  const copyButton = button("값 복사", copyValue); copyButton.title = "선택한 항목의 값 복사 (⌘C)";
  const expandAll = button("모두 펼치기", () => { if (doc) { say(""); expandUnder(0); rebuild(); reveal(selected); } });
  const collapseAll = button("모두 접기", () => { if (doc) { say(""); expanded.fill(0); expanded[0] = 1; fold(topLevel(selected)); rebuild(); reveal(selected); } });
  const errorButton = button("오류 위치 보기", () => { if (doc?.error) options.onOpenSource(doc.error.at); });
  const actions = make("div", "nw-json-actions"); actions.append(goSource, copyPath, copyButton, expandAll, collapseAll);
  bar.append(path, actions); alert.append(alertText, errorButton); alert.setAttribute("role", "status"); alert.hidden = true; note.hidden = true;
  scroller.append(spacer); element.append(bar, alert, note, scroller);

  const say = (text: string) => { note.textContent = text; note.hidden = !text; };
  // 접으면서 올라간 선택은 사용자가 고른 게 아니라서 원문 커서를 옮길 근거로 쓰지 않아.
  const fold = (node: number) => { if (entry === selected) entry = node; select(node); };
  const topLevel = (node: number) => { if (doc) while (node > 0 && doc.parent[node] > 0) node = doc.parent[node]; return node; };
  // node 아래를 얕은 단계부터 펼치고, 행이 상한을 넘기 전 단계에서 멈춰.
  const expandUnder = (node: number, limit = EXPAND_ROW_LIMIT, levels = Infinity): void => {
    if (!doc) return;
    let level = [node], total = 0, depth = 0;
    while (level.length) {
      let added = 0;
      for (const item of level) added += doc.size[item];
      if (depth >= levels || depth && total + added > limit) { if (depth < levels) say(`행이 너무 많아요 ${depth}단계까지만 펼쳤어요`); return; }
      total += added; depth++;
      const below: number[] = [];
      for (const item of level) {
        expanded[item] = 1;
        for (let child = item + 1; child < doc.next[item]; child = doc.next[child]) if (doc.size[child]) below.push(child);
      }
      level = below;
    }
  };
  const rebuild = () => {
    if (!doc) return;
    let count = 0;
    if (rows.length < doc.count) rows = new Int32Array(doc.count);
    for (let node = 0; node < doc.count;) { rows[count++] = node; node = isContainer(doc, node) && !expanded[node] ? doc.next[node] : node + 1; }
    rowCount = count; spacer.style.height = `${rowCount * rowHeight}px`; draw(true);
  };
  const rowOf = (node: number) => {
    let low = 0, high = rowCount - 1;
    while (low < high) { const middle = (low + high) >> 1; if (rows[middle] < node) low = middle + 1; else high = middle; }
    return rows[low] === node ? low : -1;
  };
  const depthOf = (node: number) => { let depth = 1; for (let up = doc!.parent[node]; up >= 0; up = doc!.parent[up]) depth++; return depth; };
  const preview = (node: number) => {
    if (doc!.kind[node] === JSON_ARRAY) return "";
    let text = "";
    for (let child = node + 1; child < doc!.next[node]; child = doc!.next[child]) {
      text += `${text ? ", " : ""}${visible(shorten(nodeKey(doc!, child) ?? "", 40))}`;
      if (text.length > PREVIEW_CHARS) return `${shorten(text, PREVIEW_CHARS).replace(/…$/, "")}…`;
    }
    return text;
  };
  const makeRow = (index: number) => {
    const node = rows[index], source = doc!, container = isContainer(source, node), row = make("div", "nw-json-row");
    const depth = depthOf(node);
    row.id = `${rowPrefix}${node}`; row.dataset.node = String(node); row.setAttribute("role", "treeitem");
    row.style.top = `${index * rowHeight}px`; row.style.height = `${rowHeight}px`;
    row.style.setProperty("--depth", String(Math.min(depth - 1, 40)));
    row.setAttribute("aria-level", String(depth)); row.setAttribute("aria-posinset", String(source.order[node] + 1));
    row.setAttribute("aria-setsize", String(source.parent[node] < 0 ? 1 : source.size[source.parent[node]]));
    row.setAttribute("aria-selected", String(node === selected));
    const toggle = make("span", "nw-json-toggle"); toggle.setAttribute("aria-hidden", "true");
    if (container && source.size[node]) { row.setAttribute("aria-expanded", String(!!expanded[node])); toggle.dataset.toggle = ""; }
    row.append(toggle);
    const key = nodeKey(source, node);
    if (key !== null) row.append(make("span", "nw-json-key", key ? visible(shorten(key, VALUE_CHARS)) : '""'), make("span", "nw-json-colon", ":"));
    else if (source.parent[node] >= 0) row.append(make("span", "nw-json-index", String(source.order[node])), make("span", "nw-json-colon", ":"));
    if (container) {
      const object = source.kind[node] === JSON_OBJECT, size = `${source.size[node].toLocaleString()}${source.open[node] ? "…" : ""}`;
      row.append(make("span", "nw-json-size", object ? `{${size}}` : `[${size}]`));
      if (!expanded[node]) { const names = preview(node); if (names) row.append(make("span", "nw-json-preview", names)); }
      if (source.open[node]) row.append(make("span", "nw-json-badge", source.error?.limited ? "뒤쪽 생략" : "닫히지 않음"));
    } else {
      const kind = source.kind[node], from = source.from[node], to = source.to[node], long = to - from > VALUE_CHARS + 2;
      // 긴 문자열은 앞부분만 풀어. 이스케이프 중간에서 잘릴 수 있어서 끝의 불완전한 표기는 버려.
      const raw = long ? source.text.slice(from, from + VALUE_CHARS) : source.text.slice(from, to);
      let shown = kind === JSON_BROKEN ? visible(raw) : raw;
      if (kind === JSON_STRING) {
        const whole = long ? `${raw.replace(/(^|[^\\])((?:\\\\)*)\\(?:u[0-9a-fA-F]{0,3})?$/, "$1$2")}"` : raw;
        shown = `"${visible(JSON.parse(whole) as string)}${long ? "" : '"'}`;
      }
      const value = make("span", `nw-json-value is-${kind === JSON_STRING ? "string" : kind === JSON_NUMBER ? "number" : "atom"}`, shown);
      row.append(value);
      if (long) row.append(make("span", "nw-json-size", `… 전체 ${(to - from).toLocaleString()}자`));
    }
    if (source.kind[node] === JSON_BROKEN) row.append(make("span", "nw-json-badge", "읽지 못한 줄"));
    if (source.duplicate[node]) row.append(make("span", "nw-json-badge", "중복 키"));
    return row;
  };
  const draw = (force = false) => {
    if (!doc) return;
    const from = Math.max(0, Math.floor(scroller.scrollTop / rowHeight) - OVERSCAN);
    const to = Math.min(rowCount, Math.ceil((scroller.scrollTop + scroller.clientHeight) / rowHeight) + OVERSCAN);
    if (!force && from === first && to === last) return;
    first = from; last = to;
    const fragment = document.createDocumentFragment();
    for (let index = from; index < to; index++) fragment.append(makeRow(index));
    spacer.replaceChildren(fragment); markActive();
  };
  const markActive = () => {
    const id = `${rowPrefix}${selected}`;
    if (spacer.querySelector(`#${id}`)) scroller.setAttribute("aria-activedescendant", id); else scroller.removeAttribute("aria-activedescendant");
  };
  const select = (node: number) => {
    selected = node;
    // 행을 다시 만들지 않아야 두 번 누르기가 같은 행에서 이어져.
    for (const row of spacer.querySelectorAll<HTMLElement>(".nw-json-row")) row.setAttribute("aria-selected", String(row.dataset.node === String(node)));
    path.textContent = doc && node >= 0 ? jsonPath(doc, node) : ""; path.title = path.textContent.slice(0, 2_000);
    for (const item of [goSource, copyPath, copyButton, expandAll, collapseAll]) item.disabled = node < 0;
    markActive();
  };
  const reveal = (node: number, center = false) => {
    if (!doc || node < 0) return;
    let opened = false;
    for (let up = doc.parent[node]; up >= 0; up = doc.parent[up]) if (!expanded[up]) { expanded[up] = 1; opened = true; }
    if (opened) rebuild();
    const top = rowOf(node) * rowHeight, view = scroller.clientHeight;
    if (center && (top < scroller.scrollTop || top + rowHeight > scroller.scrollTop + view)) scroller.scrollTop = Math.max(0, top - view / 2);
    else if (top < scroller.scrollTop) scroller.scrollTop = top;
    else if (top + rowHeight > scroller.scrollTop + view) scroller.scrollTop = top + rowHeight - view;
    draw();
  };
  const toggle = (node: number, open: boolean, deep = false) => {
    if (!doc || !doc.size[node]) return;
    say("");
    if (open && deep) expandUnder(node);
    else if (deep) expanded.fill(0, node, doc.next[node]);
    else expanded[node] = open ? 1 : 0;
    // 접는 묶음 안에 있던 선택은 그 묶음으로 올려.
    if (!open && selected > node && selected < doc.next[node]) fold(node);
    rebuild();
  };
  // 외부에서 바뀐 문서를 다시 읽을 때 같은 키와 순번을 따라 펼침과 선택을 이어 가.
  const carry = (old: JsonDoc, oldExpanded: Uint8Array, oldSelected: number, now: JsonDoc): number => {
    const nameOf = (source: JsonDoc, node: number) => nodeKey(source, node) ?? source.order[node];
    // 고른 항목은 조상 경로만 따라가서 찾아. 큰 문서에서 펼침을 다 옮기지 못해도 선택은 남아.
    const path: number[] = [];
    for (let node = oldSelected; node > 0; node = old.parent[node]) path.push(node);
    let kept = 0, visited = 0;
    while (path.length && kept >= 0) {
      const node = path.pop()!, name = nameOf(old, node), end = now.next[kept];
      // 중복 키면 같은 이름 중 몇 번째였는지까지 맞춰.
      let skip = 0;
      if (old.duplicate[node]) for (let child = old.parent[node] + 1; child < node; child = old.next[child]) if (nameOf(old, child) === name) skip++;
      let child = kept + 1;
      while (child < end && (nameOf(now, child) !== name || skip-- > 0)) child = now.next[child];
      kept = child < end ? child : -1;
    }
    for (let up = kept > 0 ? now.parent[kept] : -1; up >= 0; up = now.parent[up]) expanded[up] = 1;
    const pairs: [number, number][] = [[0, 0]];
    while (pairs.length) {
      const [before, after] = pairs.pop()!;
      if (!oldExpanded[before] || !isContainer(now, after)) continue;
      expanded[after] = 1;
      if ((visited += old.size[before] + now.size[after]) > CARRY_LIMIT) break;
      const match = new Map<string | number, number>();
      for (let child = after + 1; child < now.next[after]; child = now.next[child]) { const key = nameOf(now, child); if (!match.has(key)) match.set(key, child); }
      for (let child = before + 1; child < old.next[before]; child = old.next[child]) { const to = match.get(nameOf(old, child)); if (to !== undefined) pairs.push([child, to]); }
    }
    return kept;
  };

  scroller.addEventListener("scroll", () => draw(), { passive: true });
  if (typeof ResizeObserver === "function") new ResizeObserver(() => { if (!element.hidden) draw(); }).observe(scroller);
  const rowNode = (event: Event) => { const row = (event.target as Element).closest<HTMLElement>(".nw-json-row"); return row ? Number(row.dataset.node) : -1; };
  scroller.addEventListener("click", event => {
    const node = rowNode(event); if (node < 0) return;
    select(node);
    if ((event.target as Element).closest("[data-toggle]")) toggle(node, !expanded[node], event.altKey);
  });
  scroller.addEventListener("dblclick", event => {
    const node = rowNode(event); if (node < 0 || !doc || (event.target as Element).closest("[data-toggle]")) return;
    if (isContainer(doc, node)) toggle(node, !expanded[node]); else options.onOpenSource(nodeStart(doc, node));
  });
  scroller.addEventListener("keydown", event => {
    if (!doc || selected < 0 || event.isComposing) return;
    // 한글 자판에서는 key가 자모로 와서 자판 위치로 판정해.
    if (event.metaKey && !event.altKey && !event.ctrlKey && !event.shiftKey && event.code === "KeyC") { event.preventDefault(); event.stopPropagation(); copyValue(); return; }
    if (event.metaKey || event.ctrlKey) return;
    const row = rowOf(selected), page = Math.max(1, Math.floor(scroller.clientHeight / rowHeight) - 1);
    let target = -1;
    if (event.key === "ArrowDown") target = Math.min(rowCount - 1, row + 1);
    else if (event.key === "ArrowUp") target = Math.max(0, row - 1);
    else if (event.key === "PageDown") target = Math.min(rowCount - 1, row + page);
    else if (event.key === "PageUp") target = Math.max(0, row - page);
    else if (event.key === "Home") target = 0;
    else if (event.key === "End") target = rowCount - 1;
    else if (event.key === "ArrowRight") { if (doc.size[selected]) { if (expanded[selected] && !event.altKey) target = row + 1; else toggle(selected, true, event.altKey); } }
    else if (event.key === "ArrowLeft") { if (doc.size[selected] && expanded[selected]) toggle(selected, false, event.altKey); else if (doc.parent[selected] >= 0) target = rowOf(doc.parent[selected]); }
    else if (event.key === " ") toggle(selected, !expanded[selected]);
    else if (event.key !== "Enter") return;
    // 기본 동작을 먼저 막아야 초점이 옮겨 간 원문에 줄이 들어가지 않아.
    event.preventDefault(); event.stopPropagation();
    if (event.key === "Enter") { options.onOpenSource(nodeStart(doc, selected)); return; }
    if (target >= 0) { select(rows[target]); reveal(selected); }
  });

  const showAlert = () => {
    const error = doc?.error; alert.hidden = !error; if (!error || !doc) return;
    if (error.limited) { alertText.textContent = `항목이 ${doc.count.toLocaleString()}개를 넘어서 앞부분만 보여 주고 있어요. 원문 편집·검색·저장은 그대로예요`; errorButton.hidden = true; return; }
    let line = 1, start = 0;
    for (let at = doc.text.indexOf("\n"); at >= 0 && at < error.at; at = doc.text.indexOf("\n", at + 1)) { line++; start = at + 1; }
    alertText.textContent = `${line.toLocaleString()}번째 줄 ${(error.at - start + 1).toLocaleString()}번째 칸 · ${error.reason}${doc.brokenLines ? ` · 읽지 못한 ${doc.brokenLines.toLocaleString()}줄은 글자 그대로 보여 줘요` : doc.count ? " · 여기 앞까지만 보여 주고 있어요" : ""}`;
    errorButton.hidden = false;
  };
  return {
    element,
    setLines(value) { lines = value; },
    show(text, focusAt, state) {
      const old = doc, oldExpanded = expanded, oldSelected = selected, oldEntry = entry, top = state?.top ?? scroller.scrollTop;
      say(""); first = last = -1;
      if (text === null) {
        doc = null; rowCount = 0; spacer.replaceChildren(); spacer.style.height = "0"; select(-1);
        alertText.textContent = "큰 문서라 트리를 만들지 않았어요. 원문 편집·검색·저장은 그대로예요"; alert.hidden = false; errorButton.hidden = true;
        return;
      }
      doc = lines ? parseJsonLines(text) : parseJson(text); expanded = new Uint8Array(doc.count);
      showAlert();
      if (!doc.count) { rowCount = 0; spacer.replaceChildren(); spacer.style.height = "0"; select(-1); return; }
      if (state && state.expanded.length === doc.count) {
        expanded.set(state.expanded); entry = state.entry; rebuild(); select(state.selected); scroller.scrollTop = top; draw(true);
        return;
      }
      if (focusAt === null && old?.count) {
        const kept = carry(old, oldExpanded, oldSelected, doc);
        // 고른 항목이 사라졌으면 맨 위로 가. 원문 커서를 옮길 근거로는 쓰지 않아.
        entry = kept < 0 || oldEntry === oldSelected ? Math.max(0, kept) : -1;
        rebuild(); select(Math.max(0, kept)); scroller.scrollTop = top; draw(true);
        return;
      }
      expandUnder(0, FIRST_ROWS, 2); say("");
      entry = nodeNear(doc, focusAt ?? 0);
      scroller.scrollTop = 0; rebuild(); select(entry); reveal(entry, true);
    },
    clear() { doc = null; expanded = new Uint8Array(0); rows = new Int32Array(0); rowCount = 0; selected = entry = first = last = -1; spacer.replaceChildren(); },
    reveal(position) { if (doc?.count) { entry = nodeNear(doc, position); select(entry); reveal(entry, true); } },
    state: () => doc ? { expanded, selected, entry, top: scroller.scrollTop } : null,
    movedTo: () => doc && selected >= 0 && selected !== entry ? nodeStart(doc, selected) : null,
    setStyle(fontFamily, fontSize) {
      const height = Math.round(fontSize * 1.65);
      scroller.style.fontFamily = path.style.fontFamily = fontFamily; scroller.style.fontSize = `${fontSize}px`;
      if (height === rowHeight) return;
      const top = scroller.scrollTop / rowHeight; rowHeight = height;
      if (doc) { rebuild(); scroller.scrollTop = top * rowHeight; draw(true); }
    },
    focus() { scroller.focus({ preventScroll: true }); },
  };
}
