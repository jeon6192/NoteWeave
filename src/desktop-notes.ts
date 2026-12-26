import type {DraftRecord} from './drafts-contract.ts';
import {uiIcon} from './ui-icons.ts';

type Options = {
  parent: HTMLElement;
  onOpen: (draft: DraftRecord) => void;
  onInsertLink: (draft: DraftRecord) => void;
};
const PAGE_SIZE = 20;
const nameOf = (record: DraftRecord) => record.title.trim() ? record.title : '제목 없는 메모';

/** metadata 표시만 소유해. 본문·IPC·저장·busy 정책은 상위 화면(desktop.ts)의 책임이야. */
export function createDesktopNotes({parent,onOpen,onInsertLink}: Options): {
  setNotes(records: readonly DraftRecord[]): void;
  dispose(): void;
} {
  const host = document.createElement('section'); host.dataset.desktopNotes = '';
  host.style.minWidth = '0';
  const label = document.createElement('label'); label.append('메모 찾기 ');
  label.style.display = 'block'; label.style.minWidth = '0';
  const input = document.createElement('input'); input.type = 'search'; input.autocomplete = 'off'; input.spellcheck = false;
  Object.assign(input.style,{width:'100%',minWidth:'0',boxSizing:'border-box'});
  input.setAttribute('aria-label','메모 제목·ID 필터'); label.append(input);
  const help = document.createElement('p'); help.textContent = '기존 앱 문서를 열어 계속 편집할 수 있어요.';
  help.className = 'desktop-notes-help';
  const summary = document.createElement('p'); summary.dataset.notesSummary = ''; summary.setAttribute('role','status');
  const toolbar = document.createElement('div'); toolbar.dataset.notesToolbar = ''; toolbar.setAttribute('aria-label','메모 목록 페이지');
  toolbar.setAttribute('role','group'); Object.assign(toolbar.style,{display:'grid',gridTemplateColumns:'minmax(0, 1fr) minmax(0, 1fr)',gap:'4px',minWidth:'0'});
  const previous = document.createElement('button'), next = document.createElement('button');
  previous.type = next.type = 'button'; previous.textContent = '이전'; next.textContent = '다음';
  previous.dataset.notesPrev = ''; next.dataset.notesNext = '';
  const pageLabel = document.createElement('span'); pageLabel.dataset.notesPage = '';
  pageLabel.style.gridColumn = '1 / -1';
  previous.style.minWidth = next.style.minWidth = '0';
  toolbar.append(pageLabel,previous,next);
  const list = document.createElement('div'); list.dataset.notesList = '';
  host.append(label,help,summary,toolbar,list); parent.append(host);
  let records: readonly DraftRecord[] = [], page = 0, disposed = false;
  const visible = new Map<string,{record:DraftRecord;open:HTMLButtonElement;insert:HTMLButtonElement}>();

  const render = () => {
    if (disposed) return;
    const active = document.activeElement;
    let focused: {id:string;link:boolean} | null = null;
    for (const [id,row] of visible) if (active === row.open || active === row.insert) focused = {id,link:active === row.insert};
    const needle = input.value.toLowerCase();
    host.dataset.notesFiltered = String(needle.length > 0);
    // 정규식·공백 정리·본문 조회 없이 표시 제목과 opaque ID만 literal 비교해.
    const matches = records.filter(record => nameOf(record).toLowerCase().includes(needle) || record.draftId.toLowerCase().includes(needle));
    const ordered = [...matches.filter(record => record.category === 'scratch'), ...matches.filter(record => record.category === 'archive')];
    const pageCount = Math.max(1,Math.ceil(ordered.length/PAGE_SIZE)); page = Math.min(page,pageCount-1);
    host.dataset.notesCount = String(records.length); host.dataset.notesPages = String(pageCount);
    const start = page*PAGE_SIZE, batch = ordered.slice(start,start+PAGE_SIZE);
    summary.textContent = `결과 ${ordered.length}개 / 전체 ${records.length}개 · 현재 ${batch.length ? `${start+1}–${start+batch.length}` : '0'}개`;
    pageLabel.textContent = `${page+1} / ${pageCount}페이지`;
    previous.disabled = page === 0; next.disabled = page+1 === pageCount;
    visible.clear(); list.replaceChildren();
    if (!batch.length) { const empty = document.createElement('p'); empty.textContent = records.length ? '일치하는 메모가 없어요.' : '기존 앱 문서가 없어요. 새 문서로 시작해 주세요.'; list.append(empty); }
    let category: string | null = null;
    for (const record of batch) {
      if (category !== record.category) { category = record.category; const heading = document.createElement('h3'); heading.textContent = category === 'scratch' ? '임시' : '보관'; list.append(heading); }
      const row = document.createElement('div'); row.dataset.noteRow = record.draftId;
      const open = document.createElement('button'), insert = document.createElement('button'); open.type = insert.type = 'button';
      open.textContent = nameOf(record); open.title = `${nameOf(record)} · ${record.draftId}`; open.dataset.draftId = record.draftId;
      insert.innerHTML = uiIcon('link'); insert.title = '현재 Markdown 문서에 링크 넣기'; insert.dataset.insertNoteLink = record.draftId;
      insert.setAttribute('aria-label',`${nameOf(record)} · 현재 Markdown 문서에 링크 넣기`);
      row.append(open,insert); list.append(row); visible.set(record.draftId,{record,open,insert});
    }
    // 입력/toolbar는 재생성하지 않아. 목록 초점은 같은 ID·행동이 남을 때만 복원해.
    if (focused) { const row = visible.get(focused.id); (row ? focused.link ? row.insert : row.open : input).focus(); }
    else if ((active === previous && previous.disabled) || (active === next && next.disabled)) input.focus();
  };
  const onInput = () => { page = 0; render(); };
  const onClick = (event: MouseEvent) => {
    if (disposed || !(event.target instanceof Element)) return;
    const button = event.target.closest('button'); if (!button || !host.contains(button)) return;
    if (button === previous || button === next) { if (button.disabled) return; page += button === previous ? -1 : 1; render(); return; }
    const id = button.dataset.draftId ?? button.dataset.insertNoteLink;
    if (!id) return;
    const current = visible.get(id); if (!current) return;
    // 갱신 전의 detached/reinserted 버튼은 최신 metadata의 권한으로 재해석하지 않아.
    if (button === current.open) onOpen(current.record);
    else if (button === current.insert) onInsertLink(current.record);
  };
  input.addEventListener('input',onInput); host.addEventListener('click',onClick); render();
  return {
    setNotes(nextRecords) { if (disposed) return; records = [...nextRecords]; render(); },
    dispose() { if (disposed) return; disposed = true; input.removeEventListener('input',onInput); host.removeEventListener('click',onClick); records = []; visible.clear(); host.remove(); },
  };
}
