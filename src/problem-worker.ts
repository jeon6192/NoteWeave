// 큰 문서를 검사해도 입력이 멈추지 않게 화면과 따로 돌려.
import { checkProblems } from "./problems.ts";
import type { AidFormat } from "./problems.ts";

addEventListener("message", ({ data }: MessageEvent<{ format: AidFormat; text: string }>) => { postMessage(checkProblems(data.format, data.text)); });
