// 본문이나 IPC를 보관하지 않고 갱신 필요 여부만 병합해.
export function createPanelRefresh({ enabled, run, delayMs = 350, onError }: {
  enabled: () => boolean;
  run: () => Promise<void>;
  delayMs?: number;
  onError?: (error: unknown) => void;
}): { request: () => void; resume: () => void; dispose: () => void } {
  let needed = false, running = false, disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clearTimer = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const resume = () => {
    if (disposed || !needed) return;
    if (!enabled()) { clearTimer(); return; }
    if (running || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (disposed || !needed || !enabled()) return;
      needed = false;
      running = true;
      // 동기 throw도 같은 실패 경계로 처리해.
      void (async () => {
        try { await run(); }
        catch (error) {
          needed = false;
          if (!disposed) {
            // 오류 보고 실패도 처리되지 않은 rejection으로 전파하지 않아.
            try { onError?.(error); } catch { /* 보고 콜백은 큐를 실패시키지 않아. */ }
          }
        } finally {
          running = false;
          resume();
        }
      })();
    }, delayMs);
  };
  return {
    request() {
      if (disposed) return;
      needed = true;
      clearTimer();
      resume();
    },
    resume,
    dispose() { disposed = true; needed = false; clearTimer(); },
  };
}
