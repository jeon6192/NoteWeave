import {memoFileName, memoFolder} from './memo-folder-contract.ts';
import type {MemoEntry, MemoHit, MemoListing} from './memo-folder-contract.ts';
import {documentFormatOf, documentKindOf, FORMAT_LABELS} from './document-target-contract.ts';
import {findInLine, foldMemoText} from './memo-search.ts';
import {kindIcon, uiIcon} from './ui-icons.ts';

type Options = {
  parent: HTMLElement;
  /** 메모 폴더 위치를 적은 줄이야. 메모를 여기에 놓으면 맨 위로 옮겨. */
  place: HTMLElement;
  onOpen: (entry: MemoEntry) => void;
  onRename: (entry: MemoEntry, stem: string) => Promise<boolean>;
  onTogglePin: (entry: MemoEntry) => void;
  onTrash: (entry: MemoEntry) => void;
  /** folder가 없으면 옮길 폴더를 고르는 창을 열어. 맨 위는 빈 글자야. */
  onMove: (entry: MemoEntry, folder?: string) => void;
  onImport: () => void;
  /** 제목과 본문을 함께 찾아. 다음 글자를 치면 signal로 취소해. */
  search: (query: string, signal: AbortSignal) => Promise<MemoSearchView>;
  onOpenHit: (hit: MemoHit, query: string) => void;
};
export type MemoSearchView = { hits: MemoHit[]; notice: string };
type MemoLoading = 'reading' | 'waiting' | null;

/** 메모 폴더 파일 이름에서 보여 줄 제목. Markdown은 확장자를 숨기고 SQL/TXT/JSON은 형식 표시를 따로 둬. 나머지는 확장자까지 보여 줘. */
export const memoTitle = (entry: Pick<MemoEntry, 'name' | 'kind'>) =>
  entry.kind === 'md' ? memoFileName(entry.name).replace(/\.(md|markdown)$/i, '') : memoFileName(entry.name).replace(/\.(?:sql|txt|json)$/i, '');
/** `업무/2026`을 `업무 › 2026`으로 보여 줘. */
export const folderLabel = (folder: string) => folder.replaceAll('/', ' › ');

// 메모가 수천 개여도 목록이 멈추지 않게 묶음마다 이만큼씩 그려.
const ROWS_STEP = 200;
const SEARCH_DELAY_MS = 200;
// 좁은 목록에서도 일치한 글자가 첫 줄에 보이게 앞 문맥을 줄여.
const EXCERPT_LEAD = 12;
// 펼친 폴더 이름만 이 컴퓨터에 기억해. 저장소를 못 쓰면 접힌 채로 시작해.
const OPEN_FOLDERS_KEY = 'noteweave.memo-folders-open';
const readOpenFolders = (): Set<string> | null => {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(OPEN_FOLDERS_KEY) ?? '[]');
    return new Set(Array.isArray(saved) ? saved.filter((name): name is string => typeof name === 'string') : []);
  } catch { return null; }
};

/** 목록용 짧은 상대 시각. 기준 시각을 받아 시험에서 고정할 수 있어. */
export function relativeTime(ms: number, now = Date.now()): string {
  if (!ms) return '';
  const diff = Math.max(0, now - ms), minute = 60_000, hour = 60 * minute;
  if (diff < minute) return '방금';
  if (diff < hour) return `${Math.floor(diff / minute)}분 전`;
  const then = new Date(ms), today = new Date(now);
  const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (sameDay(then, today)) return `${Math.floor(diff / hour)}시간 전`;
  const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
  if (sameDay(then, yesterday)) return '어제';
  if (then.getFullYear() === today.getFullYear()) return `${then.getMonth() + 1}월 ${then.getDate()}일`;
  return `${then.getFullYear()}. ${then.getMonth() + 1}. ${then.getDate()}.`;
}

