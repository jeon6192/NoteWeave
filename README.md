<p align="center">
  <img src="src-tauri/icons/128x128@2x.png" width="112" alt="NoteWeave 아이콘">
</p>

<h1 align="center">NoteWeave</h1>

<p align="center">
  메모, SQL, JSON, CSV, 설정 파일을 한곳에서 열고 고치는 macOS 편집기
</p>

<p align="center">
  <a href="https://github.com/jeon6192/NoteWeave/releases">내려받기</a> ·
  <a href="docs/user-guide.md">사용 설명서</a> ·
  <a href="CHANGELOG.md">변경 기록</a> ·
  <a href="README.en.md">English</a>
</p>

<p align="center">
  <a href="https://github.com/jeon6192/NoteWeave/actions/workflows/ci.yml"><img src="https://github.com/jeon6192/NoteWeave/actions/workflows/ci.yml/badge.svg" alt="CI 상태"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-28694d" alt="라이선스 Apache-2.0"></a>
  <img src="https://img.shields.io/badge/macOS-15.7%2B-28694d" alt="macOS 15.7 이상">
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/hero-dark.png">
  <img src="docs/images/hero-light.png" alt="NoteWeave에서 Markdown 회의록을 편집하는 화면. 왼쪽에 메모 목록, 위에 여러 형식의 탭이 있습니다.">
</picture>

NoteWeave는 매일 여는 텍스트 파일을 위한 편집기입니다. 프로젝트나 작업 공간을 만들지 않고 파일을 바로 열어 고칩니다. 파일은 원래 있던 자리에 원래 형식으로 저장됩니다.

## 주요 기능

### 형식에 맞는 화면

Markdown은 읽기 화면으로, JSON과 JSON Lines는 트리로, CSV와 TSV는 표로 볼 수 있습니다. SQL, YAML, XML, TOML, `.env`, 로그에는 문법 색이 들어갑니다. UTF-8과 CP949(EUC-KR) 파일을 열 수 있습니다.

| JSON 트리 | CSV 표 |
| --- | --- |
| ![중첩된 JSON을 펼친 트리 화면](docs/images/json-tree.png) | ![CSV를 행과 열로 보여 주는 표 화면](docs/images/csv-table.png) |

### 미리 넣어 둔 편집 도우미

다른 편집기에서는 플러그인으로 따로 설치하던 기능 16가지가 들어 있고, 하나씩 켜고 끌 수 있습니다.

- 괄호 짝 색, 들여쓰기 안내선, 접기, 제목 고정
- JSON·YAML·XML·TOML·CSV의 문법 오류와 이유 표시
- CSV 열마다 다른 색, 로그 단계 강조, 색상 코드 미리 보기
- 화면을 함께 볼 때 쓰는 `.env` 값 가리기

![문법 오류의 이유를 줄 끝에 보여 주는 JSON 편집 화면](docs/images/editor-aids.png)

### 잃지 않는 저장

- 저장하기 전에 디스크의 파일을 다시 확인합니다. 다른 프로그램이 바꾼 내용은 덮어쓰지 않습니다.
- 저장하지 않은 편집은 별도 복구 사본으로 남습니다.
- 줄바꿈 방식, BOM, 인코딩을 원래대로 지킵니다. 표현할 수 없는 글자가 있으면 저장하지 않고 알려 줍니다.

### 보통 폴더에 두는 메모

메모는 `문서/NoteWeave` 폴더에 Markdown이나 텍스트 파일로 저장됩니다. Finder나 다른 앱에서도 같은 파일을 열 수 있습니다. Apple 메모(macOS의 메모 앱)를 Markdown으로 가져올 수도 있습니다.

### 테마 18개

NoteWeave, One Dark, Dracula, GitHub, Tokyo Night, Catppuccin, Nord, Gruvbox, Solarized 등 밝은 테마 6개와 어두운 테마 12개가 들어 있습니다.

![같은 문서를 테마 네 가지로 보여 주는 화면](docs/images/themes.png)

위 왼쪽부터 GitHub Light, Dracula, Tokyo Night, Catppuccin Latte입니다.

## 설치

macOS 15.7 이상이 필요합니다. Apple Silicon Mac에서 확인했고, Intel Mac에서는 아직 확인하지 않았습니다.

1. [릴리스 페이지](https://github.com/jeon6192/NoteWeave/releases)에서 `.dmg` 파일을 내려받습니다.
2. 열어서 `NoteWeave.app`을 응용 프로그램 폴더로 옮깁니다.
3. 처음 열 때 macOS가 막으면 **시스템 설정 › 개인정보 보호 및 보안**에서 **그래도 열기**를 누릅니다.

3번은 이 앱이 아직 Apple 공증을 받지 않아서 필요합니다. 직접 확인하고 쓰려면 아래 방법으로 소스에서 빌드하세요.

## 소스에서 빌드

[Node.js](https://nodejs.org) 22.22.2 이상(24 버전은 24.15 이상, 23·25 버전은 제외), [Rust](https://rustup.rs) 1.90 이상, Xcode 명령줄 도구가 필요합니다.

```bash
git clone https://github.com/jeon6192/NoteWeave.git
cd NoteWeave
npm ci
npm run app:build
open src-tauri/target/release/bundle/macos
```

개발용 실행과 시험 방법은 [기여 안내](CONTRIBUTING.md)에 있습니다.

## 개인정보

계정, 광고, 사용 통계가 없습니다. 앱은 스스로 네트워크에 접속하지 않으며, 문서는 고른 폴더에만 저장합니다. iCloud Drive처럼 동기화되는 폴더에 저장하면 그 서비스가 파일을 올릴 수 있습니다. 저장 위치와 권한은 [개인정보 안내](docs/privacy.md)에 정리했습니다.

## 알아 둘 점

- 앱 화면은 한국어만 지원합니다.
- UTF-16 파일은 열 수 없습니다.
- 표와 트리는 보기 전용입니다. 값은 원문에서 고칩니다.
- SQL을 실행하거나 데이터베이스에 연결하지 않습니다.

자세한 한계는 [사용 설명서](docs/user-guide.md#알아-둘-한계)에 있습니다.

## 문서

| 문서 | 내용 |
| --- | --- |
| [사용 설명서](docs/user-guide.md) | 기능, 단축키, 한계 |
| [개인정보 안내](docs/privacy.md) | 저장 위치, macOS 권한 |
| [구조](docs/architecture.md) | 코드 구성, 저장과 복구 방식, 보안 경계 |
| [기여 안내](CONTRIBUTING.md) | 개발 환경, 시험, 변경 제안 |
| [보안 정책](SECURITY.md) | 취약점 제보 |
| [배포 절차](docs/releasing.md) | 버전 올리기, 공증 |

## 라이선스

[Apache License 2.0](LICENSE)을 따릅니다. 함께 쓰는 오픈 소스의 라이선스는 [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt), 색 테마의 라이선스는 [public/theme-notices](public/theme-notices)에 있습니다.

NoteWeave는 [Tauri](https://tauri.app), [CodeMirror](https://codemirror.net), [markdown-it](https://github.com/markdown-it/markdown-it) 위에 만들었습니다. This product includes software developed by the Colorsublime.com.

macOS, Finder, Apple 메모는 Apple Inc.의 상표입니다. 이 프로젝트는 Apple이나 위에 적은 테마와 도구의 제작자와 관계가 없습니다.
