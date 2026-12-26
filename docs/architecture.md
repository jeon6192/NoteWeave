# 구조

NoteWeave는 [Tauri 2](https://tauri.app) 앱입니다. 화면은 macOS에 들어 있는 WebKit이 그리고, 파일은 Rust가 다룹니다. 편집기는 [CodeMirror 6](https://codemirror.net)입니다.

```mermaid
flowchart LR
  subgraph WebView["화면 (TypeScript)"]
    UI["창, 탭, 메뉴<br>desktop.ts"]
    Editor["편집기<br>editor.ts"]
    Views["읽기, 트리, 표"]
    Worker["문법 검사 작업자<br>problem-worker.ts"]
    UI --> Editor
    Editor --> Views
    Editor --> Worker
  end
  subgraph Host["파일 처리 (Rust)"]
    Guard["창별 권한 확인<br>window_host.rs"]
    Files["읽기, 안전 저장<br>files.rs"]
    Recovery["복구 사본<br>recovery.rs"]
    Memos["메모 폴더<br>memo_*.rs"]
  end
  UI -- "Tauri 명령" --> Guard
  Guard --> Files
  Guard --> Recovery
  Guard --> Memos
  Files --> Disk[("디스크")]
  Recovery --> Disk
  Memos --> Disk
```

## 폴더

| 경로 | 내용 |
| --- | --- |
| `src/desktop*.ts` | 창, 탭, 설정, 저장 흐름 |
| `src/editor.ts` | 편집기와 읽기 화면 |
| `src/editor-aids.ts`, `src/problems.ts` | 편집 도우미와 문법 검사 |
| `src/json-*.ts`, `src/table-*.ts`, `src/data-*.ts` | 트리와 표 |
| `src/themes.ts`, `src/theme-catalog.ts` | 테마. 목록은 `scripts/build-theme-catalog.py`가 만듭니다 |
| `src-tauri/src/files.rs`, `desktop.rs`, `document_target.rs` | 파일 열기와 저장 |
| `src-tauri/src/recovery.rs` | 복구 사본 |
| `src-tauri/src/memo_*.rs`, `notes_import.rs` | 메모 폴더와 Apple 메모 가져오기 |
| `src-tauri/Info.plist` | 파일 연결과 권한 안내 문구 |

## 문서 읽기와 저장

본문은 CodeMirror 문서 하나에만 둡니다. 큰 문서도 다룰 수 있도록 Rust와 화면은 본문을 조각으로 나눠 주고받습니다.

읽을 때는 본문과 함께 내용의 SHA-256을 기록합니다. 저장할 때는 다음 순서를 지킵니다.

1. 원본을 다시 읽어 처음 읽은 내용과 같은지 확인합니다. 다르면 멈추고 충돌로 알립니다.
2. 새 내용을 임시 사본에 모두 쓰고 디스크에 반영합니다.
3. 원본의 권한과 확장 속성을 새 파일에 옮깁니다.
4. 바꾸기 직전에 원본을 한 번 더 확인하고, macOS의 파일 교체 기능으로 한 번에 바꿉니다.
5. 바꾼 파일을 다시 확인합니다. 이 단계에서 실패하면 이미 새 내용으로 바뀌었을 수 있어서, 이전 원본을 사본으로 남기고 알립니다.

저장하는 동안 입력한 내용은 저장된 것으로 표시하지 않습니다. 실패하면 원본과 편집 내용을 남기고 이유를 알립니다. 다른 앱은 이 순서에 참여하지 않으므로, 확인과 교체 사이의 아주 짧은 순간에 일어난 변경까지 막지는 못합니다.

## 인코딩

UTF-8을 먼저 확인하고, 파일 전체가 빠짐없이 읽힐 때만 CP949로 엽니다. 둘 다 아니면 열지 않습니다. 읽을 수 없는 글자를 다른 글자로 바꿔서 여는 일은 없습니다. 원래 인코딩, BOM, 줄바꿈 방식은 저장할 때 지킵니다.

## 복구

저장하지 않은 편집은 입력을 멈춘 뒤 별도 사본으로 남깁니다. 저장이 끝나면 저장한 버전까지의 사본만 지웁니다. 복구 사본을 열어도 원본에는 자동으로 적용하지 않습니다.

## 편집 도우미

도우미는 `aidExtensions` 하나에 모여 있고, 화면 표시만 바꿉니다. 원문에 글자를 넣는 것은 괄호 자동 닫기뿐입니다. 한글을 조합하는 동안에는 조합 중인 글자의 표시를 다시 그리지 않습니다.

항목을 추가할 때는 네 곳을 함께 고칩니다.

- `src/display-preferences.ts`의 `DEFAULT_AIDS`
- `src/desktop-preferences.ts`의 `AID_GROUPS`
- `src-tauri/src/preferences.rs`의 `EditorAids`
- `src-tauri/src/preferences_tests.rs`의 처음 값

## 보안 경계

- 화면에는 파일 시스템이나 명령 실행 권한을 주지 않습니다. 화면이 부를 수 있는 것은 정해진 Tauri 명령뿐입니다.
- 명령을 받을 때마다 그 문서를 연 창이 맞는지 확인합니다.
- 메모 명령은 메모 폴더 기준의 상대 경로만 받습니다. 폴더 밖으로 나가는 경로와 심볼릭 링크는 거부합니다.
- Markdown의 HTML은 허용한 태그만 남깁니다. 스크립트, 원격 이미지, 외부 스타일은 막습니다.
- 콘텐츠 보안 정책(CSP)이 외부 스크립트와 네트워크 연결을 막습니다. 문제를 피하려고 이 정책을 풀지 마세요.
- XML의 DTD와 외부 엔티티는 읽지 않습니다.
