// JSON 원문을 값으로 바꾸지 않고 위치만 읽어. 큰 정수·키 순서·중복 키·이스케이프가 원문 그대로 남아.
// 재귀를 쓰지 않아서 깊은 중첩에서도 호출 스택이 넘치지 않아.
export const JSON_OBJECT = 0, JSON_ARRAY = 1, JSON_STRING = 2, JSON_NUMBER = 3, JSON_ATOM = 4;
// JSON Lines에서 문법이 틀린 줄이야. 글자 그대로 한 항목으로 둬.
export const JSON_BROKEN = 5;
export const JSON_NODE_LIMIT = 500_000;

// limited는 문법은 맞는데 항목이 많아서 멈춘 경우야.
export type JsonError = { at: number; reason: string; limited?: true };
// 노드는 원문 순서(부모가 자식보다 앞)로 놓여. next[i]는 i의 하위가 끝난 다음 번호야.
export type JsonDoc = {
  readonly text: string; readonly count: number;
  readonly kind: Uint8Array; readonly parent: Int32Array; readonly next: Int32Array;
  readonly keyFrom: Int32Array; readonly keyTo: Int32Array; readonly from: Int32Array; readonly to: Int32Array;
  readonly size: Int32Array; readonly order: Int32Array;
  readonly duplicate: Uint8Array; readonly open: Uint8Array;
  readonly error: JsonError | null;
  readonly brokenLines?: number;
};

const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const WORD = /[\p{L}\p{N}_$.+-]/u;

function skipSpace(text: string, at: number): number {
  for (;; at++) {
    const code = text.charCodeAt(at);
    if (code !== 32 && code !== 10 && code !== 13 && code !== 9) return at;
  }
}
// 닫는 따옴표 다음 위치를 돌려줘. 잘못된 문자열은 이유를 돌려줘.
function stringEnd(text: string, start: number): number | JsonError {
  for (let at = start + 1; at < text.length; at++) {
    const code = text.charCodeAt(at);
    if (code === 34) return at + 1;
    if (code < 32) return { at, reason: code === 10 || code === 13 ? "문자열이 닫히지 않은 채 줄이 끝났어요" : "문자열 안의 탭·제어 문자는 \\t처럼 적어야 해요" };
    if (code !== 92) continue;
    const escaped = text[at + 1];
    if (escaped === "u") {
      if (!/^[0-9a-fA-F]{4}$/.test(text.slice(at + 2, at + 6))) return { at, reason: "\\u 뒤에는 16진수 네 자리가 필요해요" };
      at += 5;
    } else if (escaped !== undefined && "\"\\/bfnrt".includes(escaped)) at++;
    else return { at, reason: escaped === undefined ? "문자열이 닫히지 않았어요" : "쓸 수 없는 \\ 표기예요" };
  }
  return { at: start, reason: "문자열이 닫히지 않았어요" };
}
function unexpected(text: string, at: number, wanted: string): JsonError {
  if (at >= text.length) return { at: text.length, reason: text.trim() ? `${wanted} 자리인데 문서가 끝났어요` : "내용이 비어 있어요" };
  const char = String.fromCodePoint(text.codePointAt(at)!);
  if (char === "/" && (text[at + 1] === "/" || text[at + 1] === "*")) return { at, reason: "주석은 표준 JSON이 아니에요" };
  if (char === "'") return { at, reason: "작은따옴표 대신 큰따옴표를 써야 해요" };
  if (/\s|\ufeff/.test(char)) return { at, reason: "표준 JSON에서 쓸 수 없는 공백 문자가 있어요" };
  return { at, reason: `${wanted} 자리에 '${char}' 문자가 있어요` };
}

export function decodeJsonString(raw: string): string {
  if (!raw.includes("\\")) return raw.slice(1, -1);
  return JSON.parse(raw) as string;
}

