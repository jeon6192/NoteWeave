// 실제 desktop/CM DOM을 실행해. Tauri IPC/창 이벤트와 jsdom dialog/geometry만 경계 대역이야.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DEFAULT_PREFERENCES } from "./display-preferences.ts";
import type { MemoListing } from "./memo-folder-contract.ts";
const helper = "jsdom";
const nativeUrl = "data:text/javascript," + encodeURIComponent("export const invoke=(...args)=>globalThis.__displayNative.invoke(...args);export const listen=(...args)=>globalThis.__displayNative.listen(...args);export const getCurrentWindow=()=>globalThis.__displayNative.window;");
registerHooks({ resolve(specifier, context, next) {
  if (["@tauri-apps/api/core", "@tauri-apps/api/event", "@tauri-apps/api/window"].includes(specifier)) return { url: nativeUrl, shortCircuit: true };
  if (specifier.endsWith(".css")) return { url: "data:text/javascript,export{}", shortCircuit: true };
  return next(specifier, context);
} });
let dom: any;
const legacyOpeners = new WeakMap<HTMLElement, () => Promise<void>>();
const openLegacyDocument = (parent: HTMLElement) => legacyOpeners.get(parent)!();
if (helper) {
  const { JSDOM } = await import(helper); dom = new JSDOM("", { pretendToBeVisual: true });
  for (const key of ["HTMLInputElement", "Window", "window", "document", "navigator", "MutationObserver", "HTMLElement", "Element", "Node", "DOMRect", "DOMParser", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
    const value = dom.window[key]; Object.defineProperty(globalThis, key, { configurable: true, value: typeof value === "function" && ["getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"].includes(key) ? value.bind(dom.window) : value });
  }
  dom.window.Range.prototype.getClientRects = () => []; dom.window.Range.prototype.getBoundingClientRect = () => new dom.window.DOMRect();
  dom.window.HTMLDialogElement.prototype.showModal = function () { assert.equal(document.querySelectorAll("dialog[open]").length, 0, "dialog를 겹치면 안 돼"); this.open = true; };
  dom.window.HTMLDialogElement.prototype.close = function (value: string) { this.returnValue = value; this.open = false; queueMicrotask(() => this.dispatchEvent(new dom.window.Event("close"))); };
}
after(() => dom?.window.close());
// 앱 종료는 host가 모든 창에 prepare-exit를 보내서 시작해.
let appExitRound = 0;
const prepareAppExit = (listeners: Map<string, Function>) => listeners.get("noteweave:prepare-exit")!({ payload: { roundId: `app-round-${++appExitRound}`, intent: "app" } });
const settle = () => new Promise(resolve => setTimeout(resolve, 15));
async function fixture(run: (context: any) => Promise<void>, failLoad = false, empty = false, failRecentsStart = false, windowOptions: any = {}) {
  const listenerGroups = new Map<string, Set<Function>>();
  const listeners = new Map<string, Function>(), calls: { name: string; args: any }[] = [];
  let pending = !empty, saveResolve: Function | undefined, saveReject: Function | undefined, failures = failLoad ? 1 : 0, reloadFailure: string | null = null, savedPreferences: any = null;
  const stoppedListeners: string[] = [];
  let windowRound = 0, bootstrapPrepareSent = false, readPrepareSent = false;
  const queuedOpens = [...(windowOptions.pendingQueue ?? [])];
  let ackError: string | null = null;
  let recoveryListError: string | null = null, recoveryAckError: string | null = null, recoveryCommitHeld = false, recoveryChunkHeld = false;
  let recoveryChunkResume: Function | undefined, recoveryCommitResolve: Function | undefined, recoveryCommitReject: Function | undefined;
  let recoveryListHeld = false, recoveryListResolve: Function | undefined;
  const recoverySources = new Map<string, any>([["doc-1", { sourceName: "case.md", sourcePath: "/synthetic/case.md" }]]);
  const recoveryGenerations = new Map<string, { record: any; text: string }>(); let recoveryReadGeneration = 0;
  const recoveryRecords = new Map<string, any>(), recoveryRequests = new Map<string, any>(), recoveryOrigins = new Map<string, any>();
  const storedRecovery = (request: any, overrides: any = {}) => {
    const origin = recoveryOrigins.get(request.documentId) ?? recoverySources.get(request.documentId);
    const record = { recoveryId: `r-${request.documentId}-${request.editSessionId}`, sourceName: origin?.sourceName ?? "case.md", sourcePath: origin?.sourcePath ?? "/synthetic/case.md", sourceRevision: request.sourceRevision, editSessionId: request.editSessionId, bufferVersion: request.bufferVersion, bytes: request.expectedUtf16Length, updatedAtMs: Date.now(), sourceKind: origin?.sourceKind ?? (recoveryOrigins.has(request.documentId) ? "recovery" : "external"), documentKind: origin?.documentKind ?? "md" };
    return { requestId: request.requestId, storedBufferVersion: request.bufferVersion, record, ...overrides };
  };
  let exportPick: any = null, exportResolve: Function | undefined, exportReject: Function | undefined, exportAckError: string | null = null;
  let exportCancelError: any = null;
  let exportChunkResolve: Function | undefined, blockExportChunk = false;
  let recentError: string | null = null, recentListError: string | null = failRecentsStart ? "io: 초기 최근 목록 실패" : null;
  let recentWriteResolve: Function | undefined, recentListResolve: Function | undefined, holdRecentWrite = false, holdRecentList = false;
  let recentClearResult: any = { preservedPath: null };
  const recentRecords = new Map<string, any>(), recentOpen = new Map<string, any>();
  const readPlans = new Map<string, any[]>(); let retryTicket: any = null;
  let documentResolve: Function | undefined, documentReject: Function | undefined;
  const draftRecords = new Map<string, any>(); let draftNumber = 0;
  const cancelledTargets = new Set<string>();
  const picked: any[] = [], pickedOpens = new Map<string, any>(), content = new Map<string, { text: string; bytes: number; revision: string }>();
  const native = { window: { onCloseRequested: async (handler: Function) => { listeners.set("close", handler); return () => listeners.delete("close"); } },
    listen: async (name: string, handler: Function) => {
      let group = listenerGroups.get(name); if (!group) { group = new Set(); listenerGroups.set(name, group); }
      group.add(handler); listeners.set(name, (event: any) => { for (const callback of [...(listenerGroups.get(name) ?? [])]) callback(event); });
      return () => { stoppedListeners.push(name); group!.delete(handler); if (!group!.size) { listenerGroups.delete(name); listeners.delete(name); } };
    },
    invoke: async (name: string, args: any) => {
      calls.push({ name, args });
      const answer = windowOptions.native?.(name, args); if (answer !== undefined) return answer;
      if (name === "desktop_new_document") {
        const id = `untitled-${++draftNumber}`, name = `제목 없는 문서.${args.kind}`;
        content.set(id, { text: "", bytes: 0, revision: `revision-${id}` });
        recoverySources.set(id, { sourceName: name, sourcePath: `/internal/${id}.${args.kind}`, sourceKind: "untitled", documentKind: args.kind });
        return { untitledId: id, ticket: { documentId: id, readId: `read-${id}`, name, path: `/internal/${id}.${args.kind}`, bytes: 0, bom: false } };
      }
      if (name === "desktop_target_pick") return windowOptions.targetCancel ? null : { requestId: `target-${calls.filter(c => c.name === name).length}`, targetName: "saved.md", targetPath: "/synthetic/saved.md" };
      if (name === "desktop_target_begin") { windowOptions.targetRequest = args.request; if (windowOptions.targetBeginError) throw new Error(windowOptions.targetBeginError); return { requestId: args.request.requestId, nextSequence: 0, ...(windowOptions.targetBeginCompleted ? { completed: windowOptions.targetBeginCompleted(args.request) } : {}) }; }
      if (name === "desktop_target_chunk") {
        if (windowOptions.targetChunkHoldSequence === args.sequence) return new Promise((_resolve, reject) => { windowOptions.targetChunkReject = reject; });
        if (windowOptions.targetChunkError) throw new Error(windowOptions.targetChunkError);
        return;
      }
      if (name === "desktop_target_ack") return;
      if (name === "desktop_target_cancel") {
        if (windowOptions.targetCancelError) throw new Error(windowOptions.targetCancelError);
        // A의 보존 취소는 void 성공이며 owner-bound 취소 기록은 status/반복 cancel에 남아.
        cancelledTargets.add(args.requestId);
        if (windowOptions.targetCancelResponseLostOnce) { windowOptions.targetCancelResponseLostOnce = false; throw new Error("합성 취소 완료 뒤 IPC 응답 유실"); }
        return;
      }
      if (name === "desktop_target_abandon") {
        if (windowOptions.abandonError) throw new Error(windowOptions.abandonError);
        return windowOptions.abandonResult ?? { requestId: args.requestId, targetPath: "/synthetic/saved.md", preserved: true };
      }
      if (name === "desktop_target_commit") return new Promise((resolve, reject) => { windowOptions.targetResolve = (saved: any) => {
        if (saved.binding) recoverySources.set(saved.binding.ticket.documentId, { sourceName: saved.targetName, sourcePath: saved.targetPath, sourceKind: "external", documentKind: saved.targetName.endsWith(".sql") ? "sql" : saved.targetName.endsWith(".txt") ? "txt" : "md" });
        resolve(saved);
      }; windowOptions.targetReject = reject; });
      if (name === "desktop_target_status") {
        if (windowOptions.targetStatusError) throw new Error(windowOptions.targetStatusError);
        if (cancelledTargets.has(args.requestId)) return null;
        return windowOptions.targetStatus ?? null;
      }
      if (name === "desktop_window_ready") return;
      if (name === "memo_list") return windowOptions.memoList?.() ?? { root: "/synthetic/memos", entries: [], folders: [], truncated: false };
      if (name === "desktop_new_window") return { windowLabel: "synthetic-window-2" };
      if (name === "desktop_request_exit") { const round = { roundId: `round-${++windowRound}`, intent: args.intent }; listeners.get("noteweave:prepare-exit")!({ payload: round }); return round; }
      if (name === "desktop_exit_ready") return;
      if (name === "desktop_exit_cancel") { listeners.get("noteweave:exit-cancelled")!({ payload: { roundId: args.roundId, reason: "한 창에서 취소" } }); return; }
      if (name === "recovery_list") { if (recoveryListError) throw recoveryListError; if (recoveryListHeld) return new Promise(resolve => { recoveryListResolve = resolve; }); return [...recoveryRecords.values()]; }
      if (name === "recovery_begin") { recoveryRequests.set(args.request.requestId, args.request); return { requestId: args.request.requestId, nextSequence: 0 }; }
      if (name === "recovery_chunk") { if (recoveryChunkHeld) return new Promise(resolve => { recoveryChunkResume = resolve; }); return; }
      if (name === "recovery_commit") {
        const request = recoveryRequests.get(args.requestId);
        if (recoveryCommitHeld) return new Promise((resolve, reject) => { recoveryCommitResolve = resolve; recoveryCommitReject = reject; });
        const stored = storedRecovery(request); recoveryRecords.set(stored.record.recoveryId, stored.record); return stored;
      }
      if (name === "recovery_ack") { if (recoveryAckError) throw recoveryAckError; return; }
      if (name === "recovery_cancel") return;
      if (name === "recovery_settle") {
        if (windowOptions.settleError) throw new Error(windowOptions.settleError);
        for (const [id, record] of recoveryRecords) if (record.editSessionId === args.editSessionId && record.bufferVersion <= args.savedBufferVersion) recoveryRecords.delete(id);
        return null;
      }
      if (name === "recovery_open" && recoveryGenerations.has(args.recoveryId)) {
        const { record, text } = recoveryGenerations.get(args.recoveryId)!, id = `recovery-generation-${++recoveryReadGeneration}`;
        const path = `/synthetic/cache/${record.recoveryId}-${record.editSessionId}-${record.bufferVersion}.cache`, bytes = new TextEncoder().encode(text).length;
        content.set(id, { text, bytes, revision: `recovery-gen-${id}` }); recoveryOrigins.set(id, record);
        return { record, ticket: { documentId: id, readId: `read-${id}`, name: `${record.recoveryId}.cache`, path, bytes, bom: false } };
      }
      if (name === "recovery_open") {
        const record = recoveryRecords.get(args.recoveryId), id = `recovery-${record.recoveryId}`; const c = content.get(id)!;
        return { record, ticket: { documentId: id, readId: `read-${id}`, name: `${record.recoveryId}.cache`, path: `/synthetic/cache/${record.recoveryId}`, bytes: c.bytes, bom: false } };
      }
      if (name === "recovery_discard") { const record = recoveryRecords.get(args.recoveryId); if (!record || record.bufferVersion !== args.expectedBufferVersion || record.editSessionId !== args.editSessionId) throw { kind: "stale", message: "복구 기록 버전이 바뀌었어" }; recoveryRecords.delete(args.recoveryId); return; }
      if (name === "desktop_export_pick") return exportPick;
      if (name === "desktop_export_begin") return { requestId: args.request.requestId, nextSequence: 0 };
      if (name === "desktop_export_chunk") { if (blockExportChunk) return new Promise(resolve => { exportChunkResolve = resolve; }); return; }
      if (name === "desktop_export_commit") return new Promise((resolve, reject) => { exportResolve = resolve; exportReject = reject; });
      if (name === "desktop_export_cancel") { if (exportCancelError) throw exportCancelError; return; }
      if (name === "desktop_export_ack") { if (exportAckError) throw exportAckError; return; }
      if (name === "recents_list") { if (recentListError) throw recentListError; if (holdRecentList) return new Promise(resolve => { recentListResolve = resolve; }); return [...recentRecords.values()]; }
      if (name === "recents_record") { if (recentError) throw recentError;
        if (holdRecentWrite) return new Promise(resolve => { recentWriteResolve = resolve; });
        const record = { recentId: `recent-${args.documentId}`, name: `${args.documentId}.md`, path: `/synthetic/${args.documentId}.md`, updatedAtMs: calls.length, revision: args.revision, position: args.position };
        recentRecords.set(record.recentId, record); return record;
      }
      if (name === "recents_open") return recentOpen.get(args.recentId);
      if (name === "recents_forget") { recentRecords.delete(args.recentId); return; }
      if (name === "recents_clear") { recentRecords.clear(); return recentClearResult; }
      if (name === "desktop_retry_read") return retryTicket;
      // 외부 변경 감시는 "바뀌지 않음"으로만 답해. 외부 변경·자동 다시 읽기 DOM 시험은 아직 없어.
      if (name === "desktop_disk_probe") return { stamp: "synthetic-stable", revision: null };
      if (name === "desktop_read_chunk" && readPlans.has(args.readId)) { const step = readPlans.get(args.readId)!.shift(); if (step?.error) throw step.error; return step; }
      if (name === "draft_list") return [...draftRecords.values()];
      if (name === "draft_open") { const draft = draftRecords.get(args.draftId), c = content.get(args.draftId)!;
        return { draft, ticket: { documentId: args.draftId, readId: `read-${args.draftId}`, name: `${args.draftId}.md`, path: draft.path, bytes: c.bytes, bom: false } };
      }
      if (name === "draft_update") { const old = draftRecords.get(args.draftId); assert.equal(args.expectedRevision, old.revision);
        const draft = { ...old, title: args.title, category: args.category, revision: old.revision + "-next" }; draftRecords.set(args.draftId, draft); return draft; }
      if (name === "desktop_pick_files") {
        const next = picked.shift(); if (!next) return null;
        const tickets = Array.isArray(next) ? next : [next];
        for (const ticket of tickets) pickedOpens.set(`pick-${ticket.documentId}`, ticket);
        return { pending: tickets.map(ticket => ({ requestId: `pick-${ticket.documentId}`, name: ticket.name, path: ticket.path })), rejected: [] };
      }
      if (name === "desktop_open_pending" && pickedOpens.has(args.requestId)) { const ticket = pickedOpens.get(args.requestId); pickedOpens.delete(args.requestId); return ticket; }
      if (name === "desktop_release" || name === "desktop_cancel_read" || name === "desktop_finish_exit") return;
      if (name === "preferences_load") { if (reloadFailure !== null) throw reloadFailure; if (failures > 0) { failures--; throw "format: 합성 설정 읽기 실패"; } return savedPreferences ?? { revision: "prefs-0", preferences: { ...DEFAULT_PREFERENCES } }; }
      if (name === "preferences_reset") { reloadFailure = null; savedPreferences = null; return { loaded: { revision: "prefs-reset", preferences: { ...DEFAULT_PREFERENCES } }, preservedPath: "/synthetic/preferences.broken.json" }; }
      if (name === "preferences_save") return new Promise((resolve, reject) => { saveResolve = resolve; saveReject = reject; });
      if (name === "display_font_families") return windowOptions.fontFamilies ?? [];
      if (name === "desktop_save_ack") { if (ackError) throw ackError; return; }
      if (name === "desktop_save_begin") return { requestId: args.request.requestId, nextSequence: 0 };
      if (name === "desktop_save_chunk" || name === "desktop_save_cancel") return;
      if (name === "desktop_save_commit") return new Promise((resolve, reject) => { documentResolve = resolve; documentReject = reject; });
      if (name === "desktop_take_open_errors") {
        if (windowOptions.bootstrapPrepare && !bootstrapPrepareSent) { bootstrapPrepareSent = true; listeners.get("noteweave:prepare-exit")!({ payload: { roundId: "bootstrap-round", intent: "app" } }); }
        return [];
      }
      if (name === "desktop_pending_open" && queuedOpens.length) return { requestId: queuedOpens[0], name: "queued.md", path: "/synthetic/queued.md" };
      if (name === "desktop_open_pending" && queuedOpens.length) { const request = queuedOpens.shift(); if (request === "bad-pending") throw new Error("실패한 수신 요청은 host가 소비했어"); pending = false; return { documentId: "doc-1", readId: "read-1", name: "case.md", path: "/synthetic/case.md", bytes: 7, bom: false }; }
      if (name === "desktop_pending_open") return pending ? { requestId: "pending-1", name: "case.md", path: "/synthetic/case.md" } : null;
      if (name === "desktop_open_pending") { pending = false; return { documentId: "doc-1", readId: "read-1", name: "case.md", path: "/synthetic/case.md", bytes: 7, bom: false }; }
      if (name === "desktop_read_chunk" && windowOptions.prepareDuringRead && !readPrepareSent) { readPrepareSent = true; listeners.get("noteweave:prepare-exit")!({ payload: { roundId: "read-prepare-round", intent: "app" } }); }
      if (name === "desktop_read_chunk" && args.documentId === "bad-read") throw new Error("합성 읽기 실패");
      if (name === "desktop_read_chunk" && content.has(args.documentId)) { const c = content.get(args.documentId)!; return { text: c.text, done: true, metadata: { documentId: args.documentId, revision: c.revision, bytes: c.bytes, bom: false } }; }
      if (name === "desktop_read_chunk") return { text: "# Title", done: true, metadata: { documentId: "doc-1", revision: "doc-revision", bytes: 7, bom: false } };
      throw new Error(`미예상 native 호출: ${name}`);
    } };
  (globalThis as any).__displayNative = native;
  const { startDesktop } = await import("./desktop.ts"), { EditorView } = await import("@codemirror/view");
  const parent = document.body.appendChild(document.createElement("div")); const dispose = await startDesktop(parent);
  const view = EditorView.findFromDOM(parent.querySelector(".cm-editor")!)!;
  // 옛 생성 버튼 대신 fixture에 보존된 앱 문서를 명시적으로 열어 기존 저장 안전성을 계속 검증해.
  legacyOpeners.set(parent, async () => {
    if (parent.querySelector<HTMLElement>(".desktop-navigation")!.hidden) click(parent, '[data-action="navigation"]');
    const id = `draft-${++draftNumber}`;
    const draft = { draftId: id, title: "", category: "scratch", path: `/synthetic/notes/${id}.md`, revision: `metadata-${id}`, updatedAtMs: 1 };
    draftRecords.set(id, draft); content.set(id, { text: "", bytes: 0, revision: `body-${id}` });
    recoverySources.set(id, { sourceName: `${id}.md`, sourcePath: draft.path, sourceKind: "appNote", documentKind: "md" });
    click(parent, '[data-action="refresh-drafts"]'); await settle();
    click(parent, `[data-draft-id="${id}"]`); await settle();
  });
  try { await run({ parent, view, calls, listeners, dispose, stoppedListeners,
    diskDraft: (id: string, title: string, text: string) => { draftRecords.set(id, { draftId: id, title, category: 'scratch', path: `/synthetic/notes/${id}.md`, revision: `metadata-${id}`, updatedAtMs: 1 }); content.set(id, { text, bytes: new TextEncoder().encode(text).length, revision: `body-${id}` }); },
    recoveryGeneration: (record: any, text: string) => { recoveryRecords.set(record.recoveryId, record); recoveryGenerations.set(record.recoveryId, { record, text }); },
    failRecoveryList: (value: string | null) => { recoveryListError = value; }, failRecoveryAck: (value: string) => { recoveryAckError = value; },
    holdRecoveryCommit: () => { recoveryCommitHeld = true; },
    resolveRecovery: (request: any, overrides: any = {}) => { const stored = storedRecovery(request, overrides); if (!Object.keys(overrides).length) recoveryRecords.set(stored.record.recoveryId, stored.record); recoveryCommitResolve!(stored); },
    rejectRecovery: (value: any) => recoveryCommitReject!(value), holdRecoveryChunk: () => { recoveryChunkHeld = true; }, resumeRecoveryChunk: () => { recoveryChunkHeld = false; recoveryChunkResume!(); },
    holdRecoveryList: () => { recoveryListHeld = true; }, resolveRecoveryList: (value: any) => { recoveryListHeld = false; recoveryListResolve!(value); },
    addRecovery: (record: any, text: string) => { recoveryRecords.set(record.recoveryId, record); const id = `recovery-${record.recoveryId}`; content.set(id, { text, bytes: new TextEncoder().encode(text).length, revision: "cache-revision" }); recoveryOrigins.set(id, record); },
    changeRecovery: (record: any) => recoveryRecords.set(record.recoveryId, record),

    exportPick: (value: any) => { exportPick = value; }, resolveExport: (value: any) => exportResolve!(value), rejectExport: (value: any) => exportReject!(value),
    exportCancelFailure: (value: any) => { exportCancelError = value; }, exportAckFailure: (value: string) => { exportAckError = value; }, holdExportChunk: () => { blockExportChunk = true; }, resumeExportChunk: () => exportChunkResolve!(),
    setRecentClearResult: (value: any) => { recentClearResult = value; }, failRecent: (value: string | null) => { recentError = value; }, failRecentList: (value: string | null) => { recentListError = value; },
    holdRecent: () => { holdRecentWrite = true; }, resolveRecent: (value: any) => { holdRecentWrite = false; recentWriteResolve!(value); },
    holdRecentList: () => { holdRecentList = true; }, resolveRecentList: (value: any) => { holdRecentList = false; recentListResolve!(value); },
    addRecent: (record: any, ticket: any, text: string) => { recentRecords.set(record.recentId, record); recentOpen.set(record.recentId, { recent: record, ticket }); recoverySources.set(ticket.documentId, { sourceName: ticket.name, sourcePath: ticket.path }); content.set(ticket.documentId, { text, bytes: ticket.bytes, revision: record.revision }); },
    planRead: (readId: string, steps: any[]) => readPlans.set(readId, steps), retry: (ticket: any) => { retryTicket = ticket; }, failAck: (value: string | null) => { ackError = value; }, pick: (id: string, name: string, text: string, path = `/synthetic/${name}`, advertisedBytes?: number) => {
    const bytes = advertisedBytes ?? new TextEncoder().encode(text).length; recoverySources.set(id, { sourceName: name, sourcePath: path }); content.set(id, { text, bytes, revision: `revision-${id}` });
    picked.push({ documentId: id, readId: `read-${id}`, name, path, bytes, bom: false });
  }, failReload: (value: string) => { reloadFailure = value; }, resolve: (v: any) => { savedPreferences = v; saveResolve!(v); }, reject: (e: any) => saveReject!(e), resolveDocument: (v: any) => documentResolve!(v), rejectDocument: (e: any) => documentReject!(e) }); }
  finally { dispose(); view.destroy(); parent.remove(); await settle(); }
}
const click = (root: HTMLElement, selector: string) => (root.querySelector(selector) as HTMLButtonElement).click();
const emptyMemoFolder: MemoListing = { root: "/synthetic/memos", entries: [], folders: [], truncated: false };

test("메모 폴더 첫 응답이 멈춰도 편집이 시작되고 실제 빈 목록과 대기 문구가 구분돼", { skip: !helper }, async () => {
  // CodeMirror가 모듈을 읽을 때 플랫폼을 고정하므로, 메모 안내에 필요한 플랫폼 대역은 그 뒤에 설정해.
  await import("./desktop.ts");
  const platform = Object.getOwnPropertyDescriptor(navigator, "platform");
  Object.defineProperty(navigator, "platform", { configurable: true, value: "MacIntel" });
  let resolveListing!: (listing: MemoListing) => void;
  const pending = new Promise<MemoListing>(resolve => { resolveListing = resolve; });
  let blocked = false;
  const startupGuard = setTimeout(() => { blocked = true; resolveListing(emptyMemoFolder); }, 1500);
  try {
    await fixture(async ({ parent, view, calls }: any) => {
      clearTimeout(startupGuard);
      assert.equal(blocked, false, "메모 폴더에 응답하기 전에 시작이 끝나야 해");
      const commands = calls.map((call: any) => call.name);
      assert.deepEqual(commands.filter((name: string) => ["draft_list", "recents_list", "recovery_list", "desktop_window_ready"].includes(name)),
        ["draft_list", "recents_list", "recovery_list", "desktop_window_ready"]);
      const panel = parent.querySelector("[data-nav-pane=library]");
      assert.match(panel.textContent, /메모 폴더를 읽는 중…/);
      assert.doesNotMatch(panel.textContent, /아직 저장한 메모가 없어요|macOS가 문서 폴더 접근 허용/);
      for (const action of ["new-document", "open", "preferences"]) {
        assert.equal(parent.querySelector(`header [data-action="${action}"]`).disabled, false);
      }
      click(parent, '[data-action="new-document"]'); await settle();
      assert.ok(calls.some((call: any) => call.name === "desktop_new_document"));
      view.dispatch({ changes: { from: 0, insert: "응답 대기 중 작성" } });
      assert.equal(view.state.doc.toString(), "응답 대기 중 작성");

      await new Promise(resolve => setTimeout(resolve, 3100));
      assert.match(panel.textContent, /macOS가 문서 폴더 접근 허용을 묻고 있을 수 있어/);
      assert.doesNotMatch(panel.textContent, /아직 저장한 메모가 없어요/);
      assert.equal(calls.filter((call: any) => call.name === "memo_list").length, 1);
      resolveListing(emptyMemoFolder); await settle();
      assert.match(panel.textContent, /아직 저장한 메모가 없어요/);
      assert.doesNotMatch(panel.textContent, /메모 폴더를 읽는 중|macOS가 문서 폴더 접근 허용/);
      assert.equal(view.state.doc.toString(), "응답 대기 중 작성");
    }, false, true, false, { memoList: () => pending });
  } finally {
    clearTimeout(startupGuard);
    resolveListing(emptyMemoFolder);
    if (platform) Object.defineProperty(navigator, "platform", platform);
    else Reflect.deleteProperty(navigator, "platform");
  }
});

test("메모 폴더 첫 읽기 실패와 빈 목록을 구분하고 새 응답만 목록에 반영해", { skip: !helper }, async () => {
  let first = true;
  const refreshes: ((listing: MemoListing) => void)[] = [];
  const memoList = () => {
    if (first) { first = false; return Promise.reject(new Error("합성 접근 거부")); }
    return new Promise<MemoListing>(resolve => { refreshes.push(resolve); });
  };
  await fixture(async ({ parent }: any) => {
    const panel = parent.querySelector("[data-nav-pane=library]");
    assert.match(panel.textContent, /메모 목록을 읽지 못했어.*합성 접근 거부/);
    assert.doesNotMatch(panel.textContent, /아직 저장한 메모가 없어요|메모 폴더를 읽는 중/);
    click(parent, '[data-action="refresh-memos"]');
    click(parent, '[data-action="refresh-memos"]');
    assert.equal(refreshes.length, 2);
    assert.match(panel.textContent, /메모 폴더를 읽는 중…/);
    refreshes[1]({ ...emptyMemoFolder, entries: [{ name: "synthetic.md", kind: "md", modifiedAtMs: 0, pinned: false }] }); await settle();
    assert.ok(panel.querySelector('[data-memo-name="synthetic.md"]'));
    assert.doesNotMatch(panel.textContent, /메모 목록을 읽지 못했어|메모 폴더를 읽는 중/);
    refreshes[0](emptyMemoFolder); await settle();
    assert.ok(panel.querySelector('[data-memo-name="synthetic.md"]'));
    assert.doesNotMatch(panel.textContent, /아직 저장한 메모가 없어요/);
  }, false, true, false, { memoList });
});

test("STATUS 메모 저장은 같은 버전을 쓰고 정보/제목 관리는 하단에 둬", { skip: !helper }, () => fixture(async ({ parent, view, calls, resolveDocument }: any) => {
  await openLegacyDocument(parent);
  assert.equal(parent.querySelector('[data-label="save-action"]').textContent, '저장');
  assert.equal(parent.querySelector('[data-label="save-status"]').textContent, '메모 저장됨');
  assert.ok(parent.querySelector('footer [data-action="edit-draft"]'));
  assert.ok(parent.querySelector('footer .desktop-document-details [data-label="path"]'));
  assert.equal(parent.querySelector('.desktop-document [data-action="edit-draft"]'), null);
  assert.match(parent.querySelector('[data-document-format]').textContent, /Markdown · UTF-8 · 1줄/);
  view.dispatch({ changes: { from: 0, insert: '같은 미저장 메모' } }); const doc = view.state.doc;
  click(parent, '[data-action="save"]'); await settle();
  const request = calls.findLast((c: any) => c.name === 'desktop_save_begin').args.request;
  resolveDocument({ requestId: request.requestId, revision: 'saved', savedBufferVersion: request.bufferVersion, bytes: 26 }); await settle();
  assert.strictEqual(view.state.doc, doc); assert.equal(parent.querySelector('[data-label="save-status"]').textContent, '메모 저장됨');
  assert.match(parent.querySelector('[data-document-bytes]').textContent, /마지막 저장본 26 B/);
  assert.equal(parent.querySelector('[data-label="save-action"]').textContent, '저장');
}));
test("STATUS 편집 경고는 일반 안내가 사라져도 남고 탭 왕복에 복원돼", { skip: !helper }, () => fixture(async ({ parent, view }: any) => {
  const doc = view.state.doc;
  const event = new dom.window.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { types: ['Files'], files: [{ type: 'image/png', size: 256 * 1024 + 1 }], items: [], getData: () => '' } });
  parent.querySelector('.cm-content').dispatchEvent(event); await settle();
  const warning = parent.querySelector('[data-editor-warning]'); assert.match(warning.textContent, /256KiB/);
  click(parent, '[data-action="save"]'); await settle(); await new Promise(resolve => setTimeout(resolve, 5100));
  assert.equal(parent.querySelector('.nw-desktop').dataset.activity, 'quiet'); assert.match(warning.textContent, /256KiB/);
  await openLegacyDocument(parent); assert.equal(warning.textContent, '');
  click(parent, '.desktop-tabs .desktop-tab:first-child button'); await settle(); assert.match(warning.textContent, /256KiB/);
  assert.strictEqual(view.state.doc, doc); assert.ok(warning.closest('.desktop-document')); assert.equal(warning.closest('details'), null);
}));
test("메모 제목 모달은 Native close의 필터 caret 초기화를 복원하고 새 query·다른 초점은 건드리지 않아", { skip: !helper }, () => fixture(async ({ parent, view }: any) => {
  await openLegacyDocument(parent);
  view.dispatch({changes:{from:0,insert:'미저장 본문'}}); const doc = view.state.doc;
  const filter = parent.querySelector('[aria-label="메모 제목·ID 필터"]') as HTMLInputElement;
  const dialog = parent.querySelector('[data-draft-dialog]') as HTMLDialogElement;
  const close = dialog.close.bind(dialog);
  // 실제 Chrome에서 관측한 close→caret0 경계만 대역으로 고정해.
  dialog.close = value => { close(value); filter.setSelectionRange(0,0); };
  try {
    filter.value = 'draft-1'; filter.dispatchEvent(new window.Event('input')); filter.focus(); filter.setSelectionRange(2,5);
    click(parent, '[data-action="edit-draft"]'); parent.querySelector('[name="draft-title"]').value = '새 제목'; dialog.close('apply'); view.focus(); await settle();
    assert.equal(filter.selectionStart, 2); assert.equal(filter.selectionEnd, 5); assert.equal(filter.value, 'draft-1');
    assert.strictEqual(document.activeElement, view.contentDOM); assert.strictEqual(view.state.doc, doc);
    filter.focus(); filter.setSelectionRange(1,4); click(parent, '[data-action="edit-draft"]'); dialog.close('cancel'); await settle();
    assert.equal(filter.selectionStart, 1); assert.equal(filter.selectionEnd, 4);
    filter.focus(); filter.setSelectionRange(2,5); click(parent, '[data-action="edit-draft"]'); filter.value = '새 query'; dialog.close('cancel'); await settle();
    assert.equal(filter.value, '새 query'); assert.equal(filter.selectionStart, 0); assert.equal(filter.selectionEnd, 0);
  } finally { dialog.close = close; }
}));
test("메모 필터·페이지는 목록만 바꾸고 기존 dirty·Undo와 안정 링크를 지켜", { skip: !helper }, () => fixture(async ({ parent, view, diskDraft, calls }: any) => {
  view.dispatch({ changes: { from: view.state.doc.length, insert: "!" } }); const original = view.state.doc;
  for (let i = 0; i < 45; i++) diskDraft(`note-${i}`, `목록${i}`, `# 메모 ${i}`);
  click(parent, '[data-action="refresh-drafts"]'); await settle();
  const input = parent.querySelector('[aria-label="메모 제목·ID 필터"]') as HTMLInputElement;
  assert.ok(input); assert.equal(parent.querySelectorAll('[data-note-row]').length, 20);
  assert.match(parent.querySelector('[data-notes-page]').textContent, /1 \/ 3/);
  const actions = () => calls.filter((c: any) => ['draft_open','draft_list','desktop_save_begin','desktop_read_chunk'].includes(c.name)).length;
  const before = actions(); click(parent, '[data-notes-next]'); input.value = '목록39'; input.dispatchEvent(new window.Event('input', {bubbles:true}));
  assert.equal(actions(), before); assert.equal(parent.querySelectorAll('[data-note-row]').length, 1);
  assert.strictEqual(view.state.doc, original); assert.equal(parent.querySelector('[data-label="save-status"]').dataset.saveState, 'dirty');
  input.focus(); input.setSelectionRange(1,2); click(parent, '[data-action="refresh-drafts"]'); await settle();
  assert.strictEqual(parent.querySelector('[aria-label="메모 제목·ID 필터"]'), input); assert.equal(input.value, '목록39'); assert.equal(input.selectionStart, 1);
  click(parent, '[data-draft-id="note-39"]'); await settle(); assert.equal(view.state.doc.toString(), '# 메모 39');
  click(parent, '.desktop-tabs .desktop-tab:first-child button'); await settle(); assert.strictEqual(view.state.doc, original);
  const reader = parent.querySelector('[data-action="reader"]') as HTMLInputElement; reader.checked = true; reader.dispatchEvent(new window.Event('change'));
  click(parent, '[data-insert-note-link="note-39"]'); await settle();
  assert.equal(reader.checked, false); assert.match(view.state.doc.toString(), /noteweave:note\/note-39/);
  const {undo} = await import('@codemirror/commands'); assert.equal(undo(view), true); assert.equal(view.state.doc.toString(), original.toString());
  assert.equal(calls.some((c: any) => c.name === 'desktop_save_begin'), false);
}));
test("검색 단축키·이전 버튼은 같은 literal 경로와 Reader·dirty·Undo를 유지해", { skip: !helper }, () => fixture(async ({ parent, view, pick, calls }: any) => {
  const source = "é e\u0301 é\n";
  pick("search-keys", "keys.md", source); click(parent, '[data-action="open"]'); await settle();
  view.dispatch({ changes: { from: source.length, insert: "!" } }); const doc = view.state.doc;
  const query = parent.querySelector('#desktop-query') as HTMLInputElement;
  query.value = "é";
  const reader = parent.querySelector('[data-action="reader"]') as HTMLInputElement;
  reader.checked = true; reader.dispatchEvent(new window.Event("change"));
  const key = (name: string, shift = false, f3 = false) => document.dispatchEvent(new window.KeyboardEvent("keydown", { key: name, code: f3 ? "F3" : "Key" + name.toUpperCase(), keyCode: f3 ? 114 : name.toUpperCase().charCodeAt(0), metaKey: !f3, shiftKey: shift, bubbles: true, cancelable: true }));
  key("f"); assert.strictEqual(document.activeElement, query); assert.equal(parent.querySelector('.cm-search'), null);
  assert.equal(query.selectionStart, 0); assert.equal(query.selectionEnd, 1);
  for (const [selector, label] of [['[data-action="previous-search"]', "이전 (⇧⌘G)"], ['.desktop-search [type="submit"]', "다음 (⌘G)"]]) {
    const button = parent.querySelector(selector);
    assert.equal(button.title, label);
    assert.equal(button.getAttribute("aria-label"), label);
    assert.ok(button.querySelector('svg[aria-hidden="true"]'));
  }
  key("g"); await settle(); assert.equal(view.state.selection.main.from, 0); assert.equal(reader.checked, false);
  key("g"); await settle(); assert.equal(view.state.selection.main.from, 5, "정규화 동치 e+accent는 literal 일치가 아니야");
  key("g", true); await settle(); assert.equal(view.state.selection.main.from, 0);
  key("F3", false, true); await settle(); assert.equal(view.state.selection.main.from, 5);
  key("F3", true, true); await settle(); assert.equal(view.state.selection.main.from, 0);
  click(parent, '[data-action="previous-search"]'); await settle(); assert.equal(view.state.selection.main.from, 5);
  query.dispatchEvent(new window.KeyboardEvent('keydown', {key:'Enter',shiftKey:true,bubbles:true,cancelable:true})); await settle(); assert.equal(view.state.selection.main.from, 0);
  const { SearchCursor } = await import('@codemirror/search'); const next = SearchCursor.prototype.next; let synchronous = 0;
  SearchCursor.prototype.next = function (...args: any[]) { synchronous++; return next.apply(this, args); };
  try { for (const k of ['d','l']) view.contentDOM.dispatchEvent(new window.KeyboardEvent('keydown',{key:k,code:'Key'+k.toUpperCase(),keyCode:k.toUpperCase().charCodeAt(0),ctrlKey:true,shiftKey:k==='l',bubbles:true,cancelable:true})); }
  finally { SearchCursor.prototype.next = next; }
  assert.equal(synchronous, 0); assert.equal(parent.querySelector('.cm-search'), null);
  assert.strictEqual(view.state.doc, doc); assert.equal(parent.querySelector('[data-label="save-status"]').dataset.saveState, 'dirty');
  assert.equal(calls.some((c: any) => c.name === 'desktop_save_begin'), false);
  const { undo } = await import('@codemirror/commands'); assert.equal(undo(view), true); assert.equal(view.state.doc.toString(), source);
}));
test("파일 검색 Escape는 실행 중 청크 검색을 취소하고 선택을 뒤늦게 옮기지 않아", { skip: !helper }, () => fixture(async ({ parent, view, pick }: any) => {
  pick('search-cancel', 'cancel.txt', 'x'.repeat(3 * 65536)); click(parent, '[data-action="open"]'); await settle();
  const doc = view.state.doc, selection = view.state.selection;
  parent.querySelector('#desktop-query').value = 'not-present';
  parent.querySelector('.desktop-search').dispatchEvent(new window.Event('submit', {cancelable:true}));
  assert.equal(parent.querySelector('[data-action="cancel-search"]').disabled, false);
  assert.equal(parent.querySelector('[data-action="cancel-search"]').hidden, false);
  document.dispatchEvent(new window.KeyboardEvent('keydown', {key:'Escape',bubbles:true,cancelable:true})); await settle();
  assert.equal(parent.querySelector('[data-action="cancel-search"]').disabled, true);
  assert.equal(parent.querySelector('[data-action="cancel-search"]').hidden, true);
  assert.match(parent.querySelector('[data-label="message"]').textContent, /취소/);
  assert.strictEqual(view.state.doc, doc); assert.deepEqual(view.state.selection, selection);
}));
test("탐색 접기는 본문·선택·Undo·dirty를 유지하고 초점을 숨긴 패널에 남기지 않아", { skip: !helper }, () => fixture(async ({ parent, view, calls }: any) => {
  view.dispatch({ changes: { from: view.state.doc.length, insert: "접기" } });
  const doc = view.state.doc, selection = view.state.selection;
  const button = parent.querySelector('[data-action="navigation"]') as HTMLButtonElement;
  assert.ok(button, "파일 탐색을 접고 다시 여는 버튼이 있어야 해");
  const panel = parent.querySelector('.desktop-navigation') as HTMLElement;
  assert.equal(button.getAttribute("aria-controls"), panel.id);
  // 2026-12-10: 메모 목록은 기본으로 펼쳐 둬.
  assert.equal(panel.hidden, false); assert.equal(button.getAttribute("aria-expanded"), "true");
  const before = calls.length;
  panel.querySelector<HTMLButtonElement>('[data-action="refresh-memos"]')!.focus();
  button.click();
  assert.equal(panel.hidden, true); assert.equal(button.getAttribute("aria-expanded"), "false");
  assert.strictEqual(document.activeElement, button);
  button.click();
  assert.equal(panel.hidden, false); assert.equal(button.getAttribute("aria-expanded"), "true");
  assert.strictEqual(view.state.doc, doc); assert.deepEqual(view.state.selection, selection);
  assert.equal(parent.querySelector('[data-label="save-status"]').dataset.saveState, "dirty");
  assert.equal(calls.length, before, "레이아웃 변경은 저장/재읽기 IPC를 보내지 않아");
  const { undo } = await import("@codemirror/commands");
  assert.equal(undo(view), true); assert.equal(view.state.doc.toString(), "# Title");
}));
test("설정 초안 취소/성공후만 적용·문서 Save키 격리·native quit와 dialog 중복 방지", { skip: !helper }, () => fixture(async ({ parent, view, calls, listeners, resolve, failReload, rejectDocument }: any) => {
  const button = parent.querySelector('[data-action="preferences"]'); assert.ok(button, "설정 버튼이 있어야 해");
  view.dispatch({ changes: { from: view.state.doc.length, insert: "!" } }); const doc = view.state.doc, selection = view.state.selection;
  parent.querySelector("#desktop-query").value = "Title";
  parent.querySelector(".desktop-search").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
  button.click(); await settle(); assert.deepEqual(view.state.selection, selection, "설정 열기 전 검색을 취소해 선택을 보존해야 해");
  const settings = parent.querySelector(".desktop-preferences-dialog"); assert.equal(settings.open, true);
  for (const [name, label] of Object.entries({ editorFontSize: "편집 글자 크기", readerFontSize: "읽기 글자 크기", readerStyle: "읽기 배경", readerFont: "읽기 서체", readerLineHeight: "읽기 줄 간격", readerWidth: "읽기 최대 너비" })) {
    assert.equal(settings.querySelector(`[name="${name}"]`).getAttribute("aria-label"), label);
  }
  settings.querySelector('[name="editorFontSize"]').value = "22";
  click(settings, '[data-pref-action="cancel"]'); await settle(); assert.equal(calls.filter((x: any) => x.name === "preferences_save").length, 0);
  button.click(); assert.equal(settings.querySelector('[name="editorFontSize"]').value, "14");
  settings.querySelector('[name="editorFontSize"]').value = "22";
  settings.querySelector('[name="outlineVisible"]').checked = true;
  settings.querySelector("form").dispatchEvent(new dom.window.Event("submit", { cancelable: true })); await settle();
  assert.equal(getComputedStyle(view.dom).fontSize, "14px");
  const request = calls.find((x: any) => x.name === "preferences_save").args;
  assert.equal(request.expectedRevision, "prefs-0"); assert.equal(request.preferences.editorFontSize, 22);
  document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true, cancelable: true }));
  prepareAppExit(listeners); await settle();
  assert.equal(document.querySelectorAll("dialog[open]").length, 1); assert.equal(settings.open, true);
  assert.equal(calls.some((x: any) => ["desktop_save_begin", "desktop_finish_exit"].includes(x.name)), false);
  click(parent, '[data-action="cancel-exit"]'); await settle();
  resolve({ revision: "prefs-1", preferences: request.preferences }); await settle();
  assert.equal(getComputedStyle(view.dom).fontSize, "22px"); assert.strictEqual(view.state.doc, doc); assert.deepEqual(view.state.selection, selection);
  assert.equal(parent.querySelector('[data-label="save-status"]').dataset.saveState, "dirty");
  button.click(); settings.querySelector('[name="editorFontSize"]').value = "23";
  failReload("format: 합성 재로드 거부");
  const reloadStates = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    click(settings, '[data-pref-action="reload"]'); await settle();
    reloadStates.push({ font: getComputedStyle(view.dom).fontSize, draft: settings.querySelector('[name="editorFontSize"]').value });
    assert.strictEqual(view.state.doc, doc); assert.deepEqual(view.state.selection, selection);
    assert.equal(parent.querySelector('[data-label="save-status"]').dataset.saveState, "dirty");
    assert.equal(settings.querySelector('[data-pref-action="apply"]').disabled, true);
  }
  assert.deepEqual(reloadStates, [{ font: "22px", draft: "23" }, { font: "22px", draft: "23" }]);
  assert.match(parent.querySelector('[data-pref-status]').textContent, /기존 표시 보존/);
  assert.match(settings.querySelector('[data-pref-error]').textContent, /format: 합성 재로드 거부/);
  click(settings, '[data-pref-action="cancel"]'); await settle();
  // 숫자 상태 문구 대신 실제 다음 Save 계약으로 편집 버전2/원본 revision 보존을 확인해.
  click(parent, '[data-action="save"]'); await settle();
  const unchangedVersion = calls.findLast((c: any) => c.name === "desktop_save_begin").args.request;
  assert.equal(unchangedVersion.bufferVersion, 2); assert.equal(unchangedVersion.expectedRevision, "doc-revision");
  rejectDocument("io: 합성 상태 검증 뒤 저장 취소"); await settle();
  const aside = parent.querySelector(".desktop-outline"); assert.equal(aside.hidden, false);
  assert.equal(aside.querySelector("[data-outline-entries] button").textContent, "Title!");
  view.dispatch({ changes: { from: view.state.doc.length, insert: "\n## New" } });
  assert.equal(aside.querySelector("[data-outline-entries] button").disabled, true);
  click(aside, '[data-action="outline-refresh"]');
  const headings = aside.querySelectorAll("[data-outline-entries] button"); assert.equal(headings.length, 2);
  headings[1].click(); assert.equal(view.state.selection.main.anchor, 9);
  button.click(); prepareAppExit(listeners); await settle();
  assert.equal(settings.open, false); const dirty = parent.querySelector('dialog[aria-labelledby="desktop-confirm-title"]'); assert.equal(dirty.open, true);
  dirty.close("cancel"); await settle(); assert.equal(calls.some((x: any) => x.name === "desktop_finish_exit"), false);
}));
test("설정 load 실패는 기본 편집을 유지하고 저장차단·재로드·save 실패 초안 보존을 제공해", { skip: !helper }, () => fixture(async ({ parent, view, calls, reject }: any) => {
  const button = parent.querySelector('[data-action="preferences"]'); assert.ok(button);
  assert.equal(parent.querySelector(".desktop-editor").inert, false); assert.match(parent.querySelector('[data-pref-status]').textContent, /기본|실패/);
  const selection = view.state.selection;
  parent.querySelector("#desktop-query").value = "Title";
  parent.querySelector(".desktop-search").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
  button.click(); await settle(); assert.deepEqual(view.state.selection, selection, "설정 열기 전 검색을 취소해 선택을 보존해야 해");
  const settings = parent.querySelector(".desktop-preferences-dialog");
  assert.equal(settings.querySelector('[data-pref-action="apply"]').disabled, true);
  const loadError = settings.querySelector('[data-pref-error]').textContent;
  click(settings, '[data-pref-action="reload"]'); await settle();
  assert.equal(settings.querySelector('[data-pref-action="apply"]').disabled, false);
  settings.querySelector('[name="editorFontSize"]').value = "23";
  settings.querySelector("form").dispatchEvent(new dom.window.Event("submit", { cancelable: true })); await settle();
  reject("stale: 합성 revision 충돌"); await settle();
  assert.equal(settings.open, true); assert.equal(settings.querySelector('[name="editorFontSize"]').value, "23");
  assert.equal(getComputedStyle(view.dom).fontSize, "14px"); assert.deepEqual({ formatPreserved: loadError.includes("format: 합성 설정 읽기 실패"), saveError: settings.querySelector('[data-pref-error]').textContent }, { formatPreserved: true, saveError: "stale: 합성 revision 충돌" });
  click(settings, '[data-pref-action="cancel"]'); await settle();
}, true));
test("문서 저장 필요·진행·실패를 구분하고 저장 중 새 입력과 실패 안내를 보존해", { skip: !helper }, () => fixture(async ({ parent, view, calls, resolveDocument, rejectDocument }: any) => {
  const badge = () => parent.querySelector('[data-label="save-status"]');
  const save = parent.querySelector('[data-action="save"]');
  assert.equal(badge()?.textContent, "저장됨");
  view.dispatch({ changes: { from: view.state.doc.length, insert: "!" } });
  assert.equal(badge()?.textContent, "저장 필요"); assert.match(save.textContent, /^저장$/);
  save.click(); await settle();
  const request = calls.find((call: any) => call.name === "desktop_save_begin").args.request;
  assert.equal(badge()?.textContent, "저장 중"); assert.equal(save.disabled, true);
  assert.equal(parent.querySelector(".desktop-editor").inert, false);
  view.dispatch({ changes: { from: view.state.doc.length, insert: "?" } });
  resolveDocument({ requestId: request.requestId, revision: "saved-2", savedBufferVersion: request.bufferVersion, bytes: 8 }); await settle();
  assert.equal(badge()?.textContent, "저장 필요"); assert.equal(save.disabled, false);
  assert.equal(parent.querySelector('[data-label="save-status"]').dataset.saveState, "dirty");
  const doc = view.state.doc, selection = view.state.selection;
  save.click(); await settle();
  const additionalInput = calls.findLast((c: any) => c.name === "desktop_save_begin").args.request;
  assert.equal(request.bufferVersion, 2); assert.equal(additionalInput.bufferVersion, 3); assert.equal(additionalInput.expectedRevision, "saved-2");
  rejectDocument("conflict: 합성 외부 변경"); await settle();
  assert.match(badge()?.textContent, /저장 실패/); assert.match(save.textContent, /다시 저장/);
  assert.match(parent.querySelector('[data-label="save-error"]').textContent, /conflict: 합성 외부 변경/);
  assert.equal(parent.querySelector('[data-label="save-status"]').dataset.saveState, "failed");
  assert.strictEqual(view.state.doc, doc); assert.deepEqual(view.state.selection, selection);
  // 다른 안내가 떠도 문서 저장 오류는 남아. 설정 저장을 문서 저장으로 처리하지 않아.
  click(parent, '[data-action="preferences"]'); await settle();
  assert.match(parent.querySelector('[data-label="save-error"]').textContent, /conflict:/);
  click(parent.querySelector(".desktop-preferences-dialog"), '[data-pref-action="cancel"]'); await settle();
  save.click(); await settle();
  const latest = calls.filter((call: any) => call.name === "desktop_save_begin").at(-1).args.request;
  assert.equal(latest.bufferVersion, 3); assert.equal(latest.expectedRevision, "saved-2");
  resolveDocument({ requestId: latest.requestId, revision: "saved-3", savedBufferVersion: latest.bufferVersion, bytes: 9 }); await settle();
  assert.equal(badge()?.textContent, "저장됨"); assert.equal(parent.querySelector('[data-label="save-error"]').textContent, "");
  assert.equal(calls.some((call: any) => call.name === "preferences_save"), false);
}));

