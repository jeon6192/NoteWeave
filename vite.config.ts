import { defineConfig } from "vite";

// 앱 최소 사양(macOS 15.7)의 WebKit에 맞춰. 기본값은 light-dark()를 옛 문법으로 바꿔서 경고·그림자 색이 사라져.
export default defineConfig({ clearScreen: false, build: { cssTarget: "safari18" }, server: { port: 1420, strictPort: true } });
