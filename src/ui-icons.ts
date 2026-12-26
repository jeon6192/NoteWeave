import type { DocumentFormat } from "./document-target-contract.ts";
// NoteWeave가 직접 작성한 선 아이콘이야. 외부 자산이나 실행 코드를 불러오지 않아. 16칸 격자에 맞춰 그려서 실제 크기에서 선이 흐려지지 않아.
const paths = {
  sidebar: '<rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2.5"/><path d="M6 2.75v10.5"/>',
  outline: '<path d="M2.5 4h7M5 8h8.5M5 12h6"/>',
  search: '<circle cx="7" cy="7" r="4.25"/><path d="m10.25 10.25 3.25 3.25"/>',
  plus: '<path d="M8 3.25v9.5M3.25 8h9.5"/>',
  folder: '<path d="M1.75 11.75v-7.5c0-.7.55-1.25 1.25-1.25h2.7c.4 0 .75.2 1 .5l.7.95h5.6c.7 0 1.25.55 1.25 1.25v6.05c0 .7-.55 1.25-1.25 1.25H3c-.7 0-1.25-.55-1.25-1.25Z"/>',
  chevron: '<path d="m6.25 4.5 3.5 3.5-3.5 3.5"/>',
  edit: '<path d="M2.5 4h11M2.5 8h5M2.5 12h3M8.5 13.25l.5-2.1 4-4 1.6 1.6-4 4z"/>',
  refresh: '<path d="M13 8a5 5 0 1 1-1.5-3.55M13 2.25V5h-2.75"/>',
  history: '<path d="M3 8a5 5 0 1 0 1.5-3.55M3 2.25V5h2.75M8 5.5V8l1.75 1.25"/>',
  up: '<path d="m4.5 9.75 3.5-3.5 3.5 3.5"/>',
  down: '<path d="m4.5 6.25 3.5 3.5 3.5-3.5"/>',
  warning: '<path d="M8 2.5 1.75 13.25h12.5zM8 6.5v3.25M8 11.5v.01"/>',
  info: '<circle cx="8" cy="8" r="5.75"/><path d="M8 7.5v3.25M8 5.25v.01"/>',
  settings: '<path d="M2 5h6.5M12 5h2M2 11h2M7.5 11H14"/><circle cx="10.25" cy="5" r="1.75"/><circle cx="5.75" cy="11" r="1.75"/>',
  more: '<g fill="currentColor" stroke="none"><circle cx="3.5" cy="8" r="1.15"/><circle cx="8" cy="8" r="1.15"/><circle cx="12.5" cy="8" r="1.15"/></g>',
  link: '<path d="m6.75 9.25 2.5-2.5M7.25 4.75l1-1a2.83 2.83 0 0 1 4 4l-1 1M8.75 11.25l-1 1a2.83 2.83 0 0 1-4-4l1-1"/>',
  close: '<path d="m4.5 4.5 7 7M11.5 4.5l-7 7"/>',
} as const;
// 문서 형식 표시: Markdown 제목 기호, SQL 원통, JSON 중괄호, 텍스트 줄. 색은 테마의 문법 색에서 와.
const kinds = {
  md: '<path d="M6.5 2.75 5 13.25M11 2.75 9.5 13.25M2.75 6h11M2.25 10h11"/>',
  sql: '<ellipse cx="8" cy="4" rx="5" ry="1.9"/><path d="M3 4v8c0 1.05 2.25 1.9 5 1.9s5-.85 5-1.9V4M3 8c0 1.05 2.25 1.9 5 1.9S13 9.05 13 8"/>',
  json: '<path d="M6.25 2.75H5.5c-1.1 0-1.75.7-1.75 1.75v1.75C3.75 7.3 3.1 8 2.25 8c.85 0 1.5.7 1.5 1.75v1.75c0 1.05.65 1.75 1.75 1.75h.75M9.75 2.75h.75c1.1 0 1.75.7 1.75 1.75v1.75c0 1.05.65 1.75 1.5 1.75-.85 0-1.5.7-1.5 1.75v1.75c0 1.05-.65 1.75-1.75 1.75h-.75"/>',
  txt: '<path d="M2.75 3.75h10.5M2.75 6.6h10.5M2.75 9.4h10.5M2.75 12.25h6"/>',
  table: '<rect x="2.25" y="3.25" width="11.5" height="9.5" rx="1"/><path d="M2.25 6.5h11.5M2.25 9.6h11.5M6.5 3.25v9.5"/>',
  config: '<path d="M2.75 4h2M7.25 4h6M2.75 8h2M7.25 8h6M2.75 12h2M7.25 12h6"/>',
};
const shapes: Record<DocumentFormat, keyof typeof kinds> = { md: "md", sql: "sql", json: "json", jsonl: "json", csv: "table", tsv: "table", yaml: "config", xml: "config", toml: "config", config: "config", log: "txt", txt: "txt" };
const svg = (body: string, attributes = 'class="nw-icon"') => `<svg ${attributes} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${body}</svg>`;

export function uiIcon(name: keyof typeof paths): string {
  return svg(paths[name]);
}
/** 문서 형식 아이콘. 색만으로 구분하지 않게 모양도 서로 달라. */
export function kindIcon(format: DocumentFormat): string {
  const shape = shapes[format];
  return svg(kinds[shape], `class="nw-icon nw-kind" data-kind="${shape}"`);
}
