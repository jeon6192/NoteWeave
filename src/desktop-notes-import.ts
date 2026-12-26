import { invoke } from "@tauri-apps/api/core";
import { uiIcon } from "./ui-icons.ts";
import type { NotesImportIssue, NotesImportNext, NotesImportProgress, NotesImportResult, NotesImportScope } from "./notes-import-contract.ts";
// Apple 메모 가져오기의 시작·진행·결과 화면이야. 도는 동안에도 문서를 편집할 수 있게, 진행은 창이 아니라 아래 줄에 보여.
type Options = {
  parent: HTMLElement;
  convert: (html: string, resolve: (src: string) => string | null) => { markdown: string; lossy: boolean; notices: string[] };
  canOpen: () => boolean;
  /** 문서를 쓰는 중이면 결과 창으로 끼어들지 않아. */
  typing: () => boolean;
  autoSaveOn: () => boolean;
  enableAutoSave: () => Promise<void>;
  stored: () => void;
  finished: () => void;
  showList: () => void;
  changed: () => void;
};
type Outcome = { result: NotesImportResult | null; failure: string; permission: boolean; cancelled: boolean; simplified: Simplified };
/** 서식이 달라진 메모야. 같은 까닭이 수백 개일 수 있어서 까닭마다 제목을 묶어. */
type Simplified = { notes: number; reasons: Map<string, string[]> };
export type NotesImportUi = { readonly running: boolean; open(): void; close(): void; progress(event: NotesImportProgress): void; dispose(): void };

const SCOPES: Record<NotesImportScope, { label: string; help: string }> = {
  new: { label: "새 메모만", help: "전에 가져온 메모는 건너뛰어요." },
  changed: { label: "바뀐 메모도", help: "전에 가져온 뒤 메모 앱에서 바뀐 메모도 새 파일로 하나 더 만들어요. 있던 파일은 덮지 않아요." },
  all: { label: "전부 다시 가져오기", help: "전에 가져온 메모도 모두 새 파일로 하나씩 더 만들어요. 있던 파일은 덮지 않아요." },
};
const count = (value: number) => value.toLocaleString();
const kindOf = (error: unknown) => error && typeof error === "object" && "kind" in error ? error.kind : null;
const textOf = (error: unknown) => typeof error === "string" ? error : error && typeof error === "object" && "message" in error && typeof error.message === "string" ? error.message : "까닭을 알 수 없는 오류예요";

