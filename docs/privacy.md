# 개인정보 안내

NoteWeave에는 계정, 광고, 사용 통계, 오류 자동 전송이 없습니다. 앱은 스스로 네트워크에 접속하지 않습니다. 앱 화면의 보안 정책도 외부 주소로 나가는 연결을 막습니다.

## 저장 위치

| 내용 | 위치 |
| --- | --- |
| 메모와 첨부 파일 | `~/Documents/NoteWeave` |
| 저장하지 않은 편집의 복구 사본, 앱 안 문서 | `~/Library/Application Support/dev.noteweave.app` |
| 표시 설정, 최근 문서, 고정한 메모, Apple 메모를 가져온 기록 | `~/Library/Application Support/dev.noteweave.app` |
| 저장하는 동안 쓰는 임시 사본, 저장에 실패했을 때 남긴 사본 | `~/Library/Caches/dev.noteweave.app` |
| 파일을 바꾸는 동안의 숨김 파일 | 저장하는 파일과 같은 폴더 |
| Apple 메모를 가져오는 동안의 본문과 첨부 | macOS의 사용자 임시 폴더. 끝나면 지웁니다 |
| 왼쪽 목록에서 펼친 폴더 이름 | 앱의 웹 화면 저장소 |

메모 폴더 밖에서 연 파일은 원래 자리에 그대로 저장합니다. iCloud Drive처럼 동기화되는 폴더에 저장한 파일은 그 서비스가 다른 곳으로 올릴 수 있습니다. `문서` 폴더를 iCloud로 동기화하면 메모 폴더도 포함됩니다.

복구 사본에는 저장하지 않은 본문이 그대로 들어갑니다. `.env`처럼 비밀 값이 든 파일을 고쳤다면 저장하거나, 왼쪽 **복구** 목록에서 사본을 지워 주세요. 저장에 실패한 적이 있으면 `~/Library/Caches/dev.noteweave.app`에도 사본이 남을 수 있습니다. 필요한 내용이 있는지 확인하고 앱을 끈 뒤 이 폴더를 지울 수 있습니다.

최근 문서 기록에는 파일 경로와 보던 위치가 남습니다. 왼쪽 **최근** 목록에서 지울 수 있습니다.

## macOS 권한

| 권한 | 필요한 때 |
| --- | --- |
| 문서 폴더 접근 | 메모를 저장하고 목록을 보여 줄 때 |
| 메모 앱 자동화 | **Apple 메모 가져오기**를 직접 실행할 때 |

Apple 메모를 가져올 때는 메모 앱의 내용을 읽기만 합니다. 원래 메모를 바꾸거나 지우지 않습니다.

클립보드는 붙여넣기를 실행할 때만 읽습니다.

## 앱 지우기

`NoteWeave.app`을 지워도 메모와 설정은 남습니다. 설정과 기록까지 지우려면 앱을 끈 뒤 다음을 지우세요.

- `~/Library/Application Support/dev.noteweave.app`
- `~/Library/Caches/dev.noteweave.app`
- `~/Library/WebKit/dev.noteweave.app`
- `~/Library/Preferences/dev.noteweave.app.plist`

앞의 두 폴더에는 다른 곳에 없는 내용이 있을 수 있습니다. 지우기 전에 다음을 확인하세요.

- 왼쪽 **복구** 목록의 복구 사본
- 왼쪽 **메모** 목록 아래의 **이전 앱 메모**(예전 버전에서 쓴 메모가 있을 때만 나옵니다)
- 저장에 실패한 적이 있으면 `~/Library/Caches/dev.noteweave.app`에 남은 사본

`~/Documents/NoteWeave`에는 직접 쓴 메모가 들어 있습니다. 메모까지 지울 때만 지우세요.
