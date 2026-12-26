import { startDesktop } from "./desktop";

try {
  const dispose = await startDesktop();
  window.addEventListener("pagehide", dispose, { once: true });
} catch {
  const target = document.getElementById("app");
  if (target) target.textContent = "앱 시작에 실패했어요. 현재 파일은 변경하지 않았어요. 실행본과 연결 상태 확인이 필요해요.";
}
