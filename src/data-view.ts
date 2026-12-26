// 원문을 바꾸지 않고 보여 주기만 하는 화면(JSON 트리, 표)이 함께 쓰는 약속이야.
export type DataView<State> = {
  readonly element: HTMLElement;
  /** text가 null이면 너무 큰 문서야. focusAt이 null이면 보던 자리를 이어 가. */
  show(text: string | null, focusAt: number | null, state?: State | null): void;
  clear(): void;
  reveal(position: number): void;
  state(): State | null;
  // 사용자가 들어올 때와 다른 항목을 골랐으면 그 항목의 원문 위치야.
  movedTo(): number | null;
  setStyle(fontFamily: string, fontSize: number): void;
  focus(): void;
};
export type DataViewOptions = { onOpenSource: (position: number) => void; onCopy: (text: string, label: string) => void };
export const DATA_VIEW_LIMIT_UTF16 = 8 * 1024 * 1024;

export const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = "") => {
  const node = document.createElement(tag); node.className = className; node.textContent = text; return node;
};
export const makeButton = (label: string, run: () => void) => {
  const node = make("button", "nw-json-button", label); node.type = "button"; node.onclick = run; return node;
};
// 줄바꿈·방향 바꿈 같은 보이지 않는 글자가 행 모양을 바꾸지 못하게 해.
export const visible = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, char => char === "\n" ? "↵" : char === "\t" ? "⇥" : "\ufffd");
export const shorten = (text: string, limit: number) => {
  if (text.length <= limit) return text;
  const code = text.charCodeAt(limit - 1);
  return `${text.slice(0, code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit)}…`;
};
