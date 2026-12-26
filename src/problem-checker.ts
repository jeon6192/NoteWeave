import type { AidFormat, ProblemReport } from "./problems.ts";

export type ProblemChecker = (format: AidFormat, text: string, signal: AbortSignal) => Promise<ProblemReport | null>;
const TIME_LIMIT = 5_000;
/** 시간 안에 끝나지 않거나 작업자가 실패하면 null이야. 오류가 없다는 뜻이 아니라서 화면에 검사하지 못했다고 알려야 해. */
export const checkInWorker: ProblemChecker = (format, text, signal) => new Promise((resolve, reject) => {
  let worker: Worker;
  try { worker = new Worker(new URL("./problem-worker.ts", import.meta.url), { type: "module" }); } catch { resolve(null); return; }
  const finish = (action: () => void) => { clearTimeout(timer); worker.terminate(); signal.removeEventListener("abort", abort); action(); };
  const abort = () => finish(() => reject(signal.reason));
  const timer = setTimeout(() => finish(() => resolve(null)), TIME_LIMIT);
  signal.addEventListener("abort", abort);
  worker.onmessage = ({ data }: MessageEvent<ProblemReport>) => finish(() => resolve(data));
  worker.onerror = event => { event.preventDefault(); finish(() => resolve(null)); };
  worker.postMessage({ format, text });
});
