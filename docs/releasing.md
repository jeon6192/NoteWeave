# 배포 절차

관리자가 새 버전을 낼 때 쓰는 문서입니다.

## 버전 올리기

1. 다음 파일의 버전을 같은 값으로 바꿉니다.
   - `package.json`, `package-lock.json`
   - `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`
   - `src-tauri/tauri.conf.json`
2. 의존성이 바뀌었으면 `npm run notices`를 실행합니다.
3. `CHANGELOG.md`의 **Unreleased** 내용을 새 버전 아래로 옮깁니다.
4. `npm run build`, `npm test`, `npm run test:rust`를 통과시킵니다.
5. `npm run app:build`로 만든 앱에서 열기, 한글 입력, 저장, 다시 열기를 확인합니다. 시험용 자료 폴더는 이렇게 지정합니다.

   ```bash
   open -n --env NOTEWEAVE_DATA_DIR="${TMPDIR}noteweave-check" src-tauri/target/release/bundle/macos/NoteWeave.app
   ```

## 릴리스 만들기

`main`에 합친 뒤 버전 태그를 올립니다.

```bash
git tag v0.5.0
git push origin v0.5.0
```

`Release` 작업이 Apple Silicon과 Intel을 함께 지원하는 DMG를 만들어 릴리스 초안에 붙입니다. DMG를 직접 받아 열어 본 뒤 초안을 공개합니다.

## 서명과 공증

지금은 임시 서명만 합니다. 그래서 내려받은 앱을 처음 열 때 사용자가 시스템 설정에서 허용해야 합니다.

공증하려면 Apple Developer Program에 가입하고 [Tauri의 macOS 서명 안내](https://v2.tauri.app/distribute/sign/macos/)를 따릅니다. 이때 `tauri.conf.json`의 `hardenedRuntime`을 켜고, Apple 메모 가져오기에 필요한 `com.apple.security.automation.apple-events` 권한을 넣은 뒤 가져오기를 다시 확인해야 합니다.
