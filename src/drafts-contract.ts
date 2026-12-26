import type { DesktopReadTicket } from "./desktop-contract.ts";
// 앱이 관리하는 일반 Markdown 파일과 분류 metadata야. 외부 원본 자동 저장 계약이 아니야.
export type DraftCategory = "scratch" | "archive";
export type DraftRecord = {
  draftId: string; title: string; category: DraftCategory; path: string;
  revision: string; updatedAtMs: number;
};
export type DraftOpen = { draft: DraftRecord; ticket: DesktopReadTicket };
