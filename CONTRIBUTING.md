# 기여 안내

버그 제보, 제안, 코드 변경을 모두 환영합니다. 한국어와 영어 모두 괜찮습니다.

## 시작하기 전에

- **버그**는 이슈 양식에 맞춰 적어 주세요. 다시 일으키는 순서와 예시 파일이 있으면 가장 도움이 됩니다.
- **큰 변경**은 코드를 쓰기 전에 이슈로 먼저 이야기해 주세요. 방향이 달라 작업이 버려지는 일을 막을 수 있습니다.
- **보안 문제**는 이슈 대신 [보안 정책](SECURITY.md)을 따라 주세요.
- 회사 문서, 실제 데이터, 비밀 값은 올리지 마세요. 예시는 새로 만들어 주세요.

## 개발 환경

macOS, Node.js(22.22.2 이상인 22 버전, 24.15 이상인 24 버전, 26 이상), Rust 1.90 이상, Xcode 명령줄 도구가 필요합니다.

```bash
npm ci
NOTEWEAVE_DATA_DIR="${TMPDIR}noteweave-dev" npm run app:dev
```

`NOTEWEAVE_DATA_DIR`에 절대 경로를 주면 설정, 메모, 복구 기록을 그 폴더에 둡니다. 다른 사용자가 읽을 수 없는 자리를 쓰세요. 위의 `$TMPDIR`은 내 계정만 볼 수 있습니다. 평소에 쓰는 NoteWeave의 자료를 건드리지 않으려면 꼭 지정하세요. 절대 경로가 아니면 앱이 시작하지 않습니다.

| 명령 | 하는 일 |
| --- | --- |
| `npm run app:dev` | 개발용 앱 실행 |
| `npm run app:build` | 배포용 `.app` 만들기 |
| `npm run build` | 화면 빌드. Rust 시험 전에 한 번 필요합니다 |
| `npm run typecheck` | TypeScript 검사 |
| `npm test` | 화면 시험. 몇 분 걸립니다 |
| `npm run test:rust` | 파일 저장·복구 시험. 몇 분 걸립니다 |
| `npm run notices` | 의존성을 바꾼 뒤 라이선스 고지 다시 만들기 |

파일 하나만 시험할 때는 이렇게 합니다.

```bash
node --experimental-strip-types --test src/editor-aids.test.ts
cargo test --manifest-path src-tauri/Cargo.toml preferences::
```

## 코드를 고칠 때

- 코드 구성은 [구조 문서](docs/architecture.md)를 먼저 읽어 주세요.
- 한 번에 한 가지만 바꿔 주세요. 관련 없는 정리나 서식 변경은 따로 올려 주세요.
- 저장과 복구를 바꾸면 실패하는 경우의 시험을 함께 넣어 주세요. 원본 바이트를 의도 없이 바꾸는 변경은 받지 않습니다.
- 한글 입력 중에는 편집기의 화면 요소가 바뀌면 글자가 깨질 수 있습니다. 입력을 다루는 변경은 실제 한글 입력기로 확인해 주세요.
- 새 의존성은 라이선스를 확인하고 `npm run notices`를 실행해 주세요. GPL과 AGPL 코드는 넣지 않습니다.
- 앱에 보이는 문구는 존댓말(해요체)로 씁니다. 명령은 "눌러 주세요", 결과는 "저장했어요"처럼 적습니다.

## 변경 제안 보내기

1. 저장소를 포크하고 `main`에서 새 브랜치를 만듭니다.
2. `npm run build`, `npm test`, `npm run test:rust`를 통과시킵니다.
3. 무엇을 왜 바꿨는지, 어떻게 확인했는지 적어 PR을 보냅니다. 화면이 바뀌면 이미지를 붙여 주세요.

커밋 제목은 `feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:` 가운데 하나로 시작합니다.

보내 주신 기여는 [Apache License 2.0](LICENSE)으로 배포됩니다. 참여할 때는 [행동 강령](CODE_OF_CONDUCT.md)을 지켜 주세요.
