import { Decoration, EditorView, ViewPlugin } from "@codemirror/view";
import type { DecorationSet, ViewUpdate } from "@codemirror/view";
import type { Range } from "@codemirror/state";
import type { Extension } from "@codemirror/state";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { styleTags, Tag, tags } from "@lezer/highlight";
import { BRACKET_COLORS, COLUMN_COLORS } from "./editor-aids.ts";
import { themeCatalog } from "./theme-catalog.ts";

export type ThemeId = (typeof themeCatalog)[number]["id"];
type SemanticToken = "background" | "foreground" | "editorForeground" | "panel" | "muted" | "accent" | "selection" | "editorSelection" | "editorSelectionText" | "border" | "error";
type SyntaxToken = "comment" | "keyword" | "string" | "number" | "atom" | "typeName" | "functionName" | "name" | "variableName" | "operator" | "punctuation";
type MarkdownToken = `heading${1 | 2 | 3 | 4 | 5 | 6}` | "strong" | "emphasis" | "quote" | "code" | "codeBlock" | "link" | "url" | "list" | "listMark" | "separator";
export type ThemeDefinition = {
  readonly id: string; readonly label: string; readonly mode: "dark" | "light";
  readonly semantic: Readonly<Record<SemanticToken, string>>;
  readonly syntax: Readonly<Record<SyntaxToken, string>>;
  readonly markdown: Readonly<Record<MarkdownToken, string>>;
  readonly sources: readonly Readonly<Record<string, string>>[];
  readonly spdx: string | null; readonly notices: readonly string[];
  readonly modifications: readonly string[]; readonly mapping: string;
};
export const THEMES: readonly ThemeDefinition[] = themeCatalog;
export function getTheme(id: string): ThemeDefinition {
  const theme = THEMES.find(value => value.id === id);
  if (!theme) throw new Error("지원하지 않는 앱 테마예요");
  return theme;
}

// 기본 문법은 목록 기호를 다른 기호와, 코드 블록을 인라인 코드와 같은 태그로 묶어서 따로 색을 줄 수 없어.
const listMark = Tag.define(tags.processingInstruction), codeBlock = Tag.define(tags.monospace);
export const markdownThemeTags = { props: [styleTags({ ListMark: listMark, CodeText: codeBlock })] };

const selectionMark = Decoration.mark({ class: "nw-selection-text" });
const selectedText = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) { this.decorations = this.mark(view); }
  update(update: ViewUpdate) {
    if (update.docChanged || update.selectionSet || update.viewportChanged) this.decorations = this.mark(update.view);
  }
  private mark(view: EditorView): DecorationSet {
    const marks: Range<Decoration>[] = [];
    // CodeMirror가 그리는 배경은 글자색을 바꾸지 않으므로 가시 범위의 선택 글자만 표시해.
    for (const visible of view.visibleRanges) {
      for (const selected of view.state.selection.ranges) {
        if (selected.from >= visible.to) break;
        const from = Math.max(visible.from, selected.from), to = Math.min(visible.to, selected.to);
        if (from < to) marks.push(selectionMark.range(from, to));
      }
    }
    return Decoration.set(marks);
  }
}, { decorations: value => value.decorations });