test("복수 탭은 dirty 원문과 Undo를 유지하고 중복 경로 활성화·개별 닫기·전체 종료 취소를 지켜", { skip: !helper }, () => fixture(async ({ parent, view, calls, listeners, pick }: any) => {
  view.dispatch({ changes: { from: 7, insert: "!" } }); const first = view.state.doc;
  const dirtyTab = parent.querySelector(".desktop-tabs .desktop-tab[data-dirty]");
  assert.equal(dirtyTab.querySelector(".desktop-tab-open").getAttribute("aria-label"), "case.md · 미저장");
  assert.equal(dirtyTab.querySelector(".desktop-tab-open").firstElementChild.className, "desktop-tab-dot");
  assert.ok(dirtyTab.querySelector('.desktop-tab-close[aria-label="case.md 닫기"] svg[aria-hidden="true"]'));
  pick("doc-2", "two.sql", "SELECT 1;"); click(parent, '[data-action="open"]'); await settle();
  assert.equal(view.state.doc.toString(), "SELECT 1;"); assert.equal(parent.querySelectorAll(".desktop-tabs .desktop-tab").length, 2);
  view.dispatch({ changes: { from: 0, insert: "-- " } }); const second = view.state.doc;
  click(parent, '.desktop-tabs .desktop-tab:first-child button'); await settle();
  assert.strictEqual(view.state.doc, first); assert.match(parent.querySelector('[data-label="save-status"]').textContent, /저장 필요/);
  const { undo } = await import("@codemirror/commands"); assert.equal(undo(view), true); assert.equal(view.state.doc.toString(), "# Title");
  pick("duplicate", "two.sql", "ignored", "/synthetic/two.sql"); click(parent, '[data-action="open"]'); await settle();
  assert.strictEqual(view.state.doc, second); assert.equal(parent.querySelectorAll(".desktop-tabs .desktop-tab").length, 2);
  assert.ok(calls.some((c: any) => c.name === "desktop_release" && c.args.documentId === "duplicate"));
  click(parent, '.desktop-tabs .desktop-tab:last-child button:last-child'); await settle();
  const confirm = parent.querySelector('dialog[aria-labelledby="desktop-confirm-title"]'); assert.equal(confirm.open, true);
  confirm.close("cancel"); await settle(); assert.equal(parent.querySelectorAll(".desktop-tabs .desktop-tab").length, 2);
  prepareAppExit(listeners); await settle(); assert.equal(confirm.open, true);
  confirm.close("discard"); await settle(); assert.equal(confirm.open, true, "첫 탭을 버려도 두번째 dirty 탭을 확인해야 해");
  confirm.close("cancel"); await settle(); assert.equal(calls.some((c: any) => c.name === "desktop_finish_exit"), false);
  assert.strictEqual(view.state.doc, second);
}));

