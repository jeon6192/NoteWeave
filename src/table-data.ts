// CSV·TSV 원문을 값으로 바꾸지 않고 칸의 위치만 읽어. 따옴표와 공백이 원문 그대로 남아.
// 표의 높이와 폭이 브라우저 한계(약 3300만 px)를 넘지 않게 두는 상한이야. 모든 열이 가장 넓은 5만 열 표만 예외야.
export const TABLE_ROW_LIMIT = 500_000, TABLE_CELL_LIMIT = 2_000_000, TABLE_COLUMN_LIMIT = 50_000;

// 칸은 원문 순서로 놓이고 rowStart[r]은 r행의 첫 칸 번호야. rowStart의 길이는 행 수 + 1이야.
export type TableDoc = {
  readonly text: string; readonly separator: string; readonly rows: number; readonly columns: number;
  readonly rowStart: Int32Array; readonly from: Int32Array; readonly to: Int32Array;
  /** 닫히지 않은 따옴표의 위치야. 없으면 -1이야. */
  readonly unclosed: number;
  readonly limited: boolean;
  /** 머리글과 칸 수가 다른 행이야. 빈 줄은 세지 않아. */
  readonly uneven: { readonly count: number; readonly first: number };
};

export function parseTable(text: string, separator: string, rowLimit = TABLE_ROW_LIMIT, cellLimit = TABLE_CELL_LIMIT): TableDoc {
  let from = new Int32Array(1024), to = new Int32Array(1024), rowStart = new Int32Array(256);
  let cells = 0, rows = 0, at = 0, unclosed = -1, limited = false, columns = 0, unevenCount = 0, unevenFirst = -1;
  const wider = (old: Int32Array) => { const next = new Int32Array(old.length * 2); next.set(old); return next; };
  const split = separator.charCodeAt(0);
  while (at < text.length) {
    if (rows >= rowLimit || cells >= cellLimit) { limited = true; break; }
    if (rows + 1 >= rowStart.length) rowStart = wider(rowStart);
    rowStart[rows++] = cells;
    const first = cells;
    for (;;) {
      const start = at;
      // 따옴표는 칸의 첫 글자일 때만 묶음이야. 닫힌 뒤에 붙은 글자는 버리지 않고 칸에 넣어.
      if (text.charCodeAt(at) === 34) {
        for (at++; ; at += 2) {
          at = text.indexOf("\"", at);
          if (at < 0) { if (unclosed < 0) unclosed = start; at = text.length; break; }
          if (text.charCodeAt(at + 1) !== 34) { at++; break; }
        }
      }
      let code = text.charCodeAt(at);
      while (at < text.length && code !== split && code !== 10 && code !== 13) code = text.charCodeAt(++at);
      if (cells === from.length) { from = wider(from); to = wider(to); }
      from[cells] = start; to[cells++] = at;
      if (at >= text.length || code !== split) break;
      at++;
    }
    if (text.charCodeAt(at) === 13 && text.charCodeAt(at + 1) === 10) at++;
    at++;
    const size = cells - first;
    if (rows > 1 && size !== rowStart[1] && !(size === 1 && from[first] === to[first])) { if (unevenFirst < 0) unevenFirst = rows - 1; unevenCount++; }
    if (size > columns) { columns = Math.min(size, TABLE_COLUMN_LIMIT); limited ||= size > TABLE_COLUMN_LIMIT; }
  }
  if (rows + 1 >= rowStart.length) rowStart = wider(rowStart);
  rowStart[rows] = cells;
  return { text, separator, rows, columns, rowStart, from, to, unclosed, limited, uneven: { count: unevenCount, first: unevenFirst } };
}

/** 앞부분 몇 줄을 칸 수가 가장 고르게 나누는 글자를 골라. 정하지 못하면 쉼표야. */
export function detectSeparator(text: string): string {
  let best = ",", score = 0;
  for (const separator of [",", ";", "\t", "|"]) {
    const { rows, rowStart, uneven } = parseTable(text.slice(0, 64 * 1024), separator, 20), width = rows ? rowStart[1] : 0;
    const value = width < 2 ? 0 : (rows - uneven.count) / rows + Math.min(width, 100) / 1_000;
    if (value > score) { best = separator; score = value; }
  }
  return best;
}

export const cellOf = (doc: TableDoc, row: number, column: number) => { const cell = doc.rowStart[row] + column; return row < doc.rows && cell < doc.rowStart[row + 1] ? cell : -1; };
/** 묶은 따옴표를 풀고 겹친 따옴표를 하나로 줄인 값이야. limit을 주면 그 길이를 채울 만큼의 앞부분만 읽어. */
export function cellText(doc: TableDoc, cell: number, limit = Infinity): string {
  const raw = doc.text.slice(doc.from[cell], Math.min(doc.to[cell], doc.from[cell] + limit * 2 + 2));
  const quoted = /^"((?:[^"]|"")*)"?([^]*)$/.exec(raw);
  return quoted ? quoted[1].replaceAll("\"\"", "\"") + quoted[2] : raw;
}
/** 행을 표 프로그램에 붙여 넣을 수 있게 탭으로 이어. */
export function rowText(doc: TableDoc, row: number): string {
  const values: string[] = [];
  for (let cell = doc.rowStart[row]; cell < doc.rowStart[row + 1]; cell++) { const value = cellText(doc, cell); values.push(/[\t\n\r"]/.test(value) ? `"${value.replaceAll("\"", "\"\"")}"` : value); }
  return values.join("\t");
}
/** 원문 위치가 들어 있는 행과 열이야. */
export function cellNear(doc: TableDoc, position: number): { row: number; column: number } {
  const last = (values: Int32Array, end: number, found: (value: number) => boolean) => {
    let low = 0, high = end;
    while (low < high) { const middle = (low + high + 1) >> 1; if (found(values[middle])) low = middle; else high = middle - 1; }
    return low;
  };
  const cell = last(doc.from, Math.max(0, doc.rowStart[doc.rows] - 1), value => value <= position), row = last(doc.rowStart, Math.max(0, doc.rows - 1), value => value <= cell);
  return { row, column: cell - doc.rowStart[row] };
}
/** 0부터 센 열 번호를 표 프로그램의 A, B, …, AA로 바꿔. */
export function columnName(column: number): string {
  let name = "";
  for (let rest = column + 1; rest > 0; rest = Math.floor((rest - 1) / 26)) name = String.fromCharCode(65 + (rest - 1) % 26) + name;
  return name;
}
