// 표시 설정의 초안/host 저장을 분리해. 문서 Save·본문·경로는 이 dialog에 넣지 않아.
import { THEMES } from "./themes.ts";
import { invoke } from "@tauri-apps/api/core";
import { AID_IDS, DEFAULT_PREFERENCES, READER_COLORS, fontFamilyValid, readerFontCss } from "./display-preferences.ts";
import type { AidId, DisplayPreferences, EditorAids, PreferencesSnapshot } from "./display-preferences.ts";
import { checkedDisplayPreferences } from "./editor.ts";
import type { NoteEditor } from "./editor.ts";

export type DesktopPreferencesUi = {
  readonly isOpen: boolean; readonly busy: boolean;
  /** 저장된 메모 자동 저장 설정이야. 설정 창에서 고르는 중인 값은 넣지 않아. */
  readonly memoAutoSave: boolean;
  /** 설정 창 밖에서 메모 자동 저장을 켜. 실패하면 이유를 던져. */
  enableMemoAutoSave(): Promise<void>;
  /** 다른 창이 저장한 설정을 조용히 따라잡아. */
  sync(): Promise<void>;
  load(): Promise<void>;
  /** aids를 주면 편집 도우미 항목부터 보여 줘. */
  open(section?: "aids"): void; cancel(): boolean; dispose(): void;
};
type PreferencesReset = { loaded: PreferencesSnapshot; preservedPath: string | null };
type Options = { parent: HTMLElement; editor: NoteEditor; canOpen: () => boolean; report: (message: string) => void;
  applied: (preferences: DisplayPreferences) => void; changed: () => void; closed: () => void };

/** 편집 도우미의 이름과 설명이야. 이름만으로 알기 어려운 항목에는 설명을 붙여. */
const AID_GROUPS: readonly (readonly [string, readonly (readonly [AidId, string, string?])[]])[] = [
  ["모든 문서", [
    ["bracketColors", "괄호 짝마다 다른 색", "JSON · YAML · SQL"], ["bracketMatch", "커서 옆 괄호의 짝 표시"], ["indentGuides", "들여쓰기 안내선"], ["sameText", "선택한 글자와 같은 곳 표시"],
    ["folding", "접기", "줄 번호 옆 화살표 · ⌥⌘[ 접기 · ⌥⌘] 펼치기"], ["stickyLines", "지금 보는 곳의 제목을 위에 고정", "제목, 상위 키, CSV 첫 행"], ["hiddenChars", "보이지 않는 문자 표시", "폭 없는 공백, 줄바꿈 없는 공백 등"], ["trailingSpace", "줄 끝 공백 표시"],
    ["todoMarks", "TODO · FIXME 강조"], ["colorSwatches", "색상 코드 옆에 색 보기", "#28694d, rgb(…)"], ["closeBrackets", "괄호와 따옴표 자동으로 닫기", "데이터·코드 형식에서만"],
  ]],
  ["형식마다", [
    ["problems", "문법 오류 찾기", "JSON · JSON Lines · YAML · XML · TOML · CSV · TSV와 설정 파일의 중복 키 · F8 다음 오류"], ["problemText", "오류 이유를 줄 끝에 표시"], ["csvColumns", "CSV 열마다 다른 색", "커서가 있는 열 이름은 아래쪽에 표시"],
    ["logLevels", "로그의 시각과 단계 강조", "F8 다음 오류"], ["maskEnv", ".env 값 가리기", "화면에서만 가려요. 복사하거나 검색하면 원래 값이 나와요"],
  ]],
];