test("읽기 실패와 문서 개수 예산 거부는 기존 dirty 본문·세션을 버리지 않아", { skip: !helper }, () => fixture(async ({ parent, view, calls, pick }: any) => {
  view.dispatch({ changes: { from: 7, insert: "!" } }); const first = view.state.doc;
  pick("bad-read", "bad.txt", "not loaded"); click(parent, '[data-action="open"]'); await settle();
  assert.strictEqual(view.state.doc, first); assert.equal(parent.querySelectorAll(".desktop-tabs .desktop-tab").length, 1);
  for (let i = 2; i <= 12; i++) { pick(`doc-${i}`, `${i}.txt`, `document ${i}`); click(parent, '[data-action="open"]'); await settle(); }
  const last = view.state.doc; pick("over-budget", "13.txt", "rejected"); click(parent, '[data-action="open"]'); await settle();
  assert.equal(parent.querySelectorAll(".desktop-tabs .desktop-tab").length, 12); assert.strictEqual(view.state.doc, last);
  assert.match(parent.querySelector('[data-label="message"]').textContent, /12개.*64MB까지/);
  assert.ok(calls.some((c: any) => c.name === "desktop_release" && c.args.documentId === "over-budget"));
  click(parent, '.desktop-tabs .desktop-tab:first-child button'); await settle(); assert.strictEqual(view.state.doc, first);
}));

test("B02 단일 큰 ticket은 허용하고 닫기 전 추가 탭은 거부해", { skip: !helper }, () => fixture(async ({ parent, view, calls, pick }: any) => {
  // 예산 경계만 재현하는 native metadata 대역이야. 실제 대형 파일 성능/지원 시험이 아니야.
  pick("large", "large.txt", "large buffer", "/synthetic/large.txt", 34 * 1024 * 1024);
  click(parent, '[data-action="open"]'); await settle();
  assert.equal(view.state.doc.toString(), "large buffer");
  assert.match(parent.querySelector('[data-label="message"]').textContent, /대형 단일/);
  view.dispatch({ changes: { from: 0, insert: "dirty " } }); const doc = view.state.doc;
  pick("extra", "extra.txt", "extra"); click(parent, '[data-action="open"]'); await settle();
  assert.strictEqual(view.state.doc, doc); assert.equal(parent.querySelectorAll(".desktop-tabs .desktop-tab").length, 1);
  assert.ok(calls.some((c: any) => c.name === "desktop_release" && c.args.documentId === "extra"));
  assert.match(parent.querySelector('[data-label="message"]').textContent, /닫/);
  assert.match(parent.querySelector('[data-label="state"]').textContent, /대형 단일/);
  click(parent, '.desktop-tabs .desktop-tab button:last-child'); await settle();
  parent.querySelector('dialog[aria-labelledby="desktop-confirm-title"]').close("discard"); await settle();
  pick("small-after", "small.txt", "small after close"); click(parent, '[data-action="open"]'); await settle();
  assert.equal(view.state.doc.toString(), "small after close");
  assert.doesNotMatch(parent.querySelector('[data-label="state"]').textContent, /대형 단일/);
}, false, true));

test("B02 마지막 탭 닫기 후 CM 본문·history·Reader DOM을 비우고 빈상태를 보여", { skip: !helper }, () => fixture(async ({ parent, view, pick }: any) => {
  view.dispatch({ changes: { from: 7, insert: "비공개표식" } });
  const reader = parent.querySelector('[data-action="reader"]'); reader.checked = true; reader.dispatchEvent(new dom.window.Event("change"));
  assert.match(parent.querySelector(".nw-reader-content").textContent, /비공개표식/);
  click(parent, '.desktop-tabs .desktop-tab button:last-child'); await settle();
  parent.querySelector('dialog[aria-labelledby="desktop-confirm-title"]').close("discard"); await settle();
  assert.equal(view.state.doc.length, 0); assert.equal(parent.querySelector(".nw-reader-content").textContent, "");
  assert.doesNotMatch(parent.textContent, /비공개표식/); assert.equal(parent.querySelector(".desktop-editor").style.visibility, "hidden");
  const { undo } = await import("@codemirror/commands"); assert.equal(undo(view), false);
  assert.match(parent.querySelector('[data-label="save-status"]').textContent, /열린 문서 없음/);
  assert.equal(parent.querySelector(".desktop-tabs").childElementCount, 0);
  const empty = parent.querySelector(".desktop-empty");
  assert.equal(empty.hidden, false);
  assert.equal(parent.querySelector("#" + empty.getAttribute("aria-labelledby")).textContent, "열린 문서 없음");
  for (const [action, key] of [["empty-new", "N"], ["empty-open", "O"]]) {
    const command = empty.querySelector(`[data-action="${action}"]`);
    assert.equal(command.getAttribute("aria-keyshortcuts"), `Meta+${key}`);
    assert.ok(command.title.endsWith(`(⌘${key})`));
    assert.equal(command.querySelector('kbd[aria-hidden="true"]')?.textContent, `⌘${key}`);
  }
  pick("opened-from-empty", "sample.txt", "새로 열린 문서");
  click(parent, '[data-action="empty-open"]'); await settle();
  assert.equal(view.state.doc.toString(), "새로 열린 문서");
  assert.equal(parent.querySelector(".desktop-empty").hidden, true);
}));

test("DRAFT 목록/동명 ID·명시 분류취소·metadata revision과 외부 Save 구분", { skip: !helper }, () => fixture(async ({ parent, view, calls }: any) => {
  await openLegacyDocument(parent);
  assert.equal(parent.querySelector('[data-label="save-status"]').textContent, "메모 저장됨");
  await openLegacyDocument(parent);
  assert.equal(parent.querySelectorAll('[data-drafts] [data-draft-id]').length, 2);
  click(parent, '[data-drafts] [data-draft-id="draft-1"]'); await settle();
  click(parent, '[data-action="edit-draft"]');
  const dialog = parent.querySelector('[data-draft-dialog]');
  dialog.querySelector('[name="draft-title"]').value = "변경 제목"; dialog.querySelector('[name="draft-category"]').value = "archive";
  dialog.close("cancel"); await settle(); assert.equal(calls.filter((c: any) => c.name === "draft_update").length, 0);
  click(parent, '[data-action="edit-draft"]'); dialog.querySelector('[name="draft-title"]').value = "보관 제목"; dialog.querySelector('[name="draft-category"]').value = "archive";
  dialog.close("apply"); await settle();
  const update = calls.find((c: any) => c.name === "draft_update").args;
  assert.equal(update.draftId, "draft-1"); assert.equal(update.expectedRevision, "metadata-draft-1");
  assert.match(parent.querySelector('[data-draft-category]').textContent, /보관 제목 · 보관/);
  assert.equal(view.state.doc.length, 0);
  click(parent, '.desktop-tabs .desktop-tab:first-child button'); await settle();
  assert.equal(parent.querySelector('[data-label="save-status"]').textContent, "저장됨");
  click(parent, '.desktop-tabs .desktop-tab:nth-child(3) button:last-child'); await settle();
  click(parent, '[data-drafts] [data-draft-id="draft-2"]'); await settle();
  assert.equal(calls.filter((c: any) => c.name === "draft_open").at(-1).args.draftId, "draft-2");
  assert.equal(parent.querySelector('[data-label="save-status"]').textContent, "메모 저장됨");
}));

test("DRAFT 유휴 기록은 탭 세션/버전을 지키고 기록중 입력·실패를 보존해", { skip: !helper }, () => fixture(async ({ parent, view, calls, listeners, resolveDocument, rejectDocument }: any) => {
  await openLegacyDocument(parent);
  view.dispatch({ changes: { from: 0, insert: "첫 메모" } });
  await openLegacyDocument(parent);
  view.dispatch({ changes: { from: 0, insert: "둘 메모" } }); const second = view.state.doc;
  // 두 timer가 같은 시점에 만료돼도 먼저 예약한 draft-1 하나만 기록해야 해.
  await new Promise(resolve => setTimeout(resolve, 2100));
  let begins = calls.filter((c: any) => c.name === "desktop_save_begin");
  assert.equal(begins.length, 1); assert.equal(begins[0].args.request.documentId, "draft-1");
  assert.equal(begins[0].args.request.expectedRevision, "body-draft-1"); assert.strictEqual(view.state.doc, second);
  prepareAppExit(listeners); await settle();
  assert.equal(calls.some((c: any) => c.name === "desktop_finish_exit"), false, "기록 중 종료는 차단해야 해");
  // 새 계약은 Quit를 버리지 않고 보류해. 타이머 회귀를 계속하려면 사용자가 그 라운드를 취소해.
  click(parent, '[data-action="cancel-exit"]'); await settle();
  const request1 = begins[0].args.request;
  resolveDocument({ requestId: request1.requestId, revision: "body-one-saved", savedBufferVersion: request1.bufferVersion, bytes: 10 });
  // prepare는 모든 타이머를 취소해. 취소 뒤에는 새 유휴 2초를 기다려.
  await new Promise(resolve => setTimeout(resolve, 2100));
  begins = calls.filter((c: any) => c.name === "desktop_save_begin"); assert.equal(begins.length, 2);
  const request2 = begins[1].args.request; assert.equal(request2.documentId, "draft-2");
  view.dispatch({ changes: { from: view.state.doc.length, insert: " 새 입력" } });
  resolveDocument({ requestId: request2.requestId, revision: "body-two-saved", savedBufferVersion: request2.bufferVersion, bytes: 10 }); await settle();
  assert.equal(parent.querySelector('[data-label="save-status"]').textContent, "저장 필요");
  await new Promise(resolve => setTimeout(resolve, 2100));
  const nextRequest = calls.filter((c: any) => c.name === "desktop_save_begin").at(-1).args.request;
  assert.equal(nextRequest.documentId, "draft-2"); assert.equal(nextRequest.expectedRevision, "body-two-saved");
  assert.ok(nextRequest.bufferVersion > request2.bufferVersion);
  rejectDocument("conflict: 복구 기록 실패"); await settle();
  assert.match(parent.querySelector('[data-label="save-status"]').textContent, /저장 실패/);
  assert.match(parent.querySelector('[data-label="save-error"]').textContent, /conflict:/);
  assert.equal(view.state.doc.toString(), "둘 메모 새 입력");
  click(parent, '.desktop-tabs .desktop-tab:nth-child(2) button'); await settle();
  assert.equal(parent.querySelector('[data-label="save-status"]').textContent, "메모 저장됨");
  click(parent, '.desktop-tabs .desktop-tab:nth-child(3) button'); await settle();
  assert.match(parent.querySelector('[data-label="save-status"]').textContent, /저장 실패/);
}));

test("DRAFT 닫기 discard는 해당 timer를 취소하고 외부 dirty 파일을 자동 저장하지 않아", { skip: !helper }, () => fixture(async ({ parent, view, calls }: any) => {
  view.dispatch({ changes: { from: 7, insert: " 외부 미저장" } }); const external = view.state.doc;
  await openLegacyDocument(parent);
  view.dispatch({ changes: { from: 0, insert: "닫을 메모" } });
  click(parent, '.desktop-tabs .desktop-tab:last-child button:last-child'); await settle();
  parent.querySelector('dialog[aria-labelledby="desktop-confirm-title"]').close("discard"); await settle();
  assert.strictEqual(view.state.doc, external);
  await new Promise(resolve => setTimeout(resolve, 2100));
  assert.equal(calls.filter((c: any) => c.name === "desktop_save_begin").length, 0);
  assert.equal(parent.querySelector('[data-label="save-status"]').textContent, "저장 필요");
}));

test("DRAFT 저장 ack 실패는 저장 성공 버전을 유지하고 별도 정리 경고만 보여", { skip: !helper }, () => fixture(async ({ parent, view, calls, resolveDocument, failAck }: any) => {
  await openLegacyDocument(parent);
  view.dispatch({ changes: { from: 0, insert: "기록할 메모" } });
  failAck("io: 합성 ack 정리 실패"); click(parent, '[data-action="save"]'); await settle();
  const request = calls.find((c: any) => c.name === "desktop_save_begin").args.request;
  resolveDocument({ requestId: request.requestId, revision: "saved-body", savedBufferVersion: request.bufferVersion, bytes: 16 }); await settle();
  assert.equal(parent.querySelector('[data-label="save-status"]').textContent, "메모 저장됨");
  assert.equal(parent.querySelector('[data-label="save-error"]').textContent, "");
  assert.match(parent.querySelector('[data-label="save-warning"]').textContent, /메모 저장은 성공.*ack/);
  assert.equal(calls.some((c: any) => c.name === "desktop_save_cancel"), false);
  assert.deepEqual(calls.find((c: any) => c.name === "desktop_save_ack").args, { documentId: "draft-1", requestId: request.requestId, revision: "saved-body", savedBufferVersion: request.bufferVersion });
}));


test("THEME 빈 native 제목은 표시만 대체하고 빈 제목으로 분류를 바꿀 수 있어", { skip: !helper }, () => fixture(async ({ parent, view, calls }: any) => {
  await openLegacyDocument(parent);
  assert.match(parent.querySelector('.desktop-tabs .desktop-tab:last-child button').textContent, /제목 없는 메모/);
  assert.equal(parent.querySelector('[data-draft-id]').textContent, "제목 없는 메모");
  assert.match(document.title, /제목 없는 메모/);
  click(parent, '[data-action="edit-draft"]'); const dialog = parent.querySelector('[data-draft-dialog]');
  const title = dialog.querySelector('[name="draft-title"]'); assert.equal(title.value, ""); assert.equal(title.required, false);
  dialog.querySelector('[name="draft-category"]').value = "archive"; dialog.close("apply"); await settle();
  assert.equal(calls.find((c: any) => c.name === "draft_update").args.title, ""); assert.equal(view.state.doc.length, 0);
  assert.match(parent.querySelector('[data-draft-category]').textContent, /제목 없는 메모 · 보관/);
  view.dispatch({ changes: { from: 0, insert: "미저장" } });
  click(parent, '.desktop-tabs .desktop-tab:last-child button:last-child'); await settle();
  assert.match(parent.querySelector('#desktop-confirm-message').textContent, /제목 없는 메모/);
  parent.querySelector('dialog[aria-labelledby="desktop-confirm-title"]').close("cancel"); await settle();
}));

test("THEME 설정 18개 선택·취소/실패 보존·성공 뒤만 앱/CM 테마 적용", { skip: !helper }, () => fixture(async ({ parent, view, calls, resolve, reject }: any) => {
  const { THEMES } = await import("./themes.ts"); const doc = view.state.doc;
  view.dispatch({ changes: { from: 7, insert: "!" } }); const edited = view.state.doc;
  click(parent, '[data-action="preferences"]'); const dialog = parent.querySelector('.desktop-preferences-dialog');
  const select = dialog.querySelector('[name="appThemeId"]'); assert.equal(select.options.length, 18);
  select.value = THEMES[1].id; click(dialog, '[data-pref-action="cancel"]'); await settle();
  assert.equal(parent.querySelector('.nw-desktop').dataset.appTheme, "noteweave");
  click(parent, '[data-action="preferences"]'); select.value = THEMES[1].id;
  dialog.querySelector('form').dispatchEvent(new dom.window.Event("submit", { cancelable: true })); await settle();
  reject("io: 테마 설정 실패"); await settle(); assert.equal(parent.querySelector('.nw-desktop').dataset.appTheme, "noteweave"); assert.strictEqual(view.state.doc, edited);
  dialog.querySelector('form').dispatchEvent(new dom.window.Event("submit", { cancelable: true })); await settle();
  const request = calls.filter((c: any) => c.name === "preferences_save").at(-1).args;
  resolve({ revision: "theme-saved", preferences: request.preferences }); await settle();
  assert.equal(parent.querySelector('.nw-desktop').dataset.appTheme, THEMES[1].id); assert.strictEqual(view.state.doc, edited);
  assert.equal(parent.querySelector('[data-label="save-status"]').textContent, "저장 필요");
  assert.equal(parent.querySelector('.nw-desktop').style.getPropertyValue('--app-background'), THEMES[1].semantic.background);
}));

test("편집기 서체·들여쓰기 미리보기, 취소와 저장은 읽기 서체 및 본문과 독립적이야", { skip: !helper }, () => fixture(async ({ parent, view, calls, resolve }: any) => {
  const doc = view.state.doc;
  const font = () => getComputedStyle(view.contentDOM).fontFamily;
  const gutter = () => getComputedStyle(view.dom.querySelector(".cm-gutters")).fontFamily;
  const choose = (field: HTMLSelectElement, value: string) => {
    field.value = value;
    field.dispatchEvent(new window.Event("change", { bubbles: true }));
  };
  const dialog = parent.querySelector(".desktop-preferences-dialog");
  const editorFont = dialog.querySelector('[name="editorFont"]');
  const indentSize = dialog.querySelector('[name="indentSize"]');
  const readerFont = dialog.querySelector('[name="readerFont"]');
  const readerContent = parent.querySelector(".nw-reader-content");
  click(parent, '[data-action="preferences"]'); await settle();
  assert.equal(editorFont.getAttribute("aria-label"), "편집기 서체");
  assert.equal(readerFont.getAttribute("aria-label"), "읽기 서체");
  assert.equal(editorFont.value, "monospace"); assert.equal(indentSize.value, "4");
  assert.match(font(), /monospace/);
  choose(readerFont, "serif");
  choose(editorFont, "IBM Plex Sans KR"); choose(indentSize, "2");
  assert.match(font(), /IBM Plex Sans KR/); assert.equal(gutter(), font());
  assert.match(readerContent.style.fontFamily, /serif/); assert.equal(view.state.tabSize, 2);
  assert.strictEqual(view.state.doc, doc);
  click(dialog, '[data-pref-action="cancel"]'); await settle();
  assert.equal(editorFont.value, "monospace"); assert.match(font(), /^ui-monospace, Menlo, monospace$/);
  assert.equal(readerFont.value, "system"); assert.equal(view.state.tabSize, 4);
  assert.equal(calls.some((call: any) => call.name === "preferences_save"), false);
  click(parent, '[data-action="preferences"]');
  choose(editorFont, "IBM Plex Sans KR"); choose(indentSize, "2");
  dialog.querySelector("form").dispatchEvent(new window.Event("submit", { cancelable: true })); await settle();
  const request = calls.find((call: any) => call.name === "preferences_save").args;
  assert.equal(request.preferences.editorFont, "IBM Plex Sans KR");
  assert.equal(request.preferences.indentSize, 2); assert.equal(request.preferences.readerFont, "system");
  resolve({ revision: "font-indent-saved", preferences: request.preferences }); await settle();
  assert.equal(dialog.open, false);
  assert.match(font(), /IBM Plex Sans KR/); assert.equal(gutter(), font());
  assert.equal(view.state.tabSize, 2); assert.strictEqual(view.state.doc, doc);
  assert.equal(calls.filter((call: any) => call.name === "display_font_families").length, 1);
}, false, false, false, { fontFamilies: [{ family: "IBM Plex Sans KR", label: "IBM Plex Sans KR" }] }));

test("탭 단축키는 순환·번호 선택과 문서 상태를 보존하고 IME·대화상자에 양보해", { skip: !helper }, () => fixture(async ({ parent, view, pick }: any) => {
  const current = () => parent.querySelector('.desktop-tabs [aria-current="true"]').textContent;
  const key = (key: string, options: KeyboardEventInit = {}) => {
    const event = new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
    view.contentDOM.dispatchEvent(event); return event;
  };
  view.dispatch({ changes: { from: 7, insert: "!" }, selection: { anchor: 4 } });
  const edited = view.state.doc;
  for (let tab = 2; tab <= 10; tab++) {
    pick(`tab-${tab}`, `tab-${tab}.txt`, `text ${tab}`);
    click(parent, '[data-action="open"]'); await settle();
  }
  assert.match(current(), /tab-10/);
  assert.equal(key("Tab", { ctrlKey: true }).defaultPrevented, true); await settle();
  assert.match(current(), /case\.md/); assert.strictEqual(view.state.doc, edited);
  assert.equal(view.state.selection.main.head, 4);
  assert.equal(key("Tab", { ctrlKey: true, shiftKey: true }).defaultPrevented, true); await settle();
  assert.match(current(), /tab-10/);
  key("{", { metaKey: true, shiftKey: true, code: "BracketLeft" }); await settle(); assert.match(current(), /tab-9/);
  key("}", { metaKey: true, shiftKey: true, code: "BracketRight" }); await settle(); assert.match(current(), /tab-10/);
  for (let tab = 2; tab <= 8; tab++) {
    key(String(tab), { metaKey: true }); await settle(); assert.match(current(), new RegExp(`tab-${tab}`));
  }
  key("9", { metaKey: true }); await settle(); assert.match(current(), /tab-10/);
  key("2", { ctrlKey: true, code: "Digit2" }); await settle(); assert.match(current(), /tab-2/); // Ctrl+숫자도 같은 탭 선택
  key("9", { ctrlKey: true, code: "Digit9" }); await settle(); assert.match(current(), /tab-10/);
  view.contentDOM.dispatchEvent(new window.CompositionEvent("compositionstart", { bubbles: true }));
  assert.equal(key("1", { metaKey: true }).defaultPrevented, false);
  view.contentDOM.dispatchEvent(new window.CompositionEvent("compositionend", { bubbles: true }));
  assert.equal(key("Tab", { ctrlKey: true, keyCode: 229 }).defaultPrevented, false);
  assert.equal(key("1", { metaKey: true, isComposing: true }).defaultPrevented, false);
  click(parent, '[data-action="preferences"]');
  assert.equal(key("1", { metaKey: true }).defaultPrevented, false);
  click(parent, '[data-pref-action="cancel"]'); await settle();
  assert.match(current(), /tab-10/);
  key("1", { metaKey: true }); await settle(); assert.strictEqual(view.state.doc, edited);
  assert.equal(view.state.selection.main.head, 4);
  assert.ok(parent.querySelector('.desktop-tabs [data-dirty] [aria-current="true"] > .desktop-tab-dot'));
  assert.match(parent.querySelector('.desktop-tabs [aria-current="true"]').getAttribute("aria-label"), /미저장/);
  const { undo } = await import("@codemirror/commands");
  assert.equal(undo(view), true); assert.equal(view.state.doc.toString(), "# Title");
  assert.equal(key("Tab", { keyCode: 9 }).defaultPrevented, true); assert.match(current(), /case\.md/);
  assert.match(view.state.doc.toString(), / {4}/);
}));