/** 메모 폴더 목록 표시만 소유해. 열기·이름 변경·고정·옮기기·휴지통의 IPC와 busy 정책은 상위 화면(desktop.ts) 책임이야. */
export function createDesktopMemos({parent, place, onOpen, onRename, onTogglePin, onTrash, onMove, onImport, search, onOpenHit}: Options): {
  setListing(listing: MemoListing): void;
  setLoading(loading: MemoLoading): void;
  setActive(name: string | null): void;
  /** 가려져 있던 목록을 다시 보여 준 뒤에 불러. */
  shown(): void;
  setDisabled(disabled: boolean): void;
  setImporting(importing: boolean): void;
  /** 폴더와 그 상위를 펼쳐. */
  openFolder(folder: string): void;
  /** 검색을 비우고 목록 첫 줄로 초점을 옮겨. */
  showAll(): void;
  dispose(): void;
} {
  const element = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] => {
    const node = document.createElement(tag); if (className) node.className = className; if (text) node.textContent = text; return node;
  };
  const spoken = (text: string) => element('span', 'nw-spoken', text);
  const host = element('section', 'memo-list');
  const filter = element('input', 'memo-filter');
  filter.type = 'search'; filter.autocomplete = 'off'; filter.spellcheck = false; filter.maxLength = 256;
  filter.placeholder = '메모 검색'; filter.title = '제목과 본문에서 찾기'; filter.setAttribute('aria-label', '모든 메모의 제목과 본문에서 찾기');
  const empty = element('p', 'memo-empty'); empty.setAttribute('role', 'status');
  const importButton = element('button', 'memo-import', 'Apple 메모 가져오기…'); importButton.type = 'button'; importButton.onclick = () => onImport();
  const lists = element('div');
  const searchStatus = element('p', 'memo-search-status'); searchStatus.setAttribute('role', 'status');
  place.dataset.dropFolder = '';
  host.append(filter, empty, importButton, lists, searchStatus); parent.append(host);
  let listing: MemoListing | null = null, loading: MemoLoading = 'reading';
  let summary = '';
  // 고정한 메모는 고정 목록과 폴더에 함께 보여서, 메뉴와 이름 칸은 줄마다 다른 열쇠로 구분해.
  let active: string | null = null, renaming: string | null = null, menuFor: string | null = null;
  let disabled = false, importing = false, disposed = false;
  let openFolders = readOpenFolders() ?? new Set<string>(), foldersStored = true;
  const limits = new Map<string, number>();
  let results: (MemoSearchView & { query: string }) | null = null, searching = false, searchError = '';
  let searchController: AbortController | null = null, searchTimer: ReturnType<typeof setTimeout> | undefined;

  const closeMenu = () => { if (menuFor !== null) { menuFor = null; render(); } };
  const setFolderOpen = (folder: string, open: boolean) => {
    // 다른 창이 그 사이 바꾼 것을 덮지 않게 다시 읽고 하나만 바꿔.
    if (foldersStored) openFolders = readOpenFolders() ?? openFolders;
    if (open) openFolders.add(folder); else openFolders.delete(folder);
    try { localStorage.setItem(OPEN_FOLDERS_KEY, JSON.stringify([...openFolders])); foldersStored = true; }
    catch { foldersStored = false; /* 기억하지 못해도 이 창에서는 그대로 써. */ }
  };
  const excerptOf = (hit: MemoHit) => {
    const from = Math.max(0, hit.matchFrom - EXCERPT_LEAD), line = element('span', 'memo-excerpt'), mark = element('mark', '', hit.excerpt.slice(hit.matchFrom, hit.matchTo));
    const lead = hit.excerpt.slice(from, hit.matchFrom);
    line.append(from > 0 || hit.column > hit.matchFrom ? `…${lead}` : lead.trimStart(), mark, hit.excerpt.slice(hit.matchTo));
    return line;
  };
  const row = (entry: MemoEntry, section: string, hit: MemoHit | null = null, known = true): HTMLLIElement => {
    const key = `${section}:${entry.name}`, inSearch = section === 'found';
    const item = element('li', 'memo-row'); item.dataset.memoName = entry.name;
    if (entry.name === active) item.setAttribute('aria-current', 'true');
    if (renaming === key) {
      const form = element('form', 'memo-rename');
      // 확장자는 host가 그대로 붙여.
      const stem = memoFileName(entry.name).replace(/\.[^.]+$/, '');
      const input = element('input'); input.value = stem; input.setAttribute('aria-label', `${memoTitle(entry)} 새 이름`);
      input.maxLength = 120; form.append(input);
      let settled = false;
      const finish = async (commit: boolean) => {
        if (settled) return; settled = true;
        const next = input.value.trim();
        if (commit && next && next !== stem) {
          input.disabled = true;
          // 실패 사유는 상위가 안내해. 입력 상태를 끝내 목록 갱신이 멈추지 않게 해.
          await onRename(entry, next);
        }
        renaming = null; render();
      };
      form.onsubmit = event => { event.preventDefault(); void finish(true); };
      input.onkeydown = event => { if (event.key === 'Escape') { event.preventDefault(); void finish(false); } };
      // 다른 앱으로 전환할 때의 blur로 미완성 이름을 확정하지 않아.
      input.onblur = () => { if (document.hasFocus()) void finish(true); };
      item.append(form);
      queueMicrotask(() => { input.focus(); input.select(); });
      return item;
    }
    const open = element('button', 'memo-open'); open.type = 'button'; open.dataset.focusKey = `open:${key}`;
    open.disabled = disabled; open.title = entry.name;
    const title = element('span', 'memo-title', memoTitle(entry));
    const time = entry.modifiedAtMs ? relativeTime(entry.modifiedAtMs) : '';
    const meta = element('span', 'memo-meta', hit && hit.count > 1 ? `${hit.count.toLocaleString()}곳` : time);
    const folder = inSearch ? memoFolder(entry.name) : '';
    // 보이는 글자가 그대로 이름이 되게 aria-label을 쓰지 않고, 아이콘으로만 보이는 형식과 줄 번호는 숨긴 글자로 더해.
    open.innerHTML = kindIcon(documentFormatOf(entry.name)); open.append(title, ' ', meta, ' ', spoken(FORMAT_LABELS[documentFormatOf(entry.name)]));
    if (folder) open.append(' ', element('span', 'memo-place', folderLabel(folder)));
    if (hit?.line) open.append(' ', spoken(`${hit.line.toLocaleString()}줄`), ' ', excerptOf(hit));
    const query = results?.query ?? '';
    open.onclick = () => { if (suppressClick) { suppressClick = false; return; } if (hit?.line) onOpenHit(hit, query); else onOpen(entry); };
    item.append(open);
    if (!known) return item;
    open.addEventListener('pointerdown', event => startDrag(event, entry, item));
    open.addEventListener('keydown', () => { suppressClick = false; });
    item.addEventListener('contextmenu', event => {
      if ((event.target as Element).closest('.memo-menu')) return;
      event.preventDefault(); if (!disabled && renaming === null) { endDrag(); menuFor = key; render(); }
    });
    const more = element('button', 'nw-icon-button memo-more'); more.type = 'button'; more.dataset.focusKey = `more:${key}`;
    more.innerHTML = uiIcon('more'); more.disabled = disabled;
    more.setAttribute('aria-label', `${memoTitle(entry)} 작업`); more.setAttribute('aria-haspopup', 'menu');
    more.setAttribute('aria-expanded', String(menuFor === key));
    more.onclick = event => { event.stopPropagation(); if (renaming !== null) return; menuFor = menuFor === key ? null : key; render(); };
    item.append(more);
    if (menuFor === key) {
      const menu = element('div', 'memo-menu'); menu.setAttribute('role', 'menu');
      const action = (label: string, run: () => void, danger = false) => {
        const button = element('button', '', label); button.type = 'button'; button.setAttribute('role', 'menuitem');
        if (danger) button.dataset.danger = '';
        button.onclick = event => { event.stopPropagation(); menuFor = null; run(); render(); };
        menu.append(button);
      };
      action('이름 바꾸기', () => { renaming = key; });
      action(entry.pinned ? '고정 해제' : '고정', () => onTogglePin(entry));
      action('폴더로 옮기기…', () => onMove(entry));
      action('휴지통으로 이동', () => onTrash(entry), true);
      item.append(menu);
      queueMicrotask(() => menu.querySelector<HTMLButtonElement>('button')?.focus());
      menu.onkeydown = event => {
        if (event.key === 'Escape') { event.preventDefault(); menuFor = null; render(); focusKey(`more:${key}`); return; }
        const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
        if (!step) return;
        event.preventDefault(); event.stopPropagation();
        const items = [...menu.querySelectorAll<HTMLButtonElement>('button')], at = items.indexOf(document.activeElement as HTMLButtonElement);
        items[(at + step + items.length) % items.length].focus();
      };
    }
    return item;
  };
  // 묶음마다 처음 몇 줄만 그리고, 나머지는 눌러서 이어 봐.
  const rows = (entries: MemoEntry[], section: string, limitKey = section): HTMLLIElement[] => {
    const limit = limits.get(limitKey) ?? ROWS_STEP, shown = entries.slice(0, limit).map(entry => row(entry, section));
    if (entries.length > limit) {
      const item = element('li'), more = element('button', 'memo-show-more', `${(entries.length - limit).toLocaleString()}개 더 보기`);
      more.type = 'button'; more.onclick = () => { limits.set(limitKey, limit + ROWS_STEP); render(); focusKey(`open:${section}:${entries[limit].name}`); };
      item.append(more); shown.push(item);
    }
    return shown;
  };
  const list = (label: string, children: HTMLElement[]) => { const ul = element('ul'); ul.setAttribute('aria-label', label); ul.append(...children); return ul; };
  const renderFolders = (entries: MemoEntry[], folders: string[]): HTMLElement[] => {
    const inside = new Map<string, MemoEntry[]>(), under = new Map<string, string[]>();
    const add = (folder: string) => {
      if (!folder || inside.has(folder)) return;
      inside.set(folder, []); const parent = memoFolder(folder); add(parent);
      under.set(parent, [...(under.get(parent) ?? []), folder]);
    };
    for (const folder of folders) add(folder);
    for (const entry of entries) { const folder = memoFolder(entry.name); if (folder) { add(folder); inside.get(folder)!.push(entry); } }
    const total = (folder: string): number => inside.get(folder)!.length + (under.get(folder) ?? []).reduce((sum, child) => sum + total(child), 0);
    const branch = (parent: string): HTMLLIElement[] => (under.get(parent) ?? []).sort((a, b) => a.localeCompare(b, 'ko', { numeric: true })).map(folder => {
      const open = openFolders.has(folder), count = total(folder), item = element('li', 'memo-folder'), toggle = element('button', 'memo-folder-toggle');
      toggle.type = 'button'; toggle.dataset.memoFolder = folder; toggle.dataset.focusKey = `folder:${folder}`; toggle.dataset.dropFolder = folder; toggle.title = folderLabel(folder);
      toggle.setAttribute('aria-expanded', String(open));
      // 접힌 폴더 안의 메모를 보고 있으면 어디 있는지 알 수 있게 폴더 이름을 굵게 해.
      toggle.toggleAttribute('data-holds-active', !open && !!active?.startsWith(`${folder}/`));
      toggle.innerHTML = uiIcon('chevron') + uiIcon('folder');
      toggle.append(element('span', 'memo-title', memoFileName(folder)), spoken(' 폴더, 메모 '), element('span', 'memo-count', count.toLocaleString()), spoken('개'));
      toggle.onclick = () => { setFolderOpen(folder, !openFolders.has(folder)); render(); };
      item.append(toggle);
      if (open) {
        const children: HTMLElement[] = [...branch(folder), ...rows(inside.get(folder)!, 'folder', `folder:${folder}`)];
        if (!children.length) children.push(element('li', 'memo-folder-empty', '비어 있음'));
        const ul = list(`${memoFileName(folder)} 폴더`, children); ul.dataset.dropFolder = folder; item.append(ul);
      }
      return item;
    });
    return branch('');
  };
  const renderSearch = (needle: string): HTMLElement[] => {
    const folded = foldMemoText(needle), byName = new Map((listing?.entries ?? []).map(entry => [entry.name, entry]));
    // 앞 검색어의 결과는 자리가 달라서 새 결과가 올 때까지 쓰지 않아.
    const current = results?.query === needle, found = current ? results!.hits : [];
    const hits = new Map(found.map(hit => [hit.name, hit]));
    // 제목은 바로 보여 주고, 본문은 찾는 대로 이어 붙여.
    const titled = (listing?.entries ?? []).filter(entry => findInLine(memoTitle(entry), folded).length > 0);
    const seen = new Set(titled.map(entry => entry.name));
    const asEntry = (hit: MemoHit): MemoEntry => ({ name: hit.name, folder: memoFolder(hit.name), kind: documentKindOf(hit.name), modifiedAtMs: 0, bytes: 0, pinned: false });
    const bodies = found.filter(hit => !seen.has(hit.name));
    const out: HTMLElement[] = [];
    const group = (label: string, children: HTMLLIElement[], total: number, limitKey: string) => {
      if (!total) return;
      const limit = limits.get(limitKey) ?? ROWS_STEP;
      if (total > limit) {
        const item = element('li'), more = element('button', 'memo-show-more', `${(total - limit).toLocaleString()}개 더 보기`);
        more.type = 'button'; more.onclick = () => { limits.set(limitKey, limit + ROWS_STEP); render(); }; item.append(more); children.push(item);
      }
      out.push(element('h3', '', label), list(label, children));
    };
    group('제목', titled.slice(0, limits.get('title') ?? ROWS_STEP).map(entry => row(entry, 'found', hits.get(entry.name) ?? null)), titled.length, 'title');
    group('본문', bodies.slice(0, limits.get('body') ?? ROWS_STEP).map(hit => row(byName.get(hit.name) ?? asEntry(hit), 'found', hit, byName.has(hit.name))), bodies.length, 'body');
    const status = searchError ? `본문에서 찾지 못했어요: ${searchError}` : searching || !current ? out.length ? '본문에서 찾는 중…' : '찾는 중…'
      : [out.length ? '' : '일치하는 메모 없음', results!.notice, listing?.truncated ? '메모가 많아서 일부는 찾지 못했을 수 있어요' : ''].filter(Boolean).join('. ');
    if (searchStatus.textContent !== status) searchStatus.textContent = status;
    return out;
  };
  const renderStatus = () => {
    const text = loading === 'waiting' ? '메모 폴더를 읽는 중… macOS가 문서 폴더 접근 허용을 묻고 있을 수 있어요.'
      // 이미 받은 목록이 있으면 재읽기 중에도 기존 목록 안내를 유지해 저장 때마다 깜빡이지 않게 해.
      : loading === 'reading' && !listing ? '메모 폴더를 읽는 중…' : summary;
    if (empty.textContent !== text) empty.textContent = text;
    empty.hidden = !text;
    importButton.hidden = !listing || listing.entries.length > 0 || listing.folders.length > 0;
    importButton.disabled = disabled || importing;
  };
  const focusKey = (key: string) => [...host.querySelectorAll<HTMLElement>('[data-focus-key]')].find(node => node.dataset.focusKey === key)?.focus();
  const render = () => {
    if (disposed) return;
    const needle = filter.value.trim(), entries = listing?.entries ?? [], folders = listing?.folders ?? [];
    const grouped = folders.length > 0 || entries.some(entry => entry.name.includes('/'));
    const focused = host.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.focusKey : undefined;
    const sections: HTMLElement[] = [];
    if (needle) sections.push(...renderSearch(needle));
    else {
      // 폴더가 있으면 고정한 메모도 제자리에 함께 둬서, 목록 하나가 폴더의 내용 그대로야.
      const pinned = entries.filter(entry => entry.pinned), rest = entries.filter(entry => (grouped || !entry.pinned) && !entry.name.includes('/'));
      if (pinned.length) sections.push(element('h3', '', '고정됨'), list('고정된 메모', rows(pinned, 'pin')));
      if (grouped) {
        const tree = list('메모 폴더', [...renderFolders(entries, folders), ...rows(rest, 'all')]); tree.className = 'memo-tree'; tree.dataset.dropFolder = '';
        if (pinned.length) sections.push(element('h3', '', '모든 메모'));
        sections.push(tree);
      } else if (rest.length) {
        if (pinned.length) sections.push(element('h3', '', '최근 수정'));
        sections.push(list('메모', rows(rest, 'all')));
      }
    }
    lists.replaceChildren(...sections);
    searchStatus.hidden = !needle || !searchStatus.textContent;
    summary = !listing || needle ? ''
      : entries.length === 0 && !folders.length ? '아직 저장한 메모가 없어요. ⌘N으로 쓰고 ⌘S로 저장하면 여기에 나와요'
      : [listing.truncated ? '일부 메모만 표시됨' : '', listing.skippedFolders?.length ? `읽지 못한 폴더: ${listing.skippedFolders.map(folderLabel).join(', ')}` : ''].filter(Boolean).join('. ');
    renderStatus();
    filter.hidden = entries.length < 2 && !filter.value;
    // 다시 그려도 키보드로 보던 줄을 잃지 않게 해.
    if (focused && document.activeElement !== filter && !host.contains(document.activeElement)) focusKey(focused);
  };
  const stopSearch = () => { clearTimeout(searchTimer); searchController?.abort(); searchController = null; searching = false; };
  const runSearch = (needle: string) => {
    const controller = new AbortController(); searchController = controller; searching = true; searchError = '';
    search(needle, controller.signal).then(view => {
      if (searchController !== controller || disposed) return;
      results = { ...view, query: needle }; searching = false;
    }, error => {
      if (searchController !== controller || disposed) return;
      results = null; searching = false; searchError = error instanceof Error ? error.message : typeof error?.message === 'string' ? error.message : String(error);
    }).finally(() => { if (searchController === controller) { searchController = null; if (renaming === null && menuFor === null) render(); } });
  };
  const scheduleSearch = (delay = SEARCH_DELAY_MS) => {
    stopSearch(); searchError = '';
    const needle = filter.value.trim();
    if (!needle) { results = null; return; }
    searching = true; searchTimer = setTimeout(() => runSearch(needle), delay);
  };
  filter.oninput = () => { limits.delete('title'); limits.delete('body'); menuFor = null; scheduleSearch(); if (renaming === null) render(); };
  const clearSearch = () => { filter.value = ''; scheduleSearch(); render(); };
  // 위아래 화살표로 줄을 오가고, 좌우로 폴더를 여닫아.
  host.addEventListener('keydown', event => {
    const target = event.target as HTMLElement;
    if (event.isComposing || event.keyCode === 229 || event.altKey || event.metaKey || event.ctrlKey || target !== filter && target instanceof HTMLInputElement || target.closest('.memo-menu')) return;
    if (target === filter && event.key === 'Escape' && filter.value) { event.preventDefault(); event.stopPropagation(); clearSearch(); return; }
    // 찾는 중에 Enter가 엉뚱한 메모를 열지 않게, 첫 결과로 옮기기만 해.
    const step = event.key === 'ArrowDown' || target === filter && event.key === 'Enter' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (step) {
      const stops = [...lists.querySelectorAll<HTMLElement>('.memo-open, .memo-folder-toggle, .memo-show-more')];
      const at = stops.indexOf(target.closest<HTMLElement>('.memo-row')?.querySelector<HTMLElement>('.memo-open') ?? target);
      const next = target === filter ? step > 0 ? stops[0] : undefined : at + step < 0 ? filter : stops[at + step];
      if (next) { event.preventDefault(); next.focus(); }
      return;
    }
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' || target === filter) return;
    const folder = target.dataset.memoFolder, wantOpen = event.key === 'ArrowRight';
    if (folder !== undefined && openFolders.has(folder) !== wantOpen) { event.preventDefault(); setFolderOpen(folder, wantOpen); render(); return; }
    const outer = !wantOpen ? (target.closest('.memo-folder > ul') as HTMLElement | null)?.dataset.dropFolder : undefined;
    if (outer) { event.preventDefault(); focusKey(`folder:${outer}`); }
  });

  // 끌어서 폴더에 놓기. 파일 끌어 놓기를 받는 웹뷰와 겹치지 않게 탭 옮기기처럼 포인터로 처리해.
  let drag: { entry: MemoEntry; item: HTMLElement; id: number; x: number; y: number; moved: boolean; over: HTMLElement | null } | null = null, suppressClick = false;
  const dropAt = (event: PointerEvent, entry: MemoEntry) => {
    const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-drop-folder]');
    return target && (host.contains(target) || target === place) && target.dataset.dropFolder !== memoFolder(entry.name) ? target : null;
  };
  const endDrag = () => {
    if (!drag) return;
    drag.item.classList.remove('is-dragging'); drag.over?.classList.remove('is-drop'); host.classList.remove('is-moving'); drag = null;
    document.removeEventListener('pointermove', moveDrag); document.removeEventListener('pointerup', dropDrag); document.removeEventListener('pointercancel', endDrag);
    window.removeEventListener('blur', endDrag); window.removeEventListener('keydown', cancelDrag, true);
  };
  const moveDrag = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.id) return;
    if (!(event.buttons & 1) || !drag.item.isConnected) { endDrag(); return; }
    if (!drag.moved) {
      if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 5) return;
      drag.moved = true; drag.item.classList.add('is-dragging'); host.classList.add('is-moving');
    }
    event.preventDefault();
    const over = dropAt(event, drag.entry);
    if (over !== drag.over) { drag.over?.classList.remove('is-drop'); over?.classList.add('is-drop'); drag.over = over; }
  };
  const dropDrag = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.id) return;
    // 마지막으로 움직인 뒤 목록이 바뀌었을 수 있어서 놓은 자리를 다시 확인해.
    const { entry, moved, item } = drag, over = moved && item.isConnected ? dropAt(event, entry) : null; endDrag();
    // 끌기 뒤 따라오는 click 한 번은 열기로 받지 않아.
    if (moved) { suppressClick = true; setTimeout(() => { suppressClick = false; }, 0); }
    if (over && !disabled) onMove(entry, over.dataset.dropFolder!);
  };
  const cancelDrag = (event: KeyboardEvent) => { if (event.key === 'Escape' && drag?.moved) { event.preventDefault(); event.stopImmediatePropagation(); suppressClick = true; endDrag(); } };
  const startDrag = (event: PointerEvent, entry: MemoEntry, item: HTMLElement) => {
    suppressClick = false;
    if (event.button !== 0 || event.ctrlKey || disabled || drag || !memoFolder(entry.name) && !host.querySelector('.memo-folder-toggle')) return;
    drag = { entry, item, id: event.pointerId, x: event.clientX, y: event.clientY, moved: false, over: null };
    document.addEventListener('pointermove', moveDrag); document.addEventListener('pointerup', dropDrag); document.addEventListener('pointercancel', endDrag);
    window.addEventListener('blur', endDrag); window.addEventListener('keydown', cancelDrag, true);
  };

  const outside = (event: MouseEvent) => { if (menuFor !== null && !(event.target as Element).closest?.('.memo-menu, .memo-more')) closeMenu(); };
  document.addEventListener('mousedown', outside);
  // 다른 곳에서 바꾼 문서만 보이는 자리로 옮겨. 이미 보이는 줄이면 스크롤을 그대로 둬.
  let revealLater = false;
  const revealActive = () => {
    // 다른 목록을 보는 동안에는 자리를 알 수 없어서 돌아왔을 때 해.
    revealLater = !!host.closest('[hidden]');
    if (revealLater) return;
    const shown = active === null ? [] : [...lists.querySelectorAll<HTMLElement>('.memo-row')].filter(item => item.dataset.memoName === active);
    const pane = host.closest('.desktop-nav-pane')?.getBoundingClientRect();
    if (!shown.length || !pane || shown.some(item => { const box = item.getBoundingClientRect(); return box.top >= pane.top && box.bottom <= pane.bottom; })) return;
    shown[0].scrollIntoView({ block: 'nearest' });
  };
  const hasActiveRow = () => [...lists.querySelectorAll<HTMLElement>('.memo-row')].some(item => item.dataset.memoName === active);
  render();
  return {
    // 이름 입력 중에는 다시 그리지 않아. 입력값·초점을 잃지 않게 끝난 뒤 반영해.
    setListing(next) { listing = next; if (filter.value.trim()) scheduleSearch(); const had = hasActiveRow(); if (renaming === null) render(); if (!had) revealActive(); },
    setLoading(next) { loading = next; renderStatus(); },
    // 메모가 많을 때 탭을 옮길 때마다 목록 전체를 다시 그리지 않게 표시만 바꿔.
    setActive(name) {
      if (active === name) return;
      active = name;
      for (const item of lists.querySelectorAll<HTMLElement>('.memo-row')) { if (item.dataset.memoName === name) item.setAttribute('aria-current', 'true'); else item.removeAttribute('aria-current'); }
      for (const toggle of lists.querySelectorAll<HTMLElement>('.memo-folder-toggle')) toggle.toggleAttribute('data-holds-active', toggle.getAttribute('aria-expanded') !== 'true' && !!name?.startsWith(`${toggle.dataset.memoFolder}/`));
      revealActive();
    },
    shown() { if (revealLater) revealActive(); },
    setDisabled(next) {
      if (disabled === next) return;
      disabled = next; endDrag();
      if (next && menuFor !== null) { menuFor = null; if (renaming === null) render(); }
      for (const button of lists.querySelectorAll<HTMLButtonElement>('.memo-open, .memo-more')) button.disabled = next;
      renderStatus();
    },
    setImporting(next) { importing = next; renderStatus(); },
    openFolder(folder) { for (let name = folder; name; name = memoFolder(name)) setFolderOpen(name, true); if (renaming === null) render(); },
    showAll() { if (filter.value) clearSearch(); lists.querySelector<HTMLElement>('.memo-folder-toggle, .memo-open')?.focus(); },
    dispose() { disposed = true; stopSearch(); endDrag(); document.removeEventListener('mousedown', outside); host.remove(); },
  };
}