type Nodes = { -readonly [K in Exclude<keyof JsonDoc, "text" | "error" | "brokenLines">]: JsonDoc[K] };
const newNodes = (): Nodes => {
  const bytes = () => new Uint8Array(1024), numbers = () => new Int32Array(1024);
  return { count: 0, kind: bytes(), duplicate: bytes(), open: bytes(), parent: numbers(), next: numbers(), keyFrom: numbers(), keyTo: numbers(), from: numbers(), to: numbers(), size: numbers(), order: numbers() };
};
// 새 항목 자리를 만들어. 버린 줄이 쓰던 자리일 수 있어서 모든 값을 새로 적어.
function addNode(nodes: Nodes, type: number, container: number, from: number, to: number, keyFrom: number, keyTo: number): number {
  const index = nodes.count++;
  if (index === nodes.kind.length) {
    const bytes = (old: Uint8Array) => { const wider = new Uint8Array(index * 2); wider.set(old); return wider; };
    const numbers = (old: Int32Array) => { const wider = new Int32Array(index * 2); wider.set(old); return wider; };
    nodes.kind = bytes(nodes.kind); nodes.duplicate = bytes(nodes.duplicate); nodes.open = bytes(nodes.open);
    nodes.parent = numbers(nodes.parent); nodes.next = numbers(nodes.next); nodes.keyFrom = numbers(nodes.keyFrom); nodes.keyTo = numbers(nodes.keyTo);
    nodes.from = numbers(nodes.from); nodes.to = numbers(nodes.to); nodes.size = numbers(nodes.size); nodes.order = numbers(nodes.order);
  }
  nodes.kind[index] = type; nodes.parent[index] = container; nodes.next[index] = index + 1; nodes.keyFrom[index] = keyFrom; nodes.keyTo[index] = keyTo;
  nodes.from[index] = from; nodes.to[index] = to; nodes.size[index] = nodes.duplicate[index] = nodes.open[index] = 0;
  nodes.order[index] = container < 0 ? 0 : nodes.size[container]++;
  return index;
}