test("RETRY clean CmdS는 저장/ack를 재전송하지 않고 기존 정리 경고를 보존해", { skip: !helper }, () => fixture(async ({ parent, view, calls, resolveDocument, failAck }: any) => {
  view.dispatch({ changes: { from: 7, insert: "!" } }); failAck("ack: 합성 정리 실패");
  click(parent, '[data-action="save"]'); await settle(); const request = calls.find((c: any) => c.name === "desktop_save_begin").args.request;
  resolveDocument({ requestId: request.requestId, revision: "saved", savedBufferVersion: request.bufferVersion, bytes: 8 }); await settle();
  const warning = parent.querySelector('[data-label="save-warning"]').textContent;
  document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true, cancelable: true })); await settle();
  assert.equal(calls.filter((c: any) => c.name === "desktop_save_begin").length, 1); assert.equal(calls.filter((c: any) => c.name === "desktop_save_ack").length, 1);
  assert.equal(parent.querySelector('[data-label="save-warning"]').textContent, warning);
  assert.equal(parent.querySelector('[data-label="message"]').textContent, "저장할 변경 사항 없음");
}));
const readConflict = { kind: "conflict", message: "읽는 동안 파일이 바뀌었어요. 다시 열어 주세요 (stamp=false digest=true bom=true length=true descriptor=true target=true" };
test("RETRY 작은 conflict는 새 header/전체 EOF로 한번만 재읽고 이전 부분본문을 버려", { skip: !helper }, () => fixture(async ({ parent, view, calls, pick, planRead, retry }: any) => {
  view.dispatch({ changes: { from: 7, insert: "!" } }); const old = view.state.doc;
  pick("retry-doc", "retry.txt", "unused");
  planRead("read-retry-doc", [{ text: "폐기할 부분", done: false }, { error: readConflict }]);
  retry({ documentId: "retry-doc", readId: "retry-2", name: "retry.txt", path: "/synthetic/retry.txt", bytes: 8, bom: true });
  planRead("retry-2", [{ text: "new\r\n", done: false }, { text: "", done: true, metadata: { documentId: "retry-doc", revision: "new-revision", bytes: 8, bom: true } }]);
  click(parent, '[data-action="open"]'); await settle();
  assert.equal(view.state.doc.toString(), "new\n"); assert.equal(calls.filter((c: any) => c.name === "desktop_retry_read").length, 1);
  assert.equal(calls.some((c: any) => c.name === "desktop_release" && c.args.documentId === "retry-doc"), false);
  click(parent, '.desktop-tabs .desktop-tab:first-child button'); await settle(); assert.strictEqual(view.state.doc, old);
  const { undo } = await import("@codemirror/commands"); assert.equal(undo(view), true); assert.equal(view.state.doc.toString(), "# Title");
}));
test("RETRY 재실패/새큰ticket/비conflict는 기존 dirty와 Undo를 유지하고 추가재시도하지 않아", { skip: !helper }, () => fixture(async ({ parent, view, calls, pick, planRead, retry }: any) => {
  view.dispatch({ changes: { from: 7, insert: "!" } }); const old = view.state.doc;
  for (const mode of ["again", "large", "original-large", "no-flags", "encoding", "io", "budget", "cancelled", "protocol"] ) {
    const id = `failed-${mode}`; pick(id, `${mode}.txt`, "unused", `/synthetic/${mode}.txt`, mode === "original-large" ? 9 * 1024 * 1024 : undefined);
    planRead(`read-${id}`, [{ error: ["encoding", "io", "budget", "cancelled", "protocol"].includes(mode) ? { kind: mode, message: "합성 읽기 오류" } : mode === "no-flags" ? { kind: "conflict", message: "읽는 동안 파일이 바뀌었어요" } : readConflict }]);
    retry({ documentId: id, readId: `retry-${id}`, name: `${mode}.txt`, path: `/synthetic/${mode}.txt`, bytes: mode === "large" ? 8 * 1024 * 1024 + 1 : 2, bom: false });
    planRead(`retry-${id}`, [{ error: readConflict }]);
    click(parent, '[data-action="open"]'); await settle(); assert.strictEqual(view.state.doc, old);
    assert.equal(calls.filter((c: any) => c.name === "desktop_release" && c.args.documentId === id).length, 1);
  }
  assert.equal(calls.filter((c: any) => c.name === "desktop_retry_read").length, 2);
  assert.equal(calls.some((c: any) => c.name === "desktop_read_chunk" && c.args.readId === "retry-failed-large"), false);
  assert.ok(calls.some((c: any) => c.name === "desktop_cancel_read" && c.args.readId === "retry-failed-large"));
  const { undo } = await import("@codemirror/commands"); assert.equal(undo(view), true); assert.equal(view.state.doc.toString(), "# Title");
}));



test("EXPORT picker 취소는 원본·dirty·Undo에 영향이 없어", { skip: !helper }, () => fixture(async ({ parent, view, calls }: any) => {
  view.dispatch({ changes: { from: 7, insert: "!" } }); const doc = view.state.doc, selection = view.state.selection;
  click(parent, '[data-action="export"]'); await settle(); assert.strictEqual(view.state.doc, doc); assert.deepEqual(view.state.selection, selection);
  assert.equal(calls.some((c: any) => c.name === "desktop_export_begin" || c.name === "desktop_export_ack"), false);
  assert.equal(parent.querySelector('[data-label="save-status"]').textContent, "저장 필요");
}));
const copySaved = (request: any, ticket: any = null, overrides: any = {}) => ({ requestId: request.requestId, savedBufferVersion: request.bufferVersion, bytes: request.expectedUtf16Length, targetName: "copy.md", targetPath: "/synthetic/copy.md", ticket, openError: null, warning: null, ...overrides });
test("EXPORT 고정snapshot/추가입력·ack경고·openError는 원본 저장과 분리해", { skip: !helper }, () => fixture(async ({ parent, view, calls, exportPick, resolveExport, exportAckFailure }: any) => {
  view.dispatch({ changes: { from: 7, insert: "!" } }); exportPick({ requestId: "copy-1", targetName: "copy.md", targetPath: "/synthetic/copy.md" });
  exportAckFailure("ack: 합성 정리 실패"); click(parent, '[data-action="export"]'); await settle();
  const request = calls.find((c: any) => c.name === "desktop_export_begin").args.request;
  view.dispatch({ changes: { from: 8, insert: "?" } }); resolveExport(copySaved(request, null, { warning: "합성 정리 안내", openError: "자동 열기 실패" })); await settle();
  assert.equal(view.state.doc.toString(), "# Title!?"); assert.equal(parent.querySelector('[data-label="save-status"]').textContent, "저장 필요");
  assert.equal(calls.filter((c: any) => c.name === "desktop_export_chunk").map((c: any) => c.args.text).join(""), "# Title!");
  assert.deepEqual(calls.find((c: any) => c.name === "desktop_export_ack").args, { documentId: "doc-1", requestId: "copy-1", savedBufferVersion: request.bufferVersion });
  assert.equal(calls.some((c: any) => c.name === "desktop_export_cancel" || c.name === "desktop_save_begin"), false);
  assert.match(parent.querySelector('[data-label="message"]').textContent, /저장 성공.*자동 열기 실패.*정리 경고/);
  assert.equal(parent.querySelector('[data-label="save-error"]').textContent, "");
}));
test("EXPORT 성공 파일은 별도 탭이고 원본 binding/dirty/Undo를 유지해", { skip: !helper }, () => fixture(async ({ parent, view, calls, exportPick, resolveExport, pick }: any) => {
  view.dispatch({ changes: { from: 7, insert: "!" } }); const original = view.state.doc;
  exportPick({ requestId: "copy-open", targetName: "copy.md", targetPath: "/synthetic/copy.md" }); pick("copy-doc", "copy.md", "# Title!");
  click(parent, '[data-action="export"]'); await settle(); const request = calls.find((c: any) => c.name === "desktop_export_begin").args.request;
  resolveExport(copySaved(request, { documentId: "copy-doc", readId: "read-copy-doc", name: "copy.md", path: "/synthetic/copy.md", bytes: 8, bom: false })); await settle();
  assert.equal(parent.querySelectorAll('.desktop-tabs .desktop-tab').length, 2); assert.equal(parent.querySelector('[data-label="save-status"]').textContent, "저장됨");
  click(parent, '.desktop-tabs .desktop-tab:first-child button'); await settle(); assert.strictEqual(view.state.doc, original);
  assert.equal(parent.querySelector('[data-label="path"]').textContent, "/synthetic/case.md"); assert.equal(parent.querySelector('[data-label="save-status"]').textContent, "저장 필요");
  const { undo } = await import("@codemirror/commands"); assert.equal(undo(view), true); assert.equal(view.state.doc.toString(), "# Title");
}));
test("EXPORT 부분전송 취소는 원본을 유지하고 수신 요청을 취소해", { skip: !helper }, () => fixture(async ({ parent, view, calls, exportPick, holdExportChunk, resumeExportChunk, resolveExport }: any) => {
  view.dispatch({ changes: { from: 7, insert: "!" } }); const original = view.state.doc;
  exportPick({ requestId: "copy-cancel", targetName: "copy.md", targetPath: "/synthetic/copy.md" }); holdExportChunk();
  click(parent, '[data-action="export"]'); await settle(); click(parent, '[data-action="cancel-export"]'); resumeExportChunk(); await settle();
  assert.strictEqual(view.state.doc, original); assert.equal(calls.filter((c: any) => c.name === "desktop_export_cancel").length, 1);
  assert.equal(calls.some((c: any) => c.name === "desktop_export_commit" || c.name === "desktop_export_ack"), false);
  assert.equal(parent.querySelector('[data-label="copy-error"]').textContent, ""); assert.match(parent.querySelector('[data-label="copy-notice"]').textContent, /취소했어.*그대로/);
}));
test("EXPORT 자동 열기 예산 거부는 파일 저장 성공/ack를 취소하지 않아", { skip: !helper }, () => fixture(async ({ parent, view, calls, pick, exportPick, resolveExport }: any) => {
  for (let i = 2; i <= 12; i++) { pick(`budget-${i}`, `${i}.txt`, "x"); click(parent, '[data-action="open"]'); await settle(); }
  const original = view.state.doc;
  exportPick({ requestId: "copy-budget", targetName: "copy.md", targetPath: "/synthetic/copy.md" }); click(parent, '[data-action="export"]'); await settle();
  const request = calls.find((c: any) => c.name === "desktop_export_begin").args.request;
  resolveExport(copySaved(request, { documentId: "budget-copy", readId: "budget-copy-read", name: "copy.md", path: "/synthetic/copy.md", bytes: 1, bom: false })); await settle();
  assert.strictEqual(view.state.doc, original); assert.equal(parent.querySelectorAll('.desktop-tabs .desktop-tab').length, 12);
  assert.match(parent.querySelector('[data-label="message"]').textContent, /저장 성공/); assert.match(parent.querySelector('[data-label="message"]').textContent, /자동 열기 보류/);
  assert.equal(calls.filter((c: any) => c.name === "desktop_export_ack").length, 1); assert.equal(calls.filter((c: any) => c.name === "desktop_export_cancel").length, 0);
}));

test("EXPORT 실제 실패·완료버전 불일치는 원본 dirty와 snapshot을 보존해", { skip: !helper }, () => fixture(async ({ parent, view, calls, exportPick, resolveExport, rejectExport }: any) => {
  view.dispatch({ changes: { from: 7, insert: "!" } }); const original = view.state.doc;
  for (const mode of ["io", "version"]) {
    exportPick({ requestId: `copy-${mode}`, targetName: "copy.md", targetPath: "/synthetic/copy.md" }); click(parent, '[data-action="export"]'); await settle();
    const request = calls.filter((c: any) => c.name === "desktop_export_begin").at(-1).args.request;
    if (mode === "io") rejectExport("io: 합성 쓰기 실패"); else resolveExport(copySaved(request, null, { savedBufferVersion: request.bufferVersion + 1 }));
    await settle(); assert.strictEqual(view.state.doc, original); assert.match(parent.querySelector('[data-label="copy-error"]').textContent, /편집 중인 내용은 그대로/);
    assert.equal(parent.querySelector('[data-label="save-status"]').textContent, "저장 필요"); assert.equal(parent.querySelector('[data-label="save-error"]').textContent, "");
  }
  assert.equal(calls.filter((c: any) => c.name === "desktop_export_cancel").length, 2); assert.equal(calls.filter((c: any) => c.name === "desktop_export_ack").length, 0);
}));
const storedPosition = { anchor: 2, head: 2, scrollTop: 25, scrollLeft: 4, readerTop: 20, readerOn: true };
const recentRecord = (id: string, name: string, path: string, position = storedPosition) => ({ recentId: id, name, path, updatedAtMs: 1, revision: "recent-revision", position });
test("RECENTS 중복 dirty 탭은 예전 위치로 덮지 않고 같은 binding은 해제하지 않아", { skip: !helper }, () => fixture(async ({ parent, view, calls, addRecent }: any) => {
  view.dispatch({ changes: { from: 7, insert: "!" }, selection: { anchor: 8 } }); view.scrollDOM.scrollTop = 37;
  const original = view.state.doc, selection = view.state.selection;
  for (const id of ["recent-new-binding", "doc-1"]) {
    const record = recentRecord(`recent-${id}`, "case.md", "/synthetic/case.md");
    addRecent(record, { documentId: id, readId: `recent-read-${id}`, name: "case.md", path: record.path, bytes: 7, bom: false }, "# Title");
    click(parent, '[data-action="refresh-recents"]'); await settle(); click(parent, `[data-recent-id="${record.recentId}"]`); await settle();
    assert.strictEqual(view.state.doc, original); assert.deepEqual(view.state.selection, selection); assert.equal(view.scrollDOM.scrollTop, 37);
    assert.equal(parent.querySelector('[data-action="reader"]').checked, false);
  }
  assert.equal(calls.some((c: any) => c.name === "desktop_release" && c.args.documentId === "doc-1"), false);
  assert.equal(calls.filter((c: any) => c.name === "recents_open").length, 2);
  assert.equal(parent.querySelectorAll('.desktop-tabs .desktop-tab').length, 1); assert.equal(parent.querySelector('[data-label="save-status"]').textContent, "저장 필요");
}));
test("RECENTS EOF 성공 뒤만 clamp/Reader 위치를 복원하고 원래 탭 상태를 보존해", { skip: !helper }, () => fixture(async ({ parent, view, calls, addRecent }: any) => {
  view.dispatch({ changes: { from: 7, insert: "!" }, selection: { anchor: 8 } }); const original = view.state.doc;
  const record = recentRecord("reopen", "reopen.md", "/synthetic/reopen.md", { ...storedPosition, anchor: 9999, head: -5, scrollTop: -7 });
  addRecent(record, { documentId: "reopen", readId: "read-reopen", name: record.name, path: record.path, bytes: 10, bom: false }, "# New\ntext");
  click(parent, '[data-action="refresh-recents"]'); await settle(); click(parent, '[data-recent-id="reopen"]'); await settle();
  assert.deepEqual({ anchor: view.state.selection.main.anchor, head: view.state.selection.main.head }, { anchor: 10, head: 0 });
  assert.equal(parent.querySelector('[data-action="reader"]').checked, true); assert.equal(parent.querySelector('.nw-reader').scrollTop, 20);
  assert.match(parent.querySelector('[data-label="message"]').textContent, /범위/);
  assert.equal(calls.filter((c: any) => c.name === "desktop_read_chunk" && c.args.documentId === "reopen").length, 1);
  click(parent, '.desktop-tabs .desktop-tab:first-child button'); await settle(); assert.strictEqual(view.state.doc, original); assert.equal(view.state.selection.main.head, 8);
}));
test("RECENTS 위치기록 실패/유휴 dedupe는 본문 저장 오류와 분리하고 내메모를 기록하지 않아", { skip: !helper }, () => fixture(async ({ parent, view, calls, failRecent }: any) => {
  failRecent("io: 합성 위치 기록 실패"); view.dispatch({ selection: { anchor: 3 } });
  await new Promise(resolve => setTimeout(resolve, 2100));
  assert.match(parent.querySelector('[data-label="position-warning"]').textContent, /위치 기록 실패/);
  assert.equal(parent.querySelector('[data-label="save-error"]').textContent, ""); assert.equal(parent.querySelector('[data-label="save-status"]').textContent, "저장됨");
  failRecent(null); view.dispatch({ selection: { anchor: 4 } }); await new Promise(resolve => setTimeout(resolve, 2100));
  const count = calls.filter((c: any) => c.name === "recents_record").length;
  view.dispatch({ selection: { anchor: 4 } }); await new Promise(resolve => setTimeout(resolve, 2100));
  assert.equal(calls.filter((c: any) => c.name === "recents_record").length, count); assert.equal(parent.querySelector('[data-label="position-warning"]').textContent, "");
  const request = calls.filter((c: any) => c.name === "recents_record").at(-1).args; assert.deepEqual(Object.keys(request).sort(), ["documentId", "position", "revision"]);
  await openLegacyDocument(parent); view.dispatch({ selection: { anchor: 0 } });
  await new Promise(resolve => setTimeout(resolve, 2100));
  assert.equal(calls.some((c: any) => c.name === "recents_record" && c.args.documentId === "draft-1"), false);
}));
test("RECENTS 오래된 목록 응답은 새 위치기록 결과를 덮지 않고 지우기는 원본과 무관해", { skip: !helper }, () => fixture(async ({ parent, view, calls, holdRecentList, resolveRecentList }: any) => {
  holdRecentList(); click(parent, '[data-action="refresh-recents"]'); await settle();
  view.dispatch({ selection: { anchor: 4 } }); await new Promise(resolve => setTimeout(resolve, 2100));
  assert.ok(parent.querySelector('[data-recent-id="recent-doc-1"]'));
  resolveRecentList([]); await settle(); assert.ok(parent.querySelector('[data-recent-id="recent-doc-1"]'));
  const doc = view.state.doc; click(parent, '[data-action="clear-recents"]'); parent.querySelector('[data-clear-recents-dialog]').close("clear"); await settle();
  assert.equal(parent.querySelectorAll('[data-recent-id]').length, 0); assert.strictEqual(view.state.doc, doc);
  assert.equal(calls.filter((c: any) => c.name === "recents_clear").length, 1); assert.equal(calls.some((c: any) => c.name === "desktop_release"), false);
}));
test("RECENTS 초기 목록 IPC 실패는 편집 시작을 막지 않아", { skip: !helper }, () => fixture(async ({ parent, view, failRecentList }: any) => {
  assert.equal(view.state.doc.toString(), "# Title"); assert.match(parent.querySelector('[data-recent-notice]').textContent, /초기 최근 목록 실패/);
  failRecentList(null); click(parent, '[data-action="refresh-recents"]'); await settle(); assert.match(parent.querySelector('[data-recent-notice]').textContent, /^(아직 연 파일이 없어|64개까지 보여요)/);
}, false, false, true));

test("EXPORT cancel_preserved는 실패 대신 부분 자료 보존 안내로 보여", { skip: !helper }, () => fixture(async ({ parent, view, exportPick, holdExportChunk, resumeExportChunk, exportCancelFailure }: any) => {
  view.dispatch({ changes: { from: 7, insert: "!" } }); const original = view.state.doc;
  exportPick({ requestId: "preserved", targetName: "copy.md", targetPath: "/synthetic/copy.md" }); holdExportChunk();
  exportCancelFailure({ kind: "cancel_preserved", message: "합성 부분 cache를 보존했어" });
  click(parent, '[data-action="export"]'); await settle(); click(parent, '[data-action="cancel-export"]'); resumeExportChunk(); await settle();
  assert.strictEqual(view.state.doc, original); assert.equal(parent.querySelector('[data-label="copy-error"]').textContent, "");
  assert.match(parent.querySelector('[data-label="copy-notice"]').textContent, /부분 자료 보존 안내/); assert.equal(parent.querySelector('[data-label="save-error"]').textContent, "");
}));
test("RECENTS 목록 오류에서도 명시 비우기 취소/확인이 가능하고 원본을 유지해", { skip: !helper }, () => fixture(async ({ parent, view, calls, failRecentList }: any) => {
  const doc = view.state.doc; assert.match(parent.querySelector('[data-recent-notice]').textContent, /원본.*삭제하지 않아/);
  const clear = parent.querySelector('[data-action="clear-recents"]'); assert.equal(clear.disabled, false);
  clear.click(); parent.querySelector('[data-clear-recents-dialog]').close("cancel"); await settle(); assert.equal(calls.filter((c: any) => c.name === "recents_clear").length, 0);
  failRecentList(null); clear.click(); parent.querySelector('[data-clear-recents-dialog]').close("clear"); await settle();
  assert.equal(calls.filter((c: any) => c.name === "recents_clear").length, 1); assert.strictEqual(view.state.doc, doc);
}, false, false, true));
test("RECENTS 최대64 표시와 단일 기록 제거는 원본을 해제하지 않아", { skip: !helper }, () => fixture(async ({ parent, view, calls, addRecent }: any) => {
  for (let i = 0; i < 65; i++) { const r = recentRecord(`r${i}`, `${i}.txt`, `/synthetic/${i}.txt`); addRecent(r, { documentId: `r${i}`, readId: `r${i}`, name: r.name, path: r.path, bytes: 1, bom: false }, "x"); }
  click(parent, '[data-action="refresh-recents"]'); await settle(); const doc = view.state.doc;
  assert.equal(parent.querySelectorAll('[data-recent-id]').length, 64); click(parent, '[data-recent-forget="r0"]'); await settle();
  assert.equal(parent.querySelector('[data-recent-id="r0"]'), null); assert.ok(parent.querySelector('[data-recent-id="r64"]'));
  assert.equal(calls.filter((c: any) => c.name === "recents_forget").length, 1); assert.strictEqual(view.state.doc, doc); assert.equal(calls.some((c: any) => c.name === "desktop_release"), false);
}));

test("RECENTS 비우기는 진행중 기록을 기다리고 이전 요청/입력이 목록을 되살리지 않아", { skip: !helper }, () => fixture(async ({ parent, view, calls, holdRecent, resolveRecent }: any) => {
  holdRecent(); view.dispatch({ selection: { anchor: 2 } }); await new Promise(resolve => setTimeout(resolve, 2100));
  const request = calls.find((c: any) => c.name === "recents_record").args;
  click(parent, '[data-action="clear-recents"]'); parent.querySelector('[data-clear-recents-dialog]').close("clear"); await settle();
  assert.equal(calls.filter((c: any) => c.name === "recents_clear").length, 0);
  view.dispatch({ selection: { anchor: 5 } });
  resolveRecent({ recentId: "pending", name: "case.md", path: "/synthetic/case.md", updatedAtMs: 1, revision: request.revision, position: request.position }); await settle();
  assert.equal(calls.filter((c: any) => c.name === "recents_clear").length, 1);
  await new Promise(resolve => setTimeout(resolve, 2100));
  assert.equal(calls.filter((c: any) => c.name === "recents_record").length, 1); assert.equal(parent.querySelectorAll('[data-recent-id]').length, 0);
  assert.equal(view.state.selection.main.head, 5);
}));

const recoveryRecord = (id = "old-recovery", version = 10) => ({ recoveryId: id, sourceName: "lost.md", sourcePath: "/synthetic/deleted/lost.md", sourceRevision: "source-before-delete", editSessionId: "previous-editor", bufferVersion: version, bytes: 9, updatedAtMs: 1000 });
test("RECOVERY 유휴5초는 고정 snapshot만 별도로 기록하고 원본 dirty/추가입력을 보존해", { skip: !helper }, () => fixture(async ({ parent, view, calls, holdRecoveryCommit, resolveRecovery, failRecoveryAck }: any) => {
  holdRecoveryCommit(); failRecoveryAck("ack: 복구 정리 경고");
  view.dispatch({ changes: { from: 7, insert: "!" } });
  assert.equal(calls.filter((c: any) => c.name === "recovery_begin").length, 0);
  await new Promise(resolve => setTimeout(resolve, 5100));
  const request = calls.find((c: any) => c.name === "recovery_begin").args.request;
  assert.equal(request.documentId, "doc-1"); assert.equal(request.sourceRevision, "doc-revision");
  view.dispatch({ changes: { from: 8, insert: "?" } }); resolveRecovery(request); await settle();
  assert.equal(view.state.doc.toString(), "# Title!?"); assert.equal(parent.querySelector('[data-label="save-status"]').textContent, "저장 필요");
  assert.match(parent.querySelector('[data-recovery-status]').textContent, /추가 기록 필요/);
  assert.match(parent.querySelector('[data-recovery-warning]').textContent, /성공.*정리 경고/); assert.equal(parent.querySelector('[data-label="save-error"]').textContent, "");
  assert.equal(calls.filter((c: any) => c.name === "recovery_chunk").map((c: any) => c.args.text).join(""), "# Title!");
  assert.equal(calls.some((c: any) => c.name === "desktop_save_begin"), false);
}));
test("RECOVERY 두 외부 세션 timer와 과거 version 응답은 현재 탭/마지막 정상 복구를 덮지 않아", { skip: !helper }, () => fixture(async ({ parent, view, calls, pick, holdRecoveryCommit, resolveRecovery }: any) => {
  holdRecoveryCommit(); view.dispatch({ changes: { from: 7, insert: "A" } });
  pick("second-recovery", "second.md", "# second"); click(parent, '[data-action="open"]'); await settle(); view.dispatch({ changes: { from: 8, insert: "B" } }); const second = view.state.doc;
  await new Promise(resolve => setTimeout(resolve, 5100)); let requests = calls.filter((c: any) => c.name === "recovery_begin");
  assert.equal(requests.length, 1); assert.equal(requests[0].args.request.documentId, "doc-1"); assert.strictEqual(view.state.doc, second);
  resolveRecovery(requests[0].args.request); await new Promise(resolve => setTimeout(resolve, 350));
  requests = calls.filter((c: any) => c.name === "recovery_begin"); assert.equal(requests.length, 2); const request = requests[1].args.request; assert.equal(request.documentId, "second-recovery");
  resolveRecovery(request, { storedBufferVersion: request.bufferVersion - 1 }); await settle(); assert.strictEqual(view.state.doc, second);
  assert.match(parent.querySelector('[data-recovery-error]').textContent, /완료 응답/); assert.equal(parent.querySelectorAll('[data-recovery-open]').length, 1);
  assert.equal(parent.querySelector('[data-label="save-status"]').textContent, "저장 필요");
}));
test("RECOVERY snapshot은 원본 삭제와 무관한 별도 탭이고 중복 dirty·CmdS 새 family·최근 제외를 지켜", { skip: !helper }, () => fixture(async ({ parent, view, calls, addRecovery }: any) => {
  addRecovery(recoveryRecord(), "# restored"); click(parent, '[data-action="refresh-recovery"]'); await settle(); click(parent, '[data-recovery-open="old-recovery"]'); await settle();
  assert.equal(view.state.doc.toString(), "# restored"); assert.match(parent.querySelector('[data-label="path"]').textContent, /deleted\/lost.md.*별도 복구/);
  view.dispatch({ changes: { from: 10, insert: "!" } }); const recovered = view.state.doc;
  click(parent, '[data-recovery-open="old-recovery"]'); await settle(); assert.strictEqual(view.state.doc, recovered); assert.equal(parent.querySelectorAll('.desktop-tabs .desktop-tab').length, 2);
  document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true, cancelable: true })); await settle();
  const request = calls.find((c: any) => c.name === "recovery_begin").args.request;
  assert.notEqual(request.editSessionId, "previous-editor"); assert.equal(request.sourceRevision, "source-before-delete"); assert.equal("sourcePath" in request, false);
  assert.equal(calls.filter((c: any) => c.name === "desktop_save_begin").length, 0); assert.equal(parent.querySelector('[data-label="save-status"]').textContent, "복구 사본 기록됨");
  click(parent, '.desktop-tabs .desktop-tab:first-child button'); await settle();
  assert.equal(calls.some((c: any) => c.name === "recents_record" && c.args.documentId === "recovery-old-recovery"), false);
  assert.equal(parent.querySelectorAll('[data-recovery-open]').length, 2, "이전 세션 기록을 자동 삭제하면 안 돼");
}));
test("RECOVERY 자동 기록 중 원본 Save는 chunk 경계 취소 후 진행하고 원본 오류와 분리해", { skip: !helper }, () => fixture(async ({ parent, view, calls, holdRecoveryChunk, resumeRecoveryChunk, resolveDocument }: any) => {
  holdRecoveryChunk(); view.dispatch({ changes: { from: 7, insert: "!" } }); await new Promise(resolve => setTimeout(resolve, 5100));
  click(parent, '[data-action="save"]'); await settle(); assert.equal(calls.filter((c: any) => c.name === "desktop_save_begin").length, 0);
  resumeRecoveryChunk(); await settle(); const request = calls.find((c: any) => c.name === "desktop_save_begin").args.request;
  resolveDocument({ requestId: request.requestId, savedBufferVersion: request.bufferVersion, revision: "source-saved", bytes: 8 }); await settle();
  assert.equal(calls.filter((c: any) => c.name === "recovery_cancel").length, 1); assert.equal(calls.filter((c: any) => c.name === "recovery_commit").length, 0);
  assert.equal(parent.querySelector('[data-label="save-status"]').textContent, "저장됨"); assert.equal(parent.querySelector('[data-label="save-error"]').textContent, "");
}));
test("RECOVERY 목록 실패/명시삭제 취소·stale은 원본/버퍼·정상 기록을 유지해", { skip: !helper }, () => fixture(async ({ parent, view, calls, addRecovery, changeRecovery, failRecoveryList }: any) => {
  addRecovery(recoveryRecord(), "# restored"); click(parent, '[data-action="refresh-recovery"]'); await settle(); const original = view.state.doc;
  failRecoveryList("io: 복구 목록 손상"); click(parent, '[data-action="refresh-recovery"]'); await settle(); assert.match(parent.querySelector('[data-recovery-notice]').textContent, /원본에 대신 저장하지 않아/);
  failRecoveryList(null); click(parent, '[data-action="refresh-recovery"]'); await settle(); click(parent, '[data-recovery-discard="old-recovery"]');
  parent.querySelector('[data-discard-recovery-dialog]').close("cancel"); await settle(); assert.equal(calls.filter((c: any) => c.name === "recovery_discard").length, 0);
  click(parent, '[data-recovery-discard="old-recovery"]'); changeRecovery(recoveryRecord("old-recovery", 11)); parent.querySelector('[data-discard-recovery-dialog]').close("discard"); await settle();
  assert.equal(calls.find((c: any) => c.name === "recovery_discard").args.expectedBufferVersion, 10); assert.strictEqual(view.state.doc, original);
  assert.ok(parent.querySelector('[data-recovery-open="old-recovery"]'));
}));

