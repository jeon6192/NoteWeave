// 표시 설정 v1. 문서 본문/경로/저장 버전은 이 설정에 넣지 않아.
import type { ThemeId } from "./themes.ts";
/** 편집 도우미의 켜고 끄는 항목과 처음 값이야. 화면 표시만 바꾸고, 원문에 글자를 넣는 것은 괄호 자동 닫기 하나뿐이야. */
export const DEFAULT_AIDS = Object.freeze({
  bracketColors: true, bracketMatch: true, indentGuides: true, sameText: true, folding: true, stickyLines: false,
  hiddenChars: true, trailingSpace: false, todoMarks: true, colorSwatches: true, closeBrackets: false,
  problems: true, problemText: true, csvColumns: true, logLevels: true, maskEnv: false,
});
export type AidId = keyof typeof DEFAULT_AIDS;
export type EditorAids = Record<AidId, boolean>;
export const AID_IDS = Object.keys(DEFAULT_AIDS) as AidId[];
export type DisplayPreferences = {
  schemaVersion: 1;
  appThemeId: ThemeId;
  /** "monospace" 또는 설치된 글꼴 family 이름. */
  editorFont: string;
  editorFontSize: number;
  indentSize: 2 | 4;
  lineWrapping: boolean;
  lineNumbers: boolean;
  readerStyle: "paper" | "night" | "sepia";
  /** "system"·"serif" 또는 설치된 글꼴 family 이름. */
  readerFont: string;
  readerFontSize: number;
  readerLineHeight: number;
  readerWidth: number;
  outlineVisible: boolean;
  /** 메모 폴더에 저장된 문서만 입력을 쉬면 저장해. host는 이 값을 설정 파일과 따로 보관해. */
  memoAutoSave: boolean;
  /** host는 이 값도 설정 파일과 따로 보관해. */
  aids: EditorAids;
};

export const DEFAULT_PREFERENCES: Readonly<DisplayPreferences> = Object.freeze({
  schemaVersion: 1, appThemeId: "noteweave", editorFont: "monospace", editorFontSize: 14, indentSize: 4,
  lineWrapping: false, lineNumbers: true,
  readerStyle: "paper", readerFont: "system", readerFontSize: 16,
  readerLineHeight: 1.7, readerWidth: 800, outlineVisible: false, memoAutoSave: false, aids: DEFAULT_AIDS,
});

export type PreferencesSnapshot = { revision: string; preferences: DisplayPreferences };
export type OutlineEntry = { from: number; level: number; title: string };
export type OutlineSnapshot = { version: number; entries: OutlineEntry[]; complete: boolean; notice: string | null };

/** 설치 글꼴 family 이름 검증. host(preferences.rs font_family_valid)와 같은 규칙이야. */
export const fontFamilyValid = (name: string) =>
  [...name].length >= 1 && [...name].length <= 128 && name.trim() === name && !name.startsWith(".") && !/[\p{Cc}\p{Cs}"\\;{}<>]/u.test(name);
/** 읽기 화면 배경/글자색. 설정 창 미리보기와 실제 읽기 화면이 같은 값을 써. */
export const READER_COLORS: Readonly<Record<DisplayPreferences["readerStyle"], readonly [string, string]>> = Object.freeze({
  paper: ["#ffffff", "#252525"], night: ["#202329", "#e9e9e9"], sepia: ["#f4ecd8", "#473e31"],
});
/** 읽기 서체 선택값을 CSS font-family로 바꿔. */
export const readerFontCss = (font: string) =>
  font === "serif" ? '"Iowan Old Style", serif' : font === "system" || !fontFamilyValid(font) ? "system-ui, sans-serif" : `"${font}", system-ui, sans-serif`;
// generic monospace는 macOS에서 Courier로 나올 수 있어서 시스템 고정폭 서체를 먼저 써.
const SYSTEM_MONOSPACE = 'ui-monospace, Menlo, monospace';
export const editorFontCss = (font: string) =>
  font === "monospace" || !fontFamilyValid(font) ? SYSTEM_MONOSPACE : `"${font}", ${SYSTEM_MONOSPACE}`;
