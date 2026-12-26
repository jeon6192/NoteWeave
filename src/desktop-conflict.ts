import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { DesktopReadTicket, DesktopReadChunk } from "./desktop-contract.ts";
export const COMPARE_LIMIT = 8 * 1024 * 1024;
type Options = {
  parent: HTMLElement;
  retry: (documentId: string) => Promise<DesktopReadTicket>;
  read: (ticket: DesktopReadTicket) => Promise<DesktopReadChunk>;
  cancelRead: (ticket: DesktopReadTicket) => Promise<unknown>;
};
/** 비교 전용: source 등록 해제·metadata 적용·원본 편집기 변경 권한이 없어. */
export function createDesktopConflict(options: Options) {
  const modal = document.createElement("dialog"); modal.dataset.diskCompare = "";
  modal.innerHTML = `<h2>디스크와 비교</h2><p>읽기 전용 비교 · 원본 저장 상태는 그대로예요. 자동 병합·덮어쓰기는 하지 않아요.</p><p data-compare-status role="status"></p><div class="desktop-compare-columns"><section><h3>편집 중인 내용</h3><div data-compare-source></div></section><section><h3>새로 읽은 디스크</h3><div data-compare-disk></div></section></div><button type="button" data-compare-close>닫기 / 읽기 취소</button>`;
  options.parent.append(modal);
  const status = modal.querySelector<HTMLElement>("[data-compare-status]")!;
  let generation = 0, disposed = false, views: EditorView[] = [], ticket: DesktopReadTicket | null = null;
  let isCurrent: (() => boolean) | null = null;
  let finish: (() => void) | null = null;
  const destroyViews = () => { for (const view of views) view.destroy(); views = []; };
  let cleanup: Promise<unknown> | null = null;
  const cancelCurrent = () => {
    const read = ticket; ticket = null;
    if (read) cleanup = options.cancelRead(read);
    return cleanup;
  };
  const close = () => { generation++; void cancelCurrent()?.catch(() => {}); destroyViews(); if (modal.open) modal.close(); finish?.(); finish = null; };
  modal.querySelector<HTMLButtonElement>("button")!.onclick = close;
  modal.addEventListener("cancel", event => { event.preventDefault(); close(); });
  const view = (selector: string, doc: Text) => {
    const host = modal.querySelector<HTMLElement>(selector)!; host.replaceChildren();
    views.push(new EditorView({ parent: host, state: EditorState.create({ doc,
      extensions: [EditorState.readOnly.of(true), EditorView.editable.of(false), EditorView.theme({ "&": { height: "55vh" }, ".cm-scroller": { overflow: "auto" } })] }) }));
  };
  return {
    get isOpen() { return modal.open; }, close,
    checkCurrent() { if (modal.open && isCurrent && !isCurrent()) close(); },
    async open(source: { documentId: string; doc: Text; valid: () => boolean }) {
      if (disposed || modal.open) return;
      if (source.doc.length > COMPARE_LIMIT) throw new Error("문서가 커서 비교할 수 없어요(약 800만 자까지). 편집과 저장은 계속할 수 있어요");
      isCurrent = source.valid; cleanup = null;
      const focus = document.activeElement as HTMLElement | null, epoch = ++generation;
      destroyViews(); view("[data-compare-source]", source.doc);
      modal.querySelector("[data-compare-disk]")!.replaceChildren();
      status.textContent = "디스크의 파일을 읽을 준비를 하고 있어요";
      const closed = new Promise<void>(resolve => { finish = resolve; });
      modal.showModal();
      const valid = () => !disposed && generation === epoch && source.valid();
      try {
        const received = await options.retry(source.documentId);
        if (!received || received.documentId !== source.documentId || typeof received.readId !== "string" || !received.readId) throw new Error("다른 문서의 응답이라 비교하지 않았어요");
        ticket = received;
        if (!valid()) throw new Error("비교 읽기 취소");
        if (!Number.isSafeInteger(ticket.bytes) || ticket.bytes < 0 || ticket.bytes > COMPARE_LIMIT) throw new Error("디스크의 파일이 8MB를 넘거나 읽을 수 없어서 비교하지 못했어요");
        const reading = ticket;
        let doc = Text.empty, units = 0, carry = "", chunks = 0;
        for (;;) {
          const chunk = await options.read(reading);
          // Native는 done 응답과 함께 read binding을 이미 은퇴시켜. 재cancel하지 않아.
          if (chunk.done === true) ticket = null;
          if (!valid()) throw new Error("문서가 바뀌어 비교를 중단했어요");
          if (typeof chunk.text !== "string" || typeof chunk.done !== "boolean") throw new Error("비교 읽기 응답 오류");
          if (++chunks > 4096 || !chunk.done && !chunk.text.length) throw new Error("디스크의 파일을 끝까지 읽지 못했어요");
          units += chunk.text.length;
          if (units > COMPARE_LIMIT) throw new Error("디스크의 파일이 커서 비교하지 못했어요");
          // CRLF는 CM의 줄 구분으로만 표현하고 원본 버퍼·디스크에는 쓰지 않아.
          let text = carry + chunk.text; carry = !chunk.done && text.endsWith("\r") ? "\r" : "";
          if (carry) text = text.slice(0, -1);
          if (text) doc = doc.append(Text.of(text.replace(/\r\n?/g, "\n").split("\n")));
          status.textContent = `디스크의 파일을 읽는 중 · ${units.toLocaleString()}자`;
          if (chunk.done) {
            const meta = chunk.metadata;
            if (!meta || meta.documentId !== reading.documentId || !meta.revision || meta.bytes !== reading.bytes || meta.bom !== reading.bom) throw new Error("읽는 동안 디스크의 파일이 바뀌었어요");
            view("[data-compare-disk]", doc); status.textContent = "읽기 전용 비교 · 디스크의 파일은 바꾸지 않아요"; break;
          }
        }
      } catch (error) { if (!disposed && generation === epoch) status.textContent = `비교하지 못했어요: ${error instanceof Error ? error.message : String(error)}. 편집 중인 내용은 그대로예요`; }
      finally {
        try { await cancelCurrent(); } catch { if (valid()) status.textContent += " · 읽기 정리 실패"; }
        // 취소/전환도 진행 중 native 응답이 돌아온 뒤에만 작업 잠금을 해제해.
        if (generation !== epoch || disposed) close();
      }
      await closed;
      destroyViews(); if (!disposed && focus?.isConnected) focus.focus();
    },
    dispose() { disposed = true; close(); destroyViews(); modal.remove(); },
  };
}