test("RECOVERY 예약 취소/같은 family의 버전 역전은 마지막 정상 기록을 유지해", { skip: !helper }, () => fixture(async ({ parent, view, calls, holdRecoveryCommit, resolveRecovery }: any) => {
  view.dispatch({ changes: { from: 7, insert: "!" } }); click(parent, '[data-action="cancel-recovery"]');
  await new Promise(resolve => setTimeout(resolve, 5100)); assert.equal(calls.filter((c: any) => c.name === "recovery_begin").length, 0);
  click(parent, '[data-action="store-recovery"]'); await settle(); const first = calls.find((c: any) => c.name === "recovery_begin").args.request;
  holdRecoveryCommit(); view.dispatch({ changes: { from: 8, insert: "?" } }); click(parent, '[data-action="store-recovery"]'); await settle();
  const next = calls.filter((c: any) => c.name === "recovery_begin").at(-1).args.request;
  resolveRecovery(next, { storedBufferVersion: first.bufferVersion }); await settle();
  assert.match(parent.querySelector('[data-recovery-status]').textContent, new RegExp(`마지막 기록 v${first.bufferVersion}`));
  assert.match(parent.querySelector('[data-recovery-error]').textContent, /완료 응답/); assert.equal(parent.querySelectorAll('[data-recovery-open]').length, 1);
  assert.equal(view.state.doc.toString(), "# Title!?");
}));
test("RECOVERY 삭제된 열린 snapshot 버퍼는 dirty로 남고 source DesktopSave로 보내지 않아", { skip: !helper }, () => fixture(async ({ parent, view, calls, addRecovery }: any) => {
  addRecovery(recoveryRecord(), "# restored"); click(parent, '[data-action="refresh-recovery"]'); await settle(); click(parent, '[data-recovery-open="old-recovery"]'); await settle(); const doc = view.state.doc;
  click(parent, '[data-recovery-discard="old-recovery"]'); parent.querySelector('[data-discard-recovery-dialog]').close("discard"); await settle();
  assert.strictEqual(view.state.doc, doc); assert.equal(parent.querySelector('[data-label="save-status"]').textContent, "복구 사본 기록 필요");
  assert.equal(parent.querySelector('[data-recovery-open="old-recovery"]'), null);
  assert.doesNotMatch(parent.querySelector('[data-recovery-status]').textContent, /마지막 기록 v10/);
  click(parent, '[data-action="save"]'); await settle(); assert.equal(calls.filter((c: any) => c.name === "desktop_save_begin").length, 0);
  assert.equal(calls.filter((c: any) => c.name === "recovery_begin").length, 1); assert.equal(parent.querySelector('[data-label="save-status"]').textContent, "복구 사본 기록됨");
}));
test("RECOVERY 큰 버퍼는 전체 snapshot을 보내고 반복 자동 기록을30초 정책으로 coalesce해", { skip: !helper }, () => fixture(async ({ parent, view, calls, pick }: any) => {
  const actualNow = Date.now;
  try {
    pick("large-recovery", "large.sql", "x".repeat(4 * 1024 * 1024 + 1)); click(parent, '[data-action="open"]'); await settle();
    view.dispatch({ changes: { from: view.state.doc.length, insert: "a" } }); await new Promise(resolve => setTimeout(resolve, 5100));
    const first = calls.find((c: any) => c.name === "recovery_begin").args.request;
    assert.equal(first.expectedUtf16Length, 4 * 1024 * 1024 + 2);
    assert.equal(calls.filter((c: any) => c.name === "recovery_chunk").reduce((sum: number, c: any) => sum + c.args.text.length, 0), first.expectedUtf16Length);
    view.dispatch({ changes: { from: view.state.doc.length, insert: "b" } }); await new Promise(resolve => setTimeout(resolve, 5100));
    assert.equal(calls.filter((c: any) => c.name === "recovery_begin").length, 1, "첫 유휴5초만 지났을 때 큰 버퍼를 반복 전송하면 안 돼");
    Date.now = () => actualNow() + 31000; view.dispatch({ changes: { from: view.state.doc.length, insert: "c" } }); await new Promise(resolve => setTimeout(resolve, 5100));
    assert.equal(calls.filter((c: any) => c.name === "recovery_begin").length, 2);
    assert.equal(parent.querySelector('[data-label="save-status"]').textContent, "저장 필요");
  } finally { Date.now = actualNow; }
}));

test("RECOVERY dispose 뒤 성공 응답은 다른 상태를 갱신하지 않고 요청 ack만 회수해", { skip: !helper }, () => fixture(async ({ parent, view, calls, dispose, holdRecoveryCommit, resolveRecovery }: any) => {
  holdRecoveryCommit(); view.dispatch({ changes: { from: 7, insert: "!" } }); click(parent, '[data-action="store-recovery"]'); await settle();
  const request = calls.find((c: any) => c.name === "recovery_begin").args.request;
  const badge = parent.querySelector('[data-label="save-status"]').textContent;
  dispose(); resolveRecovery(request); await settle();
  assert.equal(calls.filter((c: any) => c.name === "recovery_ack").length, 1);
  assert.equal(parent.querySelector('[data-label="save-status"]').textContent, badge); assert.equal(parent.querySelectorAll('[data-recovery-open]').length, 0);
  assert.equal(calls.filter((c: any) => c.name === "desktop_save_begin").length, 0);
}));

test("RECOVERY 영향 최근 clear 보존 결과는 사람말 안내로 분리하고 원본/복구를 유지해", { skip: !helper }, () => fixture(async ({ parent, view, setRecentClearResult }: any) => {
  const doc = view.state.doc; setRecentClearResult({ preservedPath: "/synthetic/corrupt-metadata-preserved" });
  click(parent, '[data-action="clear-recents"]'); parent.querySelector('[data-clear-recents-dialog]').close("clear"); await settle();
  assert.match(parent.querySelector('[data-label="message"]').textContent, /손상된 최근 기록.*보존.*초기화.*원본.*복구 파일.*유지/);
  assert.doesNotMatch(parent.querySelector('[data-label="message"]').textContent, /corrupt-metadata-preserved/); assert.strictEqual(view.state.doc, doc);
}));

test("RECOVERY 쓰기 실패는 마지막 정상 복구와 원본 dirty를 유지하고 원본 Save로 fallback하지 않아", { skip: !helper }, () => fixture(async ({ parent, view, calls, holdRecoveryCommit, rejectRecovery }: any) => {
  view.dispatch({ changes: { from: 7, insert: "!" } }); click(parent, '[data-action="store-recovery"]'); await settle();
  const first = calls.find((c: any) => c.name === "recovery_begin").args.request;
  holdRecoveryCommit(); view.dispatch({ changes: { from: 8, insert: "?" } }); const doc = view.state.doc;
  click(parent, '[data-action="store-recovery"]'); await settle(); rejectRecovery({ kind: "io", message: "합성 복구 쓰기 실패" }); await settle();
  assert.strictEqual(view.state.doc, doc); assert.match(parent.querySelector('[data-recovery-error]').textContent, /쓰기 실패/);
  assert.match(parent.querySelector('[data-recovery-status]').textContent, new RegExp(`마지막 기록 v${first.bufferVersion}`));
  assert.equal(parent.querySelector('[data-label="save-error"]').textContent, ""); assert.equal(parent.querySelector('[data-label="save-status"]').textContent, "저장 필요");
  assert.equal(calls.filter((c: any) => c.name === "desktop_save_begin").length, 0); assert.equal(parent.querySelectorAll('[data-recovery-open]').length, 1);
}));

test("RECOVERY 기록 중 설정은 안전 취소 뒤 열리고 초안 취소도 dirty/Undo를 보존해", { skip: !helper }, () => fixture(async ({ parent, view, calls, holdRecoveryChunk, resumeRecoveryChunk }: any) => {
  holdRecoveryChunk(); view.dispatch({ changes: { from: 7, insert: "!" } }); const doc = view.state.doc;
  await new Promise(resolve => setTimeout(resolve, 5100)); click(parent, '[data-action="preferences"]'); await settle();
  assert.equal(parent.querySelector('.desktop-preferences-dialog').open, false); resumeRecoveryChunk(); await settle();
  const settings = parent.querySelector('.desktop-preferences-dialog'); assert.equal(settings.open, true);
  click(settings, '[data-pref-action="cancel"]'); await settle(); assert.strictEqual(view.state.doc, doc);
  assert.equal(parent.querySelector('[data-label="save-status"]').textContent, "저장 필요");
  assert.equal(calls.filter((c: any) => c.name === "recovery_cancel").length, 1); assert.equal(calls.filter((c: any) => c.name === "recovery_commit").length, 0);
  const { undo } = await import("@codemirror/commands"); assert.equal(undo(view), true); assert.equal(view.state.doc.toString(), "# Title");
}));

test("RECOVERY 명시삭제 뒤 같은 bufferVersion은 새 복구 tag로만 기록하고 원본 Save tag는 유지해", { skip: !helper }, () => fixture(async ({ parent, view, calls, resolveDocument }: any) => {
  view.dispatch({ changes: { from: 7, insert: "!" } }); const doc = view.state.doc;
  click(parent, '[data-action="store-recovery"]'); await settle(); const first = calls.find((c: any) => c.name === "recovery_begin").args.request;
  const recordId = parent.querySelector('[data-recovery-discard]').dataset.recoveryDiscard;
  click(parent, `[data-recovery-discard="${recordId}"]`); parent.querySelector('[data-discard-recovery-dialog]').close("discard"); await settle();
  assert.strictEqual(view.state.doc, doc); assert.equal(parent.querySelector('[data-label="save-status"]').textContent, "저장 필요");
  assert.doesNotMatch(parent.querySelector('[data-recovery-status]').textContent, /마지막 기록/);
  click(parent, '[data-action="store-recovery"]'); await settle(); const second = calls.filter((c: any) => c.name === "recovery_begin").at(-1).args.request;
  assert.equal(second.bufferVersion, first.bufferVersion); assert.notEqual(second.editSessionId, first.editSessionId);
  click(parent, '[data-action="save"]'); await settle(); const originalSave = calls.find((c: any) => c.name === "desktop_save_begin").args.request;
  resolveDocument({ requestId: originalSave.requestId, savedBufferVersion: originalSave.bufferVersion, revision: "source-saved-tag", bytes: 8 }); await settle();
  assert.strictEqual(view.state.doc, doc); assert.equal(parent.querySelector('[data-label="save-status"]').textContent, "저장됨");
  // 저장이 확정되면 그 편집 세션의 복구 기록을 정리해.
  assert.deepEqual(calls.filter((c: any) => c.name === "recovery_settle").map((c: any) => c.args), [{ documentId: "doc-1", editSessionId: second.editSessionId, savedBufferVersion: second.bufferVersion }]);
  assert.equal(parent.querySelector('[data-recovery-discard]'), null); assert.doesNotMatch(parent.querySelector('[data-recovery-status]').textContent, /마지막 기록/);
  view.dispatch({ changes: { from: 8, insert: "?" } }); click(parent, '[data-action="save"]'); await settle();
  const nextSave = calls.filter((c: any) => c.name === "desktop_save_begin").at(-1).args.request;
  assert.equal(nextSave.editSessionId, originalSave.editSessionId); assert.equal(nextSave.expectedRevision, "source-saved-tag");
  resolveDocument({ requestId: nextSave.requestId, savedBufferVersion: nextSave.bufferVersion, revision: "source-saved-again", bytes: 9 }); await settle();
}));

test("RECOVERY Stored의 다른 source/잘못된 시각은 last-good와 현재 버전을 바꾸지 않아", { skip: !helper }, () => fixture(async ({ parent, view, calls, holdRecoveryCommit, resolveRecovery }: any) => {
  view.dispatch({ changes: { from: 7, insert: "!" } }); click(parent, '[data-action="store-recovery"]'); await settle();
  const first = calls.find((c: any) => c.name === "recovery_begin").args.request;
  holdRecoveryCommit(); view.dispatch({ changes: { from: 8, insert: "?" } }); const doc = view.state.doc;
  for (const invalid of [{ sourcePath: "/synthetic/other.md" }, { sourceName: "other.md" }, { sourceRevision: "other-revision" }, { updatedAtMs: -1 }, { updatedAtMs: 1.5 }, { updatedAtMs: Number.MAX_SAFE_INTEGER + 1 }]) {
    click(parent, '[data-action="store-recovery"]'); await settle(); const request = calls.filter((c: any) => c.name === "recovery_begin").at(-1).args.request;
    const record = { recoveryId: "invalid", sourceName: "case.md", sourcePath: "/synthetic/case.md", sourceRevision: request.sourceRevision, editSessionId: request.editSessionId, bufferVersion: request.bufferVersion, bytes: request.expectedUtf16Length, updatedAtMs: 1000, ...invalid };
    resolveRecovery(request, { record }); await settle();
    assert.strictEqual(view.state.doc, doc); assert.equal(parent.querySelectorAll('[data-recovery-open]').length, 1);
    assert.match(parent.querySelector('[data-recovery-status]').textContent, new RegExp(`마지막 기록 v${first.bufferVersion}`));
    assert.equal(parent.querySelector('[data-label="save-status"]').textContent, "저장 필요");
  }
  assert.equal(calls.filter((c: any) => c.name === "recovery_ack").length, 1);
}));
test("WINDOW 빈 새 창·닫기/앱 intent·Ready 후 늦은 입력 차단·다른 창 취소와 stale round", { skip: !helper }, () => fixture(async ({ parent, view, calls, listeners }: any) => {
  assert.equal(calls.filter((c: any) => c.name === "desktop_window_ready").length, 1);
  click(parent, '[data-action="new-window"]'); await settle();
  assert.equal(calls.filter((c: any) => c.name === "desktop_new_window").length, 1);
  assert.match(parent.querySelector('[data-label="message"]').textContent, /새 창을 열었어/);
  let prevented = false;
  listeners.get("close")({ preventDefault: () => { prevented = true; } }); await settle();
  assert.equal(prevented, true);
  assert.equal(calls.findLast((c: any) => c.name === "desktop_request_exit").args.intent, "window");
  const ready = calls.findLast((c: any) => c.name === "desktop_exit_ready"); assert.ok(ready);
  const before = view.state.doc, selection = view.state.selection;
  view.dispatch({ changes: { from: 0, insert: "late" } }); assert.strictEqual(view.state.doc, before);
  listeners.get("noteweave:exit-cancelled")({ payload: { roundId: "other-round", reason: "stale" } });
  assert.equal(view.state.readOnly, true);
  const cancel = parent.querySelector('[data-action="cancel-exit"]'); assert.equal(cancel.disabled, false); assert.equal(cancel.closest('[data-exit-wait]').hidden, false);
  // 다른 창에서 취소한 native 대역: 동일 round만 입력을 복원해.
  listeners.get("noteweave:exit-cancelled")({ payload: { roundId: ready.args.roundId, reason: "다른 창 취소" } });
  assert.equal(view.state.readOnly, false); assert.deepEqual(view.state.selection, selection);
  view.dispatch({ changes: { from: 0, insert: "resume" } });
  prepareAppExit(listeners); await settle();
  assert.equal(parent.querySelector('dialog[aria-labelledby="desktop-confirm-title"]').open, true, "앱 종료 준비도 미저장 확인을 먼저 열어");
  parent.querySelector('dialog[aria-labelledby="desktop-confirm-title"]').close("cancel"); await settle();
  assert.equal(view.state.readOnly, false); assert.match(view.state.doc.toString(), /^resume/);
  assert.equal(calls.some((c: any) => c.name === "desktop_finish_exit"), false);
}));
test("WINDOW 저장 중 prepare는 보관하고 완료 뒤 추가 입력 버전을 확인해", { skip: !helper }, () => fixture(async ({ parent, view, calls, listeners, resolveDocument }: any) => {
  view.dispatch({ changes: { from: 0, insert: "one" } }); click(parent, '[data-action="save"]'); await settle();
  const request = calls.findLast((c: any) => c.name === "desktop_save_begin").args.request;
  listeners.get("noteweave:prepare-exit")({ payload: { roundId: "busy-round", intent: "app" } }); await settle();
  assert.equal(parent.querySelector('dialog[aria-labelledby="desktop-confirm-title"]').open, false);
  assert.equal(calls.some((c: any) => c.name === "desktop_exit_ready"), false);
  view.dispatch({ changes: { from: 0, insert: "two" } });
  resolveDocument({ requestId: request.requestId, savedBufferVersion: request.bufferVersion, revision: "saved", bytes: 10 }); await settle();
  const dialog = parent.querySelector('dialog[aria-labelledby="desktop-confirm-title"]'); assert.equal(dialog.open, true);
  dialog.close("discard"); await settle();
  assert.equal(calls.findLast((c: any) => c.name === "desktop_exit_ready").args.roundId, "busy-round");
  assert.equal(view.state.readOnly, true); click(parent, '[data-action="cancel-exit"]'); await settle();
  assert.equal(view.state.readOnly, false); assert.match(view.state.doc.toString(), /^twoone/);
  assert.match(parent.querySelector('[data-label="state"]').textContent, /미저장 변경/);
}));
test("WINDOW 초기 prepare는 listener/bootstrap 이후 Ready이고 취소 뒤 수신 파일을 처리해", { skip: !helper }, () => fixture(async ({ parent, view, calls }: any) => {
  const handshake = calls.findIndex((c: any) => c.name === "desktop_window_ready"), ready = calls.findIndex((c: any) => c.name === "desktop_exit_ready");
  assert.ok(handshake >= 0 && ready > handshake);
  assert.equal(view.state.doc.length, 0); assert.equal(view.state.readOnly, true);
  click(parent, '[data-action="cancel-exit"]'); await settle();
  assert.equal(view.state.doc.toString(), "# Title"); assert.equal(view.state.readOnly, false);
}, false, false, false, { bootstrapPrepare: true }));
test("WINDOW 실패한 수신 요청 뒤 다음 요청을 처리하고 무응답 반복을 만들지 않아", { skip: !helper }, () => fixture(async ({ view, calls }: any) => {
  assert.equal(view.state.doc.toString(), "# Title");
  assert.deepEqual(calls.filter((c: any) => c.name === "desktop_open_pending").map((c: any) => c.args.requestId), ["bad-pending", "good-pending"]);
  assert.equal(calls.filter((c: any) => c.name === "desktop_pending_open").length, 3);
}, false, true, false, { pendingQueue: ["bad-pending", "good-pending"] }));
test("WINDOW 승인 뒤 위치기록 대기 중 새 입력이면 Ready 대신 취소하고 dirty/Undo를 보존해", { skip: !helper }, () => fixture(async ({ parent, view, calls, listeners, holdRecent, resolveRecent }: any) => {
  view.dispatch({ changes: { from: 0, insert: "one" }, selection: { anchor: 2 } });
  holdRecent(); listeners.get("noteweave:prepare-exit")({ payload: { roundId: "changed-round", intent: "app" } }); await settle();
  parent.querySelector('dialog[aria-labelledby="desktop-confirm-title"]').close("discard"); await settle();
  view.dispatch({ changes: { from: 0, insert: "late" } });
  const record = calls.findLast((c: any) => c.name === "recents_record").args;
  resolveRecent({ recentId: "recent-original", name: "case.md", path: "/synthetic/case.md", revision: record.revision, position: record.position, updatedAtMs: 1 }); await settle();
  assert.equal(calls.some((c: any) => c.name === "desktop_exit_ready"), false);
  assert.ok(calls.some((c: any) => c.name === "desktop_exit_cancel" && c.args.roundId === "changed-round"));
  assert.equal(view.state.readOnly, false); assert.match(view.state.doc.toString(), /^lateone/);
}));
test("WINDOW Ready 대기로 만료된 두 세션의 복구 타이머는 취소 뒤 다시 기록해", { skip: !helper }, () => fixture(async ({ parent, view, calls, listeners, pick }: any) => {
  view.dispatch({ changes: { from: 0, insert: "first" } });
  pick("second-window-test", "second.txt", "second"); click(parent, '[data-action="open"]'); await settle();
  view.dispatch({ changes: { from: 0, insert: "changed" } });
  listeners.get("noteweave:prepare-exit")({ payload: { roundId: "timer-round", intent: "app" } }); await settle();
  assert.equal(parent.querySelector('[data-action="cancel-recovery"]').disabled, true, "prepare 수신 즉시 예약된 복구 timer를 해제해");
  const dialog = parent.querySelector('dialog[aria-labelledby="desktop-confirm-title"]');
  dialog.close("discard"); await settle(); dialog.close("discard"); await settle();
  assert.ok(calls.some((c: any) => c.name === "desktop_exit_ready"));
  await new Promise(resolve => setTimeout(resolve, 5100));
  assert.equal(calls.filter((c: any) => c.name === "recovery_begin").length, 0);
  click(parent, '[data-action="cancel-exit"]'); await settle();
  await new Promise(resolve => setTimeout(resolve, 5400));
  const documents = calls.filter((c: any) => c.name === "recovery_begin").map((c: any) => c.args.request.documentId).sort();
  assert.deepEqual(documents, ["doc-1", "second-window-test"]);
  assert.equal(calls.some((c: any) => c.name === "desktop_save_begin"), false);
  assert.match(parent.querySelector('[data-label="state"]').textContent, /미저장 변경/);
}));
test("WINDOW prepare 뒤 draft 타이머는 대기 중 250ms 반복 없이 멈추고 취소 뒤 재개해", { skip: !helper }, () => fixture(async ({ parent, view, calls, listeners, resolveDocument }: any) => {
  await openLegacyDocument(parent); view.dispatch({ changes: { from: 0, insert: "draft" } });
  const originalTimeout = globalThis.setTimeout; let repeats = 0;
  globalThis.setTimeout = ((callback: any, delay: any, ...args: any[]) => { if (delay === 250) repeats++; return originalTimeout(callback, delay, ...args); }) as any;
  try {
    listeners.get("noteweave:prepare-exit")({ payload: { roundId: "draft-timer-round", intent: "app" } }); await settle();
    await new Promise(resolve => originalTimeout(resolve, 2300));
    assert.equal(repeats, 0); assert.equal(calls.some((c: any) => c.name === "desktop_save_begin"), false);
  } finally { globalThis.setTimeout = originalTimeout; }
  parent.querySelector('dialog[aria-labelledby="desktop-confirm-title"]').close("cancel"); await settle();
  await new Promise(resolve => setTimeout(resolve, 2100));
  const request = calls.findLast((c: any) => c.name === "desktop_save_begin").args.request;
  assert.equal(request.documentId, "draft-1");
  resolveDocument({ requestId: request.requestId, revision: "draft-resumed", savedBufferVersion: request.bufferVersion, bytes: 5 }); await settle();
  assert.equal(parent.querySelector('[data-label="save-status"]').textContent, "메모 저장됨");
}));
test("WINDOW 수신 drain 도중 prepare 후 취소하면 남은 큐를 새 event 없이 이어 처리해", { skip: !helper }, () => fixture(async ({ parent, calls }: any) => {
  await settle();
  assert.deepEqual(calls.filter((c: any) => c.name === "desktop_open_pending").map((c: any) => c.args.requestId), ["first-pending"]);
  click(parent, '[data-action="cancel-exit"]'); await settle();
  assert.deepEqual(calls.filter((c: any) => c.name === "desktop_open_pending").map((c: any) => c.args.requestId), ["first-pending", "remaining-pending"]);
}, false, true, false, { pendingQueue: ["first-pending", "remaining-pending"], prepareDuringRead: true }));
test("RECOVERY family의 같은 ID 새버전은 별도 snapshot으로 열고 이전 dirty/Undo를 보존해", { skip: !helper }, () => fixture(async ({ parent, view, calls, recoveryGeneration }: any) => {
  recoveryGeneration(recoveryRecord("family", 10), "version-one"); click(parent, '[data-action="refresh-recovery"]'); await settle(); click(parent, '[data-recovery-open="family"]'); await settle();
  view.dispatch({ changes: { from: 0, insert: "dirty-" } }); const old = view.state.doc;
  click(parent, '[data-recovery-open="family"]'); await settle(); assert.strictEqual(view.state.doc, old); assert.equal(calls.filter((c: any) => c.name === "recovery_open").length, 1);
  recoveryGeneration(recoveryRecord("family", 11), "version-two"); click(parent, '[data-action="refresh-recovery"]'); await settle(); click(parent, '[data-recovery-open="family"]'); await settle();
  assert.equal(view.state.doc.toString(), "version-two"); assert.equal(parent.querySelectorAll('.desktop-tabs .desktop-tab').length, 3);
  click(parent, '.desktop-tabs .desktop-tab:nth-child(2) button'); await settle(); assert.strictEqual(view.state.doc, old);
  const { undo } = await import('@codemirror/commands'); undo(view); assert.equal(view.state.doc.toString(), "version-one");
  recoveryGeneration({ ...recoveryRecord("family", 11), editSessionId: "another-origin" }, "another-session"); click(parent, '[data-action="refresh-recovery"]'); await settle(); click(parent, '[data-recovery-open="family"]'); await settle();
  assert.equal(view.state.doc.toString(), "another-session"); assert.equal(parent.querySelectorAll('.desktop-tabs .desktop-tab').length, 4);
}));
test("RECOVERY 이어 쓴 새 family 탭은 immutable origin 클릭으로 덮지 않고 같은 cache경로여도 새 탭으로 열어", { skip: !helper }, () => fixture(async ({ parent, view, calls, recoveryGeneration }: any) => {
  recoveryGeneration(recoveryRecord("family", 10), "original-snapshot"); click(parent, '[data-action="refresh-recovery"]'); await settle(); click(parent, '[data-recovery-open="family"]'); await settle();
  view.dispatch({ changes: { from: 0, insert: "continued-" } }); click(parent, '[data-action="save"]'); await settle(); const continued = view.state.doc;
  assert.equal(parent.querySelector('[data-label="save-status"]').textContent, "복구 사본 기록됨");
  click(parent, '[data-recovery-open="family"]'); await settle();
  assert.equal(view.state.doc.toString(), "original-snapshot"); assert.equal(parent.querySelectorAll('.desktop-tabs .desktop-tab').length, 3);
  click(parent, '.desktop-tabs .desktop-tab:nth-child(2) button'); await settle(); assert.strictEqual(view.state.doc, continued);
  assert.equal(calls.some((c: any) => c.name === "desktop_save_begin"), false);
}));
const readerClick = (parent: HTMLElement, href: string) => {
  const anchor = Array.from(parent.querySelectorAll<HTMLAnchorElement>('.nw-reader a[data-reader-href]')).find(anchor => anchor.getAttribute('data-reader-href') === href)!;
  const event = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }); anchor.dispatchEvent(event); assert.equal(event.defaultPrevented, true);
};
const openReaderFixture = async (parent: HTMLElement, pick: Function, text: string) => {
  pick('reader-source', 'source.md', text); click(parent, '[data-action="open"]'); await settle();
  const reader = parent.querySelector('[data-action="reader"]') as HTMLInputElement; reader.checked = true; reader.dispatchEvent(new dom.window.Event('change')); await settle();
};
test("READER 외부/anchor/위험주소는 기본탐색·OS실행·native resolve 없이 안내해", { skip: !helper }, () => fixture(async ({ parent, calls, pick }: any) => {
  await openReaderFixture(parent, pick, '[외부](https://example.test) [메일](mailto:a@example.test) [내부](#part) <a href="file:///a.md">file</a><a href="javascript&#58;evil()" onclick="evil()">bad</a>');
  for (const href of ['https://example.test', 'mailto:a@example.test', '#part']) readerClick(parent, href);
  assert.equal(parent.querySelector('.nw-reader a[href^="file:"],.nw-reader [onclick]'), null); assert.equal(calls.some((c: any) => c.name === 'document_resolve_links' || c.name === 'workspace_open_file'), false);
  const event = new dom.window.MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }); parent.querySelector('.nw-reader a[href]')!.dispatchEvent(event); assert.equal(event.defaultPrevented, true);
}));

