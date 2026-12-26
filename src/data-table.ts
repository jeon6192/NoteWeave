// CSV·TSV 표 화면이야. 원문에서 읽은 위치만 보여 주고 원문은 바꾸지 않아. 모든 글자는 textContent로만 넣어.
import { cellNear, cellOf, cellText, columnName, detectSeparator, parseTable, rowText } from "./table-data.ts";
import type { TableDoc } from "./table-data.ts";
import { make, makeButton, shorten, visible } from "./data-view.ts";
import type { DataView, DataViewOptions } from "./data-view.ts";

const NUMBER = /^[-+]?[\d,]+(?:\.\d+)?%?$/;
const OVERSCAN = 8, CELL_CHARS = 200, WIDTH_ROWS = 300, MIN_UNITS = 4, MAX_UNITS = 44;
export type DataTableState = { readonly row: number; readonly column: number; readonly entry: number; readonly top: number; readonly left: number };

export function createDataTable(options: DataViewOptions): DataView<DataTableState> & { setTabs(only: boolean): void } {
  const element = make("section", "nw-json nw-table"); element.hidden = true; element.setAttribute("aria-label", "표");
  const bar = make("div", "nw-json-bar"), place = make("code", "nw-json-path"), alert = make("div", "nw-json-alert"), alertText = make("p", "");
  const scroller = make("div", "nw-table-scroller"), head = make("div", "nw-table-head"), body = make("div", "nw-table-body");
  scroller.tabIndex = 0; scroller.setAttribute("role", "grid"); scroller.setAttribute("aria-label", "표의 칸"); scroller.setAttribute("aria-readonly", "true");
  head.setAttribute("role", "rowgroup"); body.setAttribute("role", "rowgroup");
  const prefix = `nw-table-${Math.random().toString(36).slice(2, 8)}-`;

  let doc: TableDoc | null = null, tabs = false, row = 0, column = 0, entry = -1, rowHeight = 24, unit = 8, shown = "";
  // offsets[c]는 c열의 왼쪽 위치야. 첫 자리는 행 번호 칸의 폭이야.
  let offsets = new Float64Array([0]);

  const cell = () => doc ? cellOf(doc, row, column) : -1;
  const openSource = () => { if (doc?.rows) options.onOpenSource(position()); };
  const copyCell = () => { const at = cell(); if (doc && at >= 0) options.onCopy(cellText(doc, at), `${columnName(column)}${row + 1} 칸을 복사했어요`); };
  const goSource = makeButton("원문에서 보기", openSource); goSource.title = "고른 칸의 원문 위치로 가기 (Enter)";
  const copyButton = makeButton("칸 복사", copyCell); copyButton.title = "고른 칸의 값 복사 (⌘C)";
  const copyRow = makeButton("행 복사", () => { if (doc?.rows) options.onCopy(rowText(doc, row), `${(row + 1).toLocaleString()}행을 복사했어요`); });
  copyRow.title = "고른 행을 표 프로그램에 붙여 넣을 수 있게 복사";
  const alertButton = makeButton("", () => {
    if (!doc) return;
    if (doc.unclosed >= 0) options.onOpenSource(doc.unclosed); else { select(doc.uneven.first, 0); scroller.focus({ preventScroll: true }); }
  });
  const actions = make("div", "nw-json-actions"); actions.append(goSource, copyButton, copyRow);
  alert.setAttribute("role", "status"); alert.hidden = true; alert.append(alertText, alertButton);
  bar.append(place, actions); scroller.append(head, body); element.append(bar, alert, scroller);

  // 칸이 모자란 행을 고르면 그 행의 끝을 원문 위치로 봐.
  const position = () => { const at = cell(); return at >= 0 ? doc!.from[at] : doc!.to[doc!.rowStart[row + 1] - 1]; };
  const measure = () => {
    if (!doc) return;
    const sizes = new Float64Array(doc.columns).fill(MIN_UNITS);
    for (let r = 0; r < Math.min(doc.rows, WIDTH_ROWS); r++) for (let c = 0; c < doc.rowStart[r + 1] - doc.rowStart[r]; c++) {
      let units = 0;
      // 한글·한자는 영문 두 글자 폭이야.
      for (const char of doc.text.slice(doc.from[doc.rowStart[r] + c], Math.min(doc.to[doc.rowStart[r] + c], doc.from[doc.rowStart[r] + c] + MAX_UNITS))) units += char.codePointAt(0)! > 0x10ff ? 2 : 1;
      if (units > sizes[c]) sizes[c] = Math.min(MAX_UNITS, units);
    }
    offsets = new Float64Array(doc.columns + 1);
    offsets[0] = Math.round(Math.max(3, String(doc.rows).length + 1) * unit + 16);
    for (let c = 0; c < doc.columns; c++) offsets[c + 1] = offsets[c] + Math.round(sizes[c] * unit + 20);
    head.style.width = body.style.width = `${offsets[doc.columns]}px`; body.style.height = `${Math.max(0, doc.rows - 1) * rowHeight}px`;
  };
  const makeRow = (index: number, first: number, last: number) => {
    const source = doc!, line = make("div", "nw-table-row"), number = make("span", "nw-table-number", (index + 1).toLocaleString());
    line.setAttribute("role", "row"); line.setAttribute("aria-rowindex", String(index + 1)); line.dataset.row = String(index);
    line.style.height = `${rowHeight}px`; if (index) line.style.top = `${(index - 1) * rowHeight}px`;
    if (index === row) line.dataset.current = "";
    number.setAttribute("role", "rowheader"); number.setAttribute("aria-colindex", "1"); number.style.width = `${offsets[0]}px`;
    const gap = make("span", ""); gap.setAttribute("role", "presentation"); gap.style.cssText = `flex:none;width:${offsets[first] - offsets[0]}px`;
    line.append(number, gap);
    for (let c = first; c < last; c++) {
      const at = cellOf(source, index, c), item = make("span", "nw-table-cell", at < 0 ? "" : visible(shorten(cellText(source, at, CELL_CHARS), CELL_CHARS)));
      item.id = `${prefix}${index}-${c}`; item.dataset.column = String(c); item.style.width = `${offsets[c + 1] - offsets[c]}px`;
      item.setAttribute("role", index ? "gridcell" : "columnheader"); item.setAttribute("aria-colindex", String(c + 2));
      if (at < 0) item.dataset.missing = "";
      // 숫자는 자릿수를 견주기 쉽게 오른쪽에 맞춰. 머리글은 첫 값을 따라가.
      else if (NUMBER.test(index ? item.textContent! : visible(cellOf(source, 1, c) < 0 ? "" : cellText(source, cellOf(source, 1, c), 40)))) item.dataset.number = "";
      item.setAttribute("aria-selected", String(index === row && c === column));
      line.append(item);
    }
    return line;
  };
  const columnAt = (x: number) => {
    let low = 0, high = Math.max(0, offsets.length - 2);
    while (low < high) { const middle = (low + high + 1) >> 1; if (offsets[middle] <= x) low = middle; else high = middle - 1; }
    return low;
  };
  const draw = (force = false) => {
    if (!doc?.rows) return;
    const { scrollTop, scrollLeft, clientHeight, clientWidth } = scroller;
    const from = Math.max(1, Math.floor(scrollTop / rowHeight) + 1 - OVERSCAN), to = Math.min(doc.rows, Math.ceil((scrollTop + clientHeight) / rowHeight) + 1 + OVERSCAN);
    const first = Math.max(0, columnAt(scrollLeft + offsets[0]) - 2), last = Math.min(doc.columns, columnAt(scrollLeft + clientWidth) + 3);
    const key = `${from}:${to}:${first}:${last}`;
    if (!force && key === shown) return;
    shown = key;
    const fragment = document.createDocumentFragment();
    for (let index = from; index < to; index++) fragment.append(makeRow(index, first, last));
    head.replaceChildren(makeRow(0, first, last)); body.replaceChildren(fragment); markActive();
  };
  const markActive = () => {
    const id = `${prefix}${row}-${column}`;
    if (scroller.querySelector(`#${id}`)) scroller.setAttribute("aria-activedescendant", id); else scroller.removeAttribute("aria-activedescendant");
  };
  const label = () => {
    const usable = !!doc?.rows, at = cell();
    for (const item of [goSource, copyRow]) item.disabled = !usable;
    copyButton.disabled = at < 0;
    if (!usable) { place.textContent = place.title = ""; return; }
    const name = cellOf(doc!, 0, column), title = row && name >= 0 ? cellText(doc!, name, 60) : "", value = at < 0 ? "칸이 없어요" : cellText(doc!, at, 2_000);
    place.textContent = `${columnName(column)}${row + 1}${title ? ` · ${visible(shorten(title, 60))}` : ""} · ${visible(shorten(value, 400))}`;
    place.title = value.slice(0, 2_000);
  };
  // 이미 보이는 칸이면 화면을 다시 그리지 않아야 두 번 누르기가 같은 칸에서 이어져.
  const select = (nextRow: number, nextColumn: number, center = false) => {
    if (!doc?.rows) return;
    row = Math.max(0, Math.min(doc.rows - 1, nextRow)); column = Math.max(0, Math.min(doc.columns - 1, nextColumn));
    for (const line of scroller.querySelectorAll<HTMLElement>(".nw-table-row")) {
      const current = line.dataset.row === String(row); line.toggleAttribute("data-current", current);
      for (const item of line.querySelectorAll<HTMLElement>(".nw-table-cell")) item.setAttribute("aria-selected", String(current && item.dataset.column === String(column)));
    }
    const top = Math.max(0, row - 1) * rowHeight, view = scroller.clientHeight - rowHeight;
    if (row) {
      if (center && (top < scroller.scrollTop || top + rowHeight > scroller.scrollTop + view)) scroller.scrollTop = Math.max(0, top - view / 2);
      else if (top < scroller.scrollTop) scroller.scrollTop = top;
      else if (top + rowHeight > scroller.scrollTop + view) scroller.scrollTop = top + rowHeight - view;
    }
    const left = offsets[column] - offsets[0], right = offsets[column + 1];
    if (left < scroller.scrollLeft) scroller.scrollLeft = left;
    else if (right > scroller.scrollLeft + scroller.clientWidth) scroller.scrollLeft = Math.min(left, right - scroller.clientWidth);
    label(); draw(); markActive();
  };
  const showAlert = () => {
    const uneven = doc?.uneven.count ?? 0;
    alert.hidden = !doc || !doc.limited && doc.unclosed < 0 && !uneven && doc.rows > 0; alertButton.hidden = true;
    if (!doc || alert.hidden) return;
    if (!doc.rows) { alertText.textContent = "내용이 비어 있어요"; return; }
    if (doc.unclosed >= 0) { alertText.textContent = "따옴표가 닫히지 않아서 그 뒤가 한 칸으로 읽혀"; alertButton.textContent = "원문에서 보기"; alertButton.hidden = false; }
    else if (doc.limited) alertText.textContent = `표가 너무 커서 앞의 ${doc.rows.toLocaleString()}행, ${doc.columns.toLocaleString()}열까지만 보여 주고 있어요. 원문 편집·검색·저장은 그대로예요`;
    else { alertText.textContent = `머리글과 칸 수가 다른 행이 ${uneven.toLocaleString()}개 있어요. 처음은 ${(doc.uneven.first + 1).toLocaleString()}행이에요`; alertButton.textContent = "그 행 보기"; alertButton.hidden = false; }
  };

  scroller.addEventListener("scroll", () => draw(), { passive: true });
  if (typeof ResizeObserver === "function") new ResizeObserver(() => { if (!element.hidden) draw(); }).observe(scroller);
  const pick = (event: Event) => {
    const line = (event.target as Element).closest<HTMLElement>(".nw-table-row"), item = (event.target as Element).closest<HTMLElement>(".nw-table-cell");
    return line && (item || (event.target as Element).closest(".nw-table-number")) ? { row: Number(line.dataset.row), column: item ? Number(item.dataset.column) : 0 } : null;
  };
  scroller.addEventListener("click", event => { const at = pick(event); if (at) select(at.row, at.column); });
  scroller.addEventListener("dblclick", event => { if (pick(event)) openSource(); });
  scroller.addEventListener("keydown", event => {
    if (!doc?.rows || event.isComposing) return;
    // 한글 자판에서는 key가 자모로 와서 자판 위치로 판정해.
    if (event.metaKey && !event.altKey && !event.ctrlKey && !event.shiftKey && event.code === "KeyC") { event.preventDefault(); event.stopPropagation(); copyCell(); return; }
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const page = Math.max(1, Math.floor(scroller.clientHeight / rowHeight) - 2);
    const move = ({ ArrowDown: [1, 0], ArrowUp: [-1, 0], PageDown: [page, 0], PageUp: [-page, 0], ArrowRight: [0, 1], ArrowLeft: [0, -1], Home: [0, -column], End: [0, doc.columns] } as Record<string, [number, number]>)[event.key];
    if (!move && event.key !== "Enter") return;
    // 기본 동작을 먼저 막아야 초점이 옮겨 간 원문에 줄이 들어가지 않아.
    event.preventDefault(); event.stopPropagation();
    if (move) select(row + move[0], column + move[1]); else openSource();
  });

  return {
    element,
    setTabs(only) { tabs = only; },
    show(text, focusAt, state) {
      const kept = doc?.rows ? { top: scroller.scrollTop, left: scroller.scrollLeft, moved: movedTo() !== null } : null;
      shown = "";
      if (text === null) {
        doc = null; head.replaceChildren(); body.replaceChildren(); body.style.height = "0"; label();
        alertText.textContent = "큰 문서라 표를 만들지 않았어요. 원문 편집·검색·저장은 그대로예요"; alert.hidden = false; alertButton.hidden = true;
        return;
      }
      doc = parseTable(text, tabs ? "\t" : detectSeparator(text));
      scroller.setAttribute("aria-rowcount", String(doc.rows)); scroller.setAttribute("aria-colcount", String(doc.columns + 1));
      showAlert(); measure();
      if (!doc.rows) { head.replaceChildren(); body.replaceChildren(); row = column = 0; entry = -1; label(); return; }
      const keep = state ?? (focusAt === null ? kept : null);
      if (keep) {
        const { top, left } = keep;
        if (state) { ({ row, column } = state); entry = state.entry; }
        row = Math.min(row, doc.rows - 1); column = Math.min(column, doc.columns - 1);
        // 다시 읽어서 옮겨진 자리는 사용자가 고른 게 아니라서 원문 커서를 옮길 근거로 쓰지 않아.
        if (!state) entry = kept!.moved ? -1 : position();
        draw(true); scroller.scrollTop = top; scroller.scrollLeft = left; draw(true); label();
        return;
      }
      scroller.scrollTop = scroller.scrollLeft = 0; reveal(focusAt ?? 0); draw(true);
    },
    clear() { doc = null; row = column = 0; entry = -1; shown = ""; head.replaceChildren(); body.replaceChildren(); },
    reveal,
    state: () => doc?.rows ? { row, column, entry, top: scroller.scrollTop, left: scroller.scrollLeft } : null,
    movedTo,
    setStyle(fontFamily, fontSize) {
      const height = Math.round(fontSize * 1.75), top = scroller.scrollTop / rowHeight;
      scroller.style.fontFamily = place.style.fontFamily = fontFamily; scroller.style.fontSize = `${fontSize}px`;
      if (height === rowHeight && unit === fontSize * 0.62) return;
      rowHeight = height; unit = fontSize * 0.62;
      if (doc?.rows) { measure(); scroller.scrollTop = top * rowHeight; draw(true); }
    },
    focus() { scroller.focus({ preventScroll: true }); },
  };
  function reveal(at: number) { if (!doc?.rows) return; const near = cellNear(doc, at); select(near.row, near.column, true); entry = position(); }
  function movedTo() { return doc?.rows && position() !== entry ? position() : null; }
}
