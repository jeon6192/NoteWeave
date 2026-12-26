import { kindIcon, uiIcon } from "./ui-icons.ts";
import type { DocumentFormat } from "./document-target-contract.ts";
// 검색칸 하나와 결과 목록으로 된 창이야. 이름으로 열기와 열린 탭에서 찾기가 함께 써.
export type PickerRow = { key: string; group: string; title: string; detail: string; kind?: DocumentFormat; icon?: Parameters<typeof uiIcon>[0]; hint?: string; mark?: { from: number; to: number } };
export type PickerResult = { rows: PickerRow[]; notice: string };
type Options = {
  parent: HTMLElement; name: string; title: string; placeholder: string; delay: number;
  search: (query: string, signal: AbortSignal) => PickerResult | Promise<PickerResult>;
  pick: (key: string, query: string) => void;
  closed: () => void;
};
export type DesktopPicker = { readonly isOpen: boolean; open(query?: string): void; refresh(): void; close(): void; dispose(): void };

export function createDesktopPicker(options: Options): DesktopPicker {
  const modal = document.createElement("dialog"), id = `desktop-picker-${options.name}`;
  modal.className = "desktop-picker"; modal.dataset.picker = options.name; modal.setAttribute("aria-label", options.title);
  const input = document.createElement("input"), status = document.createElement("p"), list = document.createElement("div");
  input.type = "search"; input.placeholder = options.placeholder; input.autocomplete = "off"; input.spellcheck = false; input.maxLength = 256;
  input.setAttribute("aria-label", options.title); input.setAttribute("role", "combobox"); input.setAttribute("aria-controls", id);
  input.setAttribute("aria-expanded", "true"); input.setAttribute("aria-autocomplete", "list");
  status.setAttribute("role", "status"); status.className = "desktop-picker-status";
  list.id = id; list.className = "desktop-picker-list"; list.setAttribute("role", "listbox"); list.setAttribute("aria-label", options.title);
  modal.append(input, list, status); options.parent.append(modal);
  let rows: { key: string; element: HTMLElement }[] = [], active = -1, disposed = false;
  let controller: AbortController | null = null, timer: ReturnType<typeof setTimeout> | undefined;
  // 결과가 어느 검색어의 것인지 기억해. 아직 찾는 중이면 Enter로 이전 결과를 열지 않아.
  let shownQuery: string | null = null;

  const select = (index: number) => {
    active = rows.length ? (index + rows.length) % rows.length : -1;
    rows.forEach(({ element }, at) => element.setAttribute("aria-selected", String(at === active)));
    const current = rows[active]?.element;
    if (current) { input.setAttribute("aria-activedescendant", current.id); current.scrollIntoView?.({ block: "nearest" }); }
    else input.removeAttribute("aria-activedescendant");
  };
  // 목록만 새로 읽은 것이면 고르던 줄을 지켜.
  const render = (result: PickerResult, keep?: string) => {
    list.replaceChildren(); rows = [];
    let group = "", host: HTMLElement = list;
    for (const row of result.rows) {
      if (row.group !== group || host === list) {
        group = row.group; host = document.createElement("div"); host.setAttribute("role", "group"); host.setAttribute("aria-label", group);
        const heading = document.createElement("span"); heading.className = "desktop-picker-group"; heading.textContent = group; heading.setAttribute("aria-hidden", "true");
        host.append(heading); list.append(host);
      }
      const element = document.createElement("div"), title = document.createElement("span"), detail = document.createElement("span");
      element.id = `${id}-${rows.length}`; element.className = "desktop-picker-row"; element.setAttribute("role", "option"); element.setAttribute("aria-selected", "false");
      title.className = "desktop-picker-title"; title.textContent = row.title; detail.className = "desktop-picker-detail";
      if (row.mark) {
        const mark = document.createElement("mark"); mark.textContent = row.detail.slice(row.mark.from, row.mark.to);
        detail.append(row.detail.slice(0, row.mark.from), mark, row.detail.slice(row.mark.to));
      } else detail.textContent = row.detail;
      if (row.hint) element.title = row.hint;
      const index = rows.length;
      element.addEventListener("mousemove", () => { if (active !== index) select(index); });
      // 누르는 동안 검색칸 초점을 지켜야 화살표 이동이 이어져.
      element.addEventListener("mousedown", event => event.preventDefault());
      element.addEventListener("click", () => choose(index));
      if (row.kind) element.innerHTML = kindIcon(row.kind); else if (row.icon) element.innerHTML = uiIcon(row.icon);
      element.append(title, detail); host.append(element); rows.push({ key: row.key, element });
    }
    status.textContent = result.notice; select(Math.max(0, rows.findIndex(row => row.key === keep)));
  };
  const stop = () => { clearTimeout(timer); controller?.abort(); controller = null; };
  const run = async (keep?: string) => {
    stop();
    const query = input.value, mine = new AbortController(); controller = mine; shownQuery = null;
    try {
      const result = await options.search(query, mine.signal);
      if (controller !== mine || disposed) return;
      render(result, keep); shownQuery = query;
    } catch (error) {
      if (controller !== mine || disposed) return;
      render({ rows: [], notice: error instanceof Error ? error.message : String(error) });
    }
  };
  const schedule = () => { stop(); shownQuery = null; if (options.delay) timer = setTimeout(() => { void run(); }, options.delay); else void run(); };
  const close = () => { if (modal.open) modal.close(); };
  const choose = (index: number) => {
    const row = rows[index], query = input.value;
    if (!row || shownQuery !== query) return;
    close(); options.pick(row.key, query);
  };
  input.oninput = schedule;
  modal.addEventListener("keydown", event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); select(active + (event.key === "ArrowDown" ? 1 : -1)); }
    else if (event.key === "Enter") { event.preventDefault(); choose(active); }
    // 검색칸은 Esc를 글자 지우기로 먼저 써서 창이 안 닫혀. 한 번에 닫아.
    else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
  });
  // 창 바깥을 누르면 닫아.
  modal.addEventListener("mousedown", event => { if (event.target === modal) { event.preventDefault(); close(); } });
  modal.addEventListener("close", () => { stop(); shownQuery = null; list.replaceChildren(); rows = []; active = -1; options.closed(); });
  return {
    get isOpen() { return modal.open; },
    open(query) {
      if (disposed || modal.open) return;
      if (query !== undefined) input.value = query;
      list.replaceChildren(); rows = []; status.textContent = "";
      modal.showModal(); input.focus(); input.select(); void run();
    },
    refresh() { if (modal.open) void run(rows[active]?.key); },
    close,
    dispose() { if (disposed) return; close(); disposed = true; stop(); modal.remove(); },
  };
}

// 파일 이름은 macOS에서 자모가 풀려 올 수 있어서 합친 모양으로 비교해.
const fold = (text: string) => text.normalize("NFC").toLocaleLowerCase("ko");
/** 띄어 쓴 낱말이 모두 들어 있으면 일치야. 이름이 검색어로 시작할수록 앞에 와. 맞지 않으면 null. */
export function nameScore(name: string, query: string): number | null {
  const target = fold(name), words = fold(query).trim().split(/\s+/).filter(Boolean);
  if (!words.length) return 0;
  let score = 0;
  for (const word of words) {
    const at = target.indexOf(word);
    if (at < 0) return null;
    score += at === 0 ? 0 : /[\s._\-()[\]]/.test(target[at - 1]) ? 1 : 2;
  }
  return score;
}