test("COMPARE 실제 desktop은 같은 doc 새read만 정리하고 dirty/Undo/revision을 유지해", {skip:!helper},()=>fixture(async({parent,view,calls,retry,planRead}:any)=>{
  view.dispatch({changes:{from:0,insert:'dirty'}}); const original=view.state.doc, selection=view.state.selection;
  retry({documentId:'doc-1',readId:'compare-fresh',name:'case.md',path:'/synthetic/case.md',bytes:4,bom:false});
  planRead('compare-fresh',[{text:'disk',done:true,metadata:{documentId:'doc-1',revision:'new-disk',bytes:4,bom:false}}]);
  const compareButton=parent.querySelector('[data-action="compare"]');compareButton.focus();
  click(parent,'[data-action="compare"]');await settle();
  assert.equal(parent.querySelectorAll('[data-disk-compare] .cm-editor').length,2);assert.strictEqual(view.state.doc,original);
  click(parent,'[data-action="preferences"]');assert.equal(parent.querySelector('.desktop-preferences-dialog').open,false);
  click(parent,'[data-compare-close]');await settle();assert.strictEqual(view.state.doc,original);assert.strictEqual(view.state.selection,selection);assert.strictEqual(document.activeElement,parent.querySelector('[data-file-menu] > summary'));
  assert.equal(calls.some((c:any)=>c.name==='desktop_release'&&c.args.documentId==='doc-1'),false);
  click(parent,'[data-action="save"]');await settle();const request=calls.findLast((c:any)=>c.name==='desktop_save_begin').args.request;assert.equal(request.expectedRevision,'doc-revision');
}));
test("NOTE 메모 행 stable ID 삽입은 한 Undo이고 SQL은 변경하지 않아", {skip:!helper},()=>fixture(async({parent,view,calls,diskDraft,pick}:any)=>{
  diskDraft('note-1','같은 [제목]','memo'); click(parent,'[data-action="refresh-drafts"]');await settle();
  const before=view.state.doc.toString();click(parent,'[data-insert-note-link="note-1"]');await settle();
  assert.match(view.state.doc.toString(),/\[같은 \\\[제목\\\]\]\(noteweave:note\/note-1\)/);
  const {undo}=await import('@codemirror/commands');undo(view);assert.equal(view.state.doc.toString(),before);
  pick('sql-note','x.sql','select 1');click(parent,'[data-action="open"]');await settle();const doc=view.state.doc;
  click(parent,'[data-insert-note-link="note-1"]');await settle();assert.strictEqual(view.state.doc,doc);assert.match(parent.querySelector('[data-label="message"]').textContent,/Markdown/);
  assert.equal(calls.some((c:any)=>c.name==='draft_open'),false);
}));
test("NOTE href는 raw canonical만 허용하고 encoded/scheme/권한확장은 거부해",{skip:!helper},async()=>{
  const {safeReaderHref}=await import('./editor.ts'); assert.equal(safeReaderHref('noteweave:note/a-B09'),true);
  for(const href of ['noteweave:note/','NOTEWEAVE:note/a','noteweave:note/a/b','noteweave:note/a?x','noteweave:note/a#b','noteweave%3Anote/a','noteweave:note/%61','noteweave://note/a','noteweave:note/a\\b'])assert.equal(safeReaderHref(href),false,href);
});
test("NOTE 일반파일로 열린 메모 경로는 draft 자동승격 없이 dirty/Undo/Save 의미를 유지해",{skip:!helper},()=>fixture(async({parent,view,calls,pick,diskDraft}:any)=>{
  diskDraft('note-1','memo','disk');pick('plain-note','note-1.md','original','/synthetic/notes/note-1.md');click(parent,'[data-action="open"]');await settle();
  view.dispatch({changes:{from:0,insert:'dirty'}});const doc=view.state.doc;
  click(parent,'[data-action="refresh-drafts"]');await settle();click(parent,'[data-draft-id="note-1"]');await settle();
  assert.strictEqual(view.state.doc,doc);assert.match(parent.querySelector('[data-label="message"]').textContent,/保存|저장 의미/);
  assert.equal(parent.querySelector('[data-draft-actions]').hidden,true);const {undo}=await import('@codemirror/commands');assert.equal(undo(view),true);assert.equal(view.state.doc.toString(),'original');
  assert.equal(calls.some((c:any)=>c.name==='desktop_save_begin'),false);
}));
test("COMPARE stale 입력은 비교만 닫고 새 본문/Undo를 유지해",{skip:!helper},()=>fixture(async({parent,view,retry,planRead,calls}:any)=>{
 retry({documentId:'doc-1',readId:'compare-stale',name:'case.md',path:'/synthetic/case.md',bytes:4,bom:false});planRead('compare-stale',[{text:'disk',done:true,metadata:{documentId:'doc-1',revision:'new',bytes:4,bom:false}}]);
 click(parent,'[data-action="compare"]');await settle();view.dispatch({changes:{from:0,insert:'new'}});await settle();
 assert.equal(parent.querySelector('[data-disk-compare]').open,false);assert.equal(view.state.doc.toString(),'new# Title');
 assert.equal(calls.some((c:any)=>c.name==='desktop_release'&&c.args.documentId==='doc-1'),false);
 const {undo}=await import('@codemirror/commands');assert.equal(undo(view),true);assert.equal(view.state.doc.toString(),'# Title');
}));
test("COMPARE prepare-exit는 비교를 닫은 뒤 기존 dirty 확인으로 넘어가",{skip:!helper},()=>fixture(async({parent,view,retry,planRead,listeners,calls}:any)=>{
 view.dispatch({changes:{from:0,insert:'dirty'}});retry({documentId:'doc-1',readId:'compare-exit',name:'case.md',path:'/synthetic/case.md',bytes:4,bom:false});planRead('compare-exit',[{text:'disk',done:true,metadata:{documentId:'doc-1',revision:'new',bytes:4,bom:false}}]);
 click(parent,'[data-action="compare"]');await settle();listeners.get('noteweave:prepare-exit')({payload:{roundId:'compare-round',intent:'window'}});await settle();
 assert.equal(parent.querySelector('[data-disk-compare]').open,false);assert.equal(parent.querySelector('dialog[aria-labelledby="desktop-confirm-title"]').open,true);assert.equal(document.querySelectorAll('dialog[open]').length,1);
 assert.equal(calls.some((c:any)=>c.name==='desktop_exit_ready'),false);parent.querySelector('dialog[aria-labelledby="desktop-confirm-title"]').close('cancel');await settle();assert.equal(view.state.doc.toString(),'dirty# Title');
}));

const targetResult = (request: any, overrides: any = {}) => ({ requestId: request.requestId, savedBufferVersion: request.bufferVersion, bindingGeneration: request.bindingGeneration + 1, bytes: request.expectedUtf16Length, targetName: "saved.md", targetPath: "/synthetic/saved.md", binding: { ticket: { documentId: "target-doc", readId: "consumed", name: "saved.md", path: "/synthetic/saved.md", bytes: request.expectedUtf16Length, bom: false }, metadata: { documentId: "target-doc", revision: "target-revision", bytes: request.expectedUtf16Length, bom: false } }, warning: null, adoptionError: null, ...overrides });
test("TARGET 새 문서 세 형식은 즉시 편집하고 backing을 위치/최근 기록에 노출하지 않아", { skip: !helper }, async () => {
  for (const kind of ["md", "sql", "txt"]) await fixture(async ({ parent, view, calls, listeners }: any) => {
    // 기본 새 문서(⌘N·메뉴 명령)는 TXT야. Markdown·SQL은 파일 메뉴에서 형식을 골라.
    if (kind === "txt") listeners.get("noteweave:file-command")({ payload: "new-document" });
    else click(parent, `[data-new-kind="${kind}"]`);
    await settle();
    assert.equal(calls.find((c: any) => c.name === "desktop_new_document").args.kind, kind);
    view.dispatch({ changes: { from: 0, insert: "새 문서" } });
    assert.equal(view.state.doc.toString(), "새 문서");
    assert.match(parent.querySelector('[data-label="path"]').textContent, /저장 위치 없음/);
    assert.equal(calls.some((c: any) => ["draft_create", "workspace_roots", "workspace_list", "unified_search", "connections_get"].includes(c.name)), false);
    assert.equal(calls.some((c: any) => c.name === "recents_record" && c.args.documentId.startsWith("untitled")), false);
    assert.equal(parent.querySelector('.desktop-view-switch').hidden, kind !== "md");
  }, false, true);
});
test("TARGET 첫 저장은 같은 CM/Undo/커서와 n+1 dirty를 보존하고 후속 Save는 새 대상에 써", { skip: !helper }, async () => {
 const options: any = {};
 await fixture(async ({ parent, view, calls, resolveDocument }: any) => {
  click(parent, '[data-new-kind="md"]'); await settle(); // 대상이 saved.md인 Markdown 첫 저장 시나리오야. 기본 새 문서는 TXT.
  view.dispatch({ changes: { from: 0, insert: "first" }, selection: { anchor: 3 } });
  const before = view.state, reads = calls.filter((c: any) => c.name === "desktop_read_chunk").length;
  click(parent, '[data-action="save"]'); await settle();
  const request = options.targetRequest;
  view.dispatch({ changes: { from: 5, insert: " later" }, selection: { anchor: 2 } });
  const live = view.state;
  options.targetResolve(targetResult(request)); await settle();
  assert.strictEqual(view.state, live); assert.equal(view.state.selection.main.head, 2);
  assert.equal(calls.filter((c: any) => c.name === "desktop_read_chunk").length, reads);
  assert.equal(parent.querySelector('[data-label="save-status"]').textContent, "저장 필요");
  click(parent, '[data-action="save"]'); await settle();
  const next = calls.findLast((c: any) => c.name === "desktop_save_begin").args.request;
  assert.equal(next.documentId, "target-doc"); assert.equal(next.editSessionId, request.editSessionId); assert.equal(next.expectedRevision, "target-revision");
  resolveDocument({ requestId: next.requestId, savedBufferVersion: next.bufferVersion, bytes: 11, revision: "next-revision" }); await settle();
  const { undo } = await import("@codemirror/commands"); assert.equal(undo(view), true); assert.notEqual(view.state.doc.toString(), live.doc.toString()); assert.equal(before.doc.toString(), "first");
 }, false, true, false, options);
});
test("TARGET picker 취소는 쓰기 0이고 CmdShiftS는 Save As로 분리해", { skip: !helper }, () => fixture(async ({ parent, view, calls }: any) => {
 view.dispatch({ changes: { from: 0, insert: "dirty" } }); const state = view.state;
 document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "S", metaKey: true, shiftKey: true, bubbles: true })); await settle();
 assert.strictEqual(view.state, state); assert.equal(calls.filter((c: any) => c.name === "desktop_target_pick").length, 1);
 assert.equal(calls.some((c: any) => ["desktop_target_begin", "desktop_save_begin"].includes(c.name)), false);
}, false, false, false, { targetCancel: true }));
test("TARGET 응답 유실은 status로 같은 결과를 채택하고 부분 성공은 원본/오류를 유지해", { skip: !helper }, async () => {
 for (const partial of [false, true]) {
 const options: any = {};
 await fixture(async ({ parent, view, calls }: any) => {
  view.dispatch({ changes: { from: 0, insert: "dirty" } }); const state = view.state;
  click(parent, '[data-action="save-as"]'); await settle();
  options.targetStatus = targetResult(options.targetRequest, partial ? { binding: null, adoptionError: "합성 대상 전환 실패" } : {});
  options.targetReject(new Error("합성 응답 유실")); await settle();
  assert.strictEqual(view.state, state); assert.equal(calls.filter((c: any) => c.name === "desktop_target_status").length, 1);
  if (partial) {
   assert.match(parent.querySelector('[data-label="save-error"]').textContent, /대상 전환/);
   assert.equal(parent.querySelector('[data-label="path"]').textContent, "/synthetic/case.md");
   click(parent, '[data-action="save"]'); await settle();
   assert.equal(calls.filter((c: any) => c.name === "desktop_target_pick").length, 1);
   assert.equal(calls.filter((c: any) => c.name === "desktop_target_commit").length, 1);
  } else assert.equal(parent.querySelector('[data-label="path"]').textContent, "/synthetic/saved.md");
 }, false, false, false, options);
 }
});

test("TARGET-BOUND SaveAs를 반복해도 같은 Undo를 유지하고 ack 뒤 이전 source를 회수해", { skip: !helper }, async () => {
 const options: any = {};
 await fixture(async ({ parent, view, calls, pick }: any) => {
  view.dispatch({ changes: { from: 0, insert: "A" } });
  click(parent, '[data-action="save-as"]'); await settle();
  const first = options.targetRequest, sincePick = calls.length;
  view.dispatch({ selection: { anchor: 1 } });
  await new Promise(resolve => setTimeout(resolve, 2100));
  assert.equal(calls.slice(sincePick).some((c: any) => c.name === "recents_record"), false, "대상 발행 중 옛 위치 기록을 새로 예약하지 않아");
  const selected = view.state; options.targetResolve(targetResult(first)); await settle();
  assert.strictEqual(view.state, selected);
  const ack = calls.findIndex((c: any) => c.name === "desktop_target_ack");
  const release = calls.findIndex((c: any) => c.name === "desktop_release" && c.args.documentId === "doc-1"); assert(release > ack);
  click(parent, '[data-action="save-as"]'); await settle(); const second = options.targetRequest;
  assert.equal(second.documentId, "target-doc"); assert.equal(second.bindingGeneration, 1); assert.equal(second.editSessionId, first.editSessionId);
  const saved = targetResult(second, { targetName: "second.md", targetPath: "/synthetic/second.md" });
  saved.binding.ticket = { ...saved.binding.ticket, documentId: "second-doc", name: "second.md", path: "/synthetic/second.md" };
  saved.binding.metadata.documentId = "second-doc"; options.targetResolve(saved); await settle();
  assert.strictEqual(view.state, selected); assert(calls.some((c: any) => c.name === "desktop_release" && c.args.documentId === "target-doc"));
  pick("reopened-original", "case.md", "# Title"); click(parent, '[data-action="open"]'); await settle();
  assert.equal(view.state.doc.toString(), "# Title"); click(parent, '.desktop-tabs .desktop-tab:first-child button'); await settle();
  assert.equal(view.state.doc.toString(), "A# Title");
  const { undo } = await import("@codemirror/commands"); assert.equal(undo(view), true); assert.equal(view.state.doc.toString(), "# Title");
 }, false, false, false, options);
});

test("TARGET-EMPTY 미편집 빈 문서는 경고 없이 닫고 Undo 뒤 빈 문서·복구는 보호하며 명시 0byte 저장해", {skip:!helper},async()=>{
 const options:any={};
 await fixture(async({parent,view,calls,addRecovery}:any)=>{
  assert.equal(parent.querySelector(".desktop-empty").hidden, false);
  click(parent,'[data-action="empty-new"]');await settle();
  assert.equal(parent.querySelector(".desktop-empty").hidden, true);
  assert.equal(parent.querySelector('[data-label="save-status"]').dataset.saveState,'untitled');
  assert.equal(parent.querySelector(".desktop-tabs [data-untitled] .desktop-tab-open").getAttribute("aria-label"), "제목 없는 문서 · 미저장");
  assert.match(parent.querySelector('[data-action="status-document"]').getAttribute("aria-label"), /탭 임시 이름 정하기/);
  click(parent,'[data-action="store-recovery"]');await settle();assert.equal(calls.some((c:any)=>c.name==='recovery_begin'),false);
  click(parent,'.desktop-tabs .desktop-tab:last-child button:last-child');await settle();
  assert.equal(parent.querySelector('dialog[open]'),null);assert.equal(parent.querySelectorAll('.desktop-tabs .desktop-tab').length,0);
  click(parent,'[data-action="new-document"]');await settle();view.dispatch({changes:{from:0,insert:'내용'}});
  const {undo}=await import('@codemirror/commands');assert.equal(undo(view),true);assert.equal(view.state.doc.length,0);
  assert.equal(parent.querySelector('[data-label="save-status"]').dataset.saveState,'dirty');
  click(parent,'.desktop-tabs .desktop-tab:last-child button:last-child');await settle();const dialog=parent.querySelector('dialog[aria-labelledby="desktop-confirm-title"]');assert.equal(dialog.open,true);dialog.close('cancel');await settle();
  click(parent,'[data-action="save"]');await settle();assert.equal(options.targetRequest.expectedUtf16Length,0);options.targetResolve(targetResult(options.targetRequest));await settle();
  assert.equal(parent.querySelector('[data-label="save-status"]').textContent,'저장됨');
  const record={recoveryId:'empty-untitled',sourceName:'제목 없는 문서.md',sourcePath:'/internal/private.md',sourceRevision:'source-rev',editSessionId:'recover-session',bufferVersion:7,bytes:0,updatedAtMs:1,sourceKind:'untitled',documentKind:'md'};
  addRecovery(record,'');click(parent,'[data-action="refresh-recovery"]');await settle();click(parent,'[data-recovery-open="empty-untitled"]');await settle();
  assert.match(parent.querySelector('[data-label="path"]').textContent,/저장 위치 없음/);assert.equal(parent.querySelector('[data-label="save-status"]').dataset.saveState,'dirty');
  click(parent,'.desktop-tabs .desktop-tab:last-child button:last-child');await settle();assert.equal(dialog.open,true);dialog.close('cancel');await settle();
 },false,true,false,options);
});

// recovery 장벽을 빼거나 await 뒤 재캡처하면 이 시험의 순서/본문/버전이 달라져.
test("SAFETY frozen n 복구 commit 전 target 전송 금지와 n+1 dirty", { skip: !helper }, () => { const options: any = {}; return fixture(async ({ parent, view, calls, holdRecoveryCommit, resolveRecovery }: any) => {
  click(parent, '[data-new-kind="md"]'); await settle(); // 대상이 saved.md인 Markdown 첫 저장 시나리오야. 기본 새 문서는 TXT.
  view.dispatch({ changes: { from: 0, insert: "frozen" }, selection: { anchor: 2 } });
  holdRecoveryCommit(); click(parent, '[data-action="save"]'); await settle();
  const recovery = calls.find((c: any) => c.name === "recovery_begin")?.args.request;
  assert.ok(recovery, "자동복구 timer 이전 첫 저장도 복구 요청을 보내야 해");
  assert.equal(calls.some((c: any) => c.name === "desktop_target_begin"), false);
  view.dispatch({ changes: { from: 6, insert: " later" }, selection: { anchor: 1 } }); const live = view.state;
  resolveRecovery(recovery); await settle();
  const request = calls.find((c: any) => c.name === "desktop_target_begin").args.request;
  assert.equal(request.bufferVersion, recovery.bufferVersion);
  assert.equal(calls.filter((c: any) => c.name === "desktop_target_chunk").map((c: any) => c.args.text).join(""), "frozen");
  assert.equal(calls.filter((c: any) => c.name === "recovery_chunk").map((c: any) => c.args.text).join(""), "frozen");
  assert(calls.findIndex((c: any) => c.name === "recovery_commit") < calls.findIndex((c: any) => c.name === "desktop_target_begin"));
  options.targetResolve(targetResult(request)); await settle();
  assert.strictEqual(view.state, live); assert.equal(view.state.selection.main.head, 1);
  assert.equal(parent.querySelector('[data-label="save-status"]').dataset.saveState, "dirty");
}, false, true, false, options); });
test("SAFETY recovery 실패와 잘못된 완료 버전이어도 target 발행을 계속하고 실패를 알려", { skip: !helper }, async () => {
  for (const malformed of ["error", "version", "kind"]) { const options: any = {}; await fixture(async ({ parent, view, calls, holdRecoveryCommit, resolveRecovery, rejectRecovery }: any) => {
    click(parent, '[data-action="new-document"]'); await settle(); view.dispatch({ changes: { from: 0, insert: "보존" } }); const state = view.state;
    holdRecoveryCommit(); click(parent, '[data-action="save"]'); await settle();
    const request = calls.find((c: any) => c.name === "recovery_begin")?.args.request; assert.ok(request);
    if (malformed === "version") resolveRecovery(request, { storedBufferVersion: request.bufferVersion + 1 });
    else if (malformed === "kind") resolveRecovery(request, { record: { recoveryId: "bad-kind", sourceName: "제목 없는 문서.md", sourcePath: "/internal/untitled-1.md", sourceRevision: request.sourceRevision, editSessionId: request.editSessionId, bufferVersion: request.bufferVersion, bytes: 6, updatedAtMs: 1, sourceKind: "external", documentKind: "sql" } });
    else rejectRecovery(new Error("합성 복구 실패"));
    await settle(); assert.equal(calls.filter((c: any) => c.name === "desktop_target_begin").length, 1); assert.equal(options.targetRequest.bufferVersion, request.bufferVersion);
    assert.match(parent.querySelector('[data-recovery-error]').textContent, /복구 사본을 남기지 못했어/);
    options.targetResolve(targetResult(options.targetRequest)); await settle();
    assert.strictEqual(view.state.doc, state.doc); assert.equal(parent.querySelector('[data-label="save-error"]').textContent, "");
    assert.equal(parent.querySelector('[data-label="save-status"]').dataset.saveState, "saved");
    assert.match(parent.querySelector('[data-label="message"]').textContent, /문서 저장됨.*복구 사본을 남기지 못했어/);
  }, false, true, false, options); }
});
test("SAFETY 부분 성공은 검증 abandon 후에만 다른 위치 선택을 열어", { skip: !helper }, async () => {
  const options: any = {};
  await fixture(async ({ parent, view, calls }: any) => {
    view.dispatch({ changes: { from: 0, insert: "보존" } }); const state = view.state;
    click(parent, '[data-action="save-as"]'); await settle();
    const request = options.targetRequest; options.targetStatus = targetResult(request, { binding: null, adoptionError: "합성 채택 실패" }); options.targetResolve(options.targetStatus); await settle();
    const alternate = parent.querySelector('[data-action="save-elsewhere"]'); assert.ok(alternate); assert.equal(alternate.hidden, false);
    assert.match(parent.querySelector('[data-label="save-error"]').textContent, /\/synthetic\/saved.md/);
    const verified = { requestId: request.requestId, targetPath: "/synthetic/saved.md", preserved: true };
    for (const mismatch of [{ requestId: "다른 요청" }, { targetPath: "/synthetic/other.md" }, { preserved: false }]) {
      options.abandonResult = { ...verified, ...mismatch }; alternate.click(); await settle();
      assert.equal(calls.filter((c: any) => c.name === "desktop_target_pick").length, 1);
      assert.equal(parent.querySelector('[data-action="save-elsewhere"]').hidden, false);
    }
    options.abandonError = "합성 응답 유실"; alternate.click(); await settle();
    assert.equal(calls.filter((c: any) => c.name === "desktop_target_pick").length, 1);
    options.abandonError = null; options.abandonResult = verified; alternate.click(); await settle();
    assert.equal(calls.filter((c: any) => c.name === "desktop_target_pick").length, 2);
    const abandon = calls.findLastIndex((c: any) => c.name === "desktop_target_abandon");
    assert(calls.findLastIndex((c: any) => c.name === "desktop_target_pick") > abandon);
    assert.deepEqual(calls[abandon].args, { documentId: request.documentId, requestId: request.requestId, savedBufferVersion: request.bufferVersion });
    assert.strictEqual(view.state, state); assert.equal(calls.filter((c: any) => c.name === "desktop_target_commit").length, 2);
    options.targetResolve(targetResult(options.targetRequest)); await settle();
    assert.strictEqual(view.state, state); assert.match(parent.querySelector('[data-label="save-warning"]').textContent, /먼저 저장한 파일은 지우지 않았어/);
  }, false, false, false, options);
});