/** 괄호와 CSV 열에 돌려 쓸 색이야. 그 테마의 색 가운데 서로 다르고 바탕에서 읽히는 것만 골라. */
export function rainbow(id: string, count: number): string[] {
  const { syntax: c, markdown: m, semantic: s } = getTheme(id), rgb = (hex: string) => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16));
  const apart = (a: string, b: string) => { const other = rgb(b); return Math.hypot(...rgb(a).map((value, index) => value - other[index])); };
  const colors = [c.number, c.keyword, c.functionName, c.string, c.typeName, c.atom, c.operator, c.variableName, m.heading1, m.heading2, m.heading3, m.heading4, m.link, m.listMark, s.accent, s.editorForeground, s.muted];
  const light = (hex: string) => rgb(hex).map(value => value / 255).map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4).reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
  const contrast = (color: string) => { const [low, high] = [light(color), light(s.background)].sort((a, b) => a - b); return (high + .05) / (low + .05); };
  // 원본 테마에도 바탕에서 흐린 색이 있어. 읽히는 색 안에서 거리를 두고 고르고, 모자라면 거리를 줄여.
  const readable = colors.filter(color => contrast(color) >= 3), chosen: string[] = [];
  for (let distance = 90; chosen.length < count && distance >= 0; distance -= 15) for (const color of readable) if (chosen.length < count && chosen.every(other => other !== color && apart(color, other) >= distance)) chosen.push(color);
  return chosen;
}
const aidTheme = (id: string): Record<string, Record<string, string>> => {
  const { semantic: s, syntax: c } = getTheme(id), tint = (color: string, amount: number) => `color-mix(in srgb, ${color} ${amount}%, transparent)`;
  const colored = (name: string, colors: string[]) => Object.fromEntries(colors.map((color, index) => [`.nw-${name}-${index}, .nw-${name}-${index} *`, { color: `${color} !important` }]));
  return {
    ...colored("bracket", rainbow(id, BRACKET_COLORS)), ...colored("column", rainbow(id, COLUMN_COLORS)),
    "&.cm-focused .cm-matchingBracket, .cm-matchingBracket": { backgroundColor: tint(s.accent, 22), outline: `1px solid ${tint(s.accent, 60)}`, borderRadius: "2px" },
    "&.cm-focused .cm-nonmatchingBracket, .cm-nonmatchingBracket": { backgroundColor: tint(s.error, 22), outline: `1px solid ${s.error}`, borderRadius: "2px" },
    ".cm-selectionMatch, .cm-searchMatch .cm-selectionMatch": { backgroundColor: tint(s.accent, 20), borderRadius: "2px" },
    ".nw-guide": { backgroundColor: tint(s.editorForeground, 14) }, ".nw-guide-on": { backgroundColor: tint(s.editorForeground, 42) },
    ".cm-foldGutter .cm-gutterElement": { width: "14px", textAlign: "center", cursor: "pointer", color: s.muted },
    ".cm-foldGutter span[title='접기']": { opacity: "0", transition: "opacity .12s" }, ".cm-gutters:hover .cm-foldGutter span": { opacity: "1" },
    ".cm-foldPlaceholder": { margin: "0 3px", padding: "0 6px", border: "0", borderRadius: "4px", backgroundColor: tint(s.accent, 18), color: s.editorForeground },
    ".nw-hidden-char": { color: s.error, backgroundColor: tint(s.error, 16), borderRadius: "2px" },
    ".nw-trailing": { backgroundColor: tint(s.error, 24) },
    ".nw-todo, .nw-todo *": { color: `${c.keyword} !important`, fontWeight: "700" }, ".nw-todo": { backgroundColor: tint(c.keyword, 16), borderRadius: "3px" },
    ".nw-swatch": { display: "inline-block", width: ".72em", height: ".72em", marginInlineEnd: ".3em", borderRadius: "2px", boxShadow: `0 0 0 1px ${tint(s.editorForeground, 45)}`, verticalAlign: "-.04em" },
    ".nw-log-error": { color: s.error, fontWeight: "700" }, ".nw-log-warning": { color: c.number, fontWeight: "700" }, ".nw-log-info": { color: c.functionName }, ".nw-log-quiet, .nw-log-time, .nw-log-stack": { color: s.muted },
    ".nw-masked": { color: s.muted, letterSpacing: ".08em", cursor: "pointer" },
    ".nw-problem": { textDecoration: "underline wavy", textDecorationThickness: "1px", textUnderlineOffset: "3px" },
    ".nw-problem-error": { textDecorationColor: s.error }, ".nw-problem-warning": { textDecorationColor: c.number },
    ".nw-reason": { marginInlineStart: "2em", fontFamily: "system-ui, sans-serif", fontSize: ".88em", userSelect: "none", WebkitUserSelect: "none" }, ".nw-reason-error": { color: s.error }, ".nw-reason-warning": { color: s.muted },
    ".nw-sticky": { position: "absolute", left: "0", zIndex: "5", overflow: "hidden", boxSizing: "border-box", backgroundColor: s.background, boxShadow: `0 1px 0 ${s.border}, 0 4px 8px -6px ${tint(s.editorForeground, 50)}` },
    ".nw-sticky-line": { whiteSpace: "pre", cursor: "pointer" }, ".nw-sticky-line:hover": { backgroundColor: tint(s.accent, 12) },
  };
};