export function createDesktopPreferences(options: Options): DesktopPreferencesUi {
  const dialog = document.createElement("dialog");
  dialog.className = "desktop-preferences-dialog";
  dialog.setAttribute("aria-labelledby", "display-preferences-title");
  dialog.innerHTML = `<form><h2 id="display-preferences-title">표시 설정</h2>
    <fieldset data-pref-fields>
      <fieldset class="preference-themes"><legend>테마</legend><select name="appThemeId" aria-label="앱·코드 테마" hidden></select><div class="theme-gallery" role="radiogroup" aria-label="앱·코드 테마"></div></fieldset>
      <div class="preferences-grid">
      <fieldset><legend>편집기</legend>
        <label><span>서체</span><select name="editorFont" aria-label="편집기 서체"><option value="monospace">기본 고정폭</option><optgroup label="설치된 글꼴"></optgroup></select></label>
        <label><span>글자 크기</span><span class="preference-unit"><input name="editorFontSize" aria-label="편집 글자 크기" type="number" min="12" max="28" step="1" required>px</span></label>
        <label><span>들여쓰기</span><select name="indentSize" aria-label="들여쓰기 크기"><option value="4">공백 4칸</option><option value="2">공백 2칸</option></select></label>
        <label class="preference-check"><span>줄 번호</span><input name="lineNumbers" type="checkbox"></label>
        <label class="preference-check"><span>긴 줄 자동 줄바꿈</span><input name="lineWrapping" type="checkbox"></label>
        <label class="preference-check"><span>Markdown 목차 표시</span><input name="outlineVisible" type="checkbox"></label>
        <p class="preference-help">매우 긴 줄은 줄바꿈이 제한될 수 있어요. 편집기에서 Esc를 누른 뒤 Tab을 누르면 밖으로 이동해요.</p>
      </fieldset>
      <fieldset><legend>Markdown 읽기 화면</legend>
        <label><span>배경</span><select name="readerStyle" aria-label="읽기 배경"><option value="paper">밝은 종이</option><option value="night">어두운 화면</option><option value="sepia">세피아</option></select></label>
        <label><span>서체</span><select name="readerFont" aria-label="읽기 서체"><option value="system">시스템 기본</option><option value="serif">시스템 세리프</option><optgroup label="설치된 글꼴"></optgroup></select></label>
        <label><span>글자 크기</span><span class="preference-unit"><input name="readerFontSize" aria-label="읽기 글자 크기" type="number" min="12" max="28" step="1" required>px</span></label>
        <label><span>줄 간격</span><span class="preference-unit"><input name="readerLineHeight" aria-label="읽기 줄 간격" type="number" min="1.3" max="2.2" step="0.1" required>배</span></label>
        <label><span>최대 너비</span><span class="preference-unit"><input name="readerWidth" aria-label="읽기 최대 너비" type="number" min="480" max="1040" step="1" required>px</span></label>
        <div class="reader-preview" data-reader-preview aria-hidden="true"><strong>문서 미리보기</strong><p>오후 3시, 읽던 문장을 다시 펼쳤어요.<br><span lang="en">A few lines are worth keeping.</span></p></div>
      </fieldset>
    </div><fieldset class="preference-aids" tabindex="-1"><legend>편집 도우미</legend><div class="preference-aid-columns" data-aids></div></fieldset><fieldset class="preference-memo"><legend>메모</legend><label class="preference-check"><span>메모 폴더의 문서를 자동으로 저장</span><input name="memoAutoSave" type="checkbox"></label><p class="preference-help">입력을 잠깐 쉬면 저장해요. 다른 위치의 파일과 아직 저장하지 않은 새 문서는 지금처럼 직접 저장해 주세요.</p></fieldset><p class="preference-help" data-font-status role="status" hidden></p></fieldset>
    <p data-pref-error role="alert"></p>
    <div class="desktop-dialog-actions"><button type="button" data-pref-action="reset" hidden>설정 파일 새로 만들기</button><button type="button" data-pref-action="defaults">기본값으로</button><button type="button" data-pref-action="reload">저장본 다시 읽기</button><button type="button" data-pref-action="cancel">취소</button><button type="submit" data-pref-action="apply">저장</button></div>
  </form>`;
  const aidColumns = dialog.querySelector<HTMLElement>("[data-aids]")!, aidInputs = {} as Record<AidId, HTMLInputElement>;
  for (const [title, items] of AID_GROUPS) {
    const group = document.createElement("div"), heading = document.createElement("h3");
    heading.textContent = title; heading.id = `aid-group-${aidColumns.children.length}`; group.setAttribute("role", "group"); group.setAttribute("aria-labelledby", heading.id); group.append(heading);
    for (const [id, label, help] of items) {
      const row = document.createElement("label"), text = document.createElement("span"), field = aidInputs[id] = document.createElement("input");
      row.className = "preference-check"; text.textContent = label; field.type = "checkbox"; field.name = `aid-${id}`;
      if (help) { const note = document.createElement("small"); note.textContent = help; text.append(note); }
      row.append(text, field); group.append(row);
    }
    aidColumns.append(group);
  }
  // 오류 찾기를 끄면 이유도 보여 줄 것이 없어.
  const syncAids = () => { aidInputs.problemText.disabled = !aidInputs.problems.checked; };
  // 테마는 이름만으로 고르기 어려워서 실제 색으로 그린 견본을 눌러 골라. 값은 숨긴 select 하나가 계속 가져.
  const themeSelect = dialog.querySelector<HTMLSelectElement>('[name="appThemeId"]')!, gallery = dialog.querySelector<HTMLElement>(".theme-gallery")!;
  const swatches: HTMLButtonElement[] = [];
  for (const [mode, label] of [["light", "밝은 테마"], ["dark", "어두운 테마"]] as const) {
    const group = document.createElement("optgroup"), row = document.createElement("div"); group.label = label;
    row.className = "theme-row"; row.setAttribute("role", "group"); row.setAttribute("aria-label", label);
    for (const theme of THEMES) if (theme.mode === mode) {
      const option = document.createElement("option"); option.value = theme.id; option.textContent = theme.label; group.append(option);
      const swatch = document.createElement("button"), sample = document.createElement("span"), name = document.createElement("span");
      swatch.type = "button"; swatch.className = "theme-swatch"; swatch.dataset.themeId = theme.id; swatch.setAttribute("role", "radio");
      sample.className = "theme-sample"; sample.setAttribute("aria-hidden", "true"); sample.style.background = theme.semantic.background; sample.style.borderColor = theme.semantic.border;
      // 제목·예약어·문자열·숫자·주석 색을 실제 문서처럼 줄로 보여 줘.
      for (const line of [[[theme.markdown.heading1, 26]], [[theme.syntax.keyword, 14], [theme.semantic.editorForeground, 24]], [[theme.syntax.functionName, 18], [theme.syntax.string, 20]], [[theme.syntax.number, 10], [theme.syntax.comment, 28]]] as const) {
        const row = document.createElement("i");
        for (const [color, width] of line) { const bar = document.createElement("b"); bar.style.background = color; bar.style.width = `${width}%`; row.append(bar); }
        sample.append(row);
      }
      name.textContent = theme.label; swatch.append(sample, name);
      swatch.onclick = () => { themeSelect.value = theme.id; themeSelect.dispatchEvent(new Event("change", { bubbles: true })); };
      swatches.push(swatch); row.append(swatch);
    }
    themeSelect.append(group); gallery.append(row);
  }
  const syncTheme = () => { for (const swatch of swatches) { const on = swatch.dataset.themeId === themeSelect.value; swatch.setAttribute("aria-checked", String(on)); swatch.tabIndex = on ? 0 : -1; } };
  themeSelect.addEventListener("change", syncTheme);
  gallery.addEventListener("keydown", event => {
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0, at = swatches.indexOf(document.activeElement as HTMLButtonElement);
    if (!step || at < 0) return;
    event.preventDefault(); const next = swatches[(at + step + swatches.length) % swatches.length]; next.focus(); next.click();
  });
  const status = document.createElement("span"); status.dataset.prefStatus = ""; status.className = "desktop-preferences-status"; status.setAttribute("role", "status");
  options.parent.querySelector(".desktop-toolbar")!.append(status);
  options.parent.append(dialog);
  const form = dialog.querySelector<HTMLFormElement>("form")!;
  const error = dialog.querySelector<HTMLElement>("[data-pref-error]")!;
  const fields = dialog.querySelector<HTMLFieldSetElement>("[data-pref-fields]")!;
  const button = (name: string) => dialog.querySelector<HTMLButtonElement>(`[data-pref-action="${name}"]`)!;
  type FormKey = Exclude<keyof DisplayPreferences, "schemaVersion" | "aids">;
  const FORM_KEYS = (Object.keys(DEFAULT_PREFERENCES) as (keyof DisplayPreferences)[]).filter((key): key is FormKey => key !== "schemaVersion" && key !== "aids");
  const input = (name: FormKey) => form.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement;
  let preferences: DisplayPreferences = { ...DEFAULT_PREFERENCES }, revision: string | null = null;
  let busy = false, disposed = false, loadError = "", hasAppliedSnapshot = false;
  const message = (value: unknown) => typeof value === "string" ? value : value instanceof Error ? value.message : value && typeof value === "object" && "message" in value && typeof value.message === "string" ? value.message : "표시 설정 작업에 실패했어요";
  const fontControls = (["editorFont", "readerFont"] as const).map(name => {
    const select = input(name) as HTMLSelectElement;
    return { name, select, group: select.querySelector<HTMLOptGroupElement>("optgroup")! };
  });
  const fontStatus = dialog.querySelector<HTMLElement>("[data-font-status]")!;
  const readerPreview = dialog.querySelector<HTMLElement>("[data-reader-preview]")!;
  let fontsLoaded = false, fontsLoading = false;
  // 저장된 글꼴이 목록에 없으면(삭제·목록 실패) 선택값을 잃지 않게 따로 보여 줘.
  const ensureFontOption = ({ select, group }: typeof fontControls[number], family: string) => {
    if ([...select.options].some(option => option.value === family)) return;
    const option = document.createElement("option"); option.value = family; option.dataset.missingFont = "";
    option.textContent = fontsLoaded ? `${family} (설치되지 않음)` : family; group.prepend(option);
  };
  const showPreview = (value: DisplayPreferences) => {
    const [background, color] = READER_COLORS[value.readerStyle];
    readerPreview.style.backgroundColor = background; readerPreview.style.color = color;
    readerPreview.style.fontFamily = readerFontCss(value.readerFont);
    readerPreview.style.fontSize = `${value.readerFontSize}px`; readerPreview.style.lineHeight = String(value.readerLineHeight);
  };
  // 설치 글꼴은 처음 설정 창을 열 때 한 번만 읽어. 실패해도 기본 선택지는 그대로 쓸 수 있어.
  const loadFonts = async () => {
    if (fontsLoaded || fontsLoading || disposed) return;
    fontsLoading = true;
    try {
      const families = await invoke<{ family: string; label: string }[]>("display_font_families");
      if (disposed) return;
      fontsLoaded = true;
      fontStatus.hidden = true;
      for (const control of fontControls) {
        const { select, group } = control;
        const selected = select.value;
        for (const old of group.querySelectorAll("[data-missing-font]")) old.remove();
        const seen = new Set([...select.options].map(option => option.value));
        for (const { family, label } of Array.isArray(families) ? families : []) {
          if (typeof family !== "string" || !fontFamilyValid(family) || typeof label !== "string" || seen.has(family)) continue;
          seen.add(family);
          const option = document.createElement("option"); option.value = family;
          option.textContent = label === family ? family : `${label} (${family})`; group.append(option);
        }
        if (selected) { ensureFontOption(control, selected); select.value = selected; }
      }
    } catch (failure) {
      // 설정 읽기/저장 오류 표시를 덮지 않게 글꼴 안내 줄에 따로 보여 줘.
      if (!disposed) { fontStatus.textContent = `설치 글꼴 목록을 읽지 못했어요: ${message(failure)}`; fontStatus.hidden = false; }
    }
    finally { fontsLoading = false; }
  };
  const fill = (value: DisplayPreferences) => {
    for (const control of fontControls) ensureFontOption(control, value[control.name]);
    showPreview(value);
    for (const id of AID_IDS) aidInputs[id].checked = value.aids[id];
    syncAids();
    for (const key of FORM_KEYS) {
      const field = input(key);
      if (field instanceof HTMLInputElement && field.type === "checkbox") field.checked = value[key] as boolean;
      else field.value = String(value[key]);
    }
    syncTheme();
  };
  const controls = () => {
    fields.disabled = busy;
    for (const name of ["reload", "defaults", "cancel", "reset"]) button(name).disabled = busy;
    button("reset").hidden = !loadError;
    button("apply").disabled = busy || revision === null;
    dialog.setAttribute("aria-busy", String(busy));
    status.textContent = loadError ? `표시 설정 읽기 실패 · ${hasAppliedSnapshot ? "기존 표시 보존" : "기본 표시 사용"} · 설정 저장 차단` : "";
    options.changed();
  };
  const checkedSnapshot = (raw: PreferencesSnapshot): PreferencesSnapshot => {
    if (!raw || typeof raw.revision !== "string" || !raw.revision) throw new Error("표시 설정을 저장한 결과를 확인하지 못했어요");
    return { revision: raw.revision, preferences: checkedDisplayPreferences(raw.preferences) };
  };
  const apply = (snapshot: PreferencesSnapshot) => {
    options.editor.setPreferences(snapshot.preferences);
    preferences = snapshot.preferences; revision = snapshot.revision; loadError = ""; hasAppliedSnapshot = true;
    options.applied({ ...preferences });
  };
  const loadFailed = (failure: unknown) => {
    revision = null;
    if (!hasAppliedSnapshot) {
      preferences = { ...DEFAULT_PREFERENCES };
      options.editor.setPreferences(preferences); options.applied({ ...preferences });
    }
    // revision은 실패 때 null이 되므로 성공 적용 이력은 별도로 유지해.
    // 실패한 reload에서 입력 초안은 덮지 않아. 최초 초안은 생성 시 기본값으로 채워져 있어.
    loadError = hasAppliedSnapshot
      ? `표시 설정을 다시 읽지 못해 기존 표시와 입력 초안을 보존했어요. 다시 읽기 성공 전까지 설정 저장을 막았어요: ${message(failure)}`
      : `표시 설정을 읽지 못해 기본 표시로 편집을 계속해요. 설정 저장은 다시 읽기 성공 전까지 막았어요: ${message(failure)}`;
    error.textContent = loadError; options.report(loadError);
  };
  // 다른 창이 저장한 설정을 창을 열 때 따라잡아. 이미 고르기 시작했으면 고른 값을 덮지 않아.
  const refresh = async () => {
    const before = revision;
    if (before === null) return;
    try {
      const snapshot = checkedSnapshot(await invoke<PreferencesSnapshot>("preferences_load"));
      if (disposed || busy || !dialog.open || previewing || revision !== before || snapshot.revision === before) return;
      apply(snapshot); error.textContent = ""; fill(preferences); controls();
    } catch (failure) {
      if (disposed || busy || !dialog.open || revision !== before) return;
      loadFailed(failure); controls();
    }
  };
  const sync = async () => {
    if (busy || disposed || dialog.open || revision === null) return;
    const before = revision;
    try {
      const snapshot = checkedSnapshot(await invoke<PreferencesSnapshot>("preferences_load"));
      if (disposed || busy || dialog.open || revision !== before || snapshot.revision === before) return;
      apply(snapshot); fill(preferences);
    } catch { /* 지금 표시를 그대로 써. 설정 창을 열면 읽기 실패를 알려. */ }
  };
  const enableMemoAutoSave = async () => {
    if (busy || disposed || dialog.open) throw new Error("표시 설정을 바꾸는 중이에요. 끝난 뒤 다시 눌러 주세요");
    if (revision === null) throw new Error("표시 설정을 읽지 못해서 바꿀 수 없어요. 표시 설정을 열어 확인해 주세요");
    busy = true; controls();
    try {
      const latest = checkedSnapshot(await invoke<PreferencesSnapshot>("preferences_load"));
      const saved = latest.preferences.memoAutoSave ? latest : checkedSnapshot(await invoke<PreferencesSnapshot>("preferences_save", { expectedRevision: latest.revision, preferences: { ...latest.preferences, memoAutoSave: true } }));
      if (disposed) return;
      if (!saved.preferences.memoAutoSave) throw new Error("저장된 설정과 응답이 달라요. 표시 설정에서 확인해 주세요");
      apply(saved); fill(preferences);
    } catch (failure) { throw new Error(message(failure)); }
    finally { busy = false; if (!disposed) { controls(); options.closed(); } }
  };
  const load = async () => {
    if (busy || disposed) return;
    busy = true; controls();
    try {
      const snapshot = checkedSnapshot(await invoke<PreferencesSnapshot>("preferences_load"));
      if (disposed) return;
      apply(snapshot); error.textContent = ""; fill(preferences);
    } catch (failure) {
      if (disposed) return;
      loadFailed(failure);
    } finally { busy = false; if (!disposed) { controls(); if (!dialog.open) options.closed(); } }
  };
  const readDraft = (): DisplayPreferences => {
    const raw: Record<string, unknown> = { schemaVersion: 1, aids: Object.fromEntries(AID_IDS.map(id => [id, aidInputs[id].checked])) as EditorAids };
    for (const key of FORM_KEYS) {
      const field = input(key);
      raw[key] = key === "indentSize" ? Number(field.value)
        : field instanceof HTMLInputElement && field.type === "checkbox" ? field.checked
        : field instanceof HTMLInputElement && field.type === "number" ? field.valueAsNumber : field.value;
    }
    return checkedDisplayPreferences(raw);
  };
  // 입력 중에는 저장 없이 화면에만 바로 반영해 미리 보여 줘. 닫을 때 저장하지 않았으면 저장된 설정으로 되돌려.
  let previewing = false;
  const preview = () => {
    if (busy || disposed || !dialog.open) return;
    let draft: DisplayPreferences;
    try { draft = readDraft(); } catch { return; }
    syncAids(); showPreview(draft); options.editor.setPreferences(draft); options.applied({ ...draft }); previewing = true;
  };
  const revertPreview = () => {
    if (!previewing) return;
    previewing = false; options.editor.setPreferences(preferences); options.applied({ ...preferences });
  };
  const save = async () => {
    if (busy || disposed || revision === null) return;
    if (!form.reportValidity()) { error.textContent = "표시 설정의 입력 범위를 확인해 주세요"; return; }
    let draft: DisplayPreferences;
    try { draft = readDraft(); } catch (failure) { error.textContent = message(failure); return; }
    busy = true; controls(); error.textContent = "";
    let succeeded = false;
    try {
      const saved = checkedSnapshot(await invoke<PreferencesSnapshot>("preferences_save", { expectedRevision: revision, preferences: draft }));
      if (disposed) return;
      if (FORM_KEYS.some(key => saved.preferences[key] !== draft[key]) || AID_IDS.some(id => saved.preferences.aids[id] !== draft.aids[id])) throw new Error("저장된 설정과 응답이 달라요. 다시 읽기로 확인해 주세요");
      apply(saved); previewing = false; succeeded = true; options.report("표시 설정 저장됨");
    } catch (failure) { if (!disposed) { error.textContent = message(failure); options.report(`표시 설정 저장 실패: ${message(failure)}`); } }
    finally { busy = false; if (!disposed) controls(); }
    if (succeeded && !disposed) dialog.close("applied");
  };
  // 읽지 못한 설정 파일은 지우지 않고 다른 이름으로 남겨 둬. 초안과 화면 표시도 기본값으로 돌아가.
  const reset = async () => {
    if (busy || disposed || !loadError) return;
    busy = true; controls();
    try {
      const result = await invoke<PreferencesReset>("preferences_reset", {});
      const snapshot = checkedSnapshot(result?.loaded);
      if (disposed) return;
      apply(snapshot); previewing = false; error.textContent = ""; fill(preferences);
      options.report(result.preservedPath ? `기본 표시 설정으로 새로 시작했어요. 읽지 못한 파일은 지우지 않고 남겨 뒀어요: ${result.preservedPath}` : "기본 표시 설정으로 새로 시작했어요");
    } catch (failure) { if (!disposed) error.textContent = `설정 파일을 새로 만들지 못했어요: ${message(failure)}`; }
    finally { busy = false; if (!disposed) { controls(); if (!dialog.open) options.closed(); } }
  };
  const closed = () => { revertPreview(); fill(preferences); error.textContent = loadError; options.closed(); };
  form.addEventListener("input", preview); form.addEventListener("change", preview);
  const escape = (event: Event) => { if (busy) event.preventDefault(); };
  form.onsubmit = event => { event.preventDefault(); void save(); };
  button("defaults").onclick = () => { fill({ ...DEFAULT_PREFERENCES }); preview(); };
  button("reset").onclick = () => { void reset(); };
  button("reload").onclick = () => { void load(); };
  button("cancel").onclick = () => { if (!busy) dialog.close("cancel"); };
  dialog.addEventListener("close", closed); dialog.addEventListener("cancel", escape);
  fill(preferences); controls();
  return {
    get isOpen() { return dialog.open; }, get busy() { return busy; }, get memoAutoSave() { return preferences.memoAutoSave; }, enableMemoAutoSave, sync, load,
    open(section) { if (!disposed && !busy && !dialog.open && options.canOpen()) { fill(preferences); error.textContent = loadError; dialog.showModal();
      // 초점이 첫 견본으로 가면 화살표가 지금 테마가 아닌 곳에서 시작해.
      dialog.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')?.focus();
      if (section === "aids") { const aids = dialog.querySelector<HTMLElement>(".preference-aids")!; aids.scrollIntoView({ block: "start" }); aidInputs.bracketColors.focus({ preventScroll: true }); }
      options.changed(); void loadFonts(); void refresh(); } },
    cancel() { if (busy) return false; if (dialog.open) dialog.close("cancel"); return true; },
    dispose() { disposed = true; dialog.removeEventListener("close", closed); dialog.removeEventListener("cancel", escape); dialog.remove(); status.remove(); },
  };
}