test("SAFETY 결과 유실은 status와 안전 cancel 성공 후에만 새 picker를 열어", { skip: !helper }, async () => {
  const options: any = { targetCancelError: "합성 아직 commit 중" };
  await fixture(async ({ parent, view, calls }: any) => {
    view.dispatch({ changes: { from: 0, insert: "pending" } }); const state = view.state;
    click(parent, '[data-action="save-as"]'); await settle(); const first = options.targetRequest;
    options.targetReject(new Error("합성 응답 유실")); await settle();
    assert.equal(calls.filter((c: any) => c.name === "desktop_target_status").length, 1);
    click(parent, '[data-action="save-elsewhere"]'); await settle();
    assert.equal(calls.filter((c: any) => c.name === "desktop_target_pick").length, 1);
    assert.equal(calls.filter((c: any) => c.name === "desktop_target_abandon").length, 0);
    assert.match(parent.querySelector('[data-label="save-error"]').textContent, /저장 결과를 확인하지 못했어/);
    click(parent, '.desktop-tabs .desktop-tab:last-child button:last-child'); await settle();
    assert.equal(parent.querySelectorAll('.desktop-tabs .desktop-tab').length, 1); assert.equal(parent.querySelector('dialog[open]'), null);
    assert.equal(calls.some((c: any) => c.name === "desktop_release" && c.args.documentId === first.documentId), false);
    const cancelCount = calls.filter((c: any) => c.name === "desktop_target_cancel").length;
    for (const error of ["scope: 알 수 없거나 다른 owner 요청", "io: 조회 결과 미확정"]) {
      options.targetStatusError = error; click(parent, '[data-action="save-elsewhere"]'); await settle();
      assert.equal(calls.filter((c: any) => c.name === "desktop_target_pick").length, 1);
      assert.equal(calls.filter((c: any) => c.name === "desktop_target_cancel").length, cancelCount);
      assert.equal(parent.querySelector('[data-action="save-elsewhere"]').hidden, false);
    }
    options.targetStatusError = null; options.targetCancelError = null; click(parent, '[data-action="save-elsewhere"]'); await settle();
    const cancel = calls.findLastIndex((c: any) => c.name === "desktop_target_cancel");
    assert.deepEqual(calls[cancel].args, { documentId: first.documentId, requestId: first.requestId });
    assert(calls.findLastIndex((c: any) => c.name === "desktop_target_pick") > cancel);
    assert.equal(calls.filter((c: any) => c.name === "desktop_target_pick").length, 2);
    options.targetResolve(targetResult(options.targetRequest)); await settle(); assert.strictEqual(view.state, state);
  }, false, false, false, options);
});
test("SAFETY MD SQL TXT의 즉시 첫 저장 복구와 명시 빈 문서 보호", { skip: !helper }, async () => {
  for (const kind of ["md", "sql", "txt", "blank"]) {
    const options: any = {};
    await fixture(async ({ parent, view, calls, addRecovery }: any) => {
      click(parent, `[data-new-kind="${kind === "blank" ? "md" : kind}"]`); await settle();
      if (kind !== "blank") view.dispatch({ changes: { from: 0, insert: "최신 본문" } });
      else { click(parent, '[data-action="store-recovery"]'); await settle(); assert.equal(calls.some((c: any) => c.name === "recovery_begin"), false); }
      click(parent, '[data-action="save"]'); await settle();
      const recovery = calls.find((c: any) => c.name === "recovery_begin")?.args.request; assert.ok(recovery);
      assert.equal(calls.filter((c: any) => c.name === "recovery_chunk").map((c: any) => c.args.text).join(""), kind === "blank" ? "" : "최신 본문");
      const expectedKind = kind === "blank" ? "md" : kind;
      options.targetResolve(targetResult(options.targetRequest)); await settle();
      click(parent, '.desktop-tabs .desktop-tab:last-child button:last-child'); await settle();
      // 새 실행의 recovery_list/open 경계에서 받을 metadata를 사용해. 실제 FS 재시작 시험은 A의 범위야.
      const record = { recoveryId: `restart-${kind}`, sourceName: "제목 없는 문서.cache", sourcePath: "/internal/private.cache", sourceRevision: recovery.sourceRevision, editSessionId: recovery.editSessionId, bufferVersion: recovery.bufferVersion, bytes: kind === "blank" ? 0 : 13, updatedAtMs: 1, sourceKind: "untitled", documentKind: expectedKind };
      addRecovery(record, kind === "blank" ? "" : "최신 본문");
      click(parent, '[data-action="refresh-recovery"]'); await settle(); click(parent, `[data-recovery-open="restart-${kind}"]`); await settle();
      assert.equal(view.state.doc.toString(), kind === "blank" ? "" : "최신 본문");
      assert.match(parent.querySelector('[data-document-format]').textContent, expectedKind === "sql" ? /SQL/ : expectedKind === "md" ? /Markdown/ : /텍스트/);
      assert.match(parent.querySelector('[data-label="path"]').textContent, /저장 위치 없음/);
    }, false, true, false, options);
  }
});
test("SAFETY 기존 앱 메모 SaveAs도 frozen 복구를 먼저 쓰고 원본 autosave와 겹치지 않아", { skip: !helper }, async () => {
  const options: any = {};
  await fixture(async ({ parent, view, calls, resolveDocument }: any) => {
    await openLegacyDocument(parent); view.dispatch({ changes: { from: 0, insert: "app note" } });
    click(parent, '[data-action="save"]'); await settle(); const source = calls.findLast((c: any) => c.name === "desktop_save_begin").args.request;
    click(parent, '[data-action="save-as"]'); await settle(); assert.equal(calls.some((c: any) => c.name === "desktop_target_pick"), false);
    resolveDocument({ requestId: source.requestId, savedBufferVersion: source.bufferVersion, bytes: 8, revision: "app-saved" }); await settle();
    click(parent, '[data-action="save-as"]'); await settle();
    assert.equal(calls.filter((c: any) => c.name === "desktop_save_begin").length, 1);
    assert.equal(calls.filter((c: any) => c.name === "recovery_chunk").map((c: any) => c.args.text).join(""), "app note");
    assert(calls.findIndex((c: any) => c.name === "recovery_commit") < calls.findIndex((c: any) => c.name === "desktop_target_begin"));
    options.targetResolve(targetResult(options.targetRequest)); await settle();
  }, false, true, false, options);
});
test("SAFETY 같은 n의 기존 복구에 sourceKind가 없으면 보호 기록으로 치지 않고 알린 뒤 target 발행을 계속해", { skip: !helper }, async () => {
  const options: any = {};
  await fixture(async ({ parent, view, calls, holdRecoveryCommit, resolveRecovery }: any) => {
    view.dispatch({ changes: { from: 0, insert: "old record" } });
    holdRecoveryCommit(); click(parent, '[data-action="store-recovery"]'); await settle();
    const request = calls.find((c: any) => c.name === "recovery_begin").args.request;
    resolveRecovery(request, { record: { recoveryId: "old", sourceName: "case.md", sourcePath: "/synthetic/case.md", sourceRevision: request.sourceRevision, editSessionId: request.editSessionId, bufferVersion: request.bufferVersion, bytes: 16, updatedAtMs: 1 } }); await settle();
    click(parent, '[data-action="save-as"]'); await settle();
    assert.equal(calls.filter((c: any) => c.name === "desktop_target_begin").length, 1);
    options.targetResolve(targetResult(options.targetRequest)); await settle();
    assert.equal(parent.querySelector('[data-label="save-status"]').dataset.saveState, "saved");
    assert.match(parent.querySelector('[data-label="message"]').textContent, /문서 저장됨.*복구 기록의 문서 종류/);
  }, false, false, false, options);
});

test("SAFETY begin의 completed 부분 성공은 cancel하지 않고 보존 출구를 유지해", { skip: !helper }, async () => {
  const options: any = { targetBeginCompleted: (request: any) => targetResult(request, { binding: null, adoptionError: "완료 결과 재전달" }) };
  await fixture(async ({ parent, calls }: any) => {
    click(parent, '[data-action="new-document"]'); await settle(); click(parent, '[data-action="save"]'); await settle();
    assert.equal(calls.some((c: any) => c.name === "desktop_target_cancel"), false);
    assert.equal(calls.some((c: any) => c.name === "desktop_target_commit"), false);
    assert.equal(parent.querySelector('[data-action="save-elsewhere"]').hidden, false);
    assert.match(parent.querySelector('[data-label="save-error"]').textContent, /saved.md/);
  }, false, true, false, options);
});
test("SAFETY 구형 optional 종류 없는 복구본도 새 보호 기록 뒤 SaveAs를 이어가", { skip: !helper }, async () => {
  const options: any = {};
  await fixture(async ({ parent, view, calls, addRecovery }: any) => {
    const record = { recoveryId: "legacy-target", sourceName: "legacy.md", sourcePath: "/synthetic/legacy.md", sourceRevision: "legacy-source", editSessionId: "legacy-session", bufferVersion: 8, bytes: 6, updatedAtMs: 1 };
    addRecovery(record, "legacy"); click(parent, '[data-action="refresh-recovery"]'); await settle();
    click(parent, '[data-recovery-open="legacy-target"]'); await settle(); const state = view.state;
    click(parent, '[data-action="save-as"]'); await settle(); assert.ok(options.targetRequest, "구형 복구 접근/구조 저장을 보존해야 해");
    assert.equal(calls.filter((c: any) => c.name === "recovery_chunk").map((c: any) => c.args.text).join(""), "legacy");
    options.targetResolve(targetResult(options.targetRequest)); await settle(); assert.strictEqual(view.state, state);
  }, false, true, false, options);
});

test("BOUNDARY 같은 n의 검증된 복구는 target 보호에서 재전송하지 않아", { skip: !helper }, async () => {
  const options: any = {};
  await fixture(async ({ parent, view, calls }: any) => {
    view.dispatch({ changes: { from: 0, insert: "same n" } });
    click(parent, '[data-action="store-recovery"]'); await settle();
    const stored = calls.find((c: any) => c.name === "recovery_begin").args.request;
    click(parent, '[data-action="save-as"]'); await settle();
    assert.equal(calls.filter((c: any) => c.name === "recovery_begin").length, 1, "동일버전 새 recovery 요청은 native stale이므로 재사용해야 해");
    assert.equal(options.targetRequest.bufferVersion, stored.bufferVersion);
    options.targetResolve(targetResult(options.targetRequest)); await settle();
  }, false, false, false, options);
});
test("BOUNDARY 다른 n의 자동 복구는 취소 완료 후 최신 frozen n으로 target을 보호해", { skip: !helper }, async () => {
  const options: any = {};
  await fixture(async ({ parent, view, calls, holdRecoveryChunk, resumeRecoveryChunk }: any) => {
    holdRecoveryChunk(); view.dispatch({ changes: { from: 0, insert: "old " } });
    await new Promise(resolve => setTimeout(resolve, 5100));
    const old = calls.find((c: any) => c.name === "recovery_begin").args.request;
    view.dispatch({ changes: { from: 0, insert: "latest " } }); const state = view.state;
    click(parent, '[data-action="save-as"]'); await settle();
    assert.equal(calls.some((c: any) => c.name === "desktop_target_pick"), false, "진행중 복구 취소 확인 전에 새 대상을 예약하지 않아");
    resumeRecoveryChunk(); await settle();
    const latest = calls.findLast((c: any) => c.name === "recovery_begin").args.request;
    assert(latest.bufferVersion > old.bufferVersion); assert.equal(options.targetRequest.bufferVersion, latest.bufferVersion);
    assert.equal(calls.filter((c: any) => c.name === "recovery_commit" && c.args.requestId === old.requestId).length, 0);
    assert(calls.findIndex((c: any) => c.name === "recovery_cancel" && c.args.requestId === old.requestId) < calls.findIndex((c: any) => c.name === "desktop_target_pick"));
    assert.equal(calls.filter((c: any) => c.name === "desktop_target_chunk").map((c: any) => c.args.text).join(""), "latest old # Title");
    options.targetResolve(targetResult(options.targetRequest)); await settle(); assert.strictEqual(view.state, state);
  }, false, false, false, options);
});

test("CANCEL-END begin·부분 chunk 실패의 보존 취소 성공은 pending만 해제해", { skip: !helper }, async () => {
  for (const phase of ["begin", "chunk"]) {
    const options: any = phase === "begin" ? { targetBeginError: "io: 합성 begin 실패" } : { targetChunkHoldSequence: 1 };
    await fixture(async ({ parent, view, calls }: any) => {
      const { undo, isolateHistory } = await import("@codemirror/commands");
      click(parent, '[data-action="new-document"]'); await settle();
      view.dispatch({ changes: { from: 0, insert: phase === "chunk" ? "x".repeat(262152) : "first " } });
      const frozenDoc = view.state.doc; let live = view.state;
      const reads = calls.filter((c: any) => c.name === "desktop_read_chunk").length;
      click(parent, '[data-action="save-as"]'); await settle();
      const request = options.targetRequest;
      if (phase === "chunk") {
        assert.equal(calls.filter((c: any) => c.name === "desktop_target_chunk").length, 2);
        view.dispatch({ changes: { from: view.state.doc.length, insert: " later" }, annotations: isolateHistory.of("full") });
        live = view.state;
        options.targetChunkReject(new Error("io: 합성 부분 chunk 실패"));
      }
      await settle();
      assert.equal(parent.querySelector('[data-action="save-elsewhere"]').hidden, true, "void 취소 성공 뒤 pending만 해제해야 해");
      assert.equal(parent.querySelector('[data-label="save-status"]').dataset.saveState, "failed");
      assert.match(parent.querySelector('[data-label="save-status"]').textContent, /저장 필요/);
      assert.match(parent.querySelector('[data-label="path"]').textContent, /저장 위치 없음/);
      assert.equal(calls.some((c: any) => c.name === "desktop_target_commit"), false);
      const recovery = calls.find((c: any) => c.name === "recovery_begin").args.request;
      assert.equal(recovery.bufferVersion, request.bufferVersion);
      assert(calls.some((c: any) => c.name === "recovery_ack" && c.args.storedBufferVersion === request.bufferVersion));
      assert(parent.querySelector(`[data-recovery-open="r-${request.documentId}-${recovery.editSessionId}"]`), "복구 n은 목록에 남아야 해");
      assert.strictEqual(view.state, live);
      assert.equal(calls.filter((c: any) => c.name === "desktop_read_chunk").length, reads);
      click(parent, '.desktop-tabs .desktop-tab:last-child button:last-child'); await settle();
      const dialog = parent.querySelector('dialog[aria-labelledby="desktop-confirm-title"]'); assert.equal(dialog.open, true, "pending 고착 대신 dirty 확인으로 닫기를 보호해"); dialog.close("cancel"); await settle();
      if (phase === "chunk") { assert.equal(undo(view), true); assert.equal(view.state.doc.toString(), frozenDoc.toString()); }
      assert.equal(calls.some((c: any) => c.name === "desktop_release" && c.args.documentId === request.documentId), false);
      options.targetBeginError = null; options.targetChunkHoldSequence = null;
      click(parent, '[data-action="save"]'); await settle();
      assert.equal(calls.filter((c: any) => c.name === "desktop_target_pick").length, 2);
      assert.notEqual(options.targetRequest.requestId, request.requestId);
      options.targetResolve(targetResult(options.targetRequest)); await settle();
    }, false, true, false, options);
  }
});
test("CANCEL-END 취소 완료 응답 유실은 알려진 status null과 반복 cancel 뒤 새 위치를 열어", { skip: !helper }, async () => {
  const options: any = { targetChunkError: "io: 합성 전송 실패", targetCancelResponseLostOnce: true };
  await fixture(async ({ parent, view, calls }: any) => {
    view.dispatch({ changes: { from: 0, insert: "preserve " } }); const state = view.state;
    click(parent, '[data-action="save-as"]'); await settle(); const request = options.targetRequest;
    assert.equal(parent.querySelector('[data-action="save-elsewhere"]').hidden, false);
    click(parent, '.desktop-tabs .desktop-tab:last-child button:last-child'); await settle();
    assert.equal(parent.querySelector('dialog[open]'), null); assert.equal(parent.querySelectorAll('.desktop-tabs .desktop-tab').length, 1);
    options.targetChunkError = null;
    click(parent, '[data-action="save-elsewhere"]'); await settle();
    const retries = calls.filter((c: any) => c.name === "desktop_target_cancel" && c.args.requestId === request.requestId);
    assert.equal(retries.length, 2); assert(calls.some((c: any) => c.name === "desktop_target_status" && c.args.requestId === request.requestId));
    assert.equal(calls.filter((c: any) => c.name === "desktop_target_pick").length, 2);
    assert.equal(calls.filter((c: any) => c.name === "desktop_target_commit" && c.args.requestId === request.requestId).length, 0);
    assert.strictEqual(view.state, state); options.targetResolve(targetResult(options.targetRequest)); await settle();
    click(parent, '.desktop-tabs .desktop-tab:last-child button:last-child'); await settle();
    assert.equal(parent.querySelectorAll('.desktop-tabs .desktop-tab').length, 0, "검증된 후속 저장 뒤 정상 닫기를 허용해");
  }, false, false, false, options);
});
test("CANCEL-END 발행 전 commit conflict는 status null과 안전 cancel 후에도 dirty 확인을 지켜", { skip: !helper }, async () => {
  const options: any = {};
  await fixture(async ({ parent, view, calls }: any) => {
    view.dispatch({ changes: { from: 0, insert: "conflict " } });
    click(parent, '[data-action="save-as"]'); await settle(); const failed = options.targetRequest;
    view.dispatch({ changes: { from: view.state.doc.length, insert: " later" } }); const state = view.state;
    options.targetReject(new Error("conflict: 발행 전 대상 revision 변경")); await settle();
    assert.equal(parent.querySelector('[data-action="save-elsewhere"]').hidden, false);
    click(parent, '[data-action="save"]'); await settle();
    assert.equal(parent.querySelector('[data-action="save-elsewhere"]').hidden, true);
    assert(calls.some((c: any) => c.name === "desktop_target_cancel" && c.args.requestId === failed.requestId));
    click(parent, '.desktop-tabs .desktop-tab:last-child button:last-child'); await settle();
    const dialog = parent.querySelector('dialog[aria-labelledby="desktop-confirm-title"]'); assert.equal(dialog.open, true); dialog.close("cancel"); await settle();
    assert.strictEqual(view.state, state); assert.equal(parent.querySelector('[data-label="path"]').textContent, "/synthetic/case.md");
    click(parent, '[data-action="save-as"]'); await settle();
    assert.equal(calls.filter((c: any) => c.name === "desktop_target_pick").length, 2);
    assert.equal(calls.filter((c: any) => c.name === "desktop_target_commit" && c.args.requestId === failed.requestId).length, 1, "실패한 commit은 재발행하지 않아");
    options.targetResolve(targetResult(options.targetRequest)); await settle();
    assert.strictEqual(view.state, state); assert.equal(parent.querySelector('[data-label="save-status"]').dataset.saveState, "saved");
    click(parent, '.desktop-tabs .desktop-tab:last-child button:last-child'); await settle(); assert.equal(parent.querySelectorAll('.desktop-tabs .desktop-tab').length, 0);
  }, false, false, false, options);
});

// Apple 메모에서 옮겨 온 뒤의 목록: 하위 폴더, 옮기기, 본문 찾기야.
const memoEntry = (name: string, modifiedAtMs = 1, pinned = false) => ({ name, folder: name.slice(0, Math.max(0, name.lastIndexOf("/"))), kind: "md" as const, modifiedAtMs, bytes: 1, pinned });
const memoTicket = (name: string, text: string) => ({ documentId: `memo:${name}`, readId: `read:${name}`, name: name.slice(name.lastIndexOf("/") + 1), path: `/synthetic/memos/${name}`, bytes: new TextEncoder().encode(text).length, bom: false });
/** 합성 메모 폴더야. 열기와 읽기, 목록만 흉내 내. */
const memoNative = (texts: Record<string, string>, folders: string[], extra: (name: string, args: any) => any = () => undefined, pinned: string[] = []) => (name: string, args: any) => {
  const answer = extra(name, args); if (answer !== undefined) return answer;
  if (name === "memo_list") return { root: "/synthetic/memos", entries: Object.keys(texts).map(key => memoEntry(key, 1, pinned.includes(key))), folders, truncated: false };
  if (name === "memo_open") return memoTicket(args.name, texts[args.name]);
  if (name === "desktop_read_chunk" && args.documentId.startsWith("memo:")) { const text = texts[args.documentId.slice(5)]; return { text, done: true, metadata: { documentId: args.documentId, revision: `r:${args.documentId}`, bytes: new TextEncoder().encode(text).length, bom: false } }; }
  return undefined;
};
const memoRow = (parent: HTMLElement, name: string) => parent.querySelector<HTMLElement>(`[data-memo-name="${name}"]`);
const press = (target: Element, key: string) => target.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
const typeInto = (input: HTMLInputElement, value: string) => { input.value = value; input.dispatchEvent(new dom.window.Event("input", { bubbles: true })); };

test("FOLDER 하위 폴더는 접힌 채 메모 수를 보여 주고, 폴더가 없으면 폴더 줄이 없어", { skip: !helper }, async () => {
  const texts = { "맨 위.md": "a", "업무/회의.md": "b", "업무/2026/회고.md": "c" };
  await fixture(async ({ parent }: any) => {
    const toggle = parent.querySelector('[data-memo-folder="업무"]');
    assert.equal(toggle.getAttribute("aria-expanded"), "false"); assert.equal(toggle.querySelector(".memo-count").textContent, "2");
    assert.ok(memoRow(parent, "맨 위.md")); assert.equal(parent.querySelectorAll('[data-memo-name="업무/회의.md"]').length, 1, "고정한 메모만 접힌 폴더 밖에 보여");
    toggle.focus(); press(toggle, "ArrowRight");
    assert.equal(parent.querySelectorAll('[data-memo-name="업무/회의.md"]').length, 2, "펼치면 고정한 메모도 폴더 안에 있어"); assert.ok(parent.querySelector('[data-memo-folder="업무/2026"]'));
    assert.equal((document.activeElement as HTMLElement).dataset.memoFolder, "업무", "펼친 뒤에도 초점이 폴더에 남아");
  }, false, true, false, { native: memoNative(texts, ["업무", "업무/2026"], undefined, ["업무/회의.md"]) });
  await fixture(async ({ parent }: any) => {
    assert.equal(parent.querySelector(".memo-folder-toggle"), null); assert.ok(memoRow(parent, "맨 위.md"));
  }, false, true, false, { native: memoNative({ "맨 위.md": "a", "둘.md": "b" }, []) });
});

test("FOLDER 옮기기는 키보드로 고르거나 새 폴더를 만들고, 열린 메모는 옮기지 않아", { skip: !helper }, async () => {
  const moved: any[] = [], native = memoNative({ "가.md": "a", "나.md": "b" }, ["업무"], (name, args) => {
    if (name === "memo_create_folder") return { folder: args.name };
    if (name === "memo_move") { moved.push(args); return { ...memoEntry(`${args.folder}/${args.name}`), notice: "첨부 하나는 남겼어" }; }
    return undefined;
  });
  await fixture(async ({ parent }: any) => {
    const openMenu = async (name: string) => { memoRow(parent, name)!.querySelector<HTMLButtonElement>(".memo-more")!.click(); await settle(); [...parent.querySelectorAll(".memo-menu button")].find((button: any) => button.textContent === "폴더로 옮기기…")!.click(); await settle(); };
    const picker = parent.querySelector('[data-picker="move-memo"]');
    await openMenu("가.md"); assert.ok(picker.open); press(picker.querySelector("input"), "Enter"); await settle();
    assert.deepEqual(moved.pop(), { name: "가.md", folder: "업무" }); assert.match(parent.querySelector('[data-label="message"]').textContent, /업무 폴더로 옮겼어.*첨부 하나는 남겼어/);
    await openMenu("가.md"); typeInto(picker.querySelector("input"), "살림"); await settle(); press(picker.querySelector("input"), "Enter"); await settle();
    assert.deepEqual(moved.pop(), { name: "가.md", folder: "살림" });
    memoRow(parent, "나.md")!.querySelector<HTMLButtonElement>(".memo-open")!.click(); await settle();
    await openMenu("나.md"); assert.equal(picker.open, false); assert.equal(moved.length, 0); assert.match(parent.querySelector('[data-label="message"]').textContent, /탭을 닫은 뒤 옮겨/);
  }, false, true, false, { native });
});

test("SEARCH 앞 요청을 취소하고 제목을 먼저 보여 주며, 저장하지 않은 문서는 지금 내용으로 판정해", { skip: !helper }, async () => {
  const waiting: { args: any; resolve: Function }[] = [];
  const hit = (name: string, line: number, excerpt: string, matchFrom: number) => ({ name, titleMatched: false, line, column: matchFrom, excerpt, matchFrom, matchTo: matchFrom + 2, count: 1 });
  const native = memoNative({ "사과 목록.md": "x", "업무/시장.md": "첫 줄\n둘째 사과 줄", "열린 메모.md": "사과" }, ["업무"], (name, args) => name === "memo_search" ? new Promise(resolve => waiting.push({ args, resolve })) : name === "memo_search_cancel" ? null : undefined);
  await fixture(async ({ parent, view, calls }: any) => {
    memoRow(parent, "열린 메모.md")!.querySelector<HTMLButtonElement>(".memo-open")!.click(); await settle();
    view.dispatch({ changes: { from: 0, to: 2, insert: "배" } });
    const filter = parent.querySelector(".memo-filter");
    typeInto(filter, "사"); await new Promise(resolve => setTimeout(resolve, 260)); typeInto(filter, "사과"); await new Promise(resolve => setTimeout(resolve, 260));
    assert.equal(waiting.length, 2); assert.equal(calls.find((call: any) => call.name === "memo_search_cancel").args.requestId, waiting[0].args.requestId);
    assert.ok(memoRow(parent, "사과 목록.md"), "제목은 본문 결과를 기다리지 않아");
    waiting[1].resolve({ hits: [hit("업무/시장.md", 2, "둘째 사과 줄", 3), hit("열린 메모.md", 1, "사과", 0)], complete: true, scannedFiles: 3, skippedFiles: 1 });
    waiting[0].resolve({ hits: [], complete: true, scannedFiles: 0, skippedFiles: 0 }); await settle();
    assert.deepEqual([...parent.querySelectorAll(".memo-list .memo-row")].map((row: any) => row.dataset.memoName), ["사과 목록.md", "업무/시장.md"], "편집해서 없어진 말은 결과에 없어");
    assert.equal(memoRow(parent, "업무/시장.md")!.querySelector("mark")!.textContent, "사과"); assert.match(parent.querySelector(".memo-search-status").textContent, /읽지 못한 파일 1개/);
    memoRow(parent, "업무/시장.md")!.querySelector<HTMLButtonElement>(".memo-open")!.click(); await settle();
    const { from, to } = view.state.selection.main; assert.equal(view.state.sliceDoc(from, to), "사과"); assert.equal(view.state.doc.lineAt(from).number, 2);
    assert.equal(parent.querySelector("#desktop-query").value, "사과"); assert.equal(parent.querySelector(".desktop-search").hidden, false);
  }, false, true, false, { native });
});