export function parseJson(text: string, limit = JSON_NODE_LIMIT): JsonDoc {
  const nodes = newNodes(), error = readValue(nodes, text, 0, -1, limit);
  return { text, ...nodes, error };
}
// text에서 값 하나를 읽어 root 아래에 넣어. offset은 전체 원문에서 text가 시작하는 위치이고, 오류 위치는 text 안의 위치야.
function readValue(nodes: Nodes, text: string, offset: number, root: number, limit: number): JsonError | null {
  const names: (Map<string, number> | null)[] = [];
  let at = 0, container = root, error: JsonError | null = null, pendingFrom = -1, pendingTo = -1;
  let state: "value" | "first-value" | "key" | "first-key" | "next" = "value";
  const add = (type: number, start: number, end: number) => {
    const keyed = pendingFrom >= 0, index = addNode(nodes, type, container, start + offset, end + offset, keyed ? pendingFrom + offset : -1, keyed ? pendingTo + offset : -1);
    if (keyed) {
      const known = names[names.length - 1]!, name = decodeJsonString(text.slice(pendingFrom, pendingTo)), first = known.get(name);
      if (first === undefined) known.set(name, index); else nodes.duplicate[first] = nodes.duplicate[index] = 1;
      pendingFrom = pendingTo = -1;
    }
    return index;
  };
  const close = () => {
    nodes.to[container] = ++at + offset; nodes.next[container] = nodes.count; nodes.open[container] = 0;
    names.pop(); container = nodes.parent[container]; state = "next";
  };
  while (!error) {
    at = skipSpace(text, at);
    const char = text[at];
    if (state === "next") {
      if (container === root) { if (at < text.length) error = unexpected(text, at, "문서 끝"); break; }
      const object = nodes.kind[container] === JSON_OBJECT;
      if (char === ",") { at++; state = object ? "key" : "value"; }
      else if (char === (object ? "}" : "]")) close();
      else error = unexpected(text, at, object ? ", 또는 }" : ", 또는 ]");
      continue;
    }
    if (state === "key" || state === "first-key") {
      if (char === "}") {
        if (state === "first-key") { close(); continue; }
        error = { at, reason: "마지막 항목 뒤의 쉼표는 표준 JSON이 아니에요" }; break;
      }
      if (char !== "\"") { error = unexpected(text, at, "큰따옴표로 감싼 키"); break; }
      const end = stringEnd(text, at);
      if (typeof end !== "number") { error = end; break; }
      const colon = skipSpace(text, end);
      if (text[colon] !== ":") { error = unexpected(text, colon, ":"); break; }
      pendingFrom = at; pendingTo = end; at = colon + 1; state = "value";
      continue;
    }
    if (char === "]" && container !== root && nodes.kind[container] === JSON_ARRAY) {
      if (state === "first-value") { close(); continue; }
      error = { at, reason: "마지막 항목 뒤의 쉼표는 표준 JSON이 아니에요" }; break;
    }
    if (nodes.count >= limit) { error = { at, reason: `항목이 ${limit.toLocaleString()}개를 넘어 읽기를 멈췄어요`, limited: true }; break; }
    if (char === "{" || char === "[") {
      container = add(char === "{" ? JSON_OBJECT : JSON_ARRAY, at, at + 1);
      nodes.open[container] = 1; names.push(char === "{" ? new Map() : null);
      at++; state = char === "{" ? "first-key" : "first-value";
      continue;
    }
    if (char === "\"") {
      const end = stringEnd(text, at);
      if (typeof end !== "number") { error = end; break; }
      add(JSON_STRING, at, end); at = end; state = "next";
      continue;
    }
    const atom = char === "t" ? "true" : char === "f" ? "false" : char === "n" ? "null" : "";
    let end = -1;
    if (atom) { if (text.startsWith(atom, at)) end = at + atom.length; }
    else { NUMBER.lastIndex = at; if (NUMBER.test(text)) end = NUMBER.lastIndex; }
    if (end < 0 || end < text.length && WORD.test(text[end])) {
      error = char !== undefined && /[-+.\d]/.test(char) ? { at, reason: "숫자 표기가 올바르지 않아요" }
        : char !== undefined && WORD.test(char) ? { at, reason: "true, false, null이 아닌 글자는 큰따옴표로 감싸야 해요" } : unexpected(text, at, "값");
      break;
    }
    add(atom ? JSON_ATOM : JSON_NUMBER, at, end); at = end; state = "next";
  }
  // 오류로 멈추면 닫히지 않은 묶음은 읽은 데까지만 범위로 잡고 open 표시를 남겨.
  for (let node = container; node !== root; node = nodes.parent[node]) {
    nodes.next[node] = nodes.count; nodes.to[node] = Math.max(nodes.from[node] + 1, Math.min(error?.at ?? text.length, text.length) + offset);
  }
  return error;
}
// 한 줄에 값이 하나씩 있는 JSON Lines야. 줄을 하나의 배열로 묶고, 틀린 줄이 있어도 나머지 줄은 읽어. 빈 줄은 건너뛰어.
export function parseJsonLines(text: string, limit = JSON_NODE_LIMIT): JsonDoc {
  const nodes = newNodes(), root = addNode(nodes, JSON_ARRAY, -1, 0, text.length, -1, -1);
  let error: JsonError | null = null, brokenLines = 0;
  for (let at = 0; at < text.length;) {
    const found = text.indexOf("\n", at), end = found < 0 ? text.length : found, line = text.slice(at, end);
    if (line.trim()) {
      const start = nodes.count, order = nodes.size[root], problem = readValue(nodes, line, at, root, limit);
      if (problem) { nodes.count = start; nodes.size[root] = order; }
      if (problem?.limited) { error = { at, reason: "", limited: true }; nodes.open[root] = 1; break; }
      if (problem) {
        error ??= { at: at + problem.at, reason: problem.reason }; brokenLines++;
        addNode(nodes, JSON_BROKEN, root, at + line.search(/\S/), at + line.trimEnd().length, -1, -1);
      }
    }
    at = end + 1;
  }
  nodes.next[root] = nodes.count;
  return { text, ...nodes, error: error ?? (nodes.size[root] ? null : { at: 0, reason: "내용이 비어 있어요" }), brokenLines };
}

export const isContainer = (doc: JsonDoc, node: number) => doc.kind[node] <= JSON_ARRAY;
export const nodeStart = (doc: JsonDoc, node: number) => doc.keyFrom[node] >= 0 ? doc.keyFrom[node] : doc.from[node];
export const nodeKey = (doc: JsonDoc, node: number) => doc.keyFrom[node] >= 0 ? decodeJsonString(doc.text.slice(doc.keyFrom[node], doc.keyTo[node])) : null;

