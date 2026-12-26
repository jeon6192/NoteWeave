import type { SearchDoc } from "./search.ts";
export type OpenSearchBuffer = {
  documentId: string; bufferVersion: number; name: string; path: string | null;
  draftId: string | null; recovery: boolean;
  doc: SearchDoc & { lineAt(position: number): { number: number; from: number; to: number } };
};
export type BufferSearchHit = { documentId: string; bufferVersion: number; from: number; to: number; name: string; path: string | null; line: number; excerpt: string };
// getBuffers()는 immutable CM Text 참조를 전달하며 전체 본문 state/IPC 복제를 하지 않는다.
