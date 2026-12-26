export type ExitIntent = "window" | "app";
export type ExitPrepare = { roundId: string; intent: ExitIntent };
export type ExitCancelled = { roundId: string; reason: string };
export type NewWindow = { windowLabel: string };
// desktop_new_window() -> NewWindow. 같은 앱 프로세스/공통 파일 계층, 독립 EditorState/탭.
// desktop_window_ready() -> void. 호출 window는 host가 결정하며 renderer windowId를 받지 않는다.
// desktop_request_exit({intent}) -> {roundId}. native -> 각 참여 창 noteweave:prepare-exit.
// desktop_exit_ready({roundId}) / desktop_exit_cancel({roundId}) -> void.
// cancel -> noteweave:exit-cancelled. 모든 참여 창이 준비된 뒤 host만 close/app.exit를 수행한다.
// UI는 승인한 버전을 재확인하고 입력을 잠근 뒤 ready. 대기 중 취소는 항상 접근 가능해야 한다.
// OS open 큐/문서 ID는 창별 소유를 검증하고 중복 파일은 기존 writer 창으로 안내한다.