// 위치가 들어 있는 가장 안쪽 항목이야. 항목 사이의 공백은 그 항목들을 감싼 묶음으로 봐.
export function nodeAt(doc: JsonDoc, position: number): number {
  if (!doc.count) return -1;
  let low = 0, high = doc.count - 1;
  while (low < high) { const middle = (low + high + 1) >> 1; if (nodeStart(doc, middle) <= position) low = middle; else high = middle - 1; }
  while (doc.parent[low] >= 0 && doc.to[low] < position) low = doc.parent[low];
  return low;
}

// 커서에 가장 가까운 항목이야. 항목의 첫 글자 앞이면 그 항목, 들여쓰기 안이면 그 줄의 항목, 쉼표 뒤면 쉼표 앞의 항목으로 봐.
export function nodeNear(doc: JsonDoc, position: number): number {
  const starting = nodeAt(doc, position);
  if (starting >= 0 && nodeStart(doc, starting) === position) return starting;
  let at = position;
  while (at > 0 && (doc.text[at - 1] === " " || doc.text[at - 1] === "\t")) at--;
  if (at === 0 || doc.text[at - 1] === "\n") at = skipSpace(doc.text, position);
  else if (doc.text[at - 1] === ",") { at--; while (at > 0 && " \t".includes(doc.text[at - 1])) at--; }
  else at = position;
  return nodeAt(doc, at);
}

// RFC 9535 표기야. 점 표기를 쓸 수 없는 이름은 대괄호와 따옴표로 감싸.
export function jsonPath(doc: JsonDoc, node: number): string {
  const parts: string[] = [];
  for (; doc.parent[node] >= 0; node = doc.parent[node]) {
    const key = nodeKey(doc, node);
    parts.push(key === null ? `[${doc.order[node]}]` : /^[A-Za-z_\u0080-\ud7ff\ue000-\uffff][\w\u0080-\ud7ff\ue000-\uffff]*$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`);
  }
  return `$${parts.reverse().join("")}`;
}

// 문자열은 따옴표와 이스케이프를 푼 글자, 나머지는 원문 그대로야. 짝 없는 서로게이트는 클립보드에서 다른 글자로 바뀌니 원문 표기로 남겨.
export function jsonCopyText(doc: JsonDoc, node: number): string {
  const raw = doc.text.slice(doc.from[node], doc.to[node]);
  if (doc.kind[node] !== JSON_STRING) return raw;
  const value = decodeJsonString(raw);
  return /\p{Surrogate}/u.test(value) ? raw : value;
}

export type SpaceChange = { from: number; to: number; insert: string };
// 토큰 사이의 공백만 바꿔. 토큰과 문서 맨 앞뒤의 공백은 건드리지 않아. 결과가 limit을 넘으면 null이야.
export function jsonSpacing(text: string, indent: string | null, limit: number): SpaceChange[] | null {
  const changes: SpaceChange[] = [];
  let depth = 0, at = skipSpace(text, 0), length = at;
  while (at < text.length) {
    const char = text[at];
    let end = at + 1;
    if (char === "\"") end = stringEnd(text, at) as number;
    else if (!"{}[],:".includes(char)) while (end < text.length && !" \t\r\n{}[],:".includes(text[end])) end++;
    if (char === "{" || char === "[") depth++;
    const start = skipSpace(text, end), following = text[start], closing = following === "}" || following === "]";
    length += end - at;
    if (following === undefined) { length += start - end; break; }
    if (closing) depth--;
    const opening = char === "{" || char === "[", breaks = indent !== null && (opening || char === "," || closing) && !(opening && closing);
    // 깊은 중첩은 들여쓰기만으로도 커져서 글자를 만들기 전에 길이로 먼저 막아.
    length += breaks ? 1 + depth * indent.length : indent !== null && char === ":" ? 1 : 0;
    if (length > limit) return null;
    const insert = breaks ? `\n${indent.repeat(depth)}` : indent !== null && char === ":" ? " " : "";
    if (text.slice(end, start) !== insert) changes.push({ from: end, to: start, insert });
    at = start;
  }
  return length > limit ? null : changes;
}