// 문서 내용·읽기 스타일·history를 변경하지 않는 표시 확장이야.
export function editorTheme(id: string): Extension {
  const theme = getTheme(id), s = theme.semantic, c = theme.syntax, m = theme.markdown;
  return [EditorView.theme({
    "&": { backgroundColor: s.background, color: s.editorForeground },
    ".cm-content": { caretColor: s.accent },
    ".cm-cursor, .cm-dropCursor": { borderLeftColor: s.accent },
    ".cm-gutters": { backgroundColor: s.background, color: s.muted, borderColor: "transparent" },
    // 현재 줄은 배경을 칠하지 않아 선택 영역이 묻히지 않게 하고, 강조색 세로줄 장식도 쓰지 않아.
    ".cm-activeLine": { backgroundColor: "transparent" },
    ".cm-activeLineGutter": { backgroundColor: "transparent", color: s.foreground },
    ".cm-selectionBackground, &.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
      backgroundColor: `${s.editorSelection} !important`,
    },
    ".cm-content .nw-selection-text, .cm-content .nw-selection-text *": { color: `${s.editorSelectionText} !important` },
    ".cm-content::selection, .cm-content ::selection": { backgroundColor: s.editorSelection, color: s.editorSelectionText },
    ".cm-panels, .cm-tooltip": { backgroundColor: s.panel, color: s.foreground, borderColor: s.border },
    ".cm-searchMatch": { outline: `1px solid ${s.accent}`, backgroundColor: s.selection },
    // 원본의 흐린 주석·문자열 색은 검색 배경 위에서 읽기 어려워서 찾은 글자만 본문색으로 보여 줘.
    ".cm-searchMatch, .cm-searchMatch *": { color: s.foreground },
    ".cm-searchMatch-selected": { outline: `2px solid ${s.accent}` },
    ...aidTheme(id),
  }, { dark: theme.mode === "dark" }), syntaxHighlighting(HighlightStyle.define([
    // 뒤에 있는 규칙이 이겨. 인용·목록처럼 문단 전체를 감싸는 색을 먼저 두고 안쪽 요소가 덮어.
    { tag: tags.list, color: m.list },
    { tag: tags.quote, color: m.quote },
    ...([1, 2, 3, 4, 5, 6] as const).map(level => ({ tag: tags[`heading${level}`], color: m[`heading${level}`], fontWeight: "bold" })),
    { tag: tags.emphasis, color: m.emphasis, fontStyle: "italic" },
    { tag: tags.strong, color: m.strong, fontWeight: "bold" },
    { tag: tags.link, color: m.link, textDecoration: "underline" },
    { tag: tags.url, color: m.url, textDecoration: "underline" },
    { tag: tags.monospace, color: m.code },
    { tag: codeBlock, color: m.codeBlock },
    { tag: listMark, color: m.listMark },
    { tag: tags.contentSeparator, color: m.separator },
    { tag: tags.comment, color: c.comment },
    { tag: [tags.keyword, tags.controlKeyword, tags.modifier], color: c.keyword },
    { tag: [tags.string, tags.regexp], color: c.string },
    { tag: tags.number, color: c.number },
    { tag: [tags.bool, tags.null], color: c.atom },
    { tag: tags.name, color: c.name },
    { tag: tags.labelName, color: m.link },
    { tag: [tags.typeName, tags.className], color: c.typeName },
    { tag: tags.function(tags.variableName), color: c.functionName },
    { tag: [tags.variableName, tags.propertyName], color: c.variableName },
    { tag: tags.operator, color: c.operator },
    { tag: tags.punctuation, color: c.punctuation },
  ])), selectedText];
}

export function applyAppTheme(parent: HTMLElement, id: string): void {
  const theme = getTheme(id);
  parent.dataset.appTheme = theme.id;
  parent.style.colorScheme = theme.mode;
  for (const [name, value] of Object.entries(theme.semantic)) parent.style.setProperty(`--app-${name}`, value);
  // 문서 형식 아이콘 색도 테마의 문법 색에서 가져와서 테마를 바꾸면 화면 전체가 같이 바뀌어.
  for (const [kind, value] of [["md", theme.markdown.heading1], ["sql", theme.syntax.keyword], ["json", theme.syntax.number], ["txt", theme.semantic.muted]] as const) parent.style.setProperty(`--app-kind-${kind}`, value);
  // JSON 트리는 원문과 같은 문법 색을 써.
  for (const name of ["string", "number", "atom", "variableName"] as const) parent.style.setProperty(`--app-syntax-${name}`, theme.syntax[name]);
}