export function createDesktopNotesImport(options: Options): NotesImportUi {
  const element = <K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = ""): HTMLElementTagNameMap[K] => {
    const node = document.createElement(tag); if (text) node.textContent = text; if (className) node.className = className; return node;
  };
  const button = (text: string, run: () => void, primary = false) => { const node = element("button", text); node.type = "button"; if (primary) node.value = "apply"; node.onclick = run; return node; };
  const dialog = element("dialog", "", "desktop-import-dialog"); dialog.setAttribute("aria-labelledby", "notes-import-title"); options.parent.append(dialog);
  const strip = element("section", "", "desktop-import-progress"), stripText = element("span"), stripStatus = element("span", "", "desktop-import-status"), stripAction = button("취소", () => stripRun());
  const stripClose = element("button", "", "nw-icon-button"); stripClose.type = "button"; stripClose.innerHTML = uiIcon("close"); stripClose.title = "닫기"; stripClose.setAttribute("aria-label", "가져오기 알림 닫기");
  strip.setAttribute("aria-label", "Apple 메모 가져오기"); strip.hidden = true; stripStatus.setAttribute("role", "status"); strip.append(stripText, stripStatus, stripAction, stripClose);
  options.parent.querySelector("[data-exit-wait]")!.before(strip);
  let stripRun = () => {};
  let job: { importId: string; done: number; total: number; stored: number; cancel: Promise<NotesImportResult> | null } | null = null;
  let starting = false, disposed = false, outcome: Outcome | null = null;
  // 시작 응답보다 진행 이벤트가 먼저 올 수 있어.
  let early: NotesImportProgress | null = null;

  const heading = (text: string) => { const node = element("h2", text); node.id = "notes-import-title"; return node; };
  const actions = (...buttons: HTMLElement[]) => { const bar = element("div", "", "desktop-dialog-actions"); bar.append(...buttons); return bar; };
  const show = (children: HTMLElement[], focus: HTMLElement) => {
    dialog.replaceChildren(...children);
    if (!dialog.open) dialog.showModal();
    focus.focus({ preventScroll: true }); dialog.scrollTop = 0;
  };
  const showStart = (scope: NotesImportScope = "new", failure = "") => {
    const facts = element("ul");
    facts.append(element("li", "메모 앱의 메모는 읽기만 하고 바꾸지 않아요."), element("li", "잠긴 메모는 가져올 수 없어요. 가져오려면 메모 앱에서 먼저 잠금을 풀어 주세요."), element("li", "체크리스트는 일반 목록으로 옮겨요. 줄을 골라 ⇧⌘9를 누르면 체크리스트가 돼요."));
    const select = element("select"), label = element("label", "가져올 메모"), help = element("p", SCOPES[scope].help, "preference-help"), error = element("p", failure, "desktop-import-error");
    for (const [value, { label: text }] of Object.entries(SCOPES)) { const option = element("option", text); option.value = value; select.append(option); }
    select.value = scope; select.onchange = () => { help.textContent = SCOPES[select.value as NotesImportScope].help; }; label.append(select); error.setAttribute("role", "alert");
    const start = button("가져오기", () => { const chosen = select.value as NotesImportScope; if (chosen === "all") confirmAll(); else void begin(chosen); }, true);
    show([heading("Apple 메모 가져오기"), element("p", "메모마다 Markdown 파일을 하나씩 만들어 문서 > NoteWeave에 저장해요. 폴더와 첨부 파일, 날짜도 함께 옮겨요."), facts,
      element("p", "macOS가 메모 앱 접근을 물으면 ‘허용’을 눌러 주세요."), label, help, error, actions(button("취소", () => dialog.close()), start)], start);
  };
  const confirmAll = () => {
    const cancel = button("취소", () => dialog.close());
    show([heading("전부 다시 가져올까요?"), element("p", "파일이 남아 있는 메모도 하나씩 더 만들어서 같은 메모가 둘씩 생겨요. 있던 파일은 덮거나 지우지 않아요."), actions(cancel, button("전부 다시 가져오기", () => void begin("all"), true))], cancel);
  };
  const begin = async (scope: NotesImportScope) => {
    if (starting || job || disposed) return;
    starting = true; early = null; options.changed();
    for (const node of dialog.querySelectorAll<HTMLButtonElement | HTMLSelectElement>("button, select")) node.disabled = true;
    let importId: string;
    try {
      importId = (await invoke<{ importId: string }>("notes_import_begin", { scope })).importId;
      if (typeof importId !== "string" || !importId) throw new Error("가져오기 시작 응답이 올바르지 않아요");
    } catch (error) {
      starting = false; if (disposed) return;
      options.changed(); showStart(scope, `가져오기를 시작하지 못했어요: ${textOf(error)}`); return;
    }
    starting = false; outcome = null;
    // 창이 닫혔으면 host가 이 가져오기를 끝내.
    if (disposed) return;
    job = { importId, done: 0, total: 0, stored: 0, cancel: null };
    if (early) progress(early);
    dialog.close(); options.changed(); renderStrip(); stripStatus.textContent = "Apple 메모를 가져오기 시작했어요. 그동안 문서를 계속 쓸 수 있어요";
    await run(job);
  };
  const run = async (mine: NonNullable<typeof job>) => {
    const { importId } = mine, simplified: Simplified = { notes: 0, reasons: new Map() };
    let failure = "", permission = false, abandon = false, failedIndex: number | null = null;
    try {
      while (!mine.cancel && !disposed) {
        const { note, pending } = await invoke<NotesImportNext>("notes_import_next", { importId });
        if (!note) { if (pending) continue; break; }
        const places = new Map(note.images.map(image => [image.ref, `nw-attachment:${image.fileIndex}`]));
        let converted: ReturnType<Options["convert"]>;
        try { converted = options.convert(note.html, src => places.get(src) ?? null); }
        catch (error) { await invoke("notes_import_skip", { importId, index: note.index, reason: `본문을 Markdown으로 바꾸지 못했어요: ${textOf(error)}` }); continue; }
        try { await invoke("notes_import_store", { importId, index: note.index, markdown: converted.markdown }); }
        catch (error) {
          if (kindOf(error) === "cancelled") break;
          // 디스크가 가득 차면 남은 메모도 저장할 수 없어. 결과는 finish로 받아.
          if (kindOf(error) === "disk_full") { failure = textOf(error); break; }
          // 실패한 메모는 host가 적고 넘어가. 같은 메모가 다시 오면 메모 폴더를 못 쓰는 것이라 되풀이하지 않아.
          if (failedIndex === note.index) { failure = textOf(error); abandon = true; break; }
          failedIndex = note.index; continue;
        }
        mine.stored++;
        const notices = converted.notices.length || !converted.lossy ? converted.notices : ["서식 일부를 옮기지 못했어요"];
        if (notices.length) simplified.notes++;
        for (const notice of notices) { const titles = simplified.reasons.get(notice); if (titles) titles.push(note.title); else simplified.reasons.set(notice, [note.title]); }
        renderStrip(); options.stored();
      }
    } catch (error) { if (!mine.cancel) { failure = textOf(error); permission = kindOf(error) === "permission"; } }
    if (disposed) return;
    let result: NotesImportResult | null = null;
    // 마지막 정리를 시작한 뒤의 취소는 이미 다 가져온 뒤라 멈춘 것이 아니야.
    const cancelling = mine.cancel;
    try { result = await (cancelling ?? invoke<NotesImportResult>(abandon ? "notes_import_cancel" : "notes_import_finish", { importId })); }
    catch (error) { failure = [failure, `가져온 결과를 받지 못했어요: ${textOf(error)}. 이미 저장한 메모는 메모 폴더에 그대로 있어요`].filter(Boolean).join(". "); }
    if (disposed) return;
    outcome = { result, failure, permission, cancelled: !!cancelling, simplified };
    job = null; options.changed(); options.finished();
    renderStrip(); stripStatus.textContent = titleOf(outcome);
    if (!options.typing() && options.canOpen()) showResult();
  };
  const cancel = () => {
    if (!job || job.cancel) return;
    job.cancel = invoke<NotesImportResult>("notes_import_cancel", { importId: job.importId });
    // 거절은 run이 결과를 기다릴 때 다뤄.
    job.cancel.catch(() => {}); renderStrip();
  };
  const titleOf = ({ result, failure, cancelled }: Outcome) => {
    const imported = result?.imported ?? 0, done = `메모 ${count(imported)}개를 가져왔어요`;
    return failure ? imported ? `가져오기가 중간에 멈췄어요 · ${done}` : "Apple 메모를 가져오지 못했어요" : cancelled ? imported ? `가져오기를 멈췄어요 · ${done}` : "가져오기를 멈췄어요" : imported ? done : "새로 가져온 메모가 없어요";
  };
  const renderStrip = () => {
    strip.hidden = !job && !outcome; stripClose.hidden = !!job;
    if (job) {
      stripText.textContent = job.cancel ? "멈추는 중…" : !job.total ? "메모 앱을 읽는 중… macOS가 물으면 ‘허용’을 눌러 주세요"
        : job.done < job.total ? `Apple 메모 가져오는 중 · 메모 ${count(job.total)}개 중 ${count(job.done)}개` : `Apple 메모 저장하는 중 · ${count(job.stored)}개 저장함`;
      stripAction.textContent = "취소"; stripAction.disabled = !!job.cancel; stripRun = cancel;
    } else if (outcome) { stripText.textContent = titleOf(outcome); stripAction.textContent = "결과 보기"; stripAction.disabled = false; stripRun = () => { if (options.canOpen()) showResult(); }; }
  };
  const forget = () => { outcome = null; renderStrip(); };
  stripClose.onclick = forget;
  const issues = (title: string, rows: (string | NotesImportIssue)[], help = "", full = false) => {
    if (!rows.length) return [];
    const section = element("section"), list = element("ul", "", "desktop-import-list");
    if (full) list.dataset.full = ""; else list.tabIndex = 0; list.setAttribute("aria-label", title);
    for (const row of rows) { const item = element("li"); if (typeof row === "string") item.textContent = row; else item.append(element("strong", row.title), ` ${row.reason}`); list.append(item); }
    section.append(element("h3", title)); if (help) section.append(element("p", help)); section.append(list); return [section];
  };
  const showResult = () => {
    if (!outcome) return;
    const { result, failure, permission, simplified } = outcome, body: HTMLElement[] = [heading(titleOf(outcome))], say = (text: string) => body.push(element("p", text));
    if (failure) { const line = element("p", failure, "desktop-import-error"); body.push(line); }
    if (result) {
      if (result.imported) { say(`${result.folder.replace(/^\/Users\/[^/]+/, "~")}에 Markdown 파일로 저장했어요.`); say("체크리스트는 일반 목록으로 옮겼어요. 줄을 골라 ⇧⌘9를 누르면 체크리스트가 돼요."); }
      if (result.remaining) say(`아직 가져오지 않은 메모가 ${count(result.remaining)}개 남았어요.`);
      if (result.trashed) say(`메모 앱의 최근 삭제된 항목에 있는 ${count(result.trashed)}개는 가져오지 않았어요.`);
      body.push(...issues("확인할 것", result.notices.filter(notice => notice !== failure), "", true), ...issues(`잠긴 메모 ${count(result.locked.length)}개는 가져오지 못했어요`, result.locked, "메모 앱에서 잠금을 푼 뒤 다시 가져오면 돼요."),
        ...issues(`실패한 메모 ${count(result.failed.length)}개`, result.failed), ...issues(`일부가 빠진 메모 ${count(result.incomplete.length)}개`, result.incomplete),
        ...issues(`서식이 달라진 메모 ${count(simplified.notes)}개`, [...simplified.reasons].map(([reason, titles]) => ({ title: `${reason} (${count(titles.length)}개)`, reason: titles.slice(0, 5).join(", ") + (titles.length > 5 ? ` 외 ${count(titles.length - 5)}개` : "") }))));
      if (result.skipped) {
        const again = element("section"), bar = element("div", "", "desktop-import-again");
        if (result.changed) bar.append(button(`바뀐 메모도 가져오기 (${count(result.changed)}개)`, () => void begin("changed")));
        bar.append(button("전부 다시 가져오기…", confirmAll));
        again.append(element("h3", `전에 가져온 메모 ${count(result.skipped)}개는 건너뛰었어요`),
          element("p", `${result.changed ? `이 가운데 ${count(result.changed)}개는 그 뒤로 메모 앱에서 바뀌었어요. ` : ""}파일을 지웠어도 메모 앱에서 바뀌지 않은 메모는 ‘전부 다시 가져오기’로만 돌아와요. 다시 가져와도 있던 파일은 덮지 않고 새 파일을 만들어요.`), bar);
        body.push(again);
      }
      if (result.imported && !options.autoSaveOn()) {
        const section = element("section"), text = element("p", "메모 폴더의 문서를 입력을 쉬면 알아서 저장하게 할 수 있어요."), enable = button("자동 저장 켜기", () => {
          enable.disabled = true;
          options.enableAutoSave().then(() => { text.textContent = "자동 저장을 켰어요. 표시 설정에서 끌 수 있어요."; enable.remove(); close.focus(); }, error => { text.textContent = `자동 저장을 켜지 못했어요: ${textOf(error)}`; enable.disabled = false; });
        });
        text.setAttribute("role", "status"); section.append(element("h3", "저장 방식"), text, enable); body.push(section);
      }
    }
    const close = button("닫기", () => dialog.close());
    const main = permission || !result?.imported && !!failure ? button("다시 가져오기", () => showStart(), true) : result?.imported ? button("메모 목록 보기", () => { dialog.close(); options.showList(); }, true) : null;
    body.push(actions(close, ...(main ? [main] : [])));
    show(body, main ?? close); outcome = null; renderStrip();
  };
  const progress = (event: NotesImportProgress) => {
    if (starting) { early = event; return; }
    if (!job || event?.importId !== job.importId || !Number.isSafeInteger(event.done) || !Number.isSafeInteger(event.total)) return;
    job.done = event.done; job.total = event.total; renderStrip();
  };
  dialog.addEventListener("cancel", event => { if (starting) event.preventDefault(); });
  return {
    get running() { return starting || !!job; },
    open() { if (!disposed && !starting && !job && options.canOpen()) { if (outcome) showResult(); else showStart(); } },
    close() { if (dialog.open && !starting) dialog.close(); },
    progress,
    dispose() { disposed = true; if (dialog.open) dialog.close(); dialog.remove(); strip.remove(); },
  };
}