test("AUTOSAVE 켠 뒤에는 메모 폴더 문서만 저장하고, 저장에 실패하면 멈추고 알려", { skip: !helper }, async () => {
  const native = memoNative({ "가.md": "a", "나.md": "b" }, [], name => name === "preferences_load" ? { revision: "p", preferences: { ...DEFAULT_PREFERENCES, memoAutoSave: true } } : undefined);
  await fixture(async ({ parent, view, calls, resolveDocument, rejectDocument, pick }: any) => {
    const saves = () => calls.filter((call: any) => call.name === "desktop_save_begin").map((call: any) => call.args.request), wait = () => new Promise(resolve => setTimeout(resolve, 2300));
    pick("outside", "밖.md", "x"); click(parent, '[data-action="open"]'); await settle();
    view.dispatch({ changes: { from: 0, insert: "1" } }); await wait(); assert.equal(saves().length, 0, "메모 폴더 밖 문서는 저장하지 않아");
    memoRow(parent, "가.md")!.querySelector<HTMLButtonElement>(".memo-open")!.click(); await settle();
    view.dispatch({ changes: { from: 0, insert: "1" } }); await wait();
    const [first] = saves(); assert.equal(first.documentId, "memo:가.md"); assert.equal(first.expectedRevision, "r:memo:가.md");
    resolveDocument({ requestId: first.requestId, savedBufferVersion: first.bufferVersion, revision: "r2", bytes: 2 }); await settle();
    assert.equal(parent.querySelector('[data-label="save-status"]').textContent, "저장됨"); assert.equal(parent.querySelector(".nw-desktop").dataset.activity, "quiet", "자동 저장은 안내를 띄우지 않아");
    view.dispatch({ changes: { from: 0, insert: "2" } }); await wait(); assert.equal(saves().length, 2); assert.equal(saves()[1].expectedRevision, "r2");
    rejectDocument({ kind: "conflict", message: "다른 프로그램이 바꿨어" }); await settle();
    assert.match(parent.querySelector('[data-label="save-error"]').textContent, /다른 프로그램이 바꿨어/);
    view.dispatch({ changes: { from: 0, insert: "3" } }); await wait(); assert.equal(saves().length, 2, "실패한 뒤에는 스스로 덮지 않아");
    parent.querySelector('.desktop-tab [aria-current="true"]').parentElement.querySelector(".desktop-tab-close").click(); await settle();
    assert.ok(parent.querySelector("dialog[open] #desktop-confirm-title"), "실패한 메모를 닫을 때는 물어");
    parent.querySelector('dialog[open] button[value="cancel"]').click();
    (parent.querySelector("dialog[open]") as any)?.close("cancel"); await settle();
  }, false, true, false, { native });
});

/** 합성 Apple 메모야. 저장 실패와 읽기 오류를 메모마다 정할 수 있어. */
const appleNotes = (titles: string[], { fail = {}, stuck = false, nextError = null as any, result = {} as any } = {}) => {
  let at = 0, ended = false; const imported: string[] = [], scopes: string[] = [];
  const outcome = () => { ended = true; return { imported: imported.length, skipped: 0, changed: 0, locked: [], trashed: 0, failed: [], incomplete: [], remaining: 0, notices: [], folder: "/Users/someone/Documents/NoteWeave", ...result }; };
  const native = memoNative({}, [], (name, args) => {
    if (name === "notes_import_begin") { at = 0; ended = false; imported.length = 0; scopes.push(args.scope); return { importId: "i1" }; }
    if (name === "notes_import_next") {
      if (ended) return Promise.reject({ kind: "cancelled", message: "취소했어" });
      if (nextError) return Promise.reject(nextError);
      const title = titles[at]; return Promise.resolve(title === undefined ? { note: null, pending: false } : { note: { index: at, title, folder: "", html: `<div><u>${title}</u></div>`, images: [], files: [], links: [] }, pending: true });
    }
    if (name === "notes_import_store") {
      const title = titles[args.index], reason = (fail as Record<string, string>)[title];
      if (reason) { if (!stuck) at++; return Promise.reject({ kind: reason.includes("공간") ? "disk_full" : "io", message: reason }); }
      at++; imported.push(args.markdown); return { name: `${title}.md` };
    }
    if (name === "notes_import_finish" || name === "notes_import_cancel") return outcome();
    return undefined;
  });
  return { native, imported, scopes };
};
const startImport = async (parent: HTMLElement) => { click(parent, '[data-action="import-apple-notes"]'); await settle(); dialogButton(parent, "가져오기").click(); await settle(); await settle(); };
const dialogButton = (parent: HTMLElement, text: string) => { const found = [...parent.querySelectorAll<HTMLButtonElement>(".desktop-import-dialog button")].find(button => button.textContent === text); assert.ok(found, `단추가 있어야 해: ${text}`); return found; };

test("IMPORT 실패한 메모를 넘기고, 결과에 빠진 것과 다시 가져오는 길을 모두 보여 줘", { skip: !helper }, async () => {
  const notes = appleNotes(["하나", "둘", "셋"], { fail: { 둘: "디스크가 가득 찼어" }, result: { skipped: 1200, changed: 3, locked: ["통장"], trashed: 2, failed: [{ title: "둘", reason: "디스크가 가득 찼어" }], incomplete: [{ title: "셋", reason: "첨부를 꺼내지 못했어: a.pdf" }], remaining: 7, notices: ["한 번에 20000개까지 가져와"] } });
  await fixture(async ({ parent, calls }: any) => {
    const dialog = parent.querySelector(".desktop-import-dialog"); await startImport(parent);
    assert.equal(notes.imported.length, 2); assert.equal(calls.filter((call: any) => call.name === "notes_import_finish").length, 1);
    assert.ok(dialog.open); const text = dialog.textContent;
    for (const expected of ["메모 2개를 가져왔어요", "~/Documents/NoteWeave", "7개 남았어요", "한 번에 20000개까지", "최근 삭제된 항목에 있는 2개", "통장", "잠금을 푼 뒤", "디스크가 가득 찼어", "a.pdf", "1,200개는 건너뛰었어요", "덮지 않고", "서식이 달라진 메모 2개", "글자만 남겼어요 (2개) 하나, 셋"]) assert.ok(text.includes(expected), expected);
    dialogButton(parent, "바뀐 메모도 가져오기 (3개)").click(); await settle(); await settle(); assert.deepEqual(notes.scopes, ["new", "changed"]);
    dialogButton(parent, "전부 다시 가져오기…").click(); await settle(); assert.deepEqual(notes.scopes, ["new", "changed"], "확인을 받기 전에는 시작하지 않아");
    dialogButton(parent, "전부 다시 가져오기").click(); await settle(); await settle(); assert.deepEqual(notes.scopes, ["new", "changed", "all"]);
  }, false, true, false, { native: notes.native });
});

test("IMPORT 권한이 없으면 까닭을 한 번만 보여 주고, 같은 메모가 두 번 실패하면 멈춰", { skip: !helper }, async () => {
  const denied = "시스템 설정 > 개인정보 보호 및 보안 > 자동화에서 켜";
  await fixture(async ({ parent, calls }: any) => {
    await startImport(parent); assert.equal(calls.filter((call: any) => call.name === "notes_import_finish").length, 1, "오류 뒤에도 결과를 받아");
    assert.equal(parent.querySelector(".desktop-import-dialog").textContent.split(denied).length, 2); assert.ok(dialogButton(parent, "다시 가져오기"));
  }, false, true, false, { native: appleNotes(["하나"], { nextError: { kind: "permission", message: denied }, result: { notices: [denied] } }).native });
  await fixture(async ({ parent, calls }: any) => {
    await startImport(parent); assert.equal(calls.filter((call: any) => call.name === "notes_import_store").length, 2); assert.equal(calls.filter((call: any) => call.name === "notes_import_cancel").length, 1);
    assert.match(parent.querySelector(".desktop-import-dialog").textContent, /가져오지 못했어.*메모 폴더를 쓸 수 없어/);
  }, false, true, false, { native: appleNotes(["하나", "둘"], { fail: { 하나: "메모 폴더를 쓸 수 없어" }, stuck: true }).native });
  await fixture(async ({ parent, calls }: any) => {
    await startImport(parent); assert.equal(calls.filter((call: any) => call.name === "notes_import_store").length, 2, "디스크가 차면 남은 메모를 시도하지 않아"); assert.equal(calls.filter((call: any) => call.name === "notes_import_finish").length, 1);
    assert.match(parent.querySelector(".desktop-import-dialog").textContent, /중간에 멈췄어요 · 메모 1개를 가져왔어요.*남은 공간이 부족해.*확인할 것첫째 안내둘째 안내/);
  }, false, true, false, { native: appleNotes(["하나", "둘", "셋"], { fail: { 둘: "남은 공간이 부족해" }, result: { notices: ["남은 공간이 부족해", "첫째 안내", "둘째 안내"] } }).native });
});

test("IMPORT 도는 동안 편집할 수 있고, 쓰는 중이면 결과 창 대신 아래 줄에 알리고, 취소는 한 번만 보내", { skip: !helper }, async () => {
  let release: Function | undefined; const notes = appleNotes(["하나", "둘"], { result: { remaining: 1 } });
  const native = (name: string, args: any) => name === "notes_import_next" && notes.imported.length === 1 ? new Promise((_, reject) => { release = () => reject({ kind: "cancelled", message: "취소했어" }); }) : notes.native(name, args);
  await fixture(async ({ parent, view, calls, listeners, pick }: any) => {
    pick("outside", "글.md", "x"); click(parent, '[data-action="open"]'); await settle(); await startImport(parent);
    const dialog = parent.querySelector(".desktop-import-dialog"), strip = parent.querySelector(".desktop-import-progress"), action = strip.querySelector("button");
    assert.equal(dialog.open, false); assert.equal(parent.querySelector('[data-action="import-apple-notes"]').disabled, true);
    listeners.get("noteweave:notes-import")({ payload: { importId: "다른 가져오기", phase: "reading", done: 9, total: 9 } });
    listeners.get("noteweave:notes-import")({ payload: { importId: "i1", phase: "reading", done: 56, total: 1234 } }); assert.match(strip.textContent, /메모 1,234개 중 56개/);
    view.dispatch({ changes: { from: 0, insert: "계속 " } }); assert.equal(view.state.doc.toString(), "계속 x"); view.focus();
    action.click(); action.click(); await settle(); release!(); await settle(); await settle();
    assert.equal(calls.filter((call: any) => call.name === "notes_import_cancel").length, 1); assert.equal(calls.some((call: any) => call.name === "notes_import_finish"), false);
    assert.equal(dialog.open, false, "쓰는 중에는 끼어들지 않아"); assert.match(strip.textContent, /멈췄어요 · 메모 1개를 가져왔어요/);
    action.click(); await settle(); assert.ok(dialog.open); assert.match(dialog.textContent, /1개 남았어/); assert.doesNotMatch(dialog.textContent, /취소했어/); assert.equal(strip.hidden, true);
  }, false, true, false, { native });
});

test("ATTACH 메모 폴더 문서에서만 이미지와 첨부를 host에 맡기고, 32MB를 넘거나 거절되면 넣지 않아", { skip: !helper }, async () => {
  let refuse = false;
  const native = memoNative({ "가.md": "글" }, [], name => name === "memo_attach_image" ? refuse ? Promise.reject({ kind: "io", message: "디스크가 가득 찼어" }) : { reference: "%EA%B0%80%20%EC%B2%A8%EB%B6%80/1.png" } : undefined);
  await fixture(async ({ parent, view, calls, pick }: any) => {
    const png = (size = 3) => ({ type: "image/png", name: "image.png", size, arrayBuffer: async () => new Uint8Array([1, 2, 255]).buffer });
    const paste = async (file: any) => { const event: any = new dom.window.Event("paste", { bubbles: true, cancelable: true }); event.clipboardData = { files: [file], types: ["Files"], items: [{ kind: "file", type: file.type }], getData: () => "" }; view.contentDOM.dispatchEvent(event); await settle(); };
    const attached = () => calls.filter((call: any) => call.name === "memo_attach_image"), text = () => view.state.doc.toString(), said = () => parent.querySelector("[data-editor-warning]").textContent;
    pick("outside", "밖.md", "밖"); click(parent, '[data-action="open"]'); await settle(); await paste(png()); assert.equal(attached().length, 0, "메모 폴더 밖 문서는 첨부로 저장하지 않아");
    memoRow(parent, "가.md")!.querySelector<HTMLButtonElement>(".memo-open")!.click(); await settle();
    await paste(png()); assert.deepEqual(attached()[0].args, { documentId: "memo:가.md", data: "AQL/" }); assert.equal(text(), "![붙여넣은 이미지](%EA%B0%80%20%EC%B2%A8%EB%B6%80/1.png)글");
    await paste(png(32 * 1024 * 1024 + 1)); assert.equal(attached().length, 1); assert.match(said(), /32MB를 넘어/);
    refuse = true; const before = text(); await paste(png()); assert.equal(text(), before); assert.match(said(), /디스크가 가득 찼어/);
  }, false, true, false, { native });
});

test("RECENT 닫은 메모를 옮기거나 이름을 바꾸면 ⌘P와 ⇧⌘T가 새 경로를 써", { skip: !helper }, async () => {
  const texts: Record<string, string> = { "가.md": "a", "나.md": "b" }; let recents: any[] = [], broken = false;
  const recent = (name: string) => ({ recentId: `r:${name}`, name: name.slice(name.lastIndexOf("/") + 1), path: `/synthetic/memos/${name}`, updatedAtMs: 1, revision: "r", position: { anchor: 0, head: 0, scrollTop: 0, scrollLeft: 0, readerTop: 0, readerOn: false } });
  const follow = (from: string, to: string) => { texts[to] = texts[from]; delete texts[from]; if (!broken) recents = recents.map(item => item.recentId === `r:${from}` ? recent(to) : item); return memoEntry(to); };
  const native = memoNative(texts, ["업무"], (name, args) => {
    if (name === "recents_record") { const item = recent(args.documentId.slice(5)); recents = [item, ...recents.filter(old => old.recentId !== item.recentId)]; return item; }
    if (name === "recents_list") return [...recents];
    if (name === "recents_open") { const item = recents.find(old => old.recentId === args.recentId); return item ? { recent: item, ticket: memoTicket(item.path.slice(17), texts[item.path.slice(17)]) } : Promise.reject({ kind: "scope", message: "없는 기록" }); }
    if (name === "memo_move") return follow(args.name, `${args.folder}/${args.name}`);
    if (name === "memo_rename") return follow(args.name, `${args.newStem}.md`);
    return undefined;
  });
  await fixture(async ({ parent }: any) => {
    const visit = async (name: string) => { memoRow(parent, name)!.querySelector<HTMLButtonElement>(".memo-open")!.click(); await settle(); parent.querySelector(".desktop-tab:last-child .desktop-tab-close").click(); await settle(); };
    const menu = async (name: string, label: string) => { memoRow(parent, name)!.querySelector<HTMLButtonElement>(".memo-more")!.click(); await settle(); ([...parent.querySelectorAll(".memo-menu button")].find((button: any) => button.textContent === label) as any).click(); await settle(); };
    const paths = () => [...parent.querySelectorAll("[data-recents] [data-recent-id]")].map((button: any) => button.title);
    await visit("가.md"); await menu("가.md", "폴더로 옮기기…"); press(parent.querySelector('[data-picker="move-memo"] input'), "Enter"); await settle();
    assert.deepEqual(paths(), ["/synthetic/memos/업무/가.md"]);
    click(parent, '[data-action="reopen-tab"]'); await settle(); assert.equal(parent.querySelector('[data-label="path"]').textContent, "/synthetic/memos/업무/가.md");
    await visit("나.md"); await menu("나.md", "이름 바꾸기"); parent.querySelector(".memo-rename input").value = "다"; parent.querySelector(".memo-rename").dispatchEvent(new dom.window.Event("submit", { cancelable: true })); await settle();
    assert.ok(paths().includes("/synthetic/memos/다.md")); assert.equal(paths().includes("/synthetic/memos/나.md"), false);
    // host가 기록을 고치지 못하면 말없이 넘기지 않아.
    broken = true; await visit("다.md"); await menu("다.md", "이름 바꾸기"); parent.querySelector(".memo-rename input").value = "라"; parent.querySelector(".memo-rename").dispatchEvent(new dom.window.Event("submit", { cancelable: true })); await settle();
    assert.match(parent.querySelector('[data-label="message"]').textContent, /바꿨어요\. 최근 문서에는 옛 위치가 남아 있어/);
  }, false, true, false, { native });
});

test("AUTOSAVE 저장하는 동안 메뉴를 닫지 않고 마지막 동작을 이어서 하며, 뒤에 있는 탭의 실패에는 이름을 붙여", { skip: !helper }, async () => {
  const native = memoNative({ "가.md": "a", "나.md": "b" }, [], name => name === "preferences_load" ? { revision: "p", preferences: { ...DEFAULT_PREFERENCES, memoAutoSave: true } } : undefined);
  await fixture(async ({ parent, view, calls, listeners, resolveDocument, rejectDocument }: any) => {
    const saves = () => calls.filter((call: any) => call.name === "desktop_save_begin").map((call: any) => call.args.request), wait = () => new Promise(resolve => setTimeout(resolve, 2300));
    const tab = (name: string) => [...parent.querySelectorAll(".desktop-tab-open")].find((button: any) => button.textContent.includes(name)) as HTMLButtonElement;
    const shown = () => parent.querySelector('.desktop-tab-open[aria-current="true"]').textContent;
    for (const name of ["가.md", "나.md"]) { memoRow(parent, name)!.querySelector<HTMLButtonElement>(".memo-open")!.click(); await settle(); }
    view.dispatch({ changes: { from: 0, insert: "1" } }); await new Promise(resolve => setTimeout(resolve, 1700));
    memoRow(parent, "가.md")!.querySelector<HTMLButtonElement>(".memo-more")!.click(); await new Promise(resolve => setTimeout(resolve, 600));
    assert.equal(saves().length, 1); assert.ok(parent.querySelector(".memo-menu"), "저장이 시작돼도 열린 메뉴를 닫지 않아");
    assert.equal(tab("가.md").disabled, false); click(parent, '[data-action="new-document"]'); tab("가.md").click(); await settle();
    assert.match(shown(), /나\.md/, "저장이 끝나기 전에는 옮기지 않아");
    resolveDocument({ requestId: saves()[0].requestId, savedBufferVersion: saves()[0].bufferVersion, revision: "r2", bytes: 2 }); await settle();
    assert.match(shown(), /가\.md/); assert.equal(calls.some((call: any) => call.name === "desktop_new_document"), false, "마지막 동작만 해");
    tab("나.md").click(); await settle(); view.dispatch({ changes: { from: 0, insert: "2" } }); tab("가.md").click(); await wait(); assert.equal(saves().length, 2);
    rejectDocument({ kind: "io", message: "디스크 오류" }); await settle(); assert.match(parent.querySelector('[data-label="message"]').textContent, /^나\.md · 디스크 오류/);
    // 저장 중에 종료가 시작되면 기다리던 동작을 버리고 종료부터 확인해.
    view.dispatch({ changes: { from: 0, insert: "3" } }); await wait(); assert.equal(saves().length, 3); click(parent, '[data-action="new-document"]'); prepareAppExit(listeners);
    resolveDocument({ requestId: saves()[2].requestId, savedBufferVersion: saves()[2].bufferVersion, revision: "r3", bytes: 2 }); await settle();
    assert.equal(calls.some((call: any) => call.name === "desktop_new_document"), false); assert.ok(parent.querySelector("dialog[open] #desktop-confirm-title"));
    (parent.querySelector("dialog[open]") as any).close("cancel"); await settle();
  }, false, true, false, { native });
});

test("SEARCH 새 검색어 아래에 옛 본문 결과를 두지 않고, 덜 나온 까닭을 구분하고, 확장자로는 찾지 않아", { skip: !helper }, async () => {
  const waiting: Function[] = [], hit = { name: "업무/시장.md", titleMatched: false, line: 1, column: 0, excerpt: "사과", matchFrom: 0, matchTo: 2, count: 1 };
  const base = memoNative({ "업무/시장.md": "사과", "열린.md": "글" }, ["업무"]);
  const native = (name: string, args: any) => name === "memo_search" ? new Promise(resolve => waiting.push(resolve)) : name === "memo_list" ? { ...base(name, args), skippedFolders: ["업무/잠김"] } : base(name, args);
  await fixture(async ({ parent, view }: any) => {
    const filter = parent.querySelector(".memo-filter"), status = () => parent.querySelector(".memo-search-status").textContent, pause = () => new Promise(resolve => setTimeout(resolve, 260));
    memoRow(parent, "열린.md")!.querySelector<HTMLButtonElement>(".memo-open")!.click(); await settle(); view.dispatch({ changes: { from: 0, insert: "새 " } });
    typeInto(filter, "사과"); await pause(); waiting.shift()!({ hits: [hit], complete: false, scannedFiles: 1, skippedFiles: 0 }); await settle();
    assert.ok(memoRow(parent, "업무/시장.md")); assert.doesNotMatch(status(), /좁혀/); assert.match(status(), /읽지 못한 폴더에서는 찾지 못했어요: 업무 › 잠김/);
    typeInto(filter, "사과나"); assert.equal(memoRow(parent, "업무/시장.md"), null); await pause();
    waiting.shift()!({ hits: Array.from({ length: 500 }, (_, index) => ({ ...hit, name: `${index}.md` })), complete: false, scannedFiles: 500, skippedFiles: 0 }); await settle(); assert.match(status(), /500개만 보여.*좁혀/);
    typeInto(filter, "md"); await pause(); waiting.shift()!({ hits: [], complete: true, scannedFiles: 2, skippedFiles: 0 }); await settle(); assert.equal(memoRow(parent, "열린.md"), null);
    typeInto(filter, "시장"); filter.focus(); filter.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true, cancelable: true })); assert.equal(document.activeElement, filter, "조합을 끝내는 Enter로는 옮기지 않아");
    typeInto(filter, ""); await settle();
  }, false, true, false, { native });
});

test("FOLDER 다른 창에서 접은 폴더를 다시 펼치지 않고, 지금 폴더 이름을 치면 이미 있다고 알려", { skip: !helper }, async () => {
  const store = new Map<string, string>(), key = "noteweave.memo-folders-open", before = Object.getOwnPropertyDescriptor(globalThis, "localStorage"); let full = false;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (name: string) => store.get(name) ?? null, setItem: (name: string, value: string) => { if (full) throw new Error("가득 찼어"); store.set(name, value); } } });
  try {
    store.set(key, '["업무"]');
    await fixture(async ({ parent }: any) => {
      const toggle = (name: string) => parent.querySelector(`[data-memo-folder="${name}"]`), open = (name: string) => toggle(name).getAttribute("aria-expanded");
      memoRow(parent, "업무/가.md")!.querySelector<HTMLButtonElement>(".memo-more")!.click(); await settle(); ([...parent.querySelectorAll(".memo-menu button")].find((button: any) => button.textContent === "폴더로 옮기기…") as any).click(); await settle();
      const picker = parent.querySelector('[data-picker="move-memo"]'); typeInto(picker.querySelector("input"), "업무"); await settle(); assert.match(picker.textContent, /이미 이 폴더에 있어/); picker.close(); await settle();
      store.set(key, "[]"); toggle("살림").click(); assert.deepEqual(JSON.parse(store.get(key)!), ["살림"]);
      full = true; toggle("업무").click(); toggle("살림").click(); assert.deepEqual([open("업무"), open("살림")], ["true", "false"], "저장하지 못하면 이 창의 기억을 써");
    }, false, true, false, { native: memoNative({ "업무/가.md": "a", "살림/나.md": "b" }, ["업무", "살림"]) });
  } finally { if (before) Object.defineProperty(globalThis, "localStorage", before); else delete (globalThis as any).localStorage; }
});

test("IMPORT 안 본 결과는 다시 열 때 먼저 보여 주고, 마지막 정리 중의 취소는 멈춘 것으로 적지 않아", { skip: !helper }, async () => {
  let finish: Function | undefined; const notes = appleNotes(["하나"]);
  const native = (name: string, args: any) => name === "notes_import_finish" ? new Promise(resolve => { finish = () => resolve(notes.native(name, args)); }) : notes.native(name, args);
  await fixture(async ({ parent, view, pick }: any) => {
    pick("outside", "글.md", "x"); click(parent, '[data-action="open"]'); await settle(); await startImport(parent); view.focus();
    const dialog = parent.querySelector(".desktop-import-dialog"), strip = parent.querySelector(".desktop-import-progress"); strip.querySelector("button").click(); finish!(); await settle(); await settle();
    assert.equal(dialog.open, false); assert.match(strip.textContent, /메모 1개를 가져왔어/); assert.doesNotMatch(strip.textContent, /멈췄어/);
    click(parent, '[data-action="import-apple-notes"]'); await settle(); assert.match(dialog.textContent, /메모 1개를 가져왔어.*일반 목록으로 옮겼어/); dialogButton(parent, "닫기").click(); await settle();
    click(parent, '[data-action="import-apple-notes"]'); await settle(); assert.ok(dialogButton(parent, "가져오기"), "본 결과는 다시 띄우지 않아");
  }, false, true, false, { native });
});
